'use strict';
const test = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const G = require('../main/gdlint');

function proj(files) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'lc-gdl-'));
  for (const [p, c] of Object.entries(files)) { fs.mkdirSync(path.dirname(path.join(root, p)), { recursive: true }); fs.writeFileSync(path.join(root, p), c); }
  return root;
}

const PROJECT = `config_version=5

[application]
run/main_scene="res://main.tscn"

[input]

move_left={
"deadzone": 0.5,
"events": []
}
jump={
"deadzone": 0.5,
"events": []
}
`;
const SCENE = `[gd_scene load_steps=3 format=3]

[ext_resource type="Script" path="res://player.gd" id="1_p"]
[ext_resource type="PackedScene" path="res://gun.tscn" id="2_g"]

[node name="Player" type="CharacterBody2D"]
script = ExtResource("1_p")

[node name="Sprite" type="Sprite2D" parent="."]

[node name="Hud" type="CanvasLayer" parent="."]

[node name="Score" type="Label" parent="Hud"]
unique_name_in_owner = true

[node name="Gun" parent="." instance=ExtResource("2_g")]
`;

test('gdlint: InputMap actions from project.godot, ui_* built-ins and InputMap.add_action', () => {
  assert.deepStrictEqual([...G.parseInputActions(PROJECT)].sort(), ['jump', 'move_left']);
  const root = proj({
    'project.godot': PROJECT, 'main.tscn': SCENE, 'gun.tscn': '[gd_scene format=3]\n[node name="Gun" type="Node2D"]\n',
    'player.gd': 'extends CharacterBody2D\n\nfunc _ready() -> void:\n\tInputMap.add_action("dash")\n\nfunc _physics_process(_d: float) -> void:\n\tif Input.is_action_just_pressed("jump"): pass\n\tif Input.is_action_pressed("dash"): pass\n\tvar x := Input.get_axis("move_left", "move_right")\n\tif Input.is_action_pressed("ui_accept"): pass\n\t# Input.is_action_pressed("in_comment")\n',
  });
  const ps = G.lintScript(root, 'player.gd');
  const msgs = ps.map((p) => p.message);
  assert.strictEqual(ps.length, 1, JSON.stringify(ps));
  assert.match(msgs[0], /"move_right" does not exist/);
  assert.strictEqual(ps[0].line, 9);
  assert.match(msgs[0], /Defined actions: move_left, jump/);
});

test('gdlint: $Node paths are checked against the scene the script is attached to', () => {
  const root = proj({
    'project.godot': PROJECT, 'main.tscn': SCENE, 'gun.tscn': '[gd_scene format=3]\n[node name="Gun" type="Node2D"]\n',
    'player.gd': [
      'extends CharacterBody2D',
      '@onready var s: Sprite2D = $Sprite',
      '@onready var score: Label = $Hud/Score',
      '@onready var u: Label = %Score',
      '@onready var muzzle = $Gun/Muzzle',          // inside an instanced scene: not listed here, accepted
      '@onready var grid = $Grid',                  // missing
      'var made := Node2D.new()',
      'func _ready() -> void:',
      '\tmade.name = "Made"',
      '\tadd_child(made)',
      '\t$Made.visible = true',                     // created in code with that name
      '\tget_node("Hud/Missing").hide()',           // missing
      '\tget_node_or_null("Maybe")',                // explicitly optional
      '\tvar t := "%d points" % 5',                 // string formatting, not a unique node
      '\tprint("$Grid in a string")',
    ].join('\n') + '\n',
  });
  const ps = G.lintScript(root, 'player.gd');
  assert.deepStrictEqual(ps.map((p) => p.line), [6, 12], JSON.stringify(ps, null, 1));
  assert.match(ps[0].message, /\$Grid does not exist in main\.tscn/);
  assert.match(ps[0].message, /Existing child nodes: Sprite, Hud, Hud\/Score, Gun/);
  // scripts not attached to any scene (autoloads, created in code) are not path-checked
  fs.writeFileSync(path.join(root, 'auto.gd'), 'extends Node\nfunc _ready():\n\t$Whatever.hide()\n');
  assert.deepStrictEqual(G.lintScript(root, 'auto.gd'), []);
});

