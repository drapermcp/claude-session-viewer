/**
 * Session Analysis — Pattern matching against incompleteness
 *
 * Compresses a Claude Code session JSONL into a dependency-preserving
 * representation, sends it to an LLM for analysis, and returns a structured
 * report of broken dependency chains, incomplete work, and unwired connections.
 */

import { createReadStream } from 'fs';
import { createInterface } from 'readline';
import { getConfig } from './config.js';

const MAX_CONTEXT_CHARS = 2000000; // Grok has 1M token context — generous budget

/**
 * Compress a session JSONL into a structured representation that preserves
 * the dependency graph while fitting in a context window.
 *
 * Keeps: all user messages, assistant text, tool calls with file paths,
 * chronological flow, decision points.
 * Drops: tool result contents (too large), token usage metadata, UUIDs.
 */
export async function compressSession(filePath) {
    return new Promise((resolve) => {
        const compressed = {
            messages: [],
            filesRead: new Set(),
            filesWritten: new Set(),
            filesEdited: new Set(),
            bashCommands: [],
            totalUserMessages: 0,
            totalAssistantMessages: 0,
            totalToolCalls: 0,
        };

        const rl = createInterface({
            input: createReadStream(filePath, { encoding: 'utf8' }),
            crlfDelay: Infinity,
        });

        let charBudget = MAX_CONTEXT_CHARS;
        let msgIndex = 0;

        rl.on('line', (line) => {
            if (charBudget <= 0) return;

            try {
                const obj = JSON.parse(line);

                if (obj.type === 'user' && obj.message?.role === 'user') {
                    compressed.totalUserMessages++;
                    const content = obj.message.content;
                    let text = '';

                    if (typeof content === 'string') {
                        text = content;
                    } else if (Array.isArray(content)) {
                        // Skip tool results in user messages — they're huge
                        // but note that they existed
                        const toolResults = content.filter(b => b.type === 'tool_result');
                        if (toolResults.length) {
                            text = `[${toolResults.length} tool result(s) received]`;
                        }
                    }

                    if (text) {
                        const entry = { idx: msgIndex++, role: 'user', time: obj.timestamp, text };
                        const size = JSON.stringify(entry).length;
                        if (size < charBudget) {
                            compressed.messages.push(entry);
                            charBudget -= size;
                        }
                    }

                } else if (obj.type === 'assistant') {
                    compressed.totalAssistantMessages++;
                    const content = obj.message?.content || [];
                    let text = '';
                    let tools = [];

                    if (Array.isArray(content)) {
                        for (const block of content) {
                            if (block.type === 'text') {
                                text += block.text;
                            } else if (block.type === 'tool_use') {
                                compressed.totalToolCalls++;
                                const tool = { name: block.name };

                                // Extract key info per tool type
                                switch (block.name) {
                                    case 'Read':
                                        tool.file = block.input?.file_path;
                                        if (tool.file) compressed.filesRead.add(tool.file);
                                        break;
                                    case 'Write':
                                        tool.file = block.input?.file_path;
                                        tool.contentLength = block.input?.content?.length;
                                        if (tool.file) compressed.filesWritten.add(tool.file);
                                        break;
                                    case 'Edit':
                                        tool.file = block.input?.file_path;
                                        tool.old = block.input?.old_string?.slice(0, 120);
                                        tool.new = block.input?.new_string?.slice(0, 120);
                                        if (tool.file) compressed.filesEdited.add(tool.file);
                                        break;
                                    case 'Bash':
                                        tool.command = block.input?.command?.slice(0, 200);
                                        tool.description = block.input?.description;
                                        if (tool.description) compressed.bashCommands.push(tool.description);
                                        break;
                                    case 'Grep':
                                        tool.pattern = block.input?.pattern;
                                        tool.path = block.input?.path;
                                        break;
                                    case 'Glob':
                                        tool.pattern = block.input?.pattern;
                                        tool.path = block.input?.path;
                                        break;
                                    case 'Agent':
                                        tool.description = block.input?.description;
                                        tool.type = block.input?.subagent_type;
                                        break;
                                    default:
                                        // Generic: just note the tool name
                                        break;
                                }
                                tools.push(tool);
                            }
                            // Skip thinking blocks — they're internal
                        }
                    }

                    // Truncate very long assistant text
                    if (text.length > 3000) {
                        text = text.slice(0, 2500) + '\n[... truncated ...]\n' + text.slice(-500);
                    }

                    if (text || tools.length) {
                        const entry = {
                            idx: msgIndex++,
                            role: 'assistant',
                            time: obj.timestamp,
                            ...(text ? { text } : {}),
                            ...(tools.length ? { tools } : {}),
                        };
                        const size = JSON.stringify(entry).length;
                        if (size < charBudget) {
                            compressed.messages.push(entry);
                            charBudget -= size;
                        }
                    }
                }
                // Skip system messages — they're noise for analysis
            } catch { /* skip malformed */ }
        });

        rl.on('close', () => {
            resolve({
                messageCount: compressed.messages.length,
                totalUserMessages: compressed.totalUserMessages,
                totalAssistantMessages: compressed.totalAssistantMessages,
                totalToolCalls: compressed.totalToolCalls,
                filesRead: [...compressed.filesRead],
                filesWritten: [...compressed.filesWritten],
                filesEdited: [...compressed.filesEdited],
                bashCommands: compressed.bashCommands.slice(0, 100),
                messages: compressed.messages,
                charBudgetRemaining: charBudget,
            });
        });

        rl.on('error', () => resolve({ messages: [], error: 'Failed to read session file' }));
    });
}

