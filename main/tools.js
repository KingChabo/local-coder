'use strict';
// Tool implementations. All paths are relative to the project root; escaping the root is an error.
const fs = require('fs');
const path = require('path');
const { spawn } = require('child_process');
const Diff = require('diff');

const IGNORED_DIRS = new Set(['.git', 'node_modules', '.godot', '.import', '__pycache__', '.venv', 'venv', '.cache', '.mono', '.idea']);
const IGNORED_FILES = new Set(['.DS_Store']);
const MAX_READ_LINES = 400;
const DEFAULT_READ_LINES = 200; // no explicit end_line: prompt processing is the bottleneck on CPU, so a first look is smaller
const MAX_FILE_BYTES = 2 * 1024 * 1024;
const MAX_SEARCH_RESULTS = 60;
const OUTPUT_TAIL_BYTES = 6 * 1024;
const COMMAND_TIMEOUT_MS = 120000;

const READ_ONLY_TOOLS = ['read_file', 'list_dir', 'search', 'semantic_search', 'web_search', 'fetch_url'];
const ALL_TOOLS = [...READ_ONLY_TOOLS, 'write_file', 'edit_file', 'run_command', 'set_run_command', 'check_page'];
const REQUIRED = {
  read_file: ['path'],
  list_dir: [],
  search: ['query'],
  semantic_search: ['query'],
  web_search: ['query'],
  fetch_url: ['url'],
  check_page: ['path'],
  write_file: ['path', 'content'],
  edit_file: ['path', 'old_str', 'new_str'],
  run_command: ['command'],
  set_run_command: ['command'],
};

// ---------------------------------------------------------------- paths

function nearestExisting(p) {
  let cur = p;
  for (;;) {
    if (fs.existsSync(cur)) return cur;
    const up = path.dirname(cur);
    if (up === cur) return cur;
    cur = up;
  }
}

/** Resolve a project-relative path. Throws if it escapes the root (lexically or via symlinks). */
function resolvePath(root, rel, { allowRoot = false } = {}) {
  if (!root) throw new Error('No project is open.');
  if (typeof rel !== 'string' || !rel.trim()) {
    if (allowRoot) rel = '.';
    else throw new Error('path is required');
  }
  rel = rel.trim();
  const abs = path.resolve(root, rel);
  const r = path.relative(root, abs);
  if (r.startsWith('..') || path.isAbsolute(r)) throw new Error(`Path escapes the project root: ${rel}`);
  try {
    const realRoot = fs.realpathSync(root);
    const realNear = fs.realpathSync(nearestExisting(abs));
    const rr = path.relative(realRoot, realNear);
    if (rr.startsWith('..') || path.isAbsolute(rr)) throw new Error(`Path escapes the project root (symlink): ${rel}`);
  } catch (e) {
    if (/escapes/.test(e.message)) throw e;
  }
  if (!r && !allowRoot) throw new Error('path must be a file inside the project');
  return { abs, rel: r.split(path.sep).join('/') };
}

// ---------------------------------------------------------------- text utils

function countLines(s) {
  if (!s) return 0;
  const n = s.split('\n').length;
  return s.endsWith('\n') ? n - 1 : n;
}

/** {added, removed} line counts between two texts. */
function diffStats(oldText, newText) {
  let added = 0;
  let removed = 0;
  for (const part of Diff.diffLines(oldText || '', newText || '')) {
    if (part.added) added += part.count || 0;
    else if (part.removed) removed += part.count || 0;
  }
  return { added, removed };
}

function readTextFile(abs) {
  const st = fs.statSync(abs);
  if (st.isDirectory()) throw new Error('is a directory, use list_dir');
  if (st.size > MAX_FILE_BYTES) throw new Error(`file too large (${Math.round(st.size / 1024)} KB)`);
  const buf = fs.readFileSync(abs);
  if (buf.includes(0)) throw new Error('binary file');
  return buf.toString('utf8');
}

// ---------------------------------------------------------------- edit_file matching

function indexAll(hay, needle) {
  const out = [];
  if (!needle) return out;
  for (let i = hay.indexOf(needle); i >= 0; i = hay.indexOf(needle, i + 1)) out.push(i);
  return out;
}

function lineOf(text, idx) {
  let n = 1;
  for (let i = text.indexOf('\n'); i >= 0 && i < idx; i = text.indexOf('\n', i + 1)) n++;
  return n;
}

function leadingWs(s) { return s.match(/^[ \t]*/)[0]; }

/**
 * Locate old_str in content. Exact match first; if absent, whitespace-trimmed-lines match.
 * Returns { start, end, mode:'exact'|'fuzzy', indentPrefix } or { error }.
 */
