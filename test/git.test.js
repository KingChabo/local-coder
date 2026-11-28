'use strict';
const test = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { execFileSync } = require('child_process');
const { createGit } = require('../main/git');

function sh(cwd, ...args) { return execFileSync('git', args, { cwd, encoding: 'utf8' }); }

test('git flow on a temp repo', async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'lc-git-'));
  const g = createGit(() => root);
  assert.deepStrictEqual(await g.status(), { notRepo: true });

  sh(root, 'init', '-q', '-b', 'main');
  sh(root, 'config', 'user.email', 't@example.com');
  sh(root, 'config', 'user.name', 'T');
  fs.writeFileSync(path.join(root, 'a.txt'), 'one\n');
  let s = await g.status();
  assert.strictEqual(s.branch, 'main');
  assert.deepStrictEqual(s.files, [{ path: 'a.txt', index: '?', work: '?' }]);
  assert.match(await g.diff('a.txt'), /\+one/);   // untracked shown as added
  assert.match(await g.diff(), /new file mode/);

  await g.stage('a.txt');
  s = await g.status();
  assert.deepStrictEqual(s.files, [{ path: 'a.txt', index: 'A', work: '' }]);
  const out = await g.commit('first');
  assert.match(out, /first/);
  assert.deepStrictEqual((await g.status()).files, []);

  fs.writeFileSync(path.join(root, 'a.txt'), 'one\ntwo\n');
  s = await g.status();
  assert.deepStrictEqual(s.files, [{ path: 'a.txt', index: '', work: 'M' }]);
  assert.match(await g.diff('a.txt'), /\+two/);
  await g.stage('a.txt');
  fs.writeFileSync(path.join(root, 'a.txt'), 'one\ntwo\nthree\n');
  const d = await g.diff('a.txt'); // staged + worktree combined vs HEAD
  assert.match(d, /\+two/);
  assert.match(d, /\+three/);
  assert.deepStrictEqual((await g.status()).files, [{ path: 'a.txt', index: 'M', work: 'M' }]);
  await g.unstage('a.txt');
  assert.deepStrictEqual((await g.status()).files, [{ path: 'a.txt', index: '', work: 'M' }]);

  await assert.rejects(g.commit('nothing staged'), /nothing|no changes/i);
  await assert.rejects(g.commit('  '), /empty/);
});

test('unstage in repo without commits', async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'lc-git-'));
  sh(root, 'init', '-q', '-b', 'main');
  const g = createGit(() => root);
  fs.writeFileSync(path.join(root, 'x.txt'), 'x\n');
  await g.stage('x.txt');
  assert.strictEqual((await g.status()).files[0].index, 'A');
  await g.unstage('x.txt');
  assert.strictEqual((await g.status()).files[0].index, '?');
});
