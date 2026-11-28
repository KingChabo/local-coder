'use strict';
const test = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { Agent, trimHistory } = require('../main/agent');
const { ChangeTracker } = require('../main/changes');
const { buildSystemPrompt } = require('../main/prompts');

function proj(files = {}) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'lc-agent-'));
  for (const [p, c] of Object.entries(files)) {
    fs.mkdirSync(path.dirname(path.join(root, p)), { recursive: true });
    fs.writeFileSync(path.join(root, p), c);
  }
  return root;
}

const call = (name, params) =>
  `<tool_call>\n<function=${name}>\n` +
  Object.entries(params).map(([k, v]) => `<parameter=${k}>\n${v}\n</parameter>\n`).join('') +
  '</function>\n</tool_call>';

/** Fake llm: each chatStream call consumes the next scripted turn, streamed in small chunks. */
function fakeLlm(turns, { chunk = 4, abortAfter } = {}) {
  const seen = [];
  return {
    seen,
    async *chatStream({ messages, signal, onStats }) {
      seen.push(messages.map((m) => ({ ...m })));
      const turn = turns.shift();
      if (turn === undefined) throw new Error('script exhausted');
      if (onStats) onStats({ ttftMs: 5, tps: 12.5, promptTokens: 10, evalTokens: turn.length });
      for (let i = 0; i < turn.length; i += chunk) {
        if (signal && signal.aborted) return;
        if (abortAfter && abortAfter.n-- === 0) abortAfter.fn();
        await new Promise((r) => setImmediate(r));
        yield turn.slice(i, i + chunk);
      }
    },
  };
}

function make(root, turns, opts = {}) {
  const events = [];
  const tracker = new ChangeTracker(() => root, null);
  const agent = new Agent({
    getRoot: () => root,
    llm: opts.llm || fakeLlm(turns, opts.llmOpts),
    rag: opts.rag || null,
    tracker,
    emit: (e) => events.push(e),
    requestApproval: opts.requestApproval,
    previewIntervalMs: opts.previewIntervalMs === undefined ? 0 : opts.previewIntervalMs,
    commandTimeoutMs: opts.commandTimeoutMs,
  });
  return { agent, events, tracker, llm: agent.llm };
}

const types = (events) => events.map((e) => e.type);
const rd = (root, p) => fs.readFileSync(path.join(root, p), 'utf8');

test('write_file: live event order and final content', async () => {
  const root = proj({});
  const content = 'extends Node\n\nfunc _ready() -> void:\n\tprint("hi")\n';
  const { agent, events, tracker } = make(root, [
    'I will create the file.\n' + call('write_file', { path: 'src/player.gd', content }),
    'Created src/player.gd.',
  ]);
  await agent.run({ taskId: 't1', text: 'make a player script', mode: 'agent' });

  assert.strictEqual(rd(root, 'src/player.gd'), content);
  const core = events.filter((e) => ['file-start', 'file-preview', 'file-done', 'changes', 'done'].includes(e.type));
  const seq = types(core);
  assert.strictEqual(seq[0], 'file-start');
  const firstDone = seq.indexOf('file-done');
  assert.ok(firstDone > 1, 'at least one preview before file-done');
  assert.ok(seq.slice(1, firstDone).every((t) => t === 'file-preview'));
  assert.deepStrictEqual(seq.slice(firstDone), ['file-done', 'changes', 'done']);

  const start = core[0];
  assert.deepStrictEqual([start.path, start.op, start.original], ['src/player.gd', 'write', '']);
  const previews = events.filter((e) => e.type === 'file-preview');
  assert.ok(previews.length >= 5, 'many previews: ' + previews.length);
  for (let i = 1; i < previews.length; i++) {
    assert.ok(previews[i].content.startsWith(previews[i - 1].content), 'previews grow monotonically');
  }
  assert.strictEqual(previews[previews.length - 1].content, content);
  const fd = events.find((e) => e.type === 'file-done');
  assert.deepStrictEqual([fd.ok, fd.added, fd.removed, fd.path], [true, 4, 0, 'src/player.gd']);

  assert.ok(events.every((e) => e.taskId === 't1'));
  assert.ok(events.some((e) => e.type === 'text' && e.delta));
  assert.ok(events.some((e) => e.type === 'activity' && e.kind === 'write' && e.message === 'wrote 4 lines in src/player.gd'));
  assert.ok(events.some((e) => e.type === 'stats' && e.tps === 12.5));
  const done = events[events.length - 1];
  assert.strictEqual(done.type, 'done');
  assert.match(done.summary, /Created src\/player.gd/);
  // tracker + checkpoint
  assert.strictEqual(tracker.list().length, 1);
  const cps = tracker.checkpoints();
  assert.strictEqual(cps.length, 1);
  assert.match(cps[0].label, /^make a player script · step 1$/);
  assert.deepStrictEqual(cps[0].files, ['src/player.gd']);
});

test('write_file: overwrite gives original and +/- counts; preview throttled', async () => {
  const root = proj({ 'a.txt': 'old1\nold2\n' });
  const big = Array.from({ length: 300 }, (_, i) => `line ${i}`).join('\n');
  const { agent, events } = make(root, [call('write_file', { path: 'a.txt', content: big }), 'ok'], { previewIntervalMs: 50, llmOpts: { chunk: 2 } });
  await agent.run({ taskId: 't', text: 'x', activeFile: 'a.txt' });
  const start = events.find((e) => e.type === 'file-start');
  assert.strictEqual(start.original, 'old1\nold2\n');
  const previews = events.filter((e) => e.type === 'file-preview');
  assert.ok(previews.length >= 1 && previews.length < 100, 'throttled: ' + previews.length);
  assert.strictEqual(previews[previews.length - 1].content, big + '\n');
  const fd = events.find((e) => e.type === 'file-done');
  assert.deepStrictEqual([fd.added, fd.removed], [300, 2]);
});

