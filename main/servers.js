'use strict';
// llama-server process manager (llamacpp backend only).
const { spawn } = require('child_process');
const crypto = require('crypto');
const fs = require('fs');
const path = require('path');
const settingsMod = require('./settings');

const CHAT_PORT = 18091;
const FIM_PORT = 18092;
const LOG_MAX = 4096;
const HEALTH_TIMEOUT_MS = 180000;

const procs = {}; // name -> { child, hash, state, log, error }

function binaryFor(variant) {
  const root = path.join(settingsMod.APP_DIR, 'bin', variant === 'vulkan' ? 'vulkan' : 'cpu');
  let dir = null;
  try {
    const sub = fs.readdirSync(root).filter((d) => d.startsWith('llama-')).sort().pop();
    if (sub) dir = path.join(root, sub);
  } catch (_) { /* handled below */ }
  if (!dir || !fs.existsSync(path.join(dir, 'llama-server'))) {
    throw new Error('llama-server binary not found under ' + root);
  }
  return { dir, bin: path.join(dir, 'llama-server') };
}

function buildArgs(kind, s) {
  const vulkan = s.llamacppVariant === 'vulkan';
  const ngl = vulkan ? ['-ngl', String(s.gpuLayers || 0)] : [];
  if (kind === 'chat') {
    const model = settingsMod.resolveModelPath(s.chatModel);
    const args = ['-m', model, '--host', '127.0.0.1', '--port', String(CHAT_PORT),
      '-c', String(s.contextSize), '-t', String(s.threads),
      '-ctk', s.kvCacheType, '-ctv', s.kvCacheType, '-fa', 'on', '--jinja', '-np', '1'];
    if (s.draftModel) {
      args.push('-md', settingsMod.resolveModelPath(s.draftModel), '--spec-draft-n-max', '16', '--spec-draft-n-min', '1');
      if (vulkan) args.push('-ngld', String(s.gpuLayers || 0));
    }
    return args.concat(ngl);
  }
  const model = settingsMod.resolveModelPath(s.fimModel);
  return ['-m', model, '--host', '127.0.0.1', '--port', String(FIM_PORT),
    '-c', '4096', '-t', String(s.threads), '-np', '1'].concat(ngl);
}

function hashOf(kind, s) {
  return crypto.createHash('sha1').update(JSON.stringify([s.llamacppVariant, buildArgs(kind, s)])).digest('hex');
}

function appendLog(p, chunk) {
  p.log = (p.log + chunk.toString()).slice(-LOG_MAX);
}

function stopOne(name) {
  const p = procs[name];
  if (!p) return Promise.resolve();
  delete procs[name];
  const child = p.child;
  if (!child || child.exitCode !== null || child.signalCode) return Promise.resolve();
  return new Promise((resolve) => {
    const t = setTimeout(() => { try { child.kill('SIGKILL'); } catch (_) {} }, 3000);
    child.once('exit', () => { clearTimeout(t); resolve(); });
    try { child.kill('SIGTERM'); } catch (_) { clearTimeout(t); resolve(); }
  });
}

function portBusy(port) {
  return new Promise((resolve) => {
    const sock = require('net').connect({ host: '127.0.0.1', port });
    sock.once('connect', () => { sock.destroy(); resolve(true); });
    sock.once('error', () => resolve(false));
    sock.setTimeout(1000, () => { sock.destroy(); resolve(false); });
  });
}

async function waitHealthy(name, port, p) {
  const start = Date.now();
  while (Date.now() - start < HEALTH_TIMEOUT_MS) {
    if (p.state === 'error') throw new Error(p.error);
    try {
      const r = await fetch('http://127.0.0.1:' + port + '/health', { signal: AbortSignal.timeout(2000) });
      if (r.status === 200) {
        // Make sure it is really our llama-server answering (another app may own the port).
        const body = await r.json().catch(() => null);
        if (body && body.status === 'ok') { p.state = 'ready'; return; }
      }
    } catch (_) { /* not up yet */ }
    await new Promise((r) => setTimeout(r, 500));
  }
  p.state = 'error';
  p.error = name + ' server did not become healthy within ' + HEALTH_TIMEOUT_MS / 1000 + ' s';
  throw new Error(p.error);
}

