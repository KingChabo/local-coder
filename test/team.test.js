'use strict';
const test = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { Agent } = require('../main/agent');
const { ChangeTracker } = require('../main/changes');

function proj(files = {}) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'lc-team-'));
  for (const [p, c] of Object.entries(files)) { fs.mkdirSync(path.dirname(path.join(root, p)), { recursive: true }); fs.writeFileSync(path.join(root, p), c); }
  return root;
}
const call = (name, params) => `<tool_call>\n<function=${name}>\n` + Object.entries(params).map(([k, v]) => `<parameter=${k}>\n${v}\n</parameter>\n`).join('') + '</function>\n</tool_call>';

/** Fake llm that also records every context it was given and how many calls ran at the same time. */
function fakeLlm(turns) {
  const seen = []; let active = 0; let maxActive = 0;
  return {
    seen, get maxActive() { return maxActive; },
    async *chatStream({ messages, signal, onStats }) {
      active++; maxActive = Math.max(maxActive, active);
      try {
        seen.push(messages.map((m) => ({ ...m })));
        const turn = turns.shift();
        if (turn === undefined) throw new Error('script exhausted');
        if (onStats) onStats({ ttftMs: 5, tps: 10, promptTokens: 10, evalTokens: 20 });
        for (let i = 0; i < turn.length; i += 16) { if (signal && signal.aborted) return; await new Promise((r) => setImmediate(r)); yield turn.slice(i, i + 16); }
      } finally { active--; }
    },
  };
}
function make(root, turns, extra = {}) {
  const events = [];
  const tracker = new ChangeTracker(() => root, null);
  const llm = fakeLlm(turns);
  const agent = new Agent({ getRoot: () => root, llm, tracker, emit: (e) => events.push(e), previewIntervalMs: 0, teamMode: () => true, adaptiveTeam: () => false, ...extra });
  return { agent, events, tracker, llm };
}

test('team: planner → one fresh worker per step → reviewer LGTM; workers never see each other\'s history', async () => {
  const root = proj({ 'a.py': 'x = 1\n', 'b.py': 'y = 2\n' });
  const { agent, events, llm } = make(root, [
    '<plan>\n- [ ] change a.py: set x to 10\n- [ ] change b.py: set y to 20\n</plan>',
    call('edit_file', { path: 'a.py', old_str: 'x = 1', new_str: 'x = 10' }), 'Changed x in a.py to 10.',
    call('edit_file', { path: 'b.py', old_str: 'y = 2', new_str: 'y = 20' }), 'Changed y in b.py to 20.',
    'LGTM',
  ]);
  await agent.run({ taskId: 't1', text: 'set x to 10 and y to 20' });
  assert.strictEqual(fs.readFileSync(path.join(root, 'a.py'), 'utf8'), 'x = 10\n');
  assert.strictEqual(fs.readFileSync(path.join(root, 'b.py'), 'utf8'), 'y = 20\n');
  assert.strictEqual(llm.maxActive, 1, 'never two model calls at once');
  // worker 2's first context: system + one user message that carries worker 1's report, not its tool results
  const w2 = llm.seen[3];
  assert.strictEqual(w2.length, 2);
  assert.match(w2[1].content, /ONLY step 2 of 2/);
  assert.match(w2[1].content, /step 1: Changed x in a\.py to 10\./);
  assert.doesNotMatch(w2[1].content, /tool_response/);
  // reviewer sees the diff of both files
  const rv = llm.seen[5];
  assert.match(rv[1].content, /--- a\.py/); assert.match(rv[1].content, /\+x = 10/); assert.match(rv[1].content, /--- b\.py/);
  const done = events.filter((e) => e.type === 'done');
  assert.strictEqual(done.length, 1, 'only the team emits done: ' + JSON.stringify(done));
  assert.strictEqual(done[0].review, 'ok');
  assert.strictEqual(done[0].team.workers, 2);
  assert.ok(events.some((e) => e.type === 'team-stats'));
  const plans = events.filter((e) => e.type === 'plan');
  assert.deepStrictEqual(plans[plans.length - 1].steps.map((s) => s.done), [true, true]);
  assert.ok(events.filter((e) => e.type === 'file-done').every((e) => /Worker/.test(e.agent)));
  assert.strictEqual(agent.running, false);
});

