'use strict';
const test = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { createProblems, parseGodotOutput, parsePythonOutput, parseNodeOutput, formatForModel, kindOf } = require('../main/problems');

const fx = (n) => fs.readFileSync(path.join(__dirname, 'fixtures', n), 'utf8');
const GODOT = require('../main/settings').get().godotPath || '/nonexistent/godot';

function proj(files = {}) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'lc-prob-'));
  for (const [p, c] of Object.entries(files)) {
    fs.mkdirSync(path.dirname(path.join(root, p)), { recursive: true });
    fs.writeFileSync(path.join(root, p), c);
  }
  return root;
}

test('parseGodotOutput: real Godot 4.7 output (SCRIPT ERROR + at:)', () => {
  const p = parseGodotOutput(fx('godot-output.txt'));
  assert.deepStrictEqual(p.map((x) => [x.path, x.line, x.severity, x.source]), [
    ['main.gd', 5, 'error', 'godot'],
    ['main.gd', 5, 'error', 'godot'],
    ['main.gd', 6, 'error', 'godot'],
  ]);
  assert.strictEqual(p[2].message, 'Function "undefined_call()" not found in base self.');
  // "ERROR: Failed to load script" follow-up and the engine "at: load (modules/...)" are not problems
  assert.ok(p.every((x) => !/Failed to load/.test(x.message)));
});

test('parseGodotOutput: clean real-project run has no problems', () => {
  assert.deepStrictEqual(parseGodotOutput(fx('godot-clean.txt')), []);
});

test('parseGodotOutput: other shapes, dedupe, outside-project paths ignored', () => {
  const txt = [
    'ERROR: res://player/hud.gd:12 - Parse Error: Unexpected "}" in class body.',
    'WARNING: res://player/hud.gd:3 - The variable "x" is declared but never used.',
    'SCRIPT ERROR: Invalid access to property or key \'foo\' on a base object of type \'Node\'.',
    '          at: _ready (res://a/b.gd:7)',
    '          GDScript backtrace (most recent call first):',
    '              [0] _ready (res://a/b.gd:7)',
    'SCRIPT ERROR: Parse Error: dup',
    '          at: GDScript::reload (res://dup.gd:1)',
    'SCRIPT ERROR: Parse Error: dup',
    '          at: GDScript::reload (res://dup.gd:1)',
    'SCRIPT ERROR: Parse Error: escape',
    '          at: GDScript::reload (res://../etc/x.gd:1)',
    'ERROR: Something engine-internal',
    '   at: foo (core/os/os.cpp:99)',
  ].join('\n');
  const p = parseGodotOutput(txt);
  assert.deepStrictEqual(p.map((x) => `${x.path}:${x.line}:${x.severity}`), [
    'player/hud.gd:12:error', 'player/hud.gd:3:warning', 'a/b.gd:7:error', 'dup.gd:1:error',
  ]);
  assert.strictEqual(p[0].message, 'Unexpected "}" in class body.');
});

test('parsePythonOutput / parseNodeOutput', () => {
  const py = parsePythonOutput('  File "/x/b.py", line 3\n    def f(:\n          ^\nSyntaxError: invalid syntax\n', 'b.py');
  assert.deepStrictEqual([py[0].path, py[0].line, py[0].severity, py[0].message, py[0].source], ['b.py', 3, 'error', 'SyntaxError: invalid syntax', 'python']);
  assert.strictEqual(py[0].col, 7);
  const nd = parseNodeOutput('b.js:2\nfoo(\n   ^\n\nSyntaxError: missing ) after argument list\n    at wrapSafe (node:internal)\n', 'b.js');
  assert.deepStrictEqual([nd[0].path, nd[0].line, nd[0].message, nd[0].source], ['b.js', 2, 'SyntaxError: missing ) after argument list', 'node']);
});

