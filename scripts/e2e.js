#!/usr/bin/env node
'use strict';
// End-to-end driver for Local Coder. Launches the real Electron app under xvfb with a CDP port,
// drives the renderer like a user, and prints PASS/FAIL per step with timings.
//   node scripts/e2e.js [--model local-coder-reap] [--timeout-min 10]
// Screenshots: $TMPDIR/lc-e2e/*.png
const fs = require('fs');
const path = require('path');
const os = require('os');
const { spawn, execSync, spawnSync } = require('child_process');

const APP = path.join(__dirname, '..');
const OUT = '$TMPDIR/lc-e2e';
const PROJ = path.join(OUT, 'proj');
const CFG = path.join(OUT, 'config');
const PORT = 9341; // never 9333: keep that free for your own running Local Coder
const argv = process.argv.slice(2);
const argVal = (k, d) => { const i = argv.indexOf(k); return i >= 0 ? argv[i + 1] : d; };
const MODEL = argVal('--model', 'local-coder-reap');
const TASK_TIMEOUT = Number(argVal('--timeout-min', '10')) * 60000;

const sleep = ms => new Promise(r => setTimeout(r, ms));
const results = [];
const metrics = {};
const consoleErrors = [];

async function step(name, fn) {
  const t0 = Date.now();
  try {
    const note = await fn();
    const ms = Date.now() - t0;
    results.push({ name, ok: true, ms });
    console.log(`PASS  ${name}  (${ms} ms)${note ? '  - ' + note : ''}`);
    return true;
  } catch (e) {
    const ms = Date.now() - t0;
    results.push({ name, ok: false, ms, err: e.message });
    console.log(`FAIL  ${name}  (${ms} ms)  - ${e.message}`);
    return false;
  }
}
const assert = (c, m) => { if (!c) throw new Error(m || 'assertion failed'); };

// ---------- fixture ----------
function makeProject() {
  fs.rmSync(OUT, { recursive: true, force: true });
  fs.mkdirSync(path.join(PROJ, 'scripts'), { recursive: true });
  fs.mkdirSync(path.join(PROJ, 'tests'), { recursive: true });
  fs.mkdirSync(CFG, { recursive: true });
  fs.writeFileSync(path.join(CFG, 'settings.json'), JSON.stringify({ chatModel: MODEL }));
  fs.writeFileSync(path.join(PROJ, 'project.godot'), 'config_version=5\n\n[application]\n\nconfig/name="E2E Demo"\nrun/main_scene="res://main.tscn"\n');
  fs.writeFileSync(path.join(PROJ, 'scripts/player.gd'), `extends CharacterBody3D
class_name Player

const SPEED: float = 5.0
const GRAVITY: float = 9.8

var health: int = 100
var is_dead: bool = false

signal died


func _physics_process(delta: float) -> void:
	if not is_on_floor():
		velocity.y -= GRAVITY * delta

	var input_dir: Vector2 = Input.get_vector("move_left", "move_right", "move_forward", "move_back")
	var direction: Vector3 = (transform.basis * Vector3(input_dir.x, 0, input_dir.y)).normalized()
	if direction != Vector3.ZERO:
		velocity.x = direction.x * SPEED
		velocity.z = direction.z * SPEED
	else:
		velocity.x = move_toward(velocity.x, 0.0, SPEED)
		velocity.z = move_toward(velocity.z, 0.0, SPEED)

	move_and_slide()


func take_damage(amount: int) -> void:
	if is_dead:
		return
	health -= amount
	if health <= 0:
		is_dead = true
		died.emit()
`);
  fs.writeFileSync(path.join(PROJ, 'scripts/utils.py'), `def add(a, b):
    """Return the sum of a and b."""
    return a + b


def average(values):
    """Mean of a non-empty list."""
    return sum(values) / len(values)
`);
  fs.writeFileSync(path.join(PROJ, 'tests/test_utils.py'), `import os
import sys

sys.path.insert(0, os.path.join(os.path.dirname(__file__), "..", "scripts"))
from utils import add, average


def test_add():
    assert add(2, 3) == 5


def test_average():
    assert average([1, 2, 3]) == 2


if __name__ == "__main__":
    test_add()
    test_average()
    print("ok")
`);
  const g = (a) => execSync('git ' + a, { cwd: PROJ, stdio: 'pipe' });
  g('init -q'); g('config user.email e2e@local'); g('config user.name e2e'); g('add -A'); g('commit -q -m init');
}

