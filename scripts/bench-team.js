#!/usr/bin/env node
'use strict';
// A/B benchmark: single agent vs team mode (planner + fresh-context workers + reviewer) on the same tasks.
// Headless (no Electron), real model via main/llm.js, every run in a fresh temp copy, commands auto-approved there.
// Success is decided by each task's own check (tests + content checks), not by looking at it.
//   node scripts/bench-team.js [--rounds 2] [--tasks py-gd,js,todo] [--out eval/results/team-ab.json]
const fs = require('fs');
const os = require('os');
const path = require('path');
const { spawnSync } = require('child_process');
const { Agent } = require('../main/agent');
const { ChangeTracker } = require('../main/changes');
const llm = require('../main/llm');
const { createProblems } = require('../main/problems');

const argv = process.argv.slice(2);
const arg = (k, d) => { const i = argv.indexOf(k); return i >= 0 ? argv[i + 1] : d; };
const ROUNDS = Number(arg('--rounds', '2'));
const OUT = path.resolve(__dirname, '..', arg('--out', 'eval/results/team-ab.json'));
const RUN_LIMIT_MS = 25 * 60000;

const sh = (cmd, cwd) => spawnSync('bash', ['-lc', cmd], { cwd, encoding: 'utf8', timeout: 120000 });

const TASKS = {
  'py-gd': {
    files: {
      'project.godot': 'config_version=5\n[application]\nconfig/name="t"\n',
      'scripts/player.gd': 'extends CharacterBody3D\nclass_name Player\n\nconst SPEED: float = 5.0\nconst GRAVITY: float = 9.8\n\nvar health: int = 100\n\n\nfunc _physics_process(delta: float) -> void:\n\tif not is_on_floor():\n\t\tvelocity.y -= GRAVITY * delta\n\tvar input_dir: Vector2 = Input.get_vector("move_left", "move_right", "move_forward", "move_back")\n\tvar direction: Vector3 = (transform.basis * Vector3(input_dir.x, 0, input_dir.y)).normalized()\n\tvelocity.x = direction.x * SPEED\n\tvelocity.z = direction.z * SPEED\n\tmove_and_slide()\n',
      'scripts/utils.py': 'def add(a, b):\n    """Return the sum of a and b."""\n    return a + b\n\n\ndef average(values):\n    """Mean of a non-empty list."""\n    return sum(values) / len(values)\n',
      'tests/test_utils.py': 'import os\nimport sys\n\nsys.path.insert(0, os.path.join(os.path.dirname(__file__), "..", "scripts"))\nfrom utils import add, average\n\n\ndef test_add():\n    assert add(2, 3) == 5\n\n\ndef test_average():\n    assert average([1, 2, 3]) == 2\n',
    },
    prompt: 'Add a jump to scripts/player.gd: an exported jump_velocity of 4.5 and jump when ui_accept is pressed while on the floor. Also add a function clamp_score(x) to scripts/utils.py that clamps to 0..100 and a test for it in tests/test_utils.py, then run the tests with python3 -m pytest -q.',
    check(root) {
      const p = read(root, 'scripts/player.gd'), u = read(root, 'scripts/utils.py'), t = read(root, 'tests/test_utils.py');
      const tests = sh('python3 -m pytest -q 2>&1 | tail -1', root);
      return {
        jump: /jump_velocity/i.test(p) && /4\.5/.test(p) && /ui_accept/.test(p),
        clamp: /def clamp_score/.test(u) && /def add/.test(u) && /def average/.test(u),
        test: /clamp_score/.test(t),
        testsPass: sh('python3 -m pytest -q', root).status === 0,
        _tests: tests.stdout.trim(),
      };
    },
  },
  js: {
    files: {
      'package.json': JSON.stringify({ name: 'strs', version: '1.0.0', type: 'commonjs', scripts: { test: 'node --test' } }, null, 2) + '\n',
      'src/str.js': "'use strict';\n\n/** Upper-case the first letter. */\nfunction capitalize(s) {\n  return s ? s[0].toUpperCase() + s.slice(1) : s;\n}\n\nmodule.exports = { capitalize };\n",
      'src/app.js': "'use strict';\nconst { capitalize } = require('./str');\n\nconst title = 'hello local coder world';\nconsole.log(capitalize(title));\n",
      'test/str.test.js': "'use strict';\nconst test = require('node:test');\nconst assert = require('node:assert');\nconst { capitalize } = require('../src/str');\n\ntest('capitalize', () => {\n  assert.strictEqual(capitalize('abc'), 'Abc');\n});\n",
    },
    prompt: 'Add a function slugify(text) to src/str.js: lowercase, every run of characters that are not a-z or 0-9 becomes a single dash, no dashes at the start or end. Export it. Use it in src/app.js to also print the slug of the title. Add a test for slugify in test/str.test.js and run the tests with node --test.',
    check(root) {
      const s = read(root, 'src/str.js'), a = read(root, 'src/app.js'), t = read(root, 'test/str.test.js');
      let fn = false;
      try { delete require.cache[require.resolve(path.join(root, 'src/str.js'))]; const m = require(path.join(root, 'src/str.js')); fn = m.slugify && m.slugify('  Hello, Local Coder!! ') === 'hello-local-coder' && m.capitalize('ab') === 'Ab'; } catch (_) { fn = false; }
      const run = sh('node src/app.js', root);
      return { slugify: !!fn, app: /slugify/.test(a) && /hello-local-coder-world/.test(run.stdout), test: /slugify/.test(t), testsPass: sh('node --test', root).status === 0 };
    },
  },
  todo: {
    files: {
      'todo.py': 'class TodoList:\n    def __init__(self):\n        self.items = []\n\n    def add(self, text):\n        self.items.append({"text": text, "done": False})\n        return len(self.items) - 1\n\n    def list(self):\n        return [(i, it["text"], it["done"]) for i, it in enumerate(self.items)]\n',
      'cli.py': 'import sys\n\nfrom todo import TodoList\n\n\ndef main(argv, todos=None):\n    todos = todos or TodoList()\n    cmd = argv[0] if argv else "list"\n    if cmd == "add":\n        i = todos.add(" ".join(argv[1:]))\n        return f"added {i}"\n    if cmd == "list":\n        return "\\n".join(f"{i}. [{\'x\' if d else \' \'}] {t}" for i, t, d in todos.list())\n    return f"unknown command: {cmd}"\n\n\nif __name__ == "__main__":\n    print(main(sys.argv[1:]))\n',
      'test_todo.py': 'from todo import TodoList\n\n\ndef test_add_and_list():\n    t = TodoList()\n    t.add("milk")\n    assert t.list() == [(0, "milk", False)]\n',
    },
    prompt: 'Add a done(index) method to TodoList in todo.py that marks the item as done and raises IndexError for a bad index. Add a "done <index>" command to main() in cli.py that calls it and returns "done <index>". Add tests for both in test_todo.py and run them with python3 -m pytest -q.',
    check(root) {
      const t = read(root, 'test_todo.py');
      const probe = sh(`python3 -c "
from todo import TodoList
from cli import main
t=TodoList(); t.add('a'); t.done(0); assert t.list()==[(0,'a',True)]
try:
    t.done(5); raise SystemExit(1)
except IndexError: pass
t2=TodoList(); t2.add('b'); r=main(['done','0'], t2); assert r=='done 0', r; assert t2.list()[0][2] is True
print('ok')"`, root);
      return { behaviour: probe.status === 0, test: /done/.test(t), testsPass: sh('python3 -m pytest -q', root).status === 0 };
    },
  },
};