test('gdlint: Godot 3 syntax and renamed APIs', () => {
  const src = [
    'extends KinematicBody2D', 'onready var a = $A', 'export var speed = 5', 'export(int) var hp = 3', 'func _ready():',
    '\tyield(get_tree().create_timer(1), "timeout")', '\tconnect("hit", self, "_on_hit")', '\tvar s = scene.instance()',
    '\tvar r = rand_range(0, 1)', '\tif list.empty(): pass', '\tmove_and_slide(velocity, Vector2.UP)', '\tget_tree().change_scene("res://a.tscn")',
    '\t# onready var comment is fine', '\tprint("yield( in a string")', '\tget_tree().change_scene_to_file("res://a.tscn")', '\tmove_and_slide()',
  ].join('\n');
  const ps = G.godot3Problems('a.gd', src);
  assert.deepStrictEqual(ps.map((p) => p.line), [1, 2, 3, 4, 6, 7, 8, 9, 10, 11, 12]);
  assert.match(ps[0].message, /CharacterBody2D/);
  assert.match(ps[1].message, /@onready/);
  assert.ok(ps.every((p) => p.source === 'gdlint' && p.severity === 'error'));
  // valid Godot 4 code: nothing
  assert.deepStrictEqual(G.godot3Problems('b.gd', 'extends CharacterBody3D\n@export var jump_velocity: float = 4.5\n@onready var cam: Camera3D = $Camera3D\nfunc _ready() -> void:\n\tbutton.pressed.connect(_on_pressed)\n\tawait get_tree().create_timer(1.0).timeout\n\tvar p := scene.instantiate()\n\tif arr.is_empty(): pass\n'), []);
});

test('gdlint: GDScript written into a .py file', () => {
  const ps = G.gdscriptInPython('utils.py', 'extends Node\n\nfunc clamp_score(x: int) -> int:\n\treturn clamp(x, 0, 100)\n');
  assert.strictEqual(ps.length, 1);
  assert.match(ps[0].message, /contains GDScript/);
  assert.deepStrictEqual(G.gdscriptInPython('ok.py', 'import os\n\ndef add(a, b):\n    return a + b\n'), []);
});

test('gdlint: prompt facts and scene summary', () => {
  const root = proj({ 'project.godot': PROJECT, 'main.tscn': SCENE, 'player.gd': 'extends CharacterBody2D\n' });
  assert.match(G.promptFacts(root), /InputMap actions defined in project\.godot: move_left, jump/);
  assert.match(G.sceneSummary(root, 'player.gd'), /attached to "Player" in main\.tscn.*Sprite, Hud, Hud\/Score, Gun \(instanced scene\)/);
  assert.strictEqual(G.promptFacts(proj({ 'a.py': 'x=1\n' })), '');
});

test('gdlint: no false alarms on a real project (set LC_REAL_GODOT_PROJECT=dir)', { skip: !(process.env.LC_REAL_GODOT_PROJECT && fs.existsSync(path.join(process.env.LC_REAL_GODOT_PROJECT, 'project.godot'))) }, () => {
  const root = process.env.LC_REAL_GODOT_PROJECT;
  const facts = G.projectFacts(root);
  const all = [];
  for (const s of facts.scripts) all.push(...G.lintScript(root, s, facts));
  // the project loads fine in Godot 4: report what remains so a regression is visible
  assert.ok(all.length <= 3, 'unexpected gdlint problems on the real project:\n' + all.map((p) => `${p.path}:${p.line}: ${p.message.slice(0, 120)}`).join('\n'));
});

test('agent: a .gd write gets gdlint errors back right away (no Godot run needed); .py with GDScript is flagged', async () => {
  const { Agent } = require('../main/agent');
  const { ChangeTracker } = require('../main/changes');
  const { createProblems } = require('../main/problems');
  const root = proj({ 'project.godot': PROJECT, 'main.tscn': SCENE, 'gun.tscn': '[gd_scene format=3]\n[node name="Gun" type="Node2D"]\n', 'player.gd': 'extends CharacterBody2D\n' });
  const call = (name, params) => `<tool_call>\n<function=${name}>\n` + Object.entries(params).map(([k, v]) => `<parameter=${k}>\n${v}\n</parameter>\n`).join('') + '</function>\n</tool_call>';
  const turns = [
    call('read_file', { path: 'player.gd' }),
    call('write_file', { path: 'player.gd', content: 'extends CharacterBody2D\n\nfunc _process(_d: float) -> void:\n\tif Input.is_action_pressed("fly"):\n\t\t$Wings.show()\n' }),
    call('write_file', { path: 'utils.py', content: 'extends Node\n\nfunc clamp_score(x: int) -> int:\n\treturn clamp(x, 0, 100)\n' }),
    'done',
  ];
  const seen = [];
  const llm = { async *chatStream({ messages }) { seen.push(messages); yield turns.shift(); } };
  const problems = createProblems({ getRoot: () => root, settings: { get: () => ({ godotPath: '/nonexistent/godot' }) }, debounceMs: 0 });
  const agent = new Agent({ getRoot: () => root, llm, tracker: new ChangeTracker(() => root, null), emit: () => {}, previewIntervalMs: 0, problems, autoCheck: () => true });
  await agent.run({ taskId: 'g', text: 'let the player fly in player.gd' });
  const afterGd = seen[2][seen[2].length - 1].content;
  assert.match(afterGd, /Godot checker found errors in player\.gd/);
  assert.match(afterGd, /"fly" does not exist/);
  assert.match(afterGd, /\$Wings does not exist in main\.tscn/);
  const afterPy = seen[3][seen[3].length - 1].content;
  assert.match(afterPy, /utils\.py:1: This \.py file contains GDScript/);
  // system prompt carries the InputMap facts; user message carries the scene facts of the named script
  assert.match(seen[0][0].content, /InputMap actions defined in project\.godot: move_left, jump/);
  assert.match(seen[0][1].content, /Godot scene facts:\nplayer\.gd is attached to "Player" in main\.tscn/);
});

