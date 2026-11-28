// Home view: greeting, recent projects, quick actions, recent AI work, AI health.
(function (g) {
  const { $, el, icon, baseName, errMsg, fail } = LC;
  const api = () => window.api;
  const H = LC.home = {};

  const greet = () => { const h = new Date().getHours(); return h < 5 ? 'Good night' : h < 12 ? 'Good morning' : h < 18 ? 'Good afternoon' : 'Good evening'; };
  const rel = t => {
    if (!t) return ''; const d = Date.now() - (typeof t === 'number' ? t : Date.parse(t)); if (isNaN(d)) return '';
    const m = Math.round(d / 60000); if (m < 1) return 'just now'; if (m < 60) return m + ' min ago'; const h = Math.round(m / 60); if (h < 24) return 'today';
    const dd = Math.round(h / 24); return dd === 1 ? 'yesterday' : dd + ' days ago';
  };
  const safe = async (f, d) => { try { return f ? await f() : d; } catch { return d; } };

  H.render = async function () {
    const host = $('#home'); const tok = (H.tok = (H.tok || 0) + 1);
    const [recents, history, health, sys] = await Promise.all([
      safe(() => api().getRecentProjects && api().getRecentProjects(), []), safe(() => api().getHistory && api().getHistory(), []),
      safe(() => api().health && api().health(), null), safe(() => api().systemInfo && api().systemInfo(), null)]);
    let pos = null; if (LC.state.root && api().getLastPosition) pos = await safe(() => api().getLastPosition(LC.state.root), null);
    if (tok !== H.tok) return;
    const hist = Array.isArray(history) ? history.slice().sort((a, b) => (b.time || 0) - (a.time || 0)) : [];
    const lastOpened = {}; for (const h of hist) if (h.root && !lastOpened[h.root]) lastOpened[h.root] = h.time;
    const name = (LC.state.settings && LC.state.settings.userName) || '';
    const inner = el('div', { class: 'home-in' }, el('h1', {}, name ? `${greet()}, ${name}.` : `${greet()}.`), el('div', { class: 'sub' }, 'What are we working on today? Everything runs on your PC, nothing goes to the internet.'));

    inner.append(el('h3', {}, 'Your projects'));
    const grid = el('div', { class: 'pgrid' });
    for (const p of (recents || []).slice(0, 6)) grid.append(el('button', { class: 'proj', title: p, onclick: async () => { await LC.openPath(p); LC.setView('editor'); } },
      el('div', { class: 'thumb' }, (baseName(p) || '?').slice(0, 1).toUpperCase()), el('b', {}, baseName(p)), el('div', { class: 'when' }, lastOpened[p] ? 'Last opened ' + rel(lastOpened[p]) : (p === LC.state.root ? 'Open now' : '')), el('p', {}, '‎' + p)));
    if (!(recents || []).length) grid.append(el('div', { class: 'empty', style: { gridColumn: '1/-1', border: '1px dashed var(--line-strong)', borderRadius: 'var(--radius)' } }, el('div', { class: 'em-title' }, 'No projects yet'), 'Open a folder and it will show up here next time.'));
    inner.append(grid);

    const cont = pos && pos.path ? pos : null, hasRoot = !!LC.state.root;
    const quick = el('div', { class: 'quick' },
      q('folder', 'Open folder', 'Load a different project', () => LC.openFolderDialog().then(() => LC.state.root && LC.setView('editor'))),
      q('play', 'Continue', cont ? `${baseName(LC.state.rootName ? cont.path : cont.path)}, line ${cont.line || 1}` : 'Pick up where you stopped', async () => {
        if (!cont) return LC.toast(hasRoot ? 'Nothing to continue yet in this project.' : 'Open a project first.', 'info');
        LC.setView('editor'); await LC.editor.openFile(cont.path, { line: cont.line || 1 });
      }, !cont),
      q('bulb', 'Understand this project', hasRoot ? 'The AI explains how everything fits together' : 'Open a project first', () => {
        LC.setView('editor'); LC.chat.ask('Give me a friendly overview of this project: what it does, how the folders are organised, the most important files, and where I should start reading.', 'ask');
      }, !hasRoot));
    inner.append(quick);

    const cols = el('div', { class: 'homecols' });
    const recent = el('div', { class: 'card' }, el('h4', {}, 'Recently with the AI'));
    if (!hist.length) recent.append(el('div', { class: 'muted', style: { padding: '8px 0' } }, 'Nothing yet. Ask the AI for something and it will show up here.'));
    for (const h of hist.slice(0, 6)) recent.append(el('div', { class: 'hrow' + (h.root ? ' link' : ''), onclick: h.root ? async () => { if (h.root !== LC.state.root) await LC.openPath(h.root); LC.setView('editor'); } : null },
      el('span', { class: 't', title: h.summary || h.request }, (h.summary || h.request || 'Request'), h.root ? el('span', { class: 'muted' }, ' · ' + baseName(h.root)) : ''), el('span', { class: 'w' }, rel(h.time))));
    const hl = el('div', { class: 'card health' }, el('h4', {}, 'How your AI is doing'));
    const row = (l, v, st) => hl.append(el('div', { class: 'hrow' }, el('span', { class: 't' }, l), el('span', {}, st ? el('span', { class: 'dot ' + st }) : null, v)));
    if (health) { row('Chat model', health.chat ? 'ready' : 'not available', health.chat ? '' : 'off'); row('Autocomplete', health.fim ? 'ready' : 'not available', health.fim ? '' : 'off'); }
    else row('Chat model', 'unknown', 'idle');
    if (sys) {
      if (sys.chatModel) row('Model', sys.chatModel);
      row('Project index', sys.indexChunks ? sys.indexChunks.toLocaleString('en') + ' chunks' : 'not built yet');
      if (sys.freeRamGb != null) row('Memory free', Math.round(sys.freeRamGb * 10) / 10 + ' GB');
    }
    cols.append(recent, hl); inner.append(cols);
    if (LC.setup) {
      const sc = el('div', { class: 'card setup-card', id: 'home-setup' }, el('h4', {}, 'Setup check', el('span', { class: 'muted' }, LC.setup.result ? LC.setup.summary(LC.setup.result) : 'checking …')));
      inner.append(sc);
      const fill = (res) => { if (!sc.isConnected && tok !== H.tok) return; sc.querySelector('h4 .muted').textContent = LC.setup.summary(res); sc.append(LC.setup.rows(res, true), el('button', { class: 'btn sm', style: { marginTop: '8px' }, onclick: () => LC.setup.open() }, 'Show all checks')); };
      if (LC.setup.result) fill(LC.setup.result); else LC.setup.check().then((r) => r && fill(r));
    }
    host.textContent = ''; host.append(inner);
  };
  function q(ic, title, sub, fn, disabled) { return el('button', { class: 'q', disabled: !!disabled, onclick: fn }, el('span', { class: 'qi', html: icon(ic, 18) }), el('div', {}, el('b', {}, title), el('span', {}, sub))); }
})(window);
