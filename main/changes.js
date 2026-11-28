'use strict';
// Change tracker: baselines per touched file, hunks, accept/reject (file/hunk/all), checkpoints.
// State is in memory only. Files are read/written directly with node:fs (the `fsops` argument is kept
// for contract compatibility but not needed).
const fs = require('fs');
const path = require('path');
const Diff = require('diff');
const { resolvePath, IGNORED_DIRS } = require('./tools');

const SNAP_MAX_FILES = 4000;
const SNAP_MAX_FILE_BYTES = 512 * 1024;
const SNAP_MAX_TOTAL_BYTES = 40 * 1024 * 1024;

function splitKeep(text) {
  return text.match(/[^\n]*\n|[^\n]+$/g) || [];
}

class ChangeTracker {
  constructor(rootGetter, fsops) {
    this._rootGetter = typeof rootGetter === 'function' ? rootGetter : () => rootGetter;
    this.fsops = fsops || null;
    this.baselines = new Map(); // rel -> string | null (null = file did not exist)
    this._cps = [];             // [{ id, label, time, files: Map(rel -> string|null) }]
    this._cpSeq = 0;
    this._current = null;
    this._root = null;
  }

  _rootDir() {
    const r = this._rootGetter();
    if (this._root && r !== this._root) { // project switched: forget everything
      this.baselines.clear(); this._cps = []; this._current = null;
    }
    this._root = r;
    if (!r) throw new Error('No project is open.');
    return r;
  }

  _abs(rel) { return resolvePath(this._rootDir(), rel); }

  _read(rel) {
    const { abs } = this._abs(rel);
    try { return fs.readFileSync(abs, 'utf8'); } catch (e) { if (e.code === 'ENOENT' || e.code === 'EISDIR') return null; throw e; }
  }

  _write(rel, content) {
    const { abs } = this._abs(rel);
    fs.mkdirSync(path.dirname(abs), { recursive: true });
    fs.writeFileSync(abs, content);
  }

  _remove(rel) {
    const { abs } = this._abs(rel);
    try { fs.unlinkSync(abs); } catch (e) { if (e.code !== 'ENOENT') throw e; }
    // prune empty parent dirs up to the root
    const root = this._rootDir();
    let dir = path.dirname(abs);
    while (dir !== root && dir.startsWith(root + path.sep)) {
      try { fs.rmdirSync(dir); } catch (_) { break; }
      dir = path.dirname(dir);
    }
  }

  // ------------------------------------------------------------ checkpoints & writes

  beginCheckpoint(label) {
    const id = `cp-${++this._cpSeq}`;
    this._current = { id, label: String(label || id), time: Date.now(), files: new Map() };
    this._cps.push(this._current);
    return id;
  }

  /** Snapshot baseline (first touch) + checkpoint pre-image, then write the file. */
  recordWrite(relPath, newContent) {
    const { rel } = this._abs(relPath);
    const cur = this._read(rel);
    if (!this.baselines.has(rel)) this.baselines.set(rel, cur);
    if (this._current && !this._current.files.has(rel)) this._current.files.set(rel, cur);
    this._write(rel, newContent);
  }

  /** Remember the text content of every project file (bounded). Used around shell commands, which can mv/rm/overwrite files. */
  snapshotProject() {
    const root = this._rootDir();
    const snap = { names: new Set(), text: new Map() };
    let total = 0;
    const walk = (dir) => {
      let ents;
      try { ents = fs.readdirSync(dir, { withFileTypes: true }); } catch (_) { return; }
      for (const e of ents) {
        if (snap.names.size >= SNAP_MAX_FILES) return;
        const abs = path.join(dir, e.name);
        if (e.isDirectory()) { if (!IGNORED_DIRS.has(e.name)) walk(abs); continue; }
        if (!e.isFile()) continue;
        const rel = path.relative(root, abs).split(path.sep).join('/');
        snap.names.add(rel);
        try {
          const st = fs.statSync(abs);
          if (st.size > SNAP_MAX_FILE_BYTES || total + st.size > SNAP_MAX_TOTAL_BYTES) continue;
          const buf = fs.readFileSync(abs);
          if (buf.includes(0)) continue; // binary: not tracked
          total += buf.length;
          snap.text.set(rel, buf.toString('utf8'));
        } catch (_) { /* unreadable */ }
      }
    };
    walk(root);
    return snap;
  }

  /** Compare against a snapshotProject() taken before a shell command; register deleted/changed/new files so they show up in
   *  the change list and can be restored. Returns the list of affected paths. */
  recordExternalChanges(snap) {
    const after = this.snapshotProject();
    const touched = [];
    const note = (rel, pre) => {
      if (!this.baselines.has(rel)) this.baselines.set(rel, pre);
      if (this._current && !this._current.files.has(rel)) this._current.files.set(rel, pre);
      touched.push(rel);
    };
    for (const [rel, pre] of snap.text) {
      if (!after.names.has(rel)) note(rel, pre);
      else if (after.text.has(rel) && after.text.get(rel) !== pre) note(rel, pre);
    }
    for (const rel of after.names) if (!snap.names.has(rel)) note(rel, null);
    return touched;
  }

