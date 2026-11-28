'use strict';
// systemInfo(): free RAM, loaded model state and a friendly low-memory hint. IPC `sys:info`.
const fs = require('fs');
const http = require('http');
const path = require('path');

const GB = 1024 ** 3;
const round1 = (n) => Math.round(n * 10) / 10;

/** /proc/meminfo text -> { memAvailableGb, swapUsedGb } */
function parseMeminfo(text) {
  const kb = (key) => {
    const m = new RegExp('^' + key + ':\\s+(\\d+)\\s*kB', 'm').exec(text);
    return m ? Number(m[1]) : 0;
  };
  const avail = kb('MemAvailable') || kb('MemFree');
  return { memAvailableGb: (avail * 1024) / GB, swapUsedGb: (Math.max(0, kb('SwapTotal') - kb('SwapFree')) * 1024) / GB };
}

// names that are not informative for the user -> use the script / app name instead
const GENERIC = new Set(['python', 'python3', 'node', 'java', 'electron', 'bash', 'sh', 'ruby', 'perl']);

function friendlyName(comm, cmdline) {
  const c = String(comm || '').trim();
  if (/^(Isolated Web Co|Web Content|WebExtensions|Privileged Cont|RDD Process|Socket Process|Utility Process|GPU Process)/.test(c) && /firefox/i.test(cmdline)) return 'firefox';
  const base = c.toLowerCase().replace(/[\d.]+$/, '');
  if (!GENERIC.has(c.toLowerCase()) && !GENERIC.has(base)) return c;
  const args = String(cmdline || '').split('\0').filter(Boolean).slice(1).filter((a) => !a.startsWith('-'));
  const target = args[0];
  if (!target) return c;
  const b = path.basename(target).replace(/\.(py|js|mjs|cjs|jar)$/, '');
  if (b === 'main' || b === 'index' || b === 'app' || b === 'server') return path.basename(path.dirname(target)) || b;
  return b || c;
}

/** Sum RSS per app name over /proc. `exclude(comm, cmdline)` hides processes (ollama itself, this app). */
function topProcesses({ procDir = '/proc', exclude = () => false, count = 3, pageSize = 4096 } = {}) {
  const byName = new Map();
  let pids = [];
  try { pids = fs.readdirSync(procDir).filter((n) => /^\d+$/.test(n)); } catch (_) { return []; }
  for (const pid of pids) {
    try {
      const statm = fs.readFileSync(path.join(procDir, pid, 'statm'), 'utf8').split(' ');
      const rss = Number(statm[1]) * pageSize;
      if (!rss) continue;
      const comm = fs.readFileSync(path.join(procDir, pid, 'comm'), 'utf8').trim();
      let cmdline = '';
      try { cmdline = fs.readFileSync(path.join(procDir, pid, 'cmdline'), 'utf8'); } catch (_) { /* gone */ }
      if (exclude(comm, cmdline)) continue;
      const name = friendlyName(comm, cmdline);
      byName.set(name, (byName.get(name) || 0) + rss);
    } catch (_) { /* process vanished or no permission */ }
  }
  return [...byName.entries()].sort((a, b) => b[1] - a[1]).slice(0, count).map(([name, bytes]) => ({ name, gb: bytes / GB }));
}

function buildHint({ freeGb, loaded, modelGb, top }) {
  const apps = top.length ? ' Biggest other apps: ' + top.map((t) => `${t.name} ${t.gb.toFixed(1)} GB`).join(', ') + '.' : '';
  if (loaded) return `Memory is tight (${freeGb.toFixed(1)} GB free) — the AI will be slow.${apps}`;
  const need = modelGb ? ` The AI needs about ${modelGb.toFixed(0)} GB to start.` : '';
  return `Memory is tight (${freeGb.toFixed(1)} GB free) — the AI may be slow to start or run.${need}${apps}`;
}

function getJson(url, timeoutMs = 1500) {
  return new Promise((resolve) => {
    let done = false;
    const fin = (v) => { if (!done) { done = true; resolve(v); } };
    try {
      const req = http.get(url, { timeout: timeoutMs }, (res) => {
        let b = '';
        res.on('data', (d) => { b += d; });
        res.on('end', () => { try { fin(JSON.parse(b)); } catch (_) { fin(null); } });
      });
      req.on('timeout', () => { req.destroy(); fin(null); });
      req.on('error', () => fin(null));
    } catch (_) { fin(null); }
  });
}

/** Is the chat model loaded in Ollama, and how big is it (GB)? { loaded, sizeGb|null } */
async function ollamaModelState(s) {
  if (s.backend && s.backend !== 'ollama') return { loaded: false, sizeGb: null };
  const base = s.ollamaUrl || 'http://127.0.0.1:11434';
  const name = String(s.chatModel || '');
  const same = (m) => { const n = String(m.name || m.model || ''); return n === name || n === name + ':latest' || n.replace(/:latest$/, '') === name.replace(/:latest$/, ''); };
  const ps = await getJson(base + '/api/ps');
  const hit = ps && Array.isArray(ps.models) ? ps.models.find(same) : null;
  if (hit) return { loaded: true, sizeGb: hit.size ? hit.size / GB : null };
  const tags = await getJson(base + '/api/tags');
  const t = tags && Array.isArray(tags.models) ? tags.models.find(same) : null;
  return { loaded: false, sizeGb: t && t.size ? t.size / GB : null };
}

/**
 * deps: { settings, rag, procDir?, meminfoPath?, ollamaState? (override for tests), selfMarker? }
 * -> { freeRamGb, swapUsedGb, chatModel, fimModel, indexChunks, lowMemory, hint, chatLoaded, modelSizeGb }
 */
async function systemInfo({ settings, rag, procDir = '/proc', meminfoPath = '/proc/meminfo', ollamaState, selfMarker } = {}) {
  const s = settings && settings.get ? settings.get() : {};
  let mem = { memAvailableGb: 0, swapUsedGb: 0 };
  try { mem = parseMeminfo(fs.readFileSync(meminfoPath, 'utf8')); } catch (_) { /* not linux */ }
  const st = await (ollamaState ? ollamaState(s) : ollamaModelState(s)).catch(() => ({ loaded: false, sizeGb: null }));
  const freeGb = mem.memAvailableGb;
  const lowMemory = st.loaded ? freeGb < 3 : freeGb < (st.sizeGb ? st.sizeGb + 2 : 3);
  let hint = '';
  if (lowMemory) {
    const marker = selfMarker || path.join(__dirname, '..');
    const top = topProcesses({
      procDir,
      exclude: (comm, cmdline) => /^ollama/i.test(comm) || cmdline.includes(marker) || /llama-server/.test(comm),
    });
    hint = buildHint({ freeGb, loaded: st.loaded, modelGb: st.sizeGb, top });
  }
  let indexChunks = 0;
  try { const rs = rag && rag.status ? rag.status() : null; indexChunks = (rs && rs.chunks) || 0; } catch (_) { /* no index */ }
  return {
    freeRamGb: round1(freeGb),
    swapUsedGb: round1(mem.swapUsedGb),
    chatModel: s.chatModel || '',
    fimModel: s.fimModel || '',
    indexChunks,
    lowMemory,
    hint,
    chatLoaded: !!st.loaded,
    modelSizeGb: st.sizeGb ? round1(st.sizeGb) : null,
  };
}

module.exports = { systemInfo, parseMeminfo, buildHint, friendlyName, topProcesses };
