'use strict';
// Project index: chunk text files, embed, cosine search. Incremental per file (mtime+size).
const fs = require('fs');
const os = require('os');
const path = require('path');
const crypto = require('crypto');
const { IGNORED_DIRS } = require('./fsops');

const TEXT_EXT = new Set([
  '.js', '.mjs', '.cjs', '.jsx', '.ts', '.tsx', '.json', '.md', '.markdown', '.txt', '.cfg', '.ini', '.toml', '.yml', '.yaml',
  '.gd', '.cs', '.py', '.html', '.htm', '.css', '.scss', '.sh', '.bash', '.zsh', '.c', '.h', '.cpp', '.hpp', '.cc', '.rs',
  '.go', '.java', '.kt', '.lua', '.rb', '.php', '.sql', '.xml', '.glsl', '.gdshader', '.shader', '.tscn', '.tres', '.godot',
  '.svelte', '.vue', '.desktop', '.service',
]);
const SMALL_ONLY_EXT = new Set(['.tscn', '.tres']);
const MAX_FILE_BYTES = 400 * 1024;
const MAX_SMALL_BYTES = 100 * 1024;
const WINDOW = 60;
const OVERLAP = 10;
const BATCH = 32;
const MAX_EMBED_CHARS = 4000;
const INDEX_VERSION = 1;

function cacheDir() {
  return path.join(os.homedir(), '.cache', 'local-coder', 'index');
}

function chunkText(text) {
  const lines = text.split('\n');
  if (lines.length > 1 && lines[lines.length - 1] === '') lines.pop();
  const chunks = [];
  const step = WINDOW - OVERLAP;
  for (let s = 0; s < lines.length; s += step) {
    const e = Math.min(lines.length, s + WINDOW);
    const body = lines.slice(s, e).join('\n');
    if (body.trim()) chunks.push({ startLine: s + 1, endLine: e, text: body });
    if (e >= lines.length) break;
  }
  return chunks;
}

function normalize(vec) {
  const f = new Float32Array(vec.length);
  let n = 0;
  for (let i = 0; i < vec.length; i++) { f[i] = vec[i]; n += vec[i] * vec[i]; }
  n = Math.sqrt(n) || 1;
  for (let i = 0; i < f.length; i++) f[i] /= n;
  return f;
}

function f32ToB64(f) { return Buffer.from(f.buffer, f.byteOffset, f.byteLength).toString('base64'); }
function b64ToF32(s) {
  const b = Buffer.from(s, 'base64');
  const ab = new ArrayBuffer(b.length);
  new Uint8Array(ab).set(b);
  return new Float32Array(ab);
}

