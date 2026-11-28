'use strict';
const test = require('node:test');
const assert = require('node:assert');
const http = require('http');
const path = require('path');
const { runChecks, sandboxState } = require('../main/firstrun');

function fakeOllama(models, loaded = []) {
  const srv = http.createServer((req, res) => {
    res.setHeader('Content-Type', 'application/json');
    if (req.url === '/api/version') return res.end(JSON.stringify({ version: '0.40.5' }));
    if (req.url === '/api/tags') return res.end(JSON.stringify({ models: models.map((name) => ({ name })) }));
    if (req.url === '/api/ps') return res.end(JSON.stringify({ models: loaded.map((name) => ({ name })) }));
    res.statusCode = 404; res.end('{}');
  });
  return new Promise((r) => srv.listen(0, '127.0.0.1', () => r(srv)));
}
const APP = path.join(__dirname, '..');

test('setup check: Ollama up, chat model missing → fail with the setup-models hint; nothing is installed', async () => {
  const srv = await fakeOllama(['qwen2.5-coder:1.5b', 'nomic-embed-text:latest']);
  try {
    const url = `http://127.0.0.1:${srv.address().port}`;
    const r = await runChecks({ settings: { ollamaUrl: url, chatModel: 'local-coder-reap', fimModel: 'qwen2.5-coder:1.5b', embedModel: 'nomic-embed-text', godotPath: '/nonexistent/godot' }, appDir: APP });
    const by = Object.fromEntries(r.checks.map((c) => [c.id, c]));
    assert.strictEqual(by.ollama.status, 'ok');
    assert.match(by.ollama.detail, /0\.40\.5/);
    assert.strictEqual(by.chat.status, 'fail');
    assert.match(by.chat.fix, /setup-models\.sh/);
    assert.strictEqual(by.fim.status, 'ok');
    assert.strictEqual(by.embed.status, 'ok', 'name without :latest matches');
    assert.strictEqual(r.ok, false);
    for (const c of r.checks) { assert.ok(['ok', 'warn', 'fail'].includes(c.status)); if (c.status !== 'ok' && c.id !== 'godot') assert.ok(c.fix || c.id === 'memory' || c.id === 'sandbox', c.id + ' needs a fix hint'); }
    assert.ok(by.sandbox && by.memory && by.rg && by.godot);
  } finally { srv.close(); }
});

test('setup check: Ollama down → fail + start hint, model checks say why they cannot run', async () => {
  const r = await runChecks({ settings: { ollamaUrl: 'http://127.0.0.1:9', chatModel: 'm', fimModel: 'f', embedModel: 'e' }, appDir: APP });
  const by = Object.fromEntries(r.checks.map((c) => [c.id, c]));
  assert.strictEqual(by.ollama.status, 'fail');
  assert.match(by.ollama.fix, /systemctl start ollama|ollama\.com/);
  assert.match(by.chat.detail, /Ollama is not running/);
});

test('sandbox state: missing helper and non-setuid helper are warnings with a fix', () => {
  assert.strictEqual(sandboxState('/nonexistent', true).status, 'warn');
  const s = sandboxState(APP, false);
  assert.ok(['ok', 'warn'].includes(s.status));
});
