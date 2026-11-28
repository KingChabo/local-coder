'use strict';
// Pure helpers for the `history` and `lastPosition` parts of state.json (main.js owns the file).
const MAX_HISTORY = 50;

/** Append an entry { root, request, summary, files, time }; keeps the newest MAX_HISTORY. Mutates and returns state. */
function addHistory(state, { root, request, summary, files, time }, max = MAX_HISTORY) {
  if (!Array.isArray(state.history)) state.history = [];
  state.history.push({
    root: String(root || ''),
    request: String(request || '').replace(/\s+/g, ' ').trim().slice(0, 120),
    summary: String(summary || '').trim().slice(0, 400),
    files: [...new Set(files || [])],
    time: time || Date.now(),
  });
  if (state.history.length > max) state.history.splice(0, state.history.length - max);
  return state;
}

function setLastPosition(state, root, p, line) {
  if (!root || typeof p !== 'string' || !p) return state;
  if (!state.lastPosition || typeof state.lastPosition !== 'object') state.lastPosition = {};
  state.lastPosition[root] = { path: p, line: Math.max(1, Number(line) || 1) };
  return state;
}

function getLastPosition(state, root) {
  const v = state.lastPosition && state.lastPosition[root];
  return v && typeof v.path === 'string' ? { path: v.path, line: v.line || 1 } : null;
}

/** Sanitize parsed state.json content. */
function normalizeState(s) {
  s = s && typeof s === 'object' ? s : {};
  const history = Array.isArray(s.history)
    ? s.history.filter((h) => h && typeof h === 'object' && typeof h.root === 'string' && typeof h.request === 'string').slice(-MAX_HISTORY)
    : [];
  const lastPosition = {};
  if (s.lastPosition && typeof s.lastPosition === 'object') {
    for (const [r, v] of Object.entries(s.lastPosition)) if (v && typeof v.path === 'string') lastPosition[r] = { path: v.path, line: Number(v.line) || 1 };
  }
  return {
    lastProject: s.lastProject || null,
    recent: Array.isArray(s.recent) ? s.recent.filter((p) => typeof p === 'string') : [],
    history,
    lastPosition,
  };
}

module.exports = { addHistory, setLastPosition, getLastPosition, normalizeState, MAX_HISTORY };
