// Chat panel, agent event dispatch, changes list, checkpoints
(function (g) {
  const { $, el, icon, iconEl, fileIcon, baseName, toast, fail, errMsg, md, fuzzy } = LC;
  const api = () => window.api;
  const C = LC.chat = { mode: 'agent', taskId: null, running: false, turn: null, mentions: [], activeOff: false, selOff: false, cmds: new Map(), changesOpen: true, ckptBefore: new Set() };
  let lastPlan = null;
  let msgs, input, sendBtn, chipsEl, changesEl, planEl, quickEl, mentionPop, footModel, footStats;

  C.init = function () {
    const host = $('#chat'); host.textContent = '';
    const modeSeg = el('div', { class: 'seg' },
      el('button', { class: 'on', 'data-m': 'agent', title: 'Build: the AI can read, edit files and run commands', onclick: () => setMode('agent') }, 'Build'),
      el('button', { 'data-m': 'ask', title: 'Ask: read-only answers about your code', onclick: () => setMode('ask') }, 'Ask'));
    host.append(el('div', { class: 'aihead' }, el('div', { class: 'avatar' }, '✦'), el('div', { class: 'who' }, el('b', {}, 'AI'), el('span', {}, 'your local coding partner')), modeSeg,
      el('button', { class: 'icon-btn', title: 'New chat', html: icon('plus', 16), onclick: () => C.newChat() })));
    planEl = el('div', { id: 'plan', hidden: true });
    changesEl = el('div', { id: 'changes', hidden: true });
    msgs = el('div', { id: 'messages' });
    chipsEl = el('div', { class: 'chips' });
    input = el('textarea', { rows: '1', placeholder: 'Tell the AI what you need … (@ for files)', spellcheck: 'false' });
    sendBtn = el('button', { class: 'send', title: 'Send (Enter)', html: icon('up', 17), onclick: () => (C.running ? C.stop() : C.send()) });
    footModel = el('span', { class: 'mdl' }); footStats = el('span', {});
    mentionPop = el('div', { class: 'mention-pop', hidden: true });
    quickEl = el('div', { class: 'qchips' }, QUICK.map(q => el('button', { class: 'qchip', onclick: () => quick(q) }, q.label)));
    host.append(planEl, msgs, changesEl, el('div', { class: 'composer' }, mentionPop, quickEl, el('div', { class: 'cbox' }, input, el('div', { class: 'row' }, chipsEl, sendBtn)), el('div', { class: 'cfoot' }, footModel, footStats)));
    C.modeSeg = modeSeg;
    input.addEventListener('input', () => { autosize(); mentionUpdate(); });
    input.addEventListener('keydown', onKey);
    input.addEventListener('blur', () => setTimeout(() => (mentionPop.hidden = true), 150));
    msgs.addEventListener('click', e => {
      const b = e.target.closest('[data-act=copy]');
      if (b) { const code = b.closest('.codeblock').querySelector('code').textContent; navigator.clipboard.writeText(code).then(() => { b.textContent = 'Copied'; setTimeout(() => (b.textContent = 'Copy'), 1200); }, er => fail('Copy failed', er)); }
      const p = e.target.closest('[data-path]'); if (p) LC.editor.openFile(p.dataset.path);
    });
    let userScroll = 0; for (const t of ['wheel', 'mousedown', 'touchstart', 'keydown']) msgs.addEventListener(t, () => { userScroll = Date.now(); }, { passive: true });
    msgs.addEventListener('scroll', () => { if (Date.now() - userScroll < 400 || userScroll && msgs.matches(':active')) stick = msgs.scrollHeight - msgs.scrollTop - msgs.clientHeight < 60; });
    new ResizeObserver(() => { if (stick) msgs.scrollTop = msgs.scrollHeight; }).observe(msgs);
    api().onAgentEvent(onEvent);
    C.onEvent = onEvent; // used by scripts/ui-shots.js to show UI states without a model
    C.debugTurn = (mode) => { const e0 = $('#chat-empty'); if (e0) e0.remove(); C.turn = newTurn(mode || 'agent'); C.running = true; return true; }; // ui-shots only
    C.updateFooter(); C.resetView();
  };

  // quick actions above the input: they use the file that is open in the editor
  const QUICK = [
    { label: 'Explain file', mode: 'ask', prompt: f => `Explain what ${f} does in plain language. Walk me through the main parts and point out anything surprising.` },
    { label: 'Find bugs', mode: 'ask', prompt: f => `Look through ${f} for bugs, edge cases and risky code. List what you find, most important first, and suggest a fix for each.` },
    { label: 'Write tests', mode: 'agent', prompt: f => `Write tests for ${f}. Follow the style of this project and put the tests where tests normally live.` },
    { label: 'Clean up', mode: 'agent', prompt: f => `Clean up ${f}: simplify confusing code, remove dead code and improve unclear names. Do not change how it behaves.` },
  ];
  function quick(q) {
    const f = LC.editor.activePath();
    if (!f) return toast('Open a file first, then I know what to look at.', 'info');
    C.send(q.prompt(f), { mode: q.mode });
  }
  C.ask = (text, mode) => C.send(text, { mode: mode || 'agent' });

  function setMode(m) { C.mode = m; $('button.on', C.modeSeg).classList.remove('on'); $(`button[data-m=${m}]`, C.modeSeg).classList.add('on'); }
  function autosize() { input.style.height = 'auto'; input.style.height = Math.min(180, input.scrollHeight) + 'px'; }
  C.focus = function (withSel) {
    setMode(withSel ? 'agent' : C.mode);
    const sel = LC.editor.getSelection();
    if (withSel) { C.selOff = false; input.placeholder = sel ? 'What should change in the selected code?' : 'Describe the change...'; }
    C.refreshChips(); input.focus();
  };
  C.updateFooter = function () { footModel.textContent = LC.state.settings.chatModel || ''; };
  C.setStats = function (s) { footStats.textContent = (s.tps ? s.tps.toFixed(1) + ' tok/s' : ''); LC.setStats && LC.setStats(s); };

  C.resetView = function () {
    msgs.textContent = '';
    msgs.append(el('div', { class: 'empty', id: 'chat-empty' }, el('div', { class: 'em-ic', html: '<span class="avatar">✦</span>' }), el('div', { class: 'em-title' }, 'What shall we build?'),
      'Ask about your code, or tell me what you want changed. I write straight into your files and you decide what to keep.'));
    C.turn = null; C.taskId = null; C.running = false; C.cmds.clear(); C.mentions = []; setRunning(false); C.refreshChips(); renderPlan(null);
  };
  C.newChat = async function () {
    if (C.running) C.stop();
    try { await api().chatReset(); } catch (e) { return fail('Could not reset chat', e); }
    C.resetView(); input.focus();
  };

  // ---------- chips ----------
  C.refreshChips = function () {
    if (!chipsEl) return; chipsEl.textContent = '';
    const ap = LC.editor.activePath(), sel = LC.editor.getSelection();
    if (ap || C.mentions.length) chipsEl.append(el('span', {}, 'With me:'));
    if (ap) chipsEl.append(chip(baseName(ap), 'Open file: ' + ap + ' (click ✕ to leave it out)', C.activeOff ? 'off' : '', () => { C.activeOff = !C.activeOff; C.refreshChips(); }));
    if (sel) chipsEl.append(chip(`lines ${sel.startLine}–${sel.endLine}`, sel.text.length + ' characters selected', 'sel' + (C.selOff ? ' off' : ''), () => { C.selOff = !C.selOff; C.refreshChips(); }));
    for (const m of C.mentions) chipsEl.append(chip('@' + baseName(m), m, '', () => { C.mentions = C.mentions.filter(x => x !== m); C.refreshChips(); }));
    chipsEl.hidden = !chipsEl.childElementCount;
  };
  function chip(label, title, cls, onx) {
    return el('span', { class: 'chip ' + cls, title }, el('span', {}, label), el('button', { html: icon('x', 10), onclick: onx, title: cls.includes('off') ? 'Include' : 'Leave out' }));
  }

  // ---------- @ mentions ----------
  let mSel = 0, mItems = [];
  function mentionUpdate() {
    const pre = input.value.slice(0, input.selectionStart), m = /(?:^|\s)@([^\s@]*)$/.exec(pre);
    if (!m) { mentionPop.hidden = true; return; }
    const q = m[1];
    mItems = (q ? LC.state.files.map(f => [f, fuzzy(q, f)]).filter(x => x[1] >= 0).sort((a, b) => b[1] - a[1]).map(x => x[0]) : LC.state.files).slice(0, 8);
    mSel = 0; renderMention();
  }
  function renderMention() {
    mentionPop.textContent = '';
    if (!mItems.length) { mentionPop.hidden = true; return; }
    mItems.forEach((p, i) => mentionPop.append(el('div', { class: 'it' + (i === mSel ? ' sel' : ''), onmousedown: e => { e.preventDefault(); pick(p); } }, fileIcon(p), el('span', {}, baseName(p)), el('span', { class: 'd' }, p))));
    mentionPop.hidden = false;
  }
  function pick(p) {
    const pos = input.selectionStart, pre = input.value.slice(0, pos).replace(/@([^\s@]*)$/, ''), post = input.value.slice(pos);
    input.value = pre + post; input.selectionStart = input.selectionEnd = pre.length;
    if (!C.mentions.includes(p)) C.mentions.push(p);
    mentionPop.hidden = true; C.refreshChips(); input.focus();
  }
  function onKey(e) {
    if (!mentionPop.hidden) {
      if (e.key === 'ArrowDown') { mSel = (mSel + 1) % mItems.length; renderMention(); return e.preventDefault(); }
      if (e.key === 'ArrowUp') { mSel = (mSel - 1 + mItems.length) % mItems.length; renderMention(); return e.preventDefault(); }
      if (e.key === 'Enter' || e.key === 'Tab') { pick(mItems[mSel]); return e.preventDefault(); }
      if (e.key === 'Escape') { mentionPop.hidden = true; return e.preventDefault(); }
    }
    if (e.key === 'Enter' && !e.shiftKey && !e.isComposing) { e.preventDefault(); if (!C.running) C.send(); }
  }

  function setRunning(r) {
    C.running = r; sendBtn.classList.toggle('stop', r); sendBtn.innerHTML = icon(r ? 'stop' : 'up', 17); sendBtn.title = r ? 'Stop' : 'Send (Enter)';
    if (quickEl) quickEl.querySelectorAll('button').forEach(b => (b.disabled = r));
    LC.setAiBusy && LC.setAiBusy(r);
  }
  let stick = true;
  const scrollDown = force => { if (force) stick = true; if (stick) msgs.scrollTop = msgs.scrollHeight; };

  // ---------- send ----------
  C.send = async function (override, opts) {
    const text = (override || input.value).trim(); if (!text) return;
    if (C.running) return toast('The AI is still busy. Stop it first or wait a moment.', 'info');
    if (!LC.state.root) return toast('Open a project first', 'info');
    const mode = (opts && opts.mode) || C.mode;
    const ap = LC.editor.activePath(), sel = LC.editor.getSelection();
    const activeFile = ap && !C.activeOff ? ap : null, selection = sel && !C.selOff ? sel : null, files = C.mentions.slice();
    const e0 = $('#chat-empty'); if (e0) e0.remove();
    const chips = el('div', { class: 'chips' });
    if (activeFile) chips.append(chip(baseName(activeFile), activeFile, '', () => { }, null)); if (selection) chips.append(chip('selection ' + selection.startLine + '-' + selection.endLine, '', 'sel', () => { })); for (const f of files) chips.append(chip('@' + baseName(f), f, '', () => { }));
    chips.querySelectorAll('button').forEach(b => b.remove());
    msgs.append(el('div', { class: 'msg-user' }, text, chips.childElementCount ? chips : null));
    if (!override) input.value = ''; autosize(); renderPlan(null); C.mentions = []; C.refreshChips();
    const turn = C.turn = newTurn(mode); scrollDown(true);
    try { const l = await api().listCheckpoints(); C.ckptBefore = new Set((l || []).map(c => c.id)); } catch { C.ckptBefore = new Set(); }
    setRunning(true); C.taskId = null; LC.explorer.clearTouched();
    try {
      const r = await api().chatSend({ text, mode, activeFile, selection, files });
      C.taskId = r && r.taskId;
    } catch (e) { turn.row('error', 'Could not start: ' + errMsg(e)); fail('Chat failed', e); finish(turn); }
  };
  C.stop = function () {
    if (C.taskId != null) { try { api().chatStop(C.taskId); } catch (e) { fail('Stop failed', e); } }
    if (C.turn) { C.turn.row('info', 'Stopped'); finish(C.turn); }
  };

  // ---------- turn rendering ----------
  function newTurn(mode) {
    const col = el('div', { class: 'col' }), root = el('div', { class: 'msg-ai' }, el('div', { class: 'avatar sm' }, '✦'), col); msgs.append(root);
    const dots = el('div', { class: 'thinking' }, el('i'), el('i'), el('i'));
    col.append(dots);
    const T = { root, col, cur: null, changed: false, raf: 0, hadText: false, done: false, mode };
    const place = n => { dots.remove(); col.append(n); if (!T.done) col.append(dots); scrollDown(); };
    // Build mode: the helpers' running commentary and the step rows go into one "Thinking" box, folded by default
    // (user 2026-11-28: "it says that much during the work"). Errors, command approvals, cards and the final answer stay outside.
    let box = null, boxBody = null, boxCount = null, boxLast = null, nSteps = 0;
    const think = () => {
      if (mode !== 'agent') return null;
      if (!box) {
        let open = false; try { open = localStorage.getItem('lc.thinkOpen') === '1'; } catch { }
        boxCount = el('span', { class: 'tb-n muted' }); boxLast = el('span', { class: 'tb-last muted' });
        boxBody = el('div', { class: 'tb-body' });
        box = el('details', { class: 'think-box' }, el('summary', {}, el('span', { class: 'tb-ic', html: icon('think', 13) }), el('b', {}, 'Thinking'), boxCount, boxLast), boxBody);
        box.open = open;
        box.addEventListener('toggle', () => { try { localStorage.setItem('lc.thinkOpen', box.open ? '1' : '0'); } catch { } });
        place(box);
      }
      return boxBody;
    };
    const noteStep = (msg) => { nSteps++; if (boxCount) boxCount.textContent = ` · ${nSteps} step${nSteps === 1 ? '' : 's'}`; if (boxLast && msg) boxLast.textContent = ' · ' + String(msg).slice(0, 90); };
    const placeIn = (n, inner) => { const b = inner ? think() : null; if (b) { b.append(n); scrollDown(); } else place(n); };
    T.text = d => {
      if (!T.cur) { T.cur = { raw: '', el: el('div', { class: 'md' }) }; placeIn(el('div', { class: 'bubble' }, T.cur.el), true); }
      T.cur.raw += d; T.hadText = true;
      if (!T.raf) T.raf = requestAnimationFrame(() => { T.raf = 0; if (T.cur) { T.cur.el.innerHTML = md(T.cur.raw); scrollDown(); } });
    };
    T.flush = () => { if (T.cur) T.cur.el.innerHTML = md(T.cur.raw); };
    T.row = (kind, message, path) => {
      T.flush(); T.cur = null;
      const r = el('div', { class: 'tool-row' + (kind === 'error' ? ' err' : ''), title: message },
        el('span', { class: 'k-' + kind, html: icon(({ info: 'info', think: 'think', read: 'read', list: 'list', search: 'search', semantic: 'semantic', write: 'write', edit: 'edit', command: 'command', error: 'error' })[kind] || 'info', 14) }),
        el('span', { class: 'm' }, message, path && !message.includes(path) ? ' ' : '', path && !message.includes(path) ? el('span', { class: 'p', 'data-path': path }, path) : ''));
      const inner = kind !== 'error';
      placeIn(r, inner); if (inner && box) noteStep(message); return r;
    };
    T.node = n => { T.flush(); T.cur = null; place(n); };
    /** The result for the user, outside the Thinking box. */
    T.answer = text => { T.flush(); T.cur = null; const m = el('div', { class: 'md' }); m.innerHTML = md(String(text || '')); place(el('div', { class: 'bubble answer' }, m)); T.hadText = true; };
    T.hasThinking = () => !!box;
    T.end = () => { T.done = true; dots.remove(); T.flush(); };
    return T;
  }
  function subRow(T, ev) {
    if (ev.state === 'start') { if (ev.role === 'worker' || ev.role === 'fixer') T.row('think', ev.label + (ev.step ? ': ' + ev.step : '')); return; }
    if (ev.state === 'skipped') { T.row('info', `${ev.label} skipped: ${ev.reason || 'not needed'}`); return; }
    if (ev.role === 'verify') { T.row(ev.clean === false ? 'error' : 'info', `Checks${ev.after ? ' after the fix' : ''}: ${ev.summary || 'done'}`); return; }
    if (ev.role === 'planner') T.row('info', `Planner: ${ev.steps} step${ev.steps === 1 ? '' : 's'}`);
    else if (ev.role === 'reviewer') T.row(ev.issues ? 'error' : 'info', ev.issues ? `Reviewer found ${ev.issues} possible problem${ev.issues === 1 ? '' : 's'}, a fixer checks them: ${ev.summary || ''}` : 'Reviewer: looks good');
    else T.row('info', `${ev.label} finished in ${ev.seconds} s`);
  }
  function teamCard(s) {
    const mm = s.seconds >= 60 ? Math.floor(s.seconds / 60) + ' min ' + (s.seconds % 60) + ' s' : s.seconds + ' s';
    const cell = (v, l) => el('div', { class: 'tc' }, el('b', {}, v), el('span', {}, l));
    return el('div', { class: 'team-card', title: 'Team mode: every helper starts with a short, fresh memory, so the model stays fast' },
      cell(mm, 'total'), cell(String(s.workers), s.workers === 1 ? 'helper' : 'helpers'), cell(s.tps ? s.tps.toFixed(1) : '–', 'tok/s avg'),
      cell(s.maxContext >= 1000 ? (s.maxContext / 1000).toFixed(1) + 'k' : String(s.maxContext), 'max memory (tokens)'), cell(String(s.tokens), 'tokens written'));
  }
  function runIt(T, plan) {
    const ok = plan.available !== false;
    T.node(el('div', { class: 'run-it' }, el('button', { class: 'btn primary', 'data-plan': plan.id, disabled: ok ? null : true, title: plan.command || '', onclick: () => LC.run.start(plan.id) }, el('span', { html: icon('play', 14) }), 'Run it'),
      el('span', { class: 'run-it-l' }, plan.label || ''), ok ? null : el('span', { class: 'run-it-l' }, `needs ${plan.missing || 'a tool'}${plan.installHint ? ': ' + plan.installHint : ''}`)));
  }
  async function finish(T) {
    if (T.done) return; T.end(); setRunning(false); C.taskId = null;
    LC.setAiStatus(null);
    for (const c of C.cmds.values()) if (c.st && /Running/.test(c.st.textContent)) c.st.textContent = 'Finished';
    C.refreshChanges();
  }
  async function restoreBack() {
    const c = C.backTo; if (!c) return;
    if (!(await LC.confirmDialog('Go back to before?', `Put ${(c.files || []).length} file${(c.files || []).length === 1 ? '' : 's'} back the way they were before the AI's last request. Unsaved edits in those files are lost.`, 'Back to before', true))) return;
    try { await api().restoreCheckpoint(c.id); toast('Everything is back the way it was', 'ok'); } catch (e) { return fail('Could not go back', e); }
    await C.refreshChanges(); for (const f of c.files || []) LC.editor.reloadFromDisk(f);
    LC.explorer.load(); LC.git && LC.git.refresh();
  }

  // ---------- plan card (pinned under the header) ----------
  function renderPlan(ev) {
    planEl.textContent = ''; if (!ev) lastPlan = null;
    const steps = ev && ev.steps || [];
    planEl.hidden = !steps.length; if (!steps.length) return;
    const done = steps.filter(s => s.done).length, cur = ev.current != null ? ev.current : steps.findIndex(s => !s.done);
    if (C.planOpen == null) { try { C.planOpen = localStorage.getItem('lc.planOpen') !== '0'; } catch { C.planOpen = true; } }
    const toggle = () => { C.planOpen = !C.planOpen; try { localStorage.setItem('lc.planOpen', C.planOpen ? '1' : '0'); } catch { } renderPlan(lastPlan); };
    const card = el('div', { class: 'card' + (C.planOpen ? '' : ' folded') }, el('h4', { class: 'plan-head', onclick: toggle, title: C.planOpen ? 'Shrink the plan' : 'Show all steps' },
      el('button', { class: 'chg-toggle' + (C.planOpen ? ' open' : ''), id: 'plan-toggle', 'aria-expanded': C.planOpen ? 'true' : 'false', html: icon('chevron', 14) }),
      'Plan', el('span', { class: 'muted' }, done === steps.length ? 'All done' : `${done} of ${steps.length} done`)));
    steps.forEach((st, i) => {
      if (!C.planOpen && i !== cur) return; // folded: only the step that is being worked on
      const k = st.done ? 'done' : (i === cur && C.running ? 'now' : 'todo');
      card.append(el('div', { class: 'step ' + k }, el('span', { class: 'chk ' + k, html: st.done ? icon('check', 11) : '' }), el('span', {}, st.text)));
    });
    card.append(el('div', { class: 'bar' + (done === steps.length ? ' done' : '') }, el('i', { style: { width: Math.round(done / steps.length * 100) + '%' } }))); planEl.append(card);
  }
  C.hasPlan = () => !planEl.hidden;

  // ---------- agent events ----------
  function onEvent(ev) {
    if (!ev) return;
    try { LC.live && LC.live.onEvent(ev); } catch (e) { console.warn('live view', e); }
    if (C.running && C.taskId == null && ev.taskId != null) C.taskId = ev.taskId;
    let T = C.turn;
    switch (ev.type) {
      case 'text': if (T) T.text(ev.delta || ''); break;
      case 'activity': if (T) T.row(ev.kind || 'info', (ev.agent && !/^(Worker|Fixer|Reviewer|Planner)/.test(ev.message || '') ? ev.agent + ' · ' : '') + (ev.message || ''), ev.path); LC.logActivity(ev); break;
      case 'subagent': if (T) subRow(T, ev); break;
      case 'team-stats': if (T) T.node(teamCard(ev)); break;
      case 'file-start': if (T) T.changed = true; LC.editor.aiStart(ev.path, ev.original, ev.op); LC.logActivity({ kind: ev.op === 'edit' ? 'edit' : 'write', message: (ev.op === 'edit' ? 'Editing ' : 'Writing ') + ev.path, path: ev.path }); break;
      case 'file-preview': LC.editor.aiPreview(ev.path, ev.content); break;
      case 'file-done':
        if (T) T.changed = T.changed || ev.ok;
        if (!ev.ok && T) T.row('error', `Edit of ${ev.path} failed: ${ev.error || 'unknown error'}`);
        LC.editor.aiDone(ev); LC.logActivity({ kind: ev.ok ? 'write' : 'error', message: ev.ok ? `Finished ${ev.path} (+${ev.added || 0} −${ev.removed || 0})` : `Failed ${ev.path}: ${ev.error || ''}`, path: ev.path }); break;
      case 'command-request': if (T) commandCard(T, ev); LC.logActivity({ kind: 'command', message: 'Command requested: ' + ev.command }); break;
      case 'command-output': { const c = C.cmds.get(ev.commandId); if (c) { c.out.hidden = false; c.out.textContent += ev.chunk; c.out.scrollTop = c.out.scrollHeight; scrollDown(); } break; }
      case 'stats': C.setStats(ev); break;
      case 'plan': lastPlan = ev; renderPlan(ev); break;
      case 'problems': if (LC.problems && ev.list) LC.problems.set(ev.list); break;
      case 'changes': C.refreshChanges(); break;
      case 'done': if (T) { if (ev.summary && ev.summary !== 'stopped' && (T.hasThinking() || !T.hadText)) T.answer(ev.summary); else if (ev.summary && !T.hadText) T.text(ev.summary); if (ev.runnable) runIt(T, ev.runnable); finish(T); } LC.run && LC.run.refreshSoon(); renderPlan(lastPlan); LC.logActivity({ kind: 'info', message: 'Task finished' }); break;
      case 'error': if (T) T.row('error', ev.message || 'Something went wrong'); toast(ev.message || 'Agent error', 'error'); LC.logActivity({ kind: 'error', message: ev.message || 'Agent error' }); if (T && C.running) finish(T); break;
    }
  }

  const cmdPrefix = c => c.trim().split(/\s+/).slice(0, 2).join(' ');
  function commandCard(T, ev) {
    const prefix = cmdPrefix(ev.command), allowed = (LC.state.settings.allowedCommands || []);
    const auto = !!(ev.auto || ev.autoApproved || ev.autoApprove) || allowed.some(p => p && ev.command.trim().startsWith(p));
    const out = el('pre', { class: 'out', hidden: true }), st = el('span', { class: 'st' }, auto ? 'Running …' : '');
    const always = el('input', { type: 'checkbox' });
    const run = el('button', { class: 'btn primary', html: icon('play', 12) + '<span>Yes, run it</span>' });
    const skip = el('button', { class: 'btn', html: '<span>Not now</span>' });
    const acts = el('div', { class: 'acts' }, run, skip, st);
    const decide = ok => { run.disabled = skip.disabled = true; always.disabled = true; acts.replaceChildren(el('span', { class: 'st' }, ok ? 'Running …' : 'Skipped')); C.cmds.get(ev.commandId).st = acts.firstChild;
      try { if (ok && always.checked) { api().approveCommand(ev.commandId, true, prefix); LC.state.settings.allowedCommands = [...new Set([...allowed, prefix])]; } else api().approveCommand(ev.commandId, ok); } catch (e) { fail('Could not send your answer', e); } };
    run.onclick = () => decide(true); skip.onclick = () => decide(false);
    const card = el('div', { class: 'card cmd-card' }, el('h4', {}, auto ? 'Running a command' : 'May I run this?', auto ? el('span', { class: 'tag', style: { marginLeft: 'auto' } }, 'auto-approved') : null),
      el('div', { class: 'cmdline' }, ev.command), out, auto ? acts : null);
    if (!auto) card.append(acts, el('label', { class: 'always' }, always, el('span', {}, 'Always allow ', el('code', {}, prefix))));
    if (auto) { run.remove(); skip.remove(); }
    C.cmds.set(ev.commandId, { out, st }); T.node(card);
  }

  // ---------- changes (review card pinned above the composer) ----------
  let chgBusy = false, chgAgain = false;
  C.acceptAll = async function () { try { await api().acceptAll(); } catch (er) { return fail('Could not keep the changes', er); } await C.refreshChanges(); };
  C.rejectAll = async function () {
    const list = LC.state.changes || []; if (!list.length) return toast('Nothing to discard.', 'info');
    if (!(await LC.confirmDialog('Discard all changes?', `${list.length} file${list.length > 1 ? 's' : ''} will go back to how they were before the AI touched them.`, 'Discard all', true))) return;
    try { await api().rejectAll(); } catch (er) { return fail('Could not discard the changes', er); } await C.refreshChanges(); LC.explorer.load();
  };
  C.refreshChanges = async function () {
    if (chgBusy) { chgAgain = true; return; }
    chgBusy = true;
    try {
      LC.state.changes = (await api().listChanges()) || [];
      try { const l = (await api().listCheckpoints()) || []; const fresh = l.filter(c => !C.ckptBefore.has(c.id)); C.backTo = fresh[0] || null; } catch { C.backTo = null; }
      renderChanges(); LC.explorer.renderProgress();
      await LC.editor.syncAll();
    } catch (e) { fail('Could not load changes', e); }
    chgBusy = false; if (chgAgain) { chgAgain = false; C.refreshChanges(); }
  };
  function renderChanges() {
    const list = LC.state.changes || []; changesEl.textContent = '';
    changesEl.hidden = !list.length; if (!list.length) return;
    const card = el('div', { class: 'card' });
    card.append(el('h4', {}, el('button', { class: 'chg-toggle' + (C.changesOpen ? ' open' : ''), html: icon('chevron', 14), onclick: () => { C.changesOpen = !C.changesOpen; renderChanges(); } }), 'Changes to review', el('span', { class: 'muted' }, `${list.length} file${list.length > 1 ? 's' : ''}`)));
    if (C.changesOpen) {
      const rows = el('div', { class: 'rows' });
      for (const c of list) {
        const d = c.path.includes('/') ? c.path.slice(0, c.path.lastIndexOf('/')) : '';
        rows.append(el('div', { class: 'chg', title: c.path, onclick: () => LC.editor.openFile(c.path) }, fileIcon(c.path), el('span', { class: 'nm' }, baseName(c.path), d ? el('span', { class: 'dir' }, d) : ''),
          el('span', { class: 'plus' }, '+' + (c.added || 0)), el('span', { class: 'minus' }, '−' + (c.removed || 0)),
          el('span', { class: 'acts' }, el('button', { class: 'mini ok', title: 'Keep this file', html: icon('check', 13), onclick: e => { e.stopPropagation(); LC.editor.fileAction(c.path, 'accept'); } }),
            el('button', { class: 'mini no', title: 'Discard this file', html: icon('x', 13), onclick: e => { e.stopPropagation(); LC.editor.fileAction(c.path, 'reject'); } }))));
      }
      card.append(rows);
    }
    card.append(el('div', { class: 'chg-foot' }, el('button', { class: 'btn primary sm', onclick: () => C.acceptAll() }, 'Keep all'), el('button', { class: 'btn sm', onclick: () => C.rejectAll() }, 'Discard all'),
      C.backTo ? el('button', { class: 'btn ghost sm back', title: 'Undo everything the AI did in its last request', html: icon('undo', 13) + '<span>Back to before</span>', onclick: restoreBack }) : null));
    changesEl.append(card);
  }
})(window);
