#!/usr/bin/env node
'use strict';
// E2E on a COPY of the Godot game the Godot project: build the index, give the agent a multi-file task through the
// chat UI, watch the live editing view, then verify with the Godot parser.
//   node scripts/e2e-godot-project.js [--model local-coder-reap] [--timeout-min 25] [--fresh-copy] [--proj <dir>]
// Project copy: ~/.cache/local-coder-e2e/project-copy (on disk: /tmp is RAM here). --fresh-copy (or a missing copy) rsyncs
// <your Godot project, --src DIR> into it and commits "base" in the copy. Screenshots: $TMPDIR/lc-godot-project/*.png
// Runs only under xvfb on its own CDP port 9343 (refuses a busy port), never touches <your Godot project, --src DIR>.
const fs = require('fs');
const path = require('path');
const { spawn, execSync, spawnSync } = require('child_process');

function argVal0(k) { const i = process.argv.indexOf(k); return i >= 0 ? process.argv[i + 1] : null; }
const APP = path.join(__dirname, '..');
const OUT = argVal0('--out') || require('path').join(require('os').tmpdir(), 'lc-godot-project');
const CFG = path.join(OUT, 'config');
const PROJ = argVal0('--proj') || path.join(process.env.XDG_CACHE_HOME || path.join(require('os').homedir(), '.cache'), 'local-coder-e2e', 'project-copy');
const SRC = argVal0('--src') || process.env.LC_E2E_GODOT_PROJECT || '';
const GODOT = require('../main/settings').get().godotPath;
const PORT = 9343; // never 9333 (the user's own running Local Coder)
const argv = process.argv.slice(2);
const argVal = (k, d) => { const i = argv.indexOf(k); return i >= 0 ? argv[i + 1] : d; };
const MODEL = argVal('--model', 'local-coder-reap');
const TASK_TIMEOUT = Number(argVal('--timeout-min', '25')) * 60000;
const SHOT_EVERY = 3000;

const sleep = ms => new Promise(r => setTimeout(r, ms));
const results = [];
const metrics = {};
const consoleErrors = [];
const assert = (c, m) => { if (!c) throw new Error(m || 'assertion failed'); };
async function step(name, fn) {
  const t0 = Date.now();
  try { const note = await fn(); const ms = Date.now() - t0; results.push({ name, ok: true, ms }); console.log(`PASS  ${name}  (${ms} ms)${note ? '  - ' + note : ''}`); return true; }
  catch (e) { const ms = Date.now() - t0; results.push({ name, ok: false, ms, err: e.message }); console.log(`FAIL  ${name}  (${ms} ms)  - ${e.message}`); return false; }
}

const TASK = `Add a hunger system to the survival stats of this Godot 4 game. This touches two files.
1. player/stats.gd: add "const MAX_HUNGER := 100.0" and "var hunger := MAX_HUNGER". In tick(), hunger drops by 0.12 per second (0.25 per second while sprinting); when hunger is 0 the player loses 0.5 health per second through _damage(..., "starvation") and health must not regenerate. Eating (consume() case "food") refills hunger by 40, clamped to MAX_HUNGER. Save and load hunger in to_dict() and from_dict(), and reset it in revive().
2. ui/hud.gd: in _paint_vitals() draw a hunger bar just above the stamina bar (same x, 20 px higher, so move the health bar up accordingly), only when st.hunger is below 60, using the existing _bar() and _icon() helpers and an orange colour.
Read both files first and keep the existing code style (tabs, typed GDScript). When you are done, verify that the project still parses by running this command with run_command: ${GODOT} --headless --path . --quit-after 2 2>&1 | grep -E "SCRIPT ERROR|Parse Error|ERROR" | head -20
If it prints errors that mention your changes, fix them.`;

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
const godotErrors = (file) => {
  const r = spawnSync('bash', ['-c', `cd ${PROJ} && timeout 300 ${GODOT} --headless --path . --quit-after 2 2>&1`], { encoding: 'utf8', maxBuffer: 64 << 20 });
  fs.writeFileSync(file, r.stdout || '');
  return (r.stdout || '').split('\n').filter(l => /SCRIPT ERROR|Parse Error|Compile Error|^ERROR/.test(l));
};
const g = (a) => execSync('git -c user.name=test -c user.email=test@example.invalid ' + a, { cwd: PROJ, encoding: 'utf8', maxBuffer: 64 << 20 });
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

