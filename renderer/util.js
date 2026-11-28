// Shared helpers: namespace LC, icons, DOM, toast, confirm, markdown. No backend access except via window.api.
(function (g) {
  const LC = g.LC = { state: { root: null, rootName: '', settings: {}, tree: null, files: [], changes: [], git: null }, mods: {} };

  const $ = (s, r) => (r || document).querySelector(s);
  const $$ = (s, r) => Array.from((r || document).querySelectorAll(s));
  function el(tag, attrs, ...kids) {
    const e = document.createElement(tag);
    if (attrs) for (const k in attrs) {
      const v = attrs[k];
      if (v == null || v === false) continue;
      if (k === 'class') e.className = v;
      else if (k === 'html') e.innerHTML = v;
      else if (k === 'text') e.textContent = v;
      else if (k.startsWith('on')) e.addEventListener(k.slice(2), v);
      else if (k === 'style' && typeof v === 'object') Object.assign(e.style, v);
      else e.setAttribute(k, v === true ? '' : v);
    }
    for (const kid of kids.flat()) if (kid != null && kid !== false) e.append(kid.nodeType ? kid : document.createTextNode(kid));
    return e;
  }
  const esc = s => String(s).replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;').replace(/'/g, '&#39;');

  const P = {
    explorer: '<path d="M3 6.5A1.5 1.5 0 0 1 4.5 5h4l2 2h9A1.5 1.5 0 0 1 21 8.5v9a1.5 1.5 0 0 1-1.5 1.5h-15A1.5 1.5 0 0 1 3 17.5z"/>',
    search: '<circle cx="11" cy="11" r="6.5"/><path d="m16 16 4.5 4.5"/>',
    git: '<circle cx="6" cy="6" r="2.2"/><circle cx="6" cy="18" r="2.2"/><circle cx="18" cy="9" r="2.2"/><path d="M6 8.2v7.6M18 11.2c0 3.5-4 3-10.5 5.3"/>',
    settings: '<circle cx="12" cy="12" r="3"/><path d="M12 2.8v2.4M12 18.8v2.4M2.8 12h2.4M18.8 12h2.4M5.5 5.5l1.7 1.7M16.8 16.8l1.7 1.7M5.5 18.5l1.7-1.7M16.8 7.2l1.7-1.7"/>',
    plus: '<path d="M12 5v14M5 12h14"/>', x: '<path d="m6 6 12 12M18 6 6 18"/>',
    chevron: '<path d="m9 6 6 6-6 6"/>', chevdown: '<path d="m6 9 6 6 6-6"/>',
    send: '<path d="M5 12 20 5l-4 15-3.5-6.5z"/>', stop: '<rect x="6.5" y="6.5" width="11" height="11" rx="2"/>',
    check: '<path d="m5 12.5 4.5 4.5L19 7.5"/>', undo: '<path d="M9 14 4 9l5-5"/><path d="M4 9h10a6 6 0 0 1 0 12h-3"/>',
    terminal: '<rect x="3" y="4.5" width="18" height="15" rx="2.5"/><path d="m7.5 10 3 2.5-3 2.5M13 15h4"/>',
    sparkle: '<path d="M12 3.5 13.8 9l5.7 1.8-5.7 1.8L12 18l-1.8-5.4L4.5 10.8 10.2 9z"/><path d="M19 3.5v3M17.5 5h3"/>',
    file: '<path d="M6 3.5h8l4 4V20a.5.5 0 0 1-.5.5h-11A.5.5 0 0 1 6 20z"/><path d="M14 3.5V8h4"/>',
    folder: '<path d="M3 6.5A1.5 1.5 0 0 1 4.5 5h4l2 2h9A1.5 1.5 0 0 1 21 8.5v9a1.5 1.5 0 0 1-1.5 1.5h-15A1.5 1.5 0 0 1 3 17.5z"/>',
    refresh: '<path d="M20 11a8 8 0 0 0-14.3-4M4 4v4h4M4 13a8 8 0 0 0 14.3 4M20 20v-4h-4"/>',
    copy: '<rect x="8.5" y="8.5" width="11" height="11" rx="2"/><path d="M15.5 8.5v-2a2 2 0 0 0-2-2h-7a2 2 0 0 0-2 2v7a2 2 0 0 0 2 2h2"/>',
    play: '<path d="M7 5v14l12-7z"/>', skip: '<path d="M6 5v14l9-7zM18 5v14"/>',
    think: '<path d="M9 18h6M10 21h4M12 3a6 6 0 0 0-3.5 10.9c.6.5 1 1.2 1 2.1h5c0-.9.4-1.6 1-2.1A6 6 0 0 0 12 3z"/>',
    read: '<path d="M4 5.5A1.5 1.5 0 0 1 5.5 4H11v15H5.5A1.5 1.5 0 0 0 4 20.5zM20 5.5A1.5 1.5 0 0 0 18.5 4H13v15h5.5a1.5 1.5 0 0 1 1.5 1.5z"/>',
    list: '<path d="M8 6h12M8 12h12M8 18h12M4 6h.01M4 12h.01M4 18h.01"/>',
    semantic: '<circle cx="12" cy="12" r="3"/><circle cx="5" cy="6" r="1.5"/><circle cx="19" cy="7" r="1.5"/><circle cx="18" cy="18" r="1.5"/><path d="M10 10.5 6 7M14 10.5l4-2.5M14 14l3 3"/>',
    write: '<path d="M4 20h4L19 9l-4-4L4 16z"/><path d="m13.5 6.5 4 4"/>', edit: '<path d="M4 20h4L19 9l-4-4L4 16z"/><path d="m13.5 6.5 4 4"/>',
    command: '<path d="m5 7 5 5-5 5M12 18h7"/>', error: '<circle cx="12" cy="12" r="9"/><path d="M12 7.5v5.5M12 16.5h.01"/>',
    info: '<circle cx="12" cy="12" r="9"/><path d="M12 11v5.5M12 7.5h.01"/>', trash: '<path d="M5 7h14M10 7V4.5h4V7M7 7l1 13h8l1-13"/>',
    minus: '<path d="M5 12h14"/>', clock: '<circle cx="12" cy="12" r="9"/><path d="M12 7v5l3 2"/>',
    sliders: '<path d="M4 7h9M19 7h1M4 17h1M11 17h9"/><circle cx="16" cy="7" r="2.3"/><circle cx="8" cy="17" r="2.3"/>',
    sun: '<circle cx="12" cy="12" r="4"/><path d="M12 2.5v2.2M12 19.3v2.2M2.5 12h2.2M19.3 12h2.2M5.3 5.3l1.6 1.6M17.1 17.1l1.6 1.6M5.3 18.7l1.6-1.6M17.1 6.9l1.6-1.6"/>',
    moon: '<path d="M20 14.5A8 8 0 0 1 9.5 4 8 8 0 1 0 20 14.5z"/>',
    home: '<path d="M4 11 12 4l8 7M6 9.5V20h12V9.5M10 20v-5h4v5"/>',
    up: '<path d="M12 19V6M6 11.5 12 5.5l6 6"/>', pause: '<path d="M8 5v14M16 5v14"/>',
    alert: '<path d="M12 4 3 19.5h18z"/><path d="M12 10v4.5M12 17.2h.01"/>', history: '<path d="M4 12a8 8 0 1 0 2.6-5.9M4 4v4h4M12 8v4.5l3 1.8"/>',
    cpu: '<rect x="6" y="6" width="12" height="12" rx="2"/><path d="M9 2.5V6M15 2.5V6M9 18v3.5M15 18v3.5M2.5 9H6M2.5 15H6M18 9h3.5M18 15h3.5"/>',
    bulb: '<path d="M9 18h6M10 21h4M12 3a6 6 0 0 0-3.5 10.9c.6.5 1 1.2 1 2.1h5c0-.9.4-1.6 1-2.1A6 6 0 0 0 12 3z"/>',
    panel: '<rect x="3.5" y="4.5" width="17" height="15" rx="2"/><path d="M15 4.5v15"/>',
  };
  const icon = (n, s) => `<svg class="ic" viewBox="0 0 24 24" width="${s || 16}" height="${s || 16}" fill="none" stroke="currentColor" stroke-width="1.7" stroke-linecap="round" stroke-linejoin="round">${P[n] || ''}</svg>`;
  const iconEl = (n, s) => { const t = document.createElement('span'); t.className = 'ico'; t.innerHTML = icon(n, s); return t; };

  const EXT = {
    gd: ['GD', '#6fa8ff'], py: ['PY', '#f2c94c'], js: ['JS', '#f1dd3f'], mjs: ['JS', '#f1dd3f'], cjs: ['JS', '#f1dd3f'], ts: ['TS', '#4d9de0'], tsx: ['TX', '#4d9de0'], jsx: ['JX', '#f1dd3f'],
    cs: ['C#', '#9b6bff'], html: ['<>', '#f0794a'], htm: ['<>', '#f0794a'], css: ['CS', '#56a8f5'], scss: ['SC', '#e56fb0'], json: ['{}', '#a8b84a'], md: ['MD', '#8aa0c0'],
    sh: ['SH', '#6bd48a'], bash: ['SH', '#6bd48a'], tscn: ['SC', '#8ac4ff'], tres: ['TR', '#8ac4ff'], godot: ['GD', '#8ac4ff'], cfg: ['CF', '#9aa4b8'], txt: ['TX', '#9aa4b8'],
    yml: ['YM', '#d9776a'], yaml: ['YM', '#d9776a'], toml: ['TM', '#d9776a'], png: ['IM', '#c07be0'], jpg: ['IM', '#c07be0'], svg: ['SV', '#e0a24f'], rs: ['RS', '#e0825a'], go: ['GO', '#5bc8d9'], c: ['C', '#6a9fd8'], cpp: ['C+', '#6a9fd8'], h: ['H', '#6a9fd8'], java: ['JV', '#e0825a'],
    cc: ['C+', '#6a9fd8'], cxx: ['C+', '#6a9fd8'], hpp: ['H+', '#6a9fd8'], kt: ['KT', '#a97bff'], kts: ['KT', '#a97bff'], rb: ['RB', '#d9534f'], php: ['PH', '#8892bf'], lua: ['LU', '#4d6fd0'],
    pl: ['PL', '#5b9bd5'], pm: ['PL', '#5b9bd5'], dart: ['DA', '#3fb6c9'], swift: ['SW', '#f08a3c'], zig: ['ZG', '#f0a030'], hs: ['HS', '#8f6cc0'], ex: ['EX', '#9b6bb8'], exs: ['EX', '#9b6bb8'],
    r: ['R', '#4f8fd0'], jl: ['JL', '#a368c0'], scala: ['SC', '#d9534f'], nim: ['NM', '#e8c43c'], cr: ['CR', '#9aa4b8'], ml: ['ML', '#e0903c'], f90: ['F9', '#8f6cc0'], f95: ['F9', '#8f6cc0'],
    sql: ['SQ', '#56a8f5'], vue: ['VU', '#4fb883'], svelte: ['SV', '#f0663c'], less: ['LS', '#5b78b8'], sass: ['SA', '#e56fb0'], xml: ['XM', '#e0a24f'], ps1: ['PS', '#5b78b8'], bat: ['BT', '#6bd48a'],
    clj: ['CJ', '#6bb36b'], erl: ['ER', '#c0504d'], fs: ['F#', '#4d9de0'], vb: ['VB', '#9b6bff'], gradle: ['GR', '#6bb36b'], cmake: ['CM', '#6a9fd8'], mk: ['MK', '#9aa4b8'], dockerfile: ['DK', '#4d9de0'],
    glsl: ['GL', '#6a9fd8'], gdshader: ['SH', '#6fa8ff'], proto: ['PB', '#9aa4b8'], ini: ['IN', '#9aa4b8'], gif: ['IM', '#c07be0'], webp: ['IM', '#c07be0'], jpeg: ['IM', '#c07be0'], wav: ['AU', '#c07be0'], ogg: ['AU', '#c07be0'], mp3: ['AU', '#c07be0'],
  };
  const FILE_EXT = { makefile: 'mk', dockerfile: 'dockerfile', 'cmakelists.txt': 'cmake', 'cargo.toml': 'toml', 'package.json': 'json', 'project.godot': 'godot' };
  const extOf = p => { const m = /\.([^./]+)$/.exec(p || ''); return m ? m[1].toLowerCase() : ''; };
  const baseName = p => (p || '').split('/').pop();
  function fileIcon(path) {
    const [t, c] = EXT[FILE_EXT[baseName(path).toLowerCase()] || extOf(path)] || ['', '#8a8174'];
    return el('span', { class: 'fi', style: { '--c': c } }, t || '');
  }
  const LANG = { py: 'python', js: 'javascript', mjs: 'javascript', cjs: 'javascript', jsx: 'javascript', ts: 'typescript', tsx: 'typescript', cs: 'csharp', html: 'html', htm: 'html', css: 'css', scss: 'scss', sh: 'shell', bash: 'shell', json: 'json', md: 'markdown', gd: 'gdscript', yml: 'yaml', yaml: 'yaml', xml: 'xml', c: 'c', h: 'c', cpp: 'cpp', java: 'java', rs: 'rust', go: 'go', toml: 'ini', cfg: 'ini', tscn: 'ini', tres: 'ini', txt: 'plaintext' };
  // LC.monacoLangs = { ext: {'.rb': 'ruby'}, names: {'dockerfile': 'dockerfile'} }, filled by editor.js from monaco.languages.getLanguages()
  LC.monacoLangs = { ext: {}, names: {} };
  const langOf = p => { const b = baseName(p).toLowerCase(), ml = LC.monacoLangs; return ml.names[b] || LANG[extOf(p)] || ml.ext['.' + extOf(p)] || 'plaintext'; };

  // toast
  function toast(msg, kind, ms) {
    const host = $('#toasts');
    const t = el('div', { class: 'toast ' + (kind || 'info') }, el('span', { class: 'toast-ic', html: icon(kind === 'error' ? 'error' : kind === 'ok' ? 'check' : 'info', 16) }), el('span', { class: 'toast-msg' }, String(msg)),
      el('button', { class: 'icon-btn', onclick: () => t.remove(), html: icon('x', 14) }));
    host.append(t);
    setTimeout(() => t.classList.add('out'), (ms || (kind === 'error' ? 9000 : 3500)));
    setTimeout(() => t.remove(), (ms || (kind === 'error' ? 9000 : 3500)) + 400);
  }
  const errMsg = e => (e && (e.message || e.error)) ? String(e.message || e.error).replace(/^Error invoking remote method '[^']*': (Error: )?/, '') : String(e);
  function fail(ctx, e) { console.error(ctx, e); toast(ctx + ': ' + errMsg(e), 'error'); }
  // wraps promise-returning api call; shows error toast; resolves to undefined on error
  async function safe(ctx, p) { try { return await p; } catch (e) { fail(ctx, e); } }

  function confirmDialog(title, body, okLabel, danger) {
    return new Promise(res => {
      const back = el('div', { class: 'modal-back' });
      const close = v => { back.remove(); res(v); };
      const ok = el('button', { class: 'btn ' + (danger ? 'danger' : 'primary'), onclick: () => close(true) }, okLabel || 'OK');
      back.append(el('div', { class: 'modal small' }, el('div', { class: 'modal-title' }, title), el('div', { class: 'modal-body' }, body),
        el('div', { class: 'modal-actions' }, el('button', { class: 'btn', onclick: () => close(false) }, 'Cancel'), ok)));
      back.addEventListener('mousedown', e => { if (e.target === back) close(false); });
      back.addEventListener('keydown', e => { if (e.key === 'Escape') close(false); });
      $('#overlays').append(back); ok.focus();
    });
  }

  // ---------- markdown (safe: everything escaped first) ----------
  function inline(s) {
    s = esc(s);
    const codes = [];
    s = s.replace(/`([^`\n]+)`/g, (_, c) => { codes.push(c); return '\u0000' + (codes.length - 1) + '\u0000'; });
    s = s.replace(/\*\*([^*\n]+)\*\*/g, '<strong>$1</strong>')
      .replace(/(^|[\s(])\*([^*\s][^*\n]*)\*(?=[\s).,;:!?]|$)/g, '$1<em>$2</em>')
      .replace(/\[([^\]\n]+)\]\(([^)\n]+)\)/g, '<span class="lnk" title="$2">$1</span>');
    return s.replace(/\u0000(\d+)\u0000/g, (_, i) => '<code>' + codes[i] + '</code>');
  }
  function mdText(t) {
    const lines = t.split('\n'); let out = '', list = null, para = [];
    const flushP = () => { if (para.length) { out += '<p>' + para.map(inline).join('<br>') + '</p>'; para = []; } };
    const flushL = () => { if (list) { out += `</${list}>`; list = null; } };
    for (const ln of lines) {
      let m;
      if (!ln.trim()) { flushP(); flushL(); continue; }
      if ((m = /^(#{1,4})\s+(.*)$/.exec(ln))) { flushP(); flushL(); out += `<h${m[1].length + 2}>${inline(m[2])}</h${m[1].length + 2}>`; continue; }
      if ((m = /^\s*[-*+]\s+(.*)$/.exec(ln))) { flushP(); if (list !== 'ul') { flushL(); out += '<ul>'; list = 'ul'; } out += '<li>' + inline(m[1]) + '</li>'; continue; }
      if ((m = /^\s*\d+[.)]\s+(.*)$/.exec(ln))) { flushP(); if (list !== 'ol') { flushL(); out += '<ol>'; list = 'ol'; } out += '<li>' + inline(m[1]) + '</li>'; continue; }
      if ((m = /^>\s?(.*)$/.exec(ln))) { flushP(); flushL(); out += '<blockquote>' + inline(m[1]) + '</blockquote>'; continue; }
      if (/^---+$/.test(ln.trim())) { flushP(); flushL(); out += '<hr>'; continue; }
      flushL(); para.push(ln);
    }
    flushP(); flushL(); return out;
  }
  function md(src) {
    let out = '', last = 0, m; const re = /```([\w+#-]*)[^\n]*\n([\s\S]*?)(```|$)/g;
    while ((m = re.exec(src))) {
      out += mdText(src.slice(last, m.index));
      out += `<div class="codeblock"><div class="cb-head"><span>${esc(m[1] || 'text')}</span><button class="cb-copy" data-act="copy">Copy</button></div><pre><code>${esc(m[2].replace(/\n$/, ''))}</code></pre></div>`;
      last = re.lastIndex; if (m[0].length === 0) re.lastIndex++;
    }
    return out + mdText(src.slice(last));
  }

  // fuzzy: returns score or -1
  function fuzzy(q, s) {
    q = q.toLowerCase(); const l = s.toLowerCase(); let qi = 0, score = 0, prev = -2;
    const baseStart = l.lastIndexOf('/') + 1;
    for (let i = 0; i < l.length && qi < q.length; i++) {
      if (l[i] === q[qi]) { score += 1 + (i === prev + 1 ? 3 : 0) + (i === baseStart || '/_-. '.includes(l[i - 1]) ? 4 : 0) + (i >= baseStart ? 2 : 0); prev = i; qi++; }
    }
    return qi === q.length ? score - l.length * 0.02 : -1;
  }

  const fmtTime = d => new Date(d || Date.now()).toLocaleTimeString([], { hour12: false });
  const debounce = (fn, ms) => { let t; return (...a) => { clearTimeout(t); t = setTimeout(() => fn(...a), ms); }; };
  const lsGet = (k, d) => { try { const v = localStorage.getItem(k); return v == null ? d : JSON.parse(v); } catch { return d; } };
  const lsSet = (k, v) => { try { localStorage.setItem(k, JSON.stringify(v)); } catch { } };

  Object.assign(LC, { $, $$, el, esc, icon, iconEl, fileIcon, extOf, baseName, langOf, toast, errMsg, fail, safe, confirmDialog, md, fuzzy, fmtTime, debounce, lsGet, lsSet });
})(window);