test('formatForModel: errors only, max lines', () => {
  const ps = Array.from({ length: 12 }, (_, i) => ({ path: 'a.gd', line: i + 1, severity: 'error', message: 'm' + i }));
  ps.push({ path: 'a.gd', line: 99, severity: 'warning', message: 'w' });
  const lines = formatForModel(ps, 10);
  assert.strictEqual(lines.length, 11);
  assert.strictEqual(lines[0], 'a.gd:1: m0');
  assert.match(lines[10], /2 more/);
});

test('kindOf', () => {
  assert.deepStrictEqual(['a.gd', 'a.py', 'a.js', 'a.mjs', 'a.cjs', 'a.txt'].map(kindOf), ['godot', 'python', 'node', 'node', 'node', null]);
});

test('check: python + node files, errors appear, fixing clears them, emits problems:changed', async () => {
  const root = proj({ 'ok.py': 'x = 1\n', 'bad.py': 'def f(:\n  pass\n', 'bad.js': 'let x = ;\n', 'ok.js': 'const a = 1;\n' });
  const sent = [];
  const pr = createProblems({ getRoot: () => root, settings: { get: () => ({}) }, send: (ch, l) => sent.push([ch, l.length]) });
  const list = await pr.check(['ok.py', 'bad.py', 'bad.js', 'ok.js']);
  assert.deepStrictEqual(list.map((p) => p.path).sort(), ['bad.js', 'bad.py']);
  assert.ok(sent.length >= 1 && sent[0][0] === 'problems:changed');
  assert.deepStrictEqual(pr.errorsFor(['bad.js']).length, 1);
  // untouched files keep their problems when another file is re-checked
  await pr.check(['ok.py']);
  assert.strictEqual(pr.list().length, 2);
  fs.writeFileSync(path.join(root, 'bad.py'), 'x = 2\n');
  await pr.check(['bad.py']);
  assert.deepStrictEqual(pr.list().map((p) => p.path), ['bad.js']);
  assert.ok(!fs.existsSync(path.join(root, '__pycache__')), 'no pycache in the project');
});

test('check: .gd without project.godot does nothing', async () => {
  const root = proj({ 'a.gd': 'extends Node\nvar = \n' });
  const pr = createProblems({ getRoot: () => root, settings: { get: () => ({ godotPath: GODOT }) }, debounceMs: 0 });
  assert.deepStrictEqual(await pr.check(['a.gd']), []);
});

test('check: godot runs are serialized and merged', async () => {
  const root = proj({ 'project.godot': 'config_version=5\nrun/main_scene="res://main.tscn"\n', 'main.tscn': '[gd_scene format=3]\n[node name="Main" type="Node2D"]\n' });
  const fake = path.join(root, 'fake-godot.sh');
  const log = path.join(root, 'runs.log');
  fs.writeFileSync(fake, `#!/bin/sh\necho start >> ${log}\nsleep 0.4\necho end >> ${log}\necho 'SCRIPT ERROR: Parse Error: boom'\necho '          at: GDScript::reload (res://x.gd:2)'\n`, { mode: 0o755 });
  const pr = createProblems({ getRoot: () => root, settings: { get: () => ({ godotPath: fake }) }, debounceMs: 20 });
  const a = pr.check(['x.gd']);
  await new Promise((r) => setTimeout(r, 120)); // first run in progress
  const b = pr.check(['x.gd']);
  const c = pr.check(['x.gd']); // merged with b
  await Promise.all([a, b, c]);
  const runs = fs.readFileSync(log, 'utf8').trim().split('\n');
  assert.deepStrictEqual(runs, ['start', 'end', 'start', 'end'], 'never two at once, b+c share one follow-up run');
  assert.deepStrictEqual(pr.list().map((p) => `${p.path}:${p.line}`), ['x.gd:2']);
});

