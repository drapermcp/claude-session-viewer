/**
 * Session Insights — Intent Mining & Cross-Session Analysis
 *
 * Extracts patterns from user messages across all sessions:
 * - Topic clusters (what subjects come up most)
 * - Request patterns (build, fix, research, explain)
 * - Dropped threads (mentioned but never followed up)
 * - File hotspots (most-touched files/directories)
 * - Session arc patterns (how sessions flow)
 */

import { readFileSync, writeFileSync, existsSync, mkdirSync } from 'fs';
import { createReadStream } from 'fs';
import { createInterface } from 'readline';
import { join } from 'path';
import { getConfig } from './config.js';

/**
 * Extract all user messages from a single session JSONL.
 * Returns lightweight message objects with just text, timestamp, and session context.
 */
async function extractUserMessages(filePath) {
    return new Promise((resolve) => {
        const messages = [];
        let slug = null;
        let sessionStart = null;
        let sessionEnd = null;
        const filesRead = new Set();
        const filesWritten = new Set();
        const filesEdited = new Set();

        const rl = createInterface({
            input: createReadStream(filePath, { encoding: 'utf8' }),
            crlfDelay: Infinity,
        });

        rl.on('line', (line) => {
            try {
                const obj = JSON.parse(line);

                if (!slug && obj.slug) slug = obj.slug;
                if (obj.timestamp) {
                    if (!sessionStart) sessionStart = obj.timestamp;
                    sessionEnd = obj.timestamp;
                }

                if (obj.type === 'user' && obj.message?.role === 'user') {
                    const content = obj.message.content;
                    if (typeof content === 'string' && content.trim()) {
                        messages.push({
                            text: content,
                            time: obj.timestamp,
                        });
                    }
                } else if (obj.type === 'assistant') {
                    const content = obj.message?.content || [];
                    if (Array.isArray(content)) {
                        for (const block of content) {
                            if (block.type === 'tool_use') {
                                const input = block.input || {};
                                switch (block.name) {
                                    case 'Read':
                                        if (input.file_path) filesRead.add(input.file_path);
                                        break;
                                    case 'Write':
                                        if (input.file_path) filesWritten.add(input.file_path);
                                        break;
                                    case 'Edit':
                                        if (input.file_path) filesEdited.add(input.file_path);
                                        break;
                                }
                            }
                        }
                    }
                }
            } catch { /* skip */ }
        });

        rl.on('close', () => {
            resolve({
                slug,
                sessionStart,
                sessionEnd,
                userMessages: messages,
                filesRead: [...filesRead],
                filesWritten: [...filesWritten],
                filesEdited: [...filesEdited],
            });
        });

        rl.on('error', () => resolve({ slug, userMessages: [], filesRead: [], filesWritten: [], filesEdited: [] }));
    });
}

/**
 * Compute local statistics without LLM — file hotspots, basic counts, timeline.
 */