test('agent: problems the file already had are not reported back (only what this task introduced)', async () => {
  const { Agent } = require('../main/agent');
  const { ChangeTracker } = require('../main/changes');
  const { createProblems } = require('../main/problems');
  const orig = 'extends CharacterBody2D\n\nfunc _process(_d: float) -> void:\n\tvar v := Input.get_vector("move_left", "move_right", "move_up", "move_down")\n';
  const root = proj({ 'project.godot': PROJECT, 'main.tscn': SCENE, 'gun.tscn': '[gd_scene format=3]\n[node name="Gun" type="Node2D"]\n', 'player.gd': orig });
  const call = (name, params) => `<tool_call>\n<function=${name}>\n` + Object.entries(params).map(([k, v]) => `<parameter=${k}>\n${v}\n</parameter>\n`).join('') + '</function>\n</tool_call>';
  const turns = [
    call('edit_file', { path: 'player.gd', old_str: 'extends CharacterBody2D', new_str: 'extends CharacterBody2D\n\n@export var jump_velocity: float = 4.5' }),
    call('edit_file', { path: 'player.gd', old_str: '@export var jump_velocity: float = 4.5', new_str: '@export var jump_velocity: float = 4.5\n\nfunc _input(_e: InputEvent) -> void:\n\tif Input.is_action_pressed("fly"): pass' }),
    'done',
  ];
  const seen = [];
  const llm = { async *chatStream({ messages }) { seen.push(messages); yield turns.shift(); } };
  const problems = createProblems({ getRoot: () => root, settings: { get: () => ({ godotPath: '/nonexistent/godot' }) }, debounceMs: 0 });
  const agent = new Agent({ getRoot: () => root, llm, tracker: new ChangeTracker(() => root, null), emit: () => {}, previewIntervalMs: 0, problems, autoCheck: () => true });
  await agent.run({ taskId: 'pre', text: 'add jump_velocity to player.gd', activeFile: 'player.gd' });
  const r1 = seen[1][seen[1].length - 1].content;
  assert.doesNotMatch(r1, /move_right|move_up/, 'pre-existing bad actions are not the model\'s job');
  assert.doesNotMatch(r1, /checker found errors/);
  const r2 = seen[2][seen[2].length - 1].content;
  assert.match(r2, /"fly" does not exist/, 'a newly introduced bad action is reported');
  assert.doesNotMatch(r2, /move_right/);
  // the Problems tab still shows everything (old problems included)
  assert.ok(problems.list().some((p) => /move_right/.test(p.message)));
});

test('lintScene: the scenes from the user run 2026-11-28 are flagged; a correct Godot 4 scene is clean', () => {
  const { lintScene } = require('../main/gdlint');
  const bad = `[gd_scene load_steps=3 format=2]

[ext_resource type="Script" path="res://scripts/ui.gd" id="1"]

[node name="UI" type="Node3D"]
script = ExtResource("path", "res://scripts/ui.gd")

[node name="CanvasLayer" type="CanvasLayer" parent="."]

[node name="VBoxContainer" type="VBoxContainer" parent="CanvasLayer"]
rect_position = Vector2(0, 0)

[node name="ScoreLabel" type="Label" parent="VBoxContainer"]

[node name="Environment" type="Environment" parent="."]
`;
  const msgs = lintScene(null, 'ui.tscn', bad, { godot4: true }).map((p) => `${p.line}:${p.message.slice(0, 30)}`);
  assert.ok(msgs.some((m) => m.startsWith('1:Godot 3 scene format')), msgs.join('\n'));
  assert.ok(msgs.some((m) => m.startsWith('6:ExtResource takes one')));
  assert.ok(msgs.some((m) => m.startsWith('11:Godot 3 property')));
  assert.ok(msgs.some((m) => m.startsWith('13:parent="VBoxContainer" does')));
  assert.ok(msgs.some((m) => m.startsWith('15:Environment is a resource')));
  const good = `[gd_scene format=3]

[ext_resource type="Script" path="res://main.gd" id="1"]

[node name="Main" type="Node3D"]
script = ExtResource("1")

[node name="UI" type="CanvasLayer" parent="."]

[node name="Box" type="VBoxContainer" parent="UI"]

[node name="Score" type="Label" parent="UI/Box"]
`;
  assert.deepStrictEqual(lintScene(null, 'main.tscn', good, { godot4: true }), []);
});