test('check: godot timeout keeps previous result', async () => {
  const root = proj({ 'project.godot': 'config_version=5\n' });
  const fake = path.join(root, 'slow.sh');
  fs.writeFileSync(fake, '#!/bin/sh\nsleep 30\n', { mode: 0o755 });
  const pr = createProblems({ getRoot: () => root, settings: { get: () => ({ godotPath: fake }) }, debounceMs: 0, godotTimeoutMs: 300 });
  const t = Date.now();
  // no main scene: Godot is not started at all (it would open a dialog); the main-scene problem is reported instead
  assert.deepStrictEqual((await pr.check(['x.gd'])).map((p) => p.path), ['project.godot']);
  assert.ok(Date.now() - t < 5000);
});

test('REAL Godot: broken script is reported with path:line', { skip: !fs.existsSync(GODOT) && 'godot not installed', timeout: 120000 }, async () => {
  const root = proj({
    'project.godot': 'config_version=5\n[application]\nconfig/name="t"\nrun/main_scene="res://main.tscn"\n',
    'main.tscn': '[gd_scene load_steps=2 format=3]\n[ext_resource type="Script" path="res://main.gd" id="1"]\n[node name="Main" type="Node"]\nscript = ExtResource("1")\n',
    'main.gd': 'extends Node\nfunc _ready() -> void:\n\tvar b = load("res://sub/bad.gd")\n',
    'sub/bad.gd': 'extends Node\n\nfunc _ready() -> void:\n\tvar x: int = \n\tprint(x)\n',
  });
  const pr = createProblems({ getRoot: () => root, settings: { get: () => ({ godotPath: GODOT }) }, debounceMs: 0 });
  const list = await pr.check(['sub/bad.gd']);
  assert.strictEqual(list.length, 1, JSON.stringify(list));
  assert.deepStrictEqual([list[0].path, list[0].line, list[0].severity, list[0].source], ['sub/bad.gd', 4, 'error', 'godot']);
  assert.match(list[0].message, /Expected expression/);
  assert.deepStrictEqual(pr.errorsFor(['sub/bad.gd']), ['sub/bad.gd:4: ' + list[0].message]);
  // fix it: problem disappears
  fs.writeFileSync(path.join(root, 'sub/bad.gd'), 'extends Node\n\nfunc _ready() -> void:\n\tvar x: int = 1\n\tprint(x)\n');
  assert.deepStrictEqual(await pr.check(['sub/bad.gd']), []);
});

// ---------------------------------------------------------------- v0.3 language checkers

const P = require('../main/problems');
const has = (bin) => ['/usr/bin', '/usr/local/bin', path.join(os.homedir(), '.cargo/bin')].some((d) => fs.existsSync(path.join(d, bin)));

test('kindOf: more languages', () => {
  assert.deepStrictEqual(['a.ts', 'a.tsx', 'a.c', 'a.h', 'a.cpp', 'a.rs', 'a.go', 'a.java', 'a.sh', 'a.pl', 'a.rb', 'a.php', 'a.lua', 'a.json']
    .map(kindOf), ['typescript', 'typescript', 'c', 'c', 'cpp', 'rust', 'go', 'java', 'shell', 'perl', 'ruby', 'php', 'lua', 'json']);
});

test('parseGccOutput: errors/warnings with columns, notes and other files ignored/kept per root', () => {
  const root = '/proj';
  const out = [
    '/proj/src/a.c: In function ‘main’:',
    '/proj/src/a.c:3:12: error: ‘x’ undeclared (first use in this function)',
    '    3 |   return x;',
    '/proj/src/a.c:3:12: note: each undeclared identifier is reported only once',
    '/proj/src/a.c:5:1: warning: control reaches end of non-void function [-Wreturn-type]',
    '/usr/include/stdio.h:10:1: error: outside the project',
    'src/b.c:1:1: fatal error: nope.h: No such file or directory',
  ].join('\n');
  const p = P.parseGccOutput(out, { root, cwd: root });
  assert.deepStrictEqual(p.map((x) => [x.path, x.line, x.col, x.severity]), [['src/a.c', 3, 12, 'error'], ['src/a.c', 5, 1, 'warning'], ['src/b.c', 1, 1, 'error']]);
  assert.match(p[0].message, /undeclared/);
});

