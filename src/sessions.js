/**
 * Sessions API — Claude Code Conversation Viewer
 *
 * Reads Claude Code JSONL session files and serves them as browsable conversations.
 * Handles large files (100MB+) by streaming and extracting metadata without full parse.
 */

import { Router } from 'express';
import { readdirSync, statSync, createReadStream, readFileSync, writeFileSync, renameSync, unlinkSync, mkdirSync, existsSync } from 'fs';
import { join, resolve, extname, basename } from 'path';
import { createInterface } from 'readline';
import { getConfig } from './config.js';
import { analyzeSession } from './analyze.js';
import { generateInsights, getLatestInsights } from './insights.js';

// Per-file metadata cache (invalidated by mtime)
const metaCache = new Map();

async function getCachedMeta(filePath, fileMtime) {
    const cached = metaCache.get(filePath);
    if (cached && cached.mtime === fileMtime.getTime()) {
        return cached.meta;
    }
    const meta = await extractSessionMeta(filePath);
    metaCache.set(filePath, { mtime: fileMtime.getTime(), meta });
    return meta;
}

function getProjectDirs() {
    const config = getConfig();
    const projectsDir = join(config.claudeDir, 'projects');
    try {
        return readdirSync(projectsDir)
            .filter(d => statSync(join(projectsDir, d)).isDirectory())
            .map(d => ({
                dirName: d,
                projectPath: '/' + d.replace(/^-/, '').replace(/-/g, '/'),
                fullPath: join(projectsDir, d),
            }));
    } catch {
        return [];
    }
}

function getSessionFiles(projectDir) {
    try {
        return readdirSync(projectDir)
            .filter(f => f.endsWith('.jsonl') && !f.includes('tool-results'))
            .map(f => {
                const fullPath = join(projectDir, f);
                const stat = statSync(fullPath);
                return {
                    id: f.replace('.jsonl', ''),
                    file: f,
                    fullPath,
                    size: stat.size,
                    modified: stat.mtime,
                };
            })
            .sort((a, b) => b.modified - a.modified);
    } catch {
        return [];
    }
}

function getArchivedSessionFiles() {
    const config = getConfig();
    try {
        return readdirSync(config.archiveDir)
            .filter(f => f.endsWith('.jsonl'))
            .map(f => {
                const fullPath = join(config.archiveDir, f);
                const stat = statSync(fullPath);
                return {
                    id: f.replace('.jsonl', ''),
                    file: f,
                    fullPath,
                    size: stat.size,
                    modified: stat.mtime,
                    archived: true,
                };
            })
            .sort((a, b) => b.modified - a.modified);
    } catch {
        return [];
    }
}

function findSessionFile(id, projectHint) {
    const config = getConfig();
    const projects = getProjectDirs();
    for (const p of projects) {
        if (projectHint && p.dirName !== projectHint) continue;
        const candidate = join(p.fullPath, `${id}.jsonl`);
        try {
            statSync(candidate);
            return { filePath: candidate, archived: false };
        } catch { /* not found */ }
    }
    if (projectHint) {
        for (const p of projects) {
            const candidate = join(p.fullPath, `${id}.jsonl`);
            try {
                statSync(candidate);
                return { filePath: candidate, archived: false };
            } catch { /* not found */ }
        }
    }
    const archiveCandidate = join(config.archiveDir, `${id}.jsonl`);
    try {
        statSync(archiveCandidate);
        return { filePath: archiveCandidate, archived: true };
    } catch {
        return null;
    }
}

/**
 * Build allowed roots for the file viewer.
 * Uses config.allowedRoots if set, otherwise auto-detects from project paths.
 */
function getAllowedRoots() {
    const config = getConfig();
    if (config.allowedRoots && config.allowedRoots.length > 0) {
        return config.allowedRoots;
    }
    // Auto-detect from project directory names
    const roots = new Set();
    const projects = getProjectDirs();
    for (const p of projects) {
        // Project path like /Users/lumi/nkb — add it as allowed
        if (existsSync(p.projectPath)) {
            roots.add(p.projectPath);
        }
    }
    return [...roots];
}