function createRag({ getRoot, fsops, embed }) {
  // files: rel -> { mtimeMs, size, chunks: [{startLine,endLine,text,vec:Float32Array}] }
  let files = new Map();
  let loadedRoot = null;
  let st = { state: 'none', files: 0, chunks: 0, progress: 0 };
  let building = null;

  function indexPath(root) {
    const h = crypto.createHash('sha1').update(path.resolve(root)).digest('hex');
    return path.join(cacheDir(), `${h}.json`);
  }

  function countChunks() {
    let c = 0;
    for (const f of files.values()) c += f.chunks.length;
    return c;
  }

  function refreshCounts() {
    st.files = files.size;
    st.chunks = countChunks();
  }

  function load() {
    const root = getRoot();
    files = new Map();
    loadedRoot = root || null;
    st = { state: 'none', files: 0, chunks: 0, progress: 0 };
    if (!root) return status();
    try {
      const data = JSON.parse(fs.readFileSync(indexPath(root), 'utf8'));
      if (data.version === INDEX_VERSION && data.root === path.resolve(root)) {
        for (const [rel, f] of Object.entries(data.files)) {
          files.set(rel, {
            mtimeMs: f.mtimeMs, size: f.size,
            chunks: f.chunks.map(c => ({ startLine: c.s, endLine: c.e, text: c.t, vec: b64ToF32(c.v) })),
          });
        }
        refreshCounts();
        if (files.size) st.state = 'ready';
        st.progress = st.state === 'ready' ? 1 : 0;
      }
    } catch (e) {
      if (e.code !== 'ENOENT') st = { ...st, state: 'error', error: `Cannot load index: ${e.message}` };
    }
    return status();
  }

  function save(root) {
    const out = { version: INDEX_VERSION, root: path.resolve(root), files: {} };
    for (const [rel, f] of files) {
      out.files[rel] = {
        mtimeMs: f.mtimeMs, size: f.size,
        chunks: f.chunks.map(c => ({ s: c.startLine, e: c.endLine, t: c.text, v: f32ToB64(c.vec) })),
      };
    }
    const p = indexPath(root);
    fs.mkdirSync(path.dirname(p), { recursive: true });
    const tmp = `${p}.${process.pid}.tmp`;
    fs.writeFileSync(tmp, JSON.stringify(out));
    fs.renameSync(tmp, p);
  }

  function listSourceFiles(root) {
    const out = [];
    (function walk(abs, rel) {
      let entries;
      try { entries = fs.readdirSync(abs, { withFileTypes: true }); } catch { return; }
      for (const e of entries) {
        if (e.isSymbolicLink()) continue;
        const r = rel ? `${rel}/${e.name}` : e.name;
        if (e.isDirectory()) {
          if (!IGNORED_DIRS.has(e.name)) walk(path.join(abs, e.name), r);
        } else if (e.isFile()) {
          const ext = path.extname(e.name).toLowerCase();
          if (!TEXT_EXT.has(ext) || e.name.endsWith('.import')) continue;
          let s;
          try { s = fs.statSync(path.join(abs, e.name)); } catch { continue; }
          const limit = SMALL_ONLY_EXT.has(ext) ? MAX_SMALL_BYTES : MAX_FILE_BYTES;
          if (s.size > limit || s.size === 0) continue;
          out.push({ rel: r, abs: path.join(abs, e.name), mtimeMs: s.mtimeMs, size: s.size });
        }
      }
    })(root, '');
    return out;
  }

  async function doBuild(onProgress) {
    const root = getRoot();
    if (!root) throw new Error('No project is open');
    const t0 = Date.now();
    if (loadedRoot !== root) load();
    const src = listSourceFiles(root);
    const seen = new Set(src.map(f => f.rel));
    for (const rel of [...files.keys()]) if (!seen.has(rel)) files.delete(rel);

    // collect chunks needing embedding
    const todo = []; // {rel, meta, chunk}
    const pendingFiles = new Map();
    for (const f of src) {
      const old = files.get(f.rel);
      if (old && old.mtimeMs === f.mtimeMs && old.size === f.size) continue;
      let text;
      try {
        const buf = fs.readFileSync(f.abs);
        if (buf.subarray(0, 8192).includes(0)) { files.delete(f.rel); continue; }
        text = buf.toString('utf8');
      } catch { files.delete(f.rel); continue; }
      const chunks = chunkText(text);
      pendingFiles.set(f.rel, { mtimeMs: f.mtimeMs, size: f.size, chunks: [] });
      for (const c of chunks) todo.push({ rel: f.rel, chunk: c });
    }

    const total = todo.length;
    let done = 0;
    st.progress = total ? 0 : 1;
    if (onProgress) onProgress({ done, total });
    for (let i = 0; i < todo.length; i += BATCH) {
      const batch = todo.slice(i, i + BATCH);
      const inputs = batch.map(b => {
        const label = `${b.rel}:${b.chunk.startLine}-${b.chunk.endLine}\n${b.chunk.text}`;
        return 'search_document: ' + label.slice(0, MAX_EMBED_CHARS);
      });
      const vecs = await embed(inputs);
      if (!Array.isArray(vecs) || vecs.length !== batch.length) throw new Error(`Embedding returned ${vecs && vecs.length} vectors for ${batch.length} inputs`);
      batch.forEach((b, j) => {
        pendingFiles.get(b.rel).chunks.push({ startLine: b.chunk.startLine, endLine: b.chunk.endLine, text: b.chunk.text, vec: normalize(vecs[j]) });
      });
      done += batch.length;
      st.progress = total ? done / total : 1;
      if (onProgress) onProgress({ done, total });
    }
    for (const [rel, f] of pendingFiles) files.set(rel, f);
    refreshCounts();
    save(root);
    return { files: files.size, chunks: st.chunks, ms: Date.now() - t0 };
  }

  async function build(onProgress) {
    if (building) return building;
    st = { ...st, state: 'building', progress: 0 };
    delete st.error;
    building = (async () => {
      try {
        const r = await doBuild(onProgress);
        st.state = 'ready';
        st.progress = 1;
        return r;
      } catch (e) {
        st.state = 'error';
        st.error = e.message;
        throw e;
      } finally {
        building = null;
      }
    })();
    return building;
  }

  async function search(query, k = 6) {
    if (loadedRoot !== getRoot()) load();
    if (!files.size) throw new Error('Project index is empty — build the index first');
    const [qv] = await embed(['search_query: ' + query]);
    const q = normalize(qv);
    const terms = [...new Set(String(query).toLowerCase().split(/[^a-z0-9_]+/).filter(t => t.length > 2))];
    const scored = [];
    for (const [rel, f] of files) {
      for (const c of f.chunks) {
        if (c.vec.length !== q.length) continue;
        let dot = 0;
        for (let i = 0; i < q.length; i++) dot += q[i] * c.vec[i];
        let boost = 0;
        if (terms.length) {
          const low = c.text.toLowerCase();
          for (const t of terms) if (low.includes(t)) boost += 0.05;
          boost = Math.min(0.2, boost);
        }
        scored.push({ path: rel, startLine: c.startLine, endLine: c.endLine, text: c.text, score: dot + boost });
      }
    }
    scored.sort((a, b) => b.score - a.score);
    return scored.slice(0, k);
  }

  function status() {
    return { ...st };
  }

  return { build, search, status, load };
}

module.exports = { createRag, chunkText };
