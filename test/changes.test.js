'use strict';
const test = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { ChangeTracker } = require('../main/changes');

function setup() {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'lc-changes-'));
  const t = new ChangeTracker(() => root, null);
  const rd = (p) => fs.readFileSync(path.join(root, p), 'utf8');
  const wr = (p, c) => { fs.mkdirSync(path.dirname(path.join(root, p)), { recursive: true }); fs.writeFileSync(path.join(root, p), c); };
  return { root, t, rd, wr, ex: (p) => fs.existsSync(path.join(root, p)) };
}

const nums = (a, b) => Array.from({ length: b - a + 1 }, (_, i) => `line${a + i}`).join('\n') + '\n';
const BASE = nums(1, 30);
const TWO_HUNKS = BASE.replace('line3\n', 'LINE3\n').replace('line25\n', 'LINE25\nextra\n');

test('recordWrite writes file and lists changes', () => {
  const { t, wr, rd } = setup();
  wr('a.txt', 'x\ny\n');
  t.recordWrite('a.txt', 'x\nY\n');
  assert.strictEqual(rd('a.txt'), 'x\nY\n');
  const l = t.list();
  assert.strictEqual(l.length, 1);
  assert.strictEqual(l[0].path, 'a.txt');
  assert.deepStrictEqual([l[0].added, l[0].removed], [1, 1]);
  assert.strictEqual(l[0].hunks.length, 1);
  assert.match(l[0].hunks[0].id, /^\d+:\d+$/);
  assert.deepStrictEqual(l[0].hunks[0].lines, [' x', '-y', '+Y']);
});

test('acceptFile keeps content and clears the change', () => {
  const { t, wr, rd } = setup();
  wr('a.txt', 'x\n');
  t.recordWrite('a.txt', 'z\n');
  t.acceptFile('a.txt');
  assert.deepStrictEqual(t.list(), []);
  assert.strictEqual(rd('a.txt'), 'z\n');
  // subsequent change is relative to the accepted state
  t.recordWrite('a.txt', 'q\n');
  t.rejectFile('a.txt');
  assert.strictEqual(rd('a.txt'), 'z\n');
});

test('rejectFile restores baseline, even after multiple writes', () => {
  const { t, wr, rd } = setup();
  wr('a.txt', 'orig\n');
  t.recordWrite('a.txt', 'one\n');
  t.recordWrite('a.txt', 'two\n');
  assert.strictEqual(t.list()[0].added, 1);
  t.rejectFile('a.txt');
  assert.strictEqual(rd('a.txt'), 'orig\n');
  assert.deepStrictEqual(t.list(), []);
});

test('reject of a new file deletes it (and empty dirs)', () => {
  const { t, ex } = setup();
  t.recordWrite('deep/dir/new.txt', 'hi\n');
  assert.ok(ex('deep/dir/new.txt'));
  const l = t.list();
  assert.strictEqual(l[0].isNew, true);
  t.rejectFile('deep/dir/new.txt');
  assert.ok(!ex('deep/dir/new.txt'));
  assert.ok(!ex('deep'));
});

test('reject a single hunk of a 2-hunk change', () => {
  const { t, wr, rd } = setup();
  wr('f.txt', BASE);
  t.recordWrite('f.txt', TWO_HUNKS);
  let l = t.list();
  assert.strictEqual(l[0].hunks.length, 2);
  const [h1, h2] = l[0].hunks;
  t.rejectHunk('f.txt', h1.id);
  assert.strictEqual(rd('f.txt'), BASE.replace('line25\n', 'LINE25\nextra\n'));
  l = t.list();
  assert.strictEqual(l[0].hunks.length, 1);
  // reject the remaining one -> back to baseline, change disappears
  t.rejectHunk('f.txt', l[0].hunks[0].id);
  assert.strictEqual(rd('f.txt'), BASE);
  assert.deepStrictEqual(t.list(), []);
  assert.ok(h2.id);
});

test('accept a single hunk then reject the other keeps the accepted one', () => {
  const { t, wr, rd } = setup();
  wr('f.txt', BASE);
  t.recordWrite('f.txt', TWO_HUNKS);
  const [h1] = t.list()[0].hunks;
  t.acceptHunk('f.txt', h1.id);
  let l = t.list();
  assert.strictEqual(l[0].hunks.length, 1);
  t.rejectFile('f.txt');
  assert.strictEqual(rd('f.txt'), BASE.replace('line3\n', 'LINE3\n'));
  assert.deepStrictEqual(t.list(), []);
});