async function main() {
  const T0 = Date.now();
  let proc = null, cdp = null;
  const orphansBefore = pids();
  try {
    if (await fetch(`http://127.0.0.1:${PORT}/json`).then(() => true, () => false)) throw new Error(`port ${PORT} is already in use - refusing to attach to it`);
    fs.rmSync(OUT, { recursive: true, force: true });
    fs.mkdirSync(CFG, { recursive: true });
    if (process.argv.includes('--fresh-copy') || !fs.existsSync(path.join(PROJ, '.git'))) {
      console.log(`copying ${SRC} -> ${PROJ} ...`);
      fs.rmSync(PROJ, { recursive: true, force: true });
      fs.mkdirSync(PROJ, { recursive: true });
      const r = spawnSync('rsync', ['-a', '--exclude', 'Claude outputs', SRC + '/', PROJ + '/'], { encoding: 'utf8' });
      if (r.status !== 0) throw new Error('rsync failed: ' + r.stderr);
      if (!fs.existsSync(path.join(PROJ, '.git'))) g('init -q');
      g('add -A'); g('commit -q --allow-empty -m base');
    }
    fs.writeFileSync(path.join(CFG, 'settings.json'), JSON.stringify({ chatModel: MODEL }));
    assert(fs.existsSync(path.join(PROJ, '.git')), 'missing project copy ' + PROJ + ' (see header of task: rsync <your Godot project, --src DIR> and commit "base")');
    g('reset -q --hard HEAD'); g('clean -qfd');  // .godot is ignored, stays (class cache)
    console.log(`Local Coder E2E on the Godot project copy  model=${MODEL}  out=${OUT}`);

    const baseErrs = await (async () => { const e = godotErrors(path.join(OUT, 'godot-base.log')); metrics.godotBaseErrors = e.length; return e; })();
    console.log(`base godot parse errors: ${baseErrs.length}`);

    await step('1. launch app on the the Godot project copy', async () => {
      proc = spawn('xvfb-run', ['-a', '-s', '-screen 0 1600x1000x24', path.join(APP, 'node_modules/electron/dist/electron'), APP,
        '--remote-debugging-port=' + PORT, '--no-sandbox', PROJ], {
        cwd: APP, detached: true, stdio: ['ignore', 'pipe', 'pipe'],
        env: Object.assign({}, process.env, { LOCAL_CODER_CONFIG_DIR: CFG, LOCAL_CODER_TRACE: path.join(OUT, 'agent-trace.txt'), DISPLAY: '', WAYLAND_DISPLAY: '', XDG_SESSION_TYPE: 'x11' }),
      });
      let log = ''; proc.stdout.on('data', d => { log += d; }); proc.stderr.on('data', d => { log += d; });
      proc.on('exit', c => { if (c) console.log('[app exited code ' + c + ']\n' + log.slice(-1500)); });
      const target = await waitFor(async () => (await fetch(`http://127.0.0.1:${PORT}/json`).then(r => r.json())).find(t => t.type === 'page' && /index\.html/.test(t.url)), 40000, 'CDP page target');
      cdp = await CDP.connect(target.webSocketDebuggerUrl);
      cdp.handlers.push(m => {
        if (m.method === 'Runtime.exceptionThrown') consoleErrors.push('exception: ' + JSON.stringify(m.params.exceptionDetails.exception && m.params.exceptionDetails.exception.description || m.params.exceptionDetails.text));
        if (m.method === 'Runtime.consoleAPICalled' && m.params.type === 'error') consoleErrors.push('console.error: ' + m.params.args.map(a => a.value || a.description).join(' ').slice(0, 400));
      });
      await cdp.send('Runtime.enable'); await cdp.send('Page.enable');
      await waitFor(() => cdp.eval(`!!(window.monaco && window.LC && LC.editor && LC.editor.editor && LC.state && LC.state.root)`), 40000, 'editor UI + project');
      await sleep(1500);
      await cdp.shot('01-start.png');
      assert(await cdp.eval('LC.state.root') === PROJ, 'wrong root');
    });
    if (!cdp) throw new Error('app did not start');

    await step('2. build project index', async () => {
      await cdp.eval(`(() => { window.__idx = []; window.api.onIndexProgress(p => window.__idx.push(p)); })()`);
      const t0 = Date.now();
      const r = await cdp.eval(`window.api.buildIndex()`);
      metrics.indexMs = Date.now() - t0; metrics.indexFiles = r.files; metrics.indexChunks = r.chunks;
      const st = await cdp.eval(`window.api.indexStatus()`);
      metrics.indexStatus = st;
      assert(r.chunks > 100, 'too few chunks: ' + JSON.stringify(r));
      return `${r.files} files, ${r.chunks} chunks in ${(metrics.indexMs / 1000).toFixed(1)} s (reported ${r.ms} ms)`;
    });

    await step('3. open player/stats.gd', async () => {
      await cdp.eval(`(async () => { await LC.editor.openFile('player/stats.gd'); return 1; })()`);
      await waitFor(() => cdp.eval(`LC.editor.activePath() === 'player/stats.gd'`), 8000, 'tab active');
      await sleep(600); await cdp.shot('02-open.png');
    });

    await step('4. agent task (chat UI, multi-file)', async () => {
      await cdp.eval(`(() => { window.__ev = []; window.api.onAgentEvent(e => { const c = Object.assign({}, e); if (c.content) c.content = c.content.length; if (c.original) c.original = c.original.length; window.__ev.push(Object.assign({ t: Date.now() }, c)); }); })()`);
      await cdp.eval(`(() => { const ta = document.querySelector('#chat textarea'); ta.focus(); ta.value = ${JSON.stringify(TASK)}; ta.dispatchEvent(new Event('input', {bubbles:true})); })()`);
      const tSend = Date.now();
      await cdp.eval(`document.querySelector('#chat button.send').click()`);
      const seen = { status: false, statusFiles: new Set(), treeHl: false, added: 0, removed: 0, activity: 0, approvals: 0, footer: '', shots: 0 };
      let lastShot = 0, done = false, err = null;
      while (Date.now() - tSend < TASK_TIMEOUT) {
        const s = await cdp.eval(`(() => ({
          status: (document.querySelector('#statusbar .sb.ai-on') || {}).textContent || '',
          hl: [...document.querySelectorAll('#tree .trow.ai-editing, #tree .trow.ai-touched')].map(r => r.dataset.path),
          added: document.querySelectorAll('.monaco-editor .ai-add-line').length,
          removed: document.querySelectorAll('.ai-zone-rem').length,
          act: (document.querySelector('#panel-activity') || {}).childElementCount || 0,
          run: [...document.querySelectorAll('.cmd-card button.btn.primary')].filter(b => !b.disabled && /Yes, run it/.test(b.textContent)).length,
          foot: (document.querySelector('#chat .cfoot span:last-child') || {}).textContent || '',
          done: !LC.chat.running,
        }))()`);
        if (/The AI is writing in/.test(s.status)) { seen.status = true; seen.statusFiles.add(s.status.replace(/.*writing in\s*/, '').replace(/\s*·.*$/, '').trim()); }
        if (s.hl.length) seen.treeHl = true;
        seen.added = Math.max(seen.added, s.added); seen.removed = Math.max(seen.removed, s.removed);
        seen.activity = Math.max(seen.activity, s.act);
        if (/tok\/s/.test(s.foot)) seen.footer = s.foot;
        if (s.run > 0) {
          await cdp.shot(`03-approval-${++seen.approvals}.png`);
          await cdp.eval(`[...document.querySelectorAll('.cmd-card button.btn.primary')].filter(b => !b.disabled && /Yes, run it/.test(b.textContent)).forEach(b => b.click())`);
        }
        if (Date.now() - lastShot > SHOT_EVERY) { lastShot = Date.now(); await cdp.shot(`10-run-${String(++seen.shots).padStart(3, '0')}${s.status ? '-edit' : ''}.png`); }
        const evs = await cdp.eval('window.__ev.filter(e=>e.type==="done"||e.type==="error").map(e=>e.type+":"+(e.message||e.summary||""))');
        if (evs.some(e => e.startsWith('error'))) err = evs.join('; ');
        if (evs.some(e => e.startsWith('done')) && s.done) { done = true; break; }
        await sleep(500);
      }
      metrics.agentMs = Date.now() - tSend;
      await sleep(1500);
      await cdp.shot('20-done.png');
      const evAll = await cdp.eval('window.__ev');
      fs.writeFileSync(path.join(OUT, 'agent-events.json'), JSON.stringify(evAll, null, 1));
      const stats = evAll.filter(e => e.type === 'stats');
      metrics.steps = stats.length;
      metrics.ttftMsPerTurn = stats.map(s => Math.round(s.ttftMs || 0));
      metrics.tpsPerTurn = stats.map(s => +(s.tps || 0).toFixed(1));
      metrics.tpsAvg = stats.length ? +(stats.reduce((a, s) => a + (s.tps || 0), 0) / stats.length).toFixed(2) : 0;
      metrics.promptTokensPerTurn = stats.map(s => s.promptTokens);
      metrics.evalTokensTotal = stats.reduce((a, s) => a + (s.evalTokens || 0), 0);
      const acts = evAll.filter(e => e.type === 'activity');
      metrics.activities = acts.map(e => e.kind + ':' + (e.message || '').slice(0, 90));
      metrics.protocolDeviations = acts.filter(e => e.kind === 'error' || e.kind === 'think').length;
      metrics.errors = evAll.filter(e => e.type === 'error').map(e => e.message);
      metrics.doneSummary = (evAll.filter(e => e.type === 'done').pop() || {}).summary;
      metrics.seen = Object.assign({}, seen, { statusFiles: [...seen.statusFiles] });
      assert(done, 'agent did not finish cleanly' + (err ? ': ' + err : ' (timeout)'));
      const fails = [];
      if (!seen.status) fails.push('status bar never showed "The AI is writing in <file>"');
      if (!seen.treeHl) fails.push('tree never highlighted edited file');
      if (!seen.added) fails.push('no green added-line decorations');
      if (!seen.activity) fails.push('activity log empty');
      if (!stats.length) fails.push('no stats events');
      if (!seen.footer) fails.push('tok/s footer never shown');
      if (fails.length) throw new Error(fails.join('; '));
      return `agent ${(metrics.agentMs / 1000).toFixed(0)} s, ${stats.length} turns, ${metrics.protocolDeviations} deviations`;
    });

    await step('5. change list + diff on disk (>= 2 files, stats.gd + hud.gd)', async () => {
      const ch = await cdp.eval('window.api.listChanges()');
      metrics.changes = ch.map(c => `${c.path}(+${c.added}/-${c.removed})`);
      assert(ch.length >= 2, 'only ' + ch.length + ' changed file(s)');
      assert(ch.some(c => c.path === 'player/stats.gd') && ch.some(c => c.path === 'ui/hud.gd'), 'stats.gd and hud.gd not both changed: ' + metrics.changes.join(','));
      await cdp.shot('21-changes.png');
      // open the first diff via UI for a screenshot
      fs.writeFileSync(path.join(OUT, 'final.diff'), g('diff'));
      return metrics.changes.join(', ');
    });

    await step('6. Godot parse: no new errors vs base', async () => {
      const t0 = Date.now();
      const after = godotErrors(path.join(OUT, 'godot-after.log'));
      metrics.godotAfterErrors = after.length; metrics.godotMs = Date.now() - t0;
      const base = new Set(baseErrs);
      const fresh = after.filter(l => !base.has(l));
      metrics.godotNewErrors = fresh.slice(0, 10);
      assert(fresh.length === 0, `${fresh.length} new error lines: ${fresh.slice(0, 4).join(' | ')}`);
      const d = fs.readFileSync(path.join(OUT, 'final.diff'), 'utf8');
      const q = { stats_hunger_var: /var hunger/.test(d), max_hunger: /MAX_HUNGER/.test(d), starvation: /starvation/.test(d), food_refill: /hunger/.test(d) && /"food"/.test(d), to_dict: /to_dict|"hunger"/.test(d), hud_bar: /st\.hunger/.test(d) };
      metrics.modelQuality = q;
      return `base errors=${baseErrs.length} after=${after.length}; quality ${JSON.stringify(q)}`;
    });

    await step('7. no console errors during run', async () => { assert(consoleErrors.length === 0, consoleErrors.slice(0, 6).join(' | ')); });
  } catch (e) {
    console.log('FATAL ' + e.stack);
    results.push({ name: 'fatal', ok: false, ms: 0, err: e.message });
  } finally {
    await step('8. clean shutdown, no orphan processes', async () => {
      if (cdp) { try { await Promise.race([cdp.send('Browser.close'), sleep(3000)]); } catch { } }
      if (proc) {
        await waitFor(() => proc.exitCode !== null || proc.signalCode, 10000, 'app exit').catch(() => { try { process.kill(-proc.pid, 'SIGTERM'); } catch { } });
        await sleep(1500);
      }
      const left = pids().filter(p => !orphansBefore.includes(p) && ours(p));
      if (left.length) { for (const p of left) { try { process.kill(Number(p), 'SIGKILL'); } catch { } } throw new Error('orphan pids: ' + left.join(',')); }
    });
    console.log('\n===== SUMMARY =====');
    const failed = results.filter(r => !r.ok);
    for (const r of results) console.log((r.ok ? 'PASS ' : 'FAIL ') + r.name + (r.ok ? '' : '  -> ' + r.err));
    console.log('\nMETRICS ' + JSON.stringify(metrics, null, 2));
    console.log(`TOTAL ${((Date.now() - T0) / 1000).toFixed(0)} s   ${failed.length ? failed.length + ' FAILED' : 'ALL PASSED'}`);
    fs.writeFileSync(path.join(OUT, 'result.json'), JSON.stringify({ results, metrics, consoleErrors }, null, 2));
    process.exit(failed.length ? 1 : 0);
  }
}
main();
