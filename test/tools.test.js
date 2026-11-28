'use strict';
const test = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const T = require('../main/tools');

function proj(files = {}) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'lc-tools-'));
  for (const [p, c] of Object.entries(files)) {
    fs.mkdirSync(path.dirname(path.join(root, p)), { recursive: true });
    fs.writeFileSync(path.join(root, p), c);
  }
  return root;
}

test('resolvePath rejects escapes', () => {
  const root = proj({ 'a.txt': 'x' });
  assert.throws(() => T.resolvePath(root, '../x'), /escapes/);
  assert.throws(() => T.resolvePath(root, 'a/../../x'), /escapes/);
  assert.throws(() => T.resolvePath(root, '/etc/passwd'), /escapes/);
  assert.throws(() => T.resolvePath(root, ''), /required/);
  assert.strictEqual(T.resolvePath(root, './a.txt').rel, 'a.txt');
  assert.strictEqual(T.resolvePath(root, path.join(root, 'sub/b.txt')).rel, 'sub/b.txt');
  assert.strictEqual(T.resolvePath(root, '.', { allowRoot: true }).rel, '');
});

test('resolvePath rejects symlink escape', () => {
  const root = proj({});
  const outside = fs.mkdtempSync(path.join(os.tmpdir(), 'lc-out-'));
  fs.symlinkSync(outside, path.join(root, 'link'));
  assert.throws(() => T.resolvePath(root, 'link/file.txt'), /symlink/);
});

test('read tools report escapes as errors', async () => {
  const root = proj({});
  const r = await T.executeReadOnly('read_file', { path: '../../etc/passwd' }, { root });
  assert.match(r, /^Error: .*escapes/);
});