function locateEdit(content, oldStr) {
  if (typeof oldStr !== 'string' || oldStr === '') return { error: 'old_str is empty. Use write_file to create or replace whole files.' };
  const exact = indexAll(content, oldStr);
  if (exact.length === 1) return { start: exact[0], end: exact[0] + oldStr.length, mode: 'exact', indentPrefix: '' };
  if (exact.length > 1) {
    const lines = exact.slice(0, 5).map((i) => lineOf(content, i)).join(', ');
    return { error: `old_str matches ${exact.length} places (lines ${lines}${exact.length > 5 ? ', ...' : ''}). Include more surrounding lines so it matches exactly one place.` };
  }
  // fuzzy: compare trimmed lines
  const oldLines = oldStr.replace(/\r\n/g, '\n').split('\n');
  while (oldLines.length && oldLines[0].trim() === '') oldLines.shift();
  while (oldLines.length && oldLines[oldLines.length - 1].trim() === '') oldLines.pop();
  if (!oldLines.length) return { error: 'old_str is blank.' };
  const target = oldLines.map((l) => l.trim());
  const fileLines = content.split('\n');
  const offsets = [];
  let off = 0;
  for (const l of fileLines) { offsets.push(off); off += l.length + 1; }
  const hits = [];
  for (let i = 0; i + target.length <= fileLines.length; i++) {
    let ok = true;
    for (let j = 0; j < target.length; j++) {
      if (fileLines[i + j].trim() !== target[j]) { ok = false; break; }
    }
    if (ok) hits.push(i);
  }
  if (hits.length === 0) {
    return { error: 'old_str not found. It must match the file text exactly (including whitespace). Use read_file to see the current content, then copy the lines exactly.' };
  }
  if (hits.length > 1) {
    return { error: `old_str matches ${hits.length} places after ignoring indentation (lines ${hits.slice(0, 5).map((h) => h + 1).join(', ')}). Include more surrounding lines.` };
  }
  const i = hits[0];
  const start = offsets[i];
  const lastIdx = i + target.length - 1;
  const end = offsets[lastIdx] + fileLines[lastIdx].length;
  const fileIndent = leadingWs(fileLines[i]);
  const oldIndent = leadingWs(oldLines[0]);
  const indentPrefix = fileIndent !== oldIndent && fileIndent.startsWith(oldIndent) ? fileIndent.slice(oldIndent.length) : '';
  return { start, end, mode: 'fuzzy', indentPrefix };
}

/** Content with the located region replaced by newStr (works on partial newStr for previews). */
function buildEdit(content, loc, newStr) {
  let rep = newStr || '';
  if (loc.mode === 'fuzzy') {
    if (loc.indentPrefix) rep = rep.split('\n').map((l) => (l.trim() ? loc.indentPrefix + l : l)).join('\n');
    // fuzzy match excludes the trailing newline of the matched block; drop one from replacement to match
    if (rep.endsWith('\n')) rep = rep.slice(0, -1);
  }
  return content.slice(0, loc.start) + rep + content.slice(loc.end);
}

/** Full edit: returns { ok, content } or { ok:false, error }. */
function applyEdit(content, oldStr, newStr) {
  if (oldStr === newStr) {
    // seen in traces: the model repeats a change that is already in the file
    const already = String(newStr || '').trim() && String(content).includes(String(newStr).trim());
    return { ok: false, error: already
      ? 'old_str and new_str are identical and this text is already in the file: this change is already done. Continue with the next part of the task, or finish with a short summary.'
      : 'old_str and new_str are identical; nothing to change.' };
  }
  const loc = locateEdit(content, oldStr);
  if (loc.error) return { ok: false, error: loc.error };
  return { ok: true, content: buildEdit(content, loc, newStr), loc };
}

// ---------------------------------------------------------------- read tools

function readFile(root, { path: p, start_line, end_line } = {}) {
  const { abs, rel } = resolvePath(root, p);
  if (!fs.existsSync(abs)) return `Error: file not found: ${rel}`;
  let text;
  try { text = readTextFile(abs); } catch (e) { return `Error: cannot read ${rel}: ${e.message}`; }
  const lines = text.split('\n');
  if (lines.length && lines[lines.length - 1] === '') lines.pop();
  const total = lines.length;
  let s = parseInt(start_line, 10);
  let e = parseInt(end_line, 10);
  if (!(s >= 1)) s = 1;
  if (!(e >= s)) e = Math.min(total, s + DEFAULT_READ_LINES - 1);
  let note = '';
  if (e - s + 1 > MAX_READ_LINES) { e = s + MAX_READ_LINES - 1; }
  if (e > total) e = total;
  if (e < total) note = `\n[showing lines ${s}-${e} of ${total}; use start_line=${e + 1} to continue]`;
  if (total === 0) return `${rel} is empty.`;
  if (s > total) return `Error: start_line ${s} is beyond the end of ${rel} (${total} lines).`;
  const w = String(e).length;
  const body = lines.slice(s - 1, e).map((l, i) => `${String(s + i).padStart(w)}: ${l}`).join('\n');
  return `${rel} (${total} lines)\n${body}${note}`;
}