test('pure insertion / deletion hunks and no trailing newline', () => {
  const { t, wr, rd } = setup();
  wr('g.txt', 'a\nb\nc');
  t.recordWrite('g.txt', 'a\nNEW\nb\nc\nd');
  const l = t.list();
  assert.ok(l[0].hunks.length >= 1);
  t.rejectFile('g.txt');
  assert.strictEqual(rd('g.txt'), 'a\nb\nc');
  // hunk reject on same
  t.recordWrite('g.txt', 'a\nNEW\nb\nc\nd');
  for (const h of t.list()[0].hunks) t.rejectHunk('g.txt', h.id);
  assert.strictEqual(rd('g.txt'), 'a\nb\nc');
});

test('rejecting the only hunk of a new file removes the file', () => {
  const { t, ex } = setup();
  t.recordWrite('n.txt', 'x\ny\n');
  t.rejectHunk('n.txt', t.list()[0].hunks[0].id);
  assert.ok(!ex('n.txt'));
  assert.deepStrictEqual(t.list(), []);
});

test('acceptAll / rejectAll', () => {
  const { t, wr, rd, ex } = setup();
  wr('a.txt', '1\n'); wr('b.txt', '1\n');
  t.recordWrite('a.txt', '2\n'); t.recordWrite('b.txt', '2\n'); t.recordWrite('c.txt', 'new\n');
  assert.strictEqual(t.list().length, 3);
  t.rejectAll();
  assert.strictEqual(rd('a.txt'), '1\n'); assert.strictEqual(rd('b.txt'), '1\n'); assert.ok(!ex('c.txt'));
  t.recordWrite('a.txt', '3\n');
  t.acceptAll();
  assert.deepStrictEqual(t.list(), []);
  assert.strictEqual(rd('a.txt'), '3\n');
});

test('list drops entries that were manually reverted', () => {
  const { t, wr } = setup();
  wr('a.txt', '1\n');
  t.recordWrite('a.txt', '2\n');
  wr('a.txt', '1\n');
  assert.deepStrictEqual(t.list(), []);
});

test('checkpoints: restore undoes that and later checkpoints', () => {
  const { t, wr, rd, ex } = setup();
  wr('a.txt', 'a0\n'); wr('b.txt', 'b0\n');
  const c1 = t.beginCheckpoint('first');
  t.recordWrite('a.txt', 'a1\n');
  t.recordWrite('a.txt', 'a1b\n');
  const c2 = t.beginCheckpoint('second');
  t.recordWrite('a.txt', 'a2\n');
  t.recordWrite('b.txt', 'b2\n');
  t.recordWrite('new.txt', 'n\n');
  const cps = t.checkpoints();
  assert.deepStrictEqual(cps.map((c) => c.label), ['first', 'second']);
  assert.deepStrictEqual(cps[1].files.sort(), ['a.txt', 'b.txt', 'new.txt']);
  // restore second: a back to a1b, b0, new gone
  t.restoreCheckpoint(c2);
  assert.strictEqual(rd('a.txt'), 'a1b\n'); assert.strictEqual(rd('b.txt'), 'b0\n'); assert.ok(!ex('new.txt'));
  assert.strictEqual(t.checkpoints().length, 1);
  // restore first
  t.restoreCheckpoint(c1);
  assert.strictEqual(rd('a.txt'), 'a0\n');
  assert.strictEqual(t.checkpoints().length, 0);
  assert.deepStrictEqual(t.list(), []);
});

test('restoring an earlier checkpoint also undoes later ones', () => {
  const { t, wr, rd, ex } = setup();
  wr('a.txt', 'a0\n');
  const c1 = t.beginCheckpoint('one');
  t.recordWrite('a.txt', 'a1\n');
  t.beginCheckpoint('two');
  t.recordWrite('a.txt', 'a2\n');
  t.recordWrite('x/y.txt', 'y\n');
  t.restoreCheckpoint(c1);
  assert.strictEqual(rd('a.txt'), 'a0\n');
  assert.ok(!ex('x/y.txt'));
  assert.strictEqual(t.checkpoints().length, 0);
});

test('path escape is rejected', () => {
  const { t } = setup();
  assert.throws(() => t.recordWrite('../evil.txt', 'x'), /escapes/);
  assert.throws(() => t.recordWrite('/etc/passwd-x', 'x'), /escapes/);
});

test('unknown checkpoint throws', () => {
  const { t } = setup();
  assert.throws(() => t.restoreCheckpoint('nope'), /Unknown checkpoint/);
});
