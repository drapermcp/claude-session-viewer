/**
 * Configuration management for Claude Session Viewer.
 *
 * Settings stored in config.json in the app root.
 * Auto-detects Claude Code installation on first run.
 */

import { readFileSync, writeFileSync, existsSync, mkdirSync } from 'fs';
import { join, dirname } from 'path';
import { homedir } from 'os';
import { fileURLToPath } from 'url';

const __dirname = dirname(fileURLToPath(import.meta.url));
const CONFIG_PATH = join(__dirname, '..', 'config.json');

const DEFAULTS = {
    // Claude Code session storage
    claudeDir: join(homedir(), '.claude'),

    // Port for the web server
    port: 3456,

    // Archive directory for moved sessions
    archiveDir: join(homedir(), '.claude-session-viewer', 'archive'),

    // Reports directory for analysis results
    reportsDir: join(homedir(), '.claude-session-viewer', 'reports'),

    // Directories allowed for the file viewer (empty = auto from session paths)
    allowedRoots: [],

    // API key for session analysis (XAI/Grok)
    xaiApiKey: '',

    // Analysis model
    analysisModel: 'grok-4-1-fast',
};

let config = null;

export function loadConfig() {
    if (config) return config;

    if (existsSync(CONFIG_PATH)) {
        try {
            const saved = JSON.parse(readFileSync(CONFIG_PATH, 'utf8'));
            config = { ...DEFAULTS, ...saved };
        } catch {
            config = { ...DEFAULTS };
        }
    } else {
        config = { ...DEFAULTS };
    }

    // Ensure directories exist
    mkdirSync(config.archiveDir, { recursive: true });
    mkdirSync(config.reportsDir, { recursive: true });

    return config;
}

export function saveConfig(updates) {
    config = { ...loadConfig(), ...updates };

    // Don't save defaults that match — keep config.json clean
    const toSave = {};
    for (const [key, value] of Object.entries(config)) {
        if (JSON.stringify(value) !== JSON.stringify(DEFAULTS[key])) {
            toSave[key] = value;
        }
    }

    writeFileSync(CONFIG_PATH, JSON.stringify(toSave, null, 2));
    return config;
}

export function getConfig() {
    return loadConfig();
}

export function isConfigured() {
    const c = loadConfig();
    // Minimally configured if Claude dir exists
    return existsSync(join(c.claudeDir, 'projects'));
}

/**
 * Auto-detect configuration from the system.
 */
export function autoDetect() {
    const c = loadConfig();
    const detected = {};

    // Check standard Claude Code location
    const claudeDir = join(homedir(), '.claude');
    if (existsSync(join(claudeDir, 'projects'))) {
        detected.claudeDir = claudeDir;
        detected.claudeDirFound = true;
    }

    detected.projectsDir = join(detected.claudeDir || c.claudeDir, 'projects');
    return detected;
}