async function extractSessionMeta(filePath) {
    return new Promise((resolve) => {
        const meta = {
            slug: null,
            firstUserMessage: null,
            firstTimestamp: null,
            lastTimestamp: null,
            version: null,
            model: null,
            userMessageCount: 0,
            assistantMessageCount: 0,
            toolUseCount: 0,
            totalLines: 0,
        };

        const rl = createInterface({
            input: createReadStream(filePath, { encoding: 'utf8' }),
            crlfDelay: Infinity,
        });

        let lineCount = 0;
        let lastTimestamp = null;

        rl.on('line', (line) => {
            lineCount++;
            try {
                const obj = JSON.parse(line);
                if (!meta.slug && obj.slug) meta.slug = obj.slug;
                if (!meta.firstTimestamp && obj.timestamp) meta.firstTimestamp = obj.timestamp;
                if (!meta.version && obj.version) meta.version = obj.version;
                if (obj.timestamp) lastTimestamp = obj.timestamp;

                if (obj.type === 'user' && obj.message?.role === 'user') {
                    meta.userMessageCount++;
                    if (!meta.firstUserMessage) {
                        const content = obj.message.content;
                        if (typeof content === 'string') {
                            meta.firstUserMessage = content.slice(0, 200);
                        }
                    }
                } else if (obj.type === 'assistant') {
                    meta.assistantMessageCount++;
                    if (!meta.model && obj.message?.model) meta.model = obj.message.model;
                    const content = obj.message?.content;
                    if (Array.isArray(content)) {
                        for (const block of content) {
                            if (block.type === 'tool_use') meta.toolUseCount++;
                        }
                    }
                }
            } catch { /* skip */ }
        });

        rl.on('close', () => {
            meta.totalLines = lineCount;
            meta.lastTimestamp = lastTimestamp;
            resolve(meta);
        });

        rl.on('error', () => resolve(meta));
    });
}

