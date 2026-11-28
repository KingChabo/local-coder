// File tree + quick open
(function (g) {
  const { $, el, icon, fileIcon, baseName, fuzzy } = LC;
  const X = LC.explorer = { expanded: new Set(['']), editing: new Set(), touched: new Set(), activePath: null };

  function flatten(n, out) { if (n.type === 'file') out.push(n.path); else for (const c of n.children || []) flatten(c, out); return out; }
  const sortKids = a => a.slice().sort((x, y) => (x.type === y.type ? x.name.localeCompare(y.name, undefined, { numeric: true }) : x.type === 'dir' ? -1 : 1));

  X.load = async function () {
    try {
      const t = await window.api.tree();
      LC.state.tree = t; LC.state.files = flatten(t, []);
    } catch (e) { LC.state.tree = null; LC.state.files = []; if (LC.state.root) LC.fail('Could not read file tree', e); }
    X.render();
  };
  X.reset = function () { X.expanded = new Set(['']); X.editing.clear(); X.touched.clear(); };

  X.render = function () {
    const host = $('#tree'); const scroll = host.parentElement.scrollTop; host.textContent = '';
    const t = LC.state.tree;
    if (!t) { host.append(el('div', { class: 'empty' }, el('div', { class: 'em-ic', html: icon('folder', 28) }), el('div', { class: 'em-title' }, 'No project open yet'), 'Pick a folder and your files will show up here.', el('br'), el('button', { class: 'btn primary', onclick: () => LC.openFolderDialog() }, 'Open a folder'))); X.renderProgress(); return; }
    const kids = sortKids(t.children || []);
    if (!kids.length) host.append(el('div', { class: 'empty' }, el('div', { class: 'em-title' }, 'This folder is empty'), 'Ask the AI to create something, or add files yourself.'));
    for (const c of kids) renderNode(c, 0, host);
    if (t.truncated) host.append(el('div', { class: 'empty' }, 'File list truncated (project is very large).'));
    X.refreshMarks(); X.renderProgress();
    host.parentElement.scrollTop = scroll;
  };

  function renderNode(n, depth, host) {
    const open = n.type === 'dir' && X.expanded.has(n.path);
    const row = el('div', { class: 'trow' + (open ? ' open' : ''), 'data-path': n.path, 'data-type': n.type, style: { paddingLeft: (8 + depth * 14) + 'px' } },
      n.type === 'dir' ? el('span', { class: 'chev', html: icon('chevron', 14) }) : el('span', { class: 'chev' }),
      n.type === 'dir' ? el('span', { class: 'fold-ic', html: icon('folder', 15) }) : fileIcon(n.path),
      el('span', { class: 'nm' }, n.name));
    row.addEventListener('click', () => {
      if (n.type === 'dir') { if (X.expanded.has(n.path)) X.expanded.delete(n.path); else X.expanded.add(n.path); X.render(); }
      else LC.editor.openFile(n.path);
    });
    host.append(row);
    if (open) for (const c of sortKids(n.children || [])) renderNode(c, depth + 1, host);
  }

  X.refreshMarks = function () {
    const dirty = new Set(LC.editor.tabs.filter(t => t.dirty).map(t => t.path));
    for (const row of LC.$$('#tree .trow')) {
      const p = row.dataset.path, isFile = row.dataset.type === 'file';
      row.classList.toggle('ai-editing', X.editing.has(p));
      row.classList.toggle('ai-touched', isFile && X.touched.has(p));
      row.classList.toggle('active', isFile && p === X.activePath);
      row.querySelectorAll('.ai-badge,.dirty-dot').forEach(e => e.remove());
      if (X.editing.has(p) || (isFile && X.touched.has(p))) row.append(el('span', { class: 'ai-badge' }, 'AI'));
      if (isFile && dirty.has(p)) row.append(el('span', { class: 'dirty-dot' }));
    }
  };
  // "In progress": files the AI is writing right now + files it changed (waiting for review)
  X.renderProgress = function () {
    const host = $('#progress'); if (!host) return;
    const changes = LC.state.changes || [], editing = [...X.editing];
    const paths = [...new Set([...editing, ...changes.map(c => c.path)])];
    host.hidden = !paths.length; host.textContent = '';
    if (!paths.length) return;
    host.append(el('div', { class: 'sec-title', style: { margin: '6px 6px 6px' } }, 'In progress'));
    for (const p of paths) {
      const c = changes.find(x => x.path === p), live = X.editing.has(p);
      host.append(el('div', { class: 'prow' + (live ? ' ai' : ''), title: p, onclick: () => LC.editor.openFile(p) }, fileIcon(p), el('span', { class: 'nm' }, baseName(p)),
        live ? el('span', { class: 'badge' }, el('span', { class: 'pdot' }), 'AI writing') : c ? el('span', { class: 'badge', style: { gap: '6px' } }, el('span', { class: 'plus' }, '+' + (c.added || 0)), c.removed ? el('span', { class: 'minus' }, '−' + c.removed) : null) : null));
    }
  };
  X.setActive = function (p) { X.activePath = p; X.refreshMarks(); };

  X.reveal = function (path) {
    const parts = path.split('/'); let acc = ''; let changed = false;
    for (let i = 0; i < parts.length - 1; i++) { acc = acc ? acc + '/' + parts[i] : parts[i]; if (!X.expanded.has(acc)) { X.expanded.add(acc); changed = true; } }
    if (changed) X.render();
    const row = $(`#tree .trow[data-path="${CSS.escape(path)}"]`); if (row) row.scrollIntoView({ block: 'nearest' });
  };
  X.aiMark = function (path, on, touchedDone) {
    if (on) { X.editing.add(path); X.touched.add(path); X.reveal(path); }
    else { X.editing.delete(path); if (!touchedDone) X.touched.delete(path); }
    X.refreshMarks(); X.renderProgress();
  };
  X.clearTouched = function () { X.touched.clear(); X.refreshMarks(); };

  LC.quickOpen = () => LC.palette.open({ filesOnly: true });
})(window);
