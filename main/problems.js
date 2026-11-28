'use strict';
// Problems checker: syntax / parse errors for Godot (.gd), Python, Node and - when the tool exists on this PC - TypeScript,
// C/C++, Rust, Go, Java, shell, Perl, Ruby, PHP, Lua and JSON files.
// createProblems({ getRoot, settings, send }) -> { check(paths?), list(), reset(), cancel(), errorsFor(paths, max) }
//
// - .py : python3 -m py_compile (bytecode goes to a temp dir, the project stays clean)
// - .js : node --check
// - .gd : Godot cannot check one script alone in a real project (autoloads, class_name), so the whole project is
//         run headless: `godot --headless --path <root> --quit-after 30` and its SCRIPT ERROR lines are parsed.
//         Only one Godot run at a time; requests during a run are merged into one follow-up run.
const fs = require('fs');
const os = require('os');
const path = require('path');
const { spawn } = require('child_process');
const gdlint = require('./gdlint');

const GODOT_TIMEOUT_MS = 90000;
const TOOL_TIMEOUT_MS = 15000;
const MAX_OUTPUT = 4 << 20;

const EXT_KIND = {
  '.gd': 'godot', '.py': 'python', '.js': 'node', '.cjs': 'node', '.mjs': 'node',
  '.ts': 'typescript', '.tsx': 'typescript', '.mts': 'typescript', '.cts': 'typescript',
  '.c': 'c', '.h': 'c', '.cpp': 'cpp', '.cc': 'cpp', '.cxx': 'cpp', '.hpp': 'cpp', '.hh': 'cpp',
  '.rs': 'rust', '.go': 'go', '.java': 'java', '.sh': 'shell', '.bash': 'shell',
  '.pl': 'perl', '.pm': 'perl', '.rb': 'ruby', '.php': 'php', '.lua': 'lua', '.json': 'json',
  '.tscn': 'godot', '.godot': 'godot', '.html': 'html', '.htm': 'html',
};

/** Folder (relative, '' = root) of the Godot project a file belongs to: nearest project.godot above it, or null.
 *  User run 2026-11-28: the game lived in root/futuristic-snake-3d/, every Godot check looked only at root and silently
 *  did nothing. */
function godotDirOf(root, rel) {
  let dir = path.posix.dirname(String(rel).replace(/\\/g, '/'));
  for (let i = 0; i < 12; i++) {
    const d = dir === '.' ? '' : dir;
    if (fs.existsSync(path.join(root, d, 'project.godot'))) return d;
    if (!d) return null;
    dir = path.posix.dirname(d);
  }
  return null;
}
const withPrefix = (dir, rel) => (dir ? dir + '/' + rel : rel);

/** Missing / broken main scene: without it the game cannot be started (and Godot's own check skips the project). */
function mainSceneProblems(root, dir) {
  const rel = withPrefix(dir, 'project.godot');
  let cfg = '';
  try { cfg = fs.readFileSync(path.join(root, rel), 'utf8'); } catch (_) { return []; }
  const cv = /^\s*config_version\s*=\s*(\d+)/m.exec(cfg);
  const old3 = cv && Number(cv[1]) < 5 ? [{ path: rel, line: 1, severity: 'error', source: 'gdlint', message: `project.godot is in Godot 3 format (config_version=${cv[1]}), but Godot 4 is used: write config_version=5 and Godot 4 scenes ([gd_scene format=3]).` }] : [];
  const m = /^\s*run\/main_scene\s*=\s*"([^"]*)"/m.exec(cfg);
  const scenes = [];
  try {
    const walk = (d, depth) => { for (const e of fs.readdirSync(path.join(root, dir, d), { withFileTypes: true })) { if (e.name.startsWith('.') || depth > 4) continue; const r = d ? d + '/' + e.name : e.name; if (e.isDirectory()) walk(r, depth + 1); else if (e.name.endsWith('.tscn') && scenes.length < 8) scenes.push('res://' + r); } };
    walk('', 0);
  } catch (_) { /* unreadable */ }
  const hint = scenes.length ? ` Scenes in the project: ${scenes.join(', ')}.` : ' Create a main scene (.tscn) first.';
  if (!m) return [...old3, { path: rel, line: 1, severity: 'error', source: 'gdlint', message: `project.godot has no main scene, so the game cannot start. Add run/main_scene="res://<scene>.tscn" under [application] (the scene that starts the game).${hint}` }];
  const target = m[1].replace(/^res:\/\//, '');
  if (!/^uid:/.test(m[1]) && !fs.existsSync(path.join(root, dir, target))) return [...old3, { path: rel, line: 1, severity: 'error', source: 'gdlint', message: `run/main_scene points to ${m[1]}, which does not exist, so the game cannot start.${hint}` }];
  return old3;
}
const kindOf = (rel) => EXT_KIND[path.extname(rel).toLowerCase()] || null;

// ---------------------------------------------------------------- output parsers (pure)

/** res://a/b.gd -> a/b.gd ; null when not a res:// path or it escapes the project. */
function resToRel(p) {
  if (!p.startsWith('res://')) return null;
  const rel = path.posix.normalize(p.slice(6));
  if (!rel || rel.startsWith('..') || path.posix.isAbsolute(rel)) return null;
  return rel;
}