async function parseSession(filePath, options = {}) {
    const maxToolResultLength = options.maxToolResultLength || 500;
    const messages = [];
    const filesTouched = { read: new Set(), written: new Set(), edited: new Set(), commands: [] };
    let totalInputTokens = 0;
    let totalOutputTokens = 0;
    let totalCacheRead = 0;
    let firstTimestamp = null;
    let lastTimestamp = null;

    return new Promise((resolve) => {
        const rl = createInterface({
            input: createReadStream(filePath, { encoding: 'utf8' }),
            crlfDelay: Infinity,
        });

        rl.on('line', (line) => {
            try {
                const obj = JSON.parse(line);
                if (obj.timestamp) {
                    if (!firstTimestamp) firstTimestamp = obj.timestamp;
                    lastTimestamp = obj.timestamp;
                }

                if (obj.type === 'user' && obj.message?.role === 'user') {
                    const content = obj.message.content;
                    let text = '';
                    let toolResults = [];

                    if (typeof content === 'string') {
                        text = content;
                    } else if (Array.isArray(content)) {
                        for (const block of content) {
                            if (block.type === 'tool_result') {
                                const resultText = typeof block.content === 'string'
                                    ? block.content
                                    : JSON.stringify(block.content);
                                toolResults.push({
                                    toolUseId: block.tool_use_id,
                                    content: resultText.length > maxToolResultLength
                                        ? resultText.slice(0, maxToolResultLength) + `\n... (${resultText.length} chars total)`
                                        : resultText,
                                    truncated: resultText.length > maxToolResultLength,
                                    fullLength: resultText.length,
                                });
                            }
                        }
                    }

                    messages.push({
                        type: 'user', uuid: obj.uuid, parentUuid: obj.parentUuid,
                        timestamp: obj.timestamp, text,
                        toolResults: toolResults.length ? toolResults : undefined,
                    });

                } else if (obj.type === 'assistant') {
                    const content = obj.message?.content || [];
                    let text = '';
                    let toolCalls = [];
                    let hasThinking = false;

                    if (Array.isArray(content)) {
                        for (const block of content) {
                            if (block.type === 'text') {
                                text += block.text;
                            } else if (block.type === 'tool_use') {
                                toolCalls.push({
                                    id: block.id,
                                    name: block.name,
                                    input: summarizeToolInput(block.name, block.input),
                                });
                                trackFilesTouched(block.name, block.input, filesTouched);
                            } else if (block.type === 'thinking') {
                                hasThinking = true;
                            }
                        }
                    }

                    if (obj.message?.usage) {
                        totalInputTokens += obj.message.usage.input_tokens || 0;
                        totalOutputTokens += obj.message.usage.output_tokens || 0;
                        totalCacheRead += obj.message.usage.cache_read_input_tokens || 0;
                    }

                    messages.push({
                        type: 'assistant', uuid: obj.uuid, parentUuid: obj.parentUuid,
                        timestamp: obj.timestamp, model: obj.message?.model,
                        text, toolCalls: toolCalls.length ? toolCalls : undefined,
                        hasThinking,
                        usage: obj.message?.usage ? {
                            inputTokens: obj.message.usage.input_tokens,
                            outputTokens: obj.message.usage.output_tokens,
                            cacheRead: obj.message.usage.cache_read_input_tokens,
                        } : undefined,
                    });

                } else if (obj.type === 'system') {
                    messages.push({
                        type: 'system', subtype: obj.subtype,
                        content: obj.content, timestamp: obj.timestamp, level: obj.level,
                    });
                }
            } catch { /* skip */ }
        });

        rl.on('close', () => {
            let durationMs = 0;
            if (firstTimestamp && lastTimestamp) {
                durationMs = new Date(lastTimestamp) - new Date(firstTimestamp);
            }
            const costEstimate = (totalInputTokens * 15 + totalOutputTokens * 75 + totalCacheRead * 3.75) / 1_000_000;

            resolve({
                messages,
                summary: {
                    totalInputTokens, totalOutputTokens, totalCacheRead,
                    costEstimate: Math.round(costEstimate * 100) / 100,
                    durationMs, firstTimestamp, lastTimestamp,
                    filesRead: [...filesTouched.read],
                    filesWritten: [...filesTouched.written],
                    filesEdited: [...filesTouched.edited],
                    bashCommands: filesTouched.commands.slice(0, 50),
                },
            });
        });
        rl.on('error', () => resolve({ messages, summary: {} }));
    });
}

function trackFilesTouched(toolName, input, tracker) {
    if (!input) return;
    switch (toolName) {
        case 'Read': if (input.file_path) tracker.read.add(input.file_path); break;
        case 'Write': if (input.file_path) tracker.written.add(input.file_path); break;
        case 'Edit': if (input.file_path) tracker.edited.add(input.file_path); break;
        case 'Bash':
            if (input.description || input.command)
                tracker.commands.push(input.description || input.command?.slice(0, 120));
            break;
    }
}

function summarizeToolInput(toolName, input) {
    if (!input) return {};
    switch (toolName) {
        case 'Read': return { file: input.file_path, offset: input.offset, limit: input.limit };
        case 'Write': return { file: input.file_path, length: input.content?.length };
        case 'Edit': return { file: input.file_path, old: input.old_string?.slice(0, 80), new: input.new_string?.slice(0, 80) };
        case 'Bash': return { command: input.command?.slice(0, 200), description: input.description };
        case 'Grep': return { pattern: input.pattern, path: input.path, glob: input.glob };
        case 'Glob': return { pattern: input.pattern, path: input.path };
        case 'Agent': return { description: input.description, type: input.subagent_type };
        default:
            const summary = {};
            for (const [k, v] of Object.entries(input)) {
                summary[k] = (typeof v === 'string' && v.length > 100) ? v.slice(0, 100) + '...' : v;
            }
            return summary;
    }
}

