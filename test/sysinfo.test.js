'use strict';
const test = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { systemInfo, parseMeminfo, buildHint, friendlyName, topProcesses } = require('../main/sysinfo');
const { addHistory, setLastPosition, getLastPosition, normalizeState } = require('../main/history');

function fakeProc(procs, meminfo) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'lc-proc-'));
  for (const [pid, { comm, rssGb, cmdline }] of Object.entries(procs)) {
    fs.mkdirSync(path.join(dir, pid));
    fs.writeFileSync(path.join(dir, pid, 'comm'), comm + '\n');
    fs.writeFileSync(path.join(dir, pid, 'statm'), `0 ${Math.round((rssGb * 1024 ** 3) / 4096)} 0 0 0 0 0\n`);
    fs.writeFileSync(path.join(dir, pid, 'cmdline'), cmdline || comm);
  }
  const mi = path.join(dir, 'meminfo');
  fs.writeFileSync(mi, meminfo);
  return { dir, mi };
}
const meminfo = (availGb, swapUsedGb = 0) => `MemTotal: 30000000 kB\nMemAvailable: ${Math.round(availGb * 1024 * 1024)} kB\nSwapTotal: 8388608 kB\nSwapFree: ${8388608 - Math.round(swapUsedGb * 1024 * 1024)} kB\n`;

test('parseMeminfo', () => {
  const m = parseMeminfo(meminfo(2.5, 1));
  assert.ok(Math.abs(m.memAvailableGb - 2.5) < 0.01);
  assert.ok(Math.abs(m.swapUsedGb - 1) < 0.01);
});

test('friendlyName uses script name for generic interpreters', () => {
  assert.strictEqual(friendlyName('python3', 'python3\0/opt/ImageTool/main.py\0--port'), 'ImageTool');
  assert.strictEqual(friendlyName('python3', 'python3\0/opt/tool/serve.py'), 'serve');
  assert.strictEqual(friendlyName('firefox', 'firefox'), 'firefox');
  assert.strictEqual(friendlyName('Isolated Web Co', '/usr/lib/firefox/firefox\0-contentproc'), 'firefox');
});

test('low memory with loaded model: hint names the 3 biggest other apps', async () => {
  const { dir, mi } = fakeProc({
    1: { comm: 'firefox', rssGb: 1.5 }, 2: { comm: 'firefox', rssGb: 1.3 },
    3: { comm: 'python3', rssGb: 1.9, cmdline: 'python3\0/x/ImageTool/main.py' },
    4: { comm: 'chatbridge', rssGb: 0.9 }, 5: { comm: 'tiny', rssGb: 0.1 },
    6: { comm: 'ollama', rssGb: 17 },
  }, meminfo(2.1, 3));
  const info = await systemInfo({
    settings: { get: () => ({ chatModel: 'm', fimModel: 'f' }) }, rag: { status: () => ({ chunks: 42 }) },
    procDir: dir, meminfoPath: mi, ollamaState: async () => ({ loaded: true, sizeGb: 16 }),
  });
  assert.strictEqual(info.lowMemory, true);
  assert.strictEqual(info.indexChunks, 42);
  assert.strictEqual(info.swapUsedGb, 3);
  assert.strictEqual(info.hint, 'Memory is tight (2.1 GB free) — the AI will be slow. Biggest other apps: firefox 2.8 GB, ImageTool 1.9 GB, chatbridge 0.9 GB.');
});

test('thresholds: loaded < 3 GB; not loaded < model + 2 GB', async () => {
  const st = (avail, state) => {
    const { dir, mi } = fakeProc({ 1: { comm: 'x', rssGb: 1 } }, meminfo(avail));
    return systemInfo({ settings: { get: () => ({}) }, procDir: dir, meminfoPath: mi, ollamaState: async () => state });
  };
  assert.strictEqual((await st(3.5, { loaded: true, sizeGb: 16 })).lowMemory, false);
  assert.strictEqual((await st(2.9, { loaded: true, sizeGb: 16 })).lowMemory, true);
  assert.strictEqual((await st(17, { loaded: false, sizeGb: 16 })).lowMemory, true);
  const ok = await st(19, { loaded: false, sizeGb: 16 });
  assert.strictEqual(ok.lowMemory, false);
  assert.strictEqual(ok.hint, '');
});

test('history: appended, request cut to 120 chars, last 50 kept', () => {
  const state = {};
  for (let i = 0; i < 60; i++) addHistory(state, { root: '/p', request: (i === 59 ? 'x'.repeat(300) : 'task ' + i), summary: 's', files: ['a', 'a', 'b'], time: i });
  assert.strictEqual(state.history.length, 50);
  assert.strictEqual(state.history[0].request, 'task 10');
  assert.strictEqual(state.history[49].request.length, 120);
  assert.deepStrictEqual(state.history[0].files, ['a', 'b']);
  assert.deepStrictEqual(Object.keys(state.history[0]).sort(), ['files', 'request', 'root', 'summary', 'time']);
});

test('lastPosition per root + normalizeState drops junk', () => {
  const s = {};
  setLastPosition(s, '/p', 'src/a.gd', 12);
  setLastPosition(s, '/q', 'b.py', 0);
  assert.deepStrictEqual(getLastPosition(s, '/p'), { path: 'src/a.gd', line: 12 });
  assert.deepStrictEqual(getLastPosition(s, '/q'), { path: 'b.py', line: 1 });
  assert.strictEqual(getLastPosition(s, '/none'), null);
  const n = normalizeState({ lastProject: '/p', recent: ['/p', 5], history: [{ root: '/p', request: 'r' }, 'junk', null], lastPosition: { '/p': { path: 'a', line: 3 }, '/q': 'bad' } });
  assert.deepStrictEqual(n.recent, ['/p']);
  assert.strictEqual(n.history.length, 1);
  assert.deepStrictEqual(Object.keys(n.lastPosition), ['/p']);
  assert.deepStrictEqual(normalizeState(null).history, []);
});
