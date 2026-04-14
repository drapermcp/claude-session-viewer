# Claude Session Viewer

Browse, search, bookmark, analyze, and mine insights from your [Claude Code](https://claude.ai/code) conversations.

![MIT License](https://img.shields.io/badge/license-MIT-blue.svg)

## Features

- **Session Browser** — Browse all your Claude Code sessions with sidebar navigation, date grouping, and project filtering
- **Full Conversation View** — See every message, tool call, and system event with syntax-highlighted file previews
- **Search** — Filter sessions in the sidebar, search within conversations with match highlighting (Cmd+F)
- **Bookmarks & Tags** — Bookmark important messages, tag sessions for organization
- **Custom Session Names** — Replace random session slugs with meaningful names
- **File Viewer** — Click any file path to view its contents in a slide-over panel with syntax highlighting
- **Session Analysis** — AI-powered incompleteness detection finds broken dependency chains, dropped threads, and unwired code
- **Cross-Session Insights** — Mine patterns across all sessions: topic clusters, request patterns, evolution arcs, recurring friction
- **Archive & Delete** — Archive sessions you're done with, permanently delete when needed
- **Resume Command** — One-click copy of `claude --resume SESSION_ID` to continue any session
- **Export** — Download any conversation as Markdown
- **Keyboard Navigation** — Arrow keys to browse sessions, B to bookmark, Esc to close panels

## Quick Start

```bash
# Clone the repo
git clone https://github.com/drapermcp/claude-session-viewer.git
cd claude-session-viewer

# Install dependencies
npm install

# Start the server
npm start
```

Open [http://localhost:3456](http://localhost:3456) in your browser.

The viewer auto-detects your Claude Code sessions from `~/.claude/projects/`.

## Configuration

Visit [http://localhost:3456/settings](http://localhost:3456/settings) to configure:

- **Claude Directory** — Path to your `.claude` directory (auto-detected)
- **XAI API Key** — Required for session analysis and insights ([get one at console.x.ai](https://console.x.ai))
- **Analysis Model** — Default: `grok-4-1-fast` (fast and affordable)
- **Archive/Reports Directories** — Where archived sessions and analysis reports are stored
- **Port** — Web server port (default: 3456)

Settings are stored in `config.json` in the app directory (gitignored).

## Session Analysis

Click **Analyze** on any session to run an AI-powered incompleteness scan. It finds:

1. **Created but not wired** — Files written but never imported/referenced
2. **Documented but not implemented** — Features described but not coded
3. **Updated in one place, missed in another** — Paired documents out of sync
4. **TODOs not completed** — Mentioned but not done
5. **Tests not written** — Code without test coverage
6. **Error paths abandoned** — Workarounds without root-cause fixes
7. **Scope drift** — Work started then dropped without being deferred

Each session gets a **completion score** (0-100) and actionable findings.

## Cross-Session Insights

Click **Insights** in the header to analyze patterns across all your sessions:

- **Topic Clusters** — What themes dominate your work
- **Request Patterns** — Build vs. fix vs. research vs. deploy distribution
- **Dropped Threads** — Important topics mentioned but never revisited
- **Evolution Arcs** — How your focus has shifted over time
- **Recurring Friction** — Problems that keep coming back
- **File Hotspots** — Most-touched files and directories

## Development

```bash
# Start with auto-reload
npm run dev
```

## How It Works

Claude Session Viewer reads the JSONL session files that Claude Code stores in `~/.claude/projects/`. It parses each session to extract messages, tool calls, file operations, token usage, and cost estimates. Everything runs locally — your session data never leaves your machine (except when you explicitly run analysis, which sends a compressed version to the configured LLM API).

## License

MIT
