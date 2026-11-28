// Settings modal (cards, segmented controls)
(function (g) {
  const { $, el, icon, toast, fail, errMsg } = LC;
  const api = () => window.api;

  LC.openSettings = async function () {
    if (document.querySelector('.set-back')) return;
    const s = Object.assign({}, LC.state.settings);
    let models = { ollama: [], gguf: [] }, modelErr = null;
    try { models = (await api().listModels()) || models; } catch (e) { modelErr = errMsg(e); }
    const f = {}; // key -> { get() }
    const dl = (id, arr) => el('datalist', { id }, (arr || []).map(v => el('option', { value: v })));
    const all = [...(models.ollama || []), ...(models.gguf || [])];
    const text = (k, list) => { const e = el('input', { type: 'text', value: s[k] == null ? '' : s[k], list: list || null, spellcheck: 'false' }); f[k] = { get: () => e.value.trim() }; return e; };
    const num = (k, step) => { const e = el('input', { type: 'number', value: s[k] == null ? '' : s[k], step: step || 1 }); f[k] = { get: () => (e.value === '' ? s[k] : Number(e.value)) }; return e; };
    const segc = (k, opts, labels, onPick) => {
      let cur = s[k]; const seg = el('div', { class: 'seg wide' });
      opts.forEach((o, i) => seg.append(el('button', { class: o === cur ? 'on' : '', onclick: () => { cur = o; seg.querySelectorAll('button').forEach((b, j) => b.classList.toggle('on', j === i)); onPick && onPick(o); } }, labels ? labels[i] : o)));
      f[k] = { get: () => cur }; return seg;
    };
    const sw = k => { let on = !!s[k]; const b = el('button', { class: 'switch' + (on ? ' on' : ''), role: 'switch', onclick: () => { on = !on; b.classList.toggle('on', on); b.setAttribute('aria-checked', on); } }); b.setAttribute('aria-checked', on); f[k] = { get: () => on }; return b; };
    const row = (label, ctl, hint) => [el('label', {}, label), ctl, hint ? el('div', { class: 'hint' }, hint) : null];
    const card = (title, desc, ...kids) => el('div', { class: 'set-card' }, el('h4', {}, title), desc ? el('div', { class: 'desc' }, desc) : null, ...kids);

    // allowed commands
    let allowed = (s.allowedCommands || []).slice(); const tags = el('div', { class: 'tags' });
    const drawTags = () => { tags.textContent = ''; if (!allowed.length) tags.append(el('span', { class: 'muted', style: { fontSize: '12.5px' } }, 'None yet. Tick "Always allow" on a command card to add one.')); allowed.forEach(p => tags.append(el('span', { class: 'chip' }, p, el('button', { title: 'Remove', html: icon('x', 10), onclick: () => { allowed = allowed.filter(x => x !== p); drawTags(); } })))); };
    drawTags(); f.allowedCommands = { get: () => allowed };

    const healthBox = el('div'), serverBox = el('div');
    const back = el('div', { class: 'modal-back set-back' });
    const close = () => back.remove();
    const body = el('div', { class: 'set-body' },
      modelErr ? el('div', { class: 'toast error', style: { animation: 'none' } }, 'Could not list models: ' + modelErr) : null,
      card('Look', 'Light or dark, or follow your system.', el('div', { class: 'set-grid', style: { marginTop: 0 } }, ...row('Theme', (() => { const sg = el('div', { class: 'seg wide' }); [['system', 'System'], ['light', 'Light'], ['dark', 'Dark']].forEach(([v, l]) => sg.append(el('button', { class: LC.theme.pref === v ? 'on' : '', onclick: () => { LC.theme.set(v); sg.querySelectorAll('button').forEach(b => b.classList.toggle('on', b.textContent === l)); } }, l))); return sg; })()))),
      card('Where the AI runs', 'Ollama is the easy choice. llama.cpp can be faster once set up.', el('div', { class: 'set-grid' }, ...row('Engine', segc('backend', ['ollama', 'llamacpp'], ['Ollama', 'llama.cpp']), 'Ollama on :11434, or llama.cpp on :18091 / :18092'), ...row('Ollama address', text('ollamaUrl')))),
      card('Models', null, el('div', { class: 'set-grid', style: { marginTop: 0 } }, dl('dl-models', all),
        ...row('Chat model', text('chatModel', 'dl-models'), 'Ollama tag, or a .gguf file for llama.cpp'), ...row('Autocomplete model', text('fimModel', 'dl-models'), 'Small and fast, suggests code as you type'),
        ...row('Draft model', text('draftModel', 'dl-models'), 'llama.cpp only, speeds up answers. Empty = off'), ...row('Index model', text('embedModel', 'dl-models'), 'Lets the AI search your project by meaning'))),
      card('llama.cpp options', 'Only used when the engine is llama.cpp.', el('div', { class: 'set-grid', style: { marginTop: 0 } }, ...row('Variant', segc('llamacppVariant', ['cpu', 'vulkan'], ['CPU', 'Vulkan'])), ...row('GPU layers', num('gpuLayers'), 'Vulkan only'), ...row('Threads', num('threads')),
        ...row('Context size', num('contextSize', 1024)), ...row('Memory type', segc('kvCacheType', ['f16', 'q8_0', 'q4_0'])))),
      card('Writing & helping', null, el('div', { class: 'set-grid', style: { marginTop: 0 } }, ...row('Creativity', num('temperature', 0.05), 'Lower is more careful (0.2 is a good default)'), ...row('Suggest code as I type', sw('autocomplete')),
        ...row('Suggestion delay (ms)', num('autocompleteDelayMs', 10)), ...row('Suggestion length', num('autocompleteMaxTokens', 8)), ...row('Check for problems', sw('autoCheck'), 'After every AI change and when you save'),
        ...row('Internet search', sw('webSearch'), 'The AI may search the web (DuckDuckGo, free, no account) and read web pages, e.g. to check how a Godot class works. Only the search words leave your PC; every search shows up in the steps and the chat log.'),
        ...row('Team mode', sw('teamMode'), 'A planner splits the task, one helper per step works with a fresh, short memory (faster on this PC), a reviewer checks the result. One AI at a time, no extra memory.'),
        ...row('Adaptive team', sw('adaptiveTeam'), 'Small one-file tasks skip the planner; tiny or already tested changes skip the reviewer. Saves about a minute per task.'),
        ...row('Test before review', sw('verifyBeforeReview'), 'Runs the project\'s checks and tests (pytest, npm test, cargo, go, Godot headless) before the reviewer looks, and gives it the real output.'))),
      card('Commands I may always run', 'The AI will not ask again for these.', tags),
      card('Is everything working?', null, healthBox, serverBox));

    async function health() {
      healthBox.textContent = 'Checking …';
      try {
        const h = await api().health(); healthBox.textContent = '';
        for (const [k, l] of [['chat', 'Chat model'], ['fim', 'Autocomplete model'], ['embed', 'Index model']]) healthBox.append(el('div', { class: 'health-row' }, el('span', { class: 'dot ' + (h[k] ? '' : 'off') }), el('span', {}, l + ': ' + (h[k] ? 'ready' : 'not available'))));
        if (h.details) healthBox.append(el('div', { class: 'logbox' }, h.details));
        healthBox.append(el('button', { class: 'btn sm', style: { marginTop: '10px' }, onclick: () => { health(); server(); LC.checkHealth && LC.checkHealth(); } }, 'Check again'), ' ',
          el('button', { class: 'btn sm', id: 'set-setup', style: { marginTop: '10px' }, onclick: () => { close(); LC.setup.open(); } }, 'Full setup check'));
      } catch (e) { healthBox.textContent = ''; healthBox.append(el('div', { class: 'health-row' }, el('span', { class: 'dot off' }), el('span', {}, 'Health check failed: ' + errMsg(e)))); }
    }
    async function server() {
      serverBox.textContent = '';
      try {
        const st = await api().serverStatus(); if (!st) return;
        for (const k of ['chat', 'fim']) if (st[k] && st[k] !== 'stopped') serverBox.append(el('div', { class: 'health-row' }, el('span', { class: 'dot ' + (st[k] === 'ready' ? '' : st[k] === 'error' ? 'off' : 'busy') }), el('span', {}, `llama.cpp ${k} server: ${st[k]}`)));
        if (st.log && s.backend === 'llamacpp') serverBox.append(el('div', { class: 'logbox' }, st.log));
      } catch (e) { serverBox.append(el('div', { style: { color: 'var(--del-bar)' } }, 'Server status failed: ' + errMsg(e))); }
    }
    async function save() {
      const patch = {};
      for (const k in f) { const v = f[k].get(); if (JSON.stringify(v) !== JSON.stringify(s[k])) patch[k] = v; }
      try { const r = await api().setSettings(patch); LC.applySettings(r || Object.assign(s, patch)); toast('Settings saved', 'ok'); close(); LC.checkHealth && LC.checkHealth(); } catch (e) { fail('Could not save settings', e); }
    }
    back.append(el('div', { class: 'modal' }, el('div', { class: 'set-head' }, el('span', { style: { flex: 1 } }, 'Settings'), el('button', { class: 'icon-btn', html: icon('x', 16), onclick: close })), body,
      el('div', { class: 'set-foot' }, el('button', { class: 'btn', onclick: close }, 'Cancel'), el('button', { class: 'btn primary', onclick: save }, 'Save'))));
    back.addEventListener('mousedown', e => { if (e.target === back) close(); });
    back.addEventListener('keydown', e => { if (e.key === 'Escape') close(); });
    back.style.paddingTop = '6vh'; $('#overlays').append(back);
    health(); server();
  };
})(window);
