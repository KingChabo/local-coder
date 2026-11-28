'use strict';
// File operations confined to the project root.
const fs = require('fs');
const path = require('path');

const IGNORED_DIRS = new Set(['.git', 'node_modules', '.godot', '.import', '__pycache__', 'dist', 'build', '.venv', 'venv']);
const MAX_TREE_ENTRIES = 8000;
const MAX_READ_BYTES = 5 * 1024 * 1024;

function isIgnoredName(name, isDir) {
  if (isDir) return IGNORED_DIRS.has(name);
  return name.endsWith('.import');
}

/** true if any segment of the (relative, posix or native) path is ignored. */
function isIgnoredPath(rel) {
  const parts = rel.split(/[\\/]/).filter(Boolean);
  for (let i = 0; i < parts.length; i++) {
    if (IGNORED_DIRS.has(parts[i])) return true;
  }
  return parts.length > 0 && parts[parts.length - 1].endsWith('.import');
}

function createFsOps(getRoot) {
  function root() {
    const r = getRoot();
    if (!r) throw new Error('No project is open');
    return r;
  }

  function realRoot() {
    return fs.realpathSync(root());
  }

  // Resolve the deepest existing ancestor via realpath, so symlinks can't escape.
  function realOfDeepestExisting(abs) {
    let cur = abs;
    const tail = [];
    for (;;) {
      try {
        const real = fs.realpathSync(cur);
        return tail.length ? path.join(real, ...tail.reverse()) : real;
      } catch (e) {
        if (e.code !== 'ENOENT' && e.code !== 'ENOTDIR') throw e;
        const parent = path.dirname(cur);
        if (parent === cur) throw e;
        tail.push(path.basename(cur));
        cur = parent;
      }
    }
  }

  function inside(base, target) {
    const rel = path.relative(base, target);
    return rel === '' || (!rel.startsWith('..') && !path.isAbsolute(rel));
  }

  function resolveSafe(rel) {
    const r = root();
    const base = path.resolve(r);
    const abs = path.resolve(base, rel == null ? '' : String(rel));
    if (!inside(base, abs)) throw new Error(`Path escapes the project root: ${rel}`);
    const realBase = realRoot();
    const real = realOfDeepestExisting(abs);
    if (!inside(realBase, real)) throw new Error(`Path escapes the project root (symlink): ${rel}`);
    return abs;
  }

  function tree() {
    const r = path.resolve(root());
    let count = 0;
    let truncated = false;
    function walk(abs, rel, name) {
      const node = { name, path: rel, type: 'dir', children: [] };
      let entries;
      try {
        entries = fs.readdirSync(abs, { withFileTypes: true });
      } catch {
        return node;
      }
      const dirs = [];
      const files = [];
      for (const e of entries) {
        let isDir = e.isDirectory();
        let isFile = e.isFile();
        if (e.isSymbolicLink()) {
          try {
            const st = fs.statSync(path.join(abs, e.name));
            isDir = st.isDirectory();
            isFile = st.isFile();
          } catch { continue; }
          // Do not follow symlinked dirs (avoid cycles / escapes); list them as files-less leaves.
          if (isDir) continue;
        }
        if (isDir) {
          if (!isIgnoredName(e.name, true)) dirs.push(e.name);
        } else if (isFile) {
          if (!isIgnoredName(e.name, false)) files.push(e.name);
        }
      }
      const cmp = (a, b) => a.localeCompare(b, undefined, { sensitivity: 'base', numeric: true });
      dirs.sort(cmp);
      files.sort(cmp);
      for (const d of dirs) {
        if (count >= MAX_TREE_ENTRIES) { truncated = true; return node; }
        count++;
        node.children.push(walk(path.join(abs, d), rel ? `${rel}/${d}` : d, d));
      }
      for (const f of files) {
        if (count >= MAX_TREE_ENTRIES) { truncated = true; return node; }
        count++;
        node.children.push({ name: f, path: rel ? `${rel}/${f}` : f, type: 'file' });
      }
      return node;
    }
    const t = walk(r, '', path.basename(r));
    if (truncated) t.truncated = true;
    return t;
  }

  function readFile(rel) {
    const abs = resolveSafe(rel);
    let st;
    try { st = fs.statSync(abs); } catch (e) {
      throw new Error(`Cannot read ${rel}: ${e.code === 'ENOENT' ? 'file not found' : e.message}`);
    }
    if (!st.isFile()) throw new Error(`Cannot read ${rel}: not a regular file`);
    if (st.size > MAX_READ_BYTES) throw new Error(`Cannot read ${rel}: file is too large (${(st.size / 1048576).toFixed(1)} MB, limit 5 MB)`);
    const buf = fs.readFileSync(abs);
    const probe = buf.subarray(0, Math.min(buf.length, 8192));
    if (probe.includes(0)) throw new Error(`Cannot read ${rel}: binary file`);
    return buf.toString('utf8');
  }

  function writeFile(rel, content) {
    const abs = resolveSafe(rel);
    fs.mkdirSync(path.dirname(abs), { recursive: true });
    // re-check after mkdir (symlinked parent created/exists)
    resolveSafe(rel);
    const tmp = path.join(path.dirname(abs), `.${path.basename(abs)}.${process.pid}.${Date.now()}.tmp`);
    let mode;
    try { mode = fs.statSync(abs).mode & 0o7777; } catch { /* new file */ }
    try {
      fs.writeFileSync(tmp, content == null ? '' : String(content), 'utf8');
      if (mode !== undefined) fs.chmodSync(tmp, mode);
      fs.renameSync(tmp, abs);
    } catch (e) {
      try { fs.unlinkSync(tmp); } catch { /* ignore */ }
      throw e;
    }
  }

  function exists(rel) {
    try { return fs.existsSync(resolveSafe(rel)); } catch { return false; }
  }

  function deleteFile(rel) {
    const abs = resolveSafe(rel);
    if (abs === path.resolve(root())) throw new Error('Refusing to delete the project root');
    fs.rmSync(abs, { recursive: true, force: true });
  }

  /** watch(cb(paths[])) -> stop(); paths are root-relative with forward slashes. */
  function watch(cb) {
    const r = path.resolve(root());
    let pending = new Set();
    let timer = null;
    let watcher;
    try {
      watcher = fs.watch(r, { recursive: true }, (_ev, filename) => {
        if (!filename) return;
        const rel = String(filename).split(path.sep).join('/');
        if (isIgnoredPath(rel)) return;
        if (/(^|\/)\.[^/]*\.\d+\.\d+\.tmp$/.test(rel)) return; // our atomic temp files
        pending.add(rel);
        if (timer) return;
        timer = setTimeout(() => {
          timer = null;
          const paths = [...pending];
          pending = new Set();
          if (paths.length) { try { cb(paths); } catch { /* ignore */ } }
        }, 200);
      });
      watcher.on('error', () => { /* ignore watcher errors (e.g. root removed) */ });
    } catch (e) {
      throw new Error(`Cannot watch ${r}: ${e.message}`);
    }
    return () => {
      if (timer) clearTimeout(timer);
      timer = null;
      try { watcher.close(); } catch { /* ignore */ }
    };
  }

  return { resolveSafe, tree, readFile, writeFile, exists, deleteFile, watch };
}

module.exports = { createFsOps, isIgnoredPath, IGNORED_DIRS };
