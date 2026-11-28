'use strict';
const test = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { createRunner } = require('../main/runner');
const { createTerminals } = require('../main/terminal');

function proj(files = {}) {
  const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'lc-run-t-')));
  for (const [p, c] of Object.entries(files)) {
    fs.mkdirSync(path.dirname(path.join(root, p)), { recursive: true });
    fs.writeFileSync(path.join(root, p), c);
  }
  return root;
}
/** Fake bin dir containing the given (empty, executable) tools. */
function bins(names) {
  const d = fs.mkdtempSync(path.join(os.tmpdir(), 'lc-bin-'));
  for (const n of names) fs.writeFileSync(path.join(d, n), '#!/bin/sh\n', { mode: 0o755 });
  return d;
}
const ALL = ['python3', 'node', 'npm', 'npx', 'deno', 'cargo', 'rustc', 'go', 'gcc', 'g++', 'make', 'cmake', 'java', 'javac', 'bash', 'xdg-open', 'godot', 'perl', 'mvn', 'gradle', 'dotnet'];
function runnerFor(root, { tools = ALL, settings = {}, terminals, send } = {}) {
  return createRunner({ getRoot: () => root, settings: { get: () => settings }, terminals, send, pathDirs: [bins(tools)] });
}
const ids = (plans) => plans.map((p) => p.id);

test('detect: no project -> []', async () => {
  const r = createRunner({ getRoot: () => null, settings: { get: () => ({}) }, pathDirs: [] });
  assert.deepStrictEqual(await r.detect(), []);
});

test('detect: godot project uses godotPath, is gui', async () => {
  const root = proj({ 'project.godot': 'config_version=5\n' });
  const gp = path.join(bins(['godot']), 'godot');
  const r = runnerFor(root, { tools: [], settings: { godotPath: gp } });
  const [p] = await r.detect();
  assert.strictEqual(p.id, 'project:godot');
  assert.strictEqual(p.available, true);
  assert.strictEqual(p.gui, true);
  assert.strictEqual(p.kind, 'project');
  assert.match(p.command, new RegExp(gp.replace(/[/.]/g, '\\$&') + `' --path '\\.'`));
});

test('detect: godot missing -> unavailable with hint', async () => {
  const root = proj({ 'project.godot': 'x' });
  const [p] = await runnerFor(root, { tools: [] }).detect();
  assert.strictEqual(p.available, false);
  assert.strictEqual(p.missing, 'godot');
  assert.match(p.installHint, /godotengine/);
});

test('detect: package.json dev + start scripts, vite hint; main fallback', async () => {
  const root = proj({ 'package.json': JSON.stringify({ scripts: { dev: 'vite', start: 'node x.js', test: 't' }, devDependencies: { vite: '1' } }) });
  const plans = await runnerFor(root).detect();
  assert.deepStrictEqual(ids(plans), ['project:npm-dev', 'project:npm-start']);
  assert.strictEqual(plans[0].command, 'npm run dev');
  assert.match(plans[0].label, /web dev server/);
  const root2 = proj({ 'package.json': JSON.stringify({ main: 'srv.js', scripts: { test: 'x' } }), 'srv.js': '' });
  assert.deepStrictEqual((await runnerFor(root2).detect()).map((p) => p.command), ["node 'srv.js'"]);
});

test('detect: Cargo.toml, go.mod', async () => {
  assert.strictEqual((await runnerFor(proj({ 'Cargo.toml': '[package]' })).detect())[0].command, 'cargo run');
  assert.strictEqual((await runnerFor(proj({ 'go.mod': 'module x' })).detect())[0].command, 'go run .');
});

test('detect: Makefile with and without run target', async () => {
  assert.strictEqual((await runnerFor(proj({ Makefile: 'run:\n\techo hi\n' })).detect())[0].command, 'make run');
  assert.strictEqual((await runnerFor(proj({ Makefile: 'all:\n\techo hi\n' })).detect())[0].command, 'make');
});

