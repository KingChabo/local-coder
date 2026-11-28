'use strict';
const test = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { createFsOps } = require('../main/fsops');

function tmp() { return fs.mkdtempSync(path.join(os.tmpdir(), 'lc-fs-')); }

test('resolveSafe blocks ../ and absolute escapes, allows inside', () => {
  const root = tmp();
  const f = createFsOps(() => root);
  assert.throws(() => f.resolveSafe('../x'), /escapes/);
  assert.throws(() => f.resolveSafe('a/../../x'), /escapes/);
  assert.throws(() => f.resolveSafe('/etc/passwd'), /escapes/);
  assert.strictEqual(f.resolveSafe('a/b.txt'), path.join(root, 'a', 'b.txt'));
  assert.strictEqual(f.resolveSafe(''), root);
});

test('resolveSafe blocks symlink escape (file, dir, and write through dir link)', () => {
  const root = tmp();
  const outside = tmp();
  fs.writeFileSync(path.join(outside, 'secret.txt'), 'x');
  fs.symlinkSync(outside, path.join(root, 'link'));
  fs.symlinkSync(path.join(outside, 'secret.txt'), path.join(root, 'file-link'));
  const f = createFsOps(() => root);
  assert.throws(() => f.resolveSafe('link/secret.txt'), /symlink/);
  assert.throws(() => f.resolveSafe('file-link'), /symlink/);
  assert.throws(() => f.writeFile('link/new.txt', 'hi'), /symlink/);
  assert.ok(!fs.existsSync(path.join(outside, 'new.txt')));
});

test('tree ignores heavy dirs, sorts dirs first, nodes shaped per contract', () => {
  const root = tmp();
  for (const d of ['.git', 'node_modules/x', '.godot', '__pycache__', 'dist', 'build', '.venv', 'venv', 'src/sub']) fs.mkdirSync(path.join(root, d), { recursive: true });
  fs.writeFileSync(path.join(root, 'z.txt'), '');
  fs.writeFileSync(path.join(root, 'a.txt'), '');
  fs.writeFileSync(path.join(root, 'tex.png.import'), '');
  fs.writeFileSync(path.join(root, 'src', 'main.js'), '');
  const t = createFsOps(() => root).tree();
  assert.strictEqual(t.path, '');
  assert.strictEqual(t.type, 'dir');
  assert.deepStrictEqual(t.children.map(c => c.name), ['src', 'a.txt', 'z.txt']);
  const src = t.children[0];
  assert.deepStrictEqual(src.children.map(c => [c.name, c.path, c.type]), [['sub', 'src/sub', 'dir'], ['main.js', 'src/main.js', 'file']]);
});

test('tree caps at 8000 entries', () => {
  const root = tmp();
  for (let i = 0; i < 8100; i++) fs.writeFileSync(path.join(root, `f${i}.txt`), '');
  const t = createFsOps(() => root).tree();
  assert.strictEqual(t.children.length, 8000);
  assert.strictEqual(t.truncated, true);
});

test('read/write: atomic write, mkdir -p, no temp leftovers, overwrite', () => {
  const root = tmp();
  const f = createFsOps(() => root);
  f.writeFile('deep/er/file.txt', 'hello');
  assert.strictEqual(f.readFile('deep/er/file.txt'), 'hello');
  f.writeFile('deep/er/file.txt', 'v2');
  assert.strictEqual(f.readFile('deep/er/file.txt'), 'v2');
  assert.deepStrictEqual(fs.readdirSync(path.join(root, 'deep/er')), ['file.txt']);
  assert.ok(f.exists('deep/er/file.txt'));
  assert.ok(!f.exists('nope.txt'));
  f.deleteFile('deep/er/file.txt');
  assert.ok(!f.exists('deep/er/file.txt'));
});

test('readFile refuses binary and >5MB with clear errors', () => {
  const root = tmp();
  const f = createFsOps(() => root);
  fs.writeFileSync(path.join(root, 'b.bin'), Buffer.from([1, 2, 0, 3]));
  assert.throws(() => f.readFile('b.bin'), /binary/);
  fs.writeFileSync(path.join(root, 'big.txt'), Buffer.alloc(5 * 1024 * 1024 + 1, 'a'));
  assert.throws(() => f.readFile('big.txt'), /too large/);
  assert.throws(() => f.readFile('missing.txt'), /not found/);
});

test('watch debounces, reports relative paths, ignores ignored dirs', async () => {
  const root = tmp();
  fs.mkdirSync(path.join(root, 'node_modules'));
  fs.mkdirSync(path.join(root, 'src'));
  const f = createFsOps(() => root);
  const batches = [];
  const stop = f.watch(p => batches.push(p));
  await new Promise(r => setTimeout(r, 100));
  fs.writeFileSync(path.join(root, 'node_modules', 'ignored.js'), 'x');
  fs.writeFileSync(path.join(root, 'src', 'a.js'), '1');
  fs.writeFileSync(path.join(root, 'src', 'b.js'), '2');
  await new Promise(r => setTimeout(r, 600));
  stop();
  const all = batches.flat();
  assert.ok(all.includes('src/a.js') && all.includes('src/b.js'), JSON.stringify(all));
  assert.ok(!all.some(p => p.includes('node_modules')));
  assert.strictEqual(batches.length, 1, 'writes within 200ms are debounced into one batch');
});