test('edit_file: live preview shows replaced content, file ends right', async () => {
  const orig = 'func a():\n\tpass\n\nfunc b():\n\tspeed = 200.0\n\treturn speed\n';
  const root = proj({ 'p.gd': orig });
  const { agent, events, tracker } = make(root, [
    call('edit_file', { path: 'p.gd', old_str: '\tspeed = 200.0', new_str: '\tspeed = 260.0\n\tboost = 1.5' }),
    'Edited.',
  ]);
  await agent.run({ taskId: 't', text: 'faster' });
  const expected = 'func a():\n\tpass\n\nfunc b():\n\tspeed = 260.0\n\tboost = 1.5\n\treturn speed\n';
  assert.strictEqual(rd(root, 'p.gd'), expected);
  const seq = types(events.filter((e) => ['file-start', 'file-preview', 'file-done', 'changes', 'done'].includes(e.type)));
  assert.strictEqual(seq[0], 'file-start');
  assert.deepStrictEqual(seq.slice(-3), ['file-done', 'changes', 'done']);
  const start = events.find((e) => e.type === 'file-start');
  assert.deepStrictEqual([start.op, start.original], ['edit', orig]);
  const previews = events.filter((e) => e.type === 'file-preview');
  assert.ok(previews.length >= 3);
  assert.ok(previews[0].content.includes('func b():'), 'preview is the whole file');
  assert.strictEqual(previews[previews.length - 1].content, expected);
  const fd = events.find((e) => e.type === 'file-done');
  assert.deepStrictEqual([fd.ok, fd.added, fd.removed], [true, 2, 1]);
  assert.ok(events.some((e) => e.type === 'activity' && e.kind === 'edit' && e.message === 'edited p.gd (+2 −1)'));
  assert.strictEqual(tracker.list()[0].hunks.length, 1);
});

test('edit_file: old_str not found -> model sees error, file-done ok:false, no file-start', async () => {
  const root = proj({ 'p.gd': 'a\nb\n' });
  const llm = fakeLlm([
    call('edit_file', { path: 'p.gd', old_str: 'nonexistent', new_str: 'x' }),
    'Could not edit.',
  ]);
  const { agent, events } = make(root, [], { llm });
  await agent.run({ taskId: 't', text: 'edit' });
  assert.strictEqual(rd(root, 'p.gd'), 'a\nb\n');
  assert.ok(!events.some((e) => e.type === 'file-start'));
  const fd = events.find((e) => e.type === 'file-done');
  assert.strictEqual(fd.ok, false);
  assert.match(fd.error, /not found/);
  assert.ok(!events.some((e) => e.type === 'changes'));
  // second request contains the tool_response with the error
  const second = llm.seen[1];
  const last = second[second.length - 1];
  assert.strictEqual(last.role, 'user');
  assert.match(last.content, /<tool_response>\nError: old_str not found/);
});

test('edit_file: ambiguous match fails', async () => {
  const root = proj({ 'p.gd': 'x\nx\n' });
  const { agent, events } = make(root, [call('edit_file', { path: 'p.gd', old_str: 'x', new_str: 'y' }), 'fail']);
  await agent.run({ taskId: 't', text: 'e' });
  assert.strictEqual(rd(root, 'p.gd'), 'x\nx\n');
  assert.match(events.find((e) => e.type === 'file-done').error, /matches 2 places/);
});

test('path escape in write_file is rejected with an error the model sees', async () => {
  const root = proj({});
  const llm = fakeLlm([call('write_file', { path: '../evil.txt', content: 'x' }), 'no']);
  const { agent, events } = make(root, [], { llm });
  await agent.run({ taskId: 't', text: 'x' });
  assert.ok(!fs.existsSync(path.join(path.dirname(root), 'evil.txt')));
  assert.strictEqual(events.find((e) => e.type === 'file-done').ok, false);
  assert.match(llm.seen[1][llm.seen[1].length - 1].content, /escapes the project root/);
});

test('multi-step: read then edit, tool results fed back, history persists, reset clears', async () => {
  const root = proj({ 'a.txt': 'hello\nworld\n' });
  const llm = fakeLlm([
    'Let me look.\n' + call('read_file', { path: 'a.txt' }),
    call('edit_file', { path: 'a.txt', old_str: 'world', new_str: 'there' }),
    'All set.',
    'Second answer.',
  ]);
  const { agent, events, tracker } = make(root, [], { llm });
  await agent.run({ taskId: 't1', text: 'change world', activeFile: 'a.txt' });
  assert.strictEqual(rd(root, 'a.txt'), 'hello\nthere\n');
  assert.strictEqual(llm.seen.length, 3);
  assert.strictEqual(llm.seen[0][0].role, 'system');
  assert.match(llm.seen[0][0].content, /a\.txt/); // project tree
  assert.match(llm.seen[0][1].content, /Active file a\.txt[^\n]*:\nhello/);
  const r1 = llm.seen[1][llm.seen[1].length - 1].content;
  assert.match(r1, /<tool_response>\na\.txt \(2 lines\)\n1: hello\n2: world\n<\/tool_response>/);
  assert.ok(events.some((e) => e.type === 'activity' && e.kind === 'read' && e.message === 'read a.txt'));
  // only the edit turn created a checkpoint
  assert.strictEqual(tracker.checkpoints().length, 1);
  assert.match(tracker.checkpoints()[0].label, /step 2$/);

  await agent.run({ taskId: 't2', text: 'thanks' });
  const hist = llm.seen[3].filter((m) => m.role !== 'system');
  assert.ok(hist.length >= 6, 'history carried over: ' + hist.length);
  assert.strictEqual(hist[hist.length - 1].content, 'thanks');
  agent.reset();
  assert.strictEqual(agent.history.length, 0);
});

