'use strict';
// Unified model client: Ollama + llama.cpp (llama-server).
const fs = require('fs');
const http = require('http');
const path = require('path');
const settingsMod = require('./settings');

const CHAT_URL = 'http://127.0.0.1:18091';
const FIM_URL = 'http://127.0.0.1:18092';
const MIN_GGUF_BYTES = 100 * 1024 * 1024;

// ---------- pure helpers ----------

/** Yields parsed JSON objects from an NDJSON byte stream (web ReadableStream). */
async function* readNdjson(body) {
  const dec = new TextDecoder();
  let buf = '';
  for await (const chunk of body) {
    buf += dec.decode(chunk, { stream: true });
    let i;
    while ((i = buf.indexOf('\n')) >= 0) {
      const line = buf.slice(0, i).trim();
      buf = buf.slice(i + 1);
      if (line) yield JSON.parse(line);
    }
  }
  buf += dec.decode();
  if (buf.trim()) yield JSON.parse(buf.trim());
}

/** Yields data payload strings of an SSE stream ("[DONE]" is yielded as-is). */
async function* readSse(body) {
  const dec = new TextDecoder();
  let buf = '';
  const emit = function* (block) {
    const data = block.split('\n').filter((l) => l.startsWith('data:')).map((l) => l.slice(5).replace(/^ /, '')).join('\n');
    if (data) yield data;
  };
  for await (const chunk of body) {
    buf += dec.decode(chunk, { stream: true }).replace(/\r\n/g, '\n');
    let i;
    while ((i = buf.indexOf('\n\n')) >= 0) {
      const block = buf.slice(0, i);
      buf = buf.slice(i + 2);
      yield* emit(block);
    }
  }
  buf += dec.decode();
  if (buf.trim()) yield* emit(buf.replace(/\r\n/g, '\n'));
}

/**
 * Remove an overlap between the end of a completion and the start of the suffix.
 * - cuts at the first suffix line if the completion contains it at its end
 * - cuts any trailing part of the completion that equals a prefix of the suffix
 */
function trimFim(completion, suffix) {
  let out = String(completion || '');
  if (!out) return '';
  const suf = String(suffix || '');
  if (suf) {
    const firstLine = suf.split('\n').find((l) => l.trim() !== '');
    // Completion ends with the suffix's first non-empty line (possibly followed by whitespace).
    if (firstLine) {
      const fl = firstLine.trimEnd();
      const trimmedOut = out.trimEnd();
      if (fl && trimmedOut.endsWith(fl)) {
        out = trimmedOut.slice(0, trimmedOut.length - fl.length);
        // keep inline completions sane: if the cut leaves only whitespace, drop it
        if (!out.trim()) out = '';
      }
    }
    // Longest overlap: out's tail equals suffix's head.
    const max = Math.min(out.length, suf.length);
    for (let n = max; n > 0; n--) {
      if (out.endsWith(suf.slice(0, n)) && suf.slice(0, n).trim() !== '') { out = out.slice(0, out.length - n); break; }
    }
  }
  return out;
}

// Qwen3-Coder's recommended top_p/top_k – fewer loops and
// rambling than the server defaults; temperature stays low for reliable tool calls.
const SAMPLING = { top_p: 0.8, top_k: 20 }; // no repeat penalty: code edits must copy old text exactly

function ollamaOptions(s, extra) {
  return Object.assign({ num_ctx: s.contextSize, num_thread: s.threads, temperature: s.temperature }, SAMPLING, extra);
}

function median(a) {
  const b = a.slice().sort((x, y) => x - y);
  return b.length ? b[Math.floor(b.length / 2)] : 0;
}