/** TTFT of the first call of every agent/worker (the call that must read the opening prompt). */
function firstTurns(stats) {
  const seen = new Set();
  const out = [];
  for (const s of stats) {
    const a = s.agent || 'single';
    if (seen.has(a)) continue;
    seen.add(a);
    out.push({ agent: a, ttftMs: s.ttftMs, promptMs: s.promptMs, promptTokens: s.promptTokens });
  }
  return out;
}

function read(root, rel) { try { return fs.readFileSync(path.join(root, rel), 'utf8'); } catch (_) { return ''; } }
function makeProject(task) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'lc-ab-'));
  for (const [p, c] of Object.entries(task.files)) { fs.mkdirSync(path.dirname(path.join(root, p)), { recursive: true }); fs.writeFileSync(path.join(root, p), c); }
  sh('git init -q && git add -A && git -c user.email=b@b -c user.name=b commit -qm init', root);
  return root;
}

async function runOne(name, team) {
  const task = TASKS[name];
  const root = makeProject(task);
  const stats = [];
  let done = null;
  const tracker = new ChangeTracker(() => root, null);
  const agent = new Agent({
    getRoot: () => root, llm, tracker, teamMode: () => team, previewIntervalMs: 1000,
    emit: (e) => { if (e.type === 'stats') stats.push(e); if (e.type === 'done') done = e; },
    requestApproval: async () => true, // temp copy only
    problems: createProblems({ getRoot: () => root, settings: { get: () => require('../main/settings').get() }, debounceMs: 0 }),
    autoCheck: () => true,
    adaptiveTeam: () => require('../main/settings').get().adaptiveTeam !== false,
    verifyBeforeReview: () => require('../main/settings').get().verifyBeforeReview !== false,
  });
  const ac = new AbortController();
  const lim = setTimeout(() => ac.abort(), RUN_LIMIT_MS);
  const t0 = Date.now();
  try { await agent.run({ taskId: 'ab', text: task.prompt, signal: ac.signal }); } catch (e) { done = { summary: 'crash: ' + e.message }; }
  clearTimeout(lim);
  const secs = (Date.now() - t0) / 1000;
  const tokens = stats.reduce((n, s) => n + (s.evalTokens || 0), 0);
  const genSecs = stats.reduce((n, s) => n + (s.tps > 0 ? (s.evalTokens || 0) / s.tps : 0), 0);
  const ctxs = stats.map((s) => s.ctxTokens || 0);
  const check = task.check(root);
  const ok = Object.entries(check).filter(([k]) => !k.startsWith('_')).every(([, v]) => v === true);
  const r = {
    task: name, mode: team ? 'team' : 'single', ok, check, seconds: Math.round(secs), modelCalls: stats.length, tokens,
    tps: genSecs ? +(tokens / genSecs).toFixed(2) : 0, avgContext: ctxs.length ? Math.round(ctxs.reduce((a, b) => a + b, 0) / ctxs.length) : 0,
    maxContext: Math.max(0, ...ctxs),
    // every model call in order: who made it, time to first token, prompt size, server prompt-read time (cache hits are fast)
    calls: stats.map((s) => ({ agent: s.agent || (team ? '?' : 'single'), ttftMs: s.ttftMs, promptTokens: s.promptTokens, promptMs: s.promptMs, ctxTokens: s.ctxTokens, evalTokens: s.evalTokens })),
    firstTurnTtft: firstTurns(stats),
    summary: String(done && done.summary || '').slice(0, 200), root,
  };
  console.log(JSON.stringify({ task: r.task, mode: r.mode, ok: r.ok, seconds: r.seconds, tps: r.tps, avgContext: r.avgContext, maxContext: r.maxContext, calls: r.modelCalls, check: r.check, firstTurnTtft: r.firstTurnTtft }));
  return r;
}

