'use strict';
// First-run / setup check: is everything the app needs there? Never installs or starts anything; every failed check
// carries a one-line fix the user can run themselves.
//   runChecks({ settings, appDir, sandboxed? }) -> { ok: bool, checks: [{ id, label, status: 'ok'|'warn'|'fail', detail, fix? }] }
const fs = require('fs');
const os = require('os');
const path = require('path');
const { spawnSync } = require('child_process');

function which(bin) {
  const dirs = String(process.env.PATH || '').split(path.delimiter).concat([path.join(os.homedir(), '.local', 'bin'), '/usr/local/bin', '/usr/bin', '/bin']);
  for (const d of dirs) {
    if (!d) continue;
    const f = path.join(d, bin);
    try { fs.accessSync(f, fs.constants.X_OK); if (fs.statSync(f).isFile()) return f; } catch (_) { /* next */ }
  }
  return null;
}

async function getJson(url, ms = 3000) {
  const res = await fetch(url, { signal: AbortSignal.timeout(ms) });
  if (!res.ok) throw new Error('HTTP ' + res.status);
  return res.json();
}

const hasTag = (tags, name) => tags.includes(name) || (!String(name).includes(':') && tags.includes(name + ':latest'));

/** Memory the OS could give us right now (MemAvailable), in GB. */
function availableGb() {
  try {
    const m = /MemAvailable:\s+(\d+) kB/.exec(fs.readFileSync('/proc/meminfo', 'utf8'));
    if (m) return Number(m[1]) / 1048576;
  } catch (_) { /* not linux */ }
  return os.freemem() / 1073741824;
}

/** Chromium sandbox: 'ok' when chrome-sandbox is root-owned setuid, else the app runs with --no-sandbox. */
function sandboxState(appDir, sandboxed) {
  const sb = path.join(appDir, 'node_modules', 'electron', 'dist', 'chrome-sandbox');
  let st = null;
  try { st = fs.statSync(sb); } catch (_) { return { status: 'warn', detail: 'chrome-sandbox helper not found (Electron not installed?)', fix: 'cd ' + appDir + ' && npm install' }; }
  const setuid = st.uid === 0 && (st.mode & 0o4000) !== 0 && (st.mode & 0o777) === 0o755;
  if (setuid && sandboxed !== false) return { status: 'ok', detail: 'Chromium sandbox on' };
  if (setuid) return { status: 'warn', detail: 'helper is fixed, but this window was started with --no-sandbox: restart the app' };
  return { status: 'warn', detail: 'running without the Chromium sandbox (works, but less protected)', fix: `sudo ${path.join(appDir, 'fix-sandbox-sudo.sh')}   (once, needs your password)` };
}