// node:http instead of global fetch: undici's fetch gives up after 300 s without response headers, and a CPU-only
// machine can need longer than that to evaluate a big prompt before the first token (Ollama sends headers late).
function postRaw(url, body, signal) {
  const abortErr = () => { const e = new Error('aborted'); e.name = 'AbortError'; return e; };
  return new Promise((resolve, reject) => {
    if (signal && signal.aborted) return reject(abortErr());
    const u = new URL(url);
    const payload = Buffer.from(JSON.stringify(body));
    let req = null;
    const onAbort = () => { if (req) req.destroy(); reject(abortErr()); };
    if (signal) signal.addEventListener('abort', onAbort, { once: true });
    const cleanup = () => { if (signal) signal.removeEventListener('abort', onAbort); };
    req = http.request({
      hostname: u.hostname, port: u.port || 80, path: u.pathname + u.search, method: 'POST',
      headers: { 'Content-Type': 'application/json', 'Content-Length': payload.length },
    }, (res) => {
      // body iterator: a mid-stream abort must surface as AbortError, not as a silently ended stream
      const iter = async function* () {
        try {
          for await (const c of res) { if (signal && signal.aborted) throw abortErr(); yield c; }
          if (signal && signal.aborted) throw abortErr();
        } catch (e) {
          if (signal && signal.aborted) throw abortErr();
          throw e;
        } finally { cleanup(); }
      };
      const collect = async () => { const parts = []; for await (const c of iter()) parts.push(c); return Buffer.concat(parts).toString('utf8'); };
      const status = res.statusCode;
      resolve({ ok: status >= 200 && status < 300, status, body: iter(), text: collect, json: async () => JSON.parse(await collect()) });
    });
    req.on('error', (e) => { cleanup(); reject(signal && signal.aborted ? abortErr() : e); });
    req.end(payload);
  });
}

async function httpJson(url, body, signal, what) {
  let res;
  try {
    res = await postRaw(url, body, signal);
  } catch (e) {
    if (e && e.name === 'AbortError') throw e;
    throw new Error(what + ' not reachable at ' + url + ' (' + (e.code || e.message) + ')');
  }
  if (!res.ok) {
    const txt = await res.text().catch(() => '');
    throw new Error(what + ' error ' + res.status + ': ' + txt.slice(0, 400));
  }
  return res;
}

function isOllamaGgufPath(m) { return /\.gguf$/i.test(m || ''); }

// ---------- chat ----------

// Wrapper: closing the generator early (the agent stops after the first tool call) must cancel the HTTP request,
// otherwise the model keeps generating in the background, and stats must still be reported (estimated).
async function* chatStream(opts = {}) {
  const ac = new AbortController();
  const outer = opts.signal;
  const onAbort = () => ac.abort();
  if (outer) { if (outer.aborted) ac.abort(); else outer.addEventListener('abort', onAbort, { once: true }); }
  try {
    yield* chatStreamInner(Object.assign({}, opts, { signal: ac.signal }));
  } finally {
    if (outer) outer.removeEventListener('abort', onAbort);
    ac.abort();
  }
}