test('ask mode: write tools refused, read tools work', async () => {
  const root = proj({ 'a.txt': 'x\n' });
  const llm = fakeLlm([
    call('write_file', { path: 'b.txt', content: 'no' }),
    call('read_file', { path: 'a.txt' }),
    'It contains x.',
  ]);
  const { agent, events } = make(root, [], { llm });
  await agent.run({ taskId: 't', text: 'what is in a?', mode: 'ask' });
  assert.ok(!fs.existsSync(path.join(root, 'b.txt')));
  assert.ok(!events.some((e) => e.type === 'file-start' || e.type === 'file-done'));
  assert.match(llm.seen[1][llm.seen[1].length - 1].content, /not available in ask mode/);
  assert.match(llm.seen[0][0].content, /cannot modify files/);
  assert.strictEqual(events[events.length - 1].summary, 'It contains x.');
});

test('run_command: approval flow, output streaming, denial', async () => {
  const root = proj({});
  const reqs = [];
  const llm = fakeLlm([call('run_command', { command: 'echo hello' }), 'ran', call('run_command', { command: 'echo nope' }), 'denied ok']);
  let n = 0;
  const { agent, events } = make(root, [], {
    llm,
    requestApproval: async (r) => { reqs.push(r); return n++ === 0; },
  });
  await agent.run({ taskId: 't', text: 'run it' });
  assert.strictEqual(reqs.length, 1);
  assert.strictEqual(reqs[0].command, 'echo hello');
  const req = events.find((e) => e.type === 'command-request');
  assert.strictEqual(req.commandId, reqs[0].commandId);
  assert.ok(events.some((e) => e.type === 'command-output' && e.chunk.includes('hello')));
  assert.match(llm.seen[1][llm.seen[1].length - 1].content, /hello\n\[exit code 0\]/);
  // denial
  await agent.run({ taskId: 't2', text: 'again' });
  assert.match(llm.seen[3][llm.seen[3].length - 1].content, /User denied the command\./);
  assert.ok(!events.some((e) => e.type === 'command-output' && e.chunk.includes('nope')));
});

test('stop: abort mid-stream emits done stopped', async () => {
  const root = proj({});
  const ac = new AbortController();
  const content = 'x\n'.repeat(500);
  const abortAfter = { n: 20, fn: () => ac.abort() };
  const { agent, events } = make(root, [call('write_file', { path: 'big.txt', content }), 'done'], { llmOpts: { abortAfter } });
  await agent.run({ taskId: 't', text: 'go', signal: ac.signal });
  const last = events[events.length - 1];
  assert.deepStrictEqual([last.type, last.summary], ['done', 'stopped']);
  assert.ok(!fs.existsSync(path.join(root, 'big.txt')), 'incomplete write not applied');
  assert.ok(!events.some((e) => e.type === 'file-done'));
});

test('stop while waiting for command approval', async () => {
  const root = proj({});
  const ac = new AbortController();
  const { agent, events } = make(root, [call('run_command', { command: 'echo x' })], {
    requestApproval: () => new Promise(() => { setTimeout(() => ac.abort(), 30); }),
  });
  await agent.run({ taskId: 't', text: 'go', signal: ac.signal });
  assert.strictEqual(events[events.length - 1].summary, 'stopped');
});

test('llm error surfaces as error + done', async () => {
  const root = proj({});
  const { agent, events } = make(root, [], { llm: { async *chatStream() { throw new Error('ollama down'); } } });
  await agent.run({ taskId: 't', text: 'go' });
  assert.deepStrictEqual(types(events).slice(-2), ['error', 'done']);
  assert.strictEqual(events.find((e) => e.type === 'error').message, 'ollama down');
});

test('no project open -> error', async () => {
  const events = [];
  const agent = new Agent({ getRoot: () => null, llm: fakeLlm([]), tracker: null, emit: (e) => events.push(e) });
  await agent.run({ taskId: 't', text: 'x' });
  assert.strictEqual(events[0].type, 'error');
});

test('step limit', async () => {
  const root = proj({ 'a.txt': 'x\n' });
  const turns = Array.from({ length: 5 }, (_, k) => call('read_file', { path: 'a' + k + '.txt' }));
  const { agent, events } = make(root, turns);
  agent.maxSteps = 3;
  await agent.run({ taskId: 't', text: 'loop' });
  assert.match(events[events.length - 1].summary, /step limit/);
});

test('semantic_search without rag, with rag; unknown tool', async () => {
  const root = proj({});
  const llm = fakeLlm([call('semantic_search', { query: 'jump' }), call('frobnicate', { a: 'b' }), 'fin']);
  const { agent } = make(root, [], { llm, rag: { search: async () => [{ path: 'p.gd', startLine: 1, endLine: 5, text: 'func jump()', score: 1 }] } });
  await agent.run({ taskId: 't', text: 'x' });
  assert.match(llm.seen[1][llm.seen[1].length - 1].content, /p\.gd:1-5\nfunc jump\(\)/);
  assert.match(llm.seen[2][llm.seen[2].length - 1].content, /unknown tool 'frobnicate'/);
});

test('JSON-form tool call is executed with live events', async () => {
  const root = proj({});
  const body = JSON.stringify({ name: 'write_file', arguments: { path: 'j.txt', content: 'json body\n' } });
  const { agent, events } = make(root, [`<tool_call>${body}</tool_call>`, 'ok']);
  await agent.run({ taskId: 't', text: 'x' });
  assert.strictEqual(rd(root, 'j.txt'), 'json body\n');
  const seq = types(events).filter((t) => ['file-start', 'file-preview', 'file-done', 'changes', 'done'].includes(t));
  assert.deepStrictEqual([seq[0], seq[seq.length - 3], seq[seq.length - 2], seq[seq.length - 1]], ['file-start', 'file-done', 'changes', 'done']);
});

