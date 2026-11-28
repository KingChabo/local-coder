// Setup check: Ollama, models, Godot, tools, sandbox, memory. Shown on first start, whenever something essential is
// missing at startup, from Home, Settings and the command palette. Never installs anything: each problem shows the
// one-line command the user can run.
(function (g) {
  const { $, el, icon, toast, errMsg } = LC;
  const api = () => window.api;
  const S = LC.setup = { result: null, busy: null };
  const lsGet = (k) => { try { return localStorage.getItem(k); } catch { return null; } };
  const lsSet = (k, v) => { try { localStorage.setItem(k, v); } catch { } };

  S.check = async function () {
    if (S.busy) return S.busy;
    S.busy = (async () => {
      try { S.result = api().setupCheck ? await api().setupCheck() : null; } catch (e) { S.result = { ok: false, checks: [{ id: 'ipc', label: 'Setup check', status: 'fail', detail: errMsg(e) }] }; }
      S.busy = null; return S.result;
    })();
    return S.busy;
  };

  const DOT = { ok: '', warn: 'busy', fail: 'off' };
  function rows(res, onlyProblems) {
    const box = el('div', { class: 'setup-list' });
    const list = (res && res.checks) || [];
    for (const c of list) {
      if (onlyProblems && c.status === 'ok') continue;
      const fix = c.fix ? el('div', { class: 'setup-fix' }, el('code', {}, c.fix), el('button', {
        class: 'icon-btn', title: 'Copy', html: icon('copy', 13),
        onclick: async () => { try { await navigator.clipboard.writeText(c.fix.replace(/\s{3,}\(.*\)$/, '').trim()); toast('Copied, paste it into a terminal', 'ok'); } catch { toast('Could not copy', 'error'); } },
      })) : null;
      box.append(el('div', { class: 'setup-row s-' + c.status, 'data-check': c.id },
        el('span', { class: 'dot ' + DOT[c.status] }),
        el('div', { class: 'setup-txt' }, el('b', {}, c.label), el('span', { class: 'muted' }, ' ' + c.detail), fix)));
    }
    if (onlyProblems && !box.childElementCount) box.append(el('div', { class: 'setup-row s-ok' }, el('span', { class: 'dot' }), el('div', { class: 'setup-txt' }, el('b', {}, 'Everything is ready'))));
    return box;
  }
  S.rows = rows;
  function counts(res) {
    const c = { ok: 0, warn: 0, fail: 0 };
    for (const x of (res && res.checks) || []) c[x.status]++;
    return c;
  }
  S.summary = function (res) {
    const c = counts(res);
    return c.fail ? `${c.fail} problem${c.fail === 1 ? '' : 's'} to fix` : c.warn ? `ready, ${c.warn} hint${c.warn === 1 ? '' : 's'}` : 'everything is ready';
  };

  S.open = async function () {
    if (document.querySelector('.setup-back')) return;
    const back = el('div', { class: 'modal-back setup-back', id: 'setup-modal' });
    const body = el('div', { class: 'set-body' }, el('div', { class: 'muted', style: { marginBottom: '10px' } }, 'Local Coder runs fully on this PC. This checks what it needs. Nothing is installed for you: copy a command and run it in a terminal if you want the fix.'));
    const listHost = el('div', {}, el('div', { class: 'muted' }, 'Checking …'));
    body.append(listHost);
    const close = () => { back.remove(); lsSet('lc.setupSeen', '1'); };
    const again = el('button', { class: 'btn', id: 'setup-again', onclick: async () => { listHost.textContent = 'Checking …'; S.result = null; draw(await S.check()); if (LC.state.view === 'home') LC.home.render(); } }, 'Check again');
    back.append(el('div', { class: 'modal' },
      el('div', { class: 'set-head' }, el('span', { style: { flex: 1 } }, 'Setup check'), el('button', { class: 'icon-btn', html: icon('x', 16), onclick: close })), body,
      el('div', { class: 'set-foot' }, again, el('button', { class: 'btn primary', id: 'setup-close', onclick: close }, 'Continue'))));
    back.addEventListener('mousedown', (e) => { if (e.target === back) close(); });
    back.addEventListener('keydown', (e) => { if (e.key === 'Escape') close(); });
    $('#overlays').append(back);
    const draw = (res) => { listHost.textContent = ''; listHost.append(el('div', { class: 'setup-sum' }, S.summary(res)), rows(res, false)); };
    draw(S.result || await S.check());
  };

  /** At startup: open the full check when something essential fails. On the very first start without problems only a
   *  short note (the Home view shows the setup card), so nothing blocks the window. */
  S.startup = async function () {
    const res = await S.check();
    if (!res) return;
    const first = !lsGet('lc.setupSeen');
    if (!res.ok) return S.open();
    if (first) { lsSet('lc.setupSeen', '1'); toast('Setup check: ' + S.summary(res) + '. Details on the Home view.', 'ok'); }
    if (LC.state.view === 'home') LC.home.render();
  };
})(window);
