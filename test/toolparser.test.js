'use strict';
const test = require('node:test');
const assert = require('node:assert');
const { ToolStreamParser } = require('../main/toolparser');

function run(chunks) {
  const events = [];
  const p = new ToolStreamParser({
    onText: (d) => events.push(['text', d]),
    onToolStart: (n) => events.push(['start', n]),
    onParamStart: (t, k) => events.push(['pstart', t, k]),
    onParamDelta: (t, k, d) => events.push(['pdelta', t, k, d]),
    onParamEnd: (t, k, v) => events.push(['pend', t, k, v]),
    onToolEnd: (c) => events.push(['end', c.name, JSON.stringify(c.params)]),
  });
  for (const c of chunks) p.push(c);
  const res = p.end();
  return { events, res };
}

function summarize({ events, res }) {
  // merge deltas to compare independent of chunking
  const deltas = {};
  let text = '';
  for (const e of events) {
    if (e[0] === 'text') text += e[1];
    if (e[0] === 'pdelta') deltas[e[2]] = (deltas[e[2]] || '') + e[3];
  }
  return { text, deltas, calls: res.calls.map((c) => ({ name: c.name, params: c.params })), resText: res.text };
}

const SAMPLE =
  'I will fix it.\n' +
  '<tool_call>\n<function=read_file>\n<parameter=path>\nsrc/a.gd\n</parameter>\n</function>\n</tool_call>\n' +
  'Now writing.\n' +
  '<tool_call>\n<function=write_file>\n<parameter=path>\nsrc/b.gd\n</parameter>\n<parameter=content>\nextends Node\n\nfunc _ready() -> void:\n\tprint("<hi>")\n\n</parameter>\n</function>\n</tool_call>\n' +
  'Done.';

const EXPECT_CALLS = [
  { name: 'read_file', params: { path: 'src/a.gd' } },
  { name: 'write_file', params: { path: 'src/b.gd', content: 'extends Node\n\nfunc _ready() -> void:\n\tprint("<hi>")\n' } },
];

test('parses text + 2 calls in one chunk', () => {
  const s = summarize(run([SAMPLE]));
  assert.deepStrictEqual(s.calls, EXPECT_CALLS);
  assert.ok(s.text.startsWith('I will fix it.'));
  assert.ok(s.text.includes('Now writing.'));
  assert.ok(s.text.trimEnd().endsWith('Done.'));
  assert.ok(!s.text.includes('<tool_call>') && !s.text.includes('<function='));
  assert.strictEqual(s.deltas.content, EXPECT_CALLS[1].params.content);
  assert.strictEqual(s.deltas.path, 'src/a.gdsrc/b.gd');
});

test('every 2-way split position gives identical results', () => {
  const base = summarize(run([SAMPLE]));
  for (let i = 1; i < SAMPLE.length; i++) {
    const s = summarize(run([SAMPLE.slice(0, i), SAMPLE.slice(i)]));
    assert.deepStrictEqual(s, base, `split at ${i}`);
  }
});

test('byte-by-byte and 3-char chunks identical', () => {
  const base = summarize(run([SAMPLE]));
  assert.deepStrictEqual(summarize(run(SAMPLE.split(''))), base);
  const three = SAMPLE.match(/[\s\S]{1,3}/g);
  assert.deepStrictEqual(summarize(run(three)), base);
});

test('param deltas stream progressively', () => {
  const r = run(SAMPLE.split(''));
  const n = r.events.filter((e) => e[0] === 'pdelta' && e[2] === 'content').length;
  assert.ok(n > 10, 'many small deltas, got ' + n);
  // events order: start -> pstart -> deltas -> pend -> end
  const names = r.events.map((e) => e[0]).filter((x) => x !== 'text' && x !== 'pdelta');
  assert.deepStrictEqual(names, ['start', 'pstart', 'pend', 'end', 'start', 'pstart', 'pend', 'pstart', 'pend', 'end']);
});

test('windows line endings inside parameter', () => {
  const s = '<tool_call>\r\n<function=write_file>\r\n<parameter=path>\r\na.txt\r\n</parameter>\r\n<parameter=content>\r\nline\r\n</parameter>\r\n</function>\r\n</tool_call>';
  const out = summarize(run(s.split('')));
  assert.strictEqual(out.calls[0].params.path, 'a.txt');
  assert.strictEqual(out.calls[0].params.content, 'line');
});

test('JSON form, every split', () => {
  const src = 'ok\n<tool_call>{"name":"edit_file","arguments":{"path":"a.js","old_str":"x = {1}","new_str":"x = 2\\n"}}</tool_call>\nbye';
  const base = summarize(run([src]));
  assert.deepStrictEqual(base.calls, [{ name: 'edit_file', params: { path: 'a.js', old_str: 'x = {1}', new_str: 'x = 2\n' } }]);
  for (let i = 1; i < src.length; i++) {
    assert.deepStrictEqual(summarize(run([src.slice(0, i), src.slice(i)])), base, `split ${i}`);
  }
  assert.ok(base.text.includes('ok') && base.text.includes('bye'));
});

