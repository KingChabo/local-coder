'use strict';
// Knowledge packs (2026-11-28, user: "always give good and working things, improve its design knowledge").
// Short, concrete know-how attached to the task message only when it fits (task words or project files), so the system
// prompt stays small and byte-identical (prompt cache). Each pack is kept around 200-300 tokens: the CPU reads ~100 tok/s.
const fs = require('fs');
const path = require('path');

const PACKS = [
  {
    id: 'ui-design',
    when: /\b(website|web ?site|webpage|web page|landing|homepage|html|css|ui|ux|design|layout|dashboard|frontend|front-end|page|app|menu|form|button|style|pretty|beautiful|modern|schön|seite|oberfläche)\b/i,
    files: /\.(html|css|jsx|tsx|vue|svelte)$/,
    text: `Design rules (make it look professionally designed, not like a template):
- One clear purpose per screen; the most important action is the most visible element. Strong headline, short supporting text.
- Spacing scale 4/8/12/16/24/32/48/64 px, used consistently; generous whitespace; content max-width ~1100px, text lines max ~70 characters.
- Max 2 fonts (system-ui stack is fine); sizes on a scale (14/16/20/24/32/48); body 16px, line-height 1.5; headings bolder and tighter.
- Colors as CSS variables: 1 accent, neutrals for background/surface/border/text, plus success/danger. Text contrast at least 4.5:1. Support dark mode with prefers-color-scheme when cheap.
- Cards/panels: subtle border or soft shadow, radius 8-12px, consistent padding. Align everything to a grid (CSS grid / flex with gap).
- Every interactive element has hover, focus-visible and disabled states; transitions 150-250ms; buttons min 40px high.
- Responsive: mobile first, test at 375px and 1280px widths, no horizontal scrolling.
- Real, specific content (no lorem ipsum, no "Feature 1"), no emojis as icons (use inline SVG), empty and error states designed too.
- Plain HTML/CSS/JS needs no build step: link files with relative paths that exist. Test the page with check_page when that tool exists.`,
  },
  {
    id: 'game',
    when: /\b(game|spiel|snake|tetris|pong|platformer|shooter|arcade|puzzle|level|player|enemy|score)\b/i,
    files: /^$/, // only from the task words: a small fix in a game project does not need the checklist
    text: `Game checklist (a finished game, not a prototype):
- Starts straight into a title/"press a key to start" state, then playing, paused (Esc/P), game over with the reason and "press Space/Enter to restart". Restart fully resets state.
- Controls shown on screen; arrow keys AND WASD; input is buffered so fast turns are not lost.
- Visible score, best score, and difficulty that rises over time (speed, more enemies).
- Feedback for every important event: flash, scale pop, particles or color change on hit/pickup/death; smooth movement (interpolate between grid steps).
- Coherent look: dark background with 2-3 accent colors, simple shapes are fine but consistent; camera frames the whole play area.
- No dead code paths: every script that exists is used by a scene; no "TODO"/"implement later".
- Move on a timer (accumulate delta time, step every 100-200 ms), never once per animation frame.
- Build the core loop first and make it playable end to end, then polish. Browser games: run check_page and fix what it reports.`,
  },
  {
    id: 'godot',
    when: /\b(godot|gdscript|\.gd|\.tscn)\b/i,
    files: /(^|\/)project\.godot$|\.(gd|tscn)$/,
    text: `Godot 4 rules (files must load without errors):
- project.godot: config_version=5, [application] run/main_scene="res://<main>.tscn", config/features=PackedStringArray("4.4").
- Simplest reliable structure: main.tscn holds ONE root node with a script; the script builds everything else in _ready() (MeshInstance3D + BoxMesh/SphereMesh + StandardMaterial3D, Camera3D, DirectionalLight3D, WorldEnvironment + Environment, CanvasLayer + Label for UI). Fewer hand-written .tscn files means fewer load errors.
- If you write a .tscn: first line [gd_scene format=3], then [ext_resource type="Script" path="res://x.gd" id="1"], use it as script = ExtResource("1"). Resources (Environment, meshes, materials) are never nodes. parent="." for children of the root, parent="A/B" for deeper ones (every level).
- Godot 4 API only: @onready/@export, CharacterBody3D, instantiate(), await, signal.connect(callable), position/size (no rect_*), randf_range, Time.get_ticks_msec().
- Input: ui_up/ui_down/ui_left/ui_right/ui_accept exist; add WASD with InputMap.action_add_event in _ready.
- Glow look: Environment.glow_enabled = true and StandardMaterial3D emission_enabled with emission_energy_multiplier > 1.`,
  },
  {
    id: 'python',
    when: /\b(python|\.py|flask|django|fastapi|pygame|cli|script)\b/i,
    files: /\.py$/,
    text: `Python quality rules:
- if __name__ == "__main__": main(); argparse for CLIs with --help text; clear error messages instead of tracebacks for user errors.
- Only the standard library unless the task names a package; pygame games: fixed FPS with clock.tick(60), a start and game-over screen.
- Type hints and short docstrings on public functions; no global mutable state beyond constants.
- Write a small test (unittest or pytest style) for the core logic when the task has logic worth testing, and run it.`,
  },
];

const MAX_PACKS = 2;

/** Project file names (shallow, cheap) used to pick packs when the task text alone says little. */
function projectFiles(root) {
  const out = [];
  const walk = (d, depth) => {
    let ents = [];
    try { ents = fs.readdirSync(path.join(root, d), { withFileTypes: true }); } catch (_) { return; }
    for (const e of ents) {
      if (e.name.startsWith('.') || e.name === 'node_modules' || out.length > 400) continue;
      const r = d ? d + '/' + e.name : e.name;
      if (e.isDirectory()) { if (depth < 2) walk(r, depth + 1); } else out.push(r);
    }
  };
  if (root) walk('', 0);
  return out;
}

/** -> pack ids that fit this task (task words first, then project files), at most MAX_PACKS. */
function pickPacks(text, root, { files } = {}) {
  const t = String(text || '');
  const list = files || projectFiles(root);
  const picked = [];
  for (const p of PACKS) if (p.when.test(t)) picked.push(p.id);
  for (const p of PACKS) if (!picked.includes(p.id) && list.some((f) => p.files.test(f))) picked.push(p.id);
  // a Godot game needs godot + game; plain UI words in a Godot task mean the in-game UI, not web design
  if (picked.includes('godot')) return ['godot', ...(picked.includes('game') ? ['game'] : [])].slice(0, MAX_PACKS);
  return picked.slice(0, MAX_PACKS);
}

function knowledgeFor(text, root, opts) {
  const ids = pickPacks(text, root, opts);
  return ids.map((id) => PACKS.find((p) => p.id === id).text).join('\n\n');
}

module.exports = { PACKS, pickPacks, knowledgeFor };
