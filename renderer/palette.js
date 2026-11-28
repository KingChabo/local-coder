// Command palette (Ctrl+K): files, commands and "Ask AI".
(function (g) {
  const { $, el, icon, fileIcon, baseName, fuzzy } = LC;
  const Pl = LC.palette = {};

  function commands() {
    const dark = LC.theme.mode === 'dark';
    return [
      { label: dark ? 'Switch to light mode' : 'Switch to dark mode', icon: dark ? 'sun' : 'moon', run: () => LC.theme.toggle() },
      { label: 'Run project', icon: 'play', run: () => LC.run.runBest(), kbd: 'F5' },
      { label: 'Run current file', icon: 'play', run: () => LC.run.runFile() },
      { label: 'Stop running program', icon: 'stop', run: () => LC.run.stop(), kbd: 'Shift+F5' },
      { label: 'Edit run command …', icon: 'edit', run: () => LC.run.editCommand() },
      { label: 'Change language mode …', icon: 'file', run: () => LC.editor.pickLanguage() },
      { label: 'New chat', icon: 'plus', run: () => LC.chat.newChat() },
      { label: 'Open settings', icon: 'settings', run: () => LC.openSettings() },
      { label: 'Setup check (Ollama, models, Godot, sandbox)', icon: 'check', run: () => LC.setup.open() },
      { label: 'Open a folder …', icon: 'folder', run: () => LC.openFolderDialog() },
      { label: 'Go to Home', icon: 'home', run: () => LC.setView('home') },
      { label: 'Go to Editor', icon: 'file', run: () => LC.setView('editor') },
      { label: 'Build project index', icon: 'semantic', run: () => { LC.showView('search'); LC.search.build(); } },
      { label: 'Show terminal', icon: 'terminal', run: () => LC.showBottom('terminal'), kbd: 'Ctrl+`' },
      { label: 'Show problems', icon: 'alert', run: () => LC.showBottom('problems') },
      { label: 'Check for problems now', icon: 'refresh', run: () => LC.problems.check() },
      { label: 'Show or hide the sidebar', icon: 'panel', run: () => LC.toggleSidebar(), kbd: 'Ctrl+B' },
      { label: 'Keep all AI changes', icon: 'check', run: () => LC.chat.acceptAll() },
      { label: 'Discard all AI changes', icon: 'x', run: () => LC.chat.rejectAll() },
      { label: 'Search in files', icon: 'search', run: () => LC.showView('search'), kbd: 'Ctrl+Shift+F' },
      { label: 'Source control', icon: 'git', run: () => LC.showView('git') },
    ];
  }

  Pl.open = function (o) {
    o = o || {}; if (document.querySelector('.pal-back')) return;
    const input = el('input', { type: 'text', placeholder: o.filesOnly ? 'Go to file …' : 'What do you want to do? Open a file, run a command, ask …', spellcheck: 'false' });
    const list = el('div', { class: 'pal-list' });
    const back = el('div', { class: 'modal-back pal-back' }, el('div', { class: 'modal pal' }, el('div', { class: 'pal-in', html: icon('search', 18) }, input), list,
      el('div', { class: 'pal-foot' }, el('span', {}, '↑↓ move'), el('span', {}, 'Enter choose'), el('span', {}, 'Esc close'))));
    input.parentElement.append(input);
    let items = [], sel = 0;
    const close = () => { back.remove(); LC.editor.editor && LC.editor.editor.focus(); };
    const build = () => {
      const q = input.value.trim(); items = [];
      const files = LC.state.files || [];
      const fl = (q ? files.map(f => [f, fuzzy(q, f)]).filter(x => x[1] >= 0).sort((a, b) => b[1] - a[1]).map(x => x[0]) : LC.editor.tabs.filter(t => t.path).map(t => t.path)).slice(0, q ? 8 : 5);
      fl.forEach(f => items.push({ grp: 'Files', label: baseName(f), d: f.includes('/') ? f.slice(0, f.lastIndexOf('/')) : '', file: f, run: () => LC.editor.openFile(f) }));
      if (!o.filesOnly) {
        const cm = commands().filter(c => !q || fuzzy(q, c.label) >= 0).slice(0, q ? 8 : 20);
        cm.forEach(c => items.push(Object.assign({ grp: 'Commands' }, c)));
        if (q) items.push({ grp: 'Ask', label: 'Ask AI: ' + q, icon: 'sparkle', run: () => { LC.chat.focus(); LC.chat.ask(q, 'agent'); }, sub: 'Build mode' }, { grp: 'Ask', label: 'Ask AI (read only): ' + q, icon: 'think', run: () => { LC.chat.focus(); LC.chat.ask(q, 'ask'); } });
      }
      sel = Math.min(sel, Math.max(0, items.length - 1)); render();
    };
    const render = () => {
      list.textContent = ''; let grp = null;
      items.forEach((it, i) => {
        if (it.grp !== grp) { grp = it.grp; list.append(el('div', { class: 'pal-grp' }, grp)); }
        const r = el('div', { class: 'pal-it' + (i === sel ? ' sel' : ''), onclick: () => choose(i), onmousemove: () => { if (sel !== i) { sel = i; list.querySelectorAll('.pal-it').forEach((n, k) => n.classList.toggle('sel', k === i)); } } },
          el('span', { class: 'pi' }, it.file ? fileIcon(it.file) : el('span', { html: icon(it.icon || 'file', 17) })), el('span', { class: 'lab' }, it.label, it.d ? el('span', { class: 'd' }, '  ' + it.d) : ''), it.kbd ? el('kbd', {}, it.kbd) : null);
        list.append(r); if (i === sel) r.scrollIntoView({ block: 'nearest' });
      });
      if (!items.length) list.append(el('div', { class: 'empty' }, 'No matches'));
    };
    const choose = i => { const it = items[i]; if (!it) return; close(); try { it.run(); } catch (e) { LC.fail('Could not run that', e); } };
    input.addEventListener('input', () => { sel = 0; build(); });
    input.addEventListener('keydown', e => {
      if (e.key === 'Escape') close();
      else if (e.key === 'ArrowDown') { sel = Math.min(items.length - 1, sel + 1); render(); e.preventDefault(); }
      else if (e.key === 'ArrowUp') { sel = Math.max(0, sel - 1); render(); e.preventDefault(); }
      else if (e.key === 'Enter') { e.preventDefault(); choose(sel); }
    });
    back.addEventListener('mousedown', e => { if (e.target === back) close(); });
    $('#overlays').append(back); input.focus(); build();
  };
})(window);
