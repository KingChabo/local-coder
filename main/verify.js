'use strict';
// Evidence before a review: run the project's own checks and tests and hand the real output to the reviewer/fixer.
//   detectTests(root) -> { command, label, env? } | null       (package.json test / node --test / pytest / cargo / go)
//   gatherEvidence({ root, problems, touched, runTests, signal, tracker, godotFresh }) -> Evidence
//   Evidence = { checks: string[] /* "path:line: msg" errors in touched files */, tests: { command, label, code, passed, tail } | null,
//                ran: string[] /* what was run, for the UI */, clean: bool /* no check errors and tests did not fail */ }
// Tests run like a user pressing "test": project root, bash -lc, 120 s timeout, no display (never pops up a window),
// Python bytecode and pytest cache off, cargo builds outside the project. Files a test run changes are tracked like a shell command.
const fs = require('fs');
const os = require('os');
const path = require('path');
const { spawnSync } = require('child_process');
const T = require('./tools');
const gdlint = require('./gdlint');
const { formatForModel } = require('./problems');

const keyOf = (p) => `${p.path}|${p.message}`; // no line number: lines move when code is added above

/** Problems that this task introduced: drops problems known before it started (`pre` keys) and, for .gd files, the gdlint
 *  problems the file already had in its baseline (pre-existing bad InputMap actions must not make the model "fix" code
 *  the user did not ask about). */
function filterNew(list, { pre, baselines, root } = {}) {
  const old = new Set(pre || []);
  const byFile = new Map();
  return (list || []).filter((p) => {
    if (old.has(keyOf(p))) return false;
    if (p.source === 'gdlint' && baselines && root && p.path.endsWith('.gd')) {
      if (!byFile.has(p.path)) {
        const base = baselines.get(p.path);
        let msgs = new Set();
        if (typeof base === 'string') { try { msgs = new Set(gdlint.lintSource(root, p.path, base).map((x) => x.message)); } catch (_) { msgs = new Set(); } }
        byFile.set(p.path, msgs);
      }
      if (byFile.get(p.path).has(p.message)) return false;
    }
    return true;
  });
}

/** Formatted error lines ("path:line: msg") of NEW problems in the given files. */
function newErrorLines(problems, paths, { pre, baselines, root, max = 10 } = {}) {
  if (!problems) return [];
  const set = new Set(paths);
  const list = problems.list().filter((p) => set.has(p.path) && p.severity === 'error');
  return formatForModel(filterNew(list, { pre, baselines, root }), max);
}

const TEST_TIMEOUT_MS = 120000;
const TAIL_CHARS = 1800;
const SKIP = new Set(['.git', 'node_modules', '.venv', 'venv', 'env', '__pycache__', '.godot', 'target', 'build', 'dist', '.localcoder', '.pytest_cache']);

function findFiles(root, re, depth = 3, rel = '', out = []) {
  if (out.length > 20 || depth < 0) return out;
  let ents;
  try { ents = fs.readdirSync(path.join(root, rel), { withFileTypes: true }); } catch (_) { return out; }
  for (const e of ents) {
    const r = rel ? `${rel}/${e.name}` : e.name;
    if (e.isDirectory()) { if (!SKIP.has(e.name) && !e.name.startsWith('.')) findFiles(root, re, depth - 1, r, out); }
    else if (re.test(e.name)) out.push(r);
  }
  return out;
}

let pytestOk = null;
function hasPytest() {
  if (pytestOk === null) {
    try { pytestOk = spawnSync('python3', ['-c', 'import pytest'], { timeout: 10000 }).status === 0; } catch (_) { pytestOk = false; }
  }
  return pytestOk;
}
function onPath(bin) {
  for (const d of String(process.env.PATH || '').split(path.delimiter).concat([path.join(os.homedir(), '.cargo', 'bin'), '/usr/local/go/bin'])) {
    try { fs.accessSync(path.join(d, bin), fs.constants.X_OK); return true; } catch (_) { /* next */ }
  }
  return false;
}

/** The project's test command, or null. First match wins: npm test → node --test → pytest/unittest → cargo test → go test. */
function detectTests(root) {
  if (!root) return null;
  const pkgPath = path.join(root, 'package.json');
  if (fs.existsSync(pkgPath)) {
    try {
      const pkg = JSON.parse(fs.readFileSync(pkgPath, 'utf8'));
      const t = pkg && pkg.scripts && pkg.scripts.test;
      if (t && !/no test specified/.test(t)) return { command: 'npm test --silent', label: 'npm test' };
    } catch (_) { /* broken package.json: the checker reports it */ }
  }
  if (findFiles(root, /\.test\.(c|m)?js$|^test.*\.(c|m)?js$/).some((f) => /(^|\/)(test|tests)\/|\.test\.(c|m)?js$/.test(f))) return { command: 'node --test', label: 'node --test' };
  const py = findFiles(root, /^test_.*\.py$|^.*_test\.py$/);
  if (py.length) {
    return hasPytest()
      ? { command: 'python3 -m pytest -q -x -p no:cacheprovider', label: 'pytest' }
      : { command: 'python3 -m unittest discover -q', label: 'unittest' };
  }
  if (fs.existsSync(path.join(root, 'Cargo.toml')) && onPath('cargo')) return { command: 'cargo test --offline -q', label: 'cargo test', cargo: true };
  if (fs.existsSync(path.join(root, 'go.mod')) && onPath('go')) return { command: 'go test ./...', label: 'go test' };
  return null;
}

