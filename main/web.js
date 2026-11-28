'use strict';
// Internet access for the agent (user decision 2026-11-28: "DuckDuckGo, automatic"; setting `webSearch`, default on).
// web_search: DuckDuckGo's HTML endpoint (free, no key, no account). fetch_url: one page as plain text.
// Only the search words / the URL leave the PC; a generic User-Agent, no cookies, nothing about the user or the project.
const UA = 'Local-Coder/0.5 (offline code editor)'; // honest client name; no bot-check evasion
const TIMEOUT_MS = 15000;
const MAX_RESULTS = 6;
const MAX_PAGE_CHARS = 6000;
const MAX_DOWNLOAD = 3 << 20;
const MIN_GAP_MS = 3000;
const BLOCKED = 'Error: the search engine refused this automated search right now. Do not search again in this task. Read documentation directly with fetch_url instead, e.g. https://docs.godotengine.org/en/stable/classes/class_<name lowercase>.html, https://developer.mozilla.org/en-US/search?q=<words>, https://docs.python.org/3/library/<module>.html.';

const ENT = { amp: '&', lt: '<', gt: '>', quot: '"', apos: "'", nbsp: ' ', mdash: '\u2014', ndash: '\u2013', hellip: '\u2026', rsquo: "'", lsquo: "'", ldquo: '"', rdquo: '"', copy: '\u00a9', para: '\u00b6', '#39': "'", '#x27': "'", '#x2F': '/' };
function decode(s) {
  return String(s || '').replace(/&(#\d+|#x[0-9a-f]+|\w+);/gi, (m, e) => {
    if (ENT[e] != null) return ENT[e];
    if (e[0] === '#') { const n = e[1].toLowerCase() === 'x' ? parseInt(e.slice(2), 16) : parseInt(e.slice(1), 10); return Number.isFinite(n) ? String.fromCodePoint(n) : m; }
    return m;
  });
}
const strip = (h) => decode(String(h || '').replace(/<[^>]+>/g, '')).replace(/\s+/g, ' ').trim();

/** DuckDuckGo result links are redirects (/l/?uddg=<real url>): unwrap them. */
function realUrl(href) {
  let h = decode(href || '');
  if (h.startsWith('//')) h = 'https:' + h;
  try {
    const u = new URL(h, 'https://duckduckgo.com');
    const target = u.searchParams.get('uddg');
    return target ? decodeURIComponent(target) : u.href;
  } catch (_) { return h; }
}

/** Parse DuckDuckGo's HTML result page -> [{ title, url, snippet }] (ads skipped). */
function parseDdg(html) {
  const out = [];
  const blocks = String(html || '').split(/<div[^>]+class="[^"]*\bresult\b[^"]*"/i).slice(1);
  for (const b of blocks) {
    if (/result--ad\b/.test(b.slice(0, 200)) || /y\.js\?ad_/.test(b)) continue;
    const a = /<a[^>]+class="[^"]*result__a[^"]*"[^>]*href="([^"]+)"[^>]*>([\s\S]*?)<\/a>/i.exec(b);
    if (!a) continue;
    const sn = /class="[^"]*result__snippet[^"]*"[^>]*>([\s\S]*?)<\/(?:a|div|td)>/i.exec(b);
    const url = realUrl(a[1]);
    if (!/^https?:\/\//.test(url)) continue;
    out.push({ title: strip(a[2]), url, snippet: strip(sn ? sn[1] : '') });
    if (out.length >= MAX_RESULTS) break;
  }
  return out;
}

/** DuckDuckGo answers automated clients it distrusts with a bot check (HTTP 202 / "anomaly" page). We never try to get
 *  around it: the agent is told to read documentation pages directly with fetch_url instead. */
const isChallenge = (status, html) => status === 202 || /anomaly-modal|class="anomaly|challenge-form/i.test(String(html || ''));