test('read_file numbers lines, ranges and 400-line cap', async () => {
  const body = Array.from({ length: 1000 }, (_, i) => `l${i + 1}`).join('\n') + '\n';
  const root = proj({ 'big.txt': body, 'small.txt': 'a\nb\nc\n' });
  const small = T.readFile(root, { path: 'small.txt' });
  assert.match(small, /small\.txt \(3 lines\)/);
  assert.match(small, /1: a\n2: b\n3: c$/);
  const part = T.readFile(root, { path: 'small.txt', start_line: '2', end_line: '2' });
  assert.ok(part.endsWith('2: b') || /2: b/.test(part));
  assert.ok(!/3: c/.test(part.split('\n').slice(1).join('\n').replace(/\[.*/s, '')));
  const big = T.readFile(root, { path: 'big.txt' });
  assert.ok(big.includes('200: l200'));
  assert.ok(!big.includes('201: l201'));
  assert.match(big, /start_line=201/);
  const ranged = T.readFile(root, { path: 'big.txt', start_line: '1', end_line: '900' });
  assert.ok(ranged.includes('400: l400') && !ranged.includes('401: l401'));
  assert.match(T.readFile(root, { path: 'nope.txt' }), /not found/);
  assert.match(T.readFile(root, { path: 'small.txt', start_line: '99' }), /beyond/);
});

test('list_dir ignores junk dirs, dirs end with /', () => {
  const root = proj({ 'src/a.gd': '', 'b.txt': '', 'node_modules/x/y.js': '', '.git/HEAD': '', '.godot/z': '' });
  const out = T.listDir(root, {});
  assert.match(out, /src\//);
  assert.match(out, /b\.txt/);
  assert.ok(!/node_modules|\.git|\.godot/.test(out));
  assert.ok(out.indexOf('src/') < out.indexOf('b.txt'), 'dirs first');
  assert.match(T.listDir(root, { path: 'src' }), /a\.gd/);
  assert.match(T.listDir(root, { path: 'nope' }), /not found/);
});

test('projectTree caps entries', () => {
  const files = {};
  for (let i = 0; i < 50; i++) files[`d${i}/f.txt`] = '';
  const root = proj(files);
  const t = T.projectTree(root, 20);
  assert.strictEqual(t.split('\n').filter((l) => !l.startsWith('...')).length, 20);
  assert.match(t, /more entries/);
});

test('search finds matches, supports regex and glob, no match message', async () => {
  const root = proj({ 'a.gd': 'func jump():\n\tpass\n', 'b.txt': 'jump here\n', 'node_modules/n.js': 'jump' });
  const r = await T.search(root, { query: 'jump' });
  assert.match(r, /a\.gd:1: func jump\(\):/);
  assert.match(r, /b\.txt:1: jump here/);
  assert.ok(!/node_modules/.test(r));
  const g = await T.search(root, { query: 'jump', glob: '*.gd' });
  assert.ok(/a\.gd/.test(g) && !/b\.txt/.test(g));
  const re = await T.search(root, { query: 'fu.c \\w+', regex: 'true' });
  assert.match(re, /a\.gd:1/);
  assert.match(await T.search(root, { query: 'zzzzqq' }), /No matches/);
  // literal by default (regex chars not interpreted)
  assert.match(await T.search(root, { query: 'ju.p' }), /No matches/);
});

test('semantic_search: no rag -> hint; with rag formats chunks', async () => {
  assert.strictEqual(await T.semanticSearch(null, { query: 'x' }), 'index not built, use search');
  const rag = { search: async () => [{ path: 'a.gd', startLine: 3, endLine: 9, text: 'func x()', score: 0.9 }] };
  const r = await T.semanticSearch(rag, { query: 'x' });
  assert.match(r, /^a\.gd:3-9\nfunc x\(\)/);
  const bad = { search: async () => { throw new Error('boom'); } };
  assert.match(await T.semanticSearch(bad, { query: 'x' }), /index not built/);
});

test('edit_file: exact unique match replaces', () => {
  const c = 'a\nb\nc\n';
  const r = T.applyEdit(c, 'b', 'B');
  assert.ok(r.ok);
  assert.strictEqual(r.content, 'a\nB\nc\n');
});

test('edit_file: multiple matches is an error listing lines', () => {
  const r = T.applyEdit('x = 1\ny\nx = 1\n', 'x = 1', 'x = 2');
  assert.strictEqual(r.ok, false);
  assert.match(r.error, /matches 2 places \(lines 1, 3\)/);
});

test('edit_file: not found is an error', () => {
  const r = T.applyEdit('a\nb\n', 'zzz', 'y');
  assert.strictEqual(r.ok, false);
  assert.match(r.error, /not found/);
});

test('edit_file: empty old_str / identical strings are errors', () => {
  assert.strictEqual(T.applyEdit('a', '', 'b').ok, false);
  assert.strictEqual(T.applyEdit('a', 'a', 'a').ok, false);
});

test('edit_file: whitespace-trimmed-lines fallback, re-indents replacement', () => {
  const c = 'func f():\n\tif x:\n\t\tprint(1)\n\treturn 2\n';
  const r = T.applyEdit(c, 'if x:\nprint(1)', 'if y:\n\tprint(2)');
  assert.ok(r.ok, r.error);
  assert.strictEqual(r.mode, undefined);
  assert.strictEqual(r.loc.mode, 'fuzzy');
  assert.strictEqual(r.content, 'func f():\n\tif y:\n\t\tprint(2)\n\treturn 2\n');
});

test('edit_file: fuzzy ambiguity is an error', () => {
  const r = T.applyEdit('  a\n\ta\n', 'a ', 'b');
  assert.strictEqual(r.ok, false);
  assert.match(r.error, /matches 2 places/);
});

test('edit_file: deletion with empty new_str', () => {
  const r = T.applyEdit('a\nb\nc\n', 'b\n', '');
  assert.ok(r.ok);
  assert.strictEqual(r.content, 'a\nc\n');
});

test('buildEdit supports partial new_str previews', () => {
  const c = 'one\ntwo\nthree\n';
  const loc = T.locateEdit(c, 'two');
  assert.strictEqual(T.buildEdit(c, loc, 'T'), 'one\nT\nthree\n');
  assert.strictEqual(T.buildEdit(c, loc, 'TW'), 'one\nTW\nthree\n');
});

test('diffStats and countLines', () => {
  assert.deepStrictEqual(T.diffStats('a\nb\n', 'a\nB\nc\n'), { added: 2, removed: 1 });
  assert.deepStrictEqual(T.diffStats('', 'a\nb\n'), { added: 2, removed: 0 });
  assert.strictEqual(T.countLines('a\nb\n'), 2);
  assert.strictEqual(T.countLines('a\nb'), 2);
  assert.strictEqual(T.countLines(''), 0);
});

test('runCommand: output, exit code, timeout', async () => {
  const root = proj({});
  const chunks = [];
  const r = await T.runCommand(root, 'echo hi; echo err 1>&2; exit 3', { onOutput: (c) => chunks.push(c) });
  assert.strictEqual(r.code, 3);
  assert.match(r.text, /hi/);
  assert.match(r.text, /err/);
  assert.match(r.text, /\[exit code 3\]/);
  assert.ok(chunks.join('').includes('hi'));
  const t0 = Date.now();
  const to = await T.runCommand(root, 'sleep 5', { timeoutMs: 300 });
  assert.ok(to.timedOut);
  assert.ok(Date.now() - t0 < 3000);
  assert.match(to.text, /timed out/);
});

test('runCommand: cwd is root, output tail capped at 6 KB, abort kills', async () => {
  const root = proj({});
  const pwd = await T.runCommand(root, 'pwd');
  assert.ok(pwd.text.includes(fs.realpathSync(root)) || pwd.text.includes(root));
  const big = await T.runCommand(root, 'head -c 50000 /dev/zero | tr "\\0" "x"');
  assert.ok(big.text.length < 6300);
  assert.match(big.text, /truncated/);
  const ac = new AbortController();
  setTimeout(() => ac.abort(), 100);
  const t0 = Date.now();
  const ab = await T.runCommand(root, 'sleep 5', { signal: ac.signal });
  assert.ok(ab.aborted && Date.now() - t0 < 3000);
});
