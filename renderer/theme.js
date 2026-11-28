// Theme system: light / dark / system. Palette mirrors the CSS variables in styles.css (Workbench design).
(function (g) {
  const LC = g.LC;
  const PAL = {
    light: { bg: '#f6f1e9', panel: '#fbf8f3', raised: '#ffffff', line: '#e6ddd0', text: '#2b2620', muted: '#756a5d', accent: '#c4613b', accentSoft: '#f5e0d5', add: '#e3f0dc', addBar: '#4f8a3b', del: '#f6dfdb', delBar: '#c4513b', codeBg: '#fffdf9', k: '#a33f72', s: '#547324', n: '#a45f17', c: '#8d8374', f: '#2a6a95', ln: '#b0a595', hl: '#f8f1e5' },
    dark: { bg: '#1c1916', panel: '#23201c', raised: '#2b2722', line: '#3a342d', text: '#ede6dc', muted: '#a39886', accent: '#e08a62', accentSoft: '#4a3226', add: '#2a3a24', addBar: '#86c06a', del: '#47292a', delBar: '#e07a62', codeBg: '#201d19', k: '#e58bb8', s: '#b5d27a', n: '#eab070', c: '#8a7f70', f: '#8cc3ea', ln: '#6b6256', hl: '#27231e' },
  };
  const T = LC.theme = { pref: 'system', mode: 'light', PAL, listeners: [] };
  const mq = g.matchMedia ? g.matchMedia('(prefers-color-scheme: dark)') : null;
  const resolve = p => (p === 'dark' || (p !== 'light' && mq && mq.matches) ? 'dark' : 'light');
  const hx = c => c.replace('#', '');

  T.apply = function (pref, persistLocal) {
    T.pref = ['light', 'dark', 'system'].includes(pref) ? pref : 'system';
    T.mode = resolve(T.pref);
    const root = document.documentElement;
    root.setAttribute('data-mode', T.mode); root.style.colorScheme = T.mode;
    if (persistLocal !== false) LC.lsSet('lc.theme', T.pref);
    T.applyMonaco();
    T.listeners.forEach(f => { try { f(T.mode, T.pref); } catch (e) { console.error(e); } });
  };
  T.set = function (pref) {
    T.apply(pref);
    try { if (window.api && window.api.setSettings) Promise.resolve(window.api.setSettings({ theme: T.pref })).then(s => { if (s) LC.state.settings = s; }).catch(e => LC.fail('Could not save theme', e)); } catch (e) { LC.fail('Could not save theme', e); }
  };
  T.toggle = () => T.set(T.mode === 'dark' ? 'light' : 'dark');
  T.onChange = f => T.listeners.push(f);
  if (mq) (mq.addEventListener ? mq.addEventListener.bind(mq, 'change') : mq.addListener.bind(mq))(() => { if (T.pref === 'system') T.apply('system', false); });

  function monacoTheme(m) {
    const P = PAL[m], dark = m === 'dark';
    return {
      base: dark ? 'vs-dark' : 'vs', inherit: true,
      rules: [
        { token: '', foreground: hx(P.text) },
        { token: 'comment', foreground: hx(P.c), fontStyle: 'italic' }, { token: 'keyword', foreground: hx(P.k) }, { token: 'string', foreground: hx(P.s) }, { token: 'string.escape', foreground: hx(P.n) },
        { token: 'number', foreground: hx(P.n) }, { token: 'number.hex', foreground: hx(P.n) }, { token: 'constant', foreground: hx(P.n) },
        { token: 'type', foreground: hx(P.f) }, { token: 'type.identifier', foreground: hx(P.f) }, { token: 'function', foreground: hx(P.f) }, { token: 'function.call', foreground: hx(P.f) },
        { token: 'annotation', foreground: hx(P.k) }, { token: 'variable.predefined', foreground: hx(P.n) }, { token: 'operator', foreground: hx(P.muted) }, { token: 'delimiter', foreground: hx(P.muted) },
        { token: 'tag', foreground: hx(P.k) }, { token: 'attribute.name', foreground: hx(P.n) }, { token: 'attribute.value', foreground: hx(P.s) }, { token: 'key', foreground: hx(P.f) },
      ],
      colors: {
        'editor.background': P.codeBg, 'editor.foreground': P.text, 'editorLineNumber.foreground': P.ln, 'editorLineNumber.activeForeground': P.muted,
        'editor.lineHighlightBackground': P.hl, 'editor.lineHighlightBorder': '#00000000', 'editor.selectionBackground': P.accent + '44', 'editor.inactiveSelectionBackground': P.accent + '22',
        'editorCursor.foreground': P.accent, 'editorIndentGuide.background1': P.line, 'editorIndentGuide.activeBackground1': P.ln, 'editorWhitespace.foreground': P.line,
        'editorWidget.background': P.raised, 'editorWidget.border': P.line, 'editorSuggestWidget.background': P.raised, 'editorSuggestWidget.border': P.line, 'editorSuggestWidget.selectedBackground': P.accentSoft,
        'editorHoverWidget.background': P.raised, 'editorHoverWidget.border': P.line, 'input.background': P.codeBg, 'input.border': P.line, 'focusBorder': P.accent,
        'scrollbarSlider.background': P.line + 'aa', 'scrollbarSlider.hoverBackground': P.ln + 'aa', 'scrollbarSlider.activeBackground': P.ln,
        'editorGhostText.foreground': P.ln, 'editorBracketMatch.background': P.accentSoft, 'editorBracketMatch.border': P.accent + '88',
        'diffEditor.insertedTextBackground': P.addBar + '30', 'diffEditor.removedTextBackground': P.delBar + '30', 'diffEditor.insertedLineBackground': P.add, 'diffEditor.removedLineBackground': P.del,
        'editorError.foreground': P.delBar, 'editorWarning.foreground': P.n, 'editorGutter.background': P.codeBg,
      },
    };
  }
  T.defineMonaco = function () { monaco.editor.defineTheme('workbench-light', monacoTheme('light')); monaco.editor.defineTheme('workbench-dark', monacoTheme('dark')); T.monacoReady = true; T.applyMonaco(); };
  T.applyMonaco = function () { if (T.monacoReady && g.monaco) monaco.editor.setTheme('workbench-' + T.mode); };
  T.xterm = function () {
    const P = PAL[T.mode];
    return { background: P.codeBg, foreground: P.text, cursor: P.accent, cursorAccent: P.codeBg, selectionBackground: P.accent + '55', black: P.text, red: P.delBar, green: P.addBar, yellow: P.n, blue: P.f, magenta: P.k, cyan: T.mode === 'dark' ? '#7ccfc0' : '#2f7f78', white: P.muted,
      brightBlack: P.muted, brightRed: P.delBar, brightGreen: P.addBar, brightYellow: P.n, brightBlue: P.f, brightMagenta: P.k, brightCyan: T.mode === 'dark' ? '#7ccfc0' : '#2f7f78', brightWhite: P.text };
  };
  T.onChange(() => { if (LC.term) for (const t of LC.term.terms.values()) t.term.options.theme = T.xterm(); });
  T.apply(LC.lsGet('lc.theme', 'system'), false);
})(window);