test('team: reviewer issues → exactly one fixer run', async () => {
  const root = proj({ 'u.py': 'def f(x):\n    return x\n' });
  const { agent, events, llm } = make(root, [
    '<plan>\n- [ ] in u.py make f clamp x to 0..100\n</plan>',
    call('edit_file', { path: 'u.py', old_str: '    return x', new_str: '    return max(0, min(10, x))' }), 'f clamps now.',
    '- u.py:2: clamps to 10 instead of 100',
    call('read_file', { path: 'u.py' }), call('edit_file', { path: 'u.py', old_str: 'min(10, x)', new_str: 'min(100, x)' }), 'Fixed the upper bound.',
  ]);
  await agent.run({ taskId: 't2', text: 'make f clamp to 0..100' });
  assert.match(fs.readFileSync(path.join(root, 'u.py'), 'utf8'), /min\(100, x\)/);
  const done = events.find((e) => e.type === 'done');
  assert.strictEqual(done.review, 'issues');
  assert.match(done.summary, /Fixed the upper bound/);
  assert.strictEqual(llm.seen.length, 7); // planner, worker x2, reviewer, fixer x3
  assert.ok(events.some((e) => e.type === 'subagent' && e.role === 'fixer' && e.state === 'done'));
});

test('team: planner without a plan falls back to one worker with the whole task; nothing changed → no reviewer', async () => {
  const root = proj({ 'a.txt': 'hi\n' });
  const { agent, events, llm } = make(root, ['I think this is easy.', call('read_file', { path: 'a.txt' }), 'The file says hi.']);
  await agent.run({ taskId: 't3', text: 'what does a.txt say' });
  assert.strictEqual(llm.seen.length, 3);
  assert.match(llm.seen[1][1].content, /Task from the user: what does a\.txt say/);
  assert.doesNotMatch(llm.seen[1][1].content, /ONLY step/);
  assert.strictEqual(events.find((e) => e.type === 'done').review, 'skipped');
});

test('team: stop aborts the running worker and the team, nothing runs afterwards', async () => {
  const root = proj({ 'a.py': 'x = 1\n' });
  const ac = new AbortController();
  const turns = ['<plan>\n- [ ] step one in a.py\n- [ ] step two in a.py\n</plan>', 'x'.repeat(4000), 'never'];
  const { agent, events, llm } = make(root, turns, { emit: (e) => { events2.push(e); if (e.type === 'text' && !ac.signal.aborted) ac.abort(); } });
  const events2 = [];
  await agent.run({ taskId: 't4', text: 'two steps', signal: ac.signal });
  assert.strictEqual(llm.seen.length, 2, 'planner + first worker turn only');
  assert.strictEqual(events2.filter((e) => e.type === 'done').length, 1);
  assert.strictEqual(events2.find((e) => e.type === 'done').summary, 'stopped');
  assert.strictEqual(agent.running, false);
  void events;
});

test('team mode is off for ask mode and for sub-agents', async () => {
  const root = proj({ 'a.txt': 'hi\n' });
  const { agent, llm } = make(root, ['It says hi.']);
  await agent.run({ taskId: 't5', text: 'what is in a.txt', mode: 'ask' });
  assert.strictEqual(llm.seen.length, 1);
  assert.strictEqual(agent.spawnSub({ emit: () => {} }).teamMode(), false);
});

// ---------------------------------------------------------------- v0.5: prompt cache, adaptive team, evidence

const { classifyTask } = require('../main/team');
const V = require('../main/verify');

