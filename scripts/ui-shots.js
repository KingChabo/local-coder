#!/usr/bin/env node
'use strict';
// UI driver without a model: launches the real app under xvfb on its own CDP port (9342), feeds synthetic agent events
// into the Live view, measures how smooth the typing is for a 1500-line file, and takes screenshots of the new UI
// (Live view with timeline + replay, setup check, Home) in light and dark theme.
//   node scripts/ui-shots.js [--out $TMPDIR/lc-shots]
// Never touches port 9333 (the user's own running Local Coder); refuses a busy port.
const fs = require('fs');
const os = require('os');
const path = require('path');
const { spawn } = require('child_process');

const argv = process.argv.slice(2);
const APP = (() => { const i = argv.indexOf('--app'); return i >= 0 ? path.resolve(argv[i + 1]) : path.join(__dirname, '..'); })();
const PERF_ONLY = argv.includes('--perf-only'); // only the Live-view typing measurement (works on older versions too)
const OUT = (() => { const i = argv.indexOf('--out'); return i >= 0 ? argv[i + 1] : require('path').join(require('os').tmpdir(), 'lc-shots'); })();
const PORT = 9342;
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

class CDP {
  constructor(ws) { this.ws = ws; this.id = 0; this.pending = new Map(); this.handlers = []; }
  static async connect(url) {
    const ws = new WebSocket(url);
    await new Promise((res, rej) => { ws.onopen = res; ws.onerror = () => rej(new Error('ws error')); });
    const c = new CDP(ws);
    ws.onmessage = (ev) => {
      const m = JSON.parse(ev.data);
      if (m.id && c.pending.has(m.id)) { const { res, rej } = c.pending.get(m.id); c.pending.delete(m.id); m.error ? rej(new Error(m.error.message)) : res(m.result); } else if (m.method) for (const h of c.handlers) h(m);
    };
    return c;
  }
  send(method, params = {}) { const id = ++this.id; return new Promise((res, rej) => { this.pending.set(id, { res, rej }); this.ws.send(JSON.stringify({ id, method, params })); }); }
  async eval(expr) {
    const r = await this.send('Runtime.evaluate', { expression: expr, awaitPromise: true, returnByValue: true });
    if (r.exceptionDetails) throw new Error('eval: ' + ((r.exceptionDetails.exception && r.exceptionDetails.exception.description) || r.exceptionDetails.text));
    return r.result.value;
  }
  async shot(name) { const r = await this.send('Page.captureScreenshot', { format: 'png' }); const f = path.join(OUT, name); fs.writeFileSync(f, Buffer.from(r.data, 'base64')); return f; }
}
async function waitFor(fn, ms, what) { const t0 = Date.now(); for (;;) { let v; try { v = await fn(); } catch (_) { v = false; } if (v) return v; if (Date.now() - t0 > ms) throw new Error('timeout: ' + what); await sleep(250); } }

function bigFile(n) {
  const out = ['extends Node3D', '', '# generated test file'];
  for (let i = 0; i < n; i++) out.push(i % 25 === 0 ? `\nfunc step_${i}(delta: float) -> void:` : `\tvar v${i}: float = sin(delta * ${i}.0) * ${i % 7}.5 + cos(${i}.0)`);
  return out.join('\n') + '\n';
}