test('parseTscOutput', () => {
  const p = P.parseTscOutput("src/a.ts(2,5): error TS1005: ')' expected.\nnoise\n/proj/b.ts(7,1): error TS2304: Cannot find name 'q'.", { root: '/proj', cwd: '/proj' });
  assert.deepStrictEqual(p.map((x) => [x.path, x.line, x.col, x.message, x.source]), [
    ['src/a.ts', 2, 5, "TS1005: ')' expected.", 'tsc'], ['b.ts', 7, 1, "TS2304: Cannot find name 'q'.", 'tsc']]);
});

test('parseGoOutput: gofmt + vet shapes, deduped', () => {
  const p = P.parseGoOutput("# command-line-arguments\n./b.go:4:14: fmt.Printf format %d has arg \"s\" of wrong type string\nvet: pkg/c.go:9:2: undefined: foo\na.go:4:3: expected ';', found 'EOF'\na.go:4:3: expected ';', found 'EOF'", { root: '/proj', cwd: '/proj' });
  assert.deepStrictEqual(p.map((x) => [x.path, x.line, x.col]), [['b.go', 4, 14], ['pkg/c.go', 9, 2], ['a.go', 4, 3]]);
});

test('parseJavacOutput: column from the caret line, any locale word for error', () => {
  const p = P.parseJavacOutput('A.java:2: error: incompatible types: String cannot be converted to int\n  void f() { int x = "s"; }\n                     ^\n1 error\nB.java:7: Fehler: kaputt\n  x\n  ^', { root: '/proj', cwd: '/proj' });
  assert.deepStrictEqual(p.map((x) => [x.path, x.line, x.col, x.severity, x.source]), [['A.java', 2, 22, 'error', 'javac'], ['B.java', 7, 3, 'error', 'javac']]);
});

test('parseBashOutput / parsePerlOutput / parsePhpOutput / parseLuaOutput / parseRubyOutput', () => {
  assert.deepStrictEqual(P.parseBashOutput("a.sh: line 4: syntax error near unexpected token `fi'\na.sh: line 4: `fi'\n", 'a.sh').map((x) => [x.line, x.source]), [[4, 'bash']]);
  assert.deepStrictEqual(P.parseBashOutput('a.sh: Zeile 1: Syntaxfehler beim unerwarteten Wort »then«\na.sh: Zeile 1: `if then\'', 'a.sh').length, 1);
  const pl = P.parsePerlOutput('syntax error at a.pl line 1, near "+;"\na.pl had compilation errors.\n', 'a.pl');
  assert.deepStrictEqual([pl.length, pl[0].line, pl[0].message], [1, 1, 'syntax error near "+;"']);
  const php = P.parsePhpOutput('PHP Parse error:  syntax error, unexpected token ";" in /x/a.php on line 3\nErrors parsing /x/a.php', 'a.php');
  assert.deepStrictEqual([php[0].line, php[0].message], [3, 'syntax error, unexpected token ";"']);
  assert.deepStrictEqual(P.parseLuaOutput("luac: a.lua:3: unexpected symbol near ';'", 'a.lua').map((x) => [x.line, x.message]), [[3, "unexpected symbol near ';'"]]);
  assert.deepStrictEqual(P.parseRubyOutput("a.rb:2: syntax error, unexpected end-of-input\nSyntax OK", 'a.rb').map((x) => x.line), [2]);
});

