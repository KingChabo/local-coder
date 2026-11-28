'use strict';
const fs = require('fs');
const os = require('os');
const path = require('path');

const APP_DIR = path.join(__dirname, '..');
const CONFIG_DIR = process.env.LOCAL_CODER_CONFIG_DIR || path.join(os.homedir(), '.config', 'local-coder');
const SETTINGS_PATH = path.join(CONFIG_DIR, 'settings.json');

/** Godot binary: `godot` / `godot4` on PATH, else ~/.local/bin/godot, else '' (Godot checks are then skipped). */
function detectGodot() {
  const fs = require('fs');
  const path = require('path');
  const os = require('os');
  const dirs = String(process.env.PATH || '').split(path.delimiter).concat([path.join(os.homedir(), '.local', 'bin')]);
  for (const d of dirs) for (const n of ['godot', 'godot4']) {
    const p = path.join(d, n);
    try { if (fs.statSync(p).isFile()) return p; } catch (_) { /* not here */ }
  }
  return '';
}

const DEFAULTS = {
  backend: 'ollama',
  ollamaUrl: 'http://127.0.0.1:11434',
  chatModel: 'local-coder-reap',
  fimModel: 'qwen2.5-coder:1.5b',
  draftModel: '',
  embedModel: 'nomic-embed-text',
  llamacppVariant: 'cpu',
  gpuLayers: 0,
  threads: 6,
  contextSize: 16384,
  kvCacheType: 'q8_0',
  temperature: 0.2,
  autocomplete: true,
  autocompleteDelayMs: 120,
  autocompleteMaxTokens: 64,
  keepAlive: '30m',
  theme: 'system',
  autoCheck: true,
  teamMode: true,
  saveChatLog: true,
  webSearch: true,
  adaptiveTeam: true,        // team mode: skip planner for small one-file tasks, skip reviewer for tiny/verified changes
  verifyBeforeReview: true,  // team mode: run the project's tests + checks before the review, reviewer/fixer get the output
  allowedCommands: [],
  godotPath: detectGodot(),
};

let cache = null;
const listeners = [];

function load() {
  let file = {};
  try {
    const parsed = JSON.parse(fs.readFileSync(SETTINGS_PATH, 'utf8'));
    if (parsed && typeof parsed === 'object') file = parsed;
  } catch (e) {
    if (e.code !== 'ENOENT') console.warn('[settings] could not read ' + SETTINGS_PATH + ': ' + e.message);
  }
  return Object.assign({}, DEFAULTS, file);
}

function get() {
  if (!cache) cache = load();
  return Object.assign({}, cache);
}

function save(obj) {
  fs.mkdirSync(path.dirname(SETTINGS_PATH), { recursive: true });
  const tmp = SETTINGS_PATH + '.' + process.pid + '.tmp';
  fs.writeFileSync(tmp, JSON.stringify(obj, null, 2));
  fs.renameSync(tmp, SETTINGS_PATH);
}

function set(patch) {
  const merged = Object.assign({}, get(), patch || {});
  save(merged);
  cache = merged;
  const out = Object.assign({}, merged);
  for (const cb of listeners.slice()) {
    try { cb(out); } catch (e) { console.warn('[settings] listener error: ' + e.message); }
  }
  return out;
}

function onChange(cb) {
  listeners.push(cb);
  return () => { const i = listeners.indexOf(cb); if (i >= 0) listeners.splice(i, 1); };
}

// In-memory override (not saved); used by bench. Pass null to clear.
function override(patch) {
  cache = patch ? Object.assign({}, get(), patch) : null;
}

function resolveModelPath(p) {
  if (!p) return p;
  return path.isAbsolute(p) ? p : path.resolve(APP_DIR, p);
}

module.exports = { get, set, DEFAULTS, onChange, resolveModelPath, override, SETTINGS_PATH, CONFIG_DIR, APP_DIR };
