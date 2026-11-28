// Bottom panels (terminal, AI activity), git panel, search panel
(function (g) {
  const { $, el, icon, iconEl, fileIcon, baseName, toast, fail, errMsg, fmtTime, esc, langOf, debounce } = LC;
  const api = () => window.api;

  // ---------------- AI activity ----------------
  const ACT_ICON = { think: 'think', read: 'read', list: 'list', search: 'search', semantic: 'semantic', write: 'write', edit: 'edit', command: 'command', error: 'error', info: 'info' };
  LC.logActivity = function (ev) {
    const host = $('#panel-activity'); if (!host) return;
    const kind = ev.kind || 'info';
    const row = el('div', { class: 'act-row' }, el('span', { class: 't' }, fmtTime()), el('span', { class: 'k k-' + kind, html: icon(ACT_ICON[kind] || 'info', 14) }),
      el('span', { class: 'm', title: ev.message }, ev.message || '', ev.path && !(ev.message || '').includes(ev.path) ? ' ' : '', ev.path && !(ev.message || '').includes(ev.path) ? el('span', { class: 'p', onclick: () => LC.editor.openFile(ev.path) }, ev.path) : ''));
    if (ev.path) { row.style.cursor = 'pointer'; row.addEventListener('click', () => LC.editor.openFile(ev.path)); }
    const empty = host.querySelector('.empty'); if (empty) empty.remove();
    const stick = host.scrollHeight - host.scrollTop - host.clientHeight < 40;
    host.append(row); while (host.childElementCount > 500) host.firstChild.remove();
    if (stick) host.scrollTop = host.scrollHeight;
  };
  LC.initActivity = function () {
    $('#panel-activity').append(el('div', { class: 'empty' }, el('div', { class: 'em-title' }, 'Nothing yet'), 'Everything the AI reads, changes or runs will be listed here, so you can follow along.'));
  };

  // ---------------- terminal ----------------
  const Tm = LC.term = { terms: new Map(), active: null, pending: new Map(), seq: 0 };
  Tm.init = function () {
    $('#bottom-actions').append(el('button', { class: 'icon-btn', title: 'New terminal', html: icon('plus', 15), onclick: () => Tm.create() }));
    api().onTermData((id, data) => { const t = Tm.terms.get(id); if (t) t.term.write(data); else { const a = Tm.pending.get(id) || []; a.push(data); Tm.pending.set(id, a); } });
    api().onTermExit((id, code) => { const t = Tm.terms.get(id); if (t) { t.exited = true; if (!t.run) t.term.write(`\r\n\x1b[90m[process exited with code ${code}]\x1b[0m\r\n`); renderList(); } });
    new ResizeObserver(() => Tm.fit()).observe($('#term-host'));
  };
  Tm.fit = function () { const t = Tm.active != null && Tm.terms.get(Tm.active); if (t && $('#term-host').offsetWidth > 0) { try { t.fit.fit(); } catch { } } };
  Tm.create = async function () {
    if (!LC.state.root) return toast('Open a project first', 'info');
    Tm.creating = true; LC.showBottom('terminal'); Tm.creating = false;
    const pane = el('div', { class: 'term-pane' }); $('#term-host').append(pane);
    const term = new Terminal({ fontFamily: '"JetBrainsMono Nerd Font","JetBrains Mono","DejaVu Sans Mono",monospace', fontSize: 12.5, cursorBlink: true, allowProposedApi: true, theme: LC.theme.xterm() });
    const fit = new FitAddon.FitAddon(); term.loadAddon(fit); term.open(pane);
    try { fit.fit(); } catch { }
    let id;
    try { id = await api().termCreate({ cols: term.cols || 80, rows: term.rows || 24 }); }
    catch (e) { pane.remove(); term.dispose(); return fail('Could not start terminal', e); }
    const t = { id, term, fit, pane, name: 'bash ' + (++Tm.seq), exited: false };
    Tm.terms.set(id, t);
    term.onData(d => api().termWrite(id, d));
    term.onResize(({ cols, rows }) => api().termResize(id, cols, rows));
    const pend = Tm.pending.get(id); if (pend) { pend.forEach(d => term.write(d)); Tm.pending.delete(id); }
    Tm.select(id);
  };
  // Show a terminal that the main process created itself (e.g. a Run output terminal).
  Tm.attach = function (id, name) {
    if (Tm.terms.has(id)) { Tm.select(id); return Tm.terms.get(id); }
    Tm.creating = true; LC.showBottom('terminal'); Tm.creating = false;
    const pane = el('div', { class: 'term-pane' }); $('#term-host').append(pane);
    const term = new Terminal({ fontFamily: '"JetBrainsMono Nerd Font","JetBrains Mono","DejaVu Sans Mono",monospace', fontSize: 12.5, cursorBlink: true, allowProposedApi: true, theme: LC.theme.xterm() });
    const fit = new FitAddon.FitAddon(); term.loadAddon(fit); term.open(pane);
    try { fit.fit(); } catch { }
    const t = { id, term, fit, pane, name: name || 'run', exited: false, run: true };
    Tm.terms.set(id, t);
    term.onData(d => api().termWrite(id, d));
    term.onResize(({ cols, rows }) => api().termResize(id, cols, rows));
    const pend = Tm.pending.get(id); if (pend) { pend.forEach(d => term.write(d)); Tm.pending.delete(id); }
    Tm.select(id); return t;
  };
  Tm.select = function (id) {
    Tm.active = id;
    for (const [i, t] of Tm.terms) t.pane.hidden = i !== id;
    renderList(); setTimeout(() => { Tm.fit(); const t = Tm.terms.get(id); if (t) { t.term.focus(); api().termResize(id, t.term.cols, t.term.rows); } }, 30);
  };
  Tm.kill = function (id) {
    const t = Tm.terms.get(id); if (!t) return;
    try { api().termKill(id); } catch (e) { fail('Could not kill terminal', e); }
    t.term.dispose(); t.pane.remove(); Tm.terms.delete(id);
    if (Tm.active === id) { const n = [...Tm.terms.keys()].pop(); if (n != null) Tm.select(n); else Tm.active = null; }
    renderList();
  };
  Tm.killAll = function () { for (const id of [...Tm.terms.keys()]) Tm.kill(id); };
  function renderList() {
    const host = $('#term-list'); host.textContent = '';
    for (const [id, t] of Tm.terms) host.append(el('div', { class: 'term-item' + (id === Tm.active ? ' active' : ''), onclick: () => Tm.select(id) }, iconEl('terminal', 13), el('span', { class: 'nm' }, t.name + (t.exited ? ' (exited)' : '')),
      el('button', { class: 'icon-btn', style: { width: '18px', height: '18px' }, html: icon('x', 11), onclick: e => { e.stopPropagation(); Tm.kill(id); } })));
  }
  Tm.onShow = function () { if (Tm.creating) return; if (!Tm.terms.size && LC.state.root) { if (Tm.starting) return; Tm.starting = true; Tm.create().finally(() => { Tm.starting = false; }); } else Tm.select(Tm.active); };

  // ---------------- git ----------------
  const G = LC.git = { info: null };
  G.init = function () {
    const host = $('#side-git'); host.textContent = '';
    G.body = el('div'); host.append(G.body);
    G.msg = ''; G.refresh = debounce(refresh, 150);
  };
  async function refresh() {
    if (!LC.state.root) { G.info = null; render(); return; }
    try { G.info = await api().gitStatus(); } catch (e) { G.info = { error: errMsg(e) }; }
    LC.state.git = G.info; render(); renderMini(); LC.updateStatusGit && LC.updateStatusGit();
  }
  const staged = f => f.index && f.index !== ' ' && f.index !== '?';
  const changed = f => (f.work && f.work !== ' ') || f.index === '?';
  function stt(ch) { return el('span', { class: 'stt ' + (ch === '?' ? 'U' : ch) }, ch === '?' ? 'U' : ch); }
  function render() {
    const b = G.body; if (!b) return;
    const prevMsg = b.querySelector('textarea'); if (prevMsg) G.msg = prevMsg.value;
    b.textContent = '';
    const info = G.info;
    const badge = $('#git-badge');
    if (!LC.state.root) { b.append(el('div', { class: 'empty' }, el('div', { class: 'em-title' }, 'No project open'), 'Open a folder to see its changes here.')); badge.hidden = true; return; }
    if (!info) { b.append(el('div', { class: 'empty' }, 'Loading...')); return; }
    if (info.error) { b.append(el('div', { class: 'empty' }, 'Git error: ' + info.error, el('br'), el('button', { class: 'btn', onclick: () => refresh() }, 'Retry'))); badge.hidden = true; return; }
    if (info.notRepo) { b.append(el('div', { class: 'empty' }, el('div', { class: 'em-title' }, 'Not tracked by git yet'), 'Run "git init" in the terminal to start keeping a history of your changes.')); badge.hidden = true; return; }
    const files = info.files || [], st = files.filter(staged), ch = files.filter(changed);
    badge.hidden = !files.length; badge.textContent = files.length;
    b.append(el('div', { class: 'branch-line', html: icon('git', 14) + '<span>' + esc(info.branch || 'HEAD') + '</span>' }));
    const box = el('div', { class: 'pad commit-box' }, el('textarea', { placeholder: 'Commit message', spellcheck: 'false' }), el('button', { class: 'btn primary', onclick: commit }, 'Commit' + (st.length ? ` (${st.length})` : '')));
    box.querySelector('textarea').value = G.msg; b.append(box);
    group('Staged Changes', st, true); group('Changes', ch, false);
    if (!files.length) b.append(el('div', { class: 'empty' }, el('div', { class: 'em-title' }, 'All clean'), 'Nothing has changed since the last commit.'));
  }
  function group(title, list, isStaged) {
    if (!list.length) return;
    const h = el('div', { class: 'grp-h' }, el('span', {}, `${title} (${list.length})`));
    h.append(el('button', { class: 'icon-btn', title: isStaged ? 'Unstage all' : 'Stage all', html: icon(isStaged ? 'minus' : 'plus', 14), onclick: async () => { for (const f of list) await act(isStaged ? 'gitUnstage' : 'gitStage', f.path); } }));
    G.body.append(h);
    for (const f of list) {
      const r = el('div', { class: 'grow-f', title: f.path, onclick: () => showDiff(f, isStaged) }, fileIcon(f.path), el('span', { class: 'nm' }, baseName(f.path), el('span', { style: { color: 'var(--muted)', marginLeft: '6px', fontSize: '11px' } }, f.path.includes('/') ? f.path.slice(0, f.path.lastIndexOf('/')) : '')),
        el('span', { class: 'acts' }, el('button', { class: 'icon-btn', title: isStaged ? 'Unstage' : 'Stage', html: icon(isStaged ? 'minus' : 'plus', 14), onclick: e => { e.stopPropagation(); act(isStaged ? 'gitUnstage' : 'gitStage', f.path); } })),
        stt(isStaged ? f.index : (f.index === '?' ? '?' : f.work)));
      G.body.append(r);
    }
  }
  async function act(fn, path) { try { await api()[fn](path); } catch (e) { fail(fn + ' failed', e); } refresh(); }
  async function commit() {
    const ta = G.body.querySelector('textarea'), m = ta.value.trim();
    if (!m) return toast('Enter a commit message first', 'error');
    if (!(G.info.files || []).some(staged)) return toast('Nothing staged. Stage files with the + button first.', 'error');
    try { const out = await api().gitCommit(m); G.msg = ''; toast('Committed' + (out ? ': ' + String(out).split('\n')[0] : ''), 'ok'); } catch (e) { fail('Commit failed', e); }
    refresh();
  }
  function reverseApply(patch, modified) {
    const lines = modified.split('\n'), hunks = []; let cur = null;
    for (const ln of patch.split('\n')) {
      const m = /^@@ -(\d+)(?:,(\d+))? \+(\d+)(?:,(\d+))? @@/.exec(ln);
      if (m) { cur = { ns: +m[3], nl: m[4] == null ? 1 : +m[4], oldL: [], newL: [] }; hunks.push(cur); continue; }
      if (!cur || ln.startsWith('\\')) continue;
      const c = ln[0], t = ln.slice(1);
      if (c === ' ') { cur.oldL.push(t); cur.newL.push(t); } else if (c === '-') cur.oldL.push(t); else if (c === '+') cur.newL.push(t);
    }
    if (!hunks.length) return null;
    for (const h of hunks.reverse()) {
      const start = h.nl ? h.ns - 1 : h.ns, cut = lines.slice(start, start + h.nl);
      if (cut.length !== h.newL.length || cut.some((l, i) => l !== h.newL[i])) return null;
      lines.splice(start, h.nl, ...h.oldL);
    }
    return lines.join('\n');
  }
  async function showDiff(f, isStaged) {
    let patch = '', modified = '';
    try { patch = await api().gitDiff(f.path) || ''; } catch (e) { return fail('git diff failed', e); }
    try { modified = await api().readFile(f.path); } catch { modified = ''; }
    const lang = langOf(f.path);
    if (f.index === '?') return LC.editor.openDiff('git:' + f.path, baseName(f.path) + ' (new)', '', modified, lang);
    if (!patch.trim()) { toast(isStaged ? 'Staged-only change: no working tree diff to show. Opening file.' : 'No differences to show.', 'info'); return LC.editor.openFile(f.path); }
    const orig = reverseApply(patch, modified);
    if (orig == null) return LC.editor.openDiff('git:' + f.path, baseName(f.path) + ' (patch)', '', patch, 'plaintext');
    LC.editor.openDiff('git:' + f.path, baseName(f.path) + ' (diff)', orig, modified, lang);
  }
  G.refresh = debounce(refresh, 150);
  G.refreshNow = refresh;
  // compact version for the bottom "Git" tab
  function renderMini() {
    const h = $('#panel-git'); if (!h) return; h.textContent = '';
    const info = G.info;
    if (!info || info.error || info.notRepo || !LC.state.root) { h.append(el('div', { class: 'empty' }, info && info.notRepo ? 'This folder is not tracked by git yet.' : 'Nothing to show yet.')); return; }
    const files = info.files || [];
    h.append(el('div', { class: 'prob-foot', style: { paddingTop: 0 } }, iconEl('git', 14), el('b', { style: { color: 'var(--accent-text)' } }, info.branch || 'HEAD'), el('span', {}, files.length ? `${files.length} changed file${files.length > 1 ? 's' : ''}` : 'Everything is committed'), el('span', { class: 'grow' }), el('button', { class: 'btn sm', onclick: () => LC.showView('git') }, 'Open source control')));
    for (const f of files) h.append(el('div', { class: 'act-row', style: { cursor: 'pointer' }, onclick: () => showDiff(f, staged(f) && !changed(f)) }, stt(f.index === '?' ? '?' : (changed(f) ? f.work : f.index)), el('span', { class: 'm' }, f.path)));
  }

  // ---------------- search ----------------
  const S = LC.search = { token: 0 };
  const SKIP_EXT = new Set('png jpg jpeg gif webp ico svgz zip gz tar bz2 xz 7z pdf mp3 mp4 wav ogg webm mov ttf otf woff woff2 exe dll so bin glb gltf fbx blend import res scn ctex o a pyc class jar'.split(' '));
  S.init = function () {
    const host = $('#side-search'); host.textContent = '';
    const inp = el('input', { type: 'text', placeholder: 'Search in your files …', spellcheck: 'false', style: { width: '100%' } });
    const cs = el('input', { type: 'checkbox' }), rx = el('input', { type: 'checkbox' });
    S.res = el('div'); S.sum = el('div', { style: { color: 'var(--muted)', padding: '4px 12px', fontSize: '12px' } });
    S.idx = el('div', { class: 'idx' });
    host.append(el('div', { class: 'pad' }, inp, el('div', { class: 'opts' }, el('label', { title: 'Match case' }, cs, el('span', {}, 'Aa')), el('label', { title: 'Regular expression' }, rx, el('span', {}, '.*')))), S.sum, S.res, el('div', { class: 'pad' }, S.idx));
    inp.addEventListener('keydown', e => { if (e.key === 'Enter') run(inp.value, cs.checked, rx.checked); });
    S.input = inp; S.refreshIdx();
    api().onIndexProgress(p => { S.progress = p; renderIdx(); });
  };
  S.focus = () => S.input && S.input.focus();
  S.refreshIdx = async function () {
    try { S.status = await api().indexStatus(); } catch (e) { S.status = { state: 'error', error: errMsg(e) }; }
    renderIdx();
  };
  function renderIdx() {
    const s = S.status || {}, box = S.idx; box.textContent = '';
    const busy = s.state === 'building' || s.state === 'indexing';
    box.append(el('div', { style: { fontWeight: 700, color: 'var(--text)', marginBottom: '4px' } }, 'Project index (helps the AI find things)'),
      el('div', {}, s.error ? 'Error: ' + s.error : `State: ${s.state || 'unknown'}${s.files != null ? ` · ${s.files} files · ${s.chunks} chunks` : ''}`));
    if (busy || S.progress) {
      const p = S.progress && S.progress.total ? S.progress.done / S.progress.total : (s.progress || 0);
      box.append(el('div', { class: 'bar' }, el('i', { style: { width: Math.round(Math.min(1, p) * 100) + '%' } })), el('div', {}, Math.round(Math.min(1, p) * 100) + '%' + (S.progress ? ` (${S.progress.done}/${S.progress.total})` : '')));
    }
    box.append(el('button', { class: 'btn sm', style: { marginTop: '6px' }, disabled: S.building, onclick: build }, S.building ? 'Building...' : 'Build index'));
  }
  async function build() {
    if (!LC.state.root) return toast('Open a project first', 'info');
    S.building = true; S.progress = { done: 0, total: 1 }; renderIdx();
    try { const r = await api().buildIndex(); toast(`Index built: ${r.files} files, ${r.chunks} chunks in ${(r.ms / 1000).toFixed(1)} s`, 'ok'); }
    catch (e) { fail('Index build failed', e); }
    S.building = false; S.progress = null; S.refreshIdx();
  }
  S.build = () => build();
  async function run(q, cs, rx) {
    if (!q) return; if (!LC.state.root) return toast('Open a folder first', 'info');
    const tok = ++S.token; let re;
    try { re = new RegExp(rx ? q : q.replace(/[.*+?^${}()|[\]\\]/g, '\\$&'), cs ? 'g' : 'gi'); } catch (e) { return toast('Invalid regex: ' + e.message, 'error'); }
    S.res.textContent = ''; S.sum.textContent = 'Searching...';
    const files = LC.state.files.filter(f => !SKIP_EXT.has(LC.extOf(f)));
    let hits = 0, nfiles = 0, skipped = 0, i = 0, errs = 0; const MAX = 200;
    async function worker() {
      while (i < files.length && hits < MAX && tok === S.token) {
        const f = files[i++]; let c;
        try { c = await api().readFile(f); } catch { errs++; continue; }
        if (typeof c !== 'string' || c.length > 300000 || c.indexOf('\0') >= 0) { skipped++; continue; }
        const out = []; const ls = c.split('\n');
        for (let n = 0; n < ls.length && hits + out.length < MAX; n++) { re.lastIndex = 0; const m = re.exec(ls[n]); if (m) out.push({ n: n + 1, text: ls[n], idx: m.index, len: m[0].length || 1 }); }
        if (out.length && tok === S.token) { hits += out.length; nfiles++; addFile(f, out); }
      }
    }
    await Promise.all(Array.from({ length: 8 }, worker));
    if (tok !== S.token) return;
    S.sum.textContent = `${hits}${hits >= MAX ? '+' : ''} result${hits === 1 ? '' : 's'} in ${nfiles} file${nfiles === 1 ? '' : 's'}` + (skipped ? ` · ${skipped} skipped (binary or >300 KB)` : '') + (errs ? ` · ${errs} unreadable` : '');
  }
  function addFile(f, out) {
    S.res.append(el('div', { class: 'sr-file' }, fileIcon(f), el('span', {}, baseName(f)), el('span', { style: { color: 'var(--muted)', fontWeight: 400, fontSize: '11px' } }, f)));
    for (const h of out) {
      const start = Math.max(0, h.idx - 30), t = h.text.slice(start, start + 220);
      const a = esc(t.slice(0, h.idx - start)), b = esc(t.slice(h.idx - start, h.idx - start + h.len)), c = esc(t.slice(h.idx - start + h.len));
      S.res.append(el('div', { class: 'sr-hit', title: f + ':' + h.n, html: `<span style="color:var(--muted)">${h.n}</span>&nbsp; ${a}<mark>${b}</mark>${c}`, onclick: () => LC.editor.openFile(f, { line: h.n }) }));
    }
  }
})(window);