test('team: planner and every worker send a byte-identical system prompt (prompt-cache reuse), even after a new file appears', async () => {
  const root = proj({ 'a.py': 'x = 1\n', 'b.py': 'y = 2\n' });
  const { agent, llm } = make(root, [
    '<plan>\n- [ ] create c.py with z = 3\n- [ ] change b.py: set y to 20\n</plan>',
    call('write_file', { path: 'c.py', content: 'z = 3' }), 'Created c.py.',
    call('edit_file', { path: 'b.py', old_str: 'y = 2', new_str: 'y = 20' }), 'Changed y.',
    'LGTM',
  ]);
  await agent.run({ taskId: 'c1', text: 'add c.py and change b.py' });
  const sys = llm.seen.slice(0, 5).map((m) => m[0]);
  assert.ok(sys.every((m) => m.role === 'system'));
  assert.ok(sys.every((m) => m.content === sys[0].content), 'planner + workers share one system prompt');
  assert.doesNotMatch(sys[0].content, /c\.py/, 'tree frozen at the start of the team task');
  assert.match(llm.seen[3][1].content, /Files created or changed so far in this task: c\.py/, 'new files are named in the task-specific part');
  assert.match(llm.seen[0][1].content, /You are the PLANNER/);
  // within one worker the history only grows: turn 2 starts with exactly the messages of turn 1
  const w1a = llm.seen[1], w1b = llm.seen[2];
  assert.deepStrictEqual(w1b.slice(0, w1a.length).map((m) => m.content), w1a.map((m) => m.content));
});

test('adaptive team: one named file + short request → no planner; a tiny change → no reviewer', async () => {
  const root = proj({ 'a.py': 'x = 1\n', 'b.py': 'y = 2\n' });
  const { agent, events, llm } = make(root, [
    call('edit_file', { path: 'a.py', old_str: 'x = 1', new_str: 'x = 10' }), 'Set x to 10.',
  ], { adaptiveTeam: () => true });
  await agent.run({ taskId: 'ad1', text: 'set x to 10 in a.py' });
  assert.strictEqual(llm.seen.length, 2, 'two worker turns, no planner, no reviewer');
  assert.match(llm.seen[0][1].content, /Task from the user: set x to 10 in a\.py/);
  const sub = events.filter((e) => e.type === 'subagent');
  assert.ok(sub.some((e) => e.role === 'planner' && e.state === 'skipped'));
  assert.ok(sub.some((e) => e.role === 'reviewer' && e.state === 'skipped' && /tiny change/.test(e.reason)));
  const done = events.find((e) => e.type === 'done');
  assert.strictEqual(done.review, 'skipped');
  assert.match(done.reviewReason, /tiny/);
});

test('adaptive team: a multi-file task keeps the planner and the reviewer', async () => {
  const root = proj({ 'a.py': 'x = 1\n', 'b.py': 'y = 2\nz = 3\nw = 4\n' });
  const { agent, llm } = make(root, [
    '<plan>\n- [ ] a.py: x = 10\n- [ ] b.py: rewrite\n</plan>',
    call('edit_file', { path: 'a.py', old_str: 'x = 1', new_str: 'x = 10' }), 'ok a',
    call('edit_file', { path: 'b.py', old_str: 'y = 2\nz = 3\nw = 4', new_str: 'y = 20\nz = 30\nw = 40\nv = 50' }), 'ok b',
    'LGTM',
  ], { adaptiveTeam: () => true });
  await agent.run({ taskId: 'ad2', text: 'set x to 10 in a.py and scale everything in b.py by ten' });
  assert.strictEqual(llm.seen.length, 6);
  assert.match(llm.seen[5][0].content, /You review a code change/);
});

function nodeProj(addBody) {
  return proj({
    'package.json': JSON.stringify({ name: 'm', version: '1.0.0', scripts: { test: 'node --test' } }),
    'src/m.js': `function add(a, b) {\n  return ${addBody};\n}\nmodule.exports = { add };\n`,
    'src/app.js': "const { add } = require('./m');\nconsole.log(add(1, 2));\n",
    'test/m.test.js': "const test = require('node:test');\nconst assert = require('node:assert');\nconst { add } = require('../src/m');\ntest('add', () => assert.strictEqual(add(2, 3), 5));\n",
  });
}