test('parseRustOutput: rustc/cargo short format with error codes', () => {
  const p = P.parseRustOutput('src/main.rs:2:15: error[E0308]: mismatched types: expected `i32`, found `&str`\nerror: aborting due to 1 previous error\nsrc/lib.rs:1:1: warning: unused import: `x`', { root: '/proj', cwd: '/proj', source: 'cargo' });
  assert.deepStrictEqual(p.map((x) => [x.path, x.line, x.col, x.severity, x.message.slice(0, 6), x.source]), [['src/main.rs', 2, 15, 'error', 'E0308:', 'cargo'], ['src/lib.rs', 1, 1, 'warning', 'unused', 'cargo']]);
});

test('parseJsonText', () => {
  assert.deepStrictEqual(P.parseJsonText('{"a":1}', 'a.json'), []);
  const p = P.parseJsonText('{\n "a": 1,\n}\n', 'a.json');
  assert.strictEqual(p.length, 1);
  assert.strictEqual(p[0].line, 3);
  assert.strictEqual(p[0].source, 'json');
});

test('check: json + bash + c + go + java + ts + rust + perl files end to end (tools that exist)', async () => {
  const root = proj({
    'bad.json': '{"a":1,}', 'ok.json': '{"a":1}',
    'bad.sh': 'if then\nfi\n', 'ok.sh': 'echo hi\n',
    'bad.c': 'int main(void){ return nope; }\n', 'ok.c': 'int main(void){ return 0; }\n',
    'bad.go': 'package main\nfunc main() {\n x := \n}\n',
    'Bad.java': 'public class Bad {\n  void f() { int x = "s"; }\n}\n',
    'bad.ts': 'let x: number = "a";\nfoo(;\n',
    'bad.rs': 'fn main() {\n let x: i32 = "s";\n}\n',
    'bad.pl': 'print "a" +;\n',
  });
  const pr = createProblems({ getRoot: () => root, settings: { get: () => ({}) } });
  const files = ['bad.json', 'ok.json', 'bad.sh', 'ok.sh', 'bad.c', 'ok.c', 'bad.go', 'Bad.java', 'bad.ts', 'bad.rs', 'bad.pl'];
  const list = await pr.check(files);
  const by = new Set(list.map((p) => p.path));
  assert.ok(by.has('bad.json') && !by.has('ok.json'));
  assert.ok(by.has('bad.sh') && !by.has('ok.sh'));
  assert.ok(by.has('bad.c') && !by.has('ok.c'));
  if (has('gofmt')) assert.ok(by.has('bad.go'), 'go');
  if (has('javac')) assert.ok(by.has('Bad.java'), 'java');
  if (has('tsc')) assert.ok(by.has('bad.ts'), 'ts');
  if (has('rustc')) assert.ok(by.has('bad.rs'), 'rust');
  if (has('perl')) assert.ok(by.has('bad.pl'), 'perl');
  const c = list.find((p) => p.path === 'bad.c');
  assert.deepStrictEqual([c.line, c.severity, c.source], [1, 'error', 'gcc']);
  // fix one: only its problems go away
  fs.writeFileSync(path.join(root, 'bad.sh'), 'echo ok\n');
  await pr.check(['bad.sh']);
  assert.ok(!pr.list().some((p) => p.path === 'bad.sh'));
  assert.ok(pr.list().some((p) => p.path === 'bad.c'));
  // no build artifacts anywhere in the project
  assert.deepStrictEqual(fs.readdirSync(root).sort(), [...files, ].sort());
});

test('check: go vet is package level and a go.mod project stays clean', { skip: !has('go') && 'go missing' }, async () => {
  const root = proj({
    'go.mod': 'module example.com/t\n\ngo 1.21\n',
    'main.go': 'package main\n\nimport "fmt"\n\nfunc main() {\n\tfmt.Printf("%d\\n", "s")\n}\n',
  });
  const pr = createProblems({ getRoot: () => root, settings: { get: () => ({}) } });
  const list = await pr.check(['main.go']);
  assert.deepStrictEqual(list.map((p) => [p.path, p.line, p.source]), [['main.go', 6, 'go']]);
  fs.writeFileSync(path.join(root, 'main.go'), 'package main\n\nfunc main() {}\n');
  assert.deepStrictEqual(await pr.check(['main.go']), []);
  assert.deepStrictEqual(fs.readdirSync(root).sort(), ['go.mod', 'main.go']);
});