function listDir(root, { path: p } = {}) {
  const { abs, rel } = resolvePath(root, p, { allowRoot: true });
  if (!fs.existsSync(abs)) return `Error: directory not found: ${rel || '.'}`;
  if (!fs.statSync(abs).isDirectory()) return `Error: not a directory: ${rel}`;
  const ents = fs.readdirSync(abs, { withFileTypes: true })
    .filter((d) => !(d.isDirectory() ? IGNORED_DIRS.has(d.name) : IGNORED_FILES.has(d.name)))
    .sort((a, b) => (a.isDirectory() === b.isDirectory() ? a.name.localeCompare(b.name) : a.isDirectory() ? -1 : 1));
  if (!ents.length) return `${rel || '.'}/ is empty.`;
  const MAX = 300;
  const out = ents.slice(0, MAX).map((d) => (d.isDirectory() ? d.name + '/' : d.name));
  if (ents.length > MAX) out.push(`... (${ents.length - MAX} more)`);
  return `${rel || '.'}/\n${out.join('\n')}`;
}

/** Compact project tree (BFS so shallow entries win), max `max` entries. */
function projectTree(root, max = 200) {
  if (!root || !fs.existsSync(root)) return '';
  const picked = [];
  const queue = [''];
  let total = 0;
  while (queue.length) {
    const rel = queue.shift();
    let ents;
    try { ents = fs.readdirSync(path.join(root, rel), { withFileTypes: true }); } catch (_) { continue; }
    ents = ents
      .filter((d) => !(d.isDirectory() ? IGNORED_DIRS.has(d.name) : IGNORED_FILES.has(d.name)))
      .sort((a, b) => a.name.localeCompare(b.name));
    for (const d of ents) {
      total++;
      if (picked.length < max) {
        const r = rel ? `${rel}/${d.name}` : d.name;
        picked.push(d.isDirectory() ? r + '/' : r);
      }
      if (d.isDirectory() && picked.length < max) queue.push(rel ? `${rel}/${d.name}` : d.name);
    }
  }
  picked.sort();
  let out = picked.join('\n');
  if (total > picked.length) out += `\n... (${total - picked.length} more entries; use list_dir)`;
  return out;
}

function runRg(root, args, timeoutMs = 15000) {
  return new Promise((resolve) => {
    const child = spawn('rg', args, { cwd: root });
    let out = '';
    let err = '';
    let killed = false;
    const timer = setTimeout(() => { killed = true; child.kill('SIGKILL'); }, timeoutMs);
    child.stdout.on('data', (d) => { out += d; if (out.length > 2_000_000) { killed = true; child.kill('SIGKILL'); } });
    child.stderr.on('data', (d) => { err += d; });
    child.on('error', (e) => { clearTimeout(timer); resolve({ error: `rg failed to start: ${e.message}` }); });
    child.on('close', (code) => { clearTimeout(timer); resolve({ code, out, err, killed }); });
  });
}

