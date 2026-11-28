'use strict';
const test = require('node:test');
const assert = require('node:assert');
const { Readable } = require('node:stream');
const llm = require('../main/llm');
const settings = require('../main/settings');
const servers = require('../main/servers');

function streamOf(str, size) {
  const chunks = [];
  for (let i = 0; i < str.length; i += size) chunks.push(Buffer.from(str.slice(i, i + size)));
  return Readable.from(chunks);
}

test('readNdjson handles split chunks', async () => {
  const src = '{"a":1}\n{"a":2}\n{"a":3}';
  const out = [];
  for await (const o of llm.readNdjson(streamOf(src, 3))) out.push(o.a);
  assert.deepStrictEqual(out, [1, 2, 3]);
});

test('readSse parses data events incl. [DONE]', async () => {
  const src = 'data: {"x":1}\n\ndata: {"x":2}\r\n\r\ndata: [DONE]\n\n';
  const out = [];
  for await (const d of llm.readSse(streamOf(src, 4))) out.push(d);
  assert.deepStrictEqual(out, ['{"x":1}', '{"x":2}', '[DONE]']);
});

test('trimFim removes repeated suffix start', () => {
  assert.strictEqual(llm.trimFim('x = 1\nreturn x', 'return x\n}'), 'x = 1\n');
  assert.strictEqual(llm.trimFim('foo(a, b)', ')\nbar'), 'foo(a, b');
  assert.strictEqual(llm.trimFim('hello', 'world'), 'hello');
  assert.strictEqual(llm.trimFim('', 'abc'), '');
  assert.strictEqual(llm.trimFim('abc', ''), 'abc');
});

test('settings: defaults, resolveModelPath, in-memory override', () => {
  settings.override(null);
  assert.strictEqual(settings.DEFAULTS.threads, 6);
  assert.strictEqual(settings.resolveModelPath('models/a.gguf'), require('path').join(settings.APP_DIR, 'models/a.gguf'));
  assert.strictEqual(settings.resolveModelPath('/x/y.gguf'), '/x/y.gguf');
  settings.override({ threads: 3 });
  assert.strictEqual(settings.get().threads, 3);
  settings.override(null);
});

test('servers: args for chat/fim', () => {
  const s = Object.assign({}, settings.DEFAULTS, { chatModel: 'models/a.gguf', fimModel: 'models/b.gguf', draftModel: 'models/d.gguf', llamacppVariant: 'vulkan', gpuLayers: 99 });
  const a = servers.buildArgs('chat', s);
  assert.ok(a.includes('-md') && a.includes('-ngl') && a.includes('18091'));
  const f = servers.buildArgs('fim', s);
  assert.ok(f.includes('18092') && f.includes('4096') && !f.includes('-md'));
  assert.deepStrictEqual(servers.status().chat, 'stopped');
});

// ---- live Ollama smoke tests (skip if Ollama down / model missing) ----
async function ollamaHas(models) {
  try {
    const r = await fetch('http://127.0.0.1:11434/api/tags', { signal: AbortSignal.timeout(2000) });
    const names = (await r.json()).models.map((m) => m.name);
    return models.every((m) => names.includes(m) || names.includes(m + ':latest'));
  } catch (_) { return false; }
}

test('live: FIM returns text', async (t) => {
  if (!(await ollamaHas(['qwen2.5-coder:1.5b']))) return t.skip('Ollama/model unavailable');
  settings.override({ backend: 'ollama', fimModel: 'qwen2.5-coder:1.5b' });
  const out = await llm.fim({ prefix: 'def add(a, b):\n    return ', suffix: '\n\nprint(add(1, 2))\n', maxTokens: 16 });
  settings.override(null);
  assert.ok(out.length > 0, 'empty FIM result');
});

test('live: chatStream yields deltas and stats', async (t) => {
  if (!(await ollamaHas(['qwen2.5-coder:1.5b']))) return t.skip('Ollama/model unavailable');
  settings.override({ backend: 'ollama', chatModel: 'qwen2.5-coder:1.5b' });
  let stats = null, text = '', n = 0;
  for await (const d of llm.chatStream({ messages: [{ role: 'user', content: 'Say hi in 3 words.' }], maxTokens: 16, onStats: (s) => { stats = s; } })) { text += d; n++; }
  settings.override(null);
  assert.ok(n > 0 && text.length > 0);
  assert.ok(stats && stats.evalTokens > 0 && stats.tps > 0 && stats.ttftMs > 0, JSON.stringify(stats));
});

test('live: embed returns equal-length vectors', async (t) => {
  if (!(await ollamaHas(['nomic-embed-text']))) return t.skip('Ollama/model unavailable');
  const v = await llm.embed(['hello world', 'func foo() {}', 'x']);
  assert.strictEqual(v.length, 3);
  assert.ok(v[0].length > 0 && v.every((e) => e.length === v[0].length));
});

test('live: abort cancels chat', async (t) => {
  if (!(await ollamaHas(['qwen2.5-coder:1.5b']))) return t.skip('Ollama/model unavailable');
  settings.override({ backend: 'ollama', chatModel: 'qwen2.5-coder:1.5b' });
  const ac = new AbortController();
  let err = null;
  try {
    for await (const _ of llm.chatStream({ messages: [{ role: 'user', content: 'Count to 500.' }], signal: ac.signal })) ac.abort();
  } catch (e) { err = e; }
  settings.override(null);
  assert.ok(err && err.name === 'AbortError', 'expected AbortError, got ' + err);
});

test('health/listModels give readable output', async () => {
  const h = await llm.health();
  assert.strictEqual(typeof h.details, 'string');
  const m = await llm.listModels();
  assert.ok(Array.isArray(m.ollama) && Array.isArray(m.gguf));
});