test('team evidence: failing tests reach the reviewer and the fixer, even when the reviewer says LGTM; final status re-checked', async () => {
  const root = nodeProj('a - b');
  const { agent, events, llm } = make(root, [
    '<plan>\n- [ ] fix add in src/m.js and print add(2, 3) in src/app.js\n</plan>',
    call('edit_file', { path: 'src/m.js', old_str: 'return a - b;', new_str: 'return a * b;' }), call('edit_file', { path: 'src/app.js', old_str: 'add(1, 2)', new_str: 'add(2, 3)' }), 'Fixed add.',
    'LGTM',
    call('read_file', { path: 'src/m.js' }), call('edit_file', { path: 'src/m.js', old_str: 'return a * b;', new_str: 'return a + b;' }), 'Now it adds.',
  ], { adaptiveTeam: () => true });
  await agent.run({ taskId: 'ev1', text: 'fix add in src/m.js and use it in src/app.js' });
  const rv = llm.seen[4];
  assert.match(rv[0].content, /You review a code change/);
  assert.match(rv[1].content, /Tests \(npm test --silent\): FAILED/);
  const fixer = llm.seen[5][1].content;
  assert.match(fixer, /tests failed: npm test --silent/);
  assert.match(fixer, /FAILED \(exit code 1\)/);
  assert.match(fs.readFileSync(path.join(root, 'src/m.js'), 'utf8'), /a \+ b/);
  const done = events.find((e) => e.type === 'done');
  assert.strictEqual(done.review, 'issues');
  assert.deepStrictEqual({ tests: done.verify.tests, clean: done.verify.clean }, { tests: 'pass', clean: true });
  assert.ok(events.some((e) => e.type === 'subagent' && e.role === 'verify' && e.after === 'fix' && e.tests === 'pass'));
});

test('team evidence: passing tests + clean checks → reviewer skipped (adaptive); tests asked for but no test file changed → reviewer runs', async () => {
  const root = nodeProj('a - b');
  const { agent, events, llm } = make(root, [
    '<plan>\n- [ ] fix add in src/m.js and use it in src/app.js\n</plan>',
    call('edit_file', { path: 'src/m.js', old_str: 'return a - b;', new_str: 'return a + b;' }), call('edit_file', { path: 'src/app.js', old_str: 'add(1, 2)', new_str: 'add(2, 3)' }), 'Fixed.',
  ], { adaptiveTeam: () => true });
  await agent.run({ taskId: 'ev2', text: 'fix add in src/m.js and use it in src/app.js' });
  assert.strictEqual(llm.seen.length, 4, 'planner + 3 worker turns, no reviewer');
  const done = events.find((e) => e.type === 'done');
  assert.match(done.reviewReason, /tests pass \(npm test\)/);
  assert.match(done.summary, /Checks: npm test passed\./);

  const root2 = nodeProj('a - b');
  const m2 = make(root2, [
    '<plan>\n- [ ] fix add in src/m.js, add a test\n</plan>',
    call('edit_file', { path: 'src/m.js', old_str: 'return a - b;', new_str: 'return a + b;' }), call('edit_file', { path: 'src/app.js', old_str: 'add(1, 2)', new_str: 'add(2, 3)' }), 'Fixed.',
    '- test/m.test.js:1: no new test was added',
    'Nothing to fix.',
  ], { adaptiveTeam: () => true });
  await m2.agent.run({ taskId: 'ev3', text: 'fix add in src/m.js, use it in src/app.js and add a test for it' });
  assert.match(m2.llm.seen[4][0].content, /You review a code change/, 'user asked for a test, none changed → reviewer runs');
});