// ---------- CDP ----------
class CDP {
  constructor(ws) { this.ws = ws; this.id = 0; this.pending = new Map(); this.handlers = []; }
  static async connect(url) {
    const ws = new WebSocket(url);
    await new Promise((res, rej) => { ws.onopen = res; ws.onerror = () => rej(new Error('ws error')); });
    const c = new CDP(ws);
    ws.onmessage = ev => {
      const m = JSON.parse(ev.data);
      if (m.id && c.pending.has(m.id)) { const { res, rej } = c.pending.get(m.id); c.pending.delete(m.id); m.error ? rej(new Error(m.error.message)) : res(m.result); }
      else if (m.method) for (const h of c.handlers) h(m);
    };
    return c;
  }
  send(method, params = {}) {
    const id = ++this.id;
    return new Promise((res, rej) => { this.pending.set(id, { res, rej }); this.ws.send(JSON.stringify({ id, method, params })); });
  }
  async eval(expr) {
    const r = await this.send('Runtime.evaluate', { expression: expr, awaitPromise: true, returnByValue: true });
    if (r.exceptionDetails) throw new Error('eval: ' + (r.exceptionDetails.exception && r.exceptionDetails.exception.description || r.exceptionDetails.text));
    return r.result.value;
  }
  async shot(name) {
    const r = await this.send('Page.captureScreenshot', { format: 'png' });
    fs.writeFileSync(path.join(OUT, name), Buffer.from(r.data, 'base64'));
    return path.join(OUT, name);
  }
}

async function waitFor(fn, timeoutMs, what, every = 300) {
  const t0 = Date.now();
  for (;;) {
    let v; try { v = await fn(); } catch (e) { v = false; }
    if (v) return v;
    if (Date.now() - t0 > timeoutMs) throw new Error('timeout waiting for ' + what);
    await sleep(every);
  }
}

const disk = rel => fs.readFileSync(path.join(PROJ, rel), 'utf8');