function tail(s, n = TAIL_CHARS) {
  s = String(s || '').trim();
  return s.length > n ? '...\n' + s.slice(-n) : s;
}

/** Run checks + tests for the files a task changed. Never throws. */
async function gatherEvidence({ root, problems, touched, runTests = true, signal, tracker, godotFresh = false, pre, pageCheck } = {}) {
  const ev = { checks: [], tests: null, ran: [], clean: true, pages: [] };
  const files = [...(touched || [])];
  if (problems && files.length) {
    try {
      const checkable = files.filter((f) => !(godotFresh && f.endsWith('.gd')));
      if (typeof problems.lint === 'function') problems.lint(files);
      if (checkable.length) await problems.check(checkable);
      const godotish = files.some((f) => /\.(tscn|tres)$|(^|\/)project\.godot$/.test(f));
      const projFiles = typeof problems.godotProjectFiles === 'function' ? problems.godotProjectFiles(files) : [];
      if (godotish && !godotFresh && projFiles.length) await problems.check(projFiles);
      // main-scene problems live on project.godot even when the task did not touch it
      ev.checks = newErrorLines(problems, [...new Set([...files, ...projFiles])], { pre, baselines: tracker && tracker.baselines, root });
      ev.ran.push(files.some((f) => f.endsWith('.gd')) || godotish ? 'checks + Godot run' : 'checks');
    } catch (_) { /* a failed checker is not a verdict */ }
  }
  // web pages: open them like a user would (JS errors, game that ends by itself) - static checks cannot see that
  if (pageCheck && !(signal && signal.aborted)) {
    for (const f of files.filter((x) => /\.html?$/.test(x) && fs.existsSync(path.join(root, x))).slice(0, 2)) {
      try {
        const r = await pageCheck.check(root, f, { signal });
        if (r.failed) continue;
        ev.pages.push(r.text);
        for (const e of r.errors || []) ev.checks.push(`${f}: JavaScript error when the page runs: ${e}`);
        if (r.endsByItself) ev.checks.push(`${f}: the game shows "game over" within 1.5 s of starting without any player input (game loop runs every frame instead of on a timer, or collision/start position is wrong)`);
      } catch (_) { /* no verdict */ }
    }
    if (ev.pages.length) ev.ran.push('page check');
  }
  if (signal && signal.aborted) return ev;
  const t = runTests ? detectTests(root) : null;
  if (t) {
    let snap = null;
    try { snap = tracker && tracker.snapshotProject ? tracker.snapshotProject() : null; } catch (_) { snap = null; }
    const env = ['PYTHONDONTWRITEBYTECODE=1', 'DISPLAY=', 'WAYLAND_DISPLAY='];
    if (t.cargo) env.push(`CARGO_TARGET_DIR=${path.join(os.tmpdir(), 'lc-verify-cargo')}`);
    // -u NODE_TEST_CONTEXT: a node --test inside another node --test run would report to the outer runner and always exit 0
    const res = await T.runCommand(root, `env -u NODE_TEST_CONTEXT ${env.join(' ')} ${t.command}`, { signal, timeoutMs: TEST_TIMEOUT_MS });
    if (snap) { try { tracker.recordExternalChanges(snap); } catch (_) { /* best effort */ } }
    ev.tests = { command: t.command, label: t.label, code: res.code, passed: res.code === 0 && !res.timedOut, tail: tail(res.text), timedOut: !!res.timedOut };
    ev.ran.push(t.label);
  }
  ev.clean = !ev.checks.length && !(ev.tests && !ev.tests.passed);
  return ev;
}

/** Evidence as text for the reviewer / fixer prompt. */
function evidenceText(ev) {
  if (!ev) return '';
  const parts = [];
  if (ev.checks.length) parts.push(`Checker errors in the changed files:\n${ev.checks.join('\n')}`);
  else if (ev.ran.length && ev.ran[0].startsWith('checks')) parts.push('Checker: no errors in the changed files.');
  if (ev.pages && ev.pages.length) parts.push(ev.pages.join('\n'));
  if (ev.tests) parts.push(`Tests (${ev.tests.command}): ${ev.tests.passed ? 'PASSED' : ev.tests.timedOut ? 'TIMED OUT' : `FAILED (exit code ${ev.tests.code})`}\n${ev.tests.passed ? tail(ev.tests.tail, 300) : ev.tests.tail}`);
  return parts.join('\n\n');
}

/** One short line for the UI. */
function evidenceSummary(ev) {
  const bits = [];
  if (ev.ran.some((r) => r.startsWith('checks'))) bits.push(ev.checks.length ? `${ev.checks.length} checker error${ev.checks.length === 1 ? '' : 's'}` : 'checks clean');
  if (ev.tests) bits.push(`${ev.tests.label} ${ev.tests.passed ? 'passed' : ev.tests.timedOut ? 'timed out' : 'failed'}`);
  return bits.join(', ') || 'nothing to run';
}

module.exports = { detectTests, gatherEvidence, evidenceText, evidenceSummary, filterNew, newErrorLines, problemKey: keyOf, TEST_TIMEOUT_MS };
