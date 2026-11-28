// Live view: watch the AI write code character by character, across all files of a task.
// Fed from the agent events (chat.js calls LC.live.onEvent for every event).
(function () {
  const { $, el, icon, baseName, langOf, toast } = LC;
  const L = LC.live = { files: new Map(), order: [], cur: null, follow: true, taskId: null, speed: 0, rec: null, last: null, replay: null, sel: -1 };
  // speed of the replay typewriter: chars per second at 1×
  const REPLAY_CPS = 60;
  const SPEEDS = [['0.5', '0.5×'], ['1', '1×'], ['2', '2×'], ['4', '4×'], ['10', '10×']];
  const lsGet = (k, d) => { try { const v = localStorage.getItem(k); return v == null ? d : v; } catch { return d; } };
  const lsSet = (k, v) => { try { localStorage.setItem(k, v); } catch { } };
  L.auto = lsGet('lc.liveAuto', '0') === '1';

  let ed = null, decos = [], caretDecos = [], zones = [], raf = 0, lastDeco = 0, diffEvery = 45, typedChars = 0, typedT0 = 0, lastTick = 0;
  const H = {}; // dom handles

  L.init = function () {
    const host = $('#live'); host.textContent = '';
    H.dot = el('span', { class: 'pdot idle' });
    H.title = el('span', { class: 'lv-title' }, 'The AI is resting');
    H.meta = el('span', { class: 'lv-meta' });
    H.follow = el('button', { class: 'btn ghost sm', id: 'live-follow', onclick: () => { L.follow = !L.follow; renderHead(); if (L.follow) reveal(); } });
    H.open = el('button', { class: 'btn ghost sm', id: 'live-open', html: icon('file', 13) + '<span>Open in editor</span>', onclick: () => { if (!L.cur) return; LC.setView('editor'); LC.editor.openFile(L.cur); } });
    H.auto = el('input', { type: 'checkbox', id: 'live-auto' }); H.auto.checked = L.auto;
    H.auto.onchange = () => { L.auto = H.auto.checked; lsSet('lc.liveAuto', L.auto ? '1' : '0'); };
    H.replay = el('button', { class: 'btn ghost sm', id: 'live-replay', title: 'Type the last finished task\'s file edits again', onclick: () => (L.replay ? stopReplay() : startReplay()) });
    H.speed = el('select', { id: 'live-speed', class: 'lv-speed', title: 'Replay speed' }, SPEEDS.map(([v, l]) => el('option', { value: v }, l)));
    H.speed.value = lsGet('lc.liveSpeed', '2');
    H.speed.onchange = () => { lsSet('lc.liveSpeed', H.speed.value); if (L.replay) L.replay.mult = Number(H.speed.value) || 1; };
    const head = el('div', { class: 'lv-head' }, H.dot, H.title, H.meta, el('span', { class: 'grow' }), H.replay, H.speed, H.follow, H.open,
      el('label', { class: 'lv-auto', title: 'Switch to this view by itself when the AI starts writing a file' }, H.auto, el('span', {}, 'Open when the AI writes')));
    H.strip = el('div', { class: 'lv-files', id: 'live-files' });
    H.tl = el('div', { class: 'lv-tl', id: 'live-timeline', hidden: true });
    H.edHost = el('div', { class: 'lv-editor', id: 'live-editor' });
    H.empty = el('div', { class: 'lv-empty' }, el('div', { class: 'em-ic', html: '<span class="avatar">✦</span>' }), el('div', { class: 'em-title' }, 'Live view'),
      'Give the AI a task. As soon as it writes code you see every line appear here, as it is typed, in every file it touches.');
    H.plan = el('div', { class: 'lv-plan', hidden: true });
    H.says = el('div', { class: 'lv-says', id: 'live-says' });
    H.feed = el('div', { class: 'lv-feed', id: 'live-feed' });
    const side = el('aside', { class: 'lv-side' }, H.plan, el('div', { class: 'lv-h' }, 'The AI says'), H.says, el('div', { class: 'lv-h' }, 'Steps'), H.feed);
    const body = el('div', { class: 'lv-body' }, el('div', { class: 'lv-main' }, H.edHost, H.empty), side);
    host.append(head, H.strip, H.tl, body);
    renderHead(); renderStrip(); renderTimeline();
  };

  function ensureEditor() {
    if (ed || !window.monaco) return;
    ed = monaco.editor.create(H.edHost, {
      model: null, readOnly: true, automaticLayout: true, theme: 'workbench-' + LC.theme.mode,
      fontFamily: '"JetBrainsMono Nerd Font","JetBrains Mono","Fira Code","DejaVu Sans Mono",monospace', fontSize: 14, lineHeight: 23, fontLigatures: true,
      minimap: { enabled: true, scale: 1, renderCharacters: false }, lineNumbersMinChars: 4, glyphMargin: false, folding: false, scrollBeyondLastLine: false,
      smoothScrolling: true, renderLineHighlight: 'none', padding: { top: 12, bottom: 12 }, wordWrap: 'off', domReadOnly: true, contextmenu: false,
      bracketPairColorization: { enabled: true }, guides: { indentation: true },
    });
    ed.onDidScrollChange((e) => { if (e.scrollTopChanged && L._userScroll) { /* user scrolled: keep following unless they paused */ } });
  }

  // ---------- events ----------
  L.onEvent = function (ev) {
    if (!ev) return;
    if (ev.taskId != null && ev.taskId !== L.taskId && (ev.type === 'file-start' || ev.type === 'plan' || ev.type === 'text' || ev.type === 'activity' || ev.type === 'subagent')) newTask(ev.taskId);
    switch (ev.type) {
      case 'file-start': fileStart(ev); recStart(ev); break;
      case 'file-preview': filePreview(ev); break;
      case 'file-done': fileDone(ev); recDone(ev); break;
      case 'text': says(ev.delta || ''); break;
      case 'activity': feed(ev.kind || 'info', (ev.agent && !/^(Worker|Fixer|Reviewer|Planner)/.test(ev.message || '') ? ev.agent + ' · ' : '') + (ev.message || ''), ev.path); break;
      case 'command-request': mark('cmd', 'command', shortTxt(ev.command, 40), feed('command', 'Wants to run: ' + ev.command)); break;
      case 'plan': plan(ev); break;
      case 'stats': if (ev.tps) { L.speed = ev.tps; renderHead(); } break;
      case 'subagent': {
        if (ev.state === 'start') {
          L.agent = ev.label;
          const row = ev.role === 'worker' || ev.role === 'fixer' ? feed('think', ev.label + (ev.step ? ': ' + ev.step : '')) : null;
          if (ev.role !== 'verify') mark('phase', ev.role === 'fixer' ? 'edit' : 'think', ev.label, row || null, ev.step);
        } else if (ev.state === 'skipped') {
          feed('info', `${ev.label} skipped: ${ev.reason || 'not needed'}`);
        } else {
          const msg = ev.role === 'reviewer' ? (ev.issues ? `Reviewer: ${ev.issues} possible problem(s)` : 'Reviewer: looks good')
            : ev.role === 'planner' ? `Planner: ${ev.steps} step(s)`
              : ev.role === 'verify' ? `Checks${ev.after ? ' after the fix' : ''}: ${ev.summary || ''}`
                : `${ev.label} finished in ${ev.seconds} s`;
          const row = feed(ev.role === 'verify' && ev.clean === false ? 'error' : 'info', msg);
          if (ev.role === 'verify') mark('check', ev.clean === false ? 'error' : 'check', ev.clean === false ? 'Checks failed' : 'Checks ok', row, ev.summary);
        }
        renderHead(); break;
      }
      case 'team-stats': feed('info', `Team: ${ev.seconds} s, ${ev.workers} helper(s), ${ev.tps || '–'} tok/s avg, max memory ${ev.maxContext} tokens`); L.agent = null; break;
      case 'done': L.running = false; feed('info', 'Task finished'); says('', true); recFinish(); renderHead(); break;
      case 'error': L.running = false; feed('error', ev.message || 'Error'); renderHead(); break;
    }
  };

  // ---------- recording (for the timeline and the replay) ----------
  const shortTxt = (t, n) => { t = String(t || '').replace(/\s+/g, ' ').trim(); return t.length > n ? t.slice(0, n - 1) + '…' : t; };
  function recStart(ev) {
    if (!L.rec) return;
    L.rec.edits.push({ path: ev.path, op: ev.op, original: ev.original || '', final: null, ok: null, agent: L.agent || null });
    L.rec.open.set(ev.path, L.rec.edits.length - 1);
    mark('edit', ev.op === 'edit' ? 'edit' : 'write', baseName(ev.path), null, (ev.op === 'edit' ? 'Edit ' : 'Write ') + ev.path, L.rec.edits.length - 1);
  }
  function recDone(ev) {
    if (!L.rec) return;
    const i = L.rec.open.get(ev.path); if (i == null) return;
    L.rec.open.delete(ev.path);
    const f = L.files.get(ev.path), e = L.rec.edits[i];
    e.ok = !!ev.ok; e.final = ev.ok && f ? f.target : e.original; e.added = ev.added || 0; e.removed = ev.removed || 0;
    const t = L.rec.timeline.find((x) => x.edit === i); if (t) { t.bad = !ev.ok; renderTimeline(); }
  }
  function recFinish() {
    if (L.rec && L.rec.edits.some((e) => e.ok)) L.last = L.rec;
    renderHead(); renderTimeline();
  }
  /** Add a timeline entry. kind: phase|edit|cmd|check; row = feed row to jump to; edit = index into rec.edits. */
  function mark(kind, ic, label, row, title, edit) {
    if (!L.rec) return;
    L.rec.timeline.push({ kind, ic, label, row, title: title || label, edit, t: Date.now() });
    renderTimeline();
  }

  function newTask(id) {
    if (L.replay) stopReplay(true);
    clearView();
    L.taskId = id; L.running = id != null;
    L.rec = id != null ? { taskId: id, edits: [], timeline: [], open: new Map() } : null;
    L.sel = -1;
    renderTimeline(); renderHead();
  }
  function clearView() {
    for (const f of L.files.values()) if (f.model) f.model.dispose();
    L.files.clear(); L.order = []; L.cur = null;
    if (ed) ed.setModel(null);
    H.feed.textContent = ''; H.says.textContent = ''; H.saysCur = null; H.plan.hidden = true;
    renderStrip(); H.empty.hidden = false;
  }

  function fileStart(ev) {
    if (!L.replay) L.running = true;
    let f = L.files.get(ev.path);
    const original = ev.original || '';
    if (!f) {
      f = { path: ev.path, original, shown: original, target: original, op: ev.op, done: false, ok: true, added: 0, removed: 0, model: null };
      L.files.set(ev.path, f); L.order.push(ev.path);
    } else { // second edit of the same file in this task: continue from what is on screen
      f.original = f.done ? f.target : f.original; f.shown = f.target; f.op = ev.op; f.done = false; f.ok = true;
    }
    if (window.monaco) {
      if (!f.model) f.model = monaco.editor.createModel(f.shown, langOf(ev.path) || 'plaintext');
      else if (f.model.getValue() !== f.shown) f.model.setValue(f.shown);
    }
    if (L.auto && LC.state.view === 'editor') LC.setView('live');
    if (L.follow || !L.cur) show(ev.path);
    renderStrip(); renderHead(); kick();
  }
  function filePreview(ev) {
    let f = L.files.get(ev.path);
    if (!f) { fileStart({ path: ev.path, original: '', op: 'write' }); f = L.files.get(ev.path); }
    f.target = ev.content; kick();
  }
  function fileDone(ev) {
    const f = L.files.get(ev.path); if (!f) return;
    f.done = true; f.ok = !!ev.ok; f.added = ev.added || 0; f.removed = ev.removed || 0; f.error = ev.error;
    if (!ev.ok) { f.target = f.shown; }
    renderStrip(); renderHead(); kick();
  }

  // ---------- typewriter ----------
  function kick() { if (!raf) raf = requestAnimationFrame(tick); }
  function commonPrefix(a, b) { const n = Math.min(a.length, b.length); let i = 0; while (i < n && a.charCodeAt(i) === b.charCodeAt(i)) i++; return i; }
  function commonSuffix(a, b, max) { let i = 0; while (i < max && a.charCodeAt(a.length - 1 - i) === b.charCodeAt(b.length - 1 - i)) i++; return i; }

  function step(f) {
    if (f.shown === f.target) return false;
    const P = commonPrefix(f.shown, f.target);
    const S = commonSuffix(f.shown, f.target, Math.min(f.shown.length, f.target.length) - P);
    const mid = f.target.slice(P, f.target.length - S);
    const pending = mid.length;
    // type at roughly the model's pace, catch up when behind, finish quickly once the AI is done with the file
    let n = Math.max(1, Math.ceil(pending / (f.done ? 4 : 14)));
    if (L.replay) n = Math.max(1, Math.round(REPLAY_CPS * L.replay.mult * Math.min(100, L.replay.dt) / 1000 + (L.replay.carry || 0)));
    if (L.cur !== f.path || (pending > 6000 && !L.replay)) n = pending; // files not on screen jump straight to the latest state
    const ins = mid.slice(0, n);
    const next = f.shown.slice(0, P) + ins + f.shown.slice(f.shown.length - S);
    if (f.model) {
      const a = f.model.getPositionAt(P), b = f.model.getPositionAt(f.shown.length - S);
      f.model.applyEdits([{ range: new monaco.Range(a.lineNumber, a.column, b.lineNumber, b.column), text: ins }]);
      if (f.model.getValueLength() !== next.length) f.model.setValue(next); // safety: CRLF etc.
    }
    f.shown = next; f.caret = P + ins.length;
    if (L.cur === f.path) { typedChars += ins.length; if (!typedT0) typedT0 = performance.now(); }
    return true;
  }

  function tick() {
    raf = 0; let busy = false;
    const now = performance.now();
    if (L.replay) L.replay.dt = lastTick ? now - lastTick : 16;
    lastTick = now;
    for (const f of L.files.values()) if (step(f)) busy = true;
    renderCaret(); // cheap: every frame, so typing looks smooth even in big files
    // the line diff of a big file costs 10-25 ms: redraw it less often, adapted to its measured cost
    if (now - lastDeco > diffEvery || !busy) {
      const t0 = performance.now();
      renderDecos();
      const cost = performance.now() - t0;
      diffEvery = Math.min(700, Math.max(45, cost * 8));
      lastDeco = performance.now(); renderHead();
    }
    if (L.follow || L.replay) reveal();
    if (busy) kick(); else { lastTick = 0; if (L.replay && L.replay.wait) { const w = L.replay.wait; L.replay.wait = null; w(); } }
  }

  // ---------- rendering ----------
  function show(path) {
    L.cur = path; const f = L.files.get(path);
    ensureEditor();
    if (ed && f && f.model) { ed.setModel(f.model); H.empty.hidden = true; }
    typedChars = 0; typedT0 = 0; decos = []; caretDecos = []; L._zkey = null; L._ckey = null;
    renderDecos(); renderCaret(); renderStrip(); renderHead(); reveal();
  }
  L.show = show;

  function caretPos(f) {
    if (!f.model) return null;
    const off = f.caret != null ? Math.min(f.caret, f.model.getValueLength()) : f.model.getValueLength();
    return f.model.getPositionAt(off);
  }
  function reveal() {
    const f = L.cur && L.files.get(L.cur); if (!ed || !f || !f.model || LC.state.view !== 'live') return;
    const p = caretPos(f); if (p) ed.revealLineInCenterIfOutsideViewport(p.lineNumber, monaco.editor.ScrollType.Smooth);
  }

  function renderCaret() {
    const f = L.cur && L.files.get(L.cur); if (!ed || !f || !f.model || ed.getModel() !== f.model) return;
    const writing = !f.done || f.shown !== f.target;
    const p = writing ? caretPos(f) : null;
    const key = p ? p.lineNumber + ':' + p.column : '';
    if (key === L._ckey) return; L._ckey = key;
    const R = monaco.Range, ds = [];
    if (p) {
      ds.push({ range: new R(p.lineNumber, 1, p.lineNumber, 1), options: { isWholeLine: true, className: 'lv-caret-line' } });
      ds.push({ range: new R(p.lineNumber, p.column, p.lineNumber, p.column), options: { beforeContentClassName: 'lv-caret', stickiness: monaco.editor.TrackedRangeStickiness.NeverGrowsWhenTypingAtEdges } });
    }
    caretDecos = f.model.deltaDecorations(caretDecos, ds);
  }

  function renderDecos() {
    const f = L.cur && L.files.get(L.cur); if (!ed || !f || !f.model || ed.getModel() !== f.model) return;
    const R = monaco.Range, ds = [];
    const res = LineDiff.diff(f.original || '', f.shown);
    const writing = !f.done || f.shown !== f.target;
    for (const a of res.added) ds.push({ range: new R(a.start, 1, a.end, 1), options: { isWholeLine: true, className: 'ai-add-line', linesDecorationsClassName: 'ai-add-gutter' } });
    decos = f.model.deltaDecorations(decos.filter(() => true), ds);
    // removed lines as red zones (while a whole-file rewrite streams, the not-yet-rewritten tail is not "removed" yet)
    let removed = res.removed;
    if (writing && f.op === 'write') removed = removed.filter((r) => r.after < res.newLineCount);
    const lh = ed.getOption(monaco.editor.EditorOption.lineHeight), fi = ed.getOption(monaco.editor.EditorOption.fontInfo);
    const key = removed.map((r) => r.after + ':' + r.lines.length).join(',');
    if (key === L._zkey) return; L._zkey = key;
    ed.changeViewZones((acc) => {
      for (const z of zones) acc.removeZone(z); zones = [];
      for (const r of removed.slice(0, 60)) {
        const n = el('div', { class: 'ai-zone-rem' });
        for (const l of r.lines.slice(0, 40)) n.append(el('div', { style: { height: lh + 'px', lineHeight: lh + 'px', fontFamily: fi.fontFamily, fontSize: fi.fontSize + 'px' } }, l || ' '));
        zones.push(acc.addZone({ afterLineNumber: Math.min(r.after, f.model.getLineCount()), heightInLines: Math.min(r.lines.length, 40), domNode: n, suppressMouseDown: true }));
      }
    });
  }

  function renderHead() {
    if (!H.title) return;
    const f = L.cur && L.files.get(L.cur);
    const writing = f && (!f.done || f.shown !== f.target);
    H.dot.className = 'pdot' + (writing ? '' : ' idle');
    H.title.textContent = '';
    if (f) H.title.append(writing ? (f.op === 'edit' ? 'The AI is editing ' : 'The AI is writing ') : (f.ok ? 'The AI wrote ' : 'Edit failed: '), el('b', {}, f.path));
    else H.title.append(L.running ? 'The AI is thinking …' : 'The AI is resting');
    const parts = [];
    if (f && f.model) { const p = caretPos(f); if (p) parts.push('line ' + p.lineNumber + ' of ' + f.model.getLineCount()); }
    if (writing && typedT0) { const s = (performance.now() - typedT0) / 1000; if (s > 1) parts.push(Math.round(typedChars / s) + ' chars/s'); }
    if (L.speed) parts.push(L.speed.toFixed(1) + ' tok/s');
    if (L.agent && L.running) parts.unshift(L.agent);
    H.meta.textContent = parts.join(' · ');
    H.follow.innerHTML = icon(L.follow ? 'pause' : 'play', 13) + '<span>' + (L.follow ? 'Pause follow' : 'Follow the AI') + '</span>';
    H.open.disabled = !f;
    if (L.replay) parts.unshift('Replay ' + (L.replay.i + 1) + ' of ' + L.replay.edits.length);
    H.meta.textContent = parts.join(' · ');
    H.replay.innerHTML = icon(L.replay ? 'stop' : 'refresh', 13) + '<span>' + (L.replay ? 'Stop replay' : 'Replay') + '</span>';
    H.replay.disabled = !L.replay && (L.running || !L.last);
    H.replay.title = L.last ? `Type the ${L.last.edits.filter((e) => e.ok).length} file edit(s) of the last finished task again` : 'Replay becomes available after a task that changed files';
  }

  function renderStrip() {
    if (!H.strip) return;
    H.strip.textContent = '';
    H.strip.hidden = !L.order.length;
    for (const p of L.order) {
      const f = L.files.get(p), writing = !f.done || f.shown !== f.target;
      H.strip.append(el('button', { class: 'lv-file' + (p === L.cur ? ' on' : '') + (f.ok ? '' : ' bad'), 'data-path': p, title: p, onclick: () => { L.follow = false; show(p); } },
        writing ? el('span', { class: 'pdot' }) : el('span', { html: icon(f.ok ? 'check' : 'x', 12) }),
        el('span', {}, baseName(p)),
        f.done && f.ok ? el('span', { class: 'plus' }, '+' + f.added) : null, f.done && f.ok && f.removed ? el('span', { class: 'minus' }, '−' + f.removed) : null));
    }
  }

  function says(delta, end) {
    if (end) { H.saysCur = null; return; }
    if (!delta) return;
    if (!H.saysCur) { H.saysCur = el('div', { class: 'lv-say' }); H.says.append(H.saysCur); while (H.says.childElementCount > 30) H.says.firstChild.remove(); }
    H.saysCur.textContent += delta;
    H.says.scrollTop = H.says.scrollHeight;
  }
  function feed(kind, msg, path) {
    H.saysCur = null; // the next text is a new thought
    const row = el('div', { class: 'lv-row k-' + kind, onclick: path ? () => { if (L.files.has(path)) { L.follow = false; show(path); } else { LC.setView('editor'); LC.editor.openFile(path); } } : null },
      el('span', { class: 'k', html: icon({ read: 'read', write: 'write', edit: 'edit', command: 'command', error: 'error', search: 'search', list: 'list' }[kind] || 'info', 13) }), el('span', {}, msg));
    H.feed.append(row); while (H.feed.childElementCount > 300) H.feed.firstChild.remove();
    H.feed.scrollTop = H.feed.scrollHeight;
    return row;
  }
  function plan(ev) {
    const steps = ev.steps || []; H.plan.textContent = ''; H.plan.hidden = !steps.length; if (!steps.length) return;
    const cur = ev.current != null ? ev.current : steps.findIndex((s) => !s.done);
    H.plan.append(el('div', { class: 'lv-h' }, 'Plan'));
    steps.forEach((s, i) => H.plan.append(el('div', { class: 'lv-step ' + (s.done ? 'done' : i === cur ? 'now' : 'todo') }, el('span', { class: 'chk', html: s.done ? icon('check', 11) : '' }), el('span', {}, s.text))));
  }

  // ---------- step timeline (clickable) ----------
  function tlSource() { return L.replay ? L.replay.rec : (L.rec && L.rec.timeline.length ? L.rec : L.last); }
  function renderTimeline() {
    if (!H.tl) return;
    const rec = tlSource();
    H.tl.textContent = '';
    H.tl.hidden = !rec || !rec.timeline.length;
    if (H.tl.hidden) return;
    const icons = { think: 'think', edit: 'edit', write: 'write', command: 'command', check: 'check', error: 'error' };
    rec.timeline.forEach((t, i) => {
      const playing = L.replay && t.edit != null && t.edit === L.replay.edits[L.replay.i];
      H.tl.append(el('button', {
        class: 'lv-tl-i k-' + t.kind + (i === L.sel || playing ? ' on' : '') + (t.bad ? ' bad' : ''), 'data-i': String(i), title: t.title,
        onclick: () => pickTimeline(rec, i),
      }, el('span', { html: icon(icons[t.ic] || 'info', 12) }), el('span', {}, t.label)));
    });
    const on = H.tl.querySelector('.on'); if (on && on.scrollIntoView) on.scrollIntoView({ block: 'nearest', inline: 'nearest' });
  }
  function pickTimeline(rec, i) {
    const t = rec.timeline[i]; if (!t) return;
    L.sel = i;
    if (t.edit != null && !L.running && !L.replay) showEdit(rec, t.edit);
    else if (t.edit != null) { const e = rec.edits[t.edit]; if (e && L.files.has(e.path)) { L.follow = false; show(e.path); } }
    if (t.row && t.row.isConnected) { for (const r of H.feed.querySelectorAll('.lv-row.hl')) r.classList.remove('hl'); t.row.classList.add('hl'); t.row.scrollIntoView({ block: 'nearest' }); }
    renderTimeline(); renderHead();
  }
  /** Show one recorded edit as it was: its file before (red) and after (green). */
  function showEdit(rec, idx) {
    const e = rec.edits[idx]; if (!e || e.final == null) return;
    let f = L.files.get(e.path);
    if (!f) { f = { path: e.path, original: e.original, shown: e.final, target: e.final, op: e.op, done: true, ok: e.ok, added: e.added, removed: e.removed, model: null }; L.files.set(e.path, f); L.order.push(e.path); }
    Object.assign(f, { original: e.original, shown: e.final, target: e.final, op: e.op, done: true, ok: e.ok, added: e.added || 0, removed: e.removed || 0 });
    if (window.monaco) { if (!f.model) f.model = monaco.editor.createModel(e.final, langOf(e.path) || 'plaintext'); else f.model.setValue(e.final); }
    f.caret = null; L.follow = false; show(e.path);
  }

  // ---------- replay of the last finished task ----------
  async function startReplay() {
    const rec = L.last; if (!rec || L.running) return;
    const edits = rec.edits.map((e, i) => i).filter((i) => rec.edits[i].ok && rec.edits[i].final != null);
    if (!edits.length) return toast('Nothing to replay yet.', 'info');
    clearView();
    L.replay = { rec, edits, i: 0, mult: Number(H.speed.value) || 1, dt: 16, wait: null, stop: false };
    L.follow = true; L.sel = -1;
    if (LC.state.view !== 'live') LC.setView('live');
    renderTimeline(); renderHead();
    for (let k = 0; k < edits.length; k++) {
      const R = L.replay; if (!R || R.stop) return;
      R.i = k;
      const e = rec.edits[edits[k]];
      feed(e.op === 'edit' ? 'edit' : 'write', (e.agent ? e.agent + ' · ' : '') + (e.op === 'edit' ? 'Edit ' : 'Write ') + e.path, e.path);
      fileStart({ path: e.path, original: e.original, op: e.op });
      const f = L.files.get(e.path);
      f.original = e.original;
      if (f.shown !== e.original) { f.shown = e.original; if (f.model) f.model.setValue(e.original); }
      renderTimeline(); renderHead();
      f.target = e.final;
      await new Promise((res) => { R.wait = res; kick(); });
      if (R.stop) return;
      fileDone({ path: e.path, ok: true, added: e.added, removed: e.removed });
      await new Promise((res) => setTimeout(res, Math.max(80, 600 / R.mult)));
    }
    if (L.replay) { feed('info', 'Replay finished'); L.replay = null; renderHead(); renderTimeline(); }
  }
  function stopReplay(silent) {
    const R = L.replay; if (!R) return;
    R.stop = true; L.replay = null;
    for (const f of L.files.values()) f.shown = f.target, f.done = true, f.model && f.model.getValue() !== f.target && f.model.setValue(f.target);
    if (R.wait) { const w = R.wait; R.wait = null; w(); }
    if (!silent) feed('info', 'Replay stopped');
    renderHead(); renderTimeline(); renderStrip(); renderDecos(); renderCaret();
  }
  L.startReplay = startReplay; L.stopReplay = stopReplay;

  L.onShow = function () { ensureEditor(); const f = L.cur && L.files.get(L.cur); if (ed && f && f.model && ed.getModel() !== f.model) ed.setModel(f.model); if (ed) ed.layout(); L._zkey = null; renderDecos(); reveal(); };
  L.reset = function () { newTask(null); L.last = null; L.running = false; renderHead(); renderTimeline(); };
})();