function computeLocalStats(sessionExtracts) {
    const fileReadCounts = {};
    const fileWriteCounts = {};
    const fileEditCounts = {};
    const sessionTimeline = [];
    let totalUserMessages = 0;

    for (const session of sessionExtracts) {
        totalUserMessages += session.userMessages.length;

        sessionTimeline.push({
            slug: session.slug,
            start: session.sessionStart,
            end: session.sessionEnd,
            messageCount: session.userMessages.length,
        });

        for (const f of session.filesRead) {
            fileReadCounts[f] = (fileReadCounts[f] || 0) + 1;
        }
        for (const f of session.filesWritten) {
            fileWriteCounts[f] = (fileWriteCounts[f] || 0) + 1;
        }
        for (const f of session.filesEdited) {
            fileEditCounts[f] = (fileEditCounts[f] || 0) + 1;
        }
    }

    // Sort by frequency
    const sortByCount = obj => Object.entries(obj)
        .sort((a, b) => b[1] - a[1])
        .slice(0, 30)
        .map(([path, count]) => ({ path, count }));

    // Directory hotspots — aggregate file paths to parent directories
    const dirCounts = {};
    const allFiles = { ...fileReadCounts };
    for (const [f, c] of Object.entries(fileWriteCounts)) allFiles[f] = (allFiles[f] || 0) + c;
    for (const [f, c] of Object.entries(fileEditCounts)) allFiles[f] = (allFiles[f] || 0) + c;
    for (const [f, c] of Object.entries(allFiles)) {
        const parts = f.split('/');
        // Aggregate at 3-4 levels deep
        for (let depth = 3; depth <= Math.min(parts.length - 1, 5); depth++) {
            const dir = parts.slice(0, depth).join('/');
            dirCounts[dir] = (dirCounts[dir] || 0) + c;
        }
    }

    return {
        totalSessions: sessionExtracts.length,
        totalUserMessages,
        fileHotspots: {
            read: sortByCount(fileReadCounts),
            written: sortByCount(fileWriteCounts),
            edited: sortByCount(fileEditCounts),
        },
        directoryHotspots: Object.entries(dirCounts)
            .sort((a, b) => b[1] - a[1])
            .slice(0, 20)
            .map(([path, count]) => ({ path, count })),
        timeline: sessionTimeline.sort((a, b) => new Date(a.start || 0) - new Date(b.start || 0)),
    };
}

/**
 * Compress user messages for LLM analysis.
 * Groups by session, truncates individual messages, fits within token budget.
 */
function compressForAnalysis(sessionExtracts, maxChars = 800000) {
    const compressed = [];
    let budget = maxChars;

    for (const session of sessionExtracts) {
        const sessionBlock = {
            session: session.slug,
            date: session.sessionStart,
            filesWritten: session.filesWritten.slice(0, 20),
            filesEdited: session.filesEdited.slice(0, 20),
            messages: [],
        };

        for (const msg of session.userMessages) {
            // Truncate long messages
            const text = msg.text.length > 500
                ? msg.text.slice(0, 400) + ' [...] ' + msg.text.slice(-100)
                : msg.text;
            sessionBlock.messages.push(text);
        }

        const size = JSON.stringify(sessionBlock).length;
        if (size < budget) {
            compressed.push(sessionBlock);
            budget -= size;
        } else if (budget > 1000) {
            // Truncate this session's messages to fit
            while (sessionBlock.messages.length > 2 && JSON.stringify(sessionBlock).length > budget) {
                sessionBlock.messages.splice(Math.floor(sessionBlock.messages.length / 2), 1);
            }
            compressed.push(sessionBlock);
            break;
        }
    }

    return compressed;
}

const INSIGHTS_PROMPT = `You are analyzing the complete history of a user's Claude Code sessions. You have all of their messages across multiple sessions, along with which files were created and edited.

Your job is to mine this corpus for patterns that reveal:

1. **Topic Clusters**: Group the user's work into 5-10 major themes/projects. For each, give a name, description, which sessions it appears in, and an estimated percentage of total attention.

2. **Request Patterns**: Categorize the types of work requested. Common categories: build/create, fix/debug, research/explain, configure/deploy, refactor, design/plan. Show distribution.

3. **Dropped Threads**: Things the user mentioned wanting to do, asked about, or started discussing — but that never appeared again in later sessions. These are potential forgotten priorities. Only flag things that seem genuinely important, not casual remarks.

4. **Evolution Arcs**: How has the user's focus shifted over time? What was dominant early vs. late? Any clear phase transitions?

5. **Recurring Friction**: Issues, errors, or complaints that appear across multiple sessions. Patterns of re-doing work or revisiting the same problems.

Respond in JSON:
{
  "topicClusters": [
    { "name": "...", "description": "...", "sessions": ["slug1", "slug2"], "attentionPercent": 25 }
  ],
  "requestPatterns": [
    { "type": "build", "percent": 40, "examples": ["brief example 1", "brief example 2"] }
  ],
  "droppedThreads": [
    { "topic": "...", "lastMentionedSession": "slug", "significance": "high|medium|low", "context": "..." }
  ],
  "evolutionArcs": [
    { "phase": "...", "timeframe": "...", "description": "..." }
  ],
  "recurringFriction": [
    { "issue": "...", "frequency": 3, "sessions": ["slug1", "slug2", "slug3"] }
  ],
  "summary": "2-3 sentence overview of the user's work patterns"
}`;