async function startOne(name, port, s) {
  const hash = hashOf(name, s);
  const cur = procs[name];
  if (cur && cur.hash === hash && cur.state !== 'error' && cur.child.exitCode === null) {
    if (cur.ready) return cur.ready;
    return;
  }
  await stopOne(name);
  const modelKey = name === 'chat' ? s.chatModel : s.fimModel;
  const modelPath = settingsMod.resolveModelPath(modelKey);
  if (!modelKey || !/\.gguf$/i.test(modelKey)) {
    throw new Error('llamacpp backend needs a .gguf path as ' + name + ' model, got "' + modelKey + '"');
  }
  if (!fs.existsSync(modelPath)) throw new Error('GGUF file not found: ' + modelPath);
  if (await portBusy(port)) {
    throw new Error('Port ' + port + ' is already used by another program; llama-server (' + name + ') cannot start. Stop that program or change the port in main/servers.js.');
  }
  const { dir, bin } = binaryFor(s.llamacppVariant);
  const args = buildArgs(name, s);
  const env = Object.assign({}, process.env, {
    LD_LIBRARY_PATH: dir + (process.env.LD_LIBRARY_PATH ? ':' + process.env.LD_LIBRARY_PATH : ''),
  });
  const child = spawn(bin, args, { cwd: dir, env, detached: false, stdio: ['ignore', 'pipe', 'pipe'] });
  const p = { child, hash, state: 'starting', log: '', error: '' };
  procs[name] = p;
  child.stdout.on('data', (d) => appendLog(p, d));
  child.stderr.on('data', (d) => appendLog(p, d));
  child.on('error', (e) => { p.state = 'error'; p.error = 'failed to spawn llama-server: ' + e.message; });
  child.on('exit', (code, sig) => {
    if (procs[name] === p && p.state !== 'ready') {
      p.state = 'error';
      p.error = name + ' llama-server exited (' + (sig || 'code ' + code) + ') before becoming ready:\n' + p.log.slice(-800);
    } else if (procs[name] === p) {
      p.state = 'error';
      p.error = name + ' llama-server exited unexpectedly (' + (sig || 'code ' + code) + ')';
    }
  });
  p.ready = waitHealthy(name, port, p);
  p.ready.catch(() => {});
  return p.ready;
}

// Starts/restarts chat (:18091) and fim (:18092) servers if relevant settings changed.
async function ensureRunning(settings) {
  const s = Object.assign({}, settingsMod.get(), settings || {});
  // Sequential start: avoids both models loading at once on a CPU-bound machine.
  await startOne('chat', CHAT_PORT, s);
  await startOne('fim', FIM_PORT, s);
}

function stopAll() {
  for (const name of Object.keys(procs)) {
    const p = procs[name];
    delete procs[name];
    try { p.child.kill('SIGTERM'); } catch (_) {}
    setTimeout(() => { try { if (p.child.exitCode === null) p.child.kill('SIGKILL'); } catch (_) {} }, 3000).unref();
  }
}

function status() {
  const st = (n) => (procs[n] ? procs[n].state : 'stopped');
  const log = ['chat', 'fim'].filter((n) => procs[n]).map((n) => '[' + n + ']\n' + procs[n].log).join('\n').slice(-LOG_MAX);
  const errors = ['chat', 'fim'].filter((n) => procs[n] && procs[n].error).map((n) => procs[n].error);
  return { chat: st('chat'), fim: st('fim'), log, error: errors.join('\n') };
}

process.on('exit', () => {
  for (const name of Object.keys(procs)) { try { procs[name].child.kill('SIGKILL'); } catch (_) {} }
});

module.exports = { ensureRunning, stopAll, status, buildArgs, CHAT_PORT, FIM_PORT };
