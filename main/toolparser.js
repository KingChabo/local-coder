'use strict';
// Incremental, tolerant parser for model output containing tool calls.
//
// Native format (Qwen3-Coder):
//   <tool_call>\n<function=NAME>\n<parameter=KEY>\nVALUE\n</parameter>\n</function>\n</tool_call>
// Also accepted: ```-fenced calls, JSON form {"name":..,"arguments":{..}}, bare <function=..> blocks,
// missing </parameter>/</function>/</tool_call> at the end of the stream.

const TC_OPEN = '<tool_call>';
const TC_CLOSE = '</tool_call>';
const FN_OPEN = '<function=';
const FN_CLOSE = '</function>';
const P_OPEN = '<parameter=';
const P_CLOSE = '</parameter>';
const NL_P_CLOSE = '\n' + P_CLOSE;

const PLAN_OPEN = '<plan>';
const PLAN_CLOSE = '</plan>';
const CHECK_LINE = /^(?:[-*+]\s*|\d+[.)]\s*)?\[\s*[xX]?\s*\]\s*\S/;

const FENCE_LINE = /^```[\w-]*[ \t]*$/;
const JSON_CALL_START = /^\{\s*"name"\s*:/;
const JSON_CALL_PARTIAL = /^\{\s*(?:"(?:n(?:a(?:m(?:e(?:"\s*)?)?)?)?)?)?$/;

/** Length of the longest suffix of `buf` that is a proper prefix of one of `markers`. */
function partialSuffixLen(buf, markers) {
  let best = 0;
  for (const m of markers) {
    const max = Math.min(buf.length, m.length - 1);
    for (let k = max; k > best; k--) {
      if (buf.endsWith(m.slice(0, k))) { best = k; break; }
    }
  }
  return best;
}

class ToolStreamParser {
  constructor(handlers = {}) {
    this.h = handlers;
    this.buf = '';
    this.state = 'text'; // text | call | func | param | json | closing | plan
    this.atLineStart = true;
    this.afterTool = false; // just finished a call: eat a closing ``` fence
    this.fenced = false;    // we dropped an opening ``` fence for the current call
    this.calls = [];
    this.text = '';
    this.cur = null;        // { name, params, truncated? }
    this.param = null;      // { name, raw, leadingDone }
    this.json = null;       // { pos, depth, inStr, esc }
    this.plan = null;       // latest parsed plan {steps, current}
    this.finished = false;
  }

  // ---- public ----
  push(chunk) {
    if (!chunk) return;
    this.buf += chunk;
    this._run(false);
  }

  end() {
    if (!this.finished) {
      this.finished = true;
      this._run(true);
      // finalize whatever is still open
      if (this.state === 'param') this._closeParam(true);
      if (this.cur) this._endTool(true);
    }
    return { calls: this.calls, text: this.text };
  }

  // ---- helpers ----
  _emitText(s) {
    if (s && s.includes(PLAN_CLOSE)) s = s.split(PLAN_CLOSE).join(''); // stray </plan> without an opening tag
    if (!s) return;
    this.text += s;
    this.atLineStart = s.endsWith('\n');
    if (this.h.onText) this.h.onText(s);
  }

  _startTool(name) {
    this.cur = { name, params: {} };
    if (this.h.onToolStart) this.h.onToolStart(name);
  }

  _endTool(truncated) {
    const c = this.cur;
    if (!c) return;
    this.cur = null;
    if (truncated) c.truncated = true;
    this.calls.push(c);
    if (this.h.onToolEnd) this.h.onToolEnd(c);
    this.afterTool = true;
    this.atLineStart = true;
  }

  _startParam(name) {
    this.param = { name, raw: '', leadingDone: false };
    if (this.h.onParamStart) this.h.onParamStart(this.cur.name, name);
  }

  _closeParam(atEnd) {
    const p = this.param;
    this.param = null;
    let v = p.raw;
    if (atEnd) {
      // stream ended without </parameter>: drop dangling closers the model did emit
      v = v.replace(/\s*<\/tool_call>\s*$/, '').replace(/\s*<\/function>\s*$/, '');
      // closers were possibly already emitted as deltas; nothing we can do about that
    }
    if (v.endsWith('\r\n')) v = v.slice(0, -2); else if (v.endsWith('\n')) v = v.slice(0, -1);
    this.cur.params[p.name] = v;
    if (this.h.onParamEnd) this.h.onParamEnd(this.cur.name, p.name, v);
    this.state = 'func';
  }

  // ---- state machine ----
  _run(final) {
    for (let guard = 0; guard < 100000; guard++) {
      let progressed;
      switch (this.state) {
        case 'text': progressed = this._stepText(final); break;
        case 'call': progressed = this._stepCall(final); break;
        case 'func': progressed = this._stepFunc(final); break;
        case 'param': progressed = this._stepParam(final); break;
        case 'json': progressed = this._stepJson(final); break;
        case 'closing': progressed = this._stepClosing(final); break;
        case 'plan': progressed = this._stepPlan(final); break;
        default: progressed = false;
      }
      if (!progressed) return;
    }
  }

  _stepText(final) {
    let buf = this.buf;
    if (!buf) return false;
    if (this.eatNl) { // swallow the line break right after </plan>
      const m = /^[ \t]*\r?\n/.exec(buf);
      if (m) { buf = buf.slice(m[0].length); this.buf = buf; this.eatNl = false; if (!buf) return false; }
      else if (/^[ \t]*\r?$/.test(buf) && !final) return false;
      else this.eatNl = false;
    }

    if (this.afterTool) {
      const t = buf.trimStart();
      if (!t) {
        if (final) this.buf = '';
        return false;
      }
      if (this.fenced && t.startsWith('```')) {
        const nl = t.indexOf('\n');
        const line = nl < 0 ? t : t.slice(0, nl);
        if (FENCE_LINE.test(line) && line.trim() === '```') {
          if (nl < 0 && !final) return false; // closing fence may still grow
          this.buf = nl < 0 ? '' : t.slice(nl + 1);
          this.afterTool = false;
          this.fenced = false;
          return true;
        }
      } else if (this.fenced && '```'.startsWith(t) && !final) {
        return false;
      }
      this.afterTool = false;
      this.fenced = false;
      buf = this.buf;
    }

    // Implicit plan: a turn that starts with a checklist ("[ ] step", "- [x] step") but forgot <plan>.
    if (!this.text.trim() && !this.calls.length) {
      const lead = buf.trimStart();
      if (CHECK_LINE.test(lead)) {
        this.buf = lead;
        this.state = 'plan';
        return true;
      }
      if (!final && lead.length && lead.length < 12 && /^(?:[-*+]\s*|\d+[.)]\s*)?(?:\[\s*[xX]?\s*\]?\s*)?$/.test(lead)) return false; // may become a checklist
    }
    const pi = buf.indexOf(PLAN_OPEN);
    const cand = [buf.indexOf(TC_OPEN), buf.indexOf(FN_OPEN)].filter((i) => i >= 0);
    if (pi >= 0 && (!cand.length || pi < Math.min(...cand))) {
      this._emitText(buf.slice(0, pi));
      this.buf = buf.slice(pi + PLAN_OPEN.length);
      this.state = 'plan';
      return true;
    }
    const m = cand.length ? Math.min(...cand) : -1;
    let f = -1;
    for (let p = buf.indexOf('```'); p >= 0; p = buf.indexOf('```', p + 1)) {
      if ((p === 0 && this.atLineStart) || (p > 0 && buf[p - 1] === '\n')) { f = p; break; }
    }

    if (m >= 0 && (f < 0 || m < f)) {
      this._emitText(buf.slice(0, m));
      if (buf.startsWith(TC_OPEN, m)) {
        this.buf = buf.slice(m + TC_OPEN.length);
        this.state = 'call';
      } else {
        this.buf = buf.slice(m); // bare <function=...>: handled by _stepCall
        this.state = 'call';
      }
      this.atLineStart = true;
      return true;
    }

    if (f >= 0) {
      const nl = buf.indexOf('\n', f);
      const line = nl < 0 ? buf.slice(f) : buf.slice(f, nl);
      if (!FENCE_LINE.test(line)) {
        // ordinary code fence with info text: plain
        const cut = nl < 0 ? buf.length : nl + 1;
        this._emitText(buf.slice(0, cut));
        this.buf = buf.slice(cut);
        return true;
      }
      if (nl < 0) {
        this._emitText(buf.slice(0, f));
        this.buf = buf.slice(f);
        if (final) { this._emitText(this.buf); this.buf = ''; }
        return false;
      }
      const rest = buf.slice(nl + 1);
      const t = rest.trimStart();
      let decision; // 'hold' | 'tool' | 'json' | 'plain'
      if (!t) decision = 'hold';
      else if (t.startsWith(TC_OPEN) || t.startsWith(FN_OPEN)) decision = 'tool';
      else if (TC_OPEN.startsWith(t) || FN_OPEN.startsWith(t)) decision = 'hold';
      else if (JSON_CALL_START.test(t)) decision = 'json';
      else if (JSON_CALL_PARTIAL.test(t)) decision = 'hold';
      else decision = 'plain';
      if (decision === 'hold' && final) decision = 'plain';
      if (decision === 'hold') {
        this._emitText(buf.slice(0, f));
        this.buf = buf.slice(f);
        return false;
      }
      if (decision === 'plain') {
        this._emitText(buf.slice(0, nl + 1));
        this.buf = rest;
        return true;
      }
      this._emitText(buf.slice(0, f));
      this.fenced = true;
      if (decision === 'tool') {
        this.buf = t;
        this.atLineStart = true;
        return true; // marker found on next iteration
      }
      this.buf = t;
      this.state = 'json';
      this.json = { pos: 0, depth: 0, inStr: false, esc: false };
      return true;
    }

    // no marker, no fence: emit everything except a possible partial marker / partial fence
    let hold = 0;
    if (!final) {
      hold = partialSuffixLen(buf, [TC_OPEN, FN_OPEN, PLAN_OPEN]);
      const lastNl = buf.lastIndexOf('\n');
      if (lastNl >= 0 || this.atLineStart) {
        const tail = buf.slice(lastNl + 1);
        if (tail === '`' || tail === '``') hold = Math.max(hold, tail.length);
      }
    }
    const emit = buf.slice(0, buf.length - hold);
    if (!emit) return false;
    this._emitText(emit);
    this.buf = buf.slice(emit.length);
    return false;
  }

  _stepPlan(final) {
    const buf = this.buf;
    let end = buf.indexOf(PLAN_CLOSE);
    let closeLen = PLAN_CLOSE.length;
    if (end < 0) {
      // tolerate a missing </plan>: a tool call (or the end of the stream) ends the plan
      const cand = [buf.indexOf(TC_OPEN), buf.indexOf(FN_OPEN)].filter((i) => i >= 0);
      if (cand.length) { end = Math.min(...cand); closeLen = 0; }
    }
    if (end < 0) {
      if (!final) return false;
      end = buf.length;
      closeLen = 0;
    }
    const plan = parsePlan(buf.slice(0, end));
    this.buf = buf.slice(end + closeLen);
    this.eatNl = closeLen > 0;
    this.state = 'text';
    this.atLineStart = true;
    if (plan) {
      this.plan = plan;
      if (this.h.onPlan) this.h.onPlan(plan);
    }
    return true;
  }

  _stepCall(final) {
    const t = this.buf.trimStart();
    if (!t) { if (final) this.buf = ''; return false; }
    if (t.startsWith(FN_OPEN)) {
      const gt = t.indexOf('>');
      if (gt < 0) {
        if (final) { this._emitText(t); this.buf = ''; this.state = 'text'; return false; }
        return false;
      }
      const name = t.slice(FN_OPEN.length, gt).trim().replace(/^["']|["']$/g, '');
      this.buf = t.slice(gt + 1);
      this._startTool(name);
      this.state = 'func';
      return true;
    }
    if (t.startsWith('{')) {
      this.buf = t;
      this.state = 'json';
      this.json = { pos: 0, depth: 0, inStr: false, esc: false };
      return true;
    }
    if (t.startsWith(TC_CLOSE)) { // empty call
      this.buf = t.slice(TC_CLOSE.length);
      this.state = 'text';
      return true;
    }
    if (!final && (FN_OPEN.startsWith(t) || TC_CLOSE.startsWith(t))) return false;
    // garbage after <tool_call>: give it back as text
    this._emitText(t);
    this.buf = '';
    this.state = 'text';
    return false;
  }

  _stepFunc(final) {
    const t = this.buf.trimStart();
    if (!t) { if (final) this.buf = ''; return false; }
    if (t.startsWith(P_OPEN)) {
      const gt = t.indexOf('>');
      if (gt < 0) return false;
      const name = t.slice(P_OPEN.length, gt).trim().replace(/^["']|["']$/g, '');
      this.buf = t.slice(gt + 1);
      this._startParam(name);
      this.state = 'param';
      return true;
    }
    // malformed opener seen from small models: "<parameter>content>" instead of "<parameter=content>"
    if (t.startsWith('<parameter>')) {
      const m = /^<parameter>\s*([A-Za-z_][\w-]*)\s*>/.exec(t);
      if (m) { this.buf = t.slice(m[0].length); this._startParam(m[1]); this.state = 'param'; return true; }
      if (!final && t.length < 60 && !t.includes('\n')) return false;
    }
    if (t.startsWith(FN_CLOSE)) {
      this.buf = t.slice(FN_CLOSE.length);
      this._endTool(false);
      this.state = 'closing';
      return true;
    }
    if (t.startsWith(TC_CLOSE)) { // </function> missing
      this.buf = t.slice(TC_CLOSE.length);
      this._endTool(false);
      this.state = 'text';
      return true;
    }
    if (t.startsWith(TC_OPEN)) { // previous call never closed
      this.buf = t.slice(TC_OPEN.length);
      this._endTool(true);
      this.state = 'call';
      return true;
    }
    if (t.startsWith(FN_OPEN)) {
      this.buf = t;
      this._endTool(true);
      this.state = 'call';
      return true;
    }
    if (!final && [P_OPEN, FN_CLOSE, TC_CLOSE, TC_OPEN, FN_OPEN].some((mk) => mk.startsWith(t))) return false;
    // stray text between params: skip to the next '<'
    const lt = t.indexOf('<', 1);
    this.buf = lt < 0 ? (t.startsWith('<') ? t.slice(1) : '') : t.slice(lt);
    return this.buf.length > 0;
  }

  _stepParam(final) {
    const p = this.param;
    let buf = this.buf;
    if (!p.leadingDone) {
      if (!buf) return false;
      if (buf === '\r' && !final) return false;
      if (buf.startsWith('\r\n')) buf = buf.slice(2);
      else if (buf.startsWith('\n')) buf = buf.slice(1);
      p.leadingDone = true;
      this.buf = buf;
      if (!buf) return false;
    }
    const idx = buf.indexOf(P_CLOSE);
    if (idx >= 0) {
      let before = buf.slice(0, idx);
      // the newline before </parameter> belongs to the format
      let emit = before;
      if (emit.endsWith('\r\n')) emit = emit.slice(0, -2);
      else if (emit.endsWith('\n')) emit = emit.slice(0, -1);
      // anything held earlier was not emitted; p.raw tracks what has been emitted as deltas
      const tailRaw = before; // raw (incl. trailing newline) not yet in p.raw
      if (emit && this.h.onParamDelta) this.h.onParamDelta(this.cur.name, p.name, emit);
      p.raw += tailRaw;
      this.buf = buf.slice(idx + P_CLOSE.length);
      this._closeParam(false);
      return true;
    }
    let hold = final ? 0 : Math.max(partialSuffixLen(buf, [P_CLOSE, NL_P_CLOSE]), 0);
    // a lone trailing "\r" could be the start of "\r\n</parameter>"
    if (!final && hold === 0 && buf.endsWith('\r')) hold = 1;
    const emit = buf.slice(0, buf.length - hold);
    if (!emit) return false;
    p.raw += emit;
    this.buf = buf.slice(emit.length);
    if (this.h.onParamDelta) this.h.onParamDelta(this.cur.name, p.name, emit);
    return false;
  }

  _stepJson(final) {
    const j = this.json;
    const buf = this.buf;
    for (; j.pos < buf.length; j.pos++) {
      const c = buf[j.pos];
      if (j.inStr) {
        if (j.esc) j.esc = false;
        else if (c === '\\') j.esc = true;
        else if (c === '"') j.inStr = false;
      } else if (c === '"') j.inStr = true;
      else if (c === '{') j.depth++;
      else if (c === '}') {
        j.depth--;
        if (j.depth === 0) {
          const src = buf.slice(0, j.pos + 1);
          this.buf = buf.slice(j.pos + 1);
          this.json = null;
          if (!this._emitJsonCall(src)) this._emitText(src);
          this.state = 'closing';
          return true;
        }
      }
    }
    if (final) {
      let src = buf;
      if (j.inStr) src += '"';
      src += '}'.repeat(Math.max(j.depth, 0));
      this.buf = '';
      this.json = null;
      if (!this._emitJsonCall(src, true)) this._emitText(buf);
      this.state = 'text';
    }
    return false;
  }

  _emitJsonCall(src, truncated) {
    let obj;
    try { obj = JSON.parse(src); } catch (_) { return false; }
    if (!obj || typeof obj !== 'object') return false;
    const fn = obj.function && typeof obj.function === 'object' ? obj.function : obj;
    const name = fn.name || obj.name;
    if (typeof name !== 'string' || !name) return false;
    let args = fn.arguments !== undefined ? fn.arguments : (fn.parameters !== undefined ? fn.parameters : obj.arguments);
    if (typeof args === 'string') { try { args = JSON.parse(args); } catch (_) { args = {}; } }
    if (!args || typeof args !== 'object') args = {};
    this._startTool(name);
    for (const [k, raw] of Object.entries(args)) {
      const v = typeof raw === 'string' ? raw : (raw === null || raw === undefined ? '' : (typeof raw === 'object' ? JSON.stringify(raw) : String(raw)));
      if (this.h.onParamStart) this.h.onParamStart(name, k);
      if (v && this.h.onParamDelta) this.h.onParamDelta(name, k, v);
      this.cur.params[k] = v;
      if (this.h.onParamEnd) this.h.onParamEnd(name, k, v);
    }
    this._endTool(!!truncated);
    return true;
  }

  _stepClosing(final) {
    const t = this.buf.trimStart();
    if (!t) { if (final) this.buf = ''; return false; }
    if (t.startsWith(TC_CLOSE)) {
      this.buf = t.slice(TC_CLOSE.length);
      this.state = 'text';
      return true;
    }
    if (!final && TC_CLOSE.startsWith(t)) return false;
    this.state = 'text';
    return true;
  }
}

/**
 * Parse the body of a <plan> block: lines like "- [ ] text", "* [x] text", "- [X] text", "1. [ ] text".
 * Returns { steps: [{text, done}], current } (current = index of the first open step, -1 when all are done)
 * or null when the body has no checklist line (never invent a plan).
 */
function parsePlan(body) {
  const steps = [];
  for (const line of String(body).split(/\r?\n/)) {
    const m = /^\s*(?:[-*+]|\d+[.)])?\s*\[\s*([xX]?)\s*\]\s*(.+?)\s*$/.exec(line);
    if (m) steps.push({ text: m[2], done: m[1].toLowerCase() === 'x' });
  }
  if (!steps.length) return null;
  return { steps, current: steps.findIndex((s) => !s.done) };
}

/** Convenience: parse a whole string. */
function parseAll(str) {
  const p = new ToolStreamParser({});
  p.push(str);
  return p.end();
}

/**
 * Streaming fix-up for a format drift seen with the local model (REAP-25B, trace 2026-11-28):
 *   [edit_file]                ->  <tool_call>\n<function=edit_file>
 *   [parameter=path]           ->  <parameter=path>   (and closes an unclosed previous parameter)
 *   </function>                ->  closes an unclosed parameter first
 *   <function/edit_file>, <function edit_file>, <function:edit_file>  ->  <function=edit_file>   (bench 2026-11-28: the
 *                                 drifted opening made the call invisible and the edit was silently lost)
 * Everything else passes through unchanged. Only complete lines that start with '[' or '<' are held back.
 */
const PARAM_NAMES = new Set(['path', 'content', 'old_str', 'new_str', 'command', 'query', 'start_line', 'end_line', 'glob', 'label', 'max_results', 'append', 'url', 'keys']);

class BracketNormalizer {
  constructor(tools) {
    this.tools = new Set(tools || []);
    this.line = '';      // held-back start of the current line
    this.hold = false;   // current line is being held (starts with [ or < inside a bracket call)
    this.atStart = true; // at the start of a line
    this.inCall = false;
    this.paramOpen = false;
    this.cur = null;        // parameter currently open
    this.given = new Set(); // parameters already given in this call
  }
  _line(l) {
    const t = l.replace(/\r?\n$/, '');
    const nl = l.endsWith('\n') ? '\n' : '';
    let m = /^(\s*)<function(?:\/|:|\s+)\s*(\w+)\s*>\s*$/.exec(t);
    if (m && this.tools.has(m[2])) { const pre = this.inCall && this.paramOpen ? '</parameter>\n' : ''; this.inCall = true; this.paramOpen = false; this.cur = null; this.given = new Set(); return `${pre}${m[1]}<function=${m[2]}>${nl}`; }
    if (/^\s*<function=\w+>\s*$/.test(t)) { this.inCall = true; this.paramOpen = false; this.cur = null; this.given = new Set(); return l; }
    m = /^\s*\[(\w+)\]\s*$/.exec(t);
    if (m && this.tools.has(m[1])) { const pre = this.inCall && this.paramOpen ? '</parameter>\n</function>\n</tool_call>\n' : ''; this.inCall = true; this.paramOpen = false; this.cur = null; this.given = new Set(); return `${pre}<tool_call>\n<function=${m[1]}>${nl}`; }
    if (!this.inCall) return l;
    // e2e 2026-11-28: "[path]" / "<path>" / "<path>x</path>" / "</path>" instead of <parameter=path> ... </parameter>
    m = /^\s*(?:\[(\w+)\]|<(\w+)>)\s*$/.exec(t);
    const pn = m && (m[1] || m[2]);
    if (pn && PARAM_NAMES.has(pn) && pn !== this.cur && !this.given.has(pn)) {
      const pre = this.paramOpen ? '</parameter>\n' : '';
      this.paramOpen = true; this.cur = pn; this.given.add(pn);
      return `${pre}<parameter=${pn}>${nl}`;
    }
    m = /^\s*<(\w+)>(.*)<\/(\w+)>\s*$/.exec(t);
    if (m && m[1] === m[3] && PARAM_NAMES.has(m[1]) && !this.given.has(m[1])) {
      const pre = this.paramOpen ? '</parameter>\n' : '';
      this.paramOpen = false; this.cur = null; this.given.add(m[1]);
      return `${pre}<parameter=${m[1]}>\n${m[2]}\n</parameter>${nl}`;
    }
    m = /^\s*<\/(\w+)>\s*$/.exec(t);
    if (m && this.paramOpen && m[1] === this.cur && m[1] !== 'parameter') { this.paramOpen = false; this.cur = null; return `</parameter>${nl}`; }
    m = /^\s*\[parameter=(\w+)\]\s*(.*)$/.exec(t);
    if (m) {
      const pre = this.paramOpen ? '</parameter>\n' : '';
      this.paramOpen = true;
      return `${pre}<parameter=${m[1]}>\n${m[2] ? m[2] + nl : ''}`;
    }
    if (/^\s*<\/parameter>\s*$/.test(t)) { this.paramOpen = false; this.cur = null; return l; }
    m = /^\s*<parameter=(\w+)>/.exec(t);
    if (m) { const pre = this.paramOpen ? '</parameter>\n' : ''; this.paramOpen = !/<\/parameter>\s*$/.test(t); this.cur = this.paramOpen ? m[1] : null; this.given.add(m[1]); return pre + l; }
    if (/^\s*<\/function>/.test(t)) { const pre = this.paramOpen ? '</parameter>\n' : ''; this.paramOpen = false; this.inCall = false; return pre + l; }
    if (/^\s*<tool_call>/.test(t)) { this.inCall = false; this.paramOpen = false; return l; }
    return l;
  }
  push(chunk) {
    let out = '';
    for (const ch of String(chunk || '')) {
      if (this.atStart) {
        this.atStart = false;
        this.hold = ch === '[' || ch === '<' || ch === ' ' || ch === '\t';
      }
      if (this.hold) {
        this.line += ch;
        if (ch === '\n') { out += this._line(this.line); this.line = ''; this.hold = false; this.atStart = true; }
        else if (this.line.length > 120 || (/^\s+\S/.test(this.line) && !/^\s+[[<]/.test(this.line))
          // outside a call only a drifted "<function..." opening is worth holding; release anything else at once
          || (!this.inCall && this.line[0] === '<' && !'<function'.startsWith(this.line) && !this.line.startsWith('<function'))) { out += this.line; this.line = ''; this.hold = false; } // not a tag line
      } else {
        out += ch;
        if (ch === '\n') this.atStart = true;
      }
    }
    return out;
  }
  end() {
    let out = this.line ? this._line(this.line) : '';
    this.line = '';
    if (this.inCall && this.paramOpen) out += '\n</parameter>\n</function>\n';
    this.inCall = false; this.paramOpen = false;
    return out;
  }
}

module.exports = {
  BracketNormalizer, ToolStreamParser, parseAll, parsePlan };