/**
 * Run full insights analysis: extract all sessions, compute local stats, LLM analysis.
 */
export async function generateInsights(sessionFiles) {
    const config = getConfig();

    if (!config.xaiApiKey) {
        return { error: 'No API key configured. Add your XAI API key in Settings.' };
    }

    // Step 1: Extract user messages from all sessions
    const extracts = [];
    for (const file of sessionFiles) {
        const extract = await extractUserMessages(file.fullPath);
        extract.id = file.id;
        extracts.push(extract);
    }

    // Step 2: Local stats (no LLM needed)
    const localStats = computeLocalStats(extracts);

    // Step 3: Compress for LLM
    const compressed = compressForAnalysis(extracts);

    // Step 4: Send to LLM
    const model = config.analysisModel || 'grok-4-1-fast';
    const startTime = Date.now();
    const apiRes = await fetch('https://api.x.ai/v1/chat/completions', {
        method: 'POST',
        headers: {
            'Content-Type': 'application/json',
            'Authorization': `Bearer ${config.xaiApiKey}`,
        },
        body: JSON.stringify({
            model,
            messages: [
                { role: 'system', content: INSIGHTS_PROMPT },
                { role: 'user', content: `Here are all user messages across ${extracts.length} Claude Code sessions:\n\n${JSON.stringify(compressed, null, 1)}` },
            ],
            max_tokens: 8192,
            temperature: 0.3,
        }),
    });

    const resp = await apiRes.json();
    const elapsed = Date.now() - startTime;
    const rawText = resp.choices?.[0]?.message?.content || '';

    // Step 5: Parse
    let insights;
    try {
        const jsonStr = rawText.replace(/^```json?\n?/m, '').replace(/\n?```$/m, '').trim();
        insights = JSON.parse(jsonStr);
    } catch {
        insights = {
            summary: 'Analysis completed but response was not valid JSON.',
            rawResponse: rawText,
            topicClusters: [],
            requestPatterns: [],
            droppedThreads: [],
            evolutionArcs: [],
            recurringFriction: [],
        };
    }

    // Combine
    const report = {
        ...insights,
        localStats,
        generatedAt: new Date().toISOString(),
        model,
        elapsedMs: elapsed,
        usage: resp.usage ? {
            inputTokens: resp.usage.prompt_tokens || 0,
            outputTokens: resp.usage.completion_tokens || 0,
        } : null,
        costEstimate: resp.usage
            ? Math.round(((resp.usage.prompt_tokens * 5 + resp.usage.completion_tokens * 25) / 1_000_000) * 100) / 100
            : null,
        sessionsAnalyzed: extracts.length,
        totalUserMessages: localStats.totalUserMessages,
    };

    // Save
    const reportsDir = config.reportsDir;
    mkdirSync(reportsDir, { recursive: true });
    const reportPath = join(reportsDir, 'insights-latest.json');
    writeFileSync(reportPath, JSON.stringify(report, null, 2));

    return report;
}

/**
 * Get the latest saved insights report.
 */
export function getLatestInsights() {
    const config = getConfig();
    const reportPath = join(config.reportsDir, 'insights-latest.json');
    if (!existsSync(reportPath)) return null;
    try {
        return JSON.parse(readFileSync(reportPath, 'utf8'));
    } catch {
        return null;
    }
}
