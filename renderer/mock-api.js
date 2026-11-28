// Fake window.api for developing/testing the UI in a plain browser. Installed ONLY when window.api is undefined.
(function () {
  if (window.api) return;
  const LD = window.LineDiff;
  const listeners = { fs: [], agent: [], idx: [], term: [], exit: [], proj: [] };
  const emit = (k, ...a) => listeners[k].forEach(f => { try { f(...a); } catch (e) { console.error(e); } });
  const sleep = ms => new Promise(r => setTimeout(r, ms));
  let root = /[?&]project/.test(location.search) ? '/home/demo/demo-game' : null, taskSeq = 0, cmdSeq = 0, ckptSeq = 0, fimCancel = new Set(), cmdWait = new Map(), stopped = false;
  const disk = {
    'project.godot': 'config_version=5\n[application]\nconfig/name="Demo Game"\n',
    'README.md': '# Demo Game\n\nA tiny arctic platformer.\n',
    'scripts/player.gd': 'extends CharacterBody2D\n\nconst SPEED = 200.0\nvar health = 100\n\nfunc _physics_process(delta):\n\tvar dir = Input.get_vector("left", "right", "up", "down")\n\tvelocity = dir * SPEED\n\tmove_and_slide()\n\nfunc take_damage(amount):\n\thealth -= amount\n\tprint("ouch")\n',
    'scripts/enemy.gd': 'extends Node2D\n\nvar speed = 60\n\nfunc _process(delta):\n\tposition.x += speed * delta\n',
    'src/main.py': 'def main():\n    print("hello")\n\nif __name__ == "__main__":\n    main()\n',
    'web/index.html': '<!doctype html>\n<html><body><h1>Hi</h1></body></html>\n',
    'web/style.css': 'body { background: #111; color: #eee; }\n',
    'notes.txt': 'todo: boss fight\n',
  };
  const base = {}, isNew = new Set(), ckpts = [], staged = new Set(['README.md']);
  let settings = { backend: 'ollama', ollamaUrl: 'http://127.0.0.1:11434', chatModel: 'qwen3-coder:30b', fimModel: 'qwen2.5-coder:1.5b', draftModel: '', embedModel: 'nomic-embed-text', llamacppVariant: 'cpu', gpuLayers: 0, threads: 6, contextSize: 16384, kvCacheType: 'q8_0', temperature: 0.2, autocomplete: true, autocompleteDelayMs: 120, autocompleteMaxTokens: 64, keepAlive: '30m', theme: (() => { try { return JSON.parse(localStorage.getItem('lc.theme')) || 'system'; } catch { return 'system'; } })(), autoCheck: true, allowedCommands: [] };
  let problems = [{ path: 'scripts/enemy.gd', line: 5, col: 1, severity: 'error', message: 'Identifier "MAX_SPEED" not declared in the current scope.', source: 'godot' }, { path: 'scripts/player.gd', line: 12, severity: 'warning', message: 'The local variable "dir" is shadowing an already-declared variable.', source: 'godot' }];
  const history = [{ root: '/home/demo/demo-game', request: 'Add a hunger system', summary: 'Hunger system added', files: 2, time: Date.now() - 3600e3 }, { root: '/home/demo/arctic-game', request: 'Fix the inventory bug', summary: 'Inventory bug found and fixed', files: 1, time: Date.now() - 3 * 86400e3 }, { root: '/home/demo/horror-game', request: 'Explain the AI code', summary: 'Explained enemy AI', files: 0, time: Date.now() - 5 * 86400e3 }];
  listeners.prob = []; listeners.run = [];
  let runCmd = null, runSeq = 0; const runs = new Map();
  const MOCK_PLANS = () => [
    ...(runCmd ? [{ id: 'saved', label: 'Saved command', command: runCmd, cwd: '.', kind: 'project', available: true }] : []),
    { id: 'godot', label: 'Godot game', command: 'godot --path .', cwd: '.', kind: 'project', available: true, gui: true },
    { id: 'npm-start', label: 'npm start', command: 'npm start', cwd: '.', kind: 'project', available: false, missing: 'npm', installHint: 'sudo apt install npm' },
  ];
  const FILE_PLANS = rel => { const e = (/\.([^./]+)$/.exec(rel || '') || [])[1]; const m = { py: ['python3', 'python3', true], gd: ['Godot project', 'godot --path .', true], html: ['Open in browser', 'xdg-open ' + rel, true], rb: ['ruby', 'ruby', false, 'ruby', 'sudo apt install ruby-full'], js: ['node', 'node', true] }[e]; return m ? [{ id: 'file:' + rel, label: m[0] + ' ' + rel, command: (m[1] === m[0] ? m[1] + ' ' + rel : m[1]), cwd: '.', kind: 'file', available: m[2], missing: m[3], installHint: m[4] }] : []; };

  function tree() {
    const rootN = { name: 'demo-game', path: '', type: 'dir', children: [] };
    for (const p of Object.keys(disk).sort()) {
      const parts = p.split('/'); let cur = rootN, acc = '';
      parts.forEach((part, i) => {
        acc = acc ? acc + '/' + part : part;
        if (i === parts.length - 1) cur.children.push({ name: part, path: acc, type: 'file' });
        else { let d = cur.children.find(c => c.name === part && c.type === 'dir'); if (!d) { d = { name: part, path: acc, type: 'dir', children: [] }; cur.children.push(d); } cur = d; }
      });
    }
    return rootN;
  }
  const lines = t => (t === '' ? [] : t.split('\n'));
  function pathHunks(p) { const b = base[p]; if (b === undefined) return []; return LD.hunks(b, disk[p] == null ? '' : disk[p], 3); }
  function cleanBase() { for (const p of Object.keys(base)) if (!pathHunks(p).length && (disk[p] === base[p] || (isNew.has(p) && disk[p] == null))) { delete base[p]; isNew.delete(p); } }
  function recordWrite(p, content, ck) { if (!(p in base)) { base[p] = disk[p] == null ? '' : disk[p]; if (disk[p] == null) isNew.add(p); } if (ck && !(p in ck.pre)) ck.pre[p] = disk[p] == null ? null : disk[p]; disk[p] = content; emit('fs', [p]); }
  function applyHunk(textArr, h, side) { // side 'new': replace old side with new side in base; 'old': replace new side with old side in disk
    const a = textArr.slice();
    const oldL = h.lines.filter(l => l[0] !== '+').map(l => l.slice(1)), newL = h.lines.filter(l => l[0] !== '-').map(l => l.slice(1));
    if (side === 'new') { const st = h.oldLines ? h.oldStart - 1 : h.oldStart; a.splice(st, h.oldLines, ...newL); } else { const st = h.newLines ? h.newStart - 1 : h.newStart; a.splice(st, h.newLines, ...oldL); }
    return a.join('\n');
  }
  function changes() {
    cleanBase();
    return Object.keys(base).map(p => { const hunks = pathHunks(p); let a = 0, r = 0; hunks.forEach(h => h.lines.forEach(l => { if (l[0] === '+') a++; else if (l[0] === '-') r++; })); return { path: p, added: a, removed: r, hunks }; }).filter(c => c.hunks.length);
  }

  const NEW_PLAYER = 'extends CharacterBody2D\nclass_name Player\n\nsignal died\n\n@export var speed: float = 220.0\n@export var jump_velocity := -380.0\n@onready var sprite: Sprite2D = $Sprite2D\nvar health: int = 100\n\nfunc _physics_process(delta: float) -> void:\n\tvar dir := Input.get_vector("left", "right", "up", "down")\n\tvelocity = dir * speed\n\tif Input.is_action_just_pressed("jump") and is_on_floor():\n\t\tvelocity.y = jump_velocity\n\tmove_and_slide()\n\nfunc take_damage(amount: int) -> void:\n\thealth -= amount\n\t# TODO: flash sprite on %HitFlash\n\tif health <= 0:\n\t\tdied.emit()\n\t\tqueue_free()\n';
  const NEW_HUD = 'extends CanvasLayer\n\n@onready var bar: ProgressBar = %HealthBar\n\nfunc set_health(value: int) -> void:\n\tbar.value = value\n\tprint("health: ", value)\n';

  async function streamFile(tid, p, content, op, ck, ms) {
    const original = disk[p] == null ? '' : disk[p];
    emit('agent', { taskId: tid, type: 'file-start', path: p, op, original });
    const steps = 28, n = Math.ceil(content.length / steps);
    for (let i = n; i < content.length && !stopped; i += n) { await sleep(ms / steps); emit('agent', { taskId: tid, type: 'file-preview', path: p, content: content.slice(0, i) }); }
    if (stopped) return;
    emit('agent', { taskId: tid, type: 'file-preview', path: p, content });
    recordWrite(p, content, ck);
    let added = 0, removed = 0; LD.hunks(original, content, 0).forEach(h => h.lines.forEach(l => { if (l[0] === '+') added++; else if (l[0] === '-') removed++; }));
    await sleep(80); emit('agent', { taskId: tid, type: 'file-done', path: p, ok: true, added, removed });
  }
  async function runAgent(opts) {
    const tid = ++taskSeq; stopped = false;
    const ev = (type, o) => emit('agent', Object.assign({ taskId: tid, type }, o));
    (async () => {
      try {
        ev('stats', { ttftMs: 640, tps: 0, promptTokens: 1200, evalTokens: 0 });
        const t1 = 'I will update the **player** script and add a HUD.\n\n```gdscript\n# plan\nplayer.gd -> typed exports + jump\nhud.gd -> health bar\n```\n\n';
        for (const ch of t1.match(/.{1,12}/gs)) { ev('text', { delta: ch }); await sleep(15); }
        ev('activity', { kind: 'think', message: 'Planning the change' }); await sleep(250);
        const PL = ['Read player.gd', 'Add typed exports and jump to player.gd', 'Create the HUD in hud.gd', 'Check everything with Godot'];
        const plan = n => ev('plan', { steps: PL.map((t, i) => ({ text: t, done: i < n })), current: n });
        if (opts.mode !== 'ask') plan(0);
        ev('activity', { kind: 'read', message: 'Reading scripts/player.gd', path: 'scripts/player.gd' }); await sleep(300);
        if (opts.mode !== 'ask') plan(1);
        if (opts.mode === 'ask') { ev('text', { delta: 'In ask mode I only read files: `player.gd` moves the body with `move_and_slide()`.' }); ev('done', { summary: '' }); return; }
        const ck = { id: 'ck' + (++ckptSeq), label: 'Update player', time: Date.now(), files: [], pre: {} }; ckpts.push(ck);
        ev('activity', { kind: 'write', message: 'Writing scripts/player.gd', path: 'scripts/player.gd' });
        await streamFile(tid, 'scripts/player.gd', NEW_PLAYER, 'write', ck, 3000); if (stopped) return; plan(2);
        let tps = 14.3; ev('stats', { ttftMs: 640, tps, promptTokens: 1200, evalTokens: 310 });
        ev('activity', { kind: 'write', message: 'Writing scripts/hud.gd', path: 'scripts/hud.gd' });
        await streamFile(tid, 'scripts/hud.gd', NEW_HUD, 'write', ck, 1200); if (stopped) return; plan(3);
        ck.files = Object.keys(ck.pre); ev('changes', {});
        ev('text', { delta: 'Done editing. Let me validate the scripts.\n\n' });
        const cid = 'c' + (++cmdSeq), cmd = 'godot --headless --check-only scripts/player.gd', auto = settings.allowedCommands.some(p => cmd.startsWith(p));
        ev('command-request', { commandId: cid, command: cmd, auto });
        const ok = auto ? true : await new Promise(r => cmdWait.set(cid, r));
        if (ok) { for (const c of ['Godot Engine v4.4\n', 'Parsing scripts/player.gd ... ', 'OK\n']) { ev('command-output', { commandId: cid, chunk: c }); await sleep(250); } ev('activity', { kind: 'command', message: 'godot --check-only (exit 0)' }); }
        plan(4); problems = [{ path: 'scripts/hud.gd', line: 5, col: 1, severity: 'error', message: 'Identifier "bar" is not declared (hud.gd uses %HealthBar).', source: 'godot' }]; emit('prob', problems.slice());
        ev('text', { delta: 'Both scripts look good. Review the **green/red** diff in the editor and accept or reject each hunk.' });
        ev('done', { summary: 'Updated 2 files', runnable: MOCK_PLANS().find(p => p.id === 'godot') });
      } catch (e) { ev('error', { message: String(e) }); }
    })();
    return { taskId: tid };
  }

  const diffText = p => { const b = base[p] != null ? base[p] : disk[p]; const hs = LD.hunks(b, disk[p] || '', 3); return hs.length ? `--- a/${p}\n+++ b/${p}\n` + hs.map(h => `@@ -${h.oldStart},${h.oldLines} +${h.newStart},${h.newLines} @@\n` + h.lines.join('\n')).join('\n') + '\n' : ''; };

  window.api = {
    openProjectDialog: async () => { root = '/home/demo/demo-game'; emit('proj', { root }); return { root }; },
    openProject: async p => { root = p; return { root: p }; },
    getRecentProjects: async () => ['/home/demo/demo-game', '/home/demo/arctic-game', '/home/demo/horror-game'],
    getCurrentProject: async () => (root ? { root } : null),
    onProjectChanged: cb => listeners.proj.push(cb),
    tree: async () => { if (!root) throw new Error('No project open'); return tree(); },
    readFile: async p => { if (!(p in disk)) throw new Error('ENOENT: no such file ' + p); return disk[p]; },
    writeFile: async (p, c) => { disk[p] = c; emit('fs', [p]); },
    onFsChanged: cb => listeners.fs.push(cb),
    getSettings: async () => ({ ...settings }), setSettings: async patch => { settings = { ...settings, ...patch }; return { ...settings }; },
    listModels: async () => ({ ollama: ['qwen3-coder:30b', 'qwen2.5-coder:1.5b', 'nomic-embed-text'], gguf: ['models/qwen2.5-coder-1.5b-q8_0.gguf'] }),
    health: async () => ({ chat: true, fim: true, embed: false, details: 'embedding model "nomic-embed-text" is not pulled. Run: ollama pull nomic-embed-text' }),
    serverStatus: async () => ({ chat: 'stopped', fim: 'stopped', log: '' }),
    fim: async ({ prefix, requestId }) => { await sleep(180); if (fimCancel.delete(requestId)) return { text: '', ms: 180, cancelled: true }; return { text: 'print("hello from fim")', ms: 183 }; },
    cancelFim: id => fimCancel.add(id),
    chatSend: async o => runAgent(o), chatStop: () => { stopped = true; }, chatReset: () => { }, approveCommand: (id, ok, prefix) => { if (ok && prefix && !settings.allowedCommands.includes(prefix)) settings.allowedCommands = [...settings.allowedCommands, prefix]; const r = cmdWait.get(id); if (r) r(ok); },
    onAgentEvent: cb => listeners.agent.push(cb),
    listChanges: async () => changes(),
    acceptFile: async p => { delete base[p]; isNew.delete(p); },
    rejectFile: async p => { if (isNew.has(p)) { delete disk[p]; } else if (p in base) disk[p] = base[p]; delete base[p]; isNew.delete(p); emit('fs', [p]); },
    acceptHunk: async (p, id) => { const h = pathHunks(p).find(x => x.id === id); if (!h) throw new Error('hunk not found: ' + id); base[p] = applyHunk(lines(base[p]), h, 'new'); },
    rejectHunk: async (p, id) => { const h = pathHunks(p).find(x => x.id === id); if (!h) throw new Error('hunk not found: ' + id); disk[p] = applyHunk(lines(disk[p]), h, 'old'); emit('fs', [p]); },
    acceptAll: async () => { for (const k of Object.keys(base)) delete base[k]; isNew.clear(); },
    rejectAll: async () => { for (const p of Object.keys(base)) { if (isNew.has(p)) delete disk[p]; else disk[p] = base[p]; delete base[p]; } isNew.clear(); emit('fs', []); },
    listCheckpoints: async () => ckpts.map(c => ({ id: c.id, label: c.label, time: c.time, files: c.files })),
    restoreCheckpoint: async id => { const c = ckpts.find(x => x.id === id); if (!c) throw new Error('no such checkpoint'); for (const p in c.pre) { if (c.pre[p] == null) delete disk[p]; else disk[p] = c.pre[p]; delete base[p]; isNew.delete(p); } emit('fs', Object.keys(c.pre)); },
    buildIndex: async () => { for (let i = 1; i <= 5; i++) { await sleep(200); emit('idx', { done: i, total: 5 }); } return { files: 8, chunks: 21, ms: 1000 }; },
    indexStatus: async () => ({ state: 'none', files: 0, chunks: 0, progress: 0 }), onIndexProgress: cb => listeners.idx.push(cb),
    gitStatus: async () => { cleanBase(); const files = [{ path: 'README.md', index: 'M', work: ' ' }]; for (const p of Object.keys(base)) if (!staged.has(p)) files.push(isNew.has(p) ? { path: p, index: '?', work: '?' } : { path: p, index: ' ', work: 'M' }); return { branch: 'main', files }; },
    gitDiff: async p => (p === 'README.md' ? '' : diffText(p)), gitStage: async p => { staged.add(p); }, gitUnstage: async p => { staged.delete(p); }, gitCommit: async m => 'main abc1234 ' + m,
    getProblems: async () => problems.slice(), checkProblems: async () => { await sleep(300); emit('prob', problems.slice()); return problems.slice(); }, onProblems: cb => listeners.prob.push(cb),
    getHistory: async () => history, getLastPosition: async r => (r ? { path: 'scripts/player.gd', line: 14 } : null), setLastPosition: async () => { },
    runDetect: async rel => { await sleep(60); return [...MOCK_PLANS(), ...(rel ? FILE_PLANS(rel) : [])]; },
    runStart: async idOrCmd => {
      const plan = typeof idOrCmd === 'string' ? [...MOCK_PLANS(), ...FILE_PLANS(idOrCmd.replace(/^file:/, ''))].find(p => p.id === idOrCmd) : { label: idOrCmd.command, command: idOrCmd.command };
      if (!plan) throw new Error('Unknown run plan: ' + idOrCmd);
      const runId = 'r' + (++runSeq), termId = 'rt' + runSeq, label = plan.label; runs.set(runId, { termId, label });
      emit('run', { type: 'started', runId, termId, label, code: null });
      (async () => {
        for (const c of ['\x1b[90m$ ' + plan.command + '\x1b[0m\r\n', 'Starting ' + label + ' ...\r\n', 'Hello from the mock run\r\n']) { await sleep(250); if (!runs.has(runId)) return; emit('term', termId, c); }
        await sleep(2500); if (runs.has(runId)) { runs.delete(runId); emit('run', { type: 'exited', runId, termId, label, code: 0 }); }
      })();
      return { runId, termId };
    },
    runStop: async runId => { const r = runs.get(runId); if (!r) return; runs.delete(runId); emit('term', r.termId, '\r\n^C\r\n'); emit('run', { type: 'exited', runId, termId: r.termId, label: r.label, code: 130 }); },
    runList: async () => [...runs].map(([runId, r]) => ({ runId, label: r.label, state: 'running', termId: r.termId })),
    setRunCommand: async c => { runCmd = c || null; }, onRunEvent: cb => listeners.run.push(cb),
    setupCheck: async () => ({ ok: true, checks: [
      { id: 'ollama', label: 'Ollama', status: 'ok', detail: 'running at http://127.0.0.1:11434 (version mock)' },
      { id: 'chat', label: 'Chat model', status: 'ok', detail: settings.chatModel },
      { id: 'godot', label: 'Godot', status: 'ok', detail: '4.5.stable (mock)' },
      { id: 'sandbox', label: 'Security sandbox', status: 'warn', detail: 'running without the Chromium sandbox', fix: 'sudo ./fix-sandbox-sudo.sh' },
    ] }),
    systemInfo: async () => ({ freeRamGb: 11.2, chatModel: settings.chatModel, fimModel: settings.fimModel, indexChunks: 1840 }),
    termCreate: async () => { const id = 't' + Math.random().toString(36).slice(2, 6); setTimeout(() => emit('term', id, '\x1b[32mdemo@local\x1b[0m:~/demo-game$ '), 50); return id; },
    termWrite: (id, d) => { emit('term', id, d === '\r' ? '\r\n\x1b[32mdemo@local\x1b[0m:~/demo-game$ ' : d); }, termResize: () => { }, termKill: () => { },
    onTermData: cb => listeners.term.push(cb), onTermExit: cb => listeners.exit.push(cb),
  };
  console.info('[mock-api] window.api was undefined: installed fake backend');
})();
