'use strict';
const test = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const crypto = require('crypto');
const { createFsOps } = require('../main/fsops');
const { createRag, chunkText } = require('../main/rag');

const DIM = 256;
function bow(text) {
  const v = new Array(DIM).fill(0);
  for (const w of text.toLowerCase().split(/[^a-z0-9_]+/).filter(Boolean)) {
    v[crypto.createHash('md5').update(w).digest().readUInt16BE(0) % DIM] += 1;
  }
  return v;
}
function makeEmbed() {
  const calls = [];
  const fn = async (texts) => { calls.push(texts); return texts.map(t => bow(t.replace(/^search_(document|query): /, ''))); };
  fn.calls = calls;
  return fn;
}
function withHome(t) {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'lc-home-'));
  const old = process.env.HOME;
  // os.homedir() honors $HOME on POSIX
  process.env.HOME = home;
  t.after(() => { process.env.HOME = old; });
  return home;
}

test('chunkText: 60-line windows with 10-line overlap', () => {
  const text = Array.from({ length: 130 }, (_, i) => `line${i + 1}`).join('\n');
  const c = chunkText(text);
  assert.deepStrictEqual(c.map(x => [x.startLine, x.endLine]), [[1, 60], [51, 110], [101, 130]]);
  assert.strictEqual(chunkText('').length, 0);
  assert.deepStrictEqual(chunkText('a\nb').map(x => [x.startLine, x.endLine]), [[1, 2]]);
});

test('build + search + incremental rebuild + persistence', async (t) => {
  const home = withHome(t);
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'lc-rag-'));
  fs.mkdirSync(path.join(root, 'node_modules'));
  fs.writeFileSync(path.join(root, 'node_modules', 'skip.js'), 'ignored ignored');
  fs.writeFileSync(path.join(root, 'player.gd'), 'func jump():\n\tvelocity.y = jump_speed\n');
  fs.writeFileSync(path.join(root, 'net.py'), 'def connect_socket(host):\n    return socket.create_connection(host)\n');
  fs.writeFileSync(path.join(root, 'big.js'), 'x'.repeat(401 * 1024));
  fs.writeFileSync(path.join(root, 'img.png'), Buffer.from([0, 1, 2]));
  const embed = makeEmbed();
  const rag = createRag({ getRoot: () => root, fsops: createFsOps(() => root), embed });
  assert.strictEqual(rag.status().state, 'none');

  const progress = [];
  const r = await rag.build(p => progress.push(p));
  assert.strictEqual(r.files, 2);
  assert.strictEqual(r.chunks, 2);
  assert.strictEqual(rag.status().state, 'ready');
  assert.deepStrictEqual(progress[progress.length - 1], { done: 2, total: 2 });
  const docInputs = embed.calls.flat();
  assert.ok(docInputs.every(s => s.startsWith('search_document: ')));
  assert.ok(docInputs.some(s => s.includes('player.gd:1-2')));

  const hits = await rag.search('socket connection to host', 2);
  assert.strictEqual(hits[0].path, 'net.py');
  assert.strictEqual(hits[0].startLine, 1);
  assert.ok(hits[0].score > hits[1].score);
  assert.ok(embed.calls.flat().includes('search_query: socket connection to host'));
  const hits2 = await rag.search('jump velocity', 1);
  assert.strictEqual(hits2[0].path, 'player.gd');

  // incremental: nothing changed -> no new embed calls
  const before = embed.calls.length;
  const r2 = await rag.build();
  assert.strictEqual(embed.calls.length, before);
  assert.strictEqual(r2.chunks, 2);

  // change one file -> only that file re-embedded
  await new Promise(r => setTimeout(r, 20));
  fs.writeFileSync(path.join(root, 'net.py'), 'def connect_socket(host, port):\n    pass\n# more\n');
  const r3 = await rag.build();
  assert.strictEqual(embed.calls.length, before + 1);
  assert.strictEqual(embed.calls[embed.calls.length - 1].length, 1);
  assert.strictEqual(r3.files, 2);

  // delete a file -> dropped
  fs.unlinkSync(path.join(root, 'player.gd'));
  const r4 = await rag.build();
  assert.strictEqual(r4.files, 1);

  // persistence: new instance loads from ~/.cache/local-coder/index without embedding
  const embed2 = makeEmbed();
  const rag2 = createRag({ getRoot: () => root, fsops: createFsOps(() => root), embed: embed2 });
  const st = rag2.load();
  assert.strictEqual(st.state, 'ready');
  assert.strictEqual(st.files, 1);
  assert.ok(fs.readdirSync(path.join(home, '.cache', 'local-coder', 'index')).some(f => f.endsWith('.json')));
  const h = await rag2.search('connect socket port', 1);
  assert.strictEqual(h[0].path, 'net.py');
});

test('keyword boost caps at +0.2 and embed errors surface as state=error', async (t) => {
  withHome(t);
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'lc-rag-'));
  fs.writeFileSync(path.join(root, 'a.js'), 'alpha beta gamma delta epsilon\n');
  const embed = async (texts) => texts.map(() => { const v = new Array(8).fill(0); v[0] = 1; return v; });
  const rag = createRag({ getRoot: () => root, fsops: createFsOps(() => root), embed });
  await rag.build();
  const [hit] = await rag.search('alpha beta gamma delta epsilon', 1);
  assert.ok(Math.abs(hit.score - 1.2) < 1e-6, String(hit.score));

  const root2 = fs.mkdtempSync(path.join(os.tmpdir(), 'lc-rag-'));
  fs.writeFileSync(path.join(root2, 'a.js'), 'x\n');
  const bad = createRag({ getRoot: () => root2, fsops: createFsOps(() => root2), embed: async () => { throw new Error('ollama down'); } });
  await assert.rejects(bad.build(), /ollama down/);
  assert.strictEqual(bad.status().state, 'error');
  assert.match(bad.status().error, /ollama down/);
});

test('live Ollama embedding smoke (nomic-embed-text)', async (t) => {
  withHome(t);
  async function ollamaEmbed(texts) {
    const res = await fetch('http://127.0.0.1:11434/api/embed', {
      method: 'POST', headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ model: 'nomic-embed-text', input: texts }),
    });
    if (!res.ok) throw new Error(`embed HTTP ${res.status}`);
    return (await res.json()).embeddings;
  }
  try { await ollamaEmbed(['ping']); } catch (e) { return t.skip('Ollama/nomic-embed-text unavailable: ' + e.message); }
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'lc-rag-'));
  fs.writeFileSync(path.join(root, 'player.gd'), 'extends CharacterBody3D\nfunc _physics_process(delta):\n\tvelocity.y -= gravity * delta\n\tmove_and_slide()\n');
  fs.writeFileSync(path.join(root, 'db.py'), 'import sqlite3\ndef open_db(path):\n    return sqlite3.connect(path)\n');
  fs.writeFileSync(path.join(root, 'README.md'), '# Notes\nThis app renders a sidebar with recent files.\n');
  const rag = createRag({ getRoot: () => root, fsops: createFsOps(() => root), embed: ollamaEmbed });
  const r = await rag.build();
  assert.strictEqual(r.files, 3);
  const hits = await rag.search('where is the database connection opened', 1);
  assert.strictEqual(hits[0].path, 'db.py');
  const hits2 = await rag.search('character gravity and movement', 1);
  assert.strictEqual(hits2[0].path, 'player.gd');
});
