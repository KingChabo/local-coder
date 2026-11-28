// App bootstrap: layout, splitters, status bar, welcome, project lifecycle, shortcuts
(function (g) {
  const { $, $$, el, icon, iconEl, toast, fail, errMsg, baseName, langOf, lsGet, lsSet } = LC;
  const api = () => window.api;
  const S = LC.state;

  // ---------- splitters ----------
  function splitter(id, target, axis, dir, min, maxFn, key) {
    const sp = $(id), t = $(target), prop = axis === 'x' ? 'width' : 'height';
    const saved = lsGet('lc.size.' + key, null); if (saved) t.style[prop] = saved + 'px';
    sp.addEventListener('mousedown', e => {
      e.preventDefault(); const start = axis === 'x' ? e.clientX : e.clientY, size = axis === 'x' ? t.offsetWidth : t.offsetHeight;
      sp.classList.add('drag'); document.body.style.userSelect = 'none'; document.body.style.cursor = axis === 'x' ? 'col-resize' : 'row-resize';
      const mv = ev => { const d = ((axis === 'x' ? ev.clientX : ev.clientY) - start) * dir; const v = Math.max(min, Math.min(maxFn(), size + d)); t.style[prop] = v + 'px'; };
      const up = () => { document.removeEventListener('mousemove', mv); document.removeEventListener('mouseup', up); sp.classList.remove('drag'); document.body.style.userSelect = ''; document.body.style.cursor = ''; lsSet('lc.size.' + key, axis === 'x' ? t.offsetWidth : t.offsetHeight); LC.term && LC.term.fit(); };
      document.addEventListener('mousemove', mv); document.addEventListener('mouseup', up);
    });
  }

  // ---------- sidebar / bottom ----------
  let view = lsGet('lc.view', 'explorer');
  LC.showView = function (v) {
    const sb = $('#sidebar');
    LC.setView('editor');
    if (v === view && !sb.hidden && arguments[1] === 'toggle') { LC.toggleSidebar(); return; }
    view = v; lsSet('lc.view', v); sb.hidden = false; $('#sp-side').hidden = false;
    $$('.stab').forEach(b => b.classList.toggle('active', b.dataset.view === v));
    $$('.side-view').forEach(x => (x.hidden = x.id !== 'side-' + v));
    const act = $('#side-actions'); act.textContent = '';
    if (v === 'explorer') act.append(el('button', { class: 'icon-btn', title: 'Refresh', html: icon('refresh', 14), onclick: () => LC.explorer.load() }), el('button', { class: 'icon-btn', title: 'Open a folder', html: icon('folder', 14), onclick: () => LC.openFolderDialog() }));
    if (v === 'git') { act.append(el('button', { class: 'icon-btn', title: 'Refresh', html: icon('refresh', 14), onclick: () => LC.git.refreshNow() })); LC.git.refreshNow(); }
    if (v === 'search') { LC.search.refreshIdx(); LC.search.focus(); }
  };
  LC.toggleSidebar = function () { const sb = $('#sidebar'); sb.hidden = !sb.hidden; $('#sp-side').hidden = sb.hidden; };
  LC.showBottom = function (name) {
    LC.setView('editor');
    if (name === 'problems' && !(LC.problems && LC.problems.available)) name = 'terminal';
    const b = $('#bottom'); b.hidden = false; $('#sp-bottom').hidden = false;
    $$('.btab').forEach(x => x.classList.toggle('active', x.dataset.panel === name));
    for (const n of ['problems', 'terminal', 'activity', 'git']) $('#panel-' + n).hidden = name !== n;
    LC.state.bottom = name; lsSet('lc.bottom', name); if (name === 'terminal') LC.term.onShow();
  };
  LC.toggleBottom = function () { const b = $('#bottom'); if (b.hidden) LC.showBottom(LC.state.bottom || 'terminal'); else { b.hidden = true; $('#sp-bottom').hidden = true; } };

  // ---------- Editor / Home switch ----------
  LC.setView = function (v) {
    const home = v === 'home', live = v === 'live'; $('#app').classList.toggle('homeview', home); $('#home').hidden = !home;
    $('#app').classList.toggle('liveview', live); $('#live').hidden = !live;
    $$('#views button').forEach(b => b.classList.toggle('on', b.dataset.v === v)); LC.state.view = v;
    if (home) LC.home.render(); else if (live) LC.live.onShow(); else LC.editor.editor && LC.editor.editor.layout();
  };

  // ---------- top bar ----------
  function buildTop() {
    $('#cmdbar').append(el('span', { html: icon('search', 16) }), el('span', { class: 'txt' }, 'What do you want to do? Open a file, run a command, ask …'), el('kbd', {}, 'Ctrl K'));
    $('#cmdbar').onclick = () => LC.palette.open();
    $('#crumb').onclick = () => LC.setView('home');
    $$('#views button').forEach(b => (b.onclick = () => LC.setView(b.dataset.v)));
    const th = $('#btn-theme'), setIc = () => { th.innerHTML = icon(LC.theme.mode === 'dark' ? 'sun' : 'moon', 17); th.title = LC.theme.mode === 'dark' ? 'Switch to light mode' : 'Switch to dark mode'; };
    th.onclick = () => LC.theme.toggle(); setIc(); LC.theme.onChange(setIc);
    $('#btn-settings').innerHTML = icon('sliders', 17); $('#btn-settings').onclick = () => LC.openSettings();
    $('#ai-pill').onclick = () => LC.checkHealth();
  }
  function renderCrumb() {
    const c = $('#crumb'); c.textContent = '';
    if (!S.root) { c.append('No project open'); return; }
    c.append(el('b', {}, S.rootName)); const br = S.git && S.git.branch; if (br) c.append(' · ', iconEl('git', 13), br);
  }
  let health = null, busy = false;
  function renderPill() {
    const p = $('#ai-pill'); p.textContent = '';
    const cls = busy ? 'busy' : health && health.chat ? '' : health ? 'off' : 'idle';
    const txt = busy ? 'AI busy' : health && health.chat ? 'AI ready · fast' : health ? 'AI offline' : 'AI …';
    p.append(el('span', { class: 'dot ' + cls }), txt); p.title = health && health.details ? health.details : 'Status of your local AI (click to re-check)';
  }
  LC.checkHealth = async function () { try { health = await api().health(); } catch (e) { health = { chat: false, details: errMsg(e) }; } LC.state.health = health; renderPill(); };

  // ---------- status bar ----------
  const SB = {};
  function buildStatus() {
    const bar = $('#statusbar'); bar.textContent = '';
    const item = (k, tag, attrs) => (SB[k] = el(tag || 'span', Object.assign({ class: 'sb' }, attrs || {})));
    bar.append(item('ai'), item('tps'), el('span', { class: 'grow' }), item('prob', 'button', { title: 'Show problems', onclick: () => LC.showBottom('problems') }), item('ac', 'button', { title: 'Turn inline suggestions on or off', onclick: toggleAc }), item('lang', 'button', { title: 'Change the language mode of this file', id: 'sb-lang', onclick: () => LC.editor.pickLanguage() }), item('pos'));
    SB.pos.textContent = 'Line 1, column 1';
    LC.setAiStatus(null); LC.setFimState('idle'); LC.updateProblemStatus(0, 0);
  }
  function updateStatus() { renderCrumb(); LC.updateStatusGit(); }
  LC.updateStatusGit = function () { renderCrumb(); };
  LC.updateProblemStatus = (n, errs) => { if (!SB.prob) return; SB.prob.hidden = !(LC.problems && LC.problems.available); SB.prob.textContent = ''; SB.prob.append(el('span', { class: 'dot ' + (n ? 'off' : '') }), n ? `${n} problem${n > 1 ? 's' : ''}` : 'No problems'); };
  let aiPath = null, aiBusy = false;
  function renderAi() {
    SB.ai.textContent = ''; SB.ai.classList.toggle('ai-on', !!(aiPath || aiBusy));
    if (aiPath) { const t = LC.editor.fileEntry(aiPath), ln = t && t.ai && t.ai.caretLine; SB.ai.append('✦ The AI is writing in ', el('code', {}, baseName(aiPath)), ln ? ` · line ${ln}` : ''); }
    else if (aiBusy) SB.ai.append('✦ The AI is working …');
    else SB.ai.append(el('span', { class: 'muted' }, '✦ AI is resting'));
    busy = aiBusy || !!aiPath; renderPill();
  }
  LC.setAiStatus = p => { aiPath = p; renderAi(); };
  LC.setAiBusy = b => { aiBusy = b; renderAi(); };
  LC.setCursor = (l, c) => {
    SB.pos.textContent = `Line ${l}, column ${c}`; const t = LC.editor.active, isF = t && t.type === 'file';
    SB.lang.hidden = !isF; SB.lang.textContent = isF ? LC.editor.langLabel(t.model.getLanguageId()) : '';
  };
  LC.setStats = s => { SB.tps.textContent = s.tps ? s.tps.toFixed(0) + ' tok/s' : ''; };
  let fimLast = null;
  LC.setFimState = (st, ms) => {
    if (ms != null) fimLast = ms;
    SB.ac.classList.toggle('off', !S.autocomplete);
    SB.ac.textContent = 'Suggestions ' + (S.autocomplete ? 'on' : 'off') + (S.autocomplete ? (st === 'busy' ? ' · …' : st === 'err' ? ' · error' : fimLast != null ? ' · ' + Math.round(fimLast) + ' ms' : '') : '');
  };
  async function toggleAc() {
    S.autocomplete = !S.autocomplete; LC.setFimState('idle');
    try { S.settings = await api().setSettings({ autocomplete: S.autocomplete }); } catch (e) { fail('Could not save that setting', e); }
  }
  LC.applySettings = s => { S.settings = s || {}; S.autocomplete = !!S.settings.autocomplete; if (S.settings.theme && S.settings.theme !== LC.theme.pref) LC.theme.apply(S.settings.theme); if (LC.chat.updateFooter) LC.chat.updateFooter(); updateStatus(); LC.setFimState('idle'); };

  // ---------- welcome (editor view, no file open) ----------
  LC.updateWelcome = function () {
    const w = $('#welcome');
    const hasTab = LC.editor.tabs.length > 0;
    if (S.root && hasTab) { w.hidden = true; return; }
    w.hidden = false; w.textContent = '';
    const keys = el('div', { class: 'keys' }); for (const [k, d] of [['Ctrl K', 'Command bar'], ['Ctrl P', 'Jump to a file'], ['Ctrl L', 'Talk to the AI'], ['Ctrl S', 'Save'], ['Ctrl `', 'Terminal']]) keys.append(el('kbd', {}, k), el('span', {}, d));
    if (S.root) w.append(el('div', { class: 'wel' }, el('div', { class: 'wel-ic' }, '✦'), el('h1', {}, S.rootName), el('div', { class: 'sub' }, 'Pick a file on the left, or tell the AI what you would like to build.'), keys));
    else w.append(el('div', { class: 'wel' }, el('div', { class: 'wel-ic' }, '✦'), el('h1', {}, 'Welcome to Local Coder'), el('div', { class: 'sub' }, 'Open a project and your AI helper gets to work. Your code never leaves this computer.'),
      el('button', { class: 'btn primary', onclick: () => LC.openFolderDialog() }, 'Open a folder'), ' ', el('button', { class: 'btn', onclick: () => LC.setView('home') }, 'Go to Home')));
  };

  // ---------- project lifecycle ----------
  LC.openFolderDialog = async function () {
    try { const r = await api().openProjectDialog(); if (r && r.root) await LC.openRoot(r.root); } catch (e) { fail('Could not open folder', e); }
  };
  LC.openPath = async function (p) { try { const r = await api().openProject(p); await LC.openRoot((r && r.root) || p); } catch (e) { fail('Could not open ' + p, e); } };
  LC.openRoot = async function (root) {
    const same = S.root === root; S.root = root; S.rootName = baseName(root.replace(/\/+$/, '')) || root;
    if (!same) { LC.editor.closeAll(); LC.term.killAll(); LC.explorer.reset(); LC.chat.resetView(); S.changes = []; S.git = null; LC.live.reset(); }
    updateStatus(); await LC.explorer.load(); LC.updateWelcome();
    LC.git.refresh(); LC.chat.refreshChanges(); LC.search.refreshIdx(); LC.problems.load(); LC.run && LC.run.reset(!same);
    document.title = S.rootName + ' - Local Coder';
    if (LC.state.view === 'home') LC.home.render();
    if (!same && !$('#bottom').hidden && LC.state.bottom === 'terminal') LC.term.onShow();
  };

  // ---------- keyboard ----------
  function keys() {
    document.addEventListener('keydown', e => {
      if (!(e.ctrlKey || e.metaKey) || e.altKey) return;
      const k = e.key.toLowerCase(); let h = true;
      if (k === 's') LC.editor.save(); else if (k === 'k') LC.palette.open(); else if (k === 'p' && !e.shiftKey) LC.quickOpen(); else if (k === 'l') { LC.setView('editor'); LC.chat.focus(); } else if (k === 'i') LC.chat.focus(true);
      else if (k === 'b') LC.toggleSidebar(); else if (k === '`') LC.toggleBottom(); else if (e.shiftKey && k === 'f') { LC.showView('search'); } else h = false;
      if (h) { e.preventDefault(); e.stopPropagation(); }
    }, true);
  }

  // ---------- boot ----------
  async function start() {
    buildTop(); buildStatus();
    $$('.stab').forEach(b => (b.onclick = () => LC.showView(b.dataset.view, b.dataset.view === view ? 'toggle' : null)));
    $$('.btab').forEach(b => (b.onclick = () => LC.showBottom(b.dataset.panel)));
    splitter('#sp-side', '#sidebar', 'x', 1, 180, () => 520, 'side');
    splitter('#sp-chat', '#chat', 'x', -1, 280, () => 760, 'chat');
    splitter('#sp-bottom', '#bottom', 'y', -1, 60, () => window.innerHeight - 260, 'bottom');
    LC.editor.init(); LC.chat.init(); LC.git.init(); LC.search.init(); LC.initActivity(); LC.term.init(); LC.problems.init(); LC.run.init(); LC.live.init();
    { const v = view; view = null; LC.showView(v); }
    LC.showBottom(LC.problems.available ? lsGet('lc.bottom', 'problems') === 'terminal' ? 'problems' : lsGet('lc.bottom', 'problems') : 'terminal');
    keys();
    try { LC.applySettings(await api().getSettings()); } catch (e) { fail('Could not load settings', e); LC.applySettings({}); }
    LC.checkHealth(); setInterval(LC.checkHealth, 30000);
    api().onFsChanged(paths => { clearTimeout(start.t); start.t = setTimeout(() => { if (!S.root) return; LC.explorer.load(); LC.editor.onFsChanged(paths); LC.git.refresh(); LC.run && LC.run.refreshSoon(); }, 120); });
    if (api().onProjectChanged) api().onProjectChanged(p => { if (p && p.root) LC.openRoot(p.root); else { S.root = null; S.rootName = ''; LC.editor.closeAll(); LC.explorer.load(); updateStatus(); LC.updateWelcome(); } });
    let cur = null;
    try { cur = api().getCurrentProject ? await api().getCurrentProject() : null; } catch (e) { fail('Could not query current project', e); }
    if (cur && cur.root) { await LC.openRoot(cur.root); LC.setView('editor'); } else { LC.explorer.render(); LC.updateWelcome(); LC.setView('home'); }
    setTimeout(() => { LC.setup && LC.setup.startup().catch((e) => console.warn('setup check', e)); }, 600);
  }

  function boot() {
    if (!window.api) { document.body.innerHTML = '<pre style="padding:20px;color:#c4513b">window.api is missing: the preload script did not load.</pre>'; return; }
    require.config({ paths: { vs: '../node_modules/monaco-editor/min/vs' } });
    require(['vs/editor/editor.main'], () => start().catch(e => fail('Startup failed', e)), e => fail('Monaco failed to load', e));
  }
  window.addEventListener('error', e => !/ResizeObserver/.test(e.message || '') && LC.toast('Something unexpected happened: ' + (e.message || e), 'error'));
  window.addEventListener('unhandledrejection', e => LC.toast('Something went wrong: ' + errMsg(e.reason), 'error'));
  boot();
})(window);
