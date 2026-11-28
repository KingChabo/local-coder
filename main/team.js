'use strict';
const { knowledgeFor } = require('./knowledge');
// Team mode: planner → one fresh-context worker per plan step (strictly one after another) → checks/tests → reviewer (→ one fixer).
// Why: on this CPU the model decodes ~18 tok/s with a 1k-token context but only ~6 tok/s at 8k. A single agent's
// context grows with every tool result; fresh workers keep each context short, so each turn stays fast. The reviewer
// gets only the diff plus the real check/test output (fresh eyes + facts).
// Speed details (v0.5):
//  - One system prompt for the whole team task (project tree frozen at the start). The planner and every worker send the
//    byte-identical opening, so the model server (Ollama/llama-server prompt cache) reads it once instead of once per worker.
//    Everything task-specific (step, earlier reports, files changed so far) goes last, in the user message.
//  - Adaptive: a clearly small task (one file, short request) skips the planner; a tiny change, or one whose tests and
//    checks already pass, skips the reviewer. Multi-file tasks keep the full team.
// Safety: same model, same server, never two model calls at once (no extra RAM); hard caps on steps, turns and time.

const fs = require('fs');
const T = require('./tools');
const { parsePlan } = require('./toolparser');
const V = require('./verify');

const LIMITS = {
  maxPlanSteps: 5,        // more steps = more overhead; the planner is told 1-5
  workerMaxSteps: 14,     // tool turns per worker
  maxTaskMs: 45 * 60000,  // whole team task
  reviewDiffChars: 7000,  // diff shown to the reviewer
  reportChars: 400,       // per-step report passed on to later workers
  attachMaxLines: 200,    // small files named in a step are attached to the worker (saves a read_file turn each)
  attachMaxFiles: 3,
  smallTaskChars: 300,    // adaptive: longer requests always get a planner
  tinyChangeLines: 6,     // adaptive: at most this many changed lines in one file → no reviewer
};

const PLANNER_RULES = `You are the PLANNER of a small coding team now, not the coder: do not call any tool and do not write code.
Split the task below into steps that a coder does one after another (each step is done by a helper with a fresh memory).
Rules:
- 1 to 5 steps. A small task (one function, one fix, one file) is ONE step.
- Each step is one line: which file(s) to change or create and exactly what to do. Running tests or the program is part of the step that needs it, not a separate step, unless the user asked for it explicitly.
- Never make a step that only creates empty files, folders or skeletons: every step builds a complete, working part with real code (a new file is written in full in the step that needs it).
- Do not explain.
Answer with only this block:
<plan>
- [ ] first step
- [ ] second step
</plan>`;

const REVIEWER_SYSTEM = `You review a code change made by a coding assistant for the user's task.
Report ONLY real problems that break the program or miss the task: wrong or missing names/imports, code in the wrong language for the file, syntax errors, logic errors, unfinished code or placeholders, parts of the task not done.
You also get the real output of the project's checker and tests, run after the change. Failing tests and checker errors are facts: report each one (with path:line when known) unless the diff clearly already fixes it.
Do not report style, naming taste, missing comments or possible improvements.
Answer with exactly LGTM if there is no real problem. Otherwise list at most 5 problems, one per line: - path:line: problem`;

function short(s, n) { s = String(s || '').replace(/\s+/g, ' ').trim(); return s.length > n ? s.slice(0, n - 1) + '…' : s; }

function diffText(changes, paths) {
  const parts = [];
  for (const c of changes) {
    if (!paths.has(c.path)) continue;
    const head = `--- ${c.path}${c.isNew ? ' (new file)' : ''}${c.deleted ? ' (deleted)' : ''}`;
    const body = c.hunks.map((h) => `@@ -${h.oldStart},${h.oldLines} +${h.newStart},${h.newLines} @@\n${h.lines.join('\n')}`).join('\n');
    parts.push(head + '\n' + body);
  }
  let s = parts.join('\n\n');
  if (s.length > LIMITS.reviewDiffChars) s = s.slice(0, LIMITS.reviewDiffChars) + '\n... (diff truncated)';
  return s;
}