const ANALYSIS_PROMPT = `You are analyzing a Claude Code work session. The session has been compressed into a structured representation that preserves the dependency graph: every file read/written/edited, every user request, every assistant decision, and the chronological flow.

Your job is to find **broken dependency chains** — things that were started, discussed, or partially built but not fully connected. This is pattern matching against incompleteness.

Look for these specific patterns:

1. **Created but not wired**: A file, function, or spec was written but never referenced where it needs to be (config files, imports, registries, boot sequences).

2. **Documented but not implemented**: A duty, feature, or behavior was described in documentation or discussion but the corresponding code was never written.

3. **Updated in one place, missed in another**: When a system has multiple authority documents (charter + registry, config + code, schema + migration), one was updated but the paired document was not.

4. **TODOs mentioned but not completed**: The user or assistant explicitly mentioned something that needs to be done, but the session ended without doing it.

5. **Tests not written or run**: Code was written but tests were neither created nor executed.

6. **Error paths abandoned**: An error or issue was encountered, a workaround was applied, but the root cause was never addressed.

7. **Scope drift items**: Work that was discussed or started but then dropped when focus shifted — neither completed nor explicitly deferred.

For each finding, provide:
- **Pattern**: Which of the 7 patterns above
- **What**: Specific description of the gap
- **Where**: File paths or components involved
- **Severity**: critical (will break something), important (should be done), minor (nice to have)
- **Suggested action**: What specifically needs to be done to close the gap

Also provide:
- **Session summary**: 2-3 sentences describing what was accomplished
- **Completion score**: 0-100 estimate of how complete the session's work is (100 = everything discussed was fully implemented and wired in)

Respond in JSON format:
{
  "summary": "...",
  "completionScore": 85,
  "findings": [
    {
      "pattern": "created-not-wired",
      "what": "...",
      "where": ["file1.js", "file2.js"],
      "severity": "important",
      "suggestedAction": "..."
    }
  ],
  "totalFindings": 5,
  "criticalCount": 1,
  "importantCount": 3,
  "minorCount": 1
}`;

/**
 * Run the analysis: compress session, send to LLM, parse response.
 */
export async function analyzeSession(filePath) {
    const config = getConfig();

    if (!config.xaiApiKey) {
        return { error: 'No API key configured. Add your XAI API key in Settings.' };
    }

    // Step 1: Compress
    const compressed = await compressSession(filePath);
    if (compressed.error) {
        return { error: compressed.error };
    }

    // Step 2: Build the prompt
    const sessionContext = JSON.stringify({
        stats: {
            userMessages: compressed.totalUserMessages,
            assistantMessages: compressed.totalAssistantMessages,
            toolCalls: compressed.totalToolCalls,
            filesRead: compressed.filesRead.length,
            filesWritten: compressed.filesWritten.length,
            filesEdited: compressed.filesEdited.length,
        },
        filesRead: compressed.filesRead,
        filesWritten: compressed.filesWritten,
        filesEdited: compressed.filesEdited,
        conversation: compressed.messages,
    }, null, 1);

    // Step 3: Call LLM via OpenAI-compatible API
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
                { role: 'system', content: ANALYSIS_PROMPT },
                { role: 'user', content: `Here is the compressed session to analyze:\n\n${sessionContext}` },
            ],
            max_tokens: 8192,
            temperature: 0.3,
        }),
    });

    const resp = await apiRes.json();
    const elapsed = Date.now() - startTime;
    const rawText = resp.choices?.[0]?.message?.content || '';

    // Step 4: Parse JSON response
    let report;
    try {
        // Strip markdown fences if present
        const jsonStr = rawText.replace(/^```json?\n?/m, '').replace(/\n?```$/m, '').trim();
        report = JSON.parse(jsonStr);
    } catch {
        report = {
            summary: 'Analysis completed but response was not valid JSON.',
            rawResponse: rawText,
            completionScore: null,
            findings: [],
        };
    }

    // Add metadata
    report.analyzedAt = new Date().toISOString();
    report.elapsedMs = elapsed;
    report.model = model;
    const usage = resp.usage;
    report.usage = usage ? {
        inputTokens: usage.prompt_tokens || 0,
        outputTokens: usage.completion_tokens || 0,
        cacheRead: 0,
    } : null;
    // Grok pricing: $5/M input, $25/M output
    report.costEstimate = usage
        ? Math.round(((usage.prompt_tokens * 5 + usage.completion_tokens * 25) / 1_000_000) * 100) / 100
        : null;
    report.sessionStats = {
        userMessages: compressed.totalUserMessages,
        assistantMessages: compressed.totalAssistantMessages,
        toolCalls: compressed.totalToolCalls,
        filesRead: compressed.filesRead.length,
        filesWritten: compressed.filesWritten.length,
        filesEdited: compressed.filesEdited.length,
        compressedMessages: compressed.messageCount,
    };

    return report;
}