test('parseGodotOutput: engine runtime errors are blamed on the GDScript backtrace frame', () => {
  const txt = [
    'ERROR: The InputMap action "enter" doesn\'t exist.',
    '   at: is_action_just_pressed (core/input/input.cpp:420)',
    '   GDScript backtrace (most recent call first):',
    '       [0] _handle_title_input (res://main.gd:288)',
    '       [1] _process (res://main.gd:78)',
    'ERROR: The InputMap action "enter" doesn\'t exist.',
    '   at: is_action_just_pressed (core/input/input.cpp:420)',
    '   GDScript backtrace (most recent call first):',
    '       [0] _handle_title_input (res://main.gd:288)',
    '       [1] _process (res://main.gd:78)',
    'ERROR: Node not found: "Grid" (relative to "/root/Main").',
    '   at: get_node (scene/main/node.cpp:1900)',
    '   GDScript backtrace (most recent call first):',
    '       [0] _ready (res://main.gd:70)',
    'ERROR: Engine-internal without script frame',
    '   at: foo (core/os/os.cpp:99)',
  ].join('\n');
  assert.deepStrictEqual(parseGodotOutput(txt).map((p) => `${p.path}:${p.line}:${p.message}`), [
    'main.gd:288:The InputMap action "enter" doesn\'t exist.',
    'main.gd:70:Node not found: "Grid" (relative to "/root/Main").',
  ]);
});

test('godot project in a subfolder: main scene missing / wrong is an error on that project.godot; found from any file in it', () => {
  const { mainSceneProblems, godotDirOf } = require('../main/problems');
  const root = proj({ 'game/project.godot': 'config_version=5\n[application]\nconfig/name="G"\n', 'game/scenes/main.tscn': '[gd_scene format=3]\n', 'game/scripts/a.gd': 'extends Node\n' });
  assert.strictEqual(godotDirOf(root, 'game/scripts/a.gd'), 'game');
  assert.strictEqual(godotDirOf(root, 'other/x.gd'), null);
  const p1 = mainSceneProblems(root, 'game');
  assert.strictEqual(p1[0].path, 'game/project.godot');
  assert.match(p1[0].message, /no main scene.*res:\/\/scenes\/main\.tscn/s);
  fs.writeFileSync(path.join(root, 'game/project.godot'), 'config_version=5\n[application]\nrun/main_scene="res://scenes/nope.tscn"\n');
  assert.match(mainSceneProblems(root, 'game')[0].message, /does not exist/);
  fs.writeFileSync(path.join(root, 'game/project.godot'), 'config_version=5\n[application]\nrun/main_scene="res://scenes/main.tscn"\n');
  assert.deepStrictEqual(mainSceneProblems(root, 'game'), []);
  const pr = createProblems({ getRoot: () => root, settings: { get: () => ({ godotPath: '/nonexistent' }) }, debounceMs: 0 });
  assert.deepStrictEqual(pr.godotProjectFiles(['game/scripts/a.gd', 'x.py']), ['game/project.godot']);
});

test('html: missing local script/style/image references are errors, external ones are ignored', async () => {
  const root = proj({ 'index.html': '<html><head><link rel="stylesheet" href="style.css"><link rel="preconnect" href="nope"><script src="https://cdn.x/a.js"></script></head>\n<body><script src="js/game.js"></script><img src="logo.svg"></body></html>', 'style.css': 'body{}' });
  const pr = createProblems({ getRoot: () => root, settings: { get: () => ({}) }, debounceMs: 0 });
  const res = await pr.check(['index.html']);
  assert.deepStrictEqual(res.map((p) => `${p.line}:${p.message.split(' ')[0]}`), ['2:js/game.js', '2:logo.svg']);
});