async function* chatStreamInner({ messages, temperature, maxTokens, signal, onStats } = {}) {
  const s = settingsMod.get();
  const temp = temperature != null ? temperature : s.temperature;
  const t0 = Date.now();
  let first = null;
  let stats = null;
  let nDeltas = 0, statsSent = false, failed = false;
  const noteDelta = (d) => { if (d) { nDeltas++; if (first === null) first = Date.now() - t0; } };
  try {

  if (s.backend === 'llamacpp') {
    const body = {
      model: 'local', messages, stream: true, temperature: temp, cache_prompt: true, ...SAMPLING,
      timings_per_token: false, stream_options: { include_usage: true },
    };
    if (maxTokens) body.max_tokens = maxTokens;
    const res = await httpJson(CHAT_URL + '/v1/chat/completions', body, signal, 'llama-server (chat)');
    let timings = null, usage = null, evalCount = 0;
    for await (const data of readSse(res.body)) {
      if (data === '[DONE]') break;
      const j = JSON.parse(data);
      if (j.error) throw new Error('llama-server: ' + (j.error.message || JSON.stringify(j.error)));
      if (j.timings) timings = j.timings;
      if (j.usage) usage = j.usage;
      const delta = j.choices && j.choices[0] && j.choices[0].delta && j.choices[0].delta.content;
      if (delta) { noteDelta(delta); evalCount++; yield delta; }
    }
    const total = Date.now() - t0;
    const promptTokens = (timings && timings.prompt_n) || (usage && usage.prompt_tokens) || 0;
    const evalTokens = (timings && timings.predicted_n) || (usage && usage.completion_tokens) || evalCount;
    let tps = timings && timings.predicted_per_second;
    if (!tps) {
      const genMs = first != null ? Math.max(1, total - first) : total;
      tps = evalTokens > 1 ? ((evalTokens - 1) / genMs) * 1000 : 0;
    }
    stats = { ttftMs: first != null ? first : total, tps, promptTokens, evalTokens, promptMs: timings && timings.prompt_ms != null ? Math.round(timings.prompt_ms) : null };
  } else {
    const body = {
      model: s.chatModel, messages, stream: true, keep_alive: s.keepAlive,
      options: ollamaOptions(s, { temperature: temp }),
    };
    if (maxTokens) body.options.num_predict = maxTokens;
    const res = await httpJson(s.ollamaUrl + '/api/chat', body, signal, 'Ollama');
    let last = null;
    for await (const j of readNdjson(res.body)) {
      if (j.error) throw new Error('Ollama: ' + j.error);
      const delta = j.message && j.message.content;
      if (delta) { noteDelta(delta); yield delta; }
      if (j.done) last = j;
    }
    const total = Date.now() - t0;
    const evalTokens = (last && last.eval_count) || 0;
    const tps = last && last.eval_duration ? evalTokens / (last.eval_duration / 1e9) : 0;
    // promptMs = time the server really spent reading the prompt (small when its prefix cache hit)
    stats = { ttftMs: first != null ? first : total, tps, promptTokens: (last && last.prompt_eval_count) || 0, evalTokens, promptMs: last && last.prompt_eval_duration ? Math.round(last.prompt_eval_duration / 1e6) : null };
  }
  statsSent = true;
  if (onStats) onStats(stats);
  } catch (e) { failed = true; throw e; } finally {
    if (!statsSent && !failed && onStats && nDeltas) { // consumer stopped reading early: estimate (1 delta ~ 1 token)
      const total = Date.now() - t0, genMs = Math.max(1, total - (first || 0));
      try { onStats({ ttftMs: first != null ? first : total, tps: nDeltas > 1 ? ((nDeltas - 1) / genMs) * 1000 : 0, promptTokens: 0, evalTokens: nDeltas }); } catch (_) { /* stats are best effort */ }
    }
  }
}

// ---------- FIM ----------

async function fim({ prefix, suffix, maxTokens, signal } = {}) {
  const s = settingsMod.get();
  const n = maxTokens || s.autocompleteMaxTokens;
  suffix = suffix || '';
  let text;
  if (s.backend === 'llamacpp') {
    const res = await httpJson(FIM_URL + '/infill', {
      input_prefix: prefix, input_suffix: suffix, n_predict: n, temperature: 0, stream: false,
      stop: ['\n\n\n'], cache_prompt: true,
    }, signal, 'llama-server (FIM)');
    const j = await res.json();
    text = j.content || '';
  } else {
    const res = await httpJson(s.ollamaUrl + '/api/generate', {
      model: s.fimModel, prompt: prefix, suffix, stream: false, keep_alive: s.keepAlive,
      options: { num_predict: n, temperature: 0, num_thread: s.threads, num_ctx: 4096, stop: ['\n\n\n'] },
    }, signal, 'Ollama');
    const j = await res.json();
    if (j.error) throw new Error('Ollama: ' + j.error);
    text = j.response || '';
  }
  return trimFim(text, suffix);
}

// ---------- embeddings ----------

