'use strict';
// check_page: open a project's HTML page in a hidden, sandboxed Electron window, play it like a user (keys), and report
// what a person would see as text: JS errors, visible text over time, whether anything is drawn and whether it moves.
// Added 2026-11-28 after a real run: the model's web snake game passed every static check but showed "GAME OVER" half a
// second after starting (update() ran every animation frame). Only running the page shows that.
// Electron-only (main process). Pure-Node callers get null from createPageCheck() and the tool is not offered.
const path = require('path');
const fs = require('fs');

const W = 1280;
const H = 800;
const DEFAULT_KEYS = ['Space', 'Enter', 'ArrowDown'];
// keys must not scroll the page between snapshots: the page is scrolled back to the top before each snapshot
const KEY_NAMES = /^(Space|Enter|Escape|Tab|Backspace|Arrow(Up|Down|Left|Right)|[A-Za-z0-9])$/;

// Text a person can actually see: skips display:none, visibility:hidden, opacity ~0 (also on ancestors), off-screen and
// zero-size elements. innerText alone counted fading overlays ("GAME OVER" at opacity 0) as visible.
const VISIBLE_TEXT_JS = `(() => {
  const out = [];
  const seen = (el) => { for (let e = el; e && e.nodeType === 1; e = e.parentElement) { const cs = getComputedStyle(e); if (cs.display === 'none' || cs.visibility === 'hidden' || Number(cs.opacity) < 0.15) return false; } return true; };
  const w = document.createTreeWalker(document.body || document.documentElement, NodeFilter.SHOW_TEXT);
  let n;
  while ((n = w.nextNode()) && out.length < 200) {
    const t = n.nodeValue.replace(/\\s+/g, ' ').trim();
    if (!t || !n.parentElement || /^(SCRIPT|STYLE|NOSCRIPT)$/.test(n.parentElement.tagName)) continue;
    const r = n.parentElement.getBoundingClientRect();
    if (r.width < 1 || r.height < 1) continue; // not the viewport: arrow/space keys scroll the page and would fake changes
    if (seen(n.parentElement)) out.push(t);
  }
  return out.join(' ');
})()`;

function visibleText(s, max = 500) {
  const t = String(s || '').replace(/\s+/g, ' ').trim();
  return t ? (t.length > max ? t.slice(0, max) + ' ...' : t) : '(no visible text)';
}

/** Share of sampled pixels that differ from the most common colour (0..1) and a coarse signature for change detection. */
function pictureStats(bitmap, width, height) {
  const counts = new Map();
  const sig = [];
  const step = Math.max(4, Math.floor(Math.min(width, height) / 60));
  let n = 0;
  for (let y = 0; y < height; y += step) {
    for (let x = 0; x < width; x += step) {
      const i = (y * width + x) * 4;
      const c = ((bitmap[i] >> 4) << 8) | ((bitmap[i + 1] >> 4) << 4) | (bitmap[i + 2] >> 4);
      counts.set(c, (counts.get(c) || 0) + 1);
      sig.push(c);
      n++;
    }
  }
  const top = Math.max(...counts.values());
  return { drawn: n ? 1 - top / n : 0, sig };
}
const changed = (a, b) => { let d = 0; for (let i = 0; i < Math.min(a.length, b.length); i++) if (a[i] !== b[i]) d++; return a.length ? d / a.length : 0; };