test('JSON with parameters key and numeric args', () => {
  const out = summarize(run(['<tool_call>{"name":"read_file","parameters":{"path":"a","start_line":5}}</tool_call>']));
  assert.deepStrictEqual(out.calls, [{ name: 'read_file', params: { path: 'a', start_line: '5' } }]);
});

test('missing </tool_call> at end of stream', () => {
  const src = '<tool_call>\n<function=list_dir>\n<parameter=path>\nsrc\n</parameter>\n</function>';
  const out = summarize(run(src.split('')));
  assert.deepStrictEqual(out.calls, [{ name: 'list_dir', params: { path: 'src' } }]);
});

test('missing </function> and </tool_call>', () => {
  const src = '<tool_call>\n<function=list_dir>\n<parameter=path>\nsrc\n</parameter>\n';
  const out = summarize(run(src.split('')));
  assert.deepStrictEqual(out.calls, [{ name: 'list_dir', params: { path: 'src' } }]);
});

test('missing </parameter> at end of stream', () => {
  const src = '<tool_call>\n<function=write_file>\n<parameter=path>\na.txt\n</parameter>\n<parameter=content>\nhello\nworld\n</function>\n</tool_call>';
  const r = run(src.split(''));
  const call = r.res.calls[0];
  assert.strictEqual(call.name, 'write_file');
  assert.strictEqual(call.params.path, 'a.txt');
  assert.strictEqual(call.params.content, 'hello\nworld');
  assert.ok(call.truncated);
});

test('call truncated mid-value still reported', () => {
  const r = run(['<tool_call>\n<function=write_file>\n<parameter=path>\na.txt\n</parameter>\n<parameter=content>\nabc']);
  assert.strictEqual(r.res.calls.length, 1);
  assert.strictEqual(r.res.calls[0].params.content, 'abc');
});

test('call without <tool_call> wrapper', () => {
  const out = summarize(run(('text <function=read_file>\n<parameter=path>\nx\n</parameter>\n</function>').split('')));
  assert.deepStrictEqual(out.calls, [{ name: 'read_file', params: { path: 'x' } }]);
  assert.strictEqual(out.text, 'text ');
});

test('```-fenced tool call (xml and json)', () => {
  const xml = 'Sure.\n```xml\n<tool_call>\n<function=read_file>\n<parameter=path>\na\n</parameter>\n</function>\n</tool_call>\n```\nAfter.';
  const base = summarize(run([xml]));
  assert.deepStrictEqual(base.calls, [{ name: 'read_file', params: { path: 'a' } }]);
  assert.ok(!base.text.includes('```'), JSON.stringify(base.text));
  assert.ok(base.text.includes('After.'));
  for (let i = 1; i < xml.length; i++) {
    assert.deepStrictEqual(summarize(run([xml.slice(0, i), xml.slice(i)])), base, `xml split ${i}`);
  }
  const js = 'Go\n```json\n{"name": "list_dir", "arguments": {"path": "."}}\n```\nEnd';
  const b2 = summarize(run([js]));
  assert.deepStrictEqual(b2.calls, [{ name: 'list_dir', params: { path: '.' } }]);
  assert.ok(!b2.text.includes('```') && b2.text.includes('End'), JSON.stringify(b2.text));
  for (let i = 1; i < js.length; i++) {
    assert.deepStrictEqual(summarize(run([js.slice(0, i), js.slice(i)])), b2, `json split ${i}`);
  }
});

test('ordinary code fences stay text', () => {
  const src = 'Here:\n```js\nconst a = { name: 1 };\n```\nand\n```\n{"x":1}\n```\n';
  const out = summarize(run(src.split('')));
  assert.strictEqual(out.calls.length, 0);
  assert.strictEqual(out.text, src);
});

test('plain text with stray < and backticks', () => {
  const src = 'a < b and `code` and <div> and <tool is not one';
  const out = summarize(run(src.split('')));
  assert.strictEqual(out.text, src);
  assert.strictEqual(out.calls.length, 0);
});

test('content containing XML-ish text and blank lines is preserved', () => {
  const content = '<root>\n  <function name="x"/>\n\n\n</root>';
  const src = `<tool_call>\n<function=write_file>\n<parameter=path>\na.xml\n</parameter>\n<parameter=content>\n${content}\n</parameter>\n</function>\n</tool_call>`;
  const out = summarize(run(src.split('')));
  assert.strictEqual(out.calls[0].params.content, content);
});