test('trimHistory shrinks old results and keeps under budget', () => {
  const history = [{ role: 'user', content: 'start' }];
  for (let i = 0; i < 30; i++) {
    history.push({ role: 'assistant', content: call('write_file', { path: `f${i}`, content: 'line\n'.repeat(200) }) });
    history.push({ role: 'user', content: `<tool_response>\n${'r'.repeat(5000)}\n</tool_response>` });
  }
  history.push({ role: 'assistant', content: 'a' }, { role: 'user', content: 'last question' });
  trimHistory('sys', history);
  const total = history.reduce((n, m) => n + m.content.length, 3);
  assert.ok(total <= 12000 * 3.5, 'size ' + total);
  assert.strictEqual(history[0].role, 'user');
  assert.strictEqual(history[history.length - 1].content, 'last question');
});

test('system prompt is compact and mode-specific', () => {
  const a = buildSystemPrompt({ mode: 'agent', projectTree: '', os: 'Linux' });
  assert.ok(a.length / 3.5 < 1200, 'agent prompt tokens ~' + Math.round(a.length / 3.5));
  assert.match(a, /<tool_call>/);
  assert.match(a, /GDScript/);
  assert.match(a, /edit_file/);
  const k = buildSystemPrompt({ mode: 'ask', projectTree: 'a.gd', os: 'Linux' });
  assert.doesNotMatch(k, /write_file\(/);
  assert.match(k, /Project files:\na\.gd/);
});

test('model answers with prose and no tool first: agent nudges, then the tool call is executed', async () => {
  const root = proj({});
  const llm = fakeLlm(['Here is the code:\n```py\nx = 1\n```', call('write_file', { path: 'n.py', content: 'x = 1\n' }), 'done']);
  const { agent, events } = make(root, [], { llm });
  await agent.run({ taskId: 't', text: 'make n.py' });
  assert.strictEqual(fs.readFileSync(path.join(root, 'n.py'), 'utf8'), 'x = 1\n');
  assert.match(llm.seen[1][llm.seen[1].length - 1].content, /did not call a tool/);
  assert.ok(events.some((e) => e.type === 'activity' && /without using a tool/.test(e.message)));
});

test('only the first tool call of a turn is executed (one call per turn)', async () => {
  const root = proj({});
  const llm = fakeLlm([call('write_file', { path: 'a.txt', content: '1\n' }) + '\n' + call('write_file', { path: 'b.txt', content: '2\n' }), 'ok']);
  const { agent } = make(root, [], { llm });
  await agent.run({ taskId: 't', text: 'x' });
  assert.ok(fs.existsSync(path.join(root, 'a.txt')));
  assert.ok(!fs.existsSync(path.join(root, 'b.txt')));
});

// ---------------------------------------------------------------- v0.2: plan, allowlist, problems
const T2 = require('../main/tools');

test('plan: agent emits plan events and keeps them out of chat text', async () => {
  const root = proj({ 'a.txt': 'x\n' });
  const { agent, events } = make(root, [
    '<plan>\n- [ ] Read a\n- [ ] Edit a\n</plan>\n' + call('read_file', { path: 'a.txt' }),
    '<plan>\n- [x] Read a\n- [ ] Edit a\n</plan>\n' + call('edit_file', { path: 'a.txt', old_str: 'x', new_str: 'y' }),
    'All done.',
  ]);
  await agent.run({ taskId: 't', text: 'change a' });
  const plans = events.filter((e) => e.type === 'plan');
  assert.deepStrictEqual(plans.map((p) => p.current), [0, 1]);
  assert.deepStrictEqual(plans[1].steps, [{ text: 'Read a', done: true }, { text: 'Edit a', done: false }]);
  const chat = events.filter((e) => e.type === 'text').map((e) => e.delta).join('');
  assert.ok(!chat.includes('<plan>') && !chat.includes('Read a'), chat);
  assert.strictEqual(rd(root, 'a.txt'), 'y\n');
});

test('no plan from the model means no plan event', async () => {
  const root = proj({ 'a.txt': 'x\n' });
  const { agent, events } = make(root, ['Just an answer.']);
  await agent.run({ taskId: 't', text: 'q', mode: 'ask' });
  assert.ok(!events.some((e) => e.type === 'plan'));
});

test('system prompt asks for a plan (agent) but not in ask mode', () => {
  assert.match(buildSystemPrompt({ mode: 'agent' }), /<plan>/);
  assert.doesNotMatch(buildSystemPrompt({ mode: 'ask' }), /<plan>/);
});

test('isAutoApproved: prefix rules and shell-operator safety', () => {
  const ok = T2.isAutoApproved;
  const allowed = ['godot --headless', 'npm test', 'git status'];
  assert.strictEqual(ok('godot --headless --path . --quit-after 2', allowed), true);
  assert.strictEqual(ok('  npm   test  ', allowed), true);
  assert.strictEqual(ok('npm test -- --grep x', allowed), true);
  assert.strictEqual(ok('npm testing', allowed), false, 'word boundary');
  assert.strictEqual(ok('npm install', allowed), false);
  for (const bad of ['npm test; rm -rf ~', 'npm test && rm x', 'npm test | tee x', 'npm test > out.txt', 'npm test `id`', 'npm test $(id)', 'npm test\nrm x', 'npm test & sleep 1', 'git status || true', 'npm test < /etc/passwd']) {
    assert.strictEqual(ok(bad, allowed), false, bad);
  }
  // explicitly allowed whole command may contain operators, but only exactly
  assert.strictEqual(ok('npm test && npm run lint', [...allowed, 'npm test && npm run lint']), true);
  assert.strictEqual(ok('npm test && npm run lint; rm x', [...allowed, 'npm test && npm run lint']), false);
  assert.strictEqual(ok('anything', []), false);
  assert.strictEqual(ok('', allowed), false);
  assert.strictEqual(T2.normalizePrefix('  godot   --headless '), 'godot --headless');
  assert.strictEqual(T2.normalizePrefix('   '), '');
});

test('run_command: allowed prefix runs without asking, still emits request (autoApproved) and output', async () => {
  const root = proj({});
  let asked = 0;
  const { agent, events } = make(root, [call('run_command', { command: 'echo hello-allowed' }), 'ok'], {
    requestApproval: () => { asked++; return Promise.resolve(false); },
  });
  agent.getAllowedCommands = () => ['echo'];
  await agent.run({ taskId: 't', text: 'run it' });
  assert.strictEqual(asked, 0);
  const req = events.find((e) => e.type === 'command-request');
  assert.strictEqual(req.autoApproved, true);
  assert.ok(events.some((e) => e.type === 'command-output' && /hello-allowed/.test(e.chunk)));
});

test('run_command: unsafe command with allowed prefix still asks the user', async () => {
  const root = proj({});
  let asked = 0;
  const { agent, events } = make(root, [call('run_command', { command: 'echo hi; echo there' }), 'ok'], {
    requestApproval: () => { asked++; return Promise.resolve(false); },
  });
  agent.getAllowedCommands = () => ['echo'];
  await agent.run({ taskId: 't', text: 'run it' });
  assert.strictEqual(asked, 1);
  assert.ok(!events.find((e) => e.type === 'command-request').autoApproved);
});

/** Fake problems checker driven by a table: path -> lines. */
function fakeProblems(table, calls) {
  const checked = new Set(); // like the real checker: a problem is only known after its file was checked
  return {
    async check(paths) { calls.push(paths); for (const p of paths || []) checked.add(p); return []; },
    errorsFor(paths) { return paths.flatMap((p) => table[p] || []); },
    // the agent reads list() and keeps only problems that are new in this task
    list() { return Object.entries(table).filter(([p]) => checked.has(p)).flatMap(([p, lines]) => lines.map((l) => { const m = /^(.*?):(\d+): (.*)$/.exec(l); return { path: m ? m[1] : p, line: m ? Number(m[2]) : 1, severity: 'error', message: m ? m[3] : l, source: 'fake' }; })); },
  };
}

test('problems: python/js errors are appended to the write result right away', async () => {
  const root = proj({});
  const calls = [];
  const { agent, llm } = make(root, [call('write_file', { path: 'a.js', content: 'let x = ;' }), 'Done.']);
  agent.problems = fakeProblems({ 'a.js': ['a.js:1: SyntaxError: Unexpected token'] }, calls);
  await agent.run({ taskId: 't', text: 'w' });
  assert.deepStrictEqual(calls, [['a.js']]);
  const second = llm.seen[1];
  assert.match(second[second.length - 1].content, /Checker found errors in a\.js[\s\S]*a\.js:1: SyntaxError/);
});

test('problems: autoCheck off means no checking', async () => {
  const root = proj({});
  const calls = [];
  const { agent } = make(root, [call('write_file', { path: 'a.js', content: 'let x = ;' }), 'Done.']);
  agent.problems = fakeProblems({}, calls);
  agent.autoCheck = () => false;
  await agent.run({ taskId: 't', text: 'w' });
  assert.deepStrictEqual(calls, []);
});

test('problems: .gd is checked once at the end, ONE fix round, no loops', async () => {
  const root = proj({});
  const calls = [];
  const table = { 'p.gd': ['p.gd:3: Expected expression'] };
  const { agent, llm, events } = make(root, [
    call('write_file', { path: 'p.gd', content: 'extends Node\n' }),   // step 1 write
    'I think it is done.',                                             // would finish -> check finds errors -> fix round
    call('edit_file', { path: 'p.gd', old_str: 'extends Node', new_str: 'extends Node2D' }), // fix attempt
    'Fixed, finished.',                                                // finishes; check again, errors remain, but no further loop
  ]);
  agent.problems = fakeProblems(table, calls);
  await agent.run({ taskId: 't', text: 'w' });
  assert.deepStrictEqual(calls, [['p.gd'], ['p.gd']], 'no per-write check for gd; two end-of-task checks');
  const fixMsg = llm.seen[2][llm.seen[2].length - 1].content;
  assert.match(fixMsg, /Godot check found errors[\s\S]*p\.gd:3: Expected expression/);
  assert.strictEqual(llm.seen.length, 4);
  assert.strictEqual(events[events.length - 1].type, 'done');
  assert.match(events[events.length - 1].summary, /Fixed, finished/);
});

test('problems: clean .gd check does not cost an extra turn', async () => {
  const root = proj({});
  const { agent, llm } = make(root, [call('write_file', { path: 'p.gd', content: 'extends Node\n' }), 'Done.']);
  agent.problems = fakeProblems({}, []);
  await agent.run({ taskId: 't', text: 'w' });
  assert.strictEqual(llm.seen.length, 2);
});

test('run_command: files the shell moves/deletes/creates stay tracked and are restored by rejectAll (utils.py regression)', async () => {
  const orig = 'def add(a, b):\n    return a + b\n';
  const root = proj({ 'scripts/utils.py': orig, 'keep.txt': 'k\n' });
  const { agent, tracker } = make(root, [
    call('write_file', { path: 'scripts/utils.py', content: 'x = 1\n' }),
    call('run_command', { command: 'mv scripts/utils.py scripts/utils.gd && rm keep.txt && echo n > new.txt' }),
    'Done.',
  ], { requestApproval: async () => true });
  await agent.run({ taskId: 't', text: 'w' });
  assert.ok(!fs.existsSync(path.join(root, 'scripts/utils.py')));
  const l = Object.fromEntries(tracker.list().map((c) => [c.path, c]));
  assert.ok(l['scripts/utils.py'].deleted, 'moved-away file is listed as deleted');
  assert.ok(l['keep.txt'].deleted);
  assert.ok(l['scripts/utils.gd'].isNew && l['new.txt'].isNew);
  tracker.rejectAll();
  assert.strictEqual(rd(root, 'scripts/utils.py'), orig, 'original content restored, not the intermediate write');
  assert.strictEqual(rd(root, 'keep.txt'), 'k\n');
  assert.ok(!fs.existsSync(path.join(root, 'scripts/utils.gd')) && !fs.existsSync(path.join(root, 'new.txt')));
});

// ---------------------------------------------------------------- v0.3: set_run_command + done.runnable

test('set_run_command: stores through the runner, no approval needed, tool is listed', async () => {
  const T = require('../main/tools');
  assert.ok(T.ALL_TOOLS.includes('set_run_command') && !T.READ_ONLY_TOOLS.includes('set_run_command'));
  assert.match(buildSystemPrompt({ mode: 'agent' }), /set_run_command/);
  assert.doesNotMatch(buildSystemPrompt({ mode: 'ask' }), /set_run_command/);
  const root = proj({});
  const saved = [];
  let asked = 0;
  const { agent, events } = make(root, [call('set_run_command', { command: 'python3 game.py --fullscreen' }), 'Run it with the button.'], { requestApproval: () => { asked++; return Promise.resolve(true); } });
  agent.runner = { setProjectCommand: (c) => saved.push(c), detect: async () => [] };
  await agent.run({ taskId: 't', text: 'make it runnable' });
  assert.deepStrictEqual(saved, ['python3 game.py --fullscreen']);
  assert.strictEqual(asked, 0);
  assert.ok(events.some((e) => e.type === 'activity' && /Run button command/.test(e.message)));
});

test('set_run_command: multi-line command is rejected, ask mode refuses it', async () => {
  const root = proj({});
  const saved = [];
  const { agent, llm } = make(root, [call('set_run_command', { command: 'a\nb' }), 'ok']);
  agent.runner = { setProjectCommand: (c) => saved.push(c), detect: async () => [] };
  await agent.run({ taskId: 't', text: 'x' });
  assert.deepStrictEqual(saved, []);
  assert.match(llm.seen[1][llm.seen[1].length - 1].content, /single line/);
  const m = make(root, [call('set_run_command', { command: 'make' }), 'ok']);
  m.agent.runner = { setProjectCommand: (c) => saved.push(c), detect: async () => [] };
  await m.agent.run({ taskId: 't', text: 'x', mode: 'ask' });
  assert.deepStrictEqual(saved, []);
});

test("done event carries 'runnable': best available project plan, else null", async () => {
  const root = proj({});
  const plans = [
    { id: 'project:cargo', kind: 'project', available: false },
    { id: 'file:a.py', kind: 'file', available: true },
    { id: 'project:python', kind: 'project', available: true, label: 'python3 main.py' },
  ];
  const a = make(root, [call('list_dir', {}), 'Done.']);
  a.agent.runner = { setProjectCommand() {}, detect: async () => plans };
  await a.agent.run({ taskId: 't', text: 'x' });
  assert.strictEqual(a.events.find((e) => e.type === 'done').runnable.id, 'project:python');
  const b = make(root, [call('list_dir', {}), 'Done.']);
  b.agent.runner = { setProjectCommand() {}, detect: async () => { throw new Error('boom'); } };
  await b.agent.run({ taskId: 't', text: 'x' });
  assert.strictEqual(b.events.find((e) => e.type === 'done').runnable, null);
  const c = make(root, [call('list_dir', {}), 'Done.']);
  await c.agent.run({ taskId: 't', text: 'x' });
  assert.strictEqual(c.events.find((e) => e.type === 'done').runnable, null);
});

test('write_file refuses to overwrite an existing file the model has not read; works after read_file', async () => {
  const root = proj({ 'utils.py': 'def add(a, b):\n    return a + b\n' });
  const { agent, events } = make(root, [
    call('write_file', { path: 'utils.py', content: 'func clamp_score(x):\n\treturn x\n' }),
    call('read_file', { path: 'utils.py' }),
    call('write_file', { path: 'utils.py', content: 'def add(a, b):\n    return a + b\n\n\ndef clamp_score(x):\n    return max(0, min(100, x))\n' }),
    'Done.',
  ]);
  await agent.run({ taskId: 't', text: 'add clamp_score' });
  const done = events.filter((e) => e.type === 'file-done');
  assert.strictEqual(done[0].ok, false);
  assert.match(done[0].error, /have not read it/);
  assert.strictEqual(done[1].ok, true);
  assert.match(fs.readFileSync(path.join(root, 'utils.py'), 'utf8'), /def clamp_score/);
});

test('write_file may create new files without reading', async () => {
  const root = proj({});
  const { agent, events } = make(root, [call('write_file', { path: 'new.py', content: 'x = 1\n' }), 'Done.']);
  await agent.run({ taskId: 't', text: 'make it' });
  assert.strictEqual(events.find((e) => e.type === 'file-done').ok, true);
});

// ---------------------------------------------------------------- v0.5 robustness (from real traces)

function scripted(turns, record) {
  return {
    async *chatStream({ messages, maxTokens, signal }) {
      if (record) record.push({ messages: messages.map((m) => ({ ...m })), maxTokens });
      const t = turns.shift();
      if (t === undefined) throw new Error('script exhausted');
      for (let i = 0; i < t.length; i += 7) { if (signal && signal.aborted) return; yield t.slice(i, i + 7); }
    },
  };
}
function mk(root, turns, record) {
  const events = [];
  const agent = new Agent({ getRoot: () => root, llm: scripted(turns, record), tracker: new ChangeTracker(() => root, null), emit: (e) => events.push(e), previewIntervalMs: 0 });
  return { agent, events };
}

test('robustness: drifted [edit_file]/[parameter=x] format is understood and stored as real XML in the history', async () => {
  const root = proj({ 'a.py': 'x = 1\n' });
  const rec = [];
  const { agent } = mk(root, [
    '[read_file]\n[parameter=path]\na.py\n</function>\n',
    '[edit_file]\n[parameter=path]\na.py\n[parameter=old_str]\nx = 1\n</parameter>\n[parameter=new_str]\nx = 2\n</parameter>\n</function>\n',
    'Changed x to 2.',
  ], rec);
  await agent.run({ taskId: 'b1', text: 'set x to 2 in a.py' });
  assert.strictEqual(fs.readFileSync(path.join(root, 'a.py'), 'utf8'), 'x = 2\n');
  const hist = rec[2].messages.filter((m) => m.role === 'assistant').map((m) => m.content).join('\n');
  assert.match(hist, /<tool_call>\n<function=edit_file>/);
  assert.doesNotMatch(hist, /\[edit_file\]/);
  assert.strictEqual(rec[0].maxTokens, 12288, 'every agent turn has a token cap');
});

test('robustness: a long prose answer without a tool call is cut off and the model is told to use one tool call', async () => {
  const root = proj({ 'a.py': 'x = 1\n' });
  const rec = [];
  const { agent, events } = mk(root, [
    'Here is how I would do it. '.repeat(400),
    '<tool_call>\n<function=edit_file>\n<parameter=path>\na.py\n</parameter>\n<parameter=old_str>\nx = 1\n</parameter>\n<parameter=new_str>\nx = 3\n</parameter>\n</function>\n</tool_call>',
    'Done.',
  ], rec);
  await agent.run({ taskId: 'b2', text: 'set x to 3 in a.py' });
  assert.strictEqual(fs.readFileSync(path.join(root, 'a.py'), 'utf8'), 'x = 3\n');
  assert.ok(events.some((e) => e.type === 'activity' && /very long answer without using a tool/.test(e.message)));
  const second = rec[1].messages;
  assert.ok(second[second.length - 2].content.length < 800, 'the junk is not kept in the history');
  assert.match(second[second.length - 1].content, /cut off/);
});

test('robustness: a looping answer (same line again and again) is stopped', async () => {
  const root = proj({ 'a.py': 'x = 1\n' });
  const { agent, events } = mk(root, ['<plan>\n- [ ] x\n</plan>\n' + 'print("again")\n'.repeat(400), 'Nothing to do.']);
  await agent.run({ taskId: 'b3', text: 'explain a.py' });
  assert.ok(events.some((e) => e.type === 'activity' && /repeating itself/.test(e.message)));
  assert.strictEqual(events.filter((e) => e.type === 'done').length, 1);
});

test('robustness: repeated lines inside a write_file are not mistaken for looping', async () => {
  const root = proj({});
  const table = 'ROW = [0, 0, 0, 0]\n'.repeat(300);
  const { agent, events } = mk(root, [`<tool_call>\n<function=write_file>\n<parameter=path>\ndata.py\n</parameter>\n<parameter=content>\n${table}</parameter>\n</function>\n</tool_call>`, 'Wrote the table.']);
  await agent.run({ taskId: 'b4', text: 'write data.py with 300 rows' });
  assert.strictEqual(fs.readFileSync(path.join(root, 'data.py'), 'utf8'), table);
  assert.ok(!events.some((e) => e.type === 'activity' && /repeating itself/.test(e.message)));
});

test('robustness: drifted <function/edit_file> opening (no <tool_call>) is still executed', async () => {
  const root = proj({ 'a.js': 'let x = 1;\n' });
  const drift = '<function/edit_file>\n<parameter=path>\na.js\n</parameter>\n<parameter=old_str>\nlet x = 1;\n</parameter>\n<parameter=new_str>\nlet x = 2;\n</parameter>\n</function>\n</tool_call>';
  const { agent } = mk(root, [drift, 'Changed x.']);
  await agent.run({ taskId: 'b5', text: 'set x to 2 in a.js' });
  assert.strictEqual(fs.readFileSync(path.join(root, 'a.js'), 'utf8'), 'let x = 2;\n');
});

test('robustness: alternating re-checks without any change end the run (no 14-turn loop)', async () => {
  const root = proj({ 'a.js': 'module.exports = 1;\n' });
  const say = 'I have verified that everything in a.js is exported correctly and works. No changes are needed for this step.\n';
  const turns = [];
  for (let k = 0; k < 10; k++) turns.push(say + call('run_command', { command: k % 2 ? 'node --test' : 'node -e "require(\'./a.js\')"' }));
  const { agent, events } = mk(root, turns);
  agent.requestApproval = async () => true;
  await agent.run({ taskId: 'loop1', text: 'check that a.js exports its value' });
  const done = events.find((e) => e.type === 'done');
  assert.ok(done, 'finished');
  assert.ok(!/step limit/.test(done.summary), done.summary);
  assert.ok(turns.length >= 5, 'stopped early, at most 5 turns used (left: ' + turns.length + ')');
});

test('robustness: <path> / [path] / <path>x</path> parameter drift is repaired', async () => {
  const root = proj({ 'a.js': 'let x = 1;\n', 'b.js': 'let y = 1;\n' });
  const t1 = '<tool_call>\n<function=edit_file>\n[path]\na.js\n[old_str]\nlet x = 1;\n</parameter>\n<parameter=new_str>\nlet x = 2;\n</parameter>\n</function>\n</tool_call>';
  const t2 = '<tool_call>\n<function=edit_file>\n<path>b.js</path>\n<parameter=old_str>\nlet y = 1;\n</parameter>\n<parameter=new_str>\nlet y = 2;\n</parameter>\n</function>\n</tool_call>';
  const { agent } = mk(root, [t1, t2, 'Both changed.']);
  await agent.run({ taskId: 'b6', text: 'set x and y to 2 in a.js and b.js' });
  assert.strictEqual(fs.readFileSync(path.join(root, 'a.js'), 'utf8'), 'let x = 2;\n');
  assert.strictEqual(fs.readFileSync(path.join(root, 'b.js'), 'utf8'), 'let y = 2;\n');
});

test('no stubs: a skeleton file gets a "write the full implementation" note once; append=true writes long files in parts', async () => {
  const { looksLikeStub } = require('../main/agent');
  const stub = 'extends Node3D\n\n# Main game class\nfunc _ready():\n\tprint("init")\n\t# Initialize game components here\n\tpass\n\nfunc _process(delta):\n\t# Game logic update here\n\tpass\n';
  assert.ok(looksLikeStub('game.gd', stub));
  assert.ok(!looksLikeStub('game.gd', 'extends Node3D\n\nvar speed := 5.0\nvar dir := Vector3.FORWARD\n\nfunc _process(delta: float) -> void:\n\tposition += dir * speed * delta\n\tif position.length() > 10.0:\n\t\tdir = -dir\n'));
  assert.ok(!looksLikeStub('notes.txt', stub), 'only code files');
  const root = proj({});
  const part1 = Array.from({ length: 300 }, (_, i) => `const a${i} = ${i};`).join('\n');
  const part2 = Array.from({ length: 300 }, (_, i) => `const b${i} = ${i};`).join('\n');
  const { agent, llm } = make(root, [
    call('write_file', { path: 'game.gd', content: stub }),
    call('write_file', { path: 'big.js', content: part1 }),
    call('write_file', { path: 'big.js', content: part2, append: 'true' }),
    'Done.',
  ]);
  await agent.run({ taskId: 'stub1', text: 'build the game' });
  const results = llm.seen.map((m) => m[m.length - 1].content);
  assert.ok(results.some((r) => /only a skeleton/.test(r)), 'stub note given');
  assert.strictEqual(fs.readFileSync(path.join(root, 'big.js'), 'utf8').split('\n').filter(Boolean).length, 600);
  assert.ok(results.some((r) => /big\.js now has 600 lines/.test(r)));
});

test('prompts: no-stub rule and append in the agent prompt, planner forbids skeleton steps', () => {
  const { buildSystemPrompt } = require('../main/prompts');
  const sys = buildSystemPrompt({ mode: 'agent', projectTree: '', os: 'linux' });
  assert.match(sys, /Never write stubs or placeholders/);
  assert.match(sys, /append=true/);
  assert.match(require('../main/team').PLANNER_RULES, /Never make a step that only creates empty files/);
});

test('chat log: a finished task is saved as Markdown in <project>/.local-coder/chat-<day>.md', () => {
  const { createChatLog } = require('../main/chatlog');
  const root = proj({});
  const log = createChatLog();
  log.start('t1', { root, request: 'make a snake game', mode: 'agent' });
  log.event({ taskId: 't1', type: 'subagent', role: 'worker', state: 'start', label: 'Worker 1/2', step: 'write snake.gd' });
  log.event({ taskId: 't1', type: 'text', delta: 'I will write the game.' });
  log.event({ taskId: 't1', type: 'activity', kind: 'error', message: 'old_str not found' });
  log.event({ taskId: 't1', type: 'file-done', ok: true, path: 'snake.gd', added: 120, removed: 0 });
  log.event({ taskId: 't1', type: 'done', summary: 'Game built.' });
  const dir = path.join(root, '.local-coder');
  const files = fs.readdirSync(dir);
  assert.strictEqual(files.length, 1);
  assert.match(files[0], /^chat-\d{4}-\d{2}-\d{2}\.md$/);
  const md = fs.readFileSync(path.join(dir, files[0]), 'utf8');
  for (const want of ['**You:** make a snake game', 'Worker 1/2', '> I will write the game.', '**error** old_str not found', 'changed `snake.gd` (+120', '**Result**', 'Game built.']) assert.ok(md.includes(want), want);
});

test('team step guard: a new file that only a later step names is refused; own files are written', async () => {
  const root = proj({});
  const { agent } = make(root, [
    call('write_file', { path: 'index.html', content: '<html></html>\n' }),
    call('write_file', { path: 'game.js', content: 'let x = 1;\n' }),
    'Wrote index.html.',
  ]);
  await agent.run({ taskId: 't', text: 'step 1: create index.html', mode: 'agent', laterFiles: new Map([['game.js', 3]]) });
  assert.ok(fs.existsSync(path.join(root, 'index.html')));
  assert.ok(!fs.existsSync(path.join(root, 'game.js')), 'game.js belongs to step 3');
  const msgs = JSON.stringify(agent.history);
  assert.match(msgs, /game\.js is the job of plan step 3/);
});

test('check_page: tool reports the page check text and flags a game that ends by itself', async () => {
  const root = proj({ 'index.html': '<html></html>' });
  const { agent, events } = make(root, [call('check_page', { path: 'index.html', keys: 'Space' }), 'Checked.']);
  let got = null;
  agent.pageCheck = { check: async (r, rel, o) => { got = { rel, keys: o.keys }; return { text: 'Page check of index.html: PROBLEM: "game over" appeared', errors: [], endsByItself: true }; } };
  await agent.run({ taskId: 't', text: 'test the page', mode: 'agent' });
  assert.deepStrictEqual(got, { rel: 'index.html', keys: 'Space' });
  assert.ok(events.some((e) => e.type === 'activity' && /ends by itself/.test(e.message)));
});