export function initSessions(app) {
    const router = Router();

    // GET /api/sessions — list all sessions
    router.get('/', async (req, res) => {
        try {
            const projects = getProjectDirs();
            const sessions = [];

            for (const project of projects) {
                const files = getSessionFiles(project.fullPath);
                for (const file of files) {
                    const meta = await getCachedMeta(file.fullPath, file.modified);
                    sessions.push({
                        id: file.id, project: project.projectPath, projectDir: project.dirName,
                        slug: meta.slug, firstMessage: meta.firstUserMessage,
                        firstTimestamp: meta.firstTimestamp, lastTimestamp: meta.lastTimestamp,
                        version: meta.version, model: meta.model,
                        userMessages: meta.userMessageCount, assistantMessages: meta.assistantMessageCount,
                        toolUses: meta.toolUseCount, totalLines: meta.totalLines,
                        size: file.size, modified: file.modified,
                    });
                }
            }

            const archivedFiles = getArchivedSessionFiles();
            for (const file of archivedFiles) {
                const meta = await getCachedMeta(file.fullPath, file.modified);
                sessions.push({
                    id: file.id, project: 'archive', projectDir: 'archive',
                    slug: meta.slug, firstMessage: meta.firstUserMessage,
                    firstTimestamp: meta.firstTimestamp, lastTimestamp: meta.lastTimestamp,
                    version: meta.version, model: meta.model,
                    userMessages: meta.userMessageCount, assistantMessages: meta.assistantMessageCount,
                    toolUses: meta.toolUseCount, totalLines: meta.totalLines,
                    size: file.size, modified: file.modified, archived: true,
                });
            }

            sessions.sort((a, b) => new Date(b.modified) - new Date(a.modified));
            res.json(sessions);
        } catch (err) {
            res.status(500).json({ error: err.message });
        }
    });

    // GET /api/sessions/view-file
    router.get('/view-file', (req, res) => {
        const filePath = req.query.path;
        if (!filePath) return res.status(400).json({ error: 'path parameter required' });

        const resolved = resolve(filePath);
        const allowedRoots = getAllowedRoots();

        // If no roots configured, allow all paths (user's choice)
        if (allowedRoots.length > 0 && !allowedRoots.some(root => resolved.startsWith(root + '/'))) {
            return res.status(403).json({ error: 'Path outside allowed directories' });
        }

        try {
            const stat = statSync(resolved);
            if (stat.isDirectory()) {
                const files = readdirSync(resolved).filter(f => !f.startsWith('.')).slice(0, 100);
                return res.json({ path: filePath, isDirectory: true, files });
            }

            const ext = extname(resolved).toLowerCase();
            const binaryExts = ['.png', '.jpg', '.jpeg', '.gif', '.ico', '.pdf', '.zip', '.tar', '.gz', '.woff', '.woff2', '.ttf', '.eot', '.mp3', '.mp4', '.mov'];
            if (binaryExts.includes(ext)) {
                return res.json({ path: filePath, size: stat.size, binary: true, extension: ext });
            }

            const MAX_SIZE = 2 * 1024 * 1024;
            if (stat.size > MAX_SIZE) {
                const content = readFileSync(resolved, 'utf8').slice(0, MAX_SIZE);
                return res.json({ path: filePath, size: stat.size, extension: ext, truncated: true, content, shownBytes: MAX_SIZE, modified: stat.mtime });
            }

            const content = readFileSync(resolved, 'utf8');
            res.json({ path: filePath, size: stat.size, extension: ext, content, modified: stat.mtime });
        } catch {
            res.status(404).json({ error: 'File not found or unreadable', path: filePath });
        }
    });

    // Insights routes
    router.get('/insights', (req, res) => {
        const report = getLatestInsights();
        if (!report) return res.json({ hasReport: false });
        res.json({ ...report, hasReport: true });
    });

    router.post('/insights/generate', async (req, res) => {
        try {
            const projects = getProjectDirs();
            const allFiles = [];
            for (const project of projects) allFiles.push(...getSessionFiles(project.fullPath));
            allFiles.push(...getArchivedSessionFiles());
            allFiles.sort((a, b) => a.modified - b.modified);
            const report = await generateInsights(allFiles);
            res.json(report);
        } catch (err) {
            res.status(500).json({ error: err.message });
        }
    });

    // GET /api/sessions/:id
    router.get('/:id', async (req, res) => {
        try {
            const { id } = req.params;
            const { project } = req.query;
            const found = findSessionFile(id, project);
            if (!found) return res.status(404).json({ error: 'Session not found' });

            const result = await parseSession(found.filePath);
            const stat = statSync(found.filePath);
            res.json({ id, size: stat.size, modified: stat.mtime, messageCount: result.messages.length, messages: result.messages, summary: result.summary, archived: found.archived });
        } catch (err) {
            res.status(500).json({ error: err.message });
        }
    });

    // GET /api/sessions/:id/raw
    router.get('/:id/raw', (req, res) => {
        try {
            const { id } = req.params;
            const found = findSessionFile(id);
            if (!found) return res.status(404).json({ error: 'Session not found' });
            res.setHeader('Content-Type', 'application/x-ndjson');
            createReadStream(found.filePath).pipe(res);
        } catch (err) {
            res.status(500).json({ error: err.message });
        }
    });

    // POST /api/sessions/:id/archive
    router.post('/:id/archive', (req, res) => {
        const config = getConfig();
        try {
            const { id } = req.params;
            const found = findSessionFile(id);
            if (!found) return res.status(404).json({ error: 'Session not found' });
            if (found.archived) return res.status(400).json({ error: 'Already archived' });

            const dest = join(config.archiveDir, basename(found.filePath));
            mkdirSync(config.archiveDir, { recursive: true });
            renameSync(found.filePath, dest);
            metaCache.delete(found.filePath);
            res.json({ success: true, archived: true, path: dest });
        } catch (err) {
            res.status(500).json({ error: err.message });
        }
    });

    // POST /api/sessions/:id/unarchive
    router.post('/:id/unarchive', (req, res) => {
        const config = getConfig();
        try {
            const { id } = req.params;
            const { project } = req.body;
            const found = findSessionFile(id);
            if (!found) return res.status(404).json({ error: 'Session not found' });
            if (!found.archived) return res.status(400).json({ error: 'Not archived' });

            let destDir;
            if (project) {
                destDir = join(config.claudeDir, 'projects', project);
            } else {
                const projects = getProjectDirs();
                destDir = projects.length ? projects[0].fullPath : join(config.claudeDir, 'projects', 'restored');
            }
            mkdirSync(destDir, { recursive: true });
            const dest = join(destDir, basename(found.filePath));
            renameSync(found.filePath, dest);
            metaCache.delete(found.filePath);
            res.json({ success: true, archived: false, path: dest });
        } catch (err) {
            res.status(500).json({ error: err.message });
        }
    });

    // DELETE /api/sessions/:id
    router.delete('/:id', (req, res) => {
        try {
            const { id } = req.params;
            const found = findSessionFile(id);
            if (!found) return res.status(404).json({ error: 'Session not found' });
            unlinkSync(found.filePath);
            metaCache.delete(found.filePath);
            res.json({ success: true, deleted: true });
        } catch (err) {
            res.status(500).json({ error: err.message });
        }
    });

    // POST /api/sessions/:id/analyze
    router.post('/:id/analyze', async (req, res) => {
        const config = getConfig();
        try {
            const { id } = req.params;
            const found = findSessionFile(id);
            if (!found) return res.status(404).json({ error: 'Session not found' });

            const report = await analyzeSession(found.filePath);
            mkdirSync(config.reportsDir, { recursive: true });
            writeFileSync(join(config.reportsDir, `${id}.json`), JSON.stringify(report, null, 2));
            res.json(report);
        } catch (err) {
            res.status(500).json({ error: err.message });
        }
    });

    // GET /api/sessions/:id/report
    router.get('/:id/report', (req, res) => {
        const config = getConfig();
        try {
            const { id } = req.params;
            const reportPath = join(config.reportsDir, `${id}.json`);
            if (!existsSync(reportPath)) return res.status(404).json({ error: 'No report', hasReport: false });
            const report = JSON.parse(readFileSync(reportPath, 'utf8'));
            res.json({ ...report, hasReport: true });
        } catch (err) {
            res.status(500).json({ error: err.message });
        }
    });

    app.use('/api/sessions', router);
    console.log('[Sessions] Routes mounted at /api/sessions/');
}
