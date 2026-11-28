// Run anything: top-bar Run button + menu, F5 / Shift+F5, run terminals, exit toasts.
(function (g) {
  const { $, el, icon, toast, fail, errMsg, debounce } = LC;
  const api = () => window.api;
  const R = LC.run = { plans: [], filePlans: [], running: new Map(), menuOpen: false };
  let wrap, btn, caret, menu;

  const isRunning = () => R.running.size > 0;
  const hasApi = () => !!(api() && api().runDetect);

  // ---------- detection ----------
  R.refresh = async function () {
    if (!hasApi() || !LC.state.root) { R.plans = []; renderBtn(); return R.plans; }
    try { R.plans = (await api().runDetect()).filter(p => p.kind !== 'file'); } catch (e) { R.plans = []; }
    renderBtn(); return R.plans;
  };
  R.refreshSoon = debounce(() => R.refresh(), 1200);
  R.reset = async function (changed) {
    if (changed) R.running.clear();
    await R.refresh();
    try { if (hasApi() && api().runList) for (const r of (await api().runList()) || []) if (r.state === 'running') R.running.set(r.runId, { termId: r.termId, label: r.label }); } catch { }
    renderBtn();
  };
  const best = () => R.plans.find(p => p.available) || null;

  // ---------- start / stop ----------
  R.start = async function (planOrCmd) {
    if (!hasApi()) return toast('Running is not available here', 'info');
    if (!LC.state.root) return toast('Open a project first', 'info');
    closeMenu();
    try { if (LC.editor.active && LC.editor.active.dirty) await LC.editor.save(); } catch { }
    try { return await api().runStart(planOrCmd); } catch (e) { fail('Could not start that', e); }
  };
  R.runBest = async function () {
    if (isRunning()) return toast('Something is already running. Press Shift+F5 to stop it.', 'info');
    const plans = await R.refresh(), p = best();
    if (p) return R.start(p.id);
    const f = LC.editor.activePath && LC.editor.activePath();
    if (f) { const fp = await filePlans(f); const ok = fp.find(x => x.available); if (ok) return R.start(ok.id); }
    const miss = plans.find(x => !x.available);
    toast(miss ? `${miss.label} needs ${miss.missing || 'a tool'} which is not installed.${miss.installHint ? ' Try: ' + miss.installHint : ''}` : 'Nothing to run yet. Ask the AI to build something, or use "Edit run command".', 'info', 6000);
    openMenu();
  };
  R.runFile = async function () {
    const f = LC.editor.activePath && LC.editor.activePath();
    if (!f) return toast('Open a file first', 'info');
    const fp = await filePlans(f), p = fp.find(x => x.available);
    if (p) return R.start(p.id);
    const m = fp[0]; toast(m ? `${m.label} needs ${m.missing || 'a tool'} which is not installed.${m.installHint ? ' Try: ' + m.installHint : ''}` : 'There is no way to run this kind of file.', 'info', 6000);
  };
  R.stop = async function () {
    for (const id of [...R.running.keys()]) { R.running.get(id).stopped = true; try { await api().runStop(id); } catch (e) { fail('Could not stop that', e); } }
  };
  async function filePlans(rel) {
    if (!hasApi() || !rel) return [];
    try { return (await api().runDetect(rel)).filter(p => p.kind === 'file'); } catch { return []; }
  }

  // ---------- events ----------
  function onEvent(ev) {
    if (!ev) return;
    if (ev.type === 'started') {
      R.running.set(ev.runId, { termId: ev.termId, label: ev.label, t: Date.now() });
      if (ev.termId != null && LC.term && LC.term.attach) LC.term.attach(ev.termId, '▶ ' + (ev.label || 'run'));
      renderBtn(); renderMenu();
    } else if (ev.type === 'exited') {
      const r = R.running.get(ev.runId); R.running.delete(ev.runId);
      const label = ev.label || (r && r.label) || 'Program', termId = ev.termId != null ? ev.termId : r && r.termId, code = ev.code;
      setTimeout(() => { // if the terminal did not print its own exit line, add one
        const t = LC.term && LC.term.terms.get(termId);
        if (t && !t.exited) { t.exited = true; LC.term.renderList && LC.term.renderList(); }
      }, 200);
      if (code === 0) toast(`${label} finished (exit code 0)`, 'ok');
      else if (r && r.stopped) toast(`${label} stopped`, 'info');
      else toast(`${label} exited with code ${code == null ? '?' : code}`, 'error');
      renderBtn(); renderMenu();
    }
  }

  // ---------- top bar ----------
  function renderBtn() {
    if (!btn) return;
    const run = isRunning(), p = best();
    wrap.classList.toggle('running', run);
    btn.textContent = '';
    if (run) btn.append(el('span', { class: 'run-dot' }), el('span', { html: icon('stop', 14) }), 'Stop');
    else btn.append(el('span', { html: icon('play', 14) }), 'Run');
    btn.title = run ? 'Stop (Shift+F5)' : p ? `Run: ${p.label} (F5)` : 'Run (F5)';
    btn.dataset.state = run ? 'running' : 'idle';
    btn.classList.toggle('dim', !run && !p);
  }
  function closeMenu() { R.menuOpen = false; if (menu) menu.hidden = true; }
  async function openMenu() {
    R.menuOpen = true; menu.hidden = false; placeMenu(); renderMenu();
    const f = LC.editor.activePath && LC.editor.activePath();
    const [plans, fp] = await Promise.all([R.refresh(), filePlans(f)]);
    R.filePlans = fp; if (R.menuOpen) renderMenu();
  }
  function placeMenu() { const r = wrap.getBoundingClientRect(); menu.style.top = r.bottom + 6 + 'px'; menu.style.left = Math.max(8, Math.min(window.innerWidth - 340, r.left)) + 'px'; }
  function copy(text) { try { navigator.clipboard.writeText(text).then(() => toast('Copied', 'ok', 1500), () => toast(text, 'info', 6000)); } catch { toast(text, 'info', 6000); } }
  function planRow(p) {
    const row = el('div', { class: 'run-plan' + (p.available ? '' : ' unavailable'), 'data-id': p.id, 'data-kind': p.kind || 'project', title: p.command || '' },
      el('span', { class: 'rp-ic', html: icon(p.available ? 'play' : 'alert', 14) }),
      el('span', { class: 'rp-main' }, el('span', { class: 'rp-label' }, p.label), el('span', { class: 'rp-cmd' }, p.command || ''),
        p.available ? null : el('span', { class: 'rp-hint' }, `Needs ${p.missing || 'a tool'} (not installed)`, p.installHint ? el('code', {}, p.installHint) : null)),
      p.available ? null : (p.installHint ? el('button', { class: 'btn ghost sm rp-copy', title: 'Copy the install command', html: icon('copy', 13), onclick: e => { e.stopPropagation(); copy(p.installHint); } }) : null));
    if (p.available) row.addEventListener('click', () => R.start(p.id));
    return row;
  }
  function renderMenu() {
    if (!menu || menu.hidden) return;
    menu.textContent = '';
    if (isRunning()) menu.append(el('button', { class: 'run-item stop', id: 'run-stop-item', onclick: () => { closeMenu(); R.stop(); } }, el('span', { html: icon('stop', 14) }), 'Stop', el('kbd', {}, 'Shift+F5')));
    menu.append(el('div', { class: 'run-grp' }, 'This project'));
    if (R.plans.length) R.plans.forEach(p => menu.append(planRow(p)));
    else menu.append(el('div', { class: 'run-none' }, 'Nothing runnable found yet. Ask the AI to build something, or set your own command below.'));
    const f = LC.editor.activePath && LC.editor.activePath();
    if (f) {
      menu.append(el('div', { class: 'run-grp' }, 'Run current file', el('span', { class: 'run-file' }, f.split('/').pop())));
      if (R.filePlans.length) R.filePlans.forEach(p => menu.append(planRow(p)));
      else menu.append(el('div', { class: 'run-none' }, 'No way to run this kind of file.'));
    }
    menu.append(el('div', { class: 'run-sep' }), el('button', { class: 'run-item', id: 'run-edit', onclick: () => { closeMenu(); R.editCommand(); } }, el('span', { html: icon('edit', 14) }), 'Edit run command …'));
  }

  // ---------- "Edit run command" dialog ----------
  R.editCommand = function () {
    if (!hasApi()) return;
    if (document.querySelector('.run-edit-back')) return;
    const cur = (R.plans.find(p => /^(saved|custom|project-command)/.test(String(p.id))) || {}).command || '';
    const input = el('input', { type: 'text', id: 'run-cmd-input', value: cur, placeholder: 'e.g. python3 main.py   or   npm run dev', spellcheck: 'false' });
    const back = el('div', { class: 'modal-back run-edit-back' });
    const close = () => back.remove();
    const save = async v => { try { await api().setRunCommand(v || null); toast(v ? 'Run command saved' : 'Run command cleared', 'ok'); close(); R.refresh(); } catch (e) { fail('Could not save the run command', e); } };
    back.append(el('div', { class: 'modal small' }, el('div', { class: 'modal-title' }, 'Run command'),
      el('div', { class: 'modal-body' }, 'The Run button starts this command in the project folder. Leave it empty to let Local Coder pick one automatically.'), input,
      el('div', { class: 'modal-actions' }, el('button', { class: 'btn ghost', onclick: () => save('') }, 'Clear'), el('span', { class: 'grow' }), el('button', { class: 'btn', onclick: close }, 'Cancel'), el('button', { class: 'btn primary', id: 'run-cmd-save', onclick: () => save(input.value.trim()) }, 'Save'))));
    input.addEventListener('keydown', e => { if (e.key === 'Enter') { e.preventDefault(); save(input.value.trim()); } else if (e.key === 'Escape') close(); });
    back.addEventListener('mousedown', e => { if (e.target === back) close(); });
    $('#overlays').append(back); input.focus(); input.select();
  };

  // ---------- init ----------
  R.init = function () {
    btn = el('button', { class: 'run-btn', id: 'run-btn', onclick: () => (isRunning() ? R.stop() : R.runBest()) });
    caret = el('button', { class: 'run-caret', id: 'run-caret', title: 'Run options', html: icon('chevdown', 14), onclick: e => { e.stopPropagation(); R.menuOpen ? closeMenu() : openMenu(); } });
    wrap = el('div', { class: 'run-wrap', id: 'run-wrap' }, btn, caret);
    menu = el('div', { class: 'run-menu', id: 'run-menu', hidden: true });
    $('#views').after(wrap); $('#overlays').append(menu);
    document.addEventListener('mousedown', e => { if (R.menuOpen && !menu.contains(e.target) && !wrap.contains(e.target)) closeMenu(); }, true);
    window.addEventListener('resize', () => R.menuOpen && placeMenu());
    document.addEventListener('keydown', e => {
      if (e.key === 'Escape' && R.menuOpen) { closeMenu(); return; }
      if (e.key !== 'F5' || e.ctrlKey || e.metaKey || e.altKey) return;
      e.preventDefault(); e.stopPropagation();
      if (e.shiftKey) R.stop(); else R.runBest();
    }, true);
    if (hasApi() && api().onRunEvent) api().onRunEvent(onEvent);
    renderBtn();
  };
})(window);