test('empty parameter value', () => {
  const src = '<tool_call>\n<function=edit_file>\n<parameter=path>\na\n</parameter>\n<parameter=old_str>\nx\n</parameter>\n<parameter=new_str>\n</parameter>\n</function>\n</tool_call>';
  const out = summarize(run(src.split('')));
  assert.strictEqual(out.calls[0].params.new_str, '');
});

test('two calls without closing tags in between', () => {
  const src = '<tool_call>\n<function=list_dir>\n<tool_call>\n<function=read_file>\n<parameter=path>\na\n</parameter>\n</function>\n</tool_call>';
  const out = summarize(run(src.split('')));
  assert.deepStrictEqual(out.calls.map((c) => c.name), ['list_dir', 'read_file']);
});

test('tolerates malformed <parameter>name> opener (seen from qwen2.5-coder:7b)', () => {
  const { ToolStreamParser } = require('../main/toolparser');
  const p = new ToolStreamParser({});
  p.push('<function=write_file>\n<parameter=path>\na.py\n</parameter>\n<parameter>content>\nx = 1\n</parameter>\n</function>');
  const r = p.end();
  assert.deepStrictEqual(r.calls[0].params, { path: 'a.py', content: 'x = 1' });
});

// ---------------------------------------------------------------- <plan>
const { parsePlan } = require('../main/toolparser');

function runPlan(src, n) {
  const plans = [];
  let text = '';
  const p = new ToolStreamParser({ onPlan: (x) => plans.push(x), onText: (d) => { text += d; } });
  for (let i = 0; i < src.length; i += n) p.push(src.slice(i, i + n));
  const r = p.end();
  return { plans, text, calls: r.calls };
}

test('plan: removed from text, emitted once, identical for every chunk size', () => {
  const call = '<tool_call>\n<function=read_file>\n<parameter=path>\nx.gd\n</parameter>\n</function>\n</tool_call>';
  const src = `Sure.\n<plan>\n- [x] Read stats.gd\n* [ ] Add hunger\n- [X] Done too\n1. [ ] Draw bar\n</plan>\nNow.\n${call}`;
  const ref = runPlan(src, 100000);
  assert.strictEqual(ref.text, 'Sure.\nNow.\n');
  assert.strictEqual(ref.plans.length, 1);
  assert.deepStrictEqual(ref.plans[0], {
    steps: [{ text: 'Read stats.gd', done: true }, { text: 'Add hunger', done: false }, { text: 'Done too', done: true }, { text: 'Draw bar', done: false }],
    current: 1,
  });
  assert.strictEqual(ref.calls.length, 1);
  for (const n of [1, 2, 3, 5, 7, 11]) assert.deepStrictEqual(runPlan(src, n), ref, 'chunk ' + n);
});

test('plan: missing </plan> at end of stream or before a tool call is tolerated', () => {
  const a = runPlan('<plan>\n- [ ] one\n- [ ] two\n', 3);
  assert.strictEqual(a.plans.length, 1);
  assert.strictEqual(a.plans[0].steps.length, 2);
  assert.strictEqual(a.text, '');
  const b = runPlan('<plan>\n- [x] one\n- [ ] two\n<tool_call>\n<function=list_dir>\n</function>\n</tool_call>', 4);
  assert.strictEqual(b.plans.length, 1);
  assert.strictEqual(b.calls.length, 1);
  assert.strictEqual(b.text, '');
});

test('plan: no checklist lines means no plan; all done gives current -1; a bare "<" is still text', () => {
  const a = runPlan('<plan>\njust some prose\n</plan>\nHi', 2);
  assert.deepStrictEqual(a.plans, []);
  assert.strictEqual(a.text, 'Hi');
  assert.strictEqual(parsePlan('- [x] a\n- [x] b').current, -1);
  assert.strictEqual(parsePlan('nothing'), null);
  assert.strictEqual(runPlan('a < b and <plain> text', 2).text, 'a < b and <plain> text');
});

test('plan: bare "[ ] step" lines without bullets/opening tag become a plan, stray </plan> is hidden', () => {
  const { ToolStreamParser } = require('../main/toolparser');
  const src = '[ x ] Read files\n[ ] Add jump\n</plan><tool_call>\n<function=read_file>\n<parameter=path>\na.gd\n</parameter>\n</function>\n</tool_call>';
  for (const size of [1, 3, 7, 1000]) {
    let plan = null; let text = '';
    const p = new ToolStreamParser({ onPlan: (pl) => { plan = pl; }, onText: (t) => { text += t; } });
    for (let i = 0; i < src.length; i += size) p.push(src.slice(i, i + size));
    const r = p.end();
    assert.deepStrictEqual(plan && plan.steps, [{ text: 'Read files', done: true }, { text: 'Add jump', done: false }], 'size ' + size);
    assert.strictEqual(text.trim(), '', 'no plan text in chat, size ' + size);
    assert.strictEqual(r.calls.length, 1);
  }
});
