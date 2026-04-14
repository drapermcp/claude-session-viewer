/**
 * Claude Session Viewer — Standalone Server
 *
 * Browse, search, bookmark, analyze, and mine insights
 * from your Claude Code conversations.
 *
 * Usage:
 *   npm start        — start the server
 *   npm run dev      — start with auto-reload
 */

import express from 'express';
import { dirname, join } from 'path';
import { fileURLToPath } from 'url';
import { loadConfig, saveConfig } from './src/config.js';
import { initSessions } from './src/sessions.js';

const __dirname = dirname(fileURLToPath(import.meta.url));
const config = loadConfig();
const app = express();

app.use(express.json());
app.use(express.static(join(__dirname, 'public')));

// Mount session routes
initSessions(app);

// Config API
app.get('/api/config', (req, res) => {
    const c = loadConfig();
    // Don't expose the full API key
    res.json({
        claudeDir: c.claudeDir,
        port: c.port,
        archiveDir: c.archiveDir,
        reportsDir: c.reportsDir,
        allowedRoots: c.allowedRoots,
        analysisModel: c.analysisModel,
        hasApiKey: !!c.xaiApiKey,
    });
});

app.post('/api/config', (req, res) => {
    saveConfig(req.body);
    res.json({ success: true });
});

// Root redirect
app.get('/', (req, res) => {
    res.redirect('/sessions');
});

app.get('/sessions', (req, res) => {
    res.sendFile(join(__dirname, 'public', 'index.html'));
});

app.get('/settings', (req, res) => {
    res.sendFile(join(__dirname, 'public', 'settings.html'));
});

const PORT = config.port || 3456;
app.listen(PORT, () => {
    console.log(`
  Claude Session Viewer
  ─────────────────────
  http://localhost:${PORT}

  Sessions:  ${config.claudeDir}/projects/
  Archive:   ${config.archiveDir}
  Reports:   ${config.reportsDir}
  Analysis:  ${config.xaiApiKey ? 'configured' : 'not configured (add API key in settings)'}
`);
});