function createPageCheck() {
  let electron;
  try { electron = require('electron'); } catch (_) { return null; }
  if (!electron || !electron.BrowserWindow || typeof electron.BrowserWindow !== 'function') return null;
  const { BrowserWindow, session } = electron;

  /** -> { text, errors: string[], endsByItself: boolean } */
  async function check(root, rel, { keys, signal } = {}) {
    const abs = path.resolve(root, rel);
    if (!abs.startsWith(path.resolve(root) + path.sep) || !fs.existsSync(abs)) return { text: `Error: ${rel} does not exist.`, errors: [], failed: true };
    const keyList = (Array.isArray(keys) ? keys : String(keys || '').split(/[\s,]+/)).map((k) => k.trim()).filter((k) => KEY_NAMES.test(k)).slice(0, 12);
    const seq = keyList.length ? keyList : DEFAULT_KEYS;
    const ses = session.fromPartition('lc-pagecheck-' + Date.now()); // fresh storage every check, nothing persisted
    ses.webRequest.onBeforeRequest((d, cb) => {
      // file:// and https:// (CDNs) only; never the user's own network
      let ok = /^(file|data|blob|devtools):/.test(d.url);
      try { const u = new URL(d.url); if (u.protocol === 'https:' && !/^(localhost|127\.|10\.|192\.168\.|172\.(1[6-9]|2\d|3[01])\.)/.test(u.hostname)) ok = true; } catch (_) { /* keep */ }
      cb({ cancel: !ok });
    });
    const win = new BrowserWindow({ show: false, width: W, height: H, webPreferences: { offscreen: true, sandbox: true, contextIsolation: true, nodeIntegration: false, session: ses, backgroundThrottling: false } });
    const errors = [];
    win.webContents.on('console-message', (...a) => {
      const e = a[0] && typeof a[0] === 'object' && 'message' in a[0] ? a[0] : { level: a[1], message: a[2], lineNumber: a[3], sourceId: a[4] };
      const lvl = typeof e.level === 'string' ? ({ error: 3, warning: 2 }[e.level] || 0) : e.level;
      if (lvl >= 3 && errors.length < 8) errors.push(`${String(e.message).slice(0, 200)}${e.sourceId ? ` (${path.basename(String(e.sourceId))}:${e.lineNumber})` : ''}`);
    });
    win.webContents.on('render-process-gone', (_e, d) => errors.push(`page crashed (${d.reason})`));
    win.webContents.setWindowOpenHandler(() => ({ action: 'deny' }));
    win.webContents.on('will-navigate', (e) => e.preventDefault());
    const wait = (ms) => new Promise((r) => { const t = setTimeout(r, ms); if (signal) signal.addEventListener('abort', () => { clearTimeout(t); r(); }, { once: true }); });
    const snap = async () => {
      await win.webContents.executeJavaScript('window.scrollTo(0, 0)', true).catch(() => null);
      const text = await win.webContents.executeJavaScript(VISIBLE_TEXT_JS, true).catch(() => '');
      const img = await win.webContents.capturePage().catch(() => null);
      const size = img && img.getSize();
      const st = img && size.width ? pictureStats(img.toBitmap(), size.width, size.height) : { drawn: 0, sig: [] };
      return { text, ...st };
    };
    const press = (k) => {
      const keyCode = k === 'Space' ? 'Space' : k;
      win.webContents.sendInputEvent({ type: 'keyDown', keyCode });
      if (/^[A-Za-z0-9]$/.test(k) || k === 'Space') win.webContents.sendInputEvent({ type: 'char', keyCode: k === 'Space' ? ' ' : k });
      win.webContents.sendInputEvent({ type: 'keyUp', keyCode });
    };
    try {
      await Promise.race([win.loadFile(abs), wait(8000)]);
      await wait(1200);
      const s0 = await snap();
      for (const k of seq) { press(k); await wait(250); }
      await wait(1500);
      const s1 = await snap();
      await wait(2500);
      const s2 = await snap();
      const moved = changed(s1.sig, s2.sig);
      const over = (s) => /game\s*over|you (died|lost|crashed)|crashed/i.test(s.text);
      // game over shown right after starting: newly visible, or its text changed (new crash message) without player input
      const endsByItself = over(s1) && (!over(s0) || s1.text !== s0.text);
      const pct = (x) => `${Math.round(x * 100)}%`;
      const lines = [
        `Page check of ${rel} (${W}x${H}, keys pressed: ${seq.join(', ')}):`,
        `- JavaScript errors: ${errors.length ? '\n  ' + errors.join('\n  ') : 'none'}`,
        `- after loading (1.2 s): ${pct(s0.drawn)} of the screen is not background; visible text: ${visibleText(s0.text)}`,
        `- 1.5 s after the keys: ${pct(s1.drawn)} drawn; visible text: ${s1.text === s0.text ? '(unchanged)' : visibleText(s1.text)}`,
        `- 2.5 s later: picture ${moved > 0.01 ? `changed (${pct(moved)} of samples), so something is moving/animating` : 'did NOT change (nothing moves)'}; visible text: ${s2.text === s1.text ? '(unchanged)' : visibleText(s2.text)}`,
      ];
      if (endsByItself) lines.push('- PROBLEM: "game over" appeared within 1.5 s of starting without the player doing anything. The game loop is probably running every frame instead of on a timer (use a time accumulator / setInterval with the move interval), or the start position / collision check is wrong.');
      if (over(s0)) lines.push('- PROBLEM: "game over" text is visible right after loading, before the player started: a screen that should be hidden is shown (check the CSS for the hidden/active state and the start state in the script).');
      if (s0.drawn < 0.01 && s1.drawn < 0.01) lines.push('- PROBLEM: the page is blank (only background colour).');
      return { text: lines.join('\n'), errors, endsByItself };
    } catch (e) {
      return { text: `Error: page check failed: ${e.message}`, errors, failed: true };
    } finally {
      try { win.destroy(); } catch (_) { /* gone */ }
      try { ses.clearStorageData(); } catch (_) { /* ignore */ }
    }
  }

  return { check };
}

module.exports = { createPageCheck, pictureStats, visibleText };
