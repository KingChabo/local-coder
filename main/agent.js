'use strict';
// Agent loop: streams the model, parses tool calls incrementally, shows live file previews,
// executes tools, records changes via the ChangeTracker, emits events for the UI.
const fs = require('fs');
const { ToolStreamParser, BracketNormalizer } = require('./toolparser');
const { buildSystemPrompt } = require('./prompts');
const T = require('./tools');
const { kindOf } = require('./problems');
const { runTeam } = require('./team');
const gdlint = require('./gdlint');
const V = require('./verify');
const { knowledgeFor } = require('./knowledge');

const MAX_STEPS = 25;
// Runaway guards (trace 2026-11-28: one worker turn generated for >10 min in a drifted format without ever closing a call)
const TURN_MAX_TOKENS = 12288;         // hard cap per model turn (~900 lines of code; ctx is 16k). Longer files: write_file append=true
const RUNAWAY_TEXT_CHARS = 6000;       // agent mode: this much prose without starting a tool call = off track
const RUNAWAY_TEXT_CHARS_ASK = 24000;  // ask mode answers may be long
// Measured 2026-11-27 (REAP-25B, CPU): 18 tok/s at 1k context, 10 at 4k, 6.5 at 8k, 3.8 at 11k → keep the working context small.
const CONTEXT_TOKENS = 8000;
const CHARS_PER_TOKEN = 3.5;
const MINUS = '−';

const CODE_EXT = /\.(gd|py|js|mjs|cjs|ts|tsx|jsx|rs|go|c|h|cpp|hpp|cc|java|kt|cs|rb|php|lua|swift)$/i;
/** A file that is only a skeleton: function headers with pass / empty bodies and "... here" / TODO comments, almost no
 *  real code (demo 2026-11-28: a 3D snake game came back as 4 scripts of 12 lines each, "# Initialize game components here"). */
