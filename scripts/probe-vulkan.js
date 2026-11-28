#!/usr/bin/env node
'use strict';
// A3 probe: is llama-server on the iGPU (Vulkan) faster than Ollama on the CPU for short contexts (< ~3.5k tokens)?
// Runs ONE large model at a time: unloads the chat model from Ollama first, starts Vulkan llama-server on :18091
// (refuses if busy), measures load time, prompt-read and decode speed at ~1k / ~2.5k / ~3.5k tokens, stops it, then
// measures the same prompts on Ollama (CPU). Context stays at 4096 (DeviceLost was seen above ~4k).
//   node scripts/probe-vulkan.js [--gguf models/reap25b-Q4_K_M.gguf] [--model local-coder-reap]
const fs = require('fs');
const path = require('path');
const { spawn } = require('child_process');

const APP = path.join(__dirname, '..');
const argv = process.argv.slice(2);
const arg = (k, d) => { const i = argv.indexOf(k); return i >= 0 ? argv[i + 1] : d; };
const GGUF = path.resolve(APP, arg('--gguf', 'models/reap25b-Q4_K_M.gguf'));
const MODEL = arg('--model', 'local-coder-reap');
const OLLAMA = 'http://127.0.0.1:11434';
const PORT = 18091;
const BIN = path.join(APP, 'bin/vulkan/llama-b12814/llama-server');
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const post = async (url, body) => { const r = await fetch(url, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) }); if (!r.ok) throw new Error(url + ' HTTP ' + r.status + ' ' + (await r.text()).slice(0, 300)); return r.json(); };
const memAvailGb = () => Number(/MemAvailable:\s+(\d+)/.exec(fs.readFileSync('/proc/meminfo', 'utf8'))[1]) / 1048576;

// distinct prompts per size (no cache hits between sizes or backends)
function prompt(tokens, salt) {
  const words = [];
  let i = 0;
  while (words.length < tokens * 0.75) { words.push(`var_${salt}_${i} = compute_${(i * 7) % 31}(value_${i % 13}) + ${i}`); i++; }
  return `Here is some code:\n${words.join('\n')}\nExplain briefly what this code does:`;
}

(async () => {
  if (await fetch(`http://127.0.0.1:${PORT}/health`).then(() => true, () => false)) throw new Error(`port ${PORT} is busy - refusing`);
  if (!fs.existsSync(GGUF)) throw new Error('GGUF not found: ' + GGUF);
  const sizes = [1000, 2500, 3500];
  const out = { vulkan: {}, ollama: {}, memBeforeGb: +memAvailGb().toFixed(1) };

  // 1. unload the chat model from Ollama so only one copy is ever in memory
  await post(OLLAMA + '/api/generate', { model: MODEL, keep_alive: 0 }).catch(() => null);
  for (let k = 0; k < 30; k++) { const ps = await fetch(OLLAMA + '/api/ps').then((r) => r.json()); if (!ps.models.some((m) => m.name.startsWith(MODEL))) break; await sleep(1000); }
  out.memAfterUnloadGb = +memAvailGb().toFixed(1);
  if (memAvailGb() < 17) throw new Error(`only ${memAvailGb().toFixed(1)} GB free after unloading - not starting a second copy`);

  // 2. Vulkan llama-server
  const t0 = Date.now();
  const srv = spawn(BIN, ['-m', GGUF, '--port', String(PORT), '-c', '4096', '-ngl', '99', '-t', '6', '-np', '1', '--no-webui'], { cwd: path.dirname(BIN), env: { ...process.env, LD_LIBRARY_PATH: path.dirname(BIN) }, stdio: ['ignore', 'pipe', 'pipe'] });
  let log = ''; srv.stdout.on('data', (d) => { log += d; }); srv.stderr.on('data', (d) => { log += d; });
  try {
    for (;;) {
      if (srv.exitCode != null) throw new Error('vulkan server exited:\n' + log.slice(-1500));
      const ok = await fetch(`http://127.0.0.1:${PORT}/health`).then((r) => r.status === 200, () => false);
      if (ok) break;
      if (Date.now() - t0 > 240000) throw new Error('vulkan server not ready after 240 s');
      await sleep(1000);
    }
    out.vulkan.loadSeconds = Math.round((Date.now() - t0) / 1000);
    out.memVulkanLoadedGb = +memAvailGb().toFixed(1);
    for (const n of sizes) {
      const j = await post(`http://127.0.0.1:${PORT}/completion`, { prompt: prompt(n, 'v' + n), n_predict: 128, temperature: 0, cache_prompt: false });
      out.vulkan[n] = { promptTokens: j.timings.prompt_n, promptTps: +j.timings.prompt_per_second.toFixed(1), decodeTps: +j.timings.predicted_per_second.toFixed(1) };
      console.log('vulkan', n, JSON.stringify(out.vulkan[n]));
    }
  } finally {
    try { srv.kill('SIGTERM'); } catch (_) { /* gone */ }
    for (let k = 0; k < 20 && srv.exitCode == null; k++) await sleep(500);
    if (srv.exitCode == null) try { srv.kill('SIGKILL'); } catch (_) { /* gone */ }
  }
  if (/DeviceLost|ErrorDeviceLost/i.test(log)) out.vulkan.deviceLost = true;

  // 3. Ollama CPU, same sizes, fresh prompts
  const t1 = Date.now();
  await post(OLLAMA + '/api/generate', { model: MODEL, prompt: 'hi', raw: true, stream: false, options: { num_predict: 1, num_ctx: 16384 } });
  out.ollama.loadSeconds = Math.round((Date.now() - t1) / 1000);
  for (const n of sizes) {
    const j = await post(OLLAMA + '/api/generate', { model: MODEL, prompt: prompt(n, 'o' + n), raw: true, stream: false, options: { num_predict: 128, temperature: 0, num_ctx: 16384, num_thread: 6 } });
    out.ollama[n] = { promptTokens: j.prompt_eval_count, promptTps: +(j.prompt_eval_count / (j.prompt_eval_duration / 1e9)).toFixed(1), decodeTps: +(j.eval_count / (j.eval_duration / 1e9)).toFixed(1) };
    console.log('ollama', n, JSON.stringify(out.ollama[n]));
  }
  console.log(JSON.stringify(out, null, 1));
})().catch((e) => { console.error('FAILED: ' + e.message); process.exit(1); });
