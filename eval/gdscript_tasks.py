"""GDScript / Godot 4 tasks. Each: id, prompt, filename, tests (SceneTree script body or None), regex_must (list)."""

SUFFIX = ("\n\nReturn only the complete GDScript file in one ```gdscript block. Use Godot 4 syntax "
          "(@export, @onready, typed variables). Do not use class_name.")

# Test scripts: extend SceneTree, load candidate as `C`, call fail("msg") on problems.
HEAD = '''extends SceneTree
var failures := []
func check(cond: bool, msg: String) -> void:
	if not cond:
		failures.append(msg)
func finish() -> void:
	if failures.is_empty():
		print("EVAL_RESULT PASS")
	else:
		print("EVAL_RESULT FAIL " + "; ".join(failures))
	quit()
'''

TASKS = [
 {"id": "movement", "filename": "player.gd",
  "prompt": "Write a Godot 4 script for a first-person CharacterBody3D player. `extends CharacterBody3D`, exported float vars `speed = 5.0` and `jump_velocity = 4.5`. In `_physics_process(delta)`: apply gravity (read from ProjectSettings `physics/3d/default_gravity`) when not on the floor, jump on the `ui_accept` action when on the floor, move on the XZ plane with `Input.get_vector(\"ui_left\", \"ui_right\", \"ui_up\", \"ui_down\")` relative to the body's basis, and call `move_and_slide()`.",
  "must": [r"extends CharacterBody3D", r"move_and_slide\(\)", r"is_on_floor\(\)", r"ProjectSettings\.get_setting", r"get_vector", r"@export"],
  "test": HEAD + '''
func _initialize() -> void:
	var p = load("res://cand.gd").new()
	root.add_child(p)
	await process_frame
	check(p.get("speed") == 5.0, "speed default")
	check(p.get("jump_velocity") == 4.5, "jump_velocity default")
	p.velocity = Vector3.ZERO
	p._physics_process(0.016)
	check(p.velocity.y < 0.0, "gravity not applied in air")
	finish()
'''},
 {"id": "health", "filename": "health.gd",
  "prompt": "Write a Godot 4 health component. `extends Node`. Signals: `health_changed(new_health: int)` and `died`. Exported int `max_health = 100`; var `health: int` initialised to max_health in `_ready()`. Methods `take_damage(amount: int)` (clamps at 0, emits health_changed, emits `died` exactly once when it reaches 0) and `heal(amount: int)` (clamps at max_health, emits health_changed, does nothing when dead).",
  "must": [r"extends Node", r"signal died", r"signal health_changed", r"@export", r"func take_damage", r"func heal"],
  "test": HEAD + '''
var died_count := 0
var last := -1
func _initialize() -> void:
	var h = load("res://cand.gd").new()
	root.add_child(h)
	await process_frame
	h.died.connect(func(): died_count += 1)
	h.health_changed.connect(func(v): last = v)
	check(h.health == 100, "initial health")
	h.take_damage(30)
	check(h.health == 70 and last == 70, "damage 30")
	h.heal(100)
	check(h.health == 100, "heal clamp")
	h.take_damage(500)
	check(h.health == 0, "damage clamp")
	h.take_damage(5)
	check(died_count == 1, "died exactly once, got %d" % died_count)
	h.heal(10)
	check(h.health == 0, "no heal when dead")
	finish()
'''},
 {"id": "inventory", "filename": "inventory.gd",
  "prompt": "Write a Godot 4 inventory class. `extends RefCounted`. It stores items in `var items: Dictionary[String, int] = {}` (typed Dictionary, Godot 4.4+). Methods: `add(item: String, count: int = 1) -> void`, `remove(item: String, count: int = 1) -> bool` (returns false and changes nothing if not enough; erases the key when it reaches 0), `has(item: String, count: int = 1) -> bool`, `count_of(item: String) -> int`.",
  "must": [r"extends RefCounted", r"Dictionary\[String,\s*int\]", r"func add", r"func remove", r"func has"],
  "test": HEAD + '''
func _initialize() -> void:
	var inv = load("res://cand.gd").new()
	inv.add("apple")
	inv.add("apple", 2)
	check(inv.count_of("apple") == 3, "count 3")
	check(inv.has("apple", 3) and not inv.has("apple", 4), "has")
	check(inv.remove("apple", 5) == false and inv.count_of("apple") == 3, "remove too many")
	check(inv.remove("apple", 3) == true, "remove all")
	check(not inv.has("apple"), "erased")
	check(inv.count_of("pear") == 0, "unknown count 0")
	finish()
'''},
 {"id": "state_machine", "filename": "enemy_ai.gd",
  "prompt": "Write a Godot 4 enemy AI state machine. `extends Node`. `enum State { IDLE, CHASE, ATTACK }`, `var state: State = State.IDLE`. Method `update_state(distance_to_player: float) -> void`: if distance > 10 -> IDLE, if distance > 2 -> CHASE, otherwise ATTACK, setting state via a function `set_state(new_state: State)` which emits signal `state_changed(old_state: State, new_state: State)` only when the state actually changes. Method `get_state_name() -> String` uses a `match` statement to return \"idle\", \"chase\" or \"attack\".",
  "must": [r"enum State", r"\bmatch\b", r"signal state_changed", r"func set_state", r"func get_state_name"],
  "test": HEAD + '''
var changes := 0
func _initialize() -> void:
	var ai = load("res://cand.gd").new()
	ai.state_changed.connect(func(a, b): changes += 1)
	ai.update_state(50.0)
	check(ai.get_state_name() == "idle" and changes == 0, "idle no change")
	ai.update_state(5.0)
	check(ai.get_state_name() == "chase" and changes == 1, "chase")
	ai.update_state(1.0)
	check(ai.get_state_name() == "attack" and changes == 2, "attack")
	ai.update_state(1.5)
	check(changes == 2, "no signal when same state")
	finish()
'''},
 {"id": "spawner", "filename": "spawner.gd",
  "prompt": "Write a Godot 4 timer-based spawner. `extends Node`. Exported float `interval = 1.0`. Signal `spawned(index: int)`. `start()` begins a loop that, as long as running, awaits `get_tree().create_timer(interval).timeout` and then emits `spawned` with an increasing index starting at 0 (use `await`, not the Godot 3 `yield`). `stop()` ends the loop. `var running: bool`.",
  "must": [r"create_timer", r"\bawait\b", r"signal spawned", r"func start", r"func stop"],
  "test": HEAD + '''
var got := []
func _initialize() -> void:
	var s = load("res://cand.gd").new()
	root.add_child(s)
	await process_frame
	s.set("interval", 0.05)
	s.spawned.connect(func(i): got.append(i))
	s.start()
	await create_timer(0.4).timeout
	s.stop()
	var n := got.size()
	check(n >= 3, "expected >=3 spawns, got %d" % n)
	check(n > 0 and got[0] == 0, "first index 0")
	await create_timer(0.2).timeout
	check(got.size() <= n + 1, "keeps spawning after stop")
	finish()
'''},
 {"id": "mathutil", "filename": "mathutil.gd",
  "prompt": "Write a Godot 4 utility script. `extends RefCounted`. Static functions: `static func remap_clamped(value: float, in_min: float, in_max: float, out_min: float, out_max: float) -> float` (linearly maps value from the input range to the output range, clamping the result to the output range; return out_min if in_min == in_max) and `static func smooth_approach(current: float, target: float, speed: float, delta: float) -> float` (frame-rate independent exponential smoothing: lerp(current, target, 1.0 - exp(-speed * delta))).",
  "must": [r"static func remap_clamped", r"static func smooth_approach", r"clamp|lerp|remap"],
  "test": HEAD + '''
func _initialize() -> void:
	var C = load("res://cand.gd")
	check(is_equal_approx(C.remap_clamped(5.0, 0.0, 10.0, 0.0, 100.0), 50.0), "remap mid")
	check(is_equal_approx(C.remap_clamped(20.0, 0.0, 10.0, 0.0, 100.0), 100.0), "remap clamp hi")
	check(is_equal_approx(C.remap_clamped(-3.0, 0.0, 10.0, 0.0, 100.0), 0.0), "remap clamp lo")
	check(is_equal_approx(C.remap_clamped(5.0, 0.0, 10.0, 100.0, 0.0), 50.0), "remap inverted out")
	check(is_equal_approx(C.remap_clamped(1.0, 3.0, 3.0, 7.0, 9.0), 7.0), "degenerate range")
	check(is_equal_approx(C.smooth_approach(0.0, 10.0, 2.0, 0.5), 10.0 * (1.0 - exp(-1.0))), "smooth")
	finish()
'''},
 {"id": "pickup", "filename": "pickup.gd",
  "prompt": "Write a Godot 4 pickup item. `extends Area3D`. Signal `collected(body: Node3D)`. In `_ready()` connect the area's `body_entered` signal using the Godot 4 callable syntax (`body_entered.connect(_on_body_entered)`). `_on_body_entered(body: Node3D)` ignores bodies that are not in the group \"player\"; for a player it emits `collected(body)` and then calls `queue_free()`.",
  "must": [r"extends Area3D", r"body_entered\.connect\(", r"signal collected", r"queue_free\(\)", r"is_in_group|group"],
  "test": HEAD + '''
var got = null
func _initialize() -> void:
	var p = load("res://cand.gd").new()
	root.add_child(p)
	await process_frame
	p.collected.connect(func(b): got = b)
	var other := Node3D.new()
	root.add_child(other)
	await process_frame
	p.body_entered.emit(other)
	check(got == null, "non-player must be ignored")
	var pl := Node3D.new()
	pl.add_to_group("player")
	root.add_child(pl)
	await process_frame
	p.body_entered.emit(pl)
	check(got == pl, "player collected")
	check(p.is_queued_for_deletion(), "queue_free called")
	finish()
'''},
 {"id": "parse_vec3", "filename": "parser.gd",
  "prompt": "Write a Godot 4 utility script. `extends RefCounted`. `static func parse_vec3(text: String, fallback: Vector3 = Vector3.ZERO) -> Vector3` parses a string like \"1.5, 2, -3\" (whitespace around numbers allowed) into a Vector3. If the string does not contain exactly three valid numbers, return `fallback`. Use `split(\",\")`, `strip_edges()` and `is_valid_float()`.",
  "must": [r"static func parse_vec3", r"split\(", r"is_valid_float\(\)", r"Vector3\("],
  "test": HEAD + '''
func _initialize() -> void:
	var C = load("res://cand.gd")
	check(C.parse_vec3("1,2,3") == Vector3(1, 2, 3), "simple")
	check(C.parse_vec3(" 1.5 , 2 ,-3 ") == Vector3(1.5, 2, -3), "spaces/negatives")
	check(C.parse_vec3("1,2") == Vector3.ZERO, "too few")
	check(C.parse_vec3("1,2,3,4") == Vector3.ZERO, "too many")
	check(C.parse_vec3("a,b,c", Vector3.ONE) == Vector3.ONE, "invalid -> fallback")
	check(C.parse_vec3("", Vector3.UP) == Vector3.UP, "empty -> fallback")
	finish()
'''},
]

# Godot 3 patterns that must NOT appear
BANNED = [
 (r"^\s*export\s*(\(|var)", "Godot3 export var"),
 (r"^\s*onready\s+var", "Godot3 onready var"),
 (r"\bKinematicBody", "KinematicBody"),
 (r"\byield\s*\(", "yield("),
 (r"\.connect\(\s*\"[^\"]+\"\s*,\s*(self|[A-Za-z_]+)\s*,", "Godot3 connect(\"sig\", obj, \"m\")"),
 (r"\btool\s*$", "Godot3 tool keyword"),
 (r"\bsetget\b", "setget"),
 (r"\bmove_and_slide\([^)]+\)", "Godot3 move_and_slide(args)"),
]