async function main() {
  const T0 = Date.now();
  let proc = null, cdp = null;
  const orphansBefore = pids();
  try {
    if (await fetch(`http://127.0.0.1:${PORT}/json`).then(() => true, () => false)) throw new Error(`port ${PORT} is already in use (another Local Coder with a debug port?) - refusing to attach to it`);
    makeProject();
    console.log(`Local Coder E2E  model=${MODEL}  out=${OUT}`);

    // ---- launch
    ok1: {
      const okLaunch = await step('1. launch app under xvfb + CDP', async () => {
        proc = spawn('xvfb-run', ['-a', '-s', '-screen 0 1600x1000x24', path.join(APP, 'node_modules/electron/dist/electron'), APP,
          '--remote-debugging-port=' + PORT, '--no-sandbox', PROJ], {
          cwd: APP, detached: true, stdio: ['ignore', 'pipe', 'pipe'],
          env: Object.assign({}, process.env, { LOCAL_CODER_CONFIG_DIR: CFG, LOCAL_CODER_TRACE: path.join(OUT, 'agent-trace.txt'), DISPLAY: '', WAYLAND_DISPLAY: '', XDG_SESSION_TYPE: 'x11' }),
        });
        let log = ''; proc.stdout.on('data', d => { log += d; }); proc.stderr.on('data', d => { log += d; });
        proc.on('exit', c => { if (c) console.log('[app exited code ' + c + ']\n' + log.slice(-1500)); });
        main.log = () => log;
        const target = await waitFor(async () => {
          const r = await fetch(`http://127.0.0.1:${PORT}/json`).then(r => r.json());
          return r.find(t => t.type === 'page' && /index\.html/.test(t.url));
        }, 40000, 'CDP page target');
        cdp = await CDP.connect(target.webSocketDebuggerUrl);
        cdp.handlers.push(m => {
          if (m.method === 'Runtime.exceptionThrown') consoleErrors.push('exception: ' + JSON.stringify(m.params.exceptionDetails.exception && m.params.exceptionDetails.exception.description || m.params.exceptionDetails.text));
          if (m.method === 'Runtime.consoleAPICalled' && m.params.type === 'error') consoleErrors.push('console.error: ' + m.params.args.map(a => a.value || a.description).join(' ').slice(0, 400));
          if (m.method === 'Log.entryAdded' && m.params.entry.level === 'error') consoleErrors.push('log: ' + m.params.entry.text + ' ' + (m.params.entry.url || ''));
        });
        await cdp.send('Runtime.enable'); await cdp.send('Log.enable'); await cdp.send('Page.enable');
        await waitFor(() => cdp.eval(`!!(window.monaco && window.LC && LC.editor && LC.editor.editor && LC.state && LC.state.root)`), 40000, 'editor UI + project');
        await sleep(1500);
        await cdp.shot('01-start.png');
      });
      if (!okLaunch) break ok1;

      await step('2. no console errors at startup', async () => {
        assert(consoleErrors.length === 0, 'errors: ' + consoleErrors.join(' | '));
      });
      await step('2b. project loaded, tree shows files', async () => {
        const rows = await cdp.eval(`[...document.querySelectorAll('#tree .trow')].map(r=>r.dataset.path)`);
        assert(rows.includes('scripts') && rows.includes('project.godot'), 'tree rows: ' + rows.join(','));
        const root = await cdp.eval('LC.state.root'); assert(root === PROJ, 'root=' + root);
      });

      // ---- open file
      await step('3. open scripts/player.gd, language gdscript', async () => {
        await cdp.eval(`document.querySelector('#tree .trow[data-path="scripts"]').click()`);
        await waitFor(() => cdp.eval(`!!document.querySelector('#tree .trow[data-path="scripts/player.gd"]')`), 5000, 'tree entry');
        await cdp.eval(`document.querySelector('#tree .trow[data-path="scripts/player.gd"]').click()`);
        await waitFor(() => cdp.eval(`LC.editor.activePath() === 'scripts/player.gd'`), 5000, 'tab active');
        const info = await cdp.eval(`({lang: LC.editor.editor.getModel().getLanguageId(), lines: LC.editor.editor.getModel().getLineCount(), vis: document.querySelector('.monaco-editor .view-lines').innerText.slice(0,60)})`);
        assert(info.lang === 'gdscript', 'language=' + info.lang);
        assert(info.lines > 30, 'lines=' + info.lines);
        await sleep(500); await cdp.shot('02-open-player.png');
        return `lines=${info.lines}`;
      });

      // ---- autocomplete
      await step('4. FIM autocomplete (api.fim + ghost text)', async () => {
        // direct IPC measurement
        const src = disk('scripts/player.gd');
        const idx = src.indexOf('\tmove_and_slide()') + '\tmove_and_slide()\n\n\nfunc take_damage(amount: int) -> void:\n\tif is_dead:\n\t\treturn\n'.length;
        const r = await cdp.eval(`window.api.fim({prefix: ${JSON.stringify(src.slice(0, idx))} + '\\thealth -= ', suffix: ${JSON.stringify(src.slice(idx))}, path: 'scripts/player.gd', requestId: 'e2e-1'})`);
        assert(r && typeof r.text === 'string' && r.text.length > 0, 'fim returned empty: ' + JSON.stringify(r));
        metrics.fimIpcMs = r.ms; metrics.fimText = r.text.slice(0, 60);
        // second call = warm
        const r2 = await cdp.eval(`window.api.fim({prefix: ${JSON.stringify(src.slice(0, idx))} + '\\thealth -= am', suffix: ${JSON.stringify(src.slice(idx))}, path: 'scripts/player.gd', requestId: 'e2e-2'})`);
        metrics.fimWarmMs = r2.ms;
        // ghost text in Monaco: put cursor at end of "health -= amount" line, type chars, trigger
        await cdp.eval(`(() => { const ed = LC.editor.editor; const m = ed.getModel(); const ln = m.getLineCount() - 4; ed.focus(); ed.setPosition({lineNumber: ln, column: m.getLineMaxColumn(ln)}); ed.revealLineInCenter(ln); })()`);
        const t0 = Date.now();
        await cdp.eval(`LC.editor.editor.trigger('e2e','type',{text:'\\n\\t\\t'}) , LC.editor.editor.trigger('e2e','type',{text:'pr'}), LC.editor.editor.trigger('e2e','editor.action.inlineSuggest.trigger',{})`);
        const ghost = await waitFor(() => cdp.eval(`(() => { const g = document.querySelector('.ghost-text, .ghost-text-decoration, .ghost-text-decoration-preview'); return g ? g.textContent || 'present' : false; })()`), 60000, 'ghost text', 200);
        metrics.ghostMs = Date.now() - t0;
        await sleep(300); await cdp.shot('02b-ghost.png');
        // revert editor edits (don't leave dirty)
        await cdp.eval(`(() => { const ed = LC.editor.editor; ed.trigger('e2e','editor.action.inlineSuggest.hide',{}); ed.getModel().undo(); ed.getModel().undo(); ed.getModel().undo(); })()`);
        return `ipc=${r.ms}ms warm=${r2.ms}ms ghost-visible=${metrics.ghostMs}ms text=${JSON.stringify(String(ghost).slice(0, 40))}`;
      });

      // ---- agent
      await step('5. agent task (chat UI)', async () => {
        // Make sure the player.gd tab is clean
        await cdp.eval(`(async()=>{ if (LC.editor.active && LC.editor.active.dirty) { await LC.editor.reloadFromDisk(LC.editor.active.path); } })()`);
        await cdp.eval(`(() => { window.__ev = []; window.api.onAgentEvent(e => { const c = Object.assign({}, e); if (c.content) c.content = c.content.length; if (c.original) c.original = c.original.length; window.__ev.push(Object.assign({ t: Date.now() }, c)); }); })()`);
        const prompt = 'Add a jump to scripts/player.gd: an exported jump_velocity of 4.5 and jump when ui_accept is pressed while on the floor. Also add a function clamp_score(x) to scripts/utils.py that clamps to 0..100 and a test for it in tests/test_utils.py, then run the tests.';
        await cdp.eval(`(() => { const ta = document.querySelector('#chat textarea'); ta.focus(); ta.value = ${JSON.stringify(prompt)}; ta.dispatchEvent(new Event('input', {bubbles:true})); })()`);
        const tSend = Date.now();
        await cdp.eval(`document.querySelector('#chat button.send').click()`);
        const seen = { status: false, treeHl: false, added: 0, activity: 0, approved: false, shots: 0 };
        const shotNames = [];
        let lastShot = 0, done = false, err = null;
        while (Date.now() - tSend < TASK_TIMEOUT) {
          // sample UI
          const s = await cdp.eval(`(() => ({
            status: (document.querySelector('#statusbar .sb.ai-on') || {}).textContent || '',
            hl: document.querySelectorAll('#tree .trow.ai-editing, #tree .trow.ai-touched').length,
            added: document.querySelectorAll('.monaco-editor .ai-add-line').length,
            act: (document.querySelector('#panel-activity') || {}).childElementCount || 0,
            run: [...document.querySelectorAll('.cmd-card button.btn.primary')].filter(b => !b.disabled && /Yes, run it/.test(b.textContent)).length,
            bubbles: document.querySelectorAll('#messages .msg-ai .bubble').length,
            plan: !!document.querySelector('#plan:not([hidden]) .card .step'),
            done: !LC.chat.running,
            ev: window.__ev.length,
          }))()`);
          if (/The AI is writing in/.test(s.status)) seen.status = true;
          if (s.hl > 0) seen.treeHl = true;
          seen.added = Math.max(seen.added, s.added);
          seen.activity = Math.max(seen.activity, s.act);
          seen.bubbles = Math.max(seen.bubbles || 0, s.bubbles); if (s.plan) seen.plan = true;
          if (s.run > 0) {
            await cdp.shot(`02-approval-${++seen.shots}.png`);
            await cdp.eval(`[...document.querySelectorAll('.cmd-card button.btn.primary')].filter(b => !b.disabled && /Yes, run it/.test(b.textContent)).forEach(b => b.click())`);
            seen.approved = true;
          }
          if (Date.now() - lastShot > 2000 && (s.status || s.hl)) { lastShot = Date.now(); const n = `02-stream-${String(++seen.shots).padStart(2, '0')}.png`; await cdp.shot(n); shotNames.push(n); }
          const evs = await cdp.eval('window.__ev.filter(e=>e.type==="done"||e.type==="error").map(e=>e.type+":"+(e.message||""))');
          if (evs.some(e => e.startsWith('error'))) err = evs.join('; ');
          if (evs.some(e => e.startsWith('done')) && s.done) { done = true; break; }
          if (err && s.done) break;
          await sleep(500);
        }
        metrics.agentMs = Date.now() - tSend;
        await sleep(1200);
        await cdp.shot('03-done.png');
        const evAll = await cdp.eval('window.__ev');
        fs.writeFileSync(path.join(OUT, 'agent-events.json'), JSON.stringify(evAll, null, 1));
        const stats = evAll.filter(e => e.type === 'stats');
        metrics.statsEvents = stats.length;
        if (stats.length) {
          metrics.ttftMs = stats[0].ttftMs; metrics.ttftAvgMs = Math.round(stats.reduce((a, s) => a + (s.ttftMs || 0), 0) / stats.length);
          metrics.tpsAvg = +(stats.reduce((a, s) => a + (s.tps || 0), 0) / stats.length).toFixed(2);
          metrics.promptTokens = stats.map(s => s.promptTokens);
        }
        metrics.steps = stats.length;
        metrics.toolActivities = evAll.filter(e => e.type === 'activity').map(e => e.kind + ':' + (e.message || '').slice(0, 70));
        metrics.errors = evAll.filter(e => e.type === 'error').map(e => e.message);
        assert(done, 'agent did not finish cleanly' + (err ? ': ' + err : ' (timeout)'));
        const fails = [];
        if (!seen.status) fails.push('status bar (#statusbar .sb.ai-on) never showed "The AI is writing in <file>"');
        if (!seen.treeHl) fails.push('tree never highlighted edited file');
        if (!seen.added) fails.push('no green added-line decorations seen');
        if (!seen.activity) fails.push('activity log empty');
        if (!seen.approved) fails.push('no approval card seen');
        if (!seen.bubbles) fails.push('no chat bubble (.msg-ai .bubble) rendered');
        metrics.planCardSeen = !!seen.plan;
        if (evAll.some(e => e.type === 'plan') && !seen.plan) fails.push('model wrote a plan but #plan card never rendered');
        if (!stats.length) fails.push('no stats events (tok/s, TTFT) received');
        if (fails.length) throw new Error(fails.join('; '));
        return `agent ${(metrics.agentMs / 1000).toFixed(0)} s, stream shots=${shotNames.length}, added-lines=${seen.added}`;
      });

      await step('5b. files changed on disk, tests ran, change list >= 2 files', async () => {
        const rd = f => { try { return disk(f); } catch { return ''; } };
        const p = rd('scripts/player.gd'), u = rd('scripts/utils.py'), t = rd('tests/test_utils.py');
        // DATA-LOSS GUARD: every file that existed before the run must still exist, unless the app lists it as deleted in the change list
        // (so the user can see and undo it). A silent disappearance is a bug.
        const chAll = await cdp.eval('window.api.listChanges()');
        const gone = ['project.godot', 'scripts/player.gd', 'scripts/utils.py', 'tests/test_utils.py'].filter(f => !fs.existsSync(path.join(PROJ, f)));
        metrics.preExistingMissingAfterRun = gone;
        const silent = gone.filter(f => !chAll.some(c => c.path === f && c.deleted));
        assert(silent.length === 0, 'pre-existing file(s) vanished without showing up as deleted in the change list: ' + silent.join(', '));
        // integration check: the AI's edits really reached the disk (>= 2 of the 3 requested files differ from the commit)
        const changedFiles = ['scripts/player.gd', 'scripts/utils.py', 'tests/test_utils.py'].filter(f => rd(f) !== execSync('git show HEAD:' + f, { cwd: PROJ, encoding: 'utf8' }));
        assert(changedFiles.length >= 2, 'only ' + changedFiles.length + ' file(s) changed on disk');
        // model-quality checks (reported, not failing: depend on how good the local model is that day)
        const q = { jump_velocity_4_5: /jump_velocity/.test(p) && /4\.5/.test(p), ui_accept: /ui_accept/.test(p), clamp_score_fn: /def clamp_score/.test(u), clamp_score_test: /clamp_score/.test(t) };
        metrics.modelQuality = q;
        const ch = chAll;
        assert(ch.length >= 2, 'changes list has ' + ch.length);
        const cmdOut = await cdp.eval(`[...document.querySelectorAll('.cmd-card .out')].map(o => o.textContent).join('\\n---\\n')`);
        assert(cmdOut.trim().length > 0, 'command card has no streamed output');
        metrics.cmdOutput = cmdOut.slice(0, 300);
        const r = spawnSync('python3', ['-m', 'pytest', '-q'], { cwd: PROJ, encoding: 'utf8' });
        metrics.pytestAfter = (r.stdout || '').trim().split('\n').slice(-2).join(' | ');
        // Problems tab is the default bottom tab and renders without errors; the plan card (if any) too
        const pr = await cdp.eval(`({tab: !!document.querySelector('#btab-problems.active'), shown: !document.querySelector('#panel-problems').hidden, ok: !!document.querySelector('#panel-problems .prob-ok'), probs: document.querySelectorAll('#panel-problems .prob').length, foot: !!document.querySelector('#panel-problems .prob-foot'), badge: (document.querySelector('#prob-count')||{}).textContent || ''})`);
        assert(pr.tab && pr.shown, 'Problems is not the default bottom tab: ' + JSON.stringify(pr));
        assert(pr.foot && (pr.ok || pr.probs > 0), 'Problems panel did not render: ' + JSON.stringify(pr));
        metrics.problems = pr;
        await cdp.shot('04-changes.png');
        return `model-quality ${JSON.stringify(q)}; changes=${ch.map(c => c.path + '(+' + c.added + '/-' + c.removed + ')').join(', ')}; pytest: ${metrics.pytestAfter}`;
      });

      // ---- reject / accept
      await step('6. reject one file -> disk reverted; accept the rest', async () => {
        const before = await cdp.eval('window.api.listChanges()');
        const target = before.find(c => c.path === 'scripts/utils.py' && !c.isNew) || before.find(c => !c.isNew) || before[0];
        const orig = execSync(`git show HEAD:${target.path}`, { cwd: PROJ, encoding: 'utf8' });
        // click the "Discard this file" button in that row of the changes card (UI)
        await waitFor(() => cdp.eval(`!!document.querySelector('#changes .chg')`), 5000, 'changes card rows');
        await cdp.eval(`(() => { const row = [...document.querySelectorAll('#changes .chg')].find(r => r.title === ${JSON.stringify(target.path)}); row.querySelector('button.mini.no').click(); })()`);
        await waitFor(() => { try { return disk(target.path) === orig; } catch { return false; } }, 8000, 'reverted disk content for ' + target.path);
        await sleep(600);
        const after = await cdp.eval('window.api.listChanges()');
        assert(!after.some(c => c.path === target.path), 'rejected file still in change list');
        await cdp.shot('05-after-reject.png');
        if (after.length) {
          await cdp.eval(`(() => { const b = [...document.querySelectorAll('#changes .chg-foot button')].find(b => /Keep all/.test(b.textContent)); b.click(); })()`);
          await waitFor(async () => (await cdp.eval('window.api.listChanges()')).length === 0, 8000, 'changes cleared after Keep all');
        }
        // "Discard all" must ask first (destructive): nothing may change until confirmed
        const ck = await cdp.eval('window.api.listCheckpoints()');
        await cdp.shot('06-after-accept.png');
        return `rejected ${target.path}; checkpoints=${ck.length}`;
      });

      await step('6b. destructive buttons ask first (Discard all / Back to before)', async () => {
        // Create a fresh change through the API-less path: write a file directly via the tracker is not exposed, so use the UI-level
        // confirm helper contract: the buttons call LC.confirmDialog. Check that source wiring exists and that a dialog opens and cancels.
        const src = fs.readFileSync(path.join(APP, 'renderer/chat.js'), 'utf8');
        assert(/confirmDialog\('Discard all changes\?'/.test(src) && /confirmDialog\('Go back to before\?'/.test(src), 'confirm dialogs missing in chat.js');
        const opened = await cdp.eval(`(async () => { const p = LC.confirmDialog('t', 'b', 'OK', true); await new Promise(r => setTimeout(r, 200)); const has = !!document.querySelector('#overlays .modal, #overlays .modal-back'); const cancel = [...document.querySelectorAll('#overlays button')].find(b => !/OK/.test(b.textContent)); if (cancel) cancel.click(); return { has, res: await p }; })()`);
        assert(opened.has && opened.res === false, 'confirm dialog did not open/cancel: ' + JSON.stringify(opened));
      });

      // ---- settings
      await step('7. settings modal + Ollama health green', async () => {
        await cdp.eval(`document.querySelector('#btn-settings').click()`);
        await waitFor(() => cdp.eval(`!!document.querySelector('.set-back .modal')`), 5000, 'settings modal');
        await waitFor(() => cdp.eval(`document.querySelectorAll('.set-back .health-row .dot').length >= 3`), 20000, 'health rows');
        const hd = await cdp.eval(`[...document.querySelectorAll('.set-back .health-row')].map(r => r.querySelector('.dot').className + '|' + r.textContent)`);
        await sleep(300); await cdp.shot('07-settings.png');
        // chat + autocomplete model must be ready (dot has no 'off'); index model is optional
        assert(hd.length >= 3 && hd.slice(0, 2).every(x => !/\boff\b/.test(x.split('|')[0])), 'health: ' + hd.join(' ; '));
        await cdp.eval(`document.querySelector('.set-back .set-head .icon-btn').click()`);
        return hd.map(x => x.split('|')[1]).join(', ');
      });

      await step('8a. no console errors during whole run', async () => {
        assert(consoleErrors.length === 0, consoleErrors.slice(0, 6).join(' | '));
      });
    }
  } catch (e) {
    console.log('FATAL ' + e.stack);
    results.push({ name: 'fatal', ok: false, ms: 0, err: e.message });
  } finally {
    // ---- shutdown
    await step('8. clean shutdown, no orphan processes', async () => {
      if (cdp) { try { await Promise.race([cdp.send('Browser.close'), sleep(3000)]); } catch { } }
      if (proc) {
        await waitFor(() => proc.exitCode !== null || proc.signalCode, 10000, 'app exit').catch(() => { try { process.kill(-proc.pid, 'SIGTERM'); } catch { } });
        await sleep(1500);
      }
      const left = pids().filter(p => !orphansBefore.includes(p) && ours(p));
      if (left.length) { for (const p of left) { try { process.kill(Number(p), 'SIGKILL'); } catch { } } throw new Error('orphan pids: ' + left.join(',') + ' ' + left.map(cmdline).join(' ; ').slice(0, 300)); }
      const llama = spawnSync('pgrep', ['-f', 'llama-server'], { encoding: 'utf8' }).stdout.trim();
      return 'no leftover electron/xvfb processes' + (llama ? ' (llama-server pids present: ' + llama.replace(/\n/g, ',') + ')' : '');
    });
    global.__summary = true;
    console.log('\n===== SUMMARY =====');
    const failed = results.filter(r => !r.ok);
    for (const r of results) console.log((r.ok ? 'PASS ' : 'FAIL ') + r.name + (r.ok ? '' : '  -> ' + r.err));
    console.log('\nMETRICS ' + JSON.stringify(metrics, null, 2));
    console.log(`TOTAL ${((Date.now() - T0) / 1000).toFixed(0)} s   ${failed.length ? failed.length + ' FAILED' : 'ALL PASSED'}`);
    console.log('Screenshots: ' + OUT);
    fs.writeFileSync(path.join(OUT, 'result.json'), JSON.stringify({ results, metrics, consoleErrors }, null, 2));
    process.exit(failed.length ? 1 : 0);
  }
}

function pids() {
  const r = spawnSync('pgrep', ['-f', `${APP}/node_modules/electron/dist/electron|Xvfb :|xvfb-run`], { encoding: 'utf8' });
  return r.stdout.split('\n').filter(Boolean).filter(p => p !== String(process.pid));
}
function cmdline(p) { try { return fs.readFileSync(`/proc/${p}/cmdline`, 'utf8').replace(/\0/g, ' ').slice(0, 100); } catch { return ''; } }
/** Only processes of THIS test run: its config dir / CDP port (Electron) or its private Xvfb. Never the user's own app. */
function ours(p) {
  let c = '', exe = '';
  try { c = fs.readFileSync(`/proc/${p}/cmdline`, 'utf8').replace(/\0/g, ' '); exe = fs.readlinkSync(`/proc/${p}/exe`); } catch { return false; }
  if (/electron/.test(exe)) return c.includes(CFG) || c.includes('--remote-debugging-port=' + PORT);
  if (/Xvfb|bash|dash/.test(exe)) return /Xvfb|xvfb-run/.test(c) && c.includes('1600x1000x24');
  return false;
}

process.on('exit', c => { if (!results.some(r => r.name === 'fatal') && !global.__summary) console.log('[e2e exiting early, code ' + c + ']'); });
main();
