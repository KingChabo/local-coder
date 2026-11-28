'use strict';
// Fast static checks for the mistakes the local model makes most in Godot 4 projects (no Godot run needed, < 50 ms):
//   - InputMap actions that do not exist (project.godot [input] + built-in ui_* + InputMap.add_action in code)
//   - $Node / get_node("...") / %Unique paths that do not exist in the scene the script is attached to
//   - Godot 3 syntax and renamed Godot 3 APIs (onready, export, yield, KinematicBody, instance(), ...)
//   - GDScript written into a .py file
// Pure functions + one project scanner with a small mtime cache. Problems use source 'gdlint'.
const fs = require('fs');
const path = require('path');

const SKIP_DIRS = new Set(['.git', '.godot', '.import', 'node_modules', 'addons', '.localcoder', 'build', 'dist']);
const MAX_FILES = 3000;

// ---------------------------------------------------------------- parsing helpers (pure)

/** Action names defined in project.godot's [input] section. */
function parseInputActions(projectGodot) {
  const out = new Set();
  let inInput = false;
  for (const line of String(projectGodot || '').split(/\r?\n/)) {
    const sec = /^\s*\[([^\]]+)\]\s*$/.exec(line);
    if (sec) { inInput = sec[1].trim() === 'input'; continue; }
    if (!inInput) continue;
    const m = /^\s*("?)([^"=\s][^"=]*?)\1\s*=\s*\{/.exec(line);
    if (m) out.add(m[2].trim());
  }
  return out;
}

/** Strip a trailing # comment (outside string literals) from one GDScript line. */
function stripComment(line) {
  let q = null;
  for (let i = 0; i < line.length; i++) {
    const c = line[i];
    if (q) { if (c === '\\') i++; else if (c === q) q = null; }
    else if (c === '"' || c === "'") q = c;
    else if (c === '#') return line.slice(0, i);
  }
  return line;
}

/** Replace the content of string literals with spaces (keeps columns), so code patterns do not match inside strings. */
function blankStrings(line) {
  let out = '';
  let q = null;
  for (let i = 0; i < line.length; i++) {
    const c = line[i];
    if (q) {
      if (c === '\\') { out += '  '; i++; continue; }
      if (c === q) { q = null; out += c; } else out += ' ';
    } else { if (c === '"' || c === "'") q = c; out += c; }
  }
  return out;
}