async function runChecks({ settings, appDir, sandboxed } = {}) {
  const s = settings && typeof settings.get === 'function' ? settings.get() : (settings || {});
  const checks = [];
  const add = (id, label, status, detail, fix) => checks.push(fix ? { id, label, status, detail, fix } : { id, label, status, detail });
  const url = s.ollamaUrl || 'http://127.0.0.1:11434';

  // 1. Ollama + models
  let tags = null;
  try {
    const v = await getJson(url + '/api/version');
    add('ollama', 'Ollama', 'ok', `running at ${url} (version ${v.version || '?'})`);
    tags = ((await getJson(url + '/api/tags')).models || []).map((m) => m.name);
  } catch (e) {
    add('ollama', 'Ollama', 'fail', `not reachable at ${url} (${(e.cause && e.cause.code) || e.message})`, which('ollama') ? 'sudo systemctl start ollama' : 'install Ollama from ollama.com (one-time), then: sudo systemctl start ollama');
  }
  const models = [
    ['chat', 'Chat model', s.chatModel, s.chatModel === 'local-coder-reap' ? `cd ${appDir} && ./setup-models.sh` : `ollama pull ${s.chatModel}`],
    ['fim', 'Autocomplete model', s.fimModel, `ollama pull ${s.fimModel}   (about 1 GB)`],
    ['embed', 'Index model', s.embedModel, `ollama pull ${s.embedModel}   (about 270 MB)`],
  ];
  for (const [id, label, name, fix] of models) {
    if (s.backend === 'llamacpp' && id !== 'embed') {
      const p = name && !path.isAbsolute(name) ? path.join(appDir, name) : name;
      if (p && /\.gguf$/i.test(p) && fs.existsSync(p)) add(id, label, 'ok', `${path.basename(p)} (llama.cpp)`);
      else add(id, label, 'fail', `${name || '(empty)'} is not a .gguf file on disk (llama.cpp engine)`, 'Settings → Models: pick a .gguf from the models/ folder, or switch the engine to Ollama');
      continue;
    }
    if (!tags) { add(id, label, 'fail', `${name}: cannot check, Ollama is not running`, 'start Ollama first (see above)'); continue; }
    if (hasTag(tags, name)) add(id, label, 'ok', name);
    else add(id, label, id === 'chat' ? 'fail' : 'warn', `${name} is not installed${id === 'fim' ? ' (no suggestions while typing)' : id === 'embed' ? ' (no search by meaning)' : ''}`, fix);
  }

  // 2. Godot
  const gp = s.godotPath && fs.existsSync(s.godotPath) ? s.godotPath : which('godot') || which('godot4');
  if (gp) {
    let ver = '';
    try {
      const env = { ...process.env }; delete env.DISPLAY; delete env.WAYLAND_DISPLAY;
      const r = spawnSync(gp, ['--version'], { encoding: 'utf8', timeout: 8000, env });
      ver = String(r.stdout || '').trim().split('\n').pop() || '';
    } catch (_) { ver = ''; }
    if (/^4\./.test(ver)) add('godot', 'Godot', 'ok', `${ver} at ${gp}`);
    else add('godot', 'Godot', 'warn', `${gp} reports "${ver || 'no version'}": Godot 4 is needed for Godot checks and Run`, 'Settings → Godot path: point it at a Godot 4 binary');
  } else {
    add('godot', 'Godot', 'warn', 'not found (only needed for Godot projects)', 'put Godot 4 at ~/.local/bin/godot, or set its path in Settings');
  }

  // 3. tools the AI uses
  if (which('rg')) add('rg', 'ripgrep (AI text search)', 'ok', which('rg'));
  else add('rg', 'ripgrep (AI text search)', 'fail', 'rg not found: the AI cannot search the project', 'sudo apt install ripgrep');
  if (which('git')) add('git', 'git', 'ok', which('git'));
  else add('git', 'git', 'warn', 'not found: no Source Control panel', 'sudo apt install git');
  if (which('python3')) add('python', 'Python 3 (checks, tests)', 'ok', which('python3'));
  else add('python', 'Python 3 (checks, tests)', 'warn', 'not found: Python files are not checked', 'sudo apt install python3');

  // 4. sandbox + memory
  const sb = sandboxState(appDir, sandboxed);
  add('sandbox', 'Security sandbox', sb.status, sb.detail, sb.fix);
  const avail = availableGb();
  const need = 17;
  let loaded = false;
  if (tags) { try { loaded = ((await getJson(url + '/api/ps')).models || []).some((m) => m.name === s.chatModel || m.name === s.chatModel + ':latest'); } catch (_) { loaded = false; } }
  if (loaded && avail >= 1.5) add('memory', 'Free memory', 'ok', `chat model is loaded, ${avail.toFixed(1)} GB still free`);
  else if (avail >= need) add('memory', 'Free memory', 'ok', `${avail.toFixed(1)} GB available`);
  else add('memory', 'Free memory', 'warn', `${avail.toFixed(1)} GB available; the chat model needs about ${need} GB while it is loaded`, 'close big programs (browsers, image generators, other AI tools) before long AI tasks');

  return { ok: !checks.some((c) => c.status === 'fail'), checks, time: Date.now() };
}

module.exports = { runChecks, sandboxState, which, availableGb };