  checkpoints() {
    return this._cps
      .filter((c) => c.files.size > 0)
      .map((c) => ({ id: c.id, label: c.label, time: c.time, files: [...c.files.keys()] }));
  }

  /** Restore every file to its pre-image at checkpoint `id`; that checkpoint and all later ones are dropped. */
  restoreCheckpoint(id) {
    const idx = this._cps.findIndex((c) => c.id === id);
    if (idx < 0) throw new Error(`Unknown checkpoint: ${id}`);
    for (let i = this._cps.length - 1; i >= idx; i--) {
      for (const [rel, pre] of this._cps[i].files) {
        if (pre === null) this._remove(rel); else this._write(rel, pre);
      }
    }
    this._cps = this._cps.slice(0, idx);
    this._current = null;
    this._prune();
  }

  // ------------------------------------------------------------ listing

  _prune() {
    for (const [rel, base] of [...this.baselines]) {
      if (base === this._read(rel)) this.baselines.delete(rel);
    }
  }

  _patch(rel) {
    const base = this.baselines.get(rel);
    const cur = this._read(rel);
    const oldText = base === null || base === undefined ? '' : base;
    const newText = cur === null ? '' : cur;
    const sp = Diff.structuredPatch(rel, rel, oldText, newText, '', '', { context: 3 });
    return { base, cur, oldText, newText, hunks: sp.hunks };
  }

  list() {
    const out = [];
    for (const rel of [...this.baselines.keys()]) {
      const base = this.baselines.get(rel);
      const cur = this._read(rel);
      if (base === cur) { this.baselines.delete(rel); continue; }
      const { hunks } = this._patch(rel);
      let added = 0;
      let removed = 0;
      const hs = hunks.map((h) => {
        const lines = h.lines.filter((l) => !l.startsWith('\\'));
        for (const l of lines) { if (l[0] === '+') added++; else if (l[0] === '-') removed++; }
        return { id: `${h.oldStart}:${h.newStart}`, oldStart: h.oldStart, oldLines: h.oldLines, newStart: h.newStart, newLines: h.newLines, lines };
      });
      out.push({ path: rel, added, removed, isNew: base === null, deleted: cur === null, hunks: hs });
    }
    return out.sort((a, b) => a.path.localeCompare(b.path));
  }

  // ------------------------------------------------------------ hunk math

  /** Apply only the hunks selected by `pick(hunk)` to oldText, taking replacement lines from newText. */
  static _applySubset(oldText, newText, hunks, pick) {
    const o = splitKeep(oldText);
    const n = splitKeep(newText);
    const out = [];
    let pos = 0;
    for (const h of hunks) {
      const oStart = h.oldLines === 0 ? h.oldStart : h.oldStart - 1;
      const nStart = h.newLines === 0 ? h.newStart : h.newStart - 1;
      out.push(...o.slice(pos, oStart));
      if (pick(h)) out.push(...n.slice(nStart, nStart + h.newLines));
      else out.push(...o.slice(oStart, oStart + h.oldLines));
      pos = oStart + h.oldLines;
    }
    out.push(...o.slice(pos));
    return out.join('');
  }

  _hid(h) { return `${h.oldStart}:${h.newStart}`; }

  // ------------------------------------------------------------ accept / reject

  acceptFile(rel) {
    ({ rel } = this._abs(rel));
    this.baselines.delete(rel);
  }

  rejectFile(rel) {
    ({ rel } = this._abs(rel));
    if (!this.baselines.has(rel)) return;
    const base = this.baselines.get(rel);
    if (base === null) this._remove(rel); else this._write(rel, base);
    this.baselines.delete(rel);
  }

  acceptHunk(rel, hunkId) {
    ({ rel } = this._abs(rel));
    if (!this.baselines.has(rel)) return;
    const p = this._patch(rel);
    if (!p.hunks.some((h) => this._hid(h) === hunkId)) throw new Error(`Unknown hunk ${hunkId} in ${rel}`);
    const nb = ChangeTracker._applySubset(p.oldText, p.newText, p.hunks, (h) => this._hid(h) === hunkId);
    if (nb === p.newText) this.baselines.delete(rel);
    else this.baselines.set(rel, nb);
  }

  rejectHunk(rel, hunkId) {
    ({ rel } = this._abs(rel));
    if (!this.baselines.has(rel)) return;
    const p = this._patch(rel);
    if (!p.hunks.some((h) => this._hid(h) === hunkId)) throw new Error(`Unknown hunk ${hunkId} in ${rel}`);
    const result = ChangeTracker._applySubset(p.oldText, p.newText, p.hunks, (h) => this._hid(h) !== hunkId);
    if (p.base === null && result === '') { this._remove(rel); this.baselines.delete(rel); return; }
    this._write(rel, result);
    if (result === p.base) this.baselines.delete(rel);
  }

  acceptAll() { this.baselines.clear(); }

  rejectAll() { for (const rel of [...this.baselines.keys()]) this.rejectFile(rel); }

  /** Forget everything (e.g. project switch). */
  clear() { this.baselines.clear(); this._cps = []; this._current = null; }
}

module.exports = { ChangeTracker };