/** Code lines of a GDScript file: [{ n (1-based), code (comment stripped), bare (strings blanked) }], skipping """ blocks. */
function codeLines(src) {
  const out = [];
  let inDoc = false;
  String(src || '').split(/\r?\n/).forEach((raw, i) => {
    const tq = (raw.match(/"""/g) || []).length;
    if (inDoc) { if (tq % 2 === 1) inDoc = false; return; }
    if (tq % 2 === 1) { inDoc = true; return; }
    const code = stripComment(raw);
    if (!code.trim()) return;
    out.push({ n: i + 1, code, bare: blankStrings(code) });
  });
  return out;
}

const ACTION_FUNCS = /\b(is_action_pressed|is_action_just_pressed|is_action_just_released|is_action_released|is_action|get_action_strength|get_action_raw_strength|get_axis|get_vector|action_press|action_release)\s*\(([^)]*)\)/g;

/** [{ name, line, col }] of InputMap action names used in a script. */
function actionUses(src) {
  const out = [];
  for (const { n, code } of codeLines(src)) {
    ACTION_FUNCS.lastIndex = 0;
    let m;
    while ((m = ACTION_FUNCS.exec(code))) {
      const args = m[2];
      const re = /&?"([^"\\]+)"|&?'([^'\\]+)'/g;
      let a;
      while ((a = re.exec(args))) out.push({ name: a[1] || a[2], line: n, col: m.index + 1, fn: m[1] });
    }
  }
  return out;
}

/** Actions a script adds at runtime: InputMap.add_action("x"). */
function addedActions(src) {
  const out = new Set();
  const text = String(src || '');
  const re = /add_action\s*\(\s*&?["']([^"']+)["']/g;
  let m;
  while ((m = re.exec(text))) out.add(m[1]);
  // add_action(some_variable): the names come from data in this file (e.g. a dictionary of bindings) → every identifier-like literal counts
  if (/add_action\s*\(\s*[A-Za-z_]/.test(text)) {
    const lit = /["']([A-Za-z_][\w]*)["']/g;
    while ((m = lit.exec(text))) out.add(m[1]);
    out.add('*dynamic*');
  }
  return out;
}

/** Node path references: [{ path, line, col, unique }] for $A/B, $"A B", get_node("A/B"), %Name. Relative paths only. */
function nodeRefs(src) {
  const out = [];
  for (const { n, code, bare } of codeLines(src)) {
    let m;
    const dollar = /\$("([^"]+)"|'([^']+)'|([A-Za-z_][\w/]*))/g;
    while ((m = dollar.exec(code))) {
      if (bare[m.index] !== '$') continue; // inside a string literal
      const p = (m[2] || m[3] || m[4] || '').replace(/\/+$/, '');
      if (p) out.push({ path: p, line: n, col: m.index + 1, unique: false });
    }
    const gn = /\bget_node(?:_or_null)?\s*\(\s*["']([^"']+)["']\s*\)/g;
    while ((m = gn.exec(code))) {
      if (/_or_null/.test(m[0])) continue; // explicitly allowed to be missing
      out.push({ path: m[1], line: n, col: m.index + 1, unique: false });
    }
    const pct = /(^|[^\w"'])%([A-Za-z_]\w*)/g;
    while ((m = pct.exec(bare))) {
      const before = bare.slice(0, m.index + m[1].length).trimEnd();
      if (/[\w)\]"']$/.test(before)) continue; // binary % operator (x % y)
      out.push({ path: '%' + m[2], line: n, col: m.index + m[1].length + 1, unique: true });
    }
  }
  return out.filter((r) => !r.path.startsWith('/') && !r.path.startsWith('..') && !r.path.startsWith('.') && !/^root\b/.test(r.path));
}

/** Parse a .tscn: nodes with paths relative to the scene root, instanced nodes, and which node uses which script. */
function parseTscn(text) {
  const ext = new Map(); // id -> res path
  const nodes = [];      // { name, path, instanced, unique, scriptRes }
  let cur = null;
  for (const line of String(text || '').split(/\r?\n/)) {
    let m = /^\[ext_resource\b(.*)\]\s*$/.exec(line);
    if (m) {
      const id = /\bid="?([^"\s\]]+)"?/.exec(m[1]);
      const p = /\bpath="([^"]+)"/.exec(m[1]);
      if (id && p) ext.set(id[1], p[1]);
      cur = null;
      continue;
    }
    m = /^\[node\b(.*)\]\s*$/.exec(line);
    if (m) {
      const attrs = m[1];
      const name = (/\bname="([^"]+)"/.exec(attrs) || [])[1];
      const parent = (/\bparent="([^"]*)"/.exec(attrs) || [])[1];
      const inst = /\binstance=ExtResource\(\s*"?([^")\s]+)"?\s*\)/.exec(attrs);
      if (!name) { cur = null; continue; }
      const p = parent === undefined ? '' : parent === '.' ? name : `${parent}/${name}`;
      cur = { name, path: p, instanced: !!inst, instanceRes: inst ? ext.get(inst[1]) || null : null, unique: false, scriptRes: null };
      nodes.push(cur);
      continue;
    }
    if (/^\[/.test(line)) { cur = null; continue; }
    if (!cur) continue;
    m = /^\s*script\s*=\s*ExtResource\(\s*"?([^")\s]+)"?\s*\)/.exec(line);
    if (m) cur.scriptRes = ext.get(m[1]) || null;
    if (/^\s*unique_name_in_owner\s*=\s*true/.test(line)) cur.unique = true;
  }
  return { nodes };
}

// ---------------------------------------------------------------- Godot 3 → 4 rules

const G3_RULES = [
  [/^\s*onready\s+var\b/, 'Godot 3 syntax: write "@onready var" in Godot 4'],
  [/^\s*export\s*(\([^)]*\))?\s*var\b/, 'Godot 3 syntax: write "@export var name: Type" in Godot 4'],
  [/^\s*tool\s*$/, 'Godot 3 syntax: write "@tool" in Godot 4'],
  [/^\s*(remote|master|puppet|remotesync|mastersync|puppetsync)\s+func\b/, 'Godot 3 syntax: use @rpc annotations in Godot 4'],
  [/\byield\s*\(/, 'Godot 3 syntax: yield() does not exist in Godot 4, use "await signal" (e.g. await get_tree().create_timer(1.0).timeout)'],
  [/\bsetget\b/, 'Godot 3 syntax: setget does not exist in Godot 4, use "var x: int: set = _set_x, get = _get_x" or a property block'],
  [/\bconnect\s*\(\s*"[^"]*"\s*,\s*[\w.]+\s*,\s*"[^"]*"/, 'Godot 3 connect(): in Godot 4 write the_signal.connect(callable), e.g. button.pressed.connect(_on_pressed)'],
  [/\bKinematicBody2D\b/, 'Godot 3 class: KinematicBody2D is CharacterBody2D in Godot 4'],
  [/\bKinematicBody\b/, 'Godot 3 class: KinematicBody is CharacterBody3D in Godot 4'],
  [/\bSpatial\b/, 'Godot 3 class: Spatial is Node3D in Godot 4'],
  [/\bPosition2D\b/, 'Godot 3 class: Position2D is Marker2D in Godot 4'],
  [/\bPosition3D\b/, 'Godot 3 class: Position3D is Marker3D in Godot 4'],
  [/^\s*extends\s+Sprite\s*$/, 'Godot 3 class: Sprite is Sprite2D in Godot 4'],
  [/\bYSort\b/, 'Godot 3 class: YSort does not exist in Godot 4, use Node2D with y_sort_enabled = true'],
  [/\bPool(String|Int|Real|Byte|Vector2|Vector3|Color)Array\b/, 'Godot 3 type: Pool*Array is Packed*Array in Godot 4 (PoolRealArray → PackedFloat32Array)'],
  [/\brand_range\s*\(/, 'Godot 3 function: rand_range() is randf_range() in Godot 4'],
  [/\bstepify\s*\(/, 'Godot 3 function: stepify() is snapped() in Godot 4'],
  [/\bdeg2rad\s*\(/, 'Godot 3 function: deg2rad() is deg_to_rad() in Godot 4'],
  [/\brad2deg\s*\(/, 'Godot 3 function: rad2deg() is rad_to_deg() in Godot 4'],
  [/\.instance\s*\(\s*\)/, 'Godot 3 method: PackedScene.instance() is instantiate() in Godot 4'],
  [/\bchange_scene\s*\(/, 'Godot 3 method: change_scene() is change_scene_to_file() in Godot 4'],
  [/\bOS\.get_ticks_(msec|usec)\b/, 'Godot 3 API: OS.get_ticks_msec() is Time.get_ticks_msec() in Godot 4'],
  [/\.empty\s*\(\s*\)/, 'Godot 3 method: empty() is is_empty() in Godot 4'],
  [/\bmove_and_slide\s*\(\s*[^)\s]/, 'Godot 3 call: in Godot 4 move_and_slide() takes no arguments; set velocity first'],
  [/\bBUTTON_(LEFT|RIGHT|MIDDLE|WHEEL_UP|WHEEL_DOWN)\b/, 'Godot 3 constant: BUTTON_LEFT is MOUSE_BUTTON_LEFT in Godot 4'],
  [/\.(translation|rect_position|rect_size|rect_min_size)\b/, 'Godot 3 property: translation is position, rect_position/rect_size are position/size in Godot 4'],
];

/** Godot 3 syntax / API problems in one script. */
function godot3Problems(rel, src) {
  const out = [];
  for (const { n, bare } of codeLines(src)) {
    for (const [re, msg] of G3_RULES) {
      const m = re.exec(bare);
      if (m) { out.push({ path: rel, line: n, col: m.index + 1, severity: 'error', message: msg, source: 'gdlint' }); break; }
    }
  }
  return out;
}

/** A .py file that contains GDScript (the model sometimes writes Godot code into utils.py). */
function gdscriptInPython(rel, src) {
  const lines = String(src || '').split(/\r?\n/);
  let hits = 0;
  let first = 0;
  lines.forEach((l, i) => {
    if (/^extends\s+\w+\s*$|^class_name\s+\w+|^@(onready|export)\b|^func\s+\w+\s*\(.*\)\s*(->\s*[\w\[\]]+\s*)?:\s*$|^\s*var\s+\w+\s*(:\s*[\w\[\]]+)?\s*:?=/.test(l)) {
      hits++;
      if (!first) first = i + 1;
    }
  });
  const hasDef = lines.some((l) => /^\s*(def|class)\s+\w+.*:\s*$|^\s*(import|from)\s+\w+/.test(l));
  if (hits >= 2 && !hasDef) {
    return [{ path: rel, line: first || 1, severity: 'error', message: 'This .py file contains GDScript (extends/func/var). Python files must contain Python; GDScript belongs in a .gd file.', source: 'gdlint' }];
  }
  return [];
}

// ---------------------------------------------------------------- project scanner

function walk(root, exts, out = [], rel = '') {
  if (out.length >= MAX_FILES) return out;
  let ents;
  try { ents = fs.readdirSync(path.join(root, rel), { withFileTypes: true }); } catch (_) { return out; }
  for (const e of ents) {
    if (out.length >= MAX_FILES) break;
    const r = rel ? `${rel}/${e.name}` : e.name;
    if (e.isDirectory()) { if (!SKIP_DIRS.has(e.name) && !e.name.startsWith('.')) walk(root, exts, out, r); }
    else if (exts.some((x) => e.name.endsWith(x))) out.push(r);
  }
  return out;
}

const readCache = new Map(); // abs -> { mtimeMs, size, text }
function readCached(abs) {
  let st;
  try { st = fs.statSync(abs); } catch (_) { return null; }
  const c = readCache.get(abs);
  if (c && c.mtimeMs === st.mtimeMs && c.size === st.size) return c.text;
  let text;
  try { text = fs.readFileSync(abs, 'utf8'); } catch (_) { return null; }
  readCache.set(abs, { mtimeMs: st.mtimeMs, size: st.size, text });
  if (readCache.size > 4000) readCache.delete(readCache.keys().next().value);
  return text;
}

/** Facts about a Godot project that the checks and the prompt need. */
function projectFacts(root) {
  const pg = readCached(path.join(root, 'project.godot'));
  if (pg == null) return null;
  const defined = parseInputActions(pg);
  const scripts = walk(root, ['.gd']);
  const scenes = walk(root, ['.tscn']);
  const added = new Set();
  const literals = new Set(); // node names that may be created in code: name = "X" in scripts + root names of all scenes
  const dynamicIn = []; // scripts that register actions from data: add_action(variable)
  for (const s of scripts) {
    const t = readCached(path.join(root, s)) || '';
    for (const a of addedActions(t)) { if (a === '*dynamic*') dynamicIn.push(s); else added.add(a); }
    const re = /\b(?:name\s*=|set_name\s*\()\s*&?["']([A-Za-z_][\w ]*)["']/g;
    let m;
    while ((m = re.exec(t))) literals.add(m[1]);
  }
  const attach = new Map(); // res://script -> [{ scene, ownerPath, nodes }]
  const sceneNodes = new Map();
  for (const sc of scenes) {
    const parsed = parseTscn(readCached(path.join(root, sc)) || '');
    sceneNodes.set(sc, parsed.nodes);
    const rootNode = parsed.nodes.find((n) => n.path === '');
    if (rootNode) literals.add(rootNode.name); // an instantiated scene added with add_child keeps its root name
    for (const n of parsed.nodes) {
      if (!n.scriptRes) continue;
      if (!attach.has(n.scriptRes)) attach.set(n.scriptRes, []);
      attach.get(n.scriptRes).push({ scene: sc, ownerPath: n.path, nodes: parsed.nodes });
    }
  }
  return { defined, added, dynamicIn, literals, attach, sceneNodes, scripts, scenes };
}

function actionOk(name, facts) {
  if (!/^[A-Za-z_][\w]*$/.test(name)) return true; // built at runtime ("weapon_%d" % i): cannot be checked statically
  return name.startsWith('ui_') || facts.defined.has(name) || facts.added.has(name);
}

/** Does `ref` (relative to the script's node) exist in at least one scene that uses the script? */
function refResolves(ref, uses, facts) {
  if (ref.unique) {
    const nm = ref.path.slice(1);
    return uses.some((u) => u.nodes.some((n) => n.name === nm));
  }
  const segs = ref.path.split('/').filter(Boolean);
  return uses.some((u) => {
    const paths = new Map(u.nodes.map((n) => [n.path, n]));
    let base = u.ownerPath;
    for (let i = 0; i < segs.length; i++) {
      const p = base ? `${base}/${segs[i]}` : segs[i];
      const node = paths.get(p);
      if (!node) return false;
      if (node.instanced && i < segs.length - 1) return true; // children of an instanced scene are not listed here
      base = p;
    }
    return true;
  }) || facts.literals.has(segs[0]);
}

/** Static problems of one .gd file (rel path) in the project at root. */
function lintScript(root, rel, facts) {
  const src = readCached(path.join(root, rel));
  if (src == null) return [];
  return lintSource(root, rel, src, facts);
}

/** Same checks for given source text (e.g. the file as it was before the task, to tell new problems from old ones). */
function lintSource(root, rel, src, facts) {
  const out = godot3Problems(rel, src);
  facts = facts || projectFacts(root);
  if (!facts) return out;
  const seen = new Set();
  for (const u of actionUses(src)) {
    if (actionOk(u.name, facts) || seen.has(u.name)) continue;
    seen.add(u.name);
    const known = [...facts.defined].slice(0, 12);
    out.push({
      path: rel, line: u.line, col: u.col, severity: 'error', source: 'gdlint',
      message: `InputMap action "${u.name}" does not exist (${u.fn} will fail). ${known.length ? `Defined actions: ${known.join(', ')}.` : 'project.godot defines no actions.'} Use one of them or ui_accept/ui_left/ui_right/ui_up/ui_down, or add it with InputMap.add_action("${u.name}") + InputMap.action_add_event in _ready.`,
    });
  }
  const uses = facts.attach.get(`res://${rel}`) || [];
  if (uses.length) {
    const seenRef = new Set();
    for (const r of nodeRefs(src)) {
      if (seenRef.has(r.path) || refResolves(r, uses, facts)) continue;
      seenRef.add(r.path);
      const sc = uses[0];
      const kids = sc.nodes.filter((n) => n.path.startsWith(sc.ownerPath ? sc.ownerPath + '/' : '') && n.path !== sc.ownerPath)
        .map((n) => (sc.ownerPath ? n.path.slice(sc.ownerPath.length + 1) : n.path)).filter((p) => p.split('/').length <= 2).slice(0, 12);
      out.push({
        path: rel, line: r.line, col: r.col, severity: 'error', source: 'gdlint',
        message: `Node ${r.unique ? r.path : '$' + r.path} does not exist in ${sc.scene} (the scene this script is attached to). ${kids.length ? `Existing child nodes: ${kids.join(', ')}.` : 'The node has no children in the scene.'} Use an existing path, or create the node in code (add_child) before using it.`,
      });
    }
  }
  return out;
}

/** Short Godot facts for the system prompt (stable for the whole task → prompt-cache friendly). '' if not Godot. */
function promptFacts(root) {
  let facts;
  try { facts = projectFacts(root); } catch (_) { return ''; }
  if (!facts) return '';
  const acts = [...facts.defined];
  const where = facts.dynamicIn.length
    ? ` More actions are registered in code by ${facts.dynamicIn.slice(0, 3).join(', ')}: read it before using an action name that is not listed here.`
    : ' Using any other action name fails at runtime unless you add it with InputMap.add_action.';
  return `This is a Godot 4 project. InputMap actions defined in project.godot: ${acts.length ? acts.slice(0, 40).join(', ') : 'none'} (plus built-in ui_accept, ui_cancel, ui_left, ui_right, ui_up, ui_down).${where}`;
}

/** Node tree of the scene(s) a script is attached to, for the user message (task-specific). '' if unknown. */
function sceneSummary(root, rel, max = 25) {
  let facts;
  try { facts = projectFacts(root); } catch (_) { return ''; }
  if (!facts) return '';
  const uses = facts.attach.get(`res://${rel}`) || [];
  if (!uses.length) return '';
  const u = uses[0];
  const pre = u.ownerPath ? u.ownerPath + '/' : '';
  const kids = u.nodes.filter((n) => !u.ownerPath || n.path.startsWith(pre)).filter((n) => n.path !== u.ownerPath)
    .map((n) => (u.ownerPath ? n.path.slice(pre.length) : n.path) + (n.instanced ? ' (instanced scene)' : ''));
  if (!kids.length) return `${rel} is attached to node "${u.ownerPath || u.nodes[0].name}" in ${u.scene}; that node has no child nodes (create nodes in code, or use only existing ones).`;
  return `${rel} is attached to "${u.ownerPath || u.nodes[0].name}" in ${u.scene}. Its child nodes ($ paths): ${kids.slice(0, max).join(', ')}${kids.length > max ? ', ...' : ''}.`;
}


// ---------------------------------------------------------------- .tscn checks
// User run 2026-11-28: every scene the model wrote was unloadable (format=2 in a Godot 4 project, ExtResource("path", ...),
// a resource used as a node, parent paths that skip a level). Godot only says "failed to load" at run time, so check here.
const RESOURCE_TYPES = /^(Environment|StandardMaterial3D|ShaderMaterial|BoxMesh|SphereMesh|PlaneMesh|CubeMesh|CylinderMesh|CapsuleMesh|Theme|Font|Texture2D|ImageTexture|Sky|ProceduralSkyMaterial|CanvasItemMaterial|Gradient|Curve|AudioStream\w*|BoxShape3D|SphereShape3D|RectangleShape2D|CircleShape2D)$/;
function lintScene(root, rel, text, opts = {}) {
  const out = [];
  const err = (line, message) => out.push({ path: rel, line, col: 1, severity: 'error', source: 'gdlint', message });
  const lines = String(text || '').split(/\r?\n/);
  const ids = new Map();
  const nodes = new Set();
  let rootName = null;
  lines.forEach((line, i) => {
    const n = i + 1;
    let m = /^\[gd_scene\b.*\bformat=(\d+)/.exec(line);
    if (m && opts.godot4 && Number(m[1]) < 3) err(n, 'Godot 3 scene format: a Godot 4 scene starts with [gd_scene format=3] (load_steps is optional)');
    m = /^\[ext_resource\b(.*)\]/.exec(line);
    if (m) {
      const id = /\bid="?([^"\s\]]+)"?/.exec(m[1]);
      const p = /\bpath="([^"]+)"/.exec(m[1]);
      if (id) ids.set(id[1], p && p[1]);
      if (p && /^res:\/\//.test(p[1]) && root && opts.dir != null) {
        const f = path.join(root, opts.dir, p[1].slice(6));
        if (!fs.existsSync(f)) err(n, `ext_resource ${p[1]} does not exist: create it or remove this line and its uses`);
      }
      return;
    }
    m = /^\[sub_resource\b.*\bid="?([^"\s\]]+)"?/.exec(line);
    if (m) { ids.set('sub:' + m[1], null); return; }
    m = /^\[node\b(.*)\]/.exec(line);
    if (m) {
      const name = (/\bname="([^"]+)"/.exec(m[1]) || [])[1];
      const type = (/\btype="([^"]+)"/.exec(m[1]) || [])[1];
      const parent = (/\bparent="([^"]*)"/.exec(m[1]) || [])[1];
      if (type && RESOURCE_TYPES.test(type)) err(n, `${type} is a resource, not a node: use a WorldEnvironment / MeshInstance3D / ... node and set the resource as its property (or create it in a script)`);
      if (parent === undefined) { rootName = name; return; }
      if (parent !== '.' && !nodes.has(parent)) err(n, `parent="${parent}" does not exist in this scene: parent paths are relative to the root node and include every level (e.g. "CanvasLayer/VBoxContainer")`);
      if (name) nodes.add(parent === '.' ? name : `${parent}/${name}`);
      return;
    }
    if (/^\[/.test(line)) return;
    const re = /\bExtResource\(([^)]*)\)/g;
    while ((m = re.exec(line))) {
      const args = m[1].split(',').map((x) => x.trim().replace(/^"|"$/g, ''));
      if (args.length !== 1) { err(n, `ExtResource takes one argument, the id of an [ext_resource] line, e.g. ExtResource("1"); got ExtResource(${m[1]})`); continue; }
      if (!ids.has(args[0])) err(n, `ExtResource("${args[0]}") has no [ext_resource ... id="${args[0]}"] line above it`);
    }
    if (/^\s*rect_(position|size|min_size|rotation|scale)\s*=/.test(line)) err(n, 'Godot 3 property in a scene: rect_* is position/size/custom_minimum_size in Godot 4');
  });
  void rootName;
  return out.slice(0, 20);
}

module.exports = {
  lintScene,
  parseInputActions, actionUses, addedActions, nodeRefs, parseTscn, godot3Problems, gdscriptInPython,
  projectFacts, lintScript, lintSource, promptFacts, sceneSummary, codeLines,
};