/**
 * Godot headless output -> problems. Recognised shapes (Godot 4.x):
 *   SCRIPT ERROR: Parse Error: <msg>\n          at: GDScript::reload (res://path.gd:LINE)
 *   SCRIPT ERROR: <runtime msg>\n          at: _ready (res://path.gd:LINE)
 *   SCRIPT WARNING: <msg>\n          at: ... (res://path.gd:LINE)          (warning)
 *   ERROR: res://path.gd:LINE - Parse Error: <msg>
 *   WARNING: res://path.gd:LINE - <msg>
 * Lines for files outside the project and engine-internal "at: (modules/...)" are ignored.
 */
/** Find the innermost GDScript frame "[0] fn (res://x.gd:N)" in the few lines after an error header. */
function backtraceFrame(lines, i) {
  for (let j = i + 1; j < Math.min(lines.length, i + 8); j++) {
    if (/^(SCRIPT ERROR|SCRIPT WARNING|ERROR|WARNING):/.test(lines[j])) return null;
    const f = /^\s*\[\d+\]\s.*\((res:\/\/[^()]+?):(\d+)\)\s*$/.exec(lines[j]);
    if (f) { let end = j; while (end + 1 < lines.length && /^\s*\[\d+\]\s/.test(lines[end + 1])) end++; return { res: f[1], line: Number(f[2]), end }; }
  }
  return null;
}

function parseGodotOutput(text) {
  const lines = String(text || '').split(/\r?\n/);
  const out = [];
  const seen = new Set();
  const add = (rel, line, severity, message) => {
    if (!rel) return;
    const key = `${rel}:${line}:${severity}:${message}`;
    if (seen.has(key)) return;
    seen.add(key);
    out.push({ path: rel, line, severity, message, source: 'godot' });
  };
  const atRe = /^\s*at:\s.*\((res:\/\/[^()]+?):(\d+)\)\s*$/;
  for (let i = 0; i < lines.length; i++) {
    const l = lines[i];
    let m = /^(SCRIPT ERROR|SCRIPT WARNING):\s*(.*)$/.exec(l);
    if (m) {
      const severity = m[1] === 'SCRIPT ERROR' ? 'error' : 'warning';
      let message = m[2].replace(/^(Parse|Compile) Error:\s*/, '').trim();
      // the location is on the next line
      let j = i + 1;
      while (j < lines.length && !lines[j].trim()) j++;
      const at = j < lines.length ? atRe.exec(lines[j]) : null;
      if (at) { add(resToRel(at[1]), Number(at[2]), severity, message); i = j; continue; }
      const bt = backtraceFrame(lines, i);
      if (bt) { add(resToRel(bt.res), bt.line, severity, message); i = bt.end; }
      continue;
    }
    m = /^(ERROR|WARNING):\s*(res:\/\/[^\s:]+):(\d+)\s*-\s*(.*)$/.exec(l);
    if (m) { add(resToRel(m[2]), Number(m[3]), m[1] === 'ERROR' ? 'error' : 'warning', m[4].replace(/^(Parse|Compile) Error:\s*/, '').trim()); continue; }
    // Runtime errors raised inside the engine (e.g. missing InputMap action, node not found):
    // "ERROR: msg" / "at: fn (core/...)" / "GDScript backtrace ..." / "[0] fn (res://x.gd:N)" → blame the script frame.
    m = /^(ERROR|WARNING):\s*(.+)$/.exec(l);
    if (m && !/^Failed to load script/.test(m[2])) { // load failures just echo a parse error reported above
      const bt = backtraceFrame(lines, i);
      if (bt) { add(resToRel(bt.res), bt.line, m[1] === 'ERROR' ? 'error' : 'warning', m[2].trim()); i = bt.end; }
    }
  }
  return out;
}

/** python -m py_compile stderr: `  File "x.py", line 3\n    code\n    ^\nSyntaxError: msg` */
function parsePythonOutput(text, rel) {
  const lines = String(text || '').split(/\r?\n/).filter((l) => l.trim());
  let line = 1;
  let col;
  let msg = '';
  for (let i = 0; i < lines.length; i++) {
    const m = /File ".*", line (\d+)/.exec(lines[i]);
    if (m) {
      line = Number(m[1]);
      // caret line: position of ^ relative to the (indented) code line
      const code = lines[i + 1];
      const caret = lines[i + 2];
      if (code && caret && /^\s*\^+\s*$/.test(caret)) {
        const lead = (/^\s*/.exec(code) || [''])[0].length;
        col = Math.max(1, caret.indexOf('^') - lead + 1);
      }
    }
    const e = /^(\w*(?:Error|Exception)):\s*(.*)$/.exec(lines[i]);
    if (e) msg = e[2] ? `${e[1]}: ${e[2]}` : e[1];
  }
  if (!msg) msg = lines[lines.length - 1] || 'syntax error';
  const p = { path: rel, line, severity: 'error', message: msg, source: 'python' };
  if (col) p.col = col;
  return [p];
}

/** node --check stderr: `/abs/file.js:3\n<code line>\n   ^^^\n\nSyntaxError: msg\n    at ...` */
function parseNodeOutput(text, rel) {
  const lines = String(text || '').split(/\r?\n/);
  let line = 1;
  let col;
  for (let i = 0; i < lines.length; i++) {
    const m = /^(?:file:\/\/)?.+?:(\d+)$/.exec(lines[i]);
    if (m) {
      line = Number(m[1]);
      const code = lines[i + 1];
      const caret = lines[i + 2];
      if (code != null && caret && /^\s*\^+\s*$/.test(caret)) col = caret.indexOf('^') + 1;
      break;
    }
  }
  const e = lines.find((l) => /^\w*(?:Error|SyntaxError):/.test(l));
  const p = { path: rel, line, severity: 'error', message: e || lines.find((l) => l.trim()) || 'syntax error', source: 'node' };
  if (col) p.col = col;
  return [p];
}