const FILE_RE = /(?:^|[\s"'`(,])((?:[\w.-]+\/)*[\w-][\w.-]*\.(?:gd|tscn|tres|py|js|mjs|cjs|ts|tsx|jsx|json|rs|go|c|h|cpp|hpp|cc|java|kt|cs|rb|php|lua|sh|html|css|md|toml|yaml|yml|txt|cfg|ini|godot))\b/g;

/** Files named in a request (plus attached files). */
function mentionedFiles(text, files) {
  const out = new Set((files || []).map(String));
  FILE_RE.lastIndex = 0;
  let m;
  while ((m = FILE_RE.exec(String(text || '')))) out.add(m[1].replace(/^\.\//, ''));
  return out;
}

/** Adaptive team: is this clearly a small task? One file (named, attached or the active file), short, at most 3 sentences. */
function classifyTask({ text, files, activeFile } = {}) {
  const t = String(text || '').trim();
  const named = mentionedFiles(t, files);
  const n = named.size || (activeFile ? 1 : 0);
  const sentences = t.split(/[.!?]\s+|\n+/).filter((x) => x.trim().length > 3).length;
  const small = n === 1 && t.length <= LIMITS.smallTaskChars && sentences <= 3;
  return { small, files: [...named], reason: small ? `one file (${named.size ? [...named][0] : activeFile}), short request` : n > 1 ? `${n} files` : n === 0 ? 'no single file named' : 'long request' };
}

/** One plain model call (no tools). Stops if the model starts a tool call anyway. Returns { text, stats }. */
async function ask(agent, ctx, system, user, maxTokens, label) {
  let text = '';
  let stats = null;
  const ctxTokens = Math.round((system.length + user.length) / 3.5);
  for await (const d of agent.llm.chatStream({
    messages: [{ role: 'system', content: system }, { role: 'user', content: user }],
    temperature: 0.1, maxTokens, signal: ctx.ac.signal,
    onStats: (s) => { stats = s; ctx.emit({ type: 'stats', ...s, ctxTokens, agent: label }); },
  })) {
    if (ctx.ac.signal.aborted) break;
    text += d;
    if (text.includes('<tool_call>') || /<\/plan>/.test(text)) break;
  }
  return { text, stats };
}

async function runTeam(agent, { taskId, text, activeFile, selection, files, signal } = {}) {
  const emit = (e) => { try { agent._emit({ taskId, ...e }); } catch (_) { /* never let the UI kill the loop */ } };
  const ac = new AbortController();
  const onAbort = () => ac.abort();
  if (signal) { if (signal.aborted) ac.abort(); else signal.addEventListener('abort', onAbort, { once: true }); }
  const timer = setTimeout(() => { emit({ type: 'error', message: 'Team task took longer than 45 minutes - stopped.' }); ac.abort(); }, LIMITS.maxTaskMs);
  if (timer.unref) timer.unref();
  const ctx = { emit, ac };
  const t0 = Date.now();
  const tally = { tokens: 0, genMs: 0, calls: 0, maxCtx: 0, phases: [] };
  const note = (s) => { if (!s) return; tally.calls++; tally.tokens += s.evalTokens || 0; if (s.tps > 0) tally.genMs += ((s.evalTokens || 0) / s.tps) * 1000; };
  const phase = (p) => { tally.phases.push(p); emit({ type: 'subagent', ...p }); };
  const stopped = () => ac.signal.aborted;
  const adaptive = agent.adaptiveTeam() !== false;
  const finish = (summary, extra = {}) => {
    const secs = (Date.now() - t0) / 1000;
    const team = { seconds: Math.round(secs), tokens: tally.tokens, tps: tally.genMs ? +(tally.tokens / (tally.genMs / 1000)).toFixed(1) : 0, maxContext: tally.maxCtx, calls: tally.calls, workers: tally.phases.filter((p) => p.state === 'done' && (p.role === 'worker' || p.role === 'fixer')).length };
    emit({ type: 'team-stats', ...team });
    emit({ type: 'done', summary, team, ...extra });
    return team;
  };

  agent.running = true;
  try {
    const root = agent.getRoot();
    if (!root) { emit({ type: 'error', message: 'No project is open. Open a folder first.' }); finish('no project'); return; }
    // one system prompt for planner + all workers: byte-identical opening → the server's prompt cache reads it once
    const system = agent.buildSystem(root, 'agent');
    const preProblems = agent.problems ? (() => { try { return agent.problems.list().map(V.problemKey); } catch (_) { return []; } })() : [];
    const goal = String(text || '').trim();

    // ---------- 1. planner (skipped for clearly small tasks)
    const shape = classifyTask({ text: goal, files, activeFile });
    let steps = [];
    if (adaptive && shape.small) {
      phase({ role: 'planner', state: 'skipped', label: 'Planner', reason: shape.reason });
      emit({ type: 'activity', kind: 'think', message: `Small task (${shape.reason}): one helper, no planner` });
    } else {
      const attachNames = (files || []).length ? `\nAttached files: ${(files || []).join(', ')}` : '';
      let activeHint = '';
      if (activeFile) {
        try { const b = T.readTextFile(T.resolvePath(root, activeFile).abs); activeHint = `\nThe user has ${activeFile} open (${T.countLines(b)} lines).`; } catch (_) { activeHint = `\nThe user has ${activeFile} open.`; }
      }
      phase({ role: 'planner', state: 'start', label: 'Planner' });
      emit({ type: 'activity', kind: 'think', message: 'Planner: splitting the task into steps' });
      const know = knowledgeFor(goal, root);
      const user = `${PLANNER_RULES}${know ? '\nPlan so the result meets these rules (as steps where they need work):\n' + know : ''}\n\nTask: ${goal}${activeHint}${attachNames}`;
      const pl = await ask(agent, ctx, system, user, 400, 'planner');
      note(pl.stats);
      tally.maxCtx = Math.max(tally.maxCtx, Math.round((system.length + user.length) / 3.5));
      if (stopped()) { finish('stopped'); return; }
      const plan = parsePlan(pl.text);
      steps = plan ? plan.steps.map((s) => s.text).filter(Boolean).slice(0, LIMITS.maxPlanSteps) : [];
      phase({ role: 'planner', state: 'done', label: 'Planner', steps: Math.max(1, steps.length), seconds: Math.round((Date.now() - t0) / 1000) });
    }
    if (!steps.length) steps = [goal]; // small task, or the planner failed: one worker does the whole task
    const planState = steps.map((s) => ({ text: s, done: false }));
    const pushPlan = (current) => emit({ type: 'plan', steps: planState, current });
    pushPlan(0);

    // ---------- 2. workers, one after another, each with a fresh context (but the same system prompt)
    const sig = (c) => JSON.stringify(c.hunks) + (c.deleted ? 'D' : '');
    const before = new Map((() => { try { return agent.tracker.list(); } catch (_) { return []; } })().map((c) => [c.path, sig(c)]));
    const touched = new Set();
    const reports = [];
    let lastWriteAt = 0;
    const runWorker = async (role, idx, total, workerText, wantActive, stepLabel, laterFiles) => {
      const label = role === 'fixer' ? 'Fixer' : `Worker ${idx}/${total}`;
      const ts = Date.now();
      phase({ role, state: 'start', index: idx, total, label, step: short(stepLabel || '', 160) });
      let summary = '';
      const sub = agent.spawnSub({
        emit: (e) => {
          if (e.type === 'done') { summary = e.summary || ''; return; }
          if (e.type === 'plan') return; // the team plan is shown instead of the worker's own checklist
          if (e.type === 'file-done' && e.ok) { touched.add(e.path); lastWriteAt = Date.now(); }
          if (e.type === 'stats') { note(e); if (e.ctxTokens) tally.maxCtx = Math.max(tally.maxCtx, e.ctxTokens); }
          agent._emit({ ...e, taskId, agent: label });
        },
        maxSteps: LIMITS.workerMaxSteps,
      });
      const attach = [...new Set([...(files || []).filter((f) => workerText.includes(f)), ...stepFiles(role === 'fixer' ? workerText : (stepLabel || workerText))])].filter((f) => !(wantActive && f === activeFile));
      await sub.run({ taskId, text: workerText, mode: 'agent', system, activeFile: wantActive ? activeFile : undefined, selection: wantActive ? selection : undefined, files: attach, signal: ac.signal, laterFiles });
      phase({ role, state: 'done', index: idx, total, label, seconds: Math.round((Date.now() - ts) / 1000), summary: short(summary, 200) });
      return summary;
    };
    const changedNote = () => (touched.size ? `\nFiles created or changed so far in this task: ${[...touched].join(', ')}` : '');
    // trace 2026-11-28: every worker re-ran the whole test suite (one model turn each) although the team runs it afterwards
    const testCmd = agent.verifyBeforeReview() !== false ? V.detectTests(root) : null;
    const testNote = testCmd && steps.length > 1 ? `\nDo not run the whole test suite yourself: after the last step the team runs ${testCmd.label} and the checks, and real failures come back to be fixed. Run a command only if your step needs it.` : '';
    /** Existing small files named in a step: attach them so the fresh worker does not spend a turn reading each one. */
    const stepFiles = (stepText) => {
      const out = [];
      for (const f of mentionedFiles(stepText)) {
        if (out.length >= LIMITS.attachMaxFiles) break;
        try {
          const { abs, rel } = T.resolvePath(root, f);
          if (!fs.existsSync(abs) || !fs.statSync(abs).isFile()) continue;
          if (T.countLines(T.readTextFile(abs)) <= LIMITS.attachMaxLines) out.push(rel);
        } catch (_) { /* not in project */ }
      }
      return out;
    };

    for (let i = 0; i < steps.length; i++) {
      if (stopped()) { finish('stopped'); return; }
      pushPlan(i);
      const done = reports.length ? `\nAlready done by earlier steps (do not redo them):\n${reports.map((r, k) => `- step ${k + 1}: ${r}`).join('\n')}` : '';
      const only = steps.length > 1 ? `\nYour job is ONLY step ${i + 1} of ${steps.length}: ${steps[i]}\nDo not start later steps.` : '';
      const workerText = `Task from the user: ${goal}${only}${done}${changedNote()}${testNote}\nIf an earlier step already did this part, check it at most once and then reply with one line saying so. Do the work with tool calls. When finished, reply with 1-3 short lines: what you changed (files, functions) and the result of any test you ran.`;
      const base = activeFile ? activeFile.split('/').pop() : '';
      const wantActive = !!activeFile && (steps.length === 1 || steps[i].includes(base));
      // new files that only a later step names are blocked for this worker (it must not do the later steps' work)
      const laterFiles = new Map();
      const norm = (f) => String(f).replace(/^\.\//, '');
      const mine = new Set([...mentionedFiles(steps[i])].map(norm));
      for (let j = steps.length - 1; j > i; j--) {
        for (const f of [...mentionedFiles(steps[j])].map(norm)) {
          if (mine.has(f)) continue;
          try { if (fs.existsSync(T.resolvePath(root, f).abs)) continue; } catch (_) { continue; }
          laterFiles.set(f, j + 1);
        }
      }
      const summary = await runWorker('worker', i + 1, steps.length, workerText, wantActive, steps[i], laterFiles.size ? laterFiles : null);
      reports.push(short(summary, LIMITS.reportChars) || '(no summary)');
      planState[i].done = !stopped();
      pushPlan(i + 1);
    }
    if (stopped()) { finish('stopped'); return; }

    // ---------- 3. evidence: run the checks and the project's tests on the result
    const changesNow = () => { try { return agent.tracker.list(); } catch (_) { return []; } };
    let changes = changesNow();
    for (const c of changes) if (before.get(c.path) !== sig(c)) touched.add(c.path); // also files changed by shell commands
    let diff = diffText(changes, touched);
    let evidence = null;
    const verifyOn = agent.verifyBeforeReview() !== false;
    if (diff.trim() && (verifyOn || agent.problems)) {
      const tv = Date.now();
      phase({ role: 'verify', state: 'start', label: 'Checks' });
      emit({ type: 'activity', kind: 'think', message: 'Running the checks' + (verifyOn ? ' and tests' : '') + ' on the result', agent: 'Checks' });
      const godotFresh = !!(agent.problems && agent.problems.lastGodotAt && agent.problems.lastGodotAt() > lastWriteAt && lastWriteAt > 0);
      evidence = await V.gatherEvidence({ root, problems: agent.autoCheck() !== false ? agent.problems : null, touched: [...touched], runTests: verifyOn, signal: ac.signal, tracker: agent.tracker, godotFresh, pre: preProblems, pageCheck: agent.pageCheck });
      if (stopped()) { finish('stopped'); return; }
      phase({ role: 'verify', state: 'done', label: 'Checks', seconds: Math.round((Date.now() - tv) / 1000), clean: evidence.clean, summary: V.evidenceSummary(evidence), tests: evidence.tests ? (evidence.tests.passed ? 'pass' : 'fail') : 'none' });
      changes = changesNow();
      diff = diffText(changes, touched);
    }
    const evText = V.evidenceText(evidence);

    // ---------- 4. reviewer (fresh context: task + diff + evidence) and at most one fixer
    let review = 'skipped';
    let reviewReason = diff.trim() ? '' : 'nothing changed';
    let issues = [];
    if (diff.trim()) {
      const changedLines = changes.filter((c) => touched.has(c.path)).reduce((n, c) => n + c.hunks.reduce((k, h) => k + h.lines.filter((l) => l[0] === '+' || l[0] === '-').length, 0), 0);
      const wantsTests = /\btests?\b/i.test(goal);
      const testFileTouched = [...touched].some((p) => /(^|\/)(tests?\/|test_[^/]*$|[^/]*_test\.\w+$|[^/]*\.test\.\w+$|[^/]*_spec\.\w+$)/.test(p));
      // bench 2026-11-28: tests passed while src/app.js / cli.py (named in the request, not covered by the tests) were never
      // changed -> passing tests alone are not proof; every file the request names must have been changed too
      const named = [...mentionedFiles(goal)];
      const allNamedChanged = named.every((f) => touched.has(f) || touched.has(f.replace(/^\.\//, '')));
      const tiny = touched.size === 1 && changedLines <= LIMITS.tinyChangeLines && (!evidence || evidence.clean) && allNamedChanged;
      const verified = !!(evidence && evidence.clean && evidence.tests && evidence.tests.passed && (!wantsTests || testFileTouched) && allNamedChanged);
      if (adaptive && (tiny || verified)) {
        reviewReason = tiny ? `tiny change (${changedLines} line${changedLines === 1 ? '' : 's'})` : `tests pass (${evidence.tests.label}) and checks are clean`;
        phase({ role: 'reviewer', state: 'skipped', label: 'Reviewer', reason: reviewReason });
        emit({ type: 'activity', kind: 'info', message: `Reviewer skipped: ${reviewReason}`, agent: 'Reviewer' });
      } else {
        const tr = Date.now();
        phase({ role: 'reviewer', state: 'start', label: 'Reviewer' });
        emit({ type: 'activity', kind: 'think', message: `Reviewer: checking the changes in ${[...touched].join(', ')}`, agent: 'Reviewer' });
        const rv = await ask(agent, ctx, REVIEWER_SYSTEM, `Task from the user: ${goal}\n\nChange (unified diff):\n${diff}${evText ? `\n\nReal output after the change:\n${evText}` : ''}`, 350, 'reviewer');
        note(rv.stats);
        if (stopped()) { finish('stopped'); return; }
        issues = rv.text.split('\n').map((l) => l.trim()).filter((l) => /^[-*]\s+\S/.test(l)).slice(0, 5);
        review = issues.length ? 'issues' : 'ok';
        phase({ role: 'reviewer', state: 'done', label: 'Reviewer', seconds: Math.round((Date.now() - tr) / 1000), issues: issues.length, summary: issues.length ? short(issues.join(' '), 300) : 'No problems found' });
      }
      // failing tests / checker errors are facts: they get fixed even if the reviewer said LGTM or was skipped
      if (evidence && !evidence.clean && !issues.length) {
        issues = [...evidence.checks.map((l) => '- ' + l), ...(evidence.tests && !evidence.tests.passed ? [`- tests failed: ${evidence.tests.command}`] : [])].slice(0, 5);
        review = 'issues';
      }
      if (issues.length) {
        const fixText = `Task from the user: ${goal}\nThe work is done, but these possible problems were found in the changed files:\n${issues.join('\n')}${evText ? `\n\nReal output of the checks/tests after the change:\n${evText}` : ''}\nFor each one: read the code at that place first. Fix it only if it is really a problem; ignore it if the code is correct. Then reply with 1-3 short lines.`;
        const fsum = await runWorker('fixer', 1, 1, fixText, false, 'checking the found problems');
        reports.push('fix: ' + short(fsum, LIMITS.reportChars));
        if (evidence && !stopped()) { // re-run the same evidence once, so the final status is real
          changes = changesNow();
          for (const c of changes) if (before.get(c.path) !== sig(c)) touched.add(c.path);
          evidence = await V.gatherEvidence({ root, problems: agent.autoCheck() !== false ? agent.problems : null, touched: [...touched], runTests: verifyOn, signal: ac.signal, tracker: agent.tracker, pre: preProblems, pageCheck: agent.pageCheck });
          phase({ role: 'verify', state: 'done', label: 'Checks', after: 'fix', clean: evidence.clean, summary: V.evidenceSummary(evidence), tests: evidence.tests ? (evidence.tests.passed ? 'pass' : 'fail') : 'none' });
        }
      }
    }
    if (stopped()) { finish('stopped'); return; }

    const verify = evidence ? { clean: evidence.clean, tests: evidence.tests ? (evidence.tests.passed ? 'pass' : 'fail') : 'none', summary: V.evidenceSummary(evidence) } : null;
    const lines = [steps.length > 1 ? `Done in ${steps.length} steps:` : '', ...reports.map((r, k) => (steps.length > 1 && k < steps.length ? `${k + 1}. ${r}` : r))];
    if (verify && verify.summary !== 'nothing to run') lines.push(`Checks: ${verify.summary}.`);
    const summary = lines.filter(Boolean).join('\n');
    const team = finish(summary || 'Done.', { runnable: await agent._runnable(), review, reviewReason: reviewReason || undefined, verify });
    // keep the chat history short but meaningful for follow-up questions
    agent._pushHistory('user', goal);
    agent._pushHistory('assistant', summary || 'Done.');
    return team;
  } catch (e) {
    if (stopped()) { finish('stopped'); return; }
    emit({ type: 'error', message: e && e.message ? e.message : String(e) });
    finish('failed');
  } finally {
    clearTimeout(timer);
    if (signal) signal.removeEventListener('abort', onAbort);
    agent.running = false;
  }
}

module.exports = { runTeam, LIMITS, diffText, classifyTask, mentionedFiles, PLANNER_RULES };
