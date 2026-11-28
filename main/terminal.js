'use strict';
const path = require('path');

const BACKLOG_MAX = 256 * 1024;

function createTerminals({ send, getRoot }) {
  const pty = require('node-pty');
  const terms = new Map();
  const backlogs = new Map(); // id -> string (output of spawned/run terminals, so a late-opening tab still sees it)
  let nextId = 1;

  /** Group-wide signal: node-pty makes the child a session leader, so pid == pgid and -pid reaches its children. */
  function signalGroup(p, sig) {
    try { process.kill(-p.pid, sig); return true; } catch (_) { /* group gone */ }
    try { process.kill(p.pid, sig); return true; } catch (_) { return false; }
  }

  function attach(id, p, onExit) {
    terms.set(id, p);
    p.onData((d) => {
      if (backlogs.has(id)) {
        let b = backlogs.get(id) + d;
        if (b.length > BACKLOG_MAX) b = b.slice(-BACKLOG_MAX);
        backlogs.set(id, b);
      }
      send('term:data', id, d);
    });
    p.onExit(({ exitCode, signal }) => {
      terms.delete(id);
      // a signalled process has no exit code: report the shell convention 128+signal
      const code = exitCode === 0 && signal ? 128 + signal : exitCode;
      if (onExit) { try { onExit(code); } catch (_) { /* listener errors must not break cleanup */ } }
      send('term:exit', id, code);
    });
  }

  function create({ cols = 80, rows = 24, cwd } = {}) {
    const shell = process.env.SHELL || 'bash';
    const dir = cwd || (getRoot && getRoot()) || process.env.HOME;
    const id = nextId++;
    const p = pty.spawn(shell, ['-l'], {
      name: 'xterm-256color',
      cols: Math.max(2, cols | 0),
      rows: Math.max(1, rows | 0),
      cwd: path.resolve(dir),
      env: { ...process.env, TERM: 'xterm-256color', COLORTERM: 'truecolor' },
    });
    attach(id, p, null);
    return id;
  }

  /**
   * Start an arbitrary program in a new pty terminal (used by the Run button).
   * onExit(code) runs BEFORE the renderer gets 'term:exit', so it can still write a final line into the terminal.
   */
  function spawn({ file, args = [], cwd, env, cols = 100, rows = 30, onExit } = {}) {
    const id = nextId++;
    const p = pty.spawn(file, args, {
      name: 'xterm-256color',
      cols: Math.max(2, cols | 0),
      rows: Math.max(1, rows | 0),
      cwd: path.resolve(cwd || (getRoot && getRoot()) || process.env.HOME),
      env: { ...(env || process.env), TERM: 'xterm-256color', COLORTERM: 'truecolor' },
    });
    backlogs.set(id, '');
    attach(id, p, onExit);
    return id;
  }

  /** Output so far of a spawned terminal ('' if unknown). */
  function backlog(id) { return backlogs.get(id) || ''; }

  function write(id, data) { const t = terms.get(id); if (t) t.write(data); }
  function resize(id, cols, rows) {
    const t = terms.get(id);
    if (t && cols > 0 && rows > 0) { try { t.resize(cols | 0, rows | 0); } catch { /* exited */ } }
  }

  /** Stop the whole process group: SIGTERM now, SIGKILL after 2 s if something survived. Terminal stays until the exit event. */
  function stop(id) {
    const t = terms.get(id);
    if (!t) return false;
    signalGroup(t, 'SIGTERM');
    const timer = setTimeout(() => { if (terms.get(id) === t) signalGroup(t, 'SIGKILL'); }, 2000);
    if (timer.unref) timer.unref();
    return true;
  }

  function kill(id) {
    backlogs.delete(id);
    const t = terms.get(id);
    if (t) {
      signalGroup(t, 'SIGKILL');
      terms.delete(id);
      try { t.kill(); } catch { /* already gone */ }
    }
  }
  function killAll() { for (const id of [...terms.keys()]) kill(id); }

  return { create, spawn, backlog, write, resize, stop, kill, killAll };
}

module.exports = { createTerminals };