async function search(root, { query, regex, glob } = {}) {
  if (typeof query !== 'string' || !query) return 'Error: query is required';
  const isRegex = String(regex).toLowerCase() === 'true';
  const args = ['-n', '--no-heading', '--color', 'never', '-S', '--max-columns', '200', '--max-columns-preview',
    '-g', '!.git', '-g', '!node_modules', '-g', '!.godot', '-g', '!.import'];
  if (!isRegex) args.push('-F');
  if (glob) args.push('-g', glob);
  args.push('-e', query, '.');
  const r = await runRg(root, args);
  if (r.error) return `Error: ${r.error}`;
  if (r.code === 1 && !r.out) return `No matches for '${query}'.`;
  if (r.code > 1 && !r.out) return `Error: rg: ${r.err.trim() || 'exit ' + r.code}`;
  const lines = r.out.split('\n').filter(Boolean).map((l) => l.replace(/^\.\//, '').replace(/^([^:]+:\d+):/, '$1: '));
  const shown = lines.slice(0, MAX_SEARCH_RESULTS);
  let res = shown.join('\n');
  if (lines.length > shown.length || r.killed) res += `\n... (more matches not shown; refine the query)`;
  return res;
}

async function semanticSearch(rag, { query } = {}) {
  if (typeof query !== 'string' || !query) return 'Error: query is required';
  if (!rag || typeof rag.search !== 'function') return 'index not built, use search';
  let hits;
  try { hits = await rag.search(query, 6); } catch (e) { return `index not built, use search (${e.message})`; }
  if (!hits || !hits.length) return 'No semantic matches. Try search with exact words.';
  return hits.slice(0, 6).map((h) => {
    const txt = String(h.text || '');
    const body = txt.length > 1200 ? txt.slice(0, 1200) + '\n...' : txt;
    return `${h.path}:${h.startLine}-${h.endLine}\n${body}`;
  }).join('\n\n');
}

// ---------------------------------------------------------------- run_command

/** Runs `bash -lc command`. Resolves { text, code, timedOut, aborted }. */
function runCommand(root, command, { onOutput, signal, timeoutMs = COMMAND_TIMEOUT_MS } = {}) {
  return new Promise((resolve) => {
    let child;
    try {
      child = spawn('bash', ['-lc', command], { cwd: root, detached: true, stdio: ['ignore', 'pipe', 'pipe'] });
    } catch (e) {
      resolve({ text: `Error: ${e.message}`, code: -1 });
      return;
    }
    let tail = Buffer.alloc(0);
    let timedOut = false;
    let aborted = false;
    const killGroup = () => { try { process.kill(-child.pid, 'SIGKILL'); } catch (_) { try { child.kill('SIGKILL'); } catch (_e) { /* gone */ } } };
    const onData = (d) => {
      tail = Buffer.concat([tail, d]);
      if (tail.length > OUTPUT_TAIL_BYTES * 2) tail = tail.subarray(tail.length - OUTPUT_TAIL_BYTES * 2);
      if (onOutput) onOutput(d.toString('utf8'));
    };
    child.stdout.on('data', onData);
    child.stderr.on('data', onData);
    const timer = setTimeout(() => { timedOut = true; killGroup(); }, timeoutMs);
    const onAbort = () => { aborted = true; killGroup(); };
    if (signal) {
      if (signal.aborted) onAbort(); else signal.addEventListener('abort', onAbort, { once: true });
    }
    const finish = (code, errMsg) => {
      clearTimeout(timer);
      if (signal) signal.removeEventListener('abort', onAbort);
      let t = tail.subarray(Math.max(0, tail.length - OUTPUT_TAIL_BYTES)).toString('utf8');
      if (tail.length > OUTPUT_TAIL_BYTES) t = '[...output truncated...]\n' + t;
      if (errMsg) t += `\n${errMsg}`;
      const status = timedOut ? `[timed out after ${Math.round(timeoutMs / 1000)}s and was killed]` : aborted ? '[stopped by user]' : `[exit code ${code}]`;
      resolve({ text: `${t.trimEnd()}\n${status}`.trim(), code, timedOut, aborted });
    };
    child.on('error', (e) => finish(-1, `spawn error: ${e.message}`));
    child.on('close', (code) => finish(code));
  });
}

// ---------------------------------------------------------------- dispatcher for read-only tools

async function executeReadOnly(name, params, { root, rag }) {
  try {
    switch (name) {
      case 'read_file': return readFile(root, params);
      case 'list_dir': return listDir(root, params);
      case 'search': return await search(root, params);
      case 'semantic_search': return await semanticSearch(rag, params);
      default: return `Error: unknown tool ${name}`;
    }
  } catch (e) {
    return `Error: ${e.message}`;
  }
}

// ---------------------------------------------------------------- command allowlist

// Shell metacharacters that can chain, redirect or substitute: such a command is never auto-approved by prefix.
const UNSAFE_SHELL = /[;&|<>`\n\r]|\$\(|\$\{/;

const normCmd = (c) => String(c == null ? '' : c).replace(/\s+/g, ' ').trim();

/** Clean a prefix the user wants to always allow; '' when unusable. A prefix with shell operators only ever matches that exact command (see isAutoApproved). */
function normalizePrefix(p) {
  const s = normCmd(p);
  if (!s || s.length > 300 || /[\n\r]/.test(String(p))) return '';
  return s;
}

/** True when `command` may run without asking: whole command explicitly allowed, or a safe command starting with an allowed prefix. */
function isAutoApproved(command, allowed) {
  const cmd = normCmd(command);
  if (!cmd || !Array.isArray(allowed)) return false;
  const list = allowed.map(normCmd).filter(Boolean);
  if (list.includes(cmd)) return true;
  if (UNSAFE_SHELL.test(String(command))) return false;
  return list.some((pre) => cmd.startsWith(pre) && (cmd.length === pre.length || cmd[pre.length] === ' '));
}

module.exports = {
  isAutoApproved, normalizePrefix,
  READ_ONLY_TOOLS, ALL_TOOLS, REQUIRED, IGNORED_DIRS,
  resolvePath, countLines, diffStats, readTextFile,
  locateEdit, buildEdit, applyEdit,
  readFile, listDir, projectTree, search, semanticSearch, runCommand, executeReadOnly,
};