(async () => {
  const names = arg('--tasks', Object.keys(TASKS).join(',')).split(',');
  const results = [];
  for (let round = 0; round < ROUNDS; round++) {
    for (const name of names) {
      const order = (round % 2 === 0) ? [false, true] : [true, false]; // alternate who goes first (warm caches, background load)
      for (const team of order) results.push(Object.assign(await runOne(name, team), { round }));
    }
  }
  const agg = (mode) => {
    const rs = results.filter((r) => r.mode === mode);
    const sum = (k) => rs.reduce((n, r) => n + r[k], 0);
    const tokens = sum('tokens');
    return { runs: rs.length, solved: rs.filter((r) => r.ok).length, totalSeconds: sum('seconds'), avgSeconds: Math.round(sum('seconds') / rs.length),
      tps: +(tokens / rs.reduce((n, r) => n + (r.tps ? r.tokens / r.tps : 0), 0)).toFixed(2), avgContext: Math.round(sum('avgContext') / rs.length), maxContext: Math.max(...rs.map((r) => r.maxContext)) };
  };
  const summary = { date: new Date().toISOString(), model: require('../main/settings').get().chatModel, rounds: ROUNDS, single: agg('single'), team: agg('team') };
  fs.mkdirSync(path.dirname(OUT), { recursive: true });
  fs.writeFileSync(OUT, JSON.stringify({ summary, results }, null, 2));
  console.log('SUMMARY ' + JSON.stringify(summary));
})().catch((e) => { console.error(e); process.exit(1); });