/** HTML page -> readable text (scripts/styles/nav dropped, block tags become line breaks). */
function htmlToText(html) {
  let h = String(html || '');
  const title = strip((/<title[^>]*>([\s\S]*?)<\/title>/i.exec(h) || [])[1] || '');
  h = h.replace(/<(script|style|noscript|svg|nav|footer|header|form|iframe)[\s\S]*?<\/\1>/gi, ' ')
    .replace(/<!--[\s\S]*?-->/g, ' ')
    .replace(/<(pre|code)[^>]*>([\s\S]*?)<\/\1>/gi, (m, t, inner) => '\n' + decode(inner.replace(/<[^>]+>/g, '')) + '\n')
    .replace(/<\/?(p|div|br|li|h[1-6]|tr|section|article|table|ul|ol|dt|dd)[^>]*>/gi, '\n');
  const text = decode(h.replace(/<[^>]+>/g, ' ')).split('\n').map((l) => l.replace(/[ \t ]+/g, ' ').trim()).filter(Boolean).join('\n');
  return { title, text };
}

function createWeb({ fetchImpl = (...a) => fetch(...a), enabled = () => true } = {}) {
  async function get(url, opts = {}) {
    const res = await fetchImpl(url, { redirect: 'follow', ...opts, headers: { 'User-Agent': UA, 'Accept-Language': 'en,de;q=0.8', ...(opts.headers || {}) }, signal: opts.signal || AbortSignal.timeout(TIMEOUT_MS) });
    return res;
  }

  const cache = new Map(); // query -> results (this app session)
  let last = 0;
  async function search(query, { signal } = {}) {
    if (!enabled()) return 'Error: internet search is switched off in Settings.';
    const q = String(query || '').trim();
    if (!q) return 'Error: empty search query.';
    const key = q.toLowerCase();
    if (cache.has(key)) return cache.get(key);
    const wait = last + MIN_GAP_MS - Date.now(); // never more than one search every few seconds
    if (wait > 0) await new Promise((r) => setTimeout(r, wait));
    last = Date.now();
    let html;
    let status;
    try {
      const res = await get(`https://html.duckduckgo.com/html/?q=${encodeURIComponent(q)}`, { signal });
      status = res.status;
      html = await res.text();
    } catch (e) { return `Error: web search failed (${e.name === 'TimeoutError' ? 'timeout' : (e.cause && e.cause.code) || e.message}). Is the PC online?`; }
    if (isChallenge(status, html)) return BLOCKED;
    if (status >= 400) return `Error: web search failed (HTTP ${status}).`;
    const r = parseDdg(html);
    if (!r.length) return `No web results for "${q}".`;
    const text = `Web results for "${q}":\n` + r.map((x, i) => `${i + 1}. ${x.title}\n   ${x.url}\n   ${x.snippet}`).join('\n') + '\nUse fetch_url on the most useful link to read it.';
    cache.set(key, text);
    return text;
  }

  async function fetchUrl(url, { signal } = {}) {
    if (!enabled()) return 'Error: internet access is switched off in Settings.';
    let u;
    try { u = new URL(String(url || '').trim()); } catch (_) { return 'Error: not a valid URL.'; }
    if (!/^https?:$/.test(u.protocol)) return 'Error: only http(s) URLs.';
    // never reach into the user's own network through the agent
    if (/^(localhost|127\.|10\.|192\.168\.|172\.(1[6-9]|2\d|3[01])\.|0\.|\[?::1\]?$|169\.254\.)/i.test(u.hostname)) return 'Error: local network addresses are not allowed.';
    try {
      const res = await get(u.href, { signal });
      if (!res.ok) return `Error: HTTP ${res.status} for ${u.href}`;
      const type = res.headers.get('content-type') || '';
      if (!/text|json|xml|javascript/.test(type)) return `Error: ${u.href} is not a text page (${type || 'unknown type'}).`;
      const buf = Buffer.from(await res.arrayBuffer()).subarray(0, MAX_DOWNLOAD).toString('utf8');
      const { title, text } = /html/.test(type) ? htmlToText(buf) : { title: '', text: buf };
      const body = text.length > MAX_PAGE_CHARS ? text.slice(0, MAX_PAGE_CHARS) + `\n[... cut at ${MAX_PAGE_CHARS} of ${text.length} characters]` : text;
      return `Page ${u.href}${title ? ` - ${title}` : ''}:\n${body}`;
    } catch (e) { return `Error: could not load ${u.href} (${e.name === 'TimeoutError' ? 'timeout' : (e.cause && e.cause.code) || e.message}).`; }
  }

  return { search, fetchUrl };
}

module.exports = { createWeb, parseDdg, htmlToText, realUrl, isChallenge };