(async () => {
  fs.mkdirSync(OUT, { recursive: true });
  if (await fetch(`http://127.0.0.1:${PORT}/json`).then(() => true, () => false)) throw new Error(`port ${PORT} is busy - refusing to attach`);
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'lc-shots-'));
  const proj = path.join(tmp, 'proj'); const cfg = path.join(tmp, 'config');
  fs.mkdirSync(path.join(proj, 'scripts'), { recursive: true }); fs.mkdirSync(cfg, { recursive: true });
  fs.writeFileSync(path.join(proj, 'project.godot'), 'config_version=5\n[application]\nconfig/name="Shots"\n');
  const big = bigFile(1500);
  fs.writeFileSync(path.join(proj, 'scripts/world.gd'), big);
  fs.writeFileSync(path.join(proj, 'scripts/player.gd'), 'extends CharacterBody3D\n\nconst SPEED: float = 5.0\n\nfunc _physics_process(delta: float) -> void:\n\tmove_and_slide()\n');
  fs.writeFileSync(path.join(cfg, 'settings.json'), JSON.stringify({ theme: 'light', autocomplete: false }));
  const proc = spawn('xvfb-run', ['-a', '-s', '-screen 0 1600x1000x24', path.join(APP, 'node_modules/electron/dist/electron'), APP, '--remote-debugging-port=' + PORT, '--no-sandbox', proj], {
    cwd: APP, detached: true, stdio: ['ignore', 'pipe', 'pipe'],
    env: Object.assign({}, process.env, { LOCAL_CODER_CONFIG_DIR: cfg, DISPLAY: '', WAYLAND_DISPLAY: '', XDG_SESSION_TYPE: 'x11' }),
  });
  let log = ''; proc.stdout.on('data', (d) => { log += d; }); proc.stderr.on('data', (d) => { log += d; });
  const errors = [];
  const report = {};
  try {
    const target = await waitFor(async () => (await fetch(`http://127.0.0.1:${PORT}/json`).then((r) => r.json())).find((t) => t.type === 'page' && /index\.html/.test(t.url)), 40000, 'page');
    const cdp = await CDP.connect(target.webSocketDebuggerUrl);
    cdp.handlers.push((m) => { if (m.method === 'Runtime.exceptionThrown') errors.push(JSON.stringify(m.params.exceptionDetails.exception && m.params.exceptionDetails.exception.description || m.params.exceptionDetails.text).slice(0, 300)); });
    await cdp.send('Runtime.enable'); await cdp.send('Page.enable');
    await waitFor(() => cdp.eval('!!(window.monaco && window.LC && LC.state && LC.state.root && LC.live)'), 40000, 'ui');
    await sleep(2500); // setup check toast + home

    for (const theme of PERF_ONLY ? [] : ['light', 'dark']) {
      await cdp.eval(`LC.theme.set('${theme}')`); await sleep(400);
      // ---- Home with setup card
      await cdp.eval(`LC.setView('home')`); await waitFor(() => cdp.eval(`!!document.querySelector('#home-setup .setup-row')`), 15000, 'setup card');
      await sleep(500); await cdp.shot(`home-${theme}.png`);
      // ---- setup modal
      await cdp.eval(`LC.setup.open()`); await waitFor(() => cdp.eval(`document.querySelectorAll('#setup-modal .setup-row').length > 5`), 15000, 'setup modal');
      await sleep(300); await cdp.shot(`setup-${theme}.png`);
      report['setupRows_' + theme] = await cdp.eval(`[...document.querySelectorAll('#setup-modal .setup-row')].map(r => r.dataset.check + ':' + r.className.replace('setup-row s-',''))`);
      await cdp.eval(`document.querySelector('#setup-close').click()`); await sleep(200);
    }
    await cdp.eval(`LC.theme.set('light')`);

    // ---- Live view: a synthetic team task with a 1500-line rewrite, measure frame times while it types
    await cdp.eval(`LC.setView('live')`); await sleep(400);
    const perf = await cdp.eval(`(async () => {
      const send = (e) => LC.live.onEvent(Object.assign({ taskId: 'shot1' }, e));
      const orig = ${JSON.stringify(big)};
      const lines = orig.split('\\n');
      const target = lines.map((l, i) => (i > 300 && i < 1300 && i % 3 === 0) ? l.replace('sin(', 'sinh(') + '  # tuned' : l).join('\\n');
      send({ type: 'subagent', role: 'planner', state: 'done', label: 'Planner', steps: 2 });
      send({ type: 'plan', steps: [{ text: 'Tune world.gd', done: false }, { text: 'Add jump to player.gd', done: false }], current: 0 });
      send({ type: 'subagent', role: 'worker', state: 'start', label: 'Worker 1/2', step: 'Tune world.gd' });
      send({ type: 'activity', kind: 'read', message: 'read scripts/world.gd', path: 'scripts/world.gd', agent: 'Worker 1/2' });
      send({ type: 'text', delta: 'I will tune the wave functions in world.gd.' });
      send({ type: 'file-start', path: 'scripts/world.gd', op: 'write', original: orig, agent: 'Worker 1/2' });
      const frames = []; let last = performance.now(), run = true;
      const loop = (t) => { frames.push(t - last); last = t; if (run) requestAnimationFrame(loop); };
      requestAnimationFrame(loop);
      // stream the new content like the model does: ~40 chars per 50 ms
      const t0 = performance.now();
      for (let n = 0; n < target.length; n += 1200) { send({ type: 'file-preview', path: 'scripts/world.gd', content: target.slice(0, n) }); await new Promise((r) => setTimeout(r, 50)); }
      send({ type: 'file-preview', path: 'scripts/world.gd', content: target });
      send({ type: 'file-done', path: 'scripts/world.gd', ok: true, added: 333, removed: 333 });
      await new Promise((r) => setTimeout(r, 1500));
      run = false;
      const f = frames.slice(2).sort((a, b) => a - b);
      const pct = (p) => +f[Math.min(f.length - 1, Math.floor(f.length * p))].toFixed(1);
      return { frames: f.length, p50: pct(0.5), p95: pct(0.95), max: +f[f.length - 1].toFixed(1), over50: f.filter((x) => x > 50).length, ms: Math.round(performance.now() - t0), lines: target.split('\\n').length };
    })()`);
    report.liveTypingPerf = perf;
    if (PERF_ONLY) { console.log(JSON.stringify(report, null, 1)); return; }
    await cdp.eval(`(() => { const send = (e) => LC.live.onEvent(Object.assign({ taskId: 'shot1' }, e));
      send({ type: 'subagent', role: 'worker', state: 'done', label: 'Worker 1/2', seconds: 41 });
      send({ type: 'plan', steps: [{ text: 'Tune world.gd', done: true }, { text: 'Add jump to player.gd', done: false }], current: 1 });
      send({ type: 'subagent', role: 'worker', state: 'start', label: 'Worker 2/2', step: 'Add jump to player.gd' });
      send({ type: 'file-start', path: 'scripts/player.gd', op: 'edit', original: 'extends CharacterBody3D\\n\\nconst SPEED: float = 5.0\\n\\nfunc _physics_process(delta: float) -> void:\\n\\tmove_and_slide()\\n' });
      send({ type: 'file-preview', path: 'scripts/player.gd', content: 'extends CharacterBody3D\\n\\nconst SPEED: float = 5.0\\n@export var jump_velocity: float = 4.5\\n\\nfunc _physics_process(delta: float) -> void:\\n\\tif Input.is_action_just_pressed("ui_accept") and is_on_floor():\\n\\t\\tvelocity.y = jump_velocity\\n\\tmove_and_slide()\\n' });
      send({ type: 'file-done', path: 'scripts/player.gd', ok: true, added: 3, removed: 0 });
      send({ type: 'command-request', commandId: 'c1', command: 'godot --headless --path . --quit-after 30' });
      send({ type: 'subagent', role: 'worker', state: 'done', label: 'Worker 2/2', seconds: 22 });
      send({ type: 'subagent', role: 'verify', state: 'done', label: 'Checks', clean: true, summary: 'checks clean, pytest passed', tests: 'pass' });
      send({ type: 'subagent', role: 'reviewer', state: 'skipped', label: 'Reviewer', reason: 'tests pass (pytest) and checks are clean' });
      send({ type: 'team-stats', seconds: 75, workers: 2, tps: 11.8, maxContext: 2600, tokens: 1900, calls: 9 });
      send({ type: 'done', summary: 'Done in 2 steps' });
    })()`);
    await sleep(1500);
    await cdp.shot('live-done-light.png');
    // plan card in the chat: folds to the current step + progress bar, remembered
    report.planFold = await cdp.eval(`(async () => {
      const steps = [{ text: 'Add slugify to src/str.js', done: true }, { text: 'Use it in src/app.js', done: false }, { text: 'Add a test', done: false }, { text: 'Run the tests', done: false }];
      localStorage.removeItem('lc.planOpen'); LC.chat.planOpen = null;
      LC.chat.onEvent({ taskId: 'shot1', type: 'plan', steps, current: 1 });
      const open = document.querySelectorAll('#plan .step').length;
      document.querySelector('#plan-toggle').click(); await new Promise((r) => setTimeout(r, 200));
      const folded = document.querySelectorAll('#plan .step').length;
      const stored = localStorage.getItem('lc.planOpen');
      return { open, folded, stored, header: document.querySelector('#plan h4').textContent };
    })()`);
    await cdp.shot('plan-folded-light.png');
    await cdp.eval(`document.querySelector('#plan-toggle').click()`); await sleep(200);
    report.timeline = await cdp.eval(`[...document.querySelectorAll('#live-timeline .lv-tl-i')].map(b => b.textContent)`);
    report.replayEnabled = await cdp.eval(`!document.querySelector('#live-replay').disabled`);
    // click the first edit in the timeline: shows that edit's before/after
    await cdp.eval(`[...document.querySelectorAll('#live-timeline .lv-tl-i.k-edit')][0].click()`); await sleep(600);
    report.afterTimelineClick = await cdp.eval(`({ cur: LC.live.cur, title: document.querySelector('#live .lv-title').textContent })`);
    // replay at 10x, screenshot mid-way, then let it finish
    await cdp.eval(`document.querySelector('#live-speed').value = '10'; document.querySelector('#live-speed').dispatchEvent(new Event('change'))`);
    await cdp.eval(`document.querySelector('#live-replay').click()`); await sleep(1800);
    report.replayMid = await cdp.eval(`({ replaying: !!LC.live.replay, meta: document.querySelector('#live .lv-meta').textContent, button: document.querySelector('#live-replay').textContent })`);
    await cdp.shot('live-replay-light.png');
    await waitFor(() => cdp.eval('!LC.live.replay'), 120000, 'replay end');
    report.replayEnd = await cdp.eval(`({ cur: LC.live.cur, same: LC.live.files.get('scripts/player.gd').model.getValue().includes('jump_velocity') })`);
    await cdp.eval(`LC.theme.set('dark')`); await sleep(500);
    await cdp.shot('live-done-dark.png');
    report.errors = errors;
    // Build mode: helper commentary + steps folded into "Thinking"; error and result stay visible
    report.thinking = await cdp.eval(`(async () => {
      localStorage.removeItem('lc.thinkOpen');
      LC.chat.debugTurn('agent');
      const send = (e) => LC.chat.onEvent(Object.assign({ taskId: 'think1' }, e));
      send({ type: 'subagent', role: 'worker', state: 'start', label: 'Worker 1/2', step: 'Write the snake' });
      send({ type: 'text', delta: 'I will now read the file and then write the snake movement. Let me check the project first. I have verified that everything is correct.' });
      send({ type: 'activity', kind: 'read', message: 'read scripts/snake.gd', path: 'scripts/snake.gd' });
      send({ type: 'activity', kind: 'write', message: 'wrote 180 lines in scripts/snake.gd', path: 'scripts/snake.gd' });
      send({ type: 'activity', kind: 'error', message: 'project.godot has no main scene, so the game cannot start' });
      send({ type: 'subagent', role: 'worker', state: 'done', label: 'Worker 1/2', seconds: 40 });
      send({ type: 'done', summary: 'Built the snake game in scripts/snake.gd and set the main scene. Run it with the Run button.' });
      await new Promise((r) => setTimeout(r, 300));
      const box = document.querySelector('#messages .think-box:last-of-type') || [...document.querySelectorAll('#messages .think-box')].pop();
      const turn = box && box.closest('.msg-ai');
      return { box: !!box, open: box ? box.open : null, summary: box ? box.querySelector('summary').textContent : '', inside: box ? box.querySelectorAll('.tool-row, .bubble').length : 0,
        errorOutside: turn ? [...turn.querySelectorAll('.tool-row.err')].some((r) => !box.contains(r)) : false,
        answerOutside: turn ? !!turn.querySelector('.bubble.answer') && !box.contains(turn.querySelector('.bubble.answer')) : false };
    })()`);
    await cdp.eval(`(() => { const m = document.querySelector('#messages'); m.scrollTop = m.scrollHeight; })()`); await sleep(300);
    await cdp.shot('thinking-folded-light.png');
    console.log(JSON.stringify(report, null, 1));
    console.log('screenshots in ' + OUT);
  } catch (e) {
    console.error('FAILED: ' + e.message + '\n' + log.slice(-1500));
    process.exitCode = 1;
  } finally {
    try { process.kill(-proc.pid, 'SIGTERM'); } catch (_) { /* gone */ }
    await sleep(800);
    try { process.kill(-proc.pid, 'SIGKILL'); } catch (_) { /* gone */ }
  }
})();
