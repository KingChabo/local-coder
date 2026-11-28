'use strict';
const { execFile } = require('child_process');
const fs = require('fs');
const path = require('path');

function createGit(getRoot) {
  function run(args, { allowCodes = [0], input } = {}) {
    const cwd = getRoot();
    if (!cwd) return Promise.reject(new Error('No project is open'));
    return new Promise((resolve, reject) => {
      const child = execFile('git', args, { cwd, maxBuffer: 32 * 1024 * 1024, env: { ...process.env, LC_ALL: 'C', GIT_TERMINAL_PROMPT: '0' } }, (err, stdout, stderr) => {
        if (err && !allowCodes.includes(err.code)) {
          const msg = (stderr || '').trim() || err.message;
          return reject(new Error(msg));
        }
        resolve({ stdout, stderr, code: err ? err.code : 0 });
      });
      if (input != null) child.stdin.end(input);
    });
  }

  async function isRepo() {
    try {
      const r = await run(['rev-parse', '--is-inside-work-tree']);
      return r.stdout.trim() === 'true';
    } catch { return false; }
  }

  async function status() {
    if (!(await isRepo())) return { notRepo: true };
    const { stdout } = await run(['status', '--porcelain=v1', '-b', '-z', '--untracked-files=all']);
    const parts = stdout.split('\0');
    let branch = '';
    const files = [];
    for (let i = 0; i < parts.length; i++) {
      const line = parts[i];
      if (!line) continue;
      if (line.startsWith('## ')) {
        let b = line.slice(3);
        if (b.startsWith('No commits yet on ')) b = b.slice('No commits yet on '.length);
        else if (b.startsWith('Initial commit on ')) b = b.slice('Initial commit on '.length);
        branch = b.split('...')[0].replace(/ \[.*\]$/, '');
        continue;
      }
      const index = line[0];
      const work = line[1];
      const p = line.slice(3);
      if (index === 'R' || index === 'C') i++; // next entry is the original path
      files.push({ path: p, index: index === ' ' ? '' : index, work: work === ' ' ? '' : work });
    }
    return { branch, files };
  }

  async function hasCommits() {
    try { await run(['rev-parse', '--verify', 'HEAD']); return true; } catch { return false; }
  }

  function isUntracked(rel) {
    return run(['ls-files', '--error-unmatch', '--', rel], { allowCodes: [0, 1] }).then(r => r.code !== 0);
  }

  async function diff(rel) {
    if (!(await isRepo())) throw new Error('Not a git repository');
    const commits = await hasCommits();
    const base = commits ? ['diff', '--no-color', 'HEAD'] : ['diff', '--no-color', '--cached'];
    if (rel) {
      let out = (await run([...base, '--', rel])).stdout;
      if (!out && (await isUntracked(rel))) out = await untrackedDiff(rel);
      return out;
    }
    let out = (await run(base)).stdout;
    const others = (await run(['ls-files', '--others', '--exclude-standard', '-z'])).stdout.split('\0').filter(Boolean);
    for (const f of others) out += await untrackedDiff(f);
    return out;
  }

  // Show an untracked file as an added file (git diff --no-index exits 1 when files differ).
  async function untrackedDiff(rel) {
    const abs = path.join(getRoot(), rel);
    try { if (!fs.statSync(abs).isFile()) return ''; } catch { return ''; }
    const r = await run(['diff', '--no-color', '--no-index', '--', '/dev/null', rel], { allowCodes: [0, 1] });
    return r.stdout;
  }

  async function stage(rel) {
    await run(rel ? ['add', '--', rel] : ['add', '-A']);
  }

  async function unstage(rel) {
    if (await hasCommits()) await run(['reset', '-q', 'HEAD', '--', ...(rel ? [rel] : [])]);
    else await run(['rm', '--cached', '-r', '-q', '--', ...(rel ? [rel] : ['.'])]);
  }

  async function commit(message) {
    if (!message || !String(message).trim()) throw new Error('Commit message is empty');
    const r = await run(['commit', '-m', String(message)]);
    return (r.stdout + r.stderr).trim();
  }

  return { status, diff, stage, unstage, commit, isRepo };
}

module.exports = { createGit };