async function embed(texts) {
  const s = settingsMod.get();
  const out = [];
  for (let i = 0; i < texts.length; i += 32) {
    const batch = texts.slice(i, i + 32);
    const res = await httpJson(s.ollamaUrl + '/api/embed', { model: s.embedModel, input: batch, keep_alive: '2m' }, undefined, 'Ollama');
    const j = await res.json();
    if (j.error) throw new Error('Ollama embed: ' + j.error);
    if (!j.embeddings || j.embeddings.length !== batch.length) throw new Error('Ollama embed returned unexpected result');
    for (const e of j.embeddings) out.push(e);
  }
  return out;
}

// ---------- models / health ----------

function listGguf() {
  const dir = path.join(settingsMod.APP_DIR, 'models');
  try {
    return fs.readdirSync(dir).filter((f) => /\.gguf$/i.test(f)).filter((f) => {
      try { return fs.statSync(path.join(dir, f)).size > MIN_GGUF_BYTES; } catch (_) { return false; }
    }).sort();
  } catch (_) { return []; }
}

async function ollamaTags(url, timeoutMs) {
  const res = await fetch(url + '/api/tags', { signal: AbortSignal.timeout(timeoutMs || 3000) });
  if (!res.ok) throw new Error('HTTP ' + res.status);
  const j = await res.json();
  return (j.models || []).map((m) => m.name);
}

async function listModels() {
  const s = settingsMod.get();
  let ollama = [];
  try { ollama = await ollamaTags(s.ollamaUrl, 3000); } catch (_) { /* Ollama down: empty list; health() explains */ }
  return { ollama, gguf: listGguf() };
}

function hasTag(tags, name) {
  return tags.includes(name) || (!name.includes(':') && tags.includes(name + ':latest'));
}

async function health() {
  const s = settingsMod.get();
  const res = { chat: false, fim: false, embed: false, details: '' };
  const msgs = [];
  let tags = null;
  // e2e 2026-11-28: right after a long generation the CPU is saturated and /api/tags took > 3 s -> all three "not available"
  try { tags = await ollamaTags(s.ollamaUrl, 8000).catch(() => ollamaTags(s.ollamaUrl, 8000)); }
  catch (e) { msgs.push('Ollama not reachable at ' + s.ollamaUrl + ' (' + (e.cause && e.cause.code || e.message) + ')'); }

  if (tags) {
    res.embed = hasTag(tags, s.embedModel);
    if (!res.embed) msgs.push('embed model ' + s.embedModel + ' not installed: run `ollama pull ' + s.embedModel + '`');
  }

  if (s.backend === 'llamacpp') {
    for (const [kind, port, model] of [['chat', 18091, s.chatModel], ['fim', 18092, s.fimModel]]) {
      let ok = false;
      if (!isOllamaGgufPath(model)) {
        msgs.push(kind + ' model "' + model + '" is not a .gguf path (llama.cpp backend)');
      } else if (!fs.existsSync(settingsMod.resolveModelPath(model))) {
        msgs.push(kind + ' GGUF not found: ' + settingsMod.resolveModelPath(model));
      } else {
        try {
          const r = await fetch('http://127.0.0.1:' + port + '/health', { signal: AbortSignal.timeout(3000) });
          ok = r.status === 200;
          if (!ok) msgs.push('llama-server ' + kind + ' (:' + port + ') not ready (HTTP ' + r.status + ')');
        } catch (_) { msgs.push('llama-server ' + kind + ' not running on :' + port); }
      }
      res[kind] = ok;
    }
  } else if (tags) {
    res.chat = hasTag(tags, s.chatModel);
    if (!res.chat) msgs.push('model ' + s.chatModel + ' not installed: run `ollama pull ' + s.chatModel + '`');
    res.fim = hasTag(tags, s.fimModel);
    if (!res.fim) msgs.push('model ' + s.fimModel + ' not installed: run `ollama pull ' + s.fimModel + '`');
  }
  res.details = msgs.length ? msgs.join('; ') : 'all models ready (' + s.backend + ')';
  return res;
}

module.exports = { chatStream, fim, embed, listModels, health, trimFim, readNdjson, readSse, median };