test('verify off: no tests are run, reviewer works on the diff alone', async () => {
  const root = nodeProj('a - b');
  const { agent, llm } = make(root, [
    '<plan>\n- [ ] step in src/m.js and src/app.js\n</plan>',
    call('edit_file', { path: 'src/m.js', old_str: 'return a - b;', new_str: 'return a + b;' }), 'Fixed.',
    'LGTM',
  ], { adaptiveTeam: () => false, verifyBeforeReview: () => false });
  await agent.run({ taskId: 'ev4', text: 'fix add in src/m.js and src/app.js' });
  assert.doesNotMatch(llm.seen[3][1].content, /Tests \(/);
});

test('classifyTask: small vs full', () => {
  assert.strictEqual(classifyTask({ text: 'Add a jump to scripts/player.gd: an exported jump_velocity of 4.5 and jump when ui_accept is pressed.' }).small, true);
  assert.strictEqual(classifyTask({ text: 'add a jump', activeFile: 'player.gd' }).small, true);
  assert.strictEqual(classifyTask({ text: 'add hunger to stats.gd and draw it in hud.gd' }).small, false);
  assert.strictEqual(classifyTask({ text: 'fix the bug' }).small, false, 'no file named → planner decides');
  assert.strictEqual(classifyTask({ text: 'x'.repeat(400) + ' in a.py' }).small, false);
  assert.strictEqual(classifyTask({ text: 'make it faster', files: ['a.py'] }).small, true);
});

test('verify.detectTests: npm, node --test, pytest/unittest, none', () => {
  assert.strictEqual(V.detectTests(nodeProj('a + b')).command, 'npm test --silent');
  assert.strictEqual(V.detectTests(proj({ 'package.json': '{"scripts":{"test":"echo \\"Error: no test specified\\" && exit 1"}}', 'test/x.test.js': '' })).command, 'node --test');
  const py = V.detectTests(proj({ 'tests/test_a.py': 'def test_a():\n    assert True\n' }));
  assert.match(py.command, /python3 -m (pytest|unittest)/);
  assert.strictEqual(V.detectTests(proj({ 'a.py': 'x = 1\n' })), null);
});

test('team: small files named in a step are attached (no read turn), workers are told not to rerun the suite, fixer gets the named files', async () => {
  const root = nodeProj('a - b');
  const { agent, llm } = make(root, [
    '<plan>\n- [ ] fix add in src/m.js\n- [ ] print add(2, 3) in src/app.js\n</plan>',
    call('edit_file', { path: 'src/m.js', old_str: 'return a - b;', new_str: 'return a * b;' }), 'ok 1',
    call('edit_file', { path: 'src/app.js', old_str: 'add(1, 2)', new_str: 'add(2, 3)' }), 'ok 2',
    'LGTM',
    call('edit_file', { path: 'src/m.js', old_str: 'return a * b;', new_str: 'return a + b;' }), 'fixed',
  ], { adaptiveTeam: () => true });
  await agent.run({ taskId: 'at1', text: 'fix add in src/m.js and use it in src/app.js' });
  const w1 = llm.seen[1][1].content;
  assert.match(w1, /File src\/m\.js:\nfunction add/, 'step file attached');
  assert.match(w1, /Do not run the whole test suite yourself: after the last step the team runs npm test/);
  assert.match(llm.seen[3][1].content, /File src\/app\.js:/);
  assert.match(llm.seen[6][1].content, /File src\/m\.js:/, 'fixer sees the file named in the failure/issue list');
  // attached = seen: the worker may write_file it without reading first (guard satisfied)
  assert.match(fs.readFileSync(path.join(root, 'src/m.js'), 'utf8'), /a \+ b/);
});

test('team adaptive: tests pass but a file the request names was never changed -> reviewer still runs', async () => {
  const root = nodeProj('a + b');
  const { agent, llm } = make(root, [
    '<plan>\n- [ ] add sub to src/m.js\n- [ ] print sub(5, 3) in src/app.js\n</plan>',
    call('edit_file', { path: 'src/m.js', old_str: 'module.exports = { add };', new_str: 'function sub(a, b) { return a - b; }\nmodule.exports = { add, sub };' }), 'ok 1',
    call('edit_file', { path: 'src/m.js', old_str: 'function sub(a, b)', new_str: '/** a - b */\nfunction sub(a, b)' }), 'documented sub instead',
    '- src/app.js does not print sub(5, 3)',
    call('edit_file', { path: 'src/app.js', old_str: 'add(1, 2)', new_str: 'add(1, 2), sub(5, 3)' }), 'fixed',
  ], { adaptiveTeam: () => true });
  await agent.run({ taskId: 'nv1', text: 'add sub(a, b) to src/m.js and print sub(5, 3) in src/app.js' });
  assert.ok(llm.seen.some((m) => /Change \(unified diff\)/.test(m[m.length - 1].content)), 'reviewer was asked');
  assert.match(fs.readFileSync(path.join(root, 'src/app.js'), 'utf8'), /sub\(5, 3\)/, 'fixer completed the missing part');
});
