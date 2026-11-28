// Small line diff (prefix/suffix trim + Myers). Global: LineDiff.
(function (g) {
  const MAX_D = 1500;

  function splitLines(t) { return t === '' ? [] : t.split('\n'); }

  function myers(A, B) {
    const N = A.length, M = B.length;
    if (!N) return B.map(() => '+');
    if (!M) return A.map(() => '-');
    const max = Math.min(N + M, MAX_D), off = max + 1;
    const V = new Int32Array(2 * max + 3);
    const trace = [];
    let found = -1;
    for (let d = 0; d <= max && found < 0; d++) {
      for (let k = -d; k <= d; k += 2) {
        let x;
        if (k === -d || (k !== d && V[off + k - 1] < V[off + k + 1])) x = V[off + k + 1];
        else x = V[off + k - 1] + 1;
        let y = x - k;
        while (x < N && y < M && A[x] === B[y]) { x++; y++; }
        V[off + k] = x;
        if (x >= N && y >= M) { found = d; break; }
      }
      trace.push(V.slice());
    }
    if (found < 0) { // too different: replace everything
      return A.map(() => '-').concat(B.map(() => '+'));
    }
    const ops = [];
    let x = N, y = M;
    for (let d = found; d > 0; d--) {
      const Vp = trace[d - 1], k = x - y;
      let pk;
      if (k === -d || (k !== d && Vp[off + k - 1] < Vp[off + k + 1])) pk = k + 1; else pk = k - 1;
      const px = Vp[off + pk], py = px - pk;
      while (x > px && y > py) { ops.push('='); x--; y--; }
      if (x === px) ops.push('+'); else ops.push('-');
      x = px; y = py;
    }
    while (x > 0 && y > 0) { ops.push('='); x--; y--; }
    return ops.reverse();
  }

  // ops over full arrays: array of '=','+','-'
  function fullOps(a, b) {
    const n = a.length, m = b.length;
    let s = 0;
    while (s < n && s < m && a[s] === b[s]) s++;
    let e = 0;
    while (e < n - s && e < m - s && a[n - 1 - e] === b[m - 1 - e]) e++;
    const mid = myers(a.slice(s, n - e), b.slice(s, m - e));
    const ops = [];
    for (let i = 0; i < s; i++) ops.push('=');
    for (const o of mid) ops.push(o);
    for (let i = 0; i < e; i++) ops.push('=');
    return ops;
  }

  // diff(oldText,newText) -> { added:[{start,end}] (1-based new lines), removed:[{after, lines}], addedCount, removedCount, newLineCount }
  function diff(oldText, newText) {
    const a = splitLines(oldText), b = splitLines(newText);
    const ops = fullOps(a, b);
    const added = [], removed = [];
    let ai = 0, bi = 0, addedCount = 0, removedCount = 0;
    let curAdd = null, curRem = null;
    for (const o of ops) {
      if (o === '=') { ai++; bi++; curAdd = null; curRem = null; }
      else if (o === '+') {
        bi++; addedCount++;
        if (curAdd && curAdd.end === bi - 1) curAdd.end = bi; else { curAdd = { start: bi, end: bi }; added.push(curAdd); }
      } else {
        ai++; removedCount++;
        if (curRem && curRem.after === bi) curRem.lines.push(a[ai - 1]);
        else { curRem = { after: bi, lines: [a[ai - 1]] }; removed.push(curRem); }
      }
    }
    return { added, removed, addedCount, removedCount, newLineCount: b.length };
  }

  // unified-style hunks like jsdiff structuredPatch (used by mock + git diff tab)
  function hunks(oldText, newText, ctx) {
    ctx = ctx == null ? 3 : ctx;
    const a = splitLines(oldText), b = splitLines(newText);
    const ops = fullOps(a, b);
    // annotate
    const items = []; let ai = 0, bi = 0;
    for (const o of ops) {
      if (o === '=') { items.push({ o, t: a[ai], ai: ai + 1, bi: bi + 1 }); ai++; bi++; }
      else if (o === '+') { items.push({ o, t: b[bi], ai: ai + 1, bi: bi + 1 }); bi++; }
      else { items.push({ o, t: a[ai], ai: ai + 1, bi: bi + 1 }); ai++; }
    }
    const out = [];
    let i = 0;
    while (i < items.length) {
      while (i < items.length && items[i].o === '=') i++;
      if (i >= items.length) break;
      let start = Math.max(0, i - ctx), end = i, lastChange = i;
      while (end < items.length) {
        if (items[end].o !== '=') lastChange = end;
        if (end - lastChange > ctx * 2) break;
        end++;
      }
      end = Math.min(items.length, lastChange + ctx + 1);
      const lines = []; let oldLines = 0, newLines = 0;
      for (let j = start; j < end; j++) {
        const it = items[j];
        if (it.o === '=') { lines.push(' ' + it.t); oldLines++; newLines++; }
        else if (it.o === '+') { lines.push('+' + it.t); newLines++; }
        else { lines.push('-' + it.t); oldLines++; }
      }
      const f = items[start];
      const oldStart = oldLines ? f.ai : f.ai - 1, newStart = newLines ? f.bi : f.bi - 1;
      out.push({ id: oldStart + ':' + newStart, oldStart, oldLines, newStart, newLines, lines });
      i = end;
    }
    return out;
  }

  // Convert backend hunks ('+x','-y',' z') to the same shape as diff()
  function fromHunks(hs) {
    const added = [], removed = [], bars = [];
    let addedCount = 0, removedCount = 0;
    for (const h of hs) {
      let nl = h.newLines ? h.newStart - 1 : h.newStart; // new lines passed before first line of hunk
      let curAdd = null, curRem = null, first = true;
      for (const ln of h.lines) {
        const c = ln[0], t = ln.slice(1);
        if (c === ' ') { nl++; curAdd = null; curRem = null; continue; }
        if (first) { bars.push({ after: nl, hunk: h }); first = false; }
        if (c === '+') {
          nl++; addedCount++;
          if (curAdd && curAdd.end === nl - 1) curAdd.end = nl; else { curAdd = { start: nl, end: nl, hunkId: h.id }; added.push(curAdd); }
        } else if (c === '-') {
          removedCount++;
          if (curRem && curRem.after === nl) curRem.lines.push(t); else { curRem = { after: nl, lines: [t], hunkId: h.id }; removed.push(curRem); }
        }
      }
    }
    return { added, removed, bars, addedCount, removedCount };
  }

  g.LineDiff = { diff, hunks, fromHunks, splitLines };
})(typeof window !== 'undefined' ? window : globalThis);