/** "path:line: message" lines (max `max`) for the model. */
function formatForModel(problems, max = 10) {
  const errs = problems.filter((p) => p.severity === 'error');
  const lines = errs.slice(0, max).map((p) => `${p.path}:${p.line}: ${p.message}`);
  if (errs.length > max) lines.push(`... and ${errs.length - max} more`);
  return lines;
}

// ---------------------------------------------------------------- extra language parsers (pure)

/** Project-relative path for a path printed by a tool (absolute, or relative to `cwd`); null when outside `root`. */
function relFromTool(p, root, cwd) {
  let s = String(p || '').trim();
  if (!s) return null;
  if (s.startsWith('file://')) s = s.slice(7);
  const abs = path.isAbsolute(s) ? path.normalize(s) : path.resolve(cwd || root, s);
  const rel = path.relative(root, abs);
  if (!rel || rel.startsWith('..') || path.isAbsolute(rel)) return null;
  return rel.split(path.sep).join('/');
}

const sev = (w) => (/warn/i.test(w) ? 'warning' : 'error');

/** Generic builder; dedupes identical problems. */
function collector() {
  const out = [];
  const seen = new Set();
  return {
    out,
    add(p) {
      const key = `${p.path}:${p.line}:${p.col || ''}:${p.severity}:${p.message}`;
      if (seen.has(key)) return;
      seen.add(key);
      out.push(p);
    },
  };
}

/** gcc / g++ / clang: `file:LINE:COL: error|warning|fatal error: msg` (notes are ignored). */
function parseGccOutput(text, { root, cwd, source = 'gcc' } = {}) {
  const c = collector();
  const re = /^(.+?):(\d+):(?:(\d+):)?\s*(fatal error|error|warning):\s*(.*)$/;
  for (const l of String(text || '').split(/\r?\n/)) {
    const m = re.exec(l);
    if (!m) continue;
    const rel = root ? relFromTool(m[1], root, cwd) : m[1];
    if (!rel) continue;
    const p = { path: rel, line: Number(m[2]), severity: sev(m[4]), message: m[5].trim(), source };
    if (m[3]) p.col = Number(m[3]);
    c.add(p);
  }
  return c.out;
}

/** tsc --pretty false: `file(LINE,COL): error TS1005: msg` */
function parseTscOutput(text, { root, cwd } = {}) {
  const c = collector();
  const re = /^(.+?)\((\d+),(\d+)\):\s*(error|warning)\s+(TS\d+):\s*(.*)$/;
  for (const l of String(text || '').split(/\r?\n/)) {
    const m = re.exec(l);
    if (!m) continue;
    const rel = root ? relFromTool(m[1], root, cwd) : m[1];
    if (!rel) continue;
    c.add({ path: rel, line: Number(m[2]), col: Number(m[3]), severity: sev(m[4]), message: `${m[5]}: ${m[6].trim()}`, source: 'tsc' });
  }
  return c.out;
}

/** gofmt -e / go vet / go build: `[vet: ]./file.go:LINE:COL: msg` */
function parseGoOutput(text, { root, cwd, source = 'go' } = {}) {
  const c = collector();
  const re = /^(?:vet:\s*)?(\S+?\.go):(\d+)(?::(\d+))?:\s*(.*)$/;
  for (const l of String(text || '').split(/\r?\n/)) {
    const m = re.exec(l);
    if (!m) continue;
    const rel = root ? relFromTool(m[1], root, cwd) : m[1];
    if (!rel) continue;
    const p = { path: rel, line: Number(m[2]), severity: 'error', message: m[4].trim(), source };
    if (m[3]) p.col = Number(m[3]);
    c.add(p);
  }
  return c.out;
}

/** javac: `File.java:LINE: error: msg\n<code>\n   ^` (column from the caret line). */
function parseJavacOutput(text, { root, cwd } = {}) {
  const c = collector();
  const lines = String(text || '').split(/\r?\n/);
  const re = /^(.+?\.java):(\d+):\s*([^\s:]+):\s*(.*)$/;
  for (let i = 0; i < lines.length; i++) {
    const m = re.exec(lines[i]);
    if (!m) continue;
    const rel = root ? relFromTool(m[1], root, cwd) : m[1];
    if (!rel) continue;
    const p = { path: rel, line: Number(m[2]), severity: sev(m[3]), message: m[4].trim(), source: 'javac' };
    const caret = lines[i + 2];
    if (caret && /^\s*\^\s*$/.test(caret)) p.col = caret.indexOf('^') + 1;
    c.add(p);
  }
  return c.out;
}

