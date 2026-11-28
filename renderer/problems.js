// Problems tab: automatic checks after AI edits. Hidden if the backend has no problems API.
(function (g) {
  const { $, el, icon, iconEl, toast, fail, errMsg } = LC;
  const api = () => window.api;
  const P = LC.problems = { list: [], available: false, lastCheck: null };

  P.init = function () {
    P.available = !!(api().getProblems);
    $('#btab-problems').hidden = !P.available;
    if (!P.available) return;
    if (api().onProblems) api().onProblems(l => { P.set(l, true); });
    setInterval(() => { if (!$('#panel-problems').hidden) renderFoot(); }, 5000);
    render();
  };
  P.load = async function () {
    if (!P.available) return;
    try { P.set((await api().getProblems()) || [], false); } catch (e) { fail('Could not load problems', e); }
  };
  P.check = async function () {
    if (!P.available || !api().checkProblems) return;
    try { P.set((await api().checkProblems()) || [], true); } catch (e) { fail('Could not check for problems', e); }
  };
  P.set = function (list, checked) {
    P.list = (list || []).slice().sort((a, b) => (a.severity === b.severity ? 0 : a.severity === 'error' ? -1 : 1));
    if (checked) P.lastCheck = Date.now();
    render(); if (LC.editor && LC.editor.applyMarkers) LC.editor.applyMarkers();
  };
  const ago = t => { const s = Math.max(0, Math.round((Date.now() - t) / 1000)); return s < 60 ? s + ' s' : s < 3600 ? Math.round(s / 60) + ' min' : Math.round(s / 3600) + ' h'; };
  let foot;
  function renderFoot() {
    if (!foot) return;
    foot.textContent = 'Checked automatically after every AI change' + (P.lastCheck ? ' · last check ' + ago(P.lastCheck) + ' ago' : '');
  }
  function render() {
    const errs = P.list.filter(p => p.severity === 'error').length, badge = $('#prob-count');
    badge.hidden = !P.list.length; badge.textContent = P.list.length; badge.classList.toggle('warn', !errs);
    LC.updateProblemStatus && LC.updateProblemStatus(P.list.length, errs);
    const host = $('#panel-problems'); host.textContent = '';
    if (!P.list.length) host.append(el('div', { class: 'prob-ok' }, el('span', { html: icon('check', 20) }), el('div', {}, el('b', {}, 'No problems found'), el('div', { class: 'muted', style: { fontSize: '12.5px' } }, 'Everything looks fine so far.'))));
    for (const p of P.list) {
      const where = `${p.path}:${p.line || 1}`;
      host.append(el('div', { class: 'prob' }, el('span', { class: 'sev ' + p.severity, title: p.severity }), el('span', { class: 'msg', title: p.message }, p.message),
        el('button', { class: 'where', title: 'Open the file at this line', onclick: () => LC.editor.openFile(p.path, { line: p.line || 1 }) }, where),
        el('span', { class: 'acts' },
          el('button', { class: 'btn sm primary', html: '<span>✦</span><span>Fix with AI</span>', onclick: () => LC.chat.ask(`Fix this error in ${where}: ${p.message}`, 'agent') }),
          el('button', { class: 'btn sm', onclick: () => LC.chat.ask(`Explain this error in ${where} in plain language and tell me how to fix it: ${p.message}`, 'ask') }, 'Explain'))));
    }
    const txt = el('span', {}); foot = txt; host.append(el('div', { class: 'prob-foot' }, txt, api().checkProblems ? el('button', { class: 'btn sm ghost', onclick: () => P.check() }, 'Check now') : null));
    renderFoot();
  }
})(window);