function looksLikeStub(rel, content) {
  if (!CODE_EXT.test(rel)) return false;
  const lines = String(content).split('\n').map((l) => l.trim()).filter(Boolean);
  const comment = (l) => /^(#|\/\/|\/\*|\*|--)/.test(l);
  const placeholders = lines.filter((l) => /^(pass|\.\.\.|todo!\(\)|unimplemented!\(\)|\/\/ ?todo\b.*|# ?todo\b.*)$/i.test(l) || (comment(l) && /\b(here|todo|implement|placeholder|goes|later)\b/i.test(l))).length;
  const real = lines.filter((l) => !comment(l) && !/^(pass|\.\.\.|[{}()\[\];,]+)$/.test(l) && !/^(extends|class_name|import|from|use|package|#include|func|def|function|fn|class)\b/.test(l) && !/^(export )?(async )?function\b|^(public|private|static|void)\b.*\($/.test(l)).length;
  return placeholders >= 2 && real <= placeholders * 2;
}

function ensureNewline(s) {
  return s && !s.endsWith('\n') ? s + '\n' : s;
}

function shortCmd(c) {
  const s = String(c).replace(/\s+/g, ' ').trim();
  return s.length > 80 ? s.slice(0, 77) + '...' : s;
}

/** The tail of the output is one line (or a 2-line block) repeated many times: the model is looping. */
function repeating(text) {
  const lines = text.slice(-3000).split('\n').map((l) => l.trim()).filter((l) => l.length > 3);
  if (lines.length < 24) return false;
  const tail = lines.slice(-24);
  const one = tail.every((l) => l === tail[0]);
  const two = tail.every((l, i) => l === tail[i % 2]);
  return one || two;
}

// ---------------------------------------------------------------- history trimming

function shrinkAssistant(content) {
  return content.replace(/<parameter=(content|new_str|old_str)>\n([\s\S]*?)\n<\/parameter>/g, (m, name, body) => {
    if (body.length <= 400) return m;
    const lines = body.split('\n');
    return `<parameter=${name}>\n${lines.slice(0, 3).join('\n')}\n[... ${lines.length - 3} more lines omitted from history]\n</parameter>`;
  });
}

function shrinkUser(content) {
  if (content.length <= 700) return content;
  const wrapped = content.startsWith('<tool_response>');
  const head = content.slice(0, 500);
  return wrapped ? `${head}\n[... truncated from history]\n</tool_response>` : `${head}\n[... truncated from history]`;
}

/** Keep system+history under ~12k tokens. Mutates `history`.
 *  Cache-friendly: nothing changes until the budget is exceeded; then it compacts in one go down to
 *  ~60 % of the budget, so the model server can reuse its prompt cache for the following turns
 *  (every edit to early messages forces a full re-read of the prompt, which costs minutes on CPU). */
function trimHistory(systemText, history, budgetChars = CONTEXT_TOKENS * CHARS_PER_TOKEN) {
  const size = () => systemText.length + history.reduce((n, m) => n + m.content.length, 0);
  if (size() <= budgetChars) return;
  const target = Math.floor(budgetChars * 0.6);
  const protectFrom = Math.max(0, history.length - 4);
  for (let i = 0; i < protectFrom; i++) {
    const m = history[i];
    m.content = m.role === 'assistant' ? shrinkAssistant(m.content) : shrinkUser(m.content);
  }
  // Drop the oldest turns, but keep the current task message (the last user message that is not a tool result):
  // first everything before it, then assistant+tool-result pairs right after it; the last 2 messages always stay.
  let pin = -1;
  for (let i = history.length - 1; i >= 0; i--) if (history[i].role === 'user' && !history[i].content.startsWith('<tool_response>')) { pin = i; break; }
  while (size() > target && pin > 0 && history.length > 2) { history.shift(); pin--; }
  const NOTE = '\n\n[Earlier steps of this task were removed from the history to save space. Re-read files if you need them.]';
  while (size() > target && pin === 0 && history.length > 4 && history[1].role === 'assistant' && history[2].role === 'user') {
    history.splice(1, 2);
    if (!history[0].content.endsWith(NOTE)) history[0].content += NOTE;
  }
  while (size() > target && history.length > 2 && pin < 0) history.shift();
  while (history.length > 1 && history[0].role !== 'user') history.shift();
  if (size() > budgetChars && history.length) {
    const last = history[history.length - 1];
    const room = Math.max(2000, budgetChars - (size() - last.content.length));
    if (last.content.length > room) {
      const half = Math.floor(room / 2);
      last.content = last.content.slice(0, half) + '\n[... middle truncated to fit the context ...]\n' + last.content.slice(-half);
    }
  }
}

// ---------------------------------------------------------------- agent

class Agent {
  constructor(opts = {}) {
    const { getRoot, llm, rag, tracker, emit, requestApproval, maxSteps, previewIntervalMs, commandTimeoutMs, temperature, problems, autoCheck, getAllowedCommands, runner, teamMode, isSub, adaptiveTeam, verifyBeforeReview, web, webSearch, pageCheck } = opts;
    this._opts = opts;
    this.teamMode = typeof teamMode === 'function' ? teamMode : () => false; // planner + fresh-context workers + reviewer (main/team.js)
    this.adaptiveTeam = typeof adaptiveTeam === 'function' ? adaptiveTeam : () => true;           // skip planner/reviewer when clearly not needed
    this.verifyBeforeReview = typeof verifyBeforeReview === 'function' ? verifyBeforeReview : () => true; // run the project's tests before the review
    this.web = web || null; // { search(query), fetchUrl(url) } from main/web.js; null = no internet tools
    this.webSearch = typeof webSearch === 'function' ? webSearch : () => true;
    this.pageCheck = pageCheck || null; // main/pagecheck.js (Electron only): run an HTML page hidden and report what it shows
    this.isSub = !!isSub;
    this.getRoot = getRoot;
    this.llm = llm;
    this.rag = rag || null;
    this.tracker = tracker;
    this._emit = emit || (() => {});
    this.requestApproval = requestApproval;
    this.maxSteps = maxSteps || MAX_STEPS;
    this.previewIntervalMs = previewIntervalMs === undefined ? 50 : previewIntervalMs; // <= 20/s
    this.commandTimeoutMs = commandTimeoutMs;
    this.temperature = temperature;
    this.runner = runner || null;                                      // main/runner.js (optional): set_run_command + done.runnable
    this.problems = problems || null;                                  // main/problems.js checker (optional)
    this.autoCheck = typeof autoCheck === 'function' ? autoCheck : () => true;
    this.getAllowedCommands = typeof getAllowedCommands === 'function' ? getAllowedCommands : () => [];
    this.history = [];
    this.running = false;
    this._cmdSeq = 0;
  }

  reset() {
    this.history = [];
  }

  /** A worker for team mode: same model, tools, tracker and approvals, but its own (empty) history. */
  spawnSub({ emit, maxSteps } = {}) {
    return new Agent({ ...this._opts, emit, maxSteps, isSub: true, teamMode: () => false });
  }

  // ------------------------------------------------------------ context building

  /** System prompt for this project. Only stable facts (tools, rules, tree, Godot InputMap) so it is byte-identical across
   *  turns, workers and tasks as long as the tree does not change: the model server then reuses its prompt cache. */
  buildSystem(root, mode = 'agent') {
    let facts = '';
    if (mode === 'agent') { try { facts = gdlint.promptFacts(root); } catch (_) { facts = ''; } }
    return buildSystemPrompt({ mode, projectTree: T.projectTree(root, 200), os: 'Linux', facts, web: !!(this.web && this.webSearch() !== false), page: !!this.pageCheck });
  }

  /** Scene facts for .gd files the request is about (task-specific → user message, after the cached system prompt). */
  _godotHints(root, text, activeFile, files) {
    const out = [];
    const cand = new Set();
    if (activeFile && activeFile.endsWith('.gd')) cand.add(activeFile);
    for (const f of files || []) if (String(f).endsWith('.gd')) cand.add(f);
    const re = /((?:[\w.-]+\/)*[\w-][\w.-]*\.gd)\b/g;
    let m;
    while ((m = re.exec(String(text || '')))) cand.add(m[1]);
    for (const f of [...cand].slice(0, 3)) {
      try {
        const rel = T.resolvePath(root, f).rel;
        const s = gdlint.sceneSummary(root, rel);
        if (s) out.push(s);
      } catch (_) { /* not in project */ }
    }
    return out.length ? `Godot scene facts:\n${out.join('\n')}` : '';
  }

  _userContent({ text, activeFile, selection, files, mode }, root) {
    const parts = [String(text || '').trim()];
    if (activeFile) {
      let body = null;
      try { body = T.readTextFile(T.resolvePath(root, activeFile).abs); } catch (_) { /* unreadable: just name it */ }
      const attached = (files || []).includes(activeFile);
      if (body != null && !attached) parts.push(body.length > 8000
        ? `Active file ${activeFile} (first 8000 characters; use read_file for the rest):\n${body.slice(0, 8000)}\n... (truncated)`
        : `Active file ${activeFile} (full content, no need to read_file it again):\n${body}`);
      else if (!attached) parts.push(`Active file: ${activeFile}`);
    }
    if (selection) {
      const sel = typeof selection === 'string' ? { text: selection } : selection;
      if (sel.text && String(sel.text).trim()) {
        const where = sel.path ? ` in ${sel.path}${sel.startLine ? `:${sel.startLine}${sel.endLine ? '-' + sel.endLine : ''}` : ''}` : '';
        const t = String(sel.text);
        parts.push(`Selected code${where}:\n${t.length > 4000 ? t.slice(0, 4000) + '\n...' : t}`);
      }
    }
    const gh = this._godotHints(root, text, activeFile, files);
    if (gh) parts.push(gh);
    if (mode !== 'ask') { const k = knowledgeFor(text, root); if (k) parts.push(k); } // design / game / Godot / Python know-how
    for (const f of files || []) {
      try {
        const { abs, rel } = T.resolvePath(root, f);
        let body = T.readTextFile(abs);
        if (body.length > 12000) body = body.slice(0, 12000) + '\n... (truncated, use read_file)';
        parts.push(`File ${rel}:\n${body}`);
      } catch (e) {
        parts.push(`File ${f}: could not be attached (${e.message})`);
      }
    }
    return parts.join('\n\n');
  }

  // ------------------------------------------------------------ run

  async run(args = {}) {
    if ((args.mode || 'agent') === 'agent' && !this.isSub && !this.running && this.teamMode()) return runTeam(this, args);
    return this._runSingle(args);
  }

  async _runSingle({ taskId, text, mode = 'agent', activeFile, selection, files, signal, system: fixedSystem, laterFiles } = {}) {
    const emit = (e) => { try { this._emit({ taskId, ...e }); } catch (_) { /* UI errors must not kill the loop */ } };
    if (this.running) {
      emit({ type: 'error', message: 'The agent is already working on a task.' });
      emit({ type: 'done', summary: 'busy' });
      return;
    }
    this.running = true;
    const ac = new AbortController();
    const onAbort = () => ac.abort();
    if (signal) { if (signal.aborted) ac.abort(); else signal.addEventListener('abort', onAbort, { once: true }); }
    const ctx = { taskId, emit, mode, ac, label: String(text || '').replace(/\s+/g, ' ').trim().slice(0, 60), cpId: null, step: 0, root: null, gdFiles: new Set(), seen: new Set(), fixRound: false, pre: [], laterFiles: laterFiles || null };
    if (this.problems) { try { ctx.pre = this.problems.list().map(V.problemKey); } catch (_) { ctx.pre = []; } } // problems that existed before: not the model's job
    try {
      const root = this.getRoot();
      if (!root) {
        emit({ type: 'error', message: 'No project is open. Open a folder first.' });
        emit({ type: 'done', summary: 'no project' });
        return;
      }
      ctx.root = root;
      const system = fixedSystem || this.buildSystem(root, mode); // team mode passes one frozen prompt to all workers
      this._pushHistory('user', this._userContent({ text, activeFile, selection, files, mode }, root));
      for (const f of [activeFile, ...(files || [])]) if (f) { try { ctx.seen.add(T.resolvePath(root, f).rel); } catch (_) { /* ignore */ } }

      let lastText = '';
      let toolsUsed = 0;
      let nudges = 0;
      let lastSig = '';
      let repeats = 0;
      // demo 2026-11-28: a worker whose step was already done alternated `node -e …` / `node --test` with the same paragraph
      // for 14 turns. Count read-only calls since the last write; alternating repeats are caught too.
      const sinceWrite = new Map();
      let lastProse = '';
      let proseRepeats = 0;
      for (let step = 1; step <= this.maxSteps; step++) {
        if (ac.signal.aborted) { emit({ type: 'done', summary: 'stopped' }); return; }
        ctx.step = step;
        ctx.cpId = null;
        trimHistory(system, this.history);
        const turn = await this._turn(ctx, system);
        if (turn.raw) this._pushHistory('assistant', turn.raw);
        if (turn.aborted || ac.signal.aborted) { emit({ type: 'done', summary: 'stopped' }); return; }
        lastText = turn.text.trim();
        if (turn.runaway && !turn.calls.length && nudges < 3) {
          nudges++;
          this._pushHistory('user', mode === 'agent'
            ? 'Your last answer was cut off: it was very long or repeated itself without a tool call. Make exactly ONE tool call now in the exact XML format from the system prompt (<tool_call><function=...><parameter=...>), or finish with a short summary if the task is done.'
            : 'Your last answer was cut off because it repeated itself. Answer again, briefly.');
          continue;
        }
        if (!turn.calls.length && mode === 'agent' && (toolsUsed === 0 || turn.text.includes('```')) && nudges < 3 && turn.raw.trim()) {
          // small models sometimes answer with prose + code fences and never call a tool: tell it once or twice, then give up
          nudges++;
          emit({ type: 'activity', kind: 'think', message: 'The model answered without using a tool - asking it to use the tool format' });
          this._pushHistory('user', 'You did not call a tool, so nothing was changed for that part. Continue the task now (every part of it) with tool calls in the exact format shown in the system prompt: start with read_file on the file you will change, or write_file / edit_file. Do not paste code in the chat.');
          continue;
        }
        if (!turn.calls.length && ctx.gdFiles.size && this._canCheck(mode)) {
          // Godot is slow (~30 s): check the whole project once, when the model thinks it is finished
          const changed = [...ctx.gdFiles];
          const label = changed.every((f) => f.endsWith('.gd')) ? 'Godot' : changed.every((f) => f.endsWith('.rs')) ? 'Rust' : 'whole';
          ctx.gdFiles.clear();
          emit({ type: 'activity', kind: 'think', message: `Checking the ${label} project for errors...` });
          let lines = [];
          try { await this.problems.check(changed); lines = this._newErrors(ctx, changed, 10); } catch (_) { /* a failed check is not a task failure */ }
          if (ac.signal.aborted) { emit({ type: 'done', summary: 'stopped' }); return; }
          if (lines.length && !ctx.fixRound && step < this.maxSteps) {
            ctx.fixRound = true; // exactly one fix round, no loops
            this._pushHistory('user', `The ${label} check found errors in files you changed:\n${lines.join('\n')}\nFix them now with tool calls, then finish with a short summary.`);
            continue;
          }
        }
        if (!turn.calls.length) {
          if (!turn.raw.trim()) emit({ type: 'error', message: 'The model returned an empty response.' });
          emit({ type: 'done', summary: lastText.slice(0, 1000) || 'Done.', runnable: mode === 'agent' ? await this._runnable() : null });
          return;
        }
        toolsUsed += turn.calls.length;
        const sig = JSON.stringify([turn.calls[0].name, turn.calls[0].params]);
        repeats = sig === lastSig ? repeats + 1 : 0;
        lastSig = sig;
        if (repeats >= 3) {
          emit({ type: 'error', message: 'The model keeps repeating the same tool call; stopping. Try a rephrased task or a larger model.' });
          emit({ type: 'done', summary: 'Stopped: the model was stuck repeating itself.' });
          return;
        }
        if (/write|edit|delete|rename|move|create/i.test(turn.calls[0].name)) sinceWrite.clear();
        else sinceWrite.set(sig, (sinceWrite.get(sig) || 0) + 1);
        const prose = turn.text.replace(/\s+/g, ' ').trim();
        proseRepeats = prose.length > 60 && prose === lastProse ? proseRepeats + 1 : 0;
        lastProse = prose;
        const seenCount = sinceWrite.get(sig) || 0;
        if (seenCount >= 3 || proseRepeats >= 2) {
          // nothing new can come from this: finish the run quietly with what the model already said
          emit({ type: 'activity', kind: 'info', message: 'The model was only re-checking work that is already done - finished this part' });
          emit({ type: 'done', summary: (lastText.split('<tool_call>')[0].trim() || 'Done.').slice(0, 1000), runnable: mode === 'agent' ? await this._runnable() : null });
          return;
        }
        if (seenCount === 2 || proseRepeats === 1) turn.results[0] += '\n(Note: you already ran this and nothing has changed since. The work is checked. Do NOT run it again: if your part is done, reply now with one short line, without a tool call.)';
        else if (repeats >= 1) turn.results[0] += '\n(Note: you already made exactly this call. Repeating it changes nothing. Look at the result above and do something different, or finish with a summary.)';
        const body = turn.results.map((r) => `<tool_response>\n${r}\n</tool_response>`).join('\n');
        this._pushHistory('user', body);
      }
      emit({ type: 'done', summary: `Stopped after ${this.maxSteps} steps (step limit). ${lastText.slice(0, 500)}`.trim() });
    } catch (e) {
      if (ac.signal.aborted) { emit({ type: 'done', summary: 'stopped' }); return; }
      emit({ type: 'error', message: e && e.message ? e.message : String(e) });
      emit({ type: 'done', summary: 'failed' });
    } finally {
      if (signal) signal.removeEventListener('abort', onAbort);
      this.running = false;
    }
  }

  _pushHistory(role, content) {
    const last = this.history[this.history.length - 1];
    if (last && last.role === role) last.content += '\n\n' + content;
    else this.history.push({ role, content });
  }

  // ------------------------------------------------------------ one model turn

  async _turn(ctx, system) {
    const { emit, ac } = ctx;
    const turn = { raw: '', text: '', calls: [], results: [], aborted: false };
    const states = [];
    let cur = null;
    let queue = Promise.resolve();
    let sawToolResponse = false;
    let oneCall = false;
    const allowed = (name) => (ctx.mode === 'ask' ? T.READ_ONLY_TOOLS : T.ALL_TOOLS).includes(name);

    const handlers = {
      onText: (d) => {
        turn.text += d;
        if (d) emit({ type: 'text', delta: d });
      },
      onPlan: (plan) => emit({ type: 'plan', steps: plan.steps, current: plan.current }),
      onToolStart: (name) => {
        cur = { name, params: {}, started: false, errored: null, pv: { last: 0, timer: null, thunk: null }, lastPreview: null, orig: null, loc: null, original: '' };
        states.push(cur);
      },
      onParamStart: (tool, param) => { if (cur) cur.params[param] = ''; },
      onParamDelta: (tool, param, d) => {
        if (!cur) return;
        cur.params[param] = (cur.params[param] || '') + d;
        if (!allowed(cur.name)) return;
        this._liveDelta(ctx, cur, param);
      },
      onParamEnd: (tool, param, value) => {
        if (!cur) return;
        cur.params[param] = value;
        if (!allowed(cur.name)) return;
        this._liveEnd(ctx, cur, param, value);
      },
      onToolEnd: (call) => {
        const ts = cur;
        cur = null;
        if (!ts) return;
        ts.params = call.params;
        ts.truncated = !!call.truncated;
        turn.calls.push(call);
        queue = queue.then(async () => {
          let res;
          try { res = await this._execute(ctx, ts); } catch (e) { res = `Error: ${e.message}`; }
          if (ts.truncated) res += '\n(Note: your tool call was not properly closed; if the result looks wrong, repeat it.)';
          turn.results.push(res);
        });
      },
    };
    const parser = new ToolStreamParser(handlers);
    const norm = new BracketNormalizer(T.ALL_TOOLS);
    const runawayAt = ctx.mode === 'ask' ? RUNAWAY_TEXT_CHARS_ASK : RUNAWAY_TEXT_CHARS;

    try {
      const messages = [{ role: 'system', content: system }, ...this.history];
      const gen = this.llm.chatStream({
        messages,
        temperature: this.temperature,
        maxTokens: TURN_MAX_TOKENS,
        signal: ac.signal,
        onStats: (s) => emit({ type: 'stats', ...s, ctxTokens: Math.round(messages.reduce((n, m) => n + m.content.length, 0) / 3.5) }),
      });
      for await (const raw of gen) {
        if (ac.signal.aborted) break;
        const delta = norm.push(raw); // [edit_file]/[parameter=x] drift → real tool-call XML
        turn.raw += delta;
        parser.push(delta);
        if (!turn.calls.length && !cur && turn.raw.length > runawayAt && !turn.raw.includes('<tool_call>')) { turn.runaway = 'long'; break; }
        // looping prose only: a file being written may legitimately repeat lines (tables, data)
        if (!cur && turn.raw.length > 3000 && turn.raw.length % 1000 < delta.length && repeating(turn.raw)) { turn.runaway = 'repeat'; break; }
        if (turn.raw.includes('<tool_response>') && turn.calls.length) { sawToolResponse = true; break; }
        // protocol: one call per turn. Small models batch several calls blind (before seeing any result), so stop at the first finished call.
        if (turn.calls.length >= 1 && !cur) { oneCall = true; break; }
      }
    } catch (e) {
      if (!ac.signal.aborted) { this._clearTimers(states); await queue; throw e; }
    }

    if (ac.signal.aborted) {
      this._clearTimers(states);
      await queue;
      turn.aborted = true;
      return turn;
    }
    if (!turn.runaway && !oneCall && !sawToolResponse) { const rest = norm.end(); if (rest) { turn.raw += rest; parser.push(rest); } }
    if (turn.runaway) {
      emit({ type: 'activity', kind: 'error', message: turn.runaway === 'repeat' ? 'The model started repeating itself - stopped this answer' : 'The model wrote a very long answer without using a tool - stopped this answer' });
      const keep = turn.raw.slice(0, 600);
      turn.raw = keep + '\n[... the rest of this answer was cut off ...]';
      turn.text = turn.text.slice(0, 600);
    }
    if (sawToolResponse) {
      const i = turn.raw.indexOf('<tool_response>');
      if (i >= 0) turn.raw = turn.raw.slice(0, i).trimEnd();
    }
    if (oneCall) { // drop whatever the model wrote after the first call's closing tag
      const fi = turn.raw.indexOf('</function>');
      if (fi >= 0) {
        let end = fi + '</function>'.length;
        const m = /^\s*<\/tool_call>/.exec(turn.raw.slice(end));
        if (m) end += m[0].length;
        turn.raw = turn.raw.slice(0, end);
      }
    }
    parser.end();
    await queue;
    this._clearTimers(states);
    if (process.env.LOCAL_CODER_TRACE) {
      try { require('fs').appendFileSync(process.env.LOCAL_CODER_TRACE, `\n===== step ${ctx.step} RAW =====\n${turn.raw}\n===== results =====\n${turn.results.join('\n--\n')}\n`); } catch (_) { /* tracing is best effort */ }
    }
    return turn;
  }

  _clearTimers(states) {
    for (const s of states) {
      if (s.pv.timer) { clearTimeout(s.pv.timer); s.pv.timer = null; }
      s.pv.thunk = null;
    }
  }

  // ------------------------------------------------------------ live streaming of file edits

  _readOrig(ctx, p) {
    const { abs, rel } = T.resolvePath(ctx.root, p);
    let content = '';
    let exists = false;
    if (fs.existsSync(abs)) {
      exists = true;
      try { content = T.readTextFile(abs); } catch (_) { content = ''; }
    }
    return { rel, content, exists };
  }

  _startFile(ctx, ts, op, rel, original) {
    ts.started = true;
    ts.rel = rel;
    ts.original = original;
    ctx.emit({ type: 'file-start', path: rel, op, original });
  }

  _preview(ctx, ts, thunk, force) {
    const pv = ts.pv;
    const now = Date.now();
    const send = () => {
      if (pv.timer) { clearTimeout(pv.timer); pv.timer = null; }
      const t = pv.thunk || thunk;
      pv.thunk = null;
      pv.last = Date.now();
      const content = t();
      ts.lastPreview = content;
      ctx.emit({ type: 'file-preview', path: ts.rel, content });
    };
    if (force || now - pv.last >= this.previewIntervalMs) {
      pv.thunk = thunk;
      send();
    } else {
      pv.thunk = thunk;
      if (!pv.timer) {
        pv.timer = setTimeout(() => { pv.timer = null; if (pv.thunk) send(); }, Math.max(1, this.previewIntervalMs - (now - pv.last)));
        if (pv.timer.unref) pv.timer.unref();
      }
    }
  }

  _liveDelta(ctx, ts, param) {
    if (!ts.started) return;
    if (ts.name === 'write_file' && param === 'content') {
      this._preview(ctx, ts, () => ts.params.content, false);
    } else if (ts.name === 'edit_file' && param === 'new_str' && ts.loc) {
      this._preview(ctx, ts, () => T.buildEdit(ts.orig, ts.loc, ts.params.new_str), false);
    }
  }

  _liveEnd(ctx, ts, param, value) {
    try {
      if (ts.name === 'write_file') {
        if (param === 'path') {
          const { rel, content } = this._readOrig(ctx, value);
          this._startFile(ctx, ts, 'write', rel, content);
          if (ts.params.content) this._preview(ctx, ts, () => ts.params.content, false);
        } else if (param === 'content' && ts.started) {
          this._preview(ctx, ts, () => ensureNewline(value), true);
        }
      } else if (ts.name === 'edit_file') {
        if (param === 'path') {
          const { rel, content, exists } = this._readOrig(ctx, value);
          ts.rel = rel;
          ts.orig = exists ? content : null;
        } else if (param === 'old_str' && ts.orig !== null && ts.orig !== undefined) {
          const loc = T.locateEdit(ts.orig, value);
          if (!loc.error) {
            ts.loc = loc;
            this._startFile(ctx, ts, 'edit', ts.rel, ts.orig);
          }
        } else if (param === 'new_str' && ts.started && ts.loc) {
          this._preview(ctx, ts, () => T.buildEdit(ts.orig, ts.loc, value), true);
        }
      }
    } catch (_) {
      // invalid path etc.: the tool execution reports the error to the model
    }
  }

  // ------------------------------------------------------------ tool execution

  _ensureCheckpoint(ctx) {
    if (!ctx.cpId) ctx.cpId = this.tracker.beginCheckpoint(`${ctx.label} · step ${ctx.step}`);
  }

  async _execute(ctx, ts) {
    const { emit } = ctx;
    const { name, params } = ts;
    if (ts.pv.timer) { clearTimeout(ts.pv.timer); ts.pv.timer = null; }
    ts.pv.thunk = null;
    if (!T.ALL_TOOLS.includes(name)) {
      emit({ type: 'activity', kind: 'error', message: `unknown tool ${name}` });
      return `Error: unknown tool '${name}'. Available tools: ${(ctx.mode === 'ask' ? T.READ_ONLY_TOOLS : T.ALL_TOOLS).join(', ')}.`;
    }
    if (ctx.mode === 'ask' && !T.READ_ONLY_TOOLS.includes(name)) {
      emit({ type: 'activity', kind: 'error', message: `${name} is not available in ask mode` });
      return `Error: ${name} is not available in ask mode (read-only). Available: ${T.READ_ONLY_TOOLS.join(', ')}.`;
    }
    for (const req of T.REQUIRED[name]) {
      if (params[req] === undefined || (req !== 'content' && req !== 'new_str' && String(params[req]).trim() === '')) {
        const msg = `Error: missing required parameter '${req}' for ${name}.`;
        emit({ type: 'activity', kind: 'error', message: msg });
        if (ts.started) emit({ type: 'file-done', path: ts.rel, ok: false, added: 0, removed: 0, error: msg });
        return msg;
      }
    }
    const root = ctx.root;
    switch (name) {
      case 'read_file':
      case 'list_dir':
      case 'search':
      case 'semantic_search': {
        const res = await T.executeReadOnly(name, params, { root, rag: this.rag });
        const kind = { read_file: 'read', list_dir: 'list', search: 'search', semantic_search: 'semantic' }[name];
        const msg = name === 'read_file' ? `read ${params.path}`
          : name === 'list_dir' ? `listed ${params.path || '.'}`
            : name === 'search' ? `searched '${params.query}'`
              : `semantic search '${params.query}'`;
        emit({ type: 'activity', kind, message: msg, path: params.path });
        if (name === 'read_file') { try { ctx.seen.add(T.resolvePath(root, params.path).rel); } catch (_) { /* ignore */ } }
        return res;
      }
      case 'web_search':
      case 'fetch_url': {
        if (!this.web || this.webSearch() === false) return 'Error: internet access is switched off in Settings.';
        emit({ type: 'activity', kind: 'search', message: name === 'web_search' ? `searched the web: ${params.query}` : `read web page ${params.url}` });
        const res = name === 'web_search' ? await this.web.search(params.query, { signal: ctx.ac.signal }) : await this.web.fetchUrl(params.url, { signal: ctx.ac.signal });
        if (/^Error:/.test(res)) emit({ type: 'activity', kind: 'error', message: res.slice(0, 200) });
        return res;
      }
      case 'check_page': {
        if (!this.pageCheck) return 'Error: check_page is not available here.';
        let rel;
        try { rel = T.resolvePath(root, params.path).rel; } catch (e) { return `Error: ${e.message}`; }
        emit({ type: 'activity', kind: 'run', message: `tested page ${rel}${params.keys ? ` (keys ${params.keys})` : ''}`, path: rel });
        const r = await this.pageCheck.check(root, rel, { keys: params.keys, signal: ctx.ac.signal });
        if (r.errors && r.errors.length) emit({ type: 'activity', kind: 'error', message: `${rel}: ${r.errors[0]}` });
        if (r.endsByItself) emit({ type: 'activity', kind: 'error', message: `${rel}: the game ends by itself right after starting` });
        return r.text;
      }
      case 'write_file': return this._writeFile(ctx, ts);
      case 'edit_file': return this._editFile(ctx, ts);
      case 'run_command': return this._runCommand(ctx, ts);
      case 'set_run_command': return this._setRunCommand(ctx, ts);
      default: return `Error: unknown tool ${name}`;
    }
  }

  /** Stores how the Run button starts the project. Nothing is executed, so no approval is needed. */
  _setRunCommand(ctx, ts) {
    const command = String(ts.params.command || '').trim();
    if (!this.runner) return 'Error: the run command cannot be saved in this session.';
    if (/[\r\n]/.test(command) || command.length > 500) return 'Error: the run command must be a single line (max 500 characters).';
    try {
      this.runner.setProjectCommand(command);
    } catch (e) {
      ctx.emit({ type: 'activity', kind: 'error', message: `set_run_command: ${e.message}` });
      return `Error: ${e.message}`;
    }
    ctx.emit({ type: 'activity', kind: 'command', message: `Run button command: ${command}` });
    return `Saved. The Run button now starts the project with: ${command}`;
  }

  /** Best available project plan for the UI's "Run it" button (null when nothing is detected or detection fails). */
  async _runnable() {
    if (!this.runner) return null;
    try {
      const plans = await this.runner.detect();
      return plans.find((p) => p.kind === 'project' && p.available) || null;
    } catch (_) { return null; }
  }

  _fail(ctx, ts, op, p, message) {
    const rel = ts.rel || p;
    ctx.emit({ type: 'activity', kind: 'error', message: `${op} ${rel}: ${message}`, path: rel });
    ctx.emit({ type: 'file-done', path: rel, ok: false, added: 0, removed: 0, error: message });
    return `Error: ${message}`;
  }

  _finishWrite(ctx, ts, op, rel, original, content) {
    // make sure the UI saw start + final preview before done
    if (!ts.started) this._startFile(ctx, ts, op, rel, original);
    if (ts.lastPreview !== content) {
      ts.rel = rel;
      ctx.emit({ type: 'file-preview', path: rel, content });
      ts.lastPreview = content;
    }
    this._ensureCheckpoint(ctx);
    this.tracker.recordWrite(rel, content);
    const { added, removed } = T.diffStats(original, content);
    ctx.emit({ type: 'file-done', path: rel, ok: true, added, removed });
    ctx.emit({ type: 'changes' });
    return { added, removed };
  }

  _cargoProject(root) {
    try { return require('fs').existsSync(require('path').join(root, 'Cargo.toml')); } catch (_) { return false; }
  }

  /** Error lines in these files that this task introduced (pre-existing problems are left alone). */
  _newErrors(ctx, rels, max) {
    return V.newErrorLines(this.problems, rels, { pre: ctx.pre, baselines: this.tracker && this.tracker.baselines, root: ctx.root, max });
  }

  _canCheck(mode) {
    return mode === 'agent' && !!this.problems && this.autoCheck() !== false;
  }

  /** After a successful write: python/node files are checked right away (fast) and errors go to the model; .gd waits for the end of the task. */
  async _afterWrite(ctx, rel) {
    if (!this._canCheck(ctx.mode)) return '';
    const kind = kindOf(rel);
    if (kind === 'godot' && typeof this.problems.lint === 'function') {
      // fast static checks now (wrong InputMap actions, missing $Node paths, Godot 3 syntax); the slow Godot run waits for the end of the task
      ctx.gdFiles.add(rel);
      try {
        this.problems.lint([rel]);
        const proj = typeof this.problems.godotProjectFiles === 'function' ? this.problems.godotProjectFiles([rel]) : [];
        const lines = this._newErrors(ctx, [rel, ...proj], 10);
        if (lines.length) return `\nThe Godot checker found errors in ${rel}, fix them:\n${lines.join('\n')}`;
      } catch (_) { /* best effort */ }
      return '';
    }
    if (kind === 'godot' || (kind === 'rust' && this._cargoProject(ctx.root))) { ctx.gdFiles.add(rel); return ''; } // slow whole-project checks wait for the end of the task
    if (!kind) return '';
    try {
      await this.problems.check([rel]);
      const lines = this._newErrors(ctx, [rel], 10);
      if (lines.length) return `\nChecker found errors in ${rel}, fix them:\n${lines.join('\n')}`;
    } catch (_) { /* checking is best effort */ }
    return '';
  }

  /** Team mode: a file that only a LATER plan step names is not this worker's job (user run 2026-11-28: worker 1 of 5
   *  wrote all three files, then workers 2-5 redid them for 8+ minutes each). -> error text or ''. */
  _laterStepFile(ctx, rel) {
    const owner = ctx.laterFiles && ctx.laterFiles.get(rel);
    return owner ? `${rel} is the job of plan step ${owner}, not yours. Do only your own step; that worker will write ${rel}. If your step needs something from it, finish your file and mention it in your summary.` : '';
  }

  async _writeFile(ctx, ts) {
    let r;
    try { r = this._readOrig(ctx, ts.params.path); } catch (e) { return this._fail(ctx, ts, 'write', ts.params.path, e.message); }
    const later = this._laterStepFile(ctx, r.rel);
    if (later) return this._fail(ctx, ts, 'write', r.rel, later);
    // Guard: never let the model blindly replace an existing file it has not looked at in this task
    // (seen with REAP: it "added a function" to utils.py by overwriting the whole file with 2 lines).
    if (r.exists && r.content.trim() && ctx.seen && !ctx.seen.has(r.rel)) {
      return this._fail(ctx, ts, 'write', r.rel, `${r.rel} already exists (${T.countLines(r.content)} lines) and you have not read it in this task. write_file would replace the whole file. Read it with read_file first, then add to it with edit_file (keep the existing code and the file's language).`);
    }
    const append = /^(true|yes|1)$/i.test(String(ts.params.append || '').trim()) && r.exists;
    const part = ensureNewline(String(ts.params.content));
    const content = append ? ensureNewline(r.content) + part : part;
    let st;
    try { st = this._finishWrite(ctx, ts, 'write', r.rel, r.exists ? r.content : '', content); } catch (e) { return this._fail(ctx, ts, 'write', r.rel, e.message); }
    const n = T.countLines(content);
    ctx.emit({ type: 'activity', kind: 'write', message: append ? `added ${T.countLines(part)} lines to ${r.rel} (now ${n})` : `wrote ${n} lines in ${r.rel}`, path: r.rel });
    if (ctx.seen) ctx.seen.add(r.rel);
    let note = '';
    if (!append && looksLikeStub(r.rel, content)) {
      ctx.stubWarned = ctx.stubWarned || new Set();
      if (!ctx.stubWarned.has(r.rel)) {
        ctx.stubWarned.add(r.rel);
        note = `\nThis file is only a skeleton (placeholder comments / pass instead of code). The user wants a complete, working program: write ${r.rel} again now with the full implementation of every function (any length is fine; for more than ~300 lines use append=true for the next parts).`;
        ctx.emit({ type: 'activity', kind: 'think', message: `${r.rel} is only a skeleton - asking for the full code` });
      }
    }
    return (append ? `added ${T.countLines(part)} lines, ${r.rel} now has ${n} lines (+${st.added} ${MINUS}${st.removed})` : `wrote ${n} lines (+${st.added} ${MINUS}${st.removed})`) + note + await this._afterWrite(ctx, r.rel);
  }

  async _editFile(ctx, ts) {
    let r;
    try { r = this._readOrig(ctx, ts.params.path); } catch (e) { return this._fail(ctx, ts, 'edit', ts.params.path, e.message); }
    ts.rel = r.rel;
    const later = this._laterStepFile(ctx, r.rel);
    if (later) return this._fail(ctx, ts, 'edit', r.rel, later);
    if (!r.exists) return this._fail(ctx, ts, 'edit', r.rel, `file not found: ${r.rel}. Use write_file to create it.`);
    const res = T.applyEdit(r.content, ts.params.old_str, ts.params.new_str);
    if (!res.ok) return this._fail(ctx, ts, 'edit', r.rel, `${res.error} (file: ${r.rel})`);
    let st;
    try { st = this._finishWrite(ctx, ts, 'edit', r.rel, r.content, res.content); } catch (e) { return this._fail(ctx, ts, 'edit', r.rel, e.message); }
    ctx.emit({ type: 'activity', kind: 'edit', message: `edited ${r.rel} (+${st.added} ${MINUS}${st.removed})`, path: r.rel });
    return `edited ${r.rel} (+${st.added} ${MINUS}${st.removed})` + await this._afterWrite(ctx, r.rel);
  }

  async _runCommand(ctx, ts) {
    const { emit, ac } = ctx;
    const command = String(ts.params.command);
    const commandId = `${ctx.taskId}-c${++this._cmdSeq}`;
    emit({ type: 'activity', kind: 'command', message: `run: ${shortCmd(command)}` });
    const auto = T.isAutoApproved(command, this.getAllowedCommands());
    emit(auto ? { type: 'command-request', commandId, command, autoApproved: true } : { type: 'command-request', commandId, command });
    if (!auto && typeof this.requestApproval !== 'function') return 'User denied the command.';
    let approved = auto;
    const aborted = new Promise((res) => {
      if (ac.signal.aborted) res('abort'); else ac.signal.addEventListener('abort', () => res('abort'), { once: true });
    });
    if (!auto) {
      try {
        const r = await Promise.race([Promise.resolve(this.requestApproval({ commandId, command })), aborted]);
        approved = r === true;
      } catch (_) { approved = false; }
    }
    if (ac.signal.aborted) return 'Command not run: task was stopped.';
    if (!approved) return 'User denied the command.';
    // A shell command can mv/rm/overwrite files behind the tracker's back: snapshot first so such changes stay visible and undoable.
    this._ensureCheckpoint(ctx);
    let snap = null;
    try { snap = this.tracker.snapshotProject(); } catch (_) { /* no tracking possible */ }
    const res = await T.runCommand(ctx.root, command, {
      signal: ac.signal,
      timeoutMs: this.commandTimeoutMs,
      onOutput: (chunk) => emit({ type: 'command-output', commandId, chunk }),
    });
    if (snap) {
      try {
        const touched = this.tracker.recordExternalChanges(snap);
        for (const rel of touched) emit({ type: 'activity', kind: 'edit', message: `command changed ${rel}`, path: rel });
      } catch (_) { /* best effort */ }
    }
    return res.text;
  }
}

module.exports = { Agent, trimHistory, repeating, looksLikeStub };
