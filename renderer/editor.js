// Monaco setup, tabs, live AI diff overlay, autocomplete.
(function (g) {
  const { $, el, icon, fileIcon, baseName, langOf, toast, fail, errMsg, lsGet } = LC;
  const api = () => window.api;
  const E = LC.editor = { tabs: [], active: null, editor: null, diffEditor: null };
  const byKey = k => E.tabs.find(t => t.key === k);
  const fileTab = p => byKey('f:' + p);
  E.fileEntry = fileTab;
  E.activePath = () => (E.active && E.active.type === 'file' ? E.active.path : null);

  const WK = '../node_modules/monaco-editor/min/vs/assets/';
  const WORKERS = { css: 'css.worker-lEaMCAnc.js', scss: 'css.worker-lEaMCAnc.js', less: 'css.worker-lEaMCAnc.js', html: 'html.worker-rsc3ukne.js', json: 'json.worker-BJDtq78O.js', typescript: 'ts.worker-UVPVlqGu.js', javascript: 'ts.worker-UVPVlqGu.js' };

  function registerGd() {
    monaco.languages.register({ id: 'gdscript', extensions: ['.gd'], aliases: ['GDScript'] });
    monaco.languages.setLanguageConfiguration('gdscript', {
      comments: { lineComment: '#' }, brackets: [['{', '}'], ['[', ']'], ['(', ')']],
      autoClosingPairs: [{ open: '{', close: '}' }, { open: '[', close: ']' }, { open: '(', close: ')' }, { open: '"', close: '"', notIn: ['string'] }, { open: "'", close: "'", notIn: ['string'] }],
      indentationRules: { increaseIndentPattern: /^\s*(if|elif|else|for|while|match|func|class|static func)\b.*:\s*(#.*)?$/, decreaseIndentPattern: /^\s*(elif|else)\b/ },
    });
    monaco.languages.setMonarchTokensProvider('gdscript', {
      defaultToken: '', tokenPostfix: '.gd',
      keywords: ['extends', 'class_name', 'class', 'func', 'var', 'const', 'signal', 'enum', 'static', 'if', 'elif', 'else', 'for', 'while', 'match', 'break', 'continue', 'pass', 'return', 'await', 'yield', 'in', 'is', 'as', 'and', 'or', 'not', 'self', 'super', 'preload', 'load', 'void', 'when', 'breakpoint', 'assert', 'tool'],
      constants: ['true', 'false', 'null', 'PI', 'TAU', 'INF', 'NAN'],
      types: ['int', 'float', 'bool', 'String', 'StringName', 'Vector2', 'Vector2i', 'Vector3', 'Vector3i', 'Vector4', 'Color', 'Array', 'Dictionary', 'Node', 'Node2D', 'Node3D', 'Control', 'Object', 'Resource', 'Transform2D', 'Transform3D', 'Basis', 'Rect2', 'NodePath', 'Callable', 'Signal', 'Variant', 'PackedScene', 'CharacterBody2D', 'CharacterBody3D', 'RigidBody2D', 'RigidBody3D', 'Area2D', 'Area3D', 'Sprite2D', 'Camera2D', 'Camera3D', 'Timer', 'AnimationPlayer'],
      tokenizer: {
        root: [
          [/#.*$/, 'comment'],
          [/@[A-Za-z_]\w*/, 'annotation'],
          [/[$%]"[^"]*"/, 'variable.predefined'], [/[$%][A-Za-z_][\w/]*/, 'variable.predefined'],
          [/&"/, { token: 'string', next: '@dqstring' }], [/\^"/, { token: 'string', next: '@dqstring' }],
          [/"""/, { token: 'string', next: '@tqstring' }], [/"/, { token: 'string', next: '@dqstring' }], [/'/, { token: 'string', next: '@sqstring' }],
          [/0[xX][0-9a-fA-F_]+/, 'number.hex'], [/0[bB][01_]+/, 'number'], [/\d[\d_]*\.?[\d_]*([eE][+-]?\d+)?/, 'number'],
          [/\b(func)(\s+)([A-Za-z_]\w*)/, ['keyword', '', 'function']],
          [/\b(class_name|class|extends|signal|enum)(\s+)([A-Za-z_]\w*)/, ['keyword', '', 'type.identifier']],
          [/[A-Za-z_]\w*(?=\s*\()/, { cases: { '@keywords': 'keyword', '@default': 'function.call' } }],
          [/[A-Za-z_]\w*/, { cases: { '@keywords': 'keyword', '@constants': 'constant', '@types': 'type', '[A-Z][A-Z0-9_]+': 'constant', '[A-Z]\\w*': 'type.identifier', '@default': 'identifier' } }],
          [/->|[=<>!+\-*\/%&|^~:]+/, 'operator'], [/[{}()\[\]]/, '@brackets'], [/[,.;]/, 'delimiter'],
        ],
        dqstring: [[/[^\\"]+/, 'string'], [/\\./, 'string.escape'], [/"/, { token: 'string', next: '@pop' }]],
        sqstring: [[/[^\\']+/, 'string'], [/\\./, 'string.escape'], [/'/, { token: 'string', next: '@pop' }]],
        tqstring: [[/[^"]+/, 'string'], [/"""/, { token: 'string', next: '@pop' }], [/"/, 'string']],
      },
    });
  }

  // ---------- every language Monaco knows ----------
  const langList = () => monaco.languages.getLanguages();
  function indexLanguages() {
    const ext = {}, names = {};
    for (const l of langList()) {
      for (const e of l.extensions || []) { const k = e.toLowerCase(); if (!(k in ext)) ext[k] = l.id; }
      for (const f of l.filenames || []) { const k = f.toLowerCase(); if (!(k in names)) names[k] = l.id; }
    }
    ext['.gd'] = 'gdscript';
    LC.monacoLangs.ext = ext; LC.monacoLangs.names = names;
  }
  E.langLabel = function (id) {
    if (!id) return '';
    if (id === 'plaintext') return 'Plain text';
    const l = langList().find(x => x.id === id);
    return (l && l.aliases && l.aliases[0]) || id;
  };
  E.pickLanguage = function () {
    const t = E.active; if (!t || t.type !== 'file' || document.querySelector('.lang-back')) return;
    const cur = t.model.getLanguageId();
    const all = langList().map(l => ({ id: l.id, label: E.langLabel(l.id) })).sort((a, b) => a.label.localeCompare(b.label));
    const input = el('input', { type: 'text', placeholder: 'Pick a language mode …', spellcheck: 'false' }), list = el('div', { class: 'pal-list' });
    const back = el('div', { class: 'modal-back pal-back lang-back' }, el('div', { class: 'modal pal' }, el('div', { class: 'pal-in', html: icon('search', 18) }, input), list));
    let items = [], sel = 0;
    const close = () => { back.remove(); E.editor && E.editor.focus(); };
    const choose = i => { const it = items[i]; if (!it) return; t.langOverride = it.id; monaco.editor.setModelLanguage(t.model, it.id); close(); const p = E.editor.getPosition(); LC.setCursor && p && LC.setCursor(p.lineNumber, p.column); };
    const render = () => {
      const q = input.value.trim().toLowerCase();
      items = all.filter(l => !q || l.label.toLowerCase().includes(q) || l.id.includes(q)); sel = Math.min(sel, Math.max(0, items.length - 1));
      list.textContent = '';
      items.forEach((it, i) => { const r = el('div', { class: 'pal-it' + (i === sel ? ' sel' : ''), 'data-lang': it.id, onclick: () => choose(i) }, el('span', { class: 'lab' }, it.label, it.id === cur ? el('span', { class: 'd' }, '  current') : ''), el('kbd', {}, it.id)); list.append(r); if (i === sel) r.scrollIntoView({ block: 'nearest' }); });
      if (!items.length) list.append(el('div', { class: 'empty' }, 'No matching language'));
    };
    input.addEventListener('input', () => { sel = 0; render(); });
    input.addEventListener('keydown', e => {
      if (e.key === 'Escape') close(); else if (e.key === 'Enter') { e.preventDefault(); choose(sel); }
      else if (e.key === 'ArrowDown') { sel = Math.min(items.length - 1, sel + 1); render(); e.preventDefault(); } else if (e.key === 'ArrowUp') { sel = Math.max(0, sel - 1); render(); e.preventDefault(); }
    });
    back.addEventListener('mousedown', e => { if (e.target === back) close(); });
    $('#overlays').append(back); render(); input.focus();
  };

  E.init = function () {
    self.MonacoEnvironment = {
      getWorker(_, label) { return new Worker(WK + (WORKERS[label] || 'editor.worker-Dpo8bqBT.js')); },
    };
    registerGd(); indexLanguages(); LC.theme.defineMonaco();
    const base = { theme: 'workbench-' + LC.theme.mode, automaticLayout: true, fontFamily: '"JetBrainsMono Nerd Font","JetBrains Mono","Fira Code","DejaVu Sans Mono",monospace', fontSize: 13, lineHeight: 22, fontLigatures: true, minimap: { enabled: false }, lineNumbersMinChars: 4, glyphMargin: false, folding: false, overviewRulerBorder: false, hideCursorInOverviewRuler: true, smoothScrolling: true, cursorSmoothCaretAnimation: 'on', cursorBlinking: 'smooth', renderLineHighlight: 'all', padding: { top: 10, bottom: 10 }, scrollBeyondLastLine: false, wordWrap: 'off', roundedSelection: true, bracketPairColorization: { enabled: true }, inlineSuggest: { enabled: true }, tabSize: 4, fixedOverflowWidgets: true };
    E.editor = monaco.editor.create($('#editor'), Object.assign({ model: null }, base));
    E.diffEditor = monaco.editor.createDiffEditor($('#diff-editor'), Object.assign({}, base, { readOnly: true, originalEditable: false, renderSideBySide: true, minimap: { enabled: false } }));
    E.editor.onDidChangeCursorPosition(e => { LC.setCursor && LC.setCursor(e.position.lineNumber, e.position.column); savePos(); });
    E.editor.onDidChangeCursorSelection(LC.debounce(() => LC.chat && LC.chat.refreshChips(), 150));
    E.editor.onDidChangeModelContent(() => { const t = E.active; if (t && t.type === 'file' && !t.silent) { updateDirty(t); } });
    E.editor.addCommand(monaco.KeyMod.CtrlCmd | monaco.KeyCode.KeyS, () => E.save());
    E.editor.addCommand(monaco.KeyMod.CtrlCmd | monaco.KeyCode.KeyP, () => LC.quickOpen && LC.quickOpen());
    E.editor.addCommand(monaco.KeyMod.CtrlCmd | monaco.KeyCode.KeyL, () => LC.chat.focus());
    E.editor.addCommand(monaco.KeyMod.CtrlCmd | monaco.KeyCode.KeyI, () => LC.chat.focus(true));
    E.editor.addCommand(monaco.KeyMod.CtrlCmd | monaco.KeyCode.KeyB, () => LC.toggleSidebar());
    registerAutocomplete();
    renderTabs();
  };

  // remember where the user was (for "Continue" on the home view), debounced 2 s
  const savePos = LC.debounce(() => {
    const t = E.active, pos = E.editor && E.editor.getPosition();
    if (!t || t.type !== 'file' || !pos || !LC.state.root || !api().setLastPosition) return;
    try { Promise.resolve(api().setLastPosition(LC.state.root, t.path, pos.lineNumber)).catch(() => { }); } catch { }
  }, 2000);

  // ---------- problems -> Monaco markers ----------
  E.applyMarkers = function () {
    const list = (LC.problems && LC.problems.list) || [];
    for (const t of E.tabs) {
      if (t.type !== 'file') continue;
      const ms = list.filter(p => p.path === t.path).map(p => {
        const line = Math.max(1, Math.min(t.model.getLineCount(), p.line || 1));
        return { severity: p.severity === 'warning' ? monaco.MarkerSeverity.Warning : monaco.MarkerSeverity.Error, message: p.message, startLineNumber: line, startColumn: p.col || 1, endLineNumber: line, endColumn: t.model.getLineMaxColumn(line), source: p.source || 'check' };
      });
      monaco.editor.setModelMarkers(t.model, 'problems', ms);
    }
  };

  // ---------- tabs ----------
  function updateDirty(t) {
    const d = t.model.getAlternativeVersionId() !== t.savedVer;
    if (d !== t.dirty) { t.dirty = d; renderTabs(); LC.explorer && LC.explorer.refreshMarks(); }
  }
  function renderTabs() {
    const host = $('#tabs'); host.textContent = '';
    for (const t of E.tabs) {
      const streaming = t.ai && t.ai.streaming;
      const tab = el('div', { class: 'tab' + (t === E.active ? ' active' : '') + (t.ai ? ' ai' : ''), title: t.path || t.title, onmousedown: e => { if (e.button === 1) { e.preventDefault(); E.close(t.key); } else E.activate(t.key); } },
        t.type === 'diff' ? LC.iconEl('git', 14) : fileIcon(t.path),
        t.ai ? el('span', { class: 'tstar', title: 'Changed by the AI' }, '✦') : null,
        el('span', { class: 'tt' }, t.title),
        streaming ? el('span', { class: 'ai-pulse', title: 'The AI is writing here' }) : t.dirty ? el('span', { class: 'tdirty', title: 'Unsaved' }) : null,
        el('button', { class: 'tclose', html: icon('x', 12), onmousedown: e => e.stopPropagation(), onclick: e => { e.stopPropagation(); E.close(t.key); } }));
      host.append(tab);
    }
    const a = host.querySelector('.tab.active'); if (a) a.scrollIntoView({ block: 'nearest', inline: 'nearest' });
    LC.updateWelcome && LC.updateWelcome();
    LC.explorer && LC.explorer.setActive(E.activePath());
  }
  E.renderTabs = renderTabs;

  async function openFile(path, o) {
    o = o || {};
    let t = fileTab(path);
    if (!t) {
      let content = '';
      try { content = await api().readFile(path); }
      catch (e) { if (!o.allowMissing) { fail('Cannot open ' + path, e); return null; } }
      if (typeof content !== 'string') content = String(content == null ? '' : content);
      t = fileTab(path); // may have been created meanwhile
      if (!t) {
        const uri = monaco.Uri.from({ scheme: 'lc', path: '/' + path });
        const model = monaco.editor.getModel(uri) || monaco.editor.createModel(content, langOf(path), uri);
        t = { key: 'f:' + path, type: 'file', path, title: baseName(path), model, savedVer: model.getAlternativeVersionId(), dirty: false, viewState: null, ai: null };
        E.tabs.push(t);
        syncChanges(t); E.applyMarkers();
      }
    }
    if (o.activate !== false) E.activate(t.key);
    else renderTabs();
    if (o.line && E.active === t) { E.editor.revealLineInCenter(o.line); E.editor.setPosition({ lineNumber: o.line, column: 1 }); E.editor.focus(); }
    return t;
  }
  E.openFile = openFile;

  E.openDiff = function (key, title, original, modified, lang, path) {
    let t = byKey('d:' + key);
    if (t) { t.dm.original.setValue(original); t.dm.modified.setValue(modified); }
    else {
      const o = monaco.editor.createModel(original, lang), m = monaco.editor.createModel(modified, lang);
      t = { key: 'd:' + key, type: 'diff', path: null, title, dm: { original: o, modified: m } };
      E.tabs.push(t);
    }
    E.activate(t.key);
  };

  E.activate = function (key) {
    const t = byKey(key); if (!t) return;
    if (E.active && E.active.type === 'file' && E.active !== t) E.active.viewState = E.editor.saveViewState();
    E.active = t;
    const isFile = t.type === 'file';
    $('#editor').hidden = !isFile; $('#diff-editor').hidden = isFile;
    if (isFile) {
      E.editor.setModel(t.model);
      if (t.viewState) E.editor.restoreViewState(t.viewState);
      E.editor.updateOptions({ readOnly: !!(t.ai && t.ai.streaming) });
      renderZones(t); updateBar(); E.editor.focus();
      const p = E.editor.getPosition(); if (p && LC.setCursor) LC.setCursor(p.lineNumber, p.column);
    } else { E.diffEditor.setModel(t.dm); updateBar(); }
    renderTabs();
  };

  E.close = async function (key) {
    const t = byKey(key); if (!t) return;
    if (t.dirty && !(await LC.confirmDialog('Unsaved changes', `Close ${t.title} without saving?`, 'Discard', true))) return;
    const i = E.tabs.indexOf(t); E.tabs.splice(i, 1);
    if (t.type === 'file') { t.ai = null; E.editor.setModel(null); t.model.dispose(); } else { t.dm.original.dispose(); t.dm.modified.dispose(); }
    if (E.active === t) {
      E.active = null; const n = E.tabs[Math.min(i, E.tabs.length - 1)];
      if (n) E.activate(n.key); else { $('#editor').hidden = false; $('#diff-editor').hidden = true; updateBar(); renderTabs(); }
    } else renderTabs();
  };
  E.closeAll = function () {
    for (const t of E.tabs.slice()) { if (t.type === 'file') { t.model.dispose(); } else { t.dm.original.dispose(); t.dm.modified.dispose(); } }
    E.tabs = []; E.active = null; E.editor.setModel(null); $('#editor').hidden = false; $('#diff-editor').hidden = true; updateBar(); renderTabs();
  };

  E.save = async function () {
    const t = E.active; if (!t || t.type !== 'file') return;
    try { await api().writeFile(t.path, t.model.getValue()); t.savedVer = t.model.getAlternativeVersionId(); t.dirty = false; renderTabs(); LC.explorer.refreshMarks(); }
    catch (e) { fail('Save failed (' + t.path + ')', e); }
  };

  function applyContent(t, content) {
    const m = t.model, cur = m.getValue();
    if (cur === content) return false;
    let s = 0; const n = Math.min(cur.length, content.length);
    while (s < n && cur.charCodeAt(s) === content.charCodeAt(s)) s++;
    let e = 0; while (e < n - s && cur.charCodeAt(cur.length - 1 - e) === content.charCodeAt(content.length - 1 - e)) e++;
    const a = m.getPositionAt(s), b = m.getPositionAt(cur.length - e);
    t.silent = true;
    try { m.applyEdits([{ range: new monaco.Range(a.lineNumber, a.column, b.lineNumber, b.column), text: content.slice(s, content.length - e), forceMoveMarkers: true }]); }
    finally { t.silent = false; }
    return true;
  }
  function markSaved(t) { t.savedVer = t.model.getAlternativeVersionId(); t.dirty = false; }

  E.reloadFromDisk = async function (path) {
    const t = fileTab(path); if (!t) return;
    try { const c = await api().readFile(path); applyContent(t, c); markSaved(t); renderTabs(); }
    catch (e) { if (!/ENOENT|not found|no such/i.test(errMsg(e))) fail('Reload failed (' + path + ')', e); }
  };
  E.onFsChanged = function (paths) {
    for (const p of paths || []) { const t = fileTab(p); if (t && !t.dirty && !(t.ai && t.ai.streaming)) E.reloadFromDisk(p); }
  };

  // ---------- AI overlay ----------
  function hasMore(t) { return t.ai && (t.ai.streaming || (t.ai.hunks && t.ai.hunks.length) || t.ai.res); }
  function getRes(t) {
    const ai = t.ai;
    if (ai.hunks) return LineDiff.fromHunks(ai.hunks);
    const content = t.model.getValue();
    const res = LineDiff.diff(ai.original || '', content);
    if (ai.streaming) res.removed = res.removed.filter(r => r.after < res.newLineCount);
    res.bars = [];
    return res;
  }
  function renderDecos(t) {
    const R = monaco.Range;
    if (!t.ai) { t.decos = t.model.deltaDecorations(t.decos || [], []); return; }
    const res = t.ai.res = getRes(t); const ds = [];
    for (const a of res.added) ds.push({ range: new R(a.start, 1, a.end, 1), options: { isWholeLine: true, className: 'ai-add-line', linesDecorationsClassName: 'ai-add-gutter' } });
    if (t.ai.streaming) {
      let ln = t.model.getLineCount(); while (ln > 1 && t.model.getLineContent(ln).trim() === '') ln--;
      ds.push({ range: new R(ln, t.model.getLineMaxColumn(ln), ln, t.model.getLineMaxColumn(ln)), options: { isWholeLine: true, className: 'ai-caret-line', afterContentClassName: 'ai-caret' } });
      t.ai.caretLine = ln;
    }
    t.decos = t.model.deltaDecorations(t.decos || [], ds);
    if (E.active === t) renderZones(t);
    updateBar();
  }
  function renderZones(t) {
    if (E.active !== t || t.type !== 'file') return;
    const ed = E.editor, zs = t.zones = t.zones || new Map();
    const want = new Map();
    const lh = ed.getOption(monaco.editor.EditorOption.lineHeight), fi = ed.getOption(monaco.editor.EditorOption.fontInfo);
    if (t.ai && t.ai.res) {
      const res = t.ai.res;
      for (const b of res.bars || []) want.set('b:' + b.hunk.id + ':' + b.after, { after: b.after, ord: 0, build: () => barNode(t, b.hunk), px: 32 });
      for (const r of res.removed) want.set('r:' + r.after + ':' + r.lines.join('\n'), { after: r.after, ord: 1, build: () => remNode(r.lines, lh, fi), lines: r.lines.length });
    }
    ed.changeViewZones(acc => {
      for (const [k, id] of zs) if (!want.has(k)) { acc.removeZone(id); zs.delete(k); }
      for (const [k, w] of want) if (!zs.has(k)) {
        const z = { afterLineNumber: Math.min(w.after, t.model.getLineCount()), domNode: w.build(), suppressMouseDown: true, ordinal: w.ord };
        if (w.px) z.heightInPx = w.px; else z.heightInLines = w.lines;
        zs.set(k, acc.addZone(z));
      }
    });
  }
  function clearZones(t) {
    const zs = t.zones; if (!zs || !zs.size) return;
    if (E.active === t) E.editor.changeViewZones(acc => { for (const id of zs.values()) acc.removeZone(id); });
    zs.clear();
  }
  function remNode(lines, lh, fi) {
    const n = el('div', { class: 'ai-zone-rem' });
    for (const l of lines) n.append(el('div', { style: { height: lh + 'px', lineHeight: lh + 'px', fontFamily: fi.fontFamily, fontSize: fi.fontSize + 'px' } }, l || ' '));
    return n;
  }
  function barNode(t, h) {
    const left = E.editor.getLayoutInfo().contentLeft;
    return el('div', { class: 'ai-zone-bar', style: { paddingLeft: left + 'px' } }, el('span', { class: 'hid' }, '✦ AI change'),
      el('button', { class: 'btn keep sm', html: icon('check', 13) + '<span>Keep</span>', onclick: () => E.hunkAction(t.path, h.id, 'accept') }),
      el('button', { class: 'btn discard sm', html: icon('x', 13) + '<span>Discard</span>', onclick: () => E.hunkAction(t.path, h.id, 'reject') }));
  }
  function updateBar() {
    const bar = $('#ai-bar'), t = E.active;
    if (!t || t.type !== 'file' || !t.ai) { bar.hidden = true; return; }
    const res = t.ai.res || { addedCount: 0, removedCount: 0 };
    bar.hidden = false; bar.textContent = '';
    if (t.ai.streaming) {
      bar.append(el('span', { class: 'pdot' }), el('span', {}, 'The AI is writing in ', el('b', {}, baseName(t.path))),
        el('span', { class: 'more' }, `line ${t.ai.caretLine || t.model.getLineCount()} · ${res.addedCount} new line${res.addedCount === 1 ? '' : 's'}`), el('span', { class: 'grow' }),
        el('button', { class: 'btn ghost sm', html: icon(t.ai.paused ? 'play' : 'pause', 13) + '<span>' + (t.ai.paused ? 'Resume follow' : 'Pause follow') + '</span>', onclick: () => { t.ai.paused = !t.ai.paused; updateBar(); } }),
        el('button', { class: 'btn sm', html: icon('stop', 13) + '<span>Stop</span>', onclick: () => LC.chat.stop() }));
      return;
    }
    if (!(t.ai.hunks && t.ai.hunks.length)) { bar.hidden = true; return; }
    bar.append(el('span', { class: 'logo', style: { width: '20px', height: '20px', fontSize: '11px', borderRadius: '6px' } }, '✦'), el('span', {}, 'The AI changed ', el('b', {}, baseName(t.path))),
      el('span', { class: 'more' }, el('span', { class: 'add' }, '+' + res.addedCount), ' ', el('span', { class: 'rem' }, '−' + res.removedCount)), el('span', { class: 'grow' }),
      el('button', { class: 'btn keep sm', html: icon('check', 13) + '<span>Keep file</span>', onclick: () => E.fileAction(t.path, 'accept') }),
      el('button', { class: 'btn discard sm', html: icon('x', 13) + '<span>Discard file</span>', onclick: () => E.fileAction(t.path, 'reject') }));
  }

  // match open tab to backend change list
  function syncChanges(t) {
    if (t.type !== 'file' || (t.ai && t.ai.streaming)) return;
    const c = (LC.state.changes || []).find(x => x.path === t.path);
    if (c && c.hunks && c.hunks.length) { t.ai = { hunks: c.hunks, streaming: false }; renderDecos(t); }
    else if (t.ai) { t.ai = null; renderDecos(t); clearZones(t); if (E.active === t) E.editor.updateOptions({ readOnly: false }); }
    renderTabs(); updateBar();
  }
  E.syncAll = async function () {
    for (const t of E.tabs) if (t.type === 'file' && !(t.ai && t.ai.streaming)) { syncChanges(t); if (!t.dirty) await E.reloadFromDisk(t.path); }
    for (const t of E.tabs) if (t.type === 'file') { if (t.ai) renderDecos(t); }
  };

  E.aiStart = async function (path, original, op) {
    const t = await openFile(path, { activate: true, allowMissing: true }); if (!t) return;
    if (t.dirty) toast(path + ' had unsaved edits; AI is overwriting the editor view', 'info');
    clearZones(t);
    applyContent(t, original || ''); markSaved(t);
    t.ai = { original: original || '', streaming: true, op, hunks: null, paused: false };
    if (E.active === t) E.editor.updateOptions({ readOnly: true });
    renderDecos(t); renderTabs();
    LC.explorer.aiMark(path, true);
    LC.setAiStatus(path);
  };
  E.aiPreview = async function (path, content) {
    let t = fileTab(path);
    if (!t || !t.ai) { await E.aiStart(path, t ? t.model.getValue() : '', 'write'); t = fileTab(path); if (!t) return; }
    t.ai.pending = content;
    if (t.ai.raf) return;
    t.ai.raf = requestAnimationFrame(() => {
      if (!t.ai) return; t.ai.raf = 0;
      const c = t.ai.pending; t.ai.pending = null; if (c == null) return;
      applyContent(t, c); markSaved(t); renderDecos(t);
      if (E.active === t && !t.ai.paused) {
        const ln = t.ai.caretLine || t.model.getLineCount();
        E.editor.revealLineInCenterIfOutsideViewport(ln, monaco.editor.ScrollType.Smooth);
      }
    });
  };
  E.aiDone = async function (ev) {
    const path = ev.path, t = fileTab(path);
    LC.explorer.aiMark(path, false, true); LC.setAiStatus(null);
    if (!t) { LC.chat.refreshChanges(); return; }
    if (t.ai) { if (t.ai.raf) { cancelAnimationFrame(t.ai.raf); t.ai.raf = 0; } t.ai.streaming = false; }
    if (!ev.ok) { toast('AI edit failed for ' + path + (ev.error ? ': ' + ev.error : ''), 'error'); t.ai = null; renderDecos(t); clearZones(t);
      let exists = true; try { await api().readFile(path); } catch { exists = false; }
      if (!exists) { t.dirty = false; await E.close(t.key); LC.explorer.aiMark(path, false); return; } // AI never created it: drop the phantom tab
      await E.reloadFromDisk(path); renderDecos(t); }
    else {
      await E.reloadFromDisk(path);
      await LC.chat.refreshChanges(); // sets state.changes + syncAll
      if (t.ai && t.ai.streaming === false && !t.ai.hunks) { // backend had no hunks (e.g. no listChanges entry): fall back to local diff, no per-hunk buttons
        const has = (LC.state.changes || []).some(c => c.path === path);
        if (!has) { t.ai = null; }
      }
      renderDecos(t);
    }
    if (E.active === t) E.editor.updateOptions({ readOnly: false });
    renderTabs(); updateBar();
  };
  E.fileAction = async function (path, act) {
    try { await (act === 'accept' ? api().acceptFile(path) : api().rejectFile(path)); }
    catch (e) { return fail(act + ' file failed', e); }
    await E.reloadFromDisk(path); await LC.chat.refreshChanges();
  };
  E.hunkAction = async function (path, id, act) {
    try { await (act === 'accept' ? api().acceptHunk(path, id) : api().rejectHunk(path, id)); }
    catch (e) { return fail(act + ' hunk failed', e); }
    await E.reloadFromDisk(path); await LC.chat.refreshChanges();
  };

  E.getSelection = function () {
    const t = E.active; if (!t || t.type !== 'file') return null;
    const s = E.editor.getSelection(); if (!s || s.isEmpty()) return null;
    let text = t.model.getValueInRange(s); if (text.length > 8000) text = text.slice(0, 8000);
    return { path: t.path, startLine: s.startLineNumber, endLine: s.endLineNumber, text };
  };

  // ---------- autocomplete ----------
  let fimSeq = 0, lastFimErr = 0;
  function registerAutocomplete() {
    monaco.languages.registerInlineCompletionsProvider('*', {
      async provideInlineCompletions(model, pos, ctx, token) {
        const s = LC.state.settings || {};
        if (!LC.state.autocomplete) return { items: [] };
        const t = E.active; if (!t || t.type !== 'file' || t.model !== model || (t.ai && t.ai.streaming)) return { items: [] };
        await new Promise(r => setTimeout(r, s.autocompleteDelayMs == null ? 120 : s.autocompleteDelayMs));
        if (token.isCancellationRequested) return { items: [] };
        const off = model.getOffsetAt(pos), full = model.getValue();
        const prefix = full.slice(Math.max(0, off - 3000), off), suffix = full.slice(off, off + 1500);
        const requestId = 'fim-' + (++fimSeq) + '-' + Date.now();
        const sub = token.onCancellationRequested(() => { try { api().cancelFim(requestId); } catch { } });
        LC.setFimState && LC.setFimState('busy');
        try {
          const r = await api().fim({ prefix, suffix, path: t.path, requestId });
          sub.dispose();
          if (!r || r.cancelled || token.isCancellationRequested) return { items: [] };
          if (r.ms != null) LC.setFimState && LC.setFimState('ok', r.ms);
          if (!r.text) return { items: [] };
          return { items: [{ insertText: r.text, range: new monaco.Range(pos.lineNumber, pos.column, pos.lineNumber, pos.column) }] };
        } catch (e) {
          sub.dispose();
          if (token.isCancellationRequested) return { items: [] };
          LC.setFimState && LC.setFimState('err');
          if (Date.now() - lastFimErr > 30000) { lastFimErr = Date.now(); fail('Autocomplete failed', e); }
          return { items: [] };
        }
      },
      disposeInlineCompletions() { }, freeInlineCompletions() { },
    });
  }
})(window);