test('detect: CMake builds into tmp, not the project, and runs the executable', async () => {
  const root = proj({ 'CMakeLists.txt': 'cmake_minimum_required(VERSION 3.10)\nproject(x)\nadd_executable(demo main.cpp)\n' });
  const [p] = await runnerFor(root).detect();
  assert.strictEqual(p.id, 'project:cmake');
  assert.ok(p.command.includes(path.join(os.tmpdir(), 'lc-run')), p.command);
  assert.ok(!p.command.includes(root + '/build'));
  assert.match(p.command, /demo'$/);
});

test('detect: python main.py, and .venv python wins', async () => {
  const root = proj({ 'main.py': 'print(1)\n', 'requirements.txt': '' });
  let [p] = await runnerFor(root).detect();
  assert.strictEqual(p.id, 'project:python');
  assert.strictEqual(p.command, "python3 'main.py'");
  fs.mkdirSync(path.join(root, '.venv/bin'), { recursive: true });
  fs.writeFileSync(path.join(root, '.venv/bin/python'), '#!/bin/sh\n', { mode: 0o755 });
  [p] = await runnerFor(root).detect();
  assert.ok(p.command.startsWith(`'${root}/.venv/bin/python'`), p.command);
});

test('detect: index.html is served over http and opened with xdg-open', async () => {
  const root = proj({ 'index.html': '<h1>x</h1>' });
  const [p] = await runnerFor(root).detect();
  assert.strictEqual(p.id, 'project:static');
  assert.strictEqual(p.gui, true);
  assert.match(p.command, /python3 -m http\.server \d+ --bind 127\.0\.0\.1/);
  assert.match(p.command, /xdg-open 'http:\/\/127\.0\.0\.1:\d+\/'/);
});

test('detect: pom/gradle/dotnet', async () => {
  assert.strictEqual((await runnerFor(proj({ 'pom.xml': '' })).detect())[0].id, 'project:maven');
  assert.strictEqual((await runnerFor(proj({ 'build.gradle': '' })).detect())[0].id, 'project:gradle');
  assert.strictEqual((await runnerFor(proj({ 'App.csproj': '' })).detect())[0].command, 'dotnet run');
});

test('detect: single entry file at the root becomes the project plan', async () => {
  const root = proj({ 'main.c': 'int main(){return 0;}' });
  const [p] = await runnerFor(root).detect();
  assert.strictEqual(p.id, 'project:entry');
  assert.strictEqual(p.kind, 'project');
  assert.match(p.command, /gcc/);
});

test('detect: file level for many extensions', async () => {
  const root = proj({});
  const r = runnerFor(root, { tools: ALL });
  const want = {
    'a.py': /python3 'a\.py'/, 'a.js': /node 'a\.js'/, 'a.mjs': /node/, 'a.ts': /deno run -A 'a\.ts'/, 'a.sh': /bash 'a\.sh'/,
    'a.c': /gcc -O2 -o .* 'a\.c' -lm && /, 'a.cpp': /g\+\+ -std=c\+\+20/, 'a.rs': /rustc -O -o/, 'a.go': /go run 'a\.go'/,
    'a.java': /java 'a\.java'/, 'a.pl': /perl 'a\.pl'/, 'sub/x.py': /python3 'sub\/x\.py'/,
  };
  for (const [f, re] of Object.entries(want)) {
    const plans = await r.detect(f);
    const fp = plans.find((p) => p.kind === 'file');
    assert.ok(fp, f);
    assert.strictEqual(fp.id, 'file:' + f);
    assert.match(fp.command, re, f);
    assert.strictEqual(fp.available, true, f);
  }
  // compiled languages build into tmp, never next to the source
  const c = (await r.detect('a.c')).find((p) => p.kind === 'file');
  assert.ok(c.command.includes(path.join(os.tmpdir(), 'lc-run')));
  // html: served + opened
  const h = (await r.detect('page.html')).find((p) => p.kind === 'file');
  assert.match(h.command, /http\.server/);
  assert.strictEqual(h.gui, true);
  // unknown extension: nothing
  assert.deepStrictEqual(await r.detect('notes.txt'), []);
});

test('detect: file level for languages that are not installed carries missing + installHint', async () => {
  const r = runnerFor(proj({}), { tools: ['bash'] });
  for (const [f, bin, hint] of [['a.rb', 'ruby', /apt install ruby/], ['a.php', 'php', /php/], ['a.lua', 'lua', /lua/], ['a.cs', 'dotnet-script', /dotnet/], ['a.kt', 'kotlinc', /kotlin/], ['a.zig', 'zig', /zig/], ['a.hs', 'runghc', /ghc/], ['a.r', 'Rscript', /r-base/], ['a.jl', 'julia', /julia/], ['a.rs', 'rustc', /rustup/], ['a.dart', 'dart', /dart/]]) {
    const p = (await r.detect(f)).find((x) => x.kind === 'file');
    assert.strictEqual(p.available, false, f);
    assert.strictEqual(p.missing, bin, f);
    assert.match(p.installHint, hint, f);
  }
});

test('detect: saved project command has top priority; set/clear persists in .localcoder/run.json', async () => {
  const root = proj({ 'main.py': 'print(1)', 'Cargo.toml': '[package]' });
  const r = runnerFor(root);
  r.setProjectCommand('  ./start.sh --fast ');
  assert.deepStrictEqual(JSON.parse(fs.readFileSync(path.join(root, '.localcoder/run.json'), 'utf8')), { command: './start.sh --fast' });
  const plans = await r.detect();
  assert.strictEqual(plans[0].id, 'saved');
  assert.strictEqual(plans[0].command, './start.sh --fast');
  assert.ok(plans.length >= 2, 'other candidates are still returned');
  // a new runner (new session) still sees it
  assert.strictEqual((await runnerFor(root).detect())[0].id, 'saved');
  r.setProjectCommand(null);
  assert.ok(!fs.existsSync(path.join(root, '.localcoder/run.json')));
  assert.notStrictEqual((await r.detect())[0].id, 'saved');
});

test('detect: unavailable toolchain -> available:false, missing, installHint; "runnable" skips it', async () => {
  const root = proj({ 'Cargo.toml': '[package]' });
  const [p] = await runnerFor(root, { tools: ['bash'] }).detect();
  assert.strictEqual(p.available, false);
  assert.strictEqual(p.missing, 'cargo');
  assert.match(p.installHint, /rustup/);
  await assert.rejects(runnerFor(root, { tools: ['bash'] }).run('project:cargo'), /cargo is not installed/);
});

test('detect: file plan comes after project plans and godot .gd maps to the project', async () => {
  const root = proj({ 'project.godot': 'x', 'scripts/p.gd': 'extends Node' });
  const plans = await runnerFor(root, { tools: ALL, settings: { godotPath: path.join(bins(['godot']), 'godot') } }).detect('scripts/p.gd');
  assert.deepStrictEqual(ids(plans), ['project:godot', 'file:scripts/p.gd']);
  assert.strictEqual(plans[1].kind, 'file');
});

// ---- real runs through node-pty (works headless)

function realSetup(root) {
  const events = [];
  const data = new Map();
  const send = (ch, ...a) => {
    if (ch === 'run:event') events.push(a[0]);
    if (ch === 'term:data') data.set(a[0], (data.get(a[0]) || '') + a[1]);
  };
  const terminals = createTerminals({ send, getRoot: () => root });
  const runner = createRunner({ getRoot: () => root, settings: { get: () => ({}) }, terminals, send });
  return { runner, terminals, events, data };
}
const waitFor = async (fn, ms = 20000) => { const t = Date.now(); while (!fn()) { if (Date.now() - t > ms) throw new Error('timeout'); await new Promise((r) => setTimeout(r, 25)); } };

test('RUN python: output, exit code 0, events, terminal data', async () => {
  const root = proj({ 'hello.py': 'print("hello from lc")\n' });
  const { runner, terminals, events, data } = realSetup(root);
  const { runId, termId } = await runner.run('file:hello.py');
  await waitFor(() => events.some((e) => e.type === 'exited'));
  const [started, exited] = events;
  assert.deepStrictEqual([started.type, started.runId, started.termId, started.label], ['started', runId, termId, 'python3 hello.py']);
  assert.strictEqual(started.title, '▶ python3 hello.py');
  assert.deepStrictEqual([exited.type, exited.code, exited.termId], ['exited', 0, termId]);
  assert.match(data.get(termId), /hello from lc/);
  assert.match(data.get(termId), /exited with code 0/);
  assert.match(terminals.backlog(termId), /hello from lc/);
  assert.deepStrictEqual(runner.list().map((r) => [r.state, r.code]), [['exited', 0]]);
});

test('RUN C: compiled into tmp (project stays clean), non-zero exit code captured', async (t) => {
  const { execSync } = require('child_process');
  try { execSync('gcc --version', { stdio: 'ignore' }); } catch (_) { t.skip('gcc missing'); return; }
  const root = proj({ 'prog.c': '#include <stdio.h>\nint main(void){ puts("c says hi"); return 7; }\n' });
  const { runner, events, data } = realSetup(root);
  const { termId } = await runner.run('file:prog.c');
  await waitFor(() => events.some((e) => e.type === 'exited'));
  assert.strictEqual(events.find((e) => e.type === 'exited').code, 7);
  assert.match(data.get(termId), /c says hi/);
  assert.deepStrictEqual(fs.readdirSync(root), ['prog.c'], 'no build artifacts in the project');
});

test('RUN: custom command, stop kills the whole process group', async () => {
  const root = proj({});
  const { runner, events, data } = realSetup(root);
  const marker = path.join(root, 'child.pid');
  const { runId, termId } = await runner.run({ command: `sh -c 'echo $$ > child.pid; sleep 300' & wait` });
  await waitFor(() => fs.existsSync(marker) && fs.readFileSync(marker, 'utf8').trim());
  const childPid = Number(fs.readFileSync(marker, 'utf8'));
  process.kill(childPid, 0); // alive
  assert.strictEqual(runner.stop(runId), true);
  await waitFor(() => events.some((e) => e.type === 'exited'));
  await waitFor(() => { try { process.kill(childPid, 0); return false; } catch (_) { return true; } }, 8000);
  assert.strictEqual(events.find((e) => e.type === 'exited').stopped, true);
  assert.match(data.get(termId), /process stopped/);
  assert.strictEqual(runner.stop(runId), false, 'already exited');
});

test('RUN: rejects cwd outside the project and empty commands', async () => {
  const root = proj({});
  const { runner } = realSetup(root);
  await assert.rejects(runner.run({ command: 'true', cwd: '..' }), /inside the project/);
  await assert.rejects(runner.run({ command: '  ' }), /Empty/);
  await assert.rejects(runner.run('project:nope'), /Unknown run plan/);
});

test('RUN: static html server answers on its port', async () => {
  const root = proj({ 'index.html': '<h1>hello-static</h1>' });
  const { runner } = realSetup(root);
  const [plan] = await runner.detect();
  const port = /http\.server (\d+)/.exec(plan.command)[1];
  // same server, without xdg-open so no browser opens during tests
  const { runId } = await runner.run({ command: `python3 -m http.server ${port} --bind 127.0.0.1` });
  let body = '';
  for (let i = 0; i < 80 && !body; i++) {
    body = await new Promise((res) => require('http').get(`http://127.0.0.1:${port}/`, (r) => { let b = ''; r.on('data', (d) => { b += d; }); r.on('end', () => res(b)); }).on('error', () => res('')));
    if (!body) await new Promise((r) => setTimeout(r, 100));
  }
  assert.match(body, /hello-static/);
  runner.stop(runId);
});