/** bash -n: `file: line 3: syntax error near unexpected token ...` (other locales say "Zeile"); the quoted code line is dropped. */
function parseBashOutput(text, rel) {
  const c = collector();
  for (const l of String(text || '').split(/\r?\n/)) {
    const m = /^(?:.+?):\s*(?:line|Zeile|ligne|línea|riga)\s+(\d+):\s*(.*)$/i.exec(l);
    if (!m) continue;
    if (/^`.*'$/.test(m[2].trim())) continue;
    c.add({ path: rel, line: Number(m[1]), severity: 'error', message: m[2].trim(), source: 'bash' });
  }
  return c.out;
}

/** perl -c: `msg at FILE line N, near "..."` (the "had compilation errors" trailer is dropped). */
function parsePerlOutput(text, rel) {
  const c = collector();
  for (const l of String(text || '').split(/\r?\n/)) {
    const m = /^(.*?) at (.+?) line (\d+)[,.]?(.*)$/.exec(l);
    if (!m) continue;
    c.add({ path: rel, line: Number(m[3]), severity: 'error', message: (m[1] + (m[4] ? ' ' + m[4].trim() : '')).trim(), source: 'perl' });
  }
  return c.out;
}

/** ruby -c: `file:3: syntax error, unexpected ...` (ruby 3.4+ prints `file:3: syntax errors found`) */
function parseRubyOutput(text, rel) {
  const c = collector();
  for (const l of String(text || '').split(/\r?\n/)) {
    const m = /^(.+?):(\d+):\s*(?:(?:warning|error|syntax error)[:,]?\s*)?(.*)$/.exec(l);
    if (!m || /^Syntax OK/.test(l)) continue;
    const warn = /warning/.test(l);
    c.add({ path: rel, line: Number(m[2]), severity: warn ? 'warning' : 'error', message: (m[3] || 'syntax error').trim(), source: 'ruby' });
  }
  return c.out;
}

/** php -l: `PHP Parse error:  syntax error, unexpected ... in FILE on line N` */
function parsePhpOutput(text, rel) {
  const c = collector();
  for (const l of String(text || '').split(/\r?\n/)) {
    const m = /^(?:PHP\s+)?(Parse error|Fatal error|Warning):\s*(.*?)\s+in\s+.+?\s+on line\s+(\d+)/.exec(l);
    if (!m) continue;
    c.add({ path: rel, line: Number(m[3]), severity: m[1] === 'Warning' ? 'warning' : 'error', message: m[2].trim(), source: 'php' });
  }
  return c.out;
}

/** luac -p: `luac: file.lua:3: unexpected symbol near ';'` */
function parseLuaOutput(text, rel) {
  const c = collector();
  for (const l of String(text || '').split(/\r?\n/)) {
    const m = /^(?:\S*luac\S*:\s*)?(.+?):(\d+):\s*(.*)$/.exec(l);
    if (!m) continue;
    c.add({ path: rel, line: Number(m[2]), severity: 'error', message: m[3].trim(), source: 'lua' });
  }
  return c.out;
}

/** rustc --error-format short / cargo check --message-format short: `file:LINE:COL: error[E0308]: msg` */
function parseRustOutput(text, { root, cwd, source = 'rustc' } = {}) {
  const c = collector();
  const re = /^(.+?):(\d+):(\d+):\s*(error|warning)(?:\[(\w+)\])?:\s*(.*)$/;
  for (const l of String(text || '').split(/\r?\n/)) {
    const m = re.exec(l);
    if (!m) continue;
    const rel = root ? relFromTool(m[1], root, cwd) : m[1];
    if (!rel) continue;
    c.add({ path: rel, line: Number(m[2]), col: Number(m[3]), severity: sev(m[4]), message: (m[5] ? m[5] + ': ' : '') + m[6].trim(), source });
  }
  return c.out;
}

/** JSON.parse error -> Problem (line/col from the error message or the position). */
function parseJsonText(text, rel) {
  try { JSON.parse(text); return []; } catch (e) {
    const msg = String(e && e.message || 'invalid JSON');
    let line = 1;
    let col;
    const lc = /line (\d+) column (\d+)/.exec(msg);
    const pos = /position (\d+)/.exec(msg);
    if (lc) { line = Number(lc[1]); col = Number(lc[2]); } else if (pos) {
      const before = text.slice(0, Number(pos[1]));
      line = before.split('\n').length;
      col = before.length - before.lastIndexOf('\n');
    }
    const p = { path: rel, line, severity: 'error', message: msg.replace(/\s*\(line \d+ column \d+\)/, ''), source: 'json' };
    if (col) p.col = col;
    return [p];
  }
}

// ---------------------------------------------------------------- process helper

function run(cmd, args, { cwd, env, timeoutMs, onSpawn } = {}) {
  return new Promise((resolve) => {
    let out = '';
    let done = false;
    let timedOut = false;
    let child;
    try {
      child = spawn(cmd, args, { cwd, env: env || process.env, stdio: ['ignore', 'pipe', 'pipe'], detached: true });
    } catch (e) { resolve({ code: -1, out: '', error: e.message }); return; }
    if (onSpawn) onSpawn(child);
    const killGroup = () => { try { process.kill(-child.pid, 'SIGKILL'); } catch (_) { try { child.kill('SIGKILL'); } catch (__) { /* gone */ } } };
    const timer = setTimeout(() => { timedOut = true; killGroup(); }, timeoutMs);
    const collect = (d) => { if (out.length < MAX_OUTPUT) out += d.toString('utf8'); };
    child.stdout.on('data', collect);
    child.stderr.on('data', collect);
    const finish = (r) => { if (done) return; done = true; clearTimeout(timer); resolve(r); };
    child.on('error', (e) => finish({ code: -1, out, error: e.message }));
    child.on('close', (code, signal) => finish({ code, out, timedOut, signal, killed: !!signal }));
  });
}

// ---------------------------------------------------------------- checker

function createProblems({ getRoot, settings, send, debounceMs = 800, godotTimeoutMs = GODOT_TIMEOUT_MS } = {}) {
  const fileProblems = new Map(); // rel -> Problem[] (python/node)
  let godotProblems = [];          // whole-project result of the last Godot run
  let godotDir = null;             // folder of the Godot project being worked on ('' = root; may be a subfolder)
  let lastJson = '[]';
  let pycache = null;

  // godot scheduling
  let queued = null;   // { promise, resolve } waiting for the next run
  let timer = null;
  let running = false;
  let runningChild = null;
  let epoch = 0;       // bumped by reset(): results of older runs are dropped
  let lastGodotAt = 0; // when the last Godot run finished with a verdict (team mode reuses a fresh result)

  const getSettings = () => (settings && typeof settings.get === 'function' ? settings.get() : {});
  const list = () => {
    const all = [...godotProblems];
    for (const arr of fileProblems.values()) all.push(...arr);
    return all;
  };
  const publish = () => {
    const l = list();
    const j = JSON.stringify(l);
    if (j === lastJson) return;
    lastJson = j;
    if (send) { try { send('problems:changed', l); } catch (_) { /* UI gone */ } }
  };

  function safeAbs(root, rel) {
    const abs = path.resolve(root, rel);
    return abs === root || abs.startsWith(root + path.sep) ? abs : null;
  }

  // ---- extra languages: only when the tool exists
  const toolCache = new Map();
  function findTool(bin) {
    const c = toolCache.get(bin);
    if (c && Date.now() - c.at < 15000) return c.p;
    const home = os.homedir();
    const dirs = String(process.env.PATH || '').split(path.delimiter).filter(Boolean);
    for (const d of [path.join(home, '.local', 'bin'), path.join(home, '.cargo', 'bin'), path.join(home, '.deno', 'bin'), '/usr/local/bin', '/usr/bin']) if (!dirs.includes(d)) dirs.push(d);
    let found = null;
    for (const d of dirs) {
      const f = path.join(d, bin);
      try { fs.accessSync(f, fs.constants.X_OK); if (fs.statSync(f).isFile()) { found = f; break; } } catch (_) { /* next */ }
    }
    toolCache.set(bin, { at: Date.now(), p: found });
    return found;
  }
  let scratch = null; // temp dir for build artifacts (class files, rmeta, cargo target) - never inside the project
  const scratchDir = (...parts) => {
    if (!scratch) scratch = fs.mkdtempSync(path.join(os.tmpdir(), 'lc-chk-'));
    const d = path.join(scratch, ...parts);
    fs.mkdirSync(d, { recursive: true });
    return d;
  };
  const C_ENV = () => ({ ...process.env, LC_ALL: 'C', LANG: 'C', LANGUAGE: 'C', NO_COLOR: '1' });
  const only = (arr, rel) => arr.filter((p) => p.path === rel);
  /** Fallback when a syntax checker failed but nothing could be parsed: show its last line instead of hiding the failure. */
  const unparsed = (r, rel, source) => {
    const msg = String(r.out || '').split(/\r?\n/).map((l) => l.trim()).filter(Boolean).pop() || `${source} failed`;
    return [{ path: rel, line: 1, severity: 'error', message: msg.slice(0, 300), source }];
  };

  /** -> { problems, owner? }: owner = source tag of a project-wide checker whose results replace all earlier ones of that owner. */
  async function checkExtra(root, rel, abs, kind) {
    const env = C_ENV();
    const T = TOOL_TIMEOUT_MS;
    const none = { problems: [] };
    switch (kind) {
      case 'html': {
        // local <script src>, <link href>, <img src> that do not exist: the page loads but stays broken / blank
        let src = '';
        try { src = fs.readFileSync(abs, 'utf8'); } catch (_) { return none; }
        const out = [];
        const re = /<(script|link|img|source|audio|video)\b[^>]*?\b(src|href)\s*=\s*["']([^"'#?]+)/gi;
        let m;
        while ((m = re.exec(src)) && out.length < 10) {
          const ref = m[3].trim();
          if (/^(https?:|data:|mailto:|\/\/|javascript:)/i.test(ref) || (m[1].toLowerCase() === 'link' && !/stylesheet|icon|manifest/i.test(m[0]))) continue;
          const f = ref.startsWith('/') ? path.join(root, ref) : path.join(path.dirname(abs), ref);
          if (!fs.existsSync(f)) out.push({ path: rel, line: src.slice(0, m.index).split('\n').length, col: 1, severity: 'error', source: 'html', message: `${ref} does not exist (referenced by <${m[1].toLowerCase()}>): create it or fix the path` });
        }
        return { problems: out };
      }
      case 'json': {
        if (/^(tsconfig|jsconfig)[^/]*\.json$|(^|\/)\.(vscode|eslintrc)/.test(rel) || path.basename(rel).startsWith('.eslintrc')) return none;
        let st; try { st = fs.statSync(abs); } catch (_) { return none; }
        if (st.size > 2 << 20) return none;
        return { problems: parseJsonText(fs.readFileSync(abs, 'utf8'), rel) };
      }
      case 'typescript': {
        const tsc = findTool('tsc');
        if (!tsc) return none;
        const hasCfg = fs.existsSync(path.join(root, 'tsconfig.json'));
        const args = hasCfg
          ? ['--noEmit', '--pretty', 'false', '-p', root]
          : ['--noEmit', '--pretty', 'false', '--skipLibCheck', '--target', 'es2022', '--module', 'esnext', '--moduleResolution', 'bundler', '--strict', abs];
        const r = await run(tsc, args, { cwd: root, env, timeoutMs: 45000 });
        if (r.code === -1 || r.timedOut) return none;
        let arr = only(parseTscOutput(r.out, { root, cwd: root }), rel);
        // without a tsconfig, imports of packages cannot be resolved reliably: do not report them
        if (!hasCfg) arr = arr.filter((p) => !/TS(2307|2792|7016|2882):/.test(p.message));
        return { problems: arr };
      }
      case 'c': case 'cpp': {
        let cxx = kind === 'cpp';
        if (!cxx && rel.toLowerCase().endsWith('.h')) { // a .h next to C++ sources is probably C++
          try { cxx = fs.readdirSync(path.dirname(abs)).some((n) => /\.(cpp|cc|cxx|hpp|hh)$/i.test(n)); } catch (_) { /* c */ }
        }
        const bin = findTool(cxx ? 'g++' : 'gcc');
        if (!bin) return none;
        const isHeader = /\.(h|hpp|hh)$/i.test(rel);
        const args = ['-fsyntax-only', '-fno-diagnostics-color', '-fmax-errors=20', '-I', path.dirname(abs), '-I', root];
        if (isHeader) args.push('-x', cxx ? 'c++-header' : 'c', '-Wno-pragma-once-outside-header');
        args.push(abs);
        const r = await run(bin, args, { cwd: root, env, timeoutMs: T });
        if (r.code === -1 || r.timedOut) return none;
        return { problems: only(parseGccOutput(r.out, { root, cwd: root, source: cxx ? 'g++' : 'gcc' }), rel) };
      }
      case 'rust': {
        if (fs.existsSync(path.join(root, 'Cargo.toml')) && findTool('cargo')) {
          const target = scratchDir('cargo-' + require('crypto').createHash('sha1').update(root).digest('hex').slice(0, 8));
          const lock = path.join(root, 'Cargo.lock');
          const hadLock = fs.existsSync(lock);
          const r = await run(findTool('cargo'), ['check', '--offline', '--message-format', 'short', '--color', 'never', '--quiet'], { cwd: root, env: { ...env, CARGO_TARGET_DIR: target }, timeoutMs: 120000 });
          if (!hadLock) { try { fs.unlinkSync(lock); } catch (_) { /* not created */ } } // cargo would add one to the project
          if (r.code === -1 || r.timedOut) return none;
          return { problems: parseRustOutput(r.out, { root, cwd: root, source: 'cargo' }), owner: 'cargo' };
        }
        const rustc = findTool('rustc');
        if (!rustc) return none;
        const src = fs.readFileSync(abs, 'utf8');
        const crate = /\bfn\s+main\s*\(/.test(src) ? 'bin' : 'lib';
        const out = path.join(scratchDir('rustc'), 'out');
        const r = await run(rustc, ['--error-format', 'short', '--color', 'never', '--emit=metadata', '--crate-type', crate, '-o', out, abs], { cwd: root, env, timeoutMs: T });
        if (r.code === -1 || r.timedOut) return none;
        return { problems: only(parseRustOutput(r.out, { root, cwd: root }), rel) };
      }
      case 'go': {
        const gofmt = findTool('gofmt');
        let arr = [];
        if (gofmt) {
          const r = await run(gofmt, ['-e', abs], { cwd: root, env, timeoutMs: T });
          if (r.code !== -1 && !r.timedOut) arr = only(parseGoOutput(r.out, { root, cwd: root, source: 'gofmt' }), rel);
        }
        if (arr.length) return { problems: arr };
        const go = findTool('go');
        if (!go) return none;
        // package level: vet the directory of the file (module) or the file itself (no go.mod)
        const dir = path.dirname(rel);
        const hasMod = fs.existsSync(path.join(root, 'go.mod'));
        const target = hasMod ? [dir === '.' ? '.' : './' + dir] : [abs];
        const cache = scratchDir('gocache');
        const r = await run(go, ['vet', ...target], { cwd: root, env: { ...env, GOCACHE: cache, GOPROXY: 'off', GOTOOLCHAIN: 'local' }, timeoutMs: 60000 });
        if (r.code === -1 || r.timedOut) return none;
        return { problems: parseGoOutput(r.out, { root, cwd: root, source: 'go' }), owner: 'go' };
      }
      case 'java': {
        const javac = findTool('javac');
        if (!javac) return none;
        const sp = [root, path.join(root, 'src'), path.join(root, 'src', 'main', 'java')].join(path.delimiter);
        const out = scratchDir('javac');
        const r = await run(javac, ['-J-Duser.language=en', '-J-Duser.country=US', '-proc:none', '-Xmaxerrs', '20', '-d', out, '-sourcepath', sp, abs], { cwd: root, env, timeoutMs: 30000 });
        if (r.code === -1 || r.timedOut) return none;
        return { problems: only(parseJavacOutput(r.out, { root, cwd: root }), rel) };
      }
      case 'shell': {
        const bash = findTool('bash');
        if (!bash) return none;
        const r = await run(bash, ['-n', abs], { cwd: root, env, timeoutMs: T });
        if (r.code === -1 || r.timedOut || r.code === 0) return none;
        const arr = parseBashOutput(r.out, rel);
        return { problems: arr.length ? arr : unparsed(r, rel, 'bash') };
      }
      case 'perl': {
        const perl = findTool('perl');
        if (!perl) return none;
        const r = await run(perl, ['-c', abs], { cwd: root, env, timeoutMs: T });
        if (r.code === -1 || r.timedOut || r.code === 0) return none;
        const arr = parsePerlOutput(r.out, rel);
        return { problems: arr.length ? arr : unparsed(r, rel, 'perl') };
      }
      case 'ruby': {
        const ruby = findTool('ruby');
        if (!ruby) return none;
        const r = await run(ruby, ['-c', abs], { cwd: root, env, timeoutMs: T });
        if (r.code === -1 || r.timedOut || r.code === 0) return none;
        const arr = parseRubyOutput(r.out.split(abs).join(rel), rel);
        return { problems: arr.length ? arr : unparsed(r, rel, 'ruby') };
      }
      case 'php': {
        const php = findTool('php');
        if (!php) return none;
        const r = await run(php, ['-l', abs], { cwd: root, env, timeoutMs: T });
        if (r.code === -1 || r.timedOut || r.code === 0) return none;
        const arr = parsePhpOutput(r.out, rel);
        return { problems: arr.length ? arr : unparsed(r, rel, 'php') };
      }
      case 'lua': {
        const luac = findTool('luac') || findTool('luac5.4') || findTool('luac5.3');
        if (!luac) return none;
        const r = await run(luac, ['-p', abs], { cwd: root, env, timeoutMs: T });
        if (r.code === -1 || r.timedOut || r.code === 0) return none;
        const arr = parseLuaOutput(r.out.split(abs).join(rel), rel);
        return { problems: arr.length ? arr : unparsed(r, rel, 'lua') };
      }
      default: return none;
    }
  }

  /** Store the result of one checker. `owner`: project-wide checkers replace everything they reported before. */
  function applyResult(rel, res) {
    if (res.owner) {
      for (const [k, arr] of [...fileProblems]) {
        const rest = arr.filter((p) => p.source !== res.owner);
        if (rest.length) fileProblems.set(k, rest); else fileProblems.delete(k);
      }
      const by = new Map();
      for (const p of res.problems) { if (!by.has(p.path)) by.set(p.path, []); by.get(p.path).push(p); }
      for (const [k, arr] of by) fileProblems.set(k, [...(fileProblems.get(k) || []), ...arr]);
      return;
    }
    if (res.problems.length) fileProblems.set(rel, res.problems); else fileProblems.delete(rel);
  }

  async function checkFile(root, rel, kind) {
    const abs = safeAbs(root, rel);
    if (!abs || !fs.existsSync(abs)) return { problems: [] };
    if (kind === 'python') {
      let src = '';
      try { src = fs.readFileSync(abs, 'utf8'); } catch (_) { /* unreadable: py_compile reports it */ }
      const gd = gdlint.gdscriptInPython(rel, src);
      if (gd.length) return { problems: gd };
      if (!pycache) pycache = fs.mkdtempSync(path.join(os.tmpdir(), 'lc-pyc-'));
      const r = await run('python3', ['-m', 'py_compile', abs], { cwd: root, env: { ...process.env, PYTHONPYCACHEPREFIX: pycache }, timeoutMs: TOOL_TIMEOUT_MS });
      if (r.error && r.code === -1) return { problems: [] }; // python3 missing: nothing to say
      return { problems: r.code === 0 ? [] : parsePythonOutput(r.out, rel) };
    }
    if (kind === 'node') {
      const r = await run('node', ['--check', abs], { cwd: root, timeoutMs: TOOL_TIMEOUT_MS });
      if (r.error && r.code === -1) return { problems: [] };
      return { problems: r.code === 0 ? [] : parseNodeOutput(r.out.split(abs).join(rel), rel) };
    }
    try { return await checkExtra(root, rel, abs, kind); } catch (e) {
      console.warn(`[problems] ${kind}: ${e.message}`);
      return { problems: [] };
    }
  }

  async function runGodot(myEpoch) {
    const top = getRoot();
    const s = getSettings();
    const dir = godotDir || '';
    const root = top && path.join(top, dir);
    if (!top || !fs.existsSync(path.join(root, 'project.godot'))) return;
    if (!s.godotPath || !fs.existsSync(s.godotPath)) return;
    // Without a main scene Godot pops up a zenity error dialog even in --headless mode → skip (gdlint reports it instead).
    let cfg = '';
    try { cfg = fs.readFileSync(path.join(root, 'project.godot'), 'utf8'); } catch (_) { return; }
    if (!/^\s*run\/main_scene\s*=/m.test(cfg)) return;
    // Never let Godot reach the user's screen (no dialogs, no windows).
    const env = { ...process.env };
    delete env.DISPLAY; delete env.WAYLAND_DISPLAY;
    const r = await run('nice', ['-n', '10', s.godotPath, '--headless', '--path', root, '--quit-after', '30'], {
      cwd: root, env,
      timeoutMs: godotTimeoutMs,
      onSpawn: (c) => { runningChild = c; },
    });
    runningChild = null;
    if (myEpoch !== epoch) return;         // project changed / cancelled
    if (r.timedOut || r.code === -1) {     // no verdict: keep what we had
      console.warn('[problems] godot check ' + (r.timedOut ? 'timed out' : 'failed: ' + (r.error || ''))); return;
    }
    godotProblems = parseGodotOutput(r.out).map((p) => ({ ...p, path: withPrefix(dir, p.path) }));
    lastGodotAt = Date.now();
    publish();
  }

  function tick() {
    if (running || !queued) return;
    const d = queued;
    queued = null;
    timer = null;
    running = true;
    const myEpoch = epoch;
    runGodot(myEpoch).catch((e) => console.warn('[problems] godot: ' + e.message)).then(() => {
      running = false;
      d.resolve();
      if (queued) setImmediate(tick);
    });
  }

  function requestGodot() {
    if (!queued) {
      let resolve;
      const promise = new Promise((r) => { resolve = r; });
      queued = { promise, resolve };
      timer = setTimeout(tick, debounceMs);
    }
    return queued.promise;
  }

  /** Fast static Godot checks (gdlint: InputMap actions, $Node paths, Godot 3 syntax) for .gd files. No Godot run. */
  function lint(paths) {
    const root = getRoot();
    if (!root) return list();
    const factsBy = new Map();
    const dirs = new Set();
    for (const p of paths || []) {
      const rel = String(p).replace(/\\/g, '/').replace(/^\.\//, '');
      if (kindOf(rel) !== 'godot') continue;
      const dir = godotDirOf(root, rel);
      if (dir == null) continue;
      dirs.add(dir);
      if (rel.endsWith('.tscn')) {
        let arr = [];
        try {
          const cfg = fs.readFileSync(path.join(root, dir, 'project.godot'), 'utf8');
          arr = gdlint.lintScene(root, rel, fs.readFileSync(path.join(root, rel), 'utf8'), { dir, godot4: true }); // this app targets Godot 4; a Godot 3 project.godot is flagged on its own
        } catch (_) { /* deleted / unreadable */ }
        const rest = (fileProblems.get(rel) || []).filter((x) => x.source !== 'gdlint');
        const all = [...rest, ...arr];
        if (all.length) fileProblems.set(rel, all); else fileProblems.delete(rel);
        continue;
      }
      if (!rel.endsWith('.gd')) continue;
      if (!factsBy.has(dir)) { try { factsBy.set(dir, gdlint.projectFacts(path.join(root, dir))); } catch (_) { factsBy.set(dir, null); } }
      const facts = factsBy.get(dir);
      if (!facts) continue;
      const sub = dir ? rel.slice(dir.length + 1) : rel;
      let arr = [];
      try { arr = gdlint.lintScript(path.join(root, dir), sub, facts).map((x) => ({ ...x, path: withPrefix(dir, x.path) })); } catch (e) { console.warn('[problems] gdlint: ' + e.message); }
      const rest = (fileProblems.get(rel) || []).filter((x) => x.source !== 'gdlint');
      const all = [...rest, ...arr];
      if (all.length) fileProblems.set(rel, all); else fileProblems.delete(rel);
    }
    for (const dir of dirs) {
      const rel = withPrefix(dir, 'project.godot');
      const rest = (fileProblems.get(rel) || []).filter((x) => x.source !== 'gdlint');
      const all = [...rest, ...mainSceneProblems(root, dir)];
      if (all.length) fileProblems.set(rel, all); else fileProblems.delete(rel);
      godotDir = dir; // the Godot run checks the project that was just worked on
    }
    publish();
    return list();
  }

  /** project.godot paths of the Godot projects these files belong to (their main-scene problems live there). */
  function godotProjectFiles(paths) {
    const root = getRoot();
    if (!root) return [];
    const out = new Set();
    for (const p of paths || []) { const rel = String(p).replace(/^\.\//, ''); if (kindOf(rel) === 'godot') { const d = godotDirOf(root, rel); if (d != null) out.add(withPrefix(d, 'project.godot')); } }
    return [...out];
  }

  /** Check the given project-relative files (no argument: only the Godot project). Resolves with the full list. */
  async function check(paths) {
    const root = getRoot();
    if (!root) return [];
    const rels = paths ? [...new Set(paths.map((p) => String(p).replace(/\\/g, '/').replace(/^\.\//, '')))] : null;
    const jobs = [];
    let wantGodot = !rels;
    if (rels) {
      for (const rel of rels) {
        const kind = kindOf(rel);
        if (kind === 'godot') wantGodot = true;
        if (kind === 'godot') lint([rel]);
        else if (kind) {
          jobs.push(checkFile(root, rel, kind).then((res) => {
            if (getRoot() !== root) return;
            applyResult(rel, res);
          }));
        }
      }
    }
    await Promise.all(jobs);
    publish();
    if (!rels) { if (fs.existsSync(path.join(root, 'project.godot'))) godotDir = ''; else { const sub = firstGodotSubdir(root); if (sub != null) godotDir = sub; } }
    if (wantGodot && fs.existsSync(path.join(root, godotDir || '', 'project.godot'))) await requestGodot();
    return list();
  }

  /** Errors (formatted lines) in the given files from the current list. */
  function errorsFor(paths, max = 10) {
    const set = new Set(paths);
    return formatForModel(list().filter((p) => set.has(p.path)), max);
  }

  function cancel() {
    epoch++;
    if (timer) { clearTimeout(timer); timer = null; }
    if (runningChild) { try { process.kill(-runningChild.pid, 'SIGKILL'); } catch (_) { /* gone */ } }
    if (queued) { queued.resolve(); queued = null; }
  }

  /** Project changed: forget everything. */
  function reset() {
    cancel();
    fileProblems.clear();
    godotProblems = [];
    godotDir = null;
    publish();
  }

  return { check, lint, list, errorsFor, cancel, reset, godotProjectFiles, lastGodotAt: () => lastGodotAt };
}

/** A project.godot one folder down (repo/game/project.godot), like the Run button finds it. */
function firstGodotSubdir(root) {
  try { for (const e of fs.readdirSync(root, { withFileTypes: true })) if (e.isDirectory() && !e.name.startsWith('.') && e.name !== 'node_modules' && fs.existsSync(path.join(root, e.name, 'project.godot'))) return e.name; } catch (_) { /* unreadable */ }
  return null;
}

module.exports = {
  godotDirOf, mainSceneProblems,
  createProblems, parseGodotOutput, parsePythonOutput, parseNodeOutput, formatForModel, kindOf,
  parseGccOutput, parseTscOutput, parseGoOutput, parseJavacOutput, parseBashOutput, parsePerlOutput,
  parseRubyOutput, parsePhpOutput, parseLuaOutput, parseRustOutput, parseJsonText,
};
