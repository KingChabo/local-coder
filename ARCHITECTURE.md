# Local Coder — Architecture & Contracts

Fully local, Cursor-like coding app. Electron 45 + Monaco 0.58 + xterm.js + node-pty.
Models run locally via **Ollama** (http://127.0.0.1:11434) or **llama.cpp `llama-server`**
(binaries in `bin/cpu/llama-b12814/` and `bin/vulkan/llama-b12814/`, GGUFs in `models/`).
No cloud, no telemetry. Node built-ins + the deps in package.json only
(`monaco-editor`, `@xterm/xterm`, `@xterm/addon-fit`, `node-pty`, `diff`). CommonJS in main process.

Hardware: Ryzen 5 8600G (6C/12T, AVX-512), 29 GB RAM, Radeon 760M iGPU (Vulkan, ~15 GB shared). No CUDA.

## Folder layout

```
main/main.js        Electron window, registers every IPC handler, owns app state (project root)   [Platform]
main/preload.js     contextBridge -> window.api (exact shape below)                               [Platform]
main/fsops.js       file tree, read/write inside project root (path-escape safe)                  [Platform]
main/rag.js         project index: chunk + embed + cosine search                                  [Platform]
main/git.js         git status/diff/stage/commit via child_process                                [Platform]
main/terminal.js    node-pty terminals                                                            [Platform]
main/settings.js    load/save settings JSON                                                       [LLM]
main/llm.js         unified model client (chat stream, FIM, embeddings)                           [LLM]
main/servers.js     start/stop llama-server processes, health check                               [LLM]
main/agent.js       agent loop, emits agent events                                                [Agent]
main/toolparser.js  incremental streaming parser for tool calls                                   [Agent]
main/tools.js       tool implementations                                                          [Agent]
main/changes.js     change tracker: baselines, hunks, accept/reject, checkpoints                  [Agent]
main/prompts.js     system prompts                                                                [Agent]
renderer/*          UI (index.html, styles.css, *.js) — plain ES modules, no bundler              [UI]
scripts/bench.js    benchmark TTFT + tok/s for configured backends                                [LLM]
test/*.test.js      node:test unit tests (run: npm test)                                          [each owner]
local-coder.sh, local-coder.desktop, install-launcher.sh                                         [Platform]
```

## Settings (main/settings.js) — file `~/.config/local-coder/settings.json`

```js
const DEFAULTS = {
  backend: 'ollama',                 // 'ollama' | 'llamacpp'
  ollamaUrl: 'http://127.0.0.1:11434',
  chatModel: 'local-coder-reap',      // ollama tag, or for llamacpp a path to .gguf (relative to app dir ok)
  fimModel: 'qwen2.5-coder:1.5b',    // ollama tag, or .gguf path
  draftModel: '',                    // llamacpp only: .gguf for speculative decoding ('' = off)
  embedModel: 'nomic-embed-text',    // always via ollama
  llamacppVariant: 'cpu',            // 'cpu' | 'vulkan'
  gpuLayers: 0,                      // llamacpp -ngl (vulkan only)
  threads: 6,
  contextSize: 16384,
  kvCacheType: 'q8_0',               // llamacpp: f16 | q8_0 | q4_0
  temperature: 0.2,
  autocomplete: true,
  autocompleteDelayMs: 120,
  autocompleteMaxTokens: 64,
  keepAlive: '30m',
};
module.exports = { get(): object, set(patch): object /* merged+saved */, DEFAULTS, onChange(cb) };
```

## LLM client (main/llm.js)

```js
// Async generator of text deltas. Final stats delivered via onStats.
async function* chatStream({ messages, temperature, maxTokens, signal, onStats })
//   messages: [{role:'system'|'user'|'assistant', content:string}]
//   onStats({ ttftMs, tps, promptTokens, evalTokens })
async function fim({ prefix, suffix, maxTokens, signal }) // -> string (completion only, trimmed of stop junk)
async function embed(texts /* string[] */) // -> number[][] (ollama /api/embed, embedModel)
async function listModels() // -> { ollama: string[], gguf: string[] /* files in models/ */ }
async function health()     // -> { chat: bool, fim: bool, embed: bool, details: string }
```
- Ollama: chat via `POST /api/chat` stream:true; FIM via `POST /api/generate` with `prompt`+`suffix`
  (Ollama applies the model's FIM template); options num_ctx, num_thread, temperature; keep_alive.
- llamacpp: chat via `POST http://127.0.0.1:18091/v1/chat/completions` (stream SSE); FIM via
  `POST http://127.0.0.1:18092/infill` {input_prefix,input_suffix,n_predict}.
- Abort through `signal` must cancel the HTTP request.

## Servers (main/servers.js) — llamacpp only

```js
async function ensureRunning(settings) // starts/restarts chat server (:18091) and fim server (:18092) if settings changed
function stopAll()
function status() // -> { chat: 'stopped'|'starting'|'ready'|'error', fim: ..., log: string /* last 4 KB */ }
```
Chat server args: `-m <chatModel> --port 18091 -c <ctx> -t <threads> -ctk <kv> -ctv <kv> -fa on --jinja`
(+ `-md <draft> --draft-max 16 --draft-min 1` if draftModel, + `-ngl <gpuLayers>` for vulkan).

## Agent tool-call protocol (model output, parsed by main/toolparser.js)

Qwen3-Coder native XML format (the model is trained on it). Prose outside tool calls = chat text.
```
<tool_call>
<function=write_file>
<parameter=path>
src/player.gd
</parameter>
<parameter=content>
...file content...
</parameter>
</function>
</tool_call>
```
One leading and one trailing newline inside a `<parameter=...>` block are stripped.
The parser must be tolerant: also accept `<tool_call>{"name":..,"arguments":{..}}</tool_call>` JSON form,
missing `</tool_call>`, and text after the last call.

```js
class ToolStreamParser {
  constructor(handlers) // handlers: { onText(delta), onToolStart(name), onParamStart(tool, param),
                        //   onParamDelta(tool, param, delta), onParamEnd(tool, param, value),
                        //   onToolEnd({ name, params }) }
  push(chunk)   // feed streamed text; chunks can split tags anywhere
  end()         // flush; returns { calls: [{name, params}], text }
}
```

### Tools (main/tools.js) — all paths are relative to project root; escaping root is an error
| name | params | result text to model |
|---|---|---|
| read_file | path, start_line?, end_line? | numbered lines (max 400 lines per call) |
| list_dir | path? | entries, dirs end with `/`, ignores .git node_modules .godot etc. |
| search | query, regex? ('true'/'false'), glob? | `rg` matches `file:line: text`, max 60 |
| semantic_search | query | top 6 chunks from rag.search, with file:line ranges |
| write_file | path, content | "wrote N lines (+a −r)" |
| edit_file | path, old_str, new_str | exact unique match required; else error text listing why |
| run_command | command | needs user approval; cwd = root; timeout 120 s; output tail 6 KB + exit code |

The agent loop: system prompt + project summary (file tree, top 200 entries) + user msg (+ active file,
selection, @files). Stream model output, run each completed tool call, append results as a user message
`<tool_response>…</tool_response>`, repeat until a model turn contains no tool call or 25 steps or stop.
Mode `ask` = only read-only tools. Each model turn that writes = one checkpoint.

## Change tracking (main/changes.js)

```js
class ChangeTracker {
  constructor(rootGetter, fsops)
  beginCheckpoint(label) -> id                  // called once per agent step that writes
  recordWrite(relPath, newContent)              // snapshots baseline (first touch) + checkpoint pre-image, writes file
  list() -> [{ path, added, removed, hunks: [{ id, oldStart, oldLines, newStart, newLines, lines: ['+x','-y',' z'] }] }]
                                                // diff baseline -> current disk content (use `diff` package structuredPatch)
  acceptFile(path) / rejectFile(path)           // accept: baseline = current; reject: write baseline back (or delete if new)
  acceptHunk(path, hunkId) / rejectHunk(path, hunkId)
  acceptAll() / rejectAll()
  checkpoints() -> [{ id, label, time, files: [path] }]
  restoreCheckpoint(id)                         // restore all files to their pre-image at that checkpoint (and later ones undone)
}
```
Hunk ids are stable strings `${oldStart}:${newStart}` recomputed on every list().

## IPC (main/preload.js exposes window.api) — exact contract

```js
window.api = {
  // project & files
  openProjectDialog(): Promise<{root}|null>,
  openProject(path): Promise<{root}>,
  getRecentProjects(): Promise<string[]>,
  tree(): Promise<Node>,              // Node = {name, path /* rel, '' for root */, type:'dir'|'file', children?: Node[]}
  readFile(rel): Promise<string>,
  writeFile(rel, content): Promise<void>,
  onFsChanged(cb(paths[])),           // fs.watch on root (debounced 200 ms)

  // settings & models
  getSettings(): Promise<Settings>, setSettings(patch): Promise<Settings>,
  listModels(): Promise<{ollama[], gguf[]}>, health(): Promise<...>, serverStatus(): Promise<...>,

  // autocomplete
  fim({ prefix, suffix, path, requestId }): Promise<{ text, ms }>,
  cancelFim(requestId): void,

  // agent / chat
  chatSend({ text, mode /* 'agent'|'ask' */, activeFile, selection, files /* rel[] */ }): Promise<{ taskId }>,
  chatStop(taskId): void,
  chatReset(): void,                  // clears conversation history
  approveCommand(commandId, approved /* bool */): void,
  onAgentEvent(cb(event)),            // see events below

  // changes & checkpoints
  listChanges(), acceptFile(p), rejectFile(p), acceptHunk(p, id), rejectHunk(p, id), acceptAll(), rejectAll(),
  listCheckpoints(), restoreCheckpoint(id),

  // index
  buildIndex(): Promise<{files, chunks, ms}>, indexStatus(): Promise<{state, files, chunks, progress}>,
  onIndexProgress(cb({done, total})),

  // git
  gitStatus(): Promise<{ branch, files: [{path, index, work}] } | { notRepo: true }>,
  gitDiff(path?): Promise<string>, gitStage(path), gitUnstage(path), gitCommit(message): Promise<string>,

  // terminal
  termCreate({ cols, rows }): Promise<id>, termWrite(id, data), termResize(id, cols, rows), termKill(id),
  onTermData(cb(id, data)), onTermExit(cb(id, code)),
};
```

### Agent events (`onAgentEvent`) — `{ taskId, type, ... }`
| type | fields | UI reaction |
|---|---|---|
| `text` | delta | append to assistant message (markdown) |
| `activity` | kind ('think','read','list','search','semantic','write','edit','command','error'), message, path? | activity log line |
| `file-start` | path, op ('write'/'edit'), original (string, '' if new) | open/focus tab, highlight file in tree, status "AI is editing `path`" |
| `file-preview` | path, content (full proposed content so far) | update editor model, live inline diff (green added / red removed), reveal last changed line. Throttled by main to ≤ 20/s |
| `file-done` | path, ok, added, removed, error? | finalize; show accept/reject bar |
| `command-request` | commandId, command | approval card in chat (Run / Skip) |
| `command-output` | commandId, chunk | stream into card |
| `stats` | ttftMs, tps, promptTokens, evalTokens | footer "12.4 tok/s" |
| `changes` | — | refresh changes list |
| `done` | summary | end of task |
| `error` | message | show error |

## Rules for every worker
- Never fake results; surface errors in the UI with the reason (no silent fallbacks).
- Keep the UI responsive; all model calls cancellable.
- Dark, polished UI. German is not required in the UI (English labels), the user docs are German.

---

# v0.2 Redesign "Workbench" (2026-11-27)

Visual reference: `design/mockup.html` direction **A · Werkbank** (warm paper light mode / warm charcoal dark mode,
terracotta accent, serif headings "DejaVu Serif", UI font "Lato", code "JetBrainsMono Nerd Font"). **UI language: English**,
friendly plain wording ("The AI is writing in hud.gd", "Keep" / "Discard", "May I run this?"). The assistant has no persona
name; it is "AI" with a ✦ avatar. Both light and dark mode, toggle in the top bar, persisted in settings `theme: 'light'|'dark'|'system'`.

## New backend contract (additions)

### Settings additions
`theme: 'system'`, `autoCheck: true` (run problem checks after AI edits and on save), `allowedCommands: []` (command prefixes the
user chose to always allow, e.g. "godot --headless"), `godotPath` (auto-detected: `godot` on PATH or `~/.local/bin/godot`).

### Plan (agent ↔ UI)
The model is asked to start a multi-step task with a short plan and update it when a step is done:
```
<plan>
- [x] Read stats.gd and hud.gd
- [ ] Add hunger to stats.gd
- [ ] Draw the hunger bar in the HUD
</plan>
```
Parser: `<plan>` blocks are NOT shown as chat text; agent emits `{type:'plan', steps:[{text, done}], current /* index of first not-done */}`.
If the model never writes a plan, no plan card is shown (no fake plans).

### Problems
`main/problems.js`: `createProblems({ getRoot, settings, send })` → `{ check(paths?: rel[]) -> Promise<Problem[]>, list() -> Problem[] }`
`Problem = { path, line, col?, severity: 'error'|'warning', message, source: 'godot'|'python'|'node' }`.
- `.gd`: Godot headless parse check (use the method proven in eval/ — see eval/eval.py), only if `project.godot` exists.
- `.py`: `python3 -m py_compile`; `.js/.cjs/.mjs`: `node --check`.
- Runs after every agent write turn (changed files) and on save when `autoCheck`. Emits `problems:changed` with the full list.
- The agent receives new errors in its own files as part of the tool result of the write (so it can fix them itself), max 10 lines.

### History & continue
`state.json` gains `history: [{ root, request /* first 120 chars */, summary, files, time }]` (last 50) and
`lastPosition: { [root]: { path, line } }`.

### Command allowlist
`agent:approve` gets `(commandId, approved, alwaysAllowPrefix?)`; if a prefix is given it is added to `allowedCommands`.
Commands starting with an allowed prefix run without asking, but still show a card with output (marked "auto-approved").

### IPC additions (preload)
```
getProblems(): Promise<Problem[]>, checkProblems(paths?): Promise<Problem[]>, onProblems(cb(list)),
getHistory(): Promise<History[]>, getLastPosition(root): Promise<{path,line}|null>, setLastPosition(root, path, line),
approveCommand(commandId, approved, alwaysAllowPrefix?),   // extended
systemInfo(): Promise<{ freeRamGb, chatModel, fimModel, indexChunks }>,
```
Agent events added: `plan` (above), `problems` `{ list }` (also via onProblems).

---

# v0.3 "Run anything" + every language (2026-11-27)

Goal: when something is finished it can be started from the editor, for every programming language.
Installed toolchains on this PC (2026-11-27): python3 (+pygame), node/npm/npx/deno/bun/tsc, gcc/g++/cc/make/cmake,
cargo/rustc, go, java/javac, perl, bash, godot (~/.local/bin/godot). NOT installed: ruby, php, lua, dotnet, kotlin, dart,
swift, zig, ghc, elixir, R, julia … → show a friendly "not installed" hint with the Ubuntu install command; never install.

## main/runner.js
```js
createRunner({ getRoot, settings, terminals /* createTerminals instance */, send })
  detect(relFile?) -> Promise<RunPlan[]>      // ordered best-first; relFile = active file for "Run current file"
  run(planId | { command, cwd? }) -> Promise<{ runId, termId }>   // starts in a NEW pty terminal titled "▶ <label>"
  stop(runId) ; list() -> [{ runId, label, command, state:'running'|'exited', code, startedAt }]
  setProjectCommand(command|null)             // saved per project in .localcoder/run.json (gitignore-friendly)
RunPlan = { id, label /* "Godot game", "npm start", "python3 main.py", "cargo run" … */, command, cwd,
            kind: 'project'|'file', available: bool, missing?: 'ruby', installHint?: 'sudo apt install ruby-full', gui?: bool }
```
Detection (project level, first match wins, but return all candidates): saved project command → project.godot
(`godot --path .`, gui) → package.json scripts dev/start (npm run dev / npm start; if vite/next → also open URL hint)
→ Cargo.toml (`cargo run`) → go.mod (`go run .`) → CMakeLists.txt (`cmake -S . -B build && cmake --build build && run
the built executable if detectable`) → Makefile (`make run` if target exists else `make`) → pom.xml/build.gradle
(mvn exec / gradle run if available) → *.csproj (dotnet run) → pyproject/requirements + main.py/app.py/__main__.py
(`python3 main.py`, uses ./.venv/bin/python if present) → index.html (static → `python3 -m http.server <free port>` +
open http://127.0.0.1:<port> in the system browser via `xdg-open`, gui) → single entry files.
File level by extension (all common languages): .py python3, .js/.mjs/.cjs node, .ts/.tsx deno run/bun/`npx tsx`,
.sh bash, .c gcc -O2 -o /tmp/lc-run/x && run, .cpp g++ -std=c++20, .rs rustc, .go go run, .java java File.java,
.kt kotlinc, .cs dotnet-script, .rb ruby, .php php, .pl perl, .lua lua, .dart dart run, .swift swift, .zig zig run,
.hs runghc, .ex/.exs elixir, .r Rscript, .jl julia, .scala scala, .nim nim r, .cr crystal, .ml ocaml, .f90 gfortran,
.html → open in browser, .gd → run Godot project. `available` = toolchain found on PATH (or godotPath).
GUI programs (Godot, pygame, browsers) run with the user's DISPLAY/WAYLAND_DISPLAY (they SHOULD appear on screen —
this is the user pressing Run), started from the app's own process env.
Each run gets its own terminal so output and input (stdin) work; exit code shown; Stop kills the process group.

## Language checks (main/problems.js extension)
Add checkers when the tool exists: .ts/.tsx (`tsc --noEmit` on the file with sane flags, or deno check), .c/.h/.cpp
(`gcc/g++ -fsyntax-only`), .rs (`cargo check --message-format short` at project level when Cargo.toml exists, else
`rustc --error-format short --emit=metadata -o /tmp`), .go (`gofmt -e` + `go vet` at package level), .java (`javac -d /tmp/..`),
.sh (`bash -n`), .pl (`perl -c`), .rb (`ruby -c`), .php (`php -l`), .lua (`luac -p`), .json (JSON.parse in-process),
plus existing gd/py/js. Parse each tool's file:line:col: message format into Problem objects. Timeouts, never block UI.

## IPC additions (preload)
`runDetect(relFile?)`, `runStart(planIdOrCmd)`, `runStop(runId)`, `runList()`, `setRunCommand(cmd|null)`,
`onRunEvent(cb({type:'started'|'exited', runId, termId, label, code}))`.

## Agent
- Prompt: language-agnostic coding agent; choose idiomatic structure per language; when the user asks to build an app/game,
  make it runnable with the project's standard entry point (so the Run button finds it) and say how to run it.
- New tool `set_run_command(command)` (stores the project run command; no execution) so the AI can tell the Run button how
  to start what it built. Executing still only via run_command with approval.
- Agent `done` event gets `runnable: RunPlan|null` (best project plan after the task) so the UI can show "▶ Run it".

## UI
- Top bar: ▶ Run button (accent) with dropdown (all detected plans incl. unavailable ones greyed with install hint,
  "Run current file", "Edit run command…", Stop). F5 = run, Shift+F5 = stop. Running state: button turns into ■ Stop
  with a pulsing dot.
- Run output: a terminal tab "▶ <label>" in the bottom panel, auto-focused when a run starts; exit code line.
- Under the AI's final message when `runnable`: "▶ Run it" button.
- Monaco: map EVERY file extension Monaco knows (monaco.languages.getLanguages() extensions/filenames) + gdscript;
  language shown in status bar is clickable to change mode; file-type icons/colours for common languages.

---

# v0.4 Team mode (sub-agents with fresh context) + Live view (2026-11-27)

`main/team.js` `runTeam(agent, args)` — used by `Agent.run` when `mode === 'agent'` and setting `teamMode` (default on):
1. **Planner**: one plain model call (no tools) with project tree + task → `<plan>` with 1–5 steps (parsePlan). No plan → one worker with the whole task.
2. **Workers**: for each step a fresh `Agent` from `agent.spawnSub()` (same llm/tools/tracker/approvals, empty history, max 14 tool turns). It gets: the user's task, "ONLY step i of n", 1-line reports of earlier steps. Never two model calls at once.
3. **Reviewer**: plain call with task + unified diff of files changed during this run (tracker hunks before/after) → `LGTM` or `- path:line: problem` lines (max 5). Issues → exactly one **fixer** worker that must re-read each place and fix only real problems.
Limits: 45 min per team task, 5 steps, diff 7000 chars. Stop aborts the running worker and the team.
Events: forwarded worker events carry `agent: 'Worker 2/3'`; worker `done`/`plan` are swallowed; new `subagent {role, state:'start'|'done', label, index, total, step?, seconds?, issues?}`, `team-stats {seconds, tokens, tps, maxContext, calls, workers}`, final `done {summary, team, review:'ok'|'issues'|'skipped', runnable}`. `stats` events now carry `ctxTokens` (estimate of the context sent).
UI: chat shows helper rows + a team card; Live view header shows the active helper; Settings → "Team mode" switch.
Benchmark: `node scripts/bench-team.js [--rounds 2]` → `eval/results/team-ab.json` (single vs team, same tasks, checks decide success).

`renderer/live.js` — Live view (top switch Editor | Live | Home): replays `file-start/preview/done` as typing (common prefix/suffix, types the middle), green/red diff, file chips, plan, AI text, steps; follow/pause; optional auto-open.

---

# v0.5 Finish pass (2026-11-28)

## Speed
- **One system prompt per team task** (`Agent.buildSystem(root, mode)`; team passes it to every worker as `run({ system })`).
  The planner uses the *same* system prompt (its role and rules go into the user message, `PLANNER_RULES`), so planner and
  all workers send a byte-identical opening; the project tree is frozen at the start of the team task. Task-specific text
  (step, earlier reports, "Files created or changed so far in this task: …") goes last. Ollama 0.40.5 runs llama-server
  with a RAM prompt cache: measured cold 1426-token prompt 15.8 s TTFT, same prefix again 0.1–0.5 s, even after an unrelated
  prompt in between.
- **Adaptive team** (setting `adaptiveTeam`, default true): `classifyTask()` → small = exactly one file (named, attached or
  the active file), ≤ 300 chars, ≤ 3 sentences → no planner (`subagent {role:'planner', state:'skipped', reason}`).
  Reviewer skipped when the change is tiny (1 file, ≤ 6 changed lines, checks clean) or verified (checks clean + tests passed,
  and if the request mentions tests, a test file was changed) → `subagent {role:'reviewer', state:'skipped', reason}`.
- Workers get small files named in their step attached (≤ 200 lines, max 3; fixer: files named in the issue list) → no
  `read_file` turn per file. In multi-step teams with a test suite workers are told not to run the whole suite themselves
  (the team runs it once afterwards; the baseline trace had 14 suite runs in 3 tasks, one model turn each).
- Vulkan for short contexts: investigated, **not built** (see report / ANLEITUNG): it would need a second copy of the 15 GB
  model in memory or a reload on every switch.

## Quality
- **Evidence before review** (`main/verify.js`, setting `verifyBeforeReview`, default true):
  `detectTests(root)` → `npm test --silent` | `node --test` | `python3 -m pytest -q -x -p no:cacheprovider` (unittest fallback)
  | `cargo test --offline -q` | `go test ./...`. `gatherEvidence()` runs problems checks (incl. gdlint and the 30-frame
  Godot run, reused when the worker's own Godot check is newer than its last write) + the tests (120 s, no DISPLAY, no
  bytecode/pytest cache, cargo target outside the project, `NODE_TEST_CONTEXT` unset; files a test run changes are recorded
  by the tracker). Reviewer and fixer get the real output. Failing checks/tests always lead to the one fixer run, even if the
  reviewer said LGTM or was skipped; after a fix the evidence is gathered once more so the final status is real.
  Events: `subagent {role:'verify', state:'start'|'done', label:'Checks', clean, tests:'pass'|'fail'|'none', summary, after?:'fix'}`;
  team `done` gains `verify {clean, tests, summary}` and `reviewReason`.
- **gdlint** (`main/gdlint.js`, in-process, < 0.5 s for a real project with 98 scripts): unknown InputMap actions (project.godot `[input]`,
  `ui_*`, `InputMap.add_action("x")`, data-driven `add_action(var)` files count all their literals), `$Node`/`get_node()`/
  `%Unique` paths missing in the scene the script is attached to (instanced sub-scenes and names assigned in code are
  accepted), Godot 3 syntax/APIs (onready, export, yield, setget, 3-arg connect, KinematicBody, instance(), rand_range …),
  GDScript inside `.py`. Problems use `source: 'gdlint'`. `problems.lint(paths)` runs it alone; `problems.check()` runs it for
  `.gd` files too; the agent gets gdlint errors right in the result of the write. 0 false alarms on two real Godot projects.
- Prompt facts: the system prompt ends with the project's InputMap actions (Godot projects); the user message carries
  "Godot scene facts" (node tree of the scene a named/active `.gd` file is attached to).
- **Robustness** (from traces): `BracketNormalizer` turns the drifted `[edit_file]` / `[parameter=x]` format into real tool
  XML while streaming (and the history stores the XML); every agent turn has `maxTokens: 8192`; > 6000 chars of prose
  without a tool call (agent mode) or a looping tail is cut off, kept short in the history and answered with a corrective nudge.
- **Only new problems go to the model**: problem keys (`path|message`) known before the task, and gdlint problems the file's
  tracker baseline already had (`gdlint.lintSource`), are dropped in what the agent, reviewer and fixer see
  (`verify.newErrorLines/filterNew`). The Problems tab still lists everything. (Bench: the agent "fixed" pre-existing
  InputMap calls instead of only adding the requested jump.)
- The loop detector only looks at prose, never inside a tool call (a written file may repeat lines).
- **Re-check loop guard**: a read-only call (same name + params) made a 3rd time since the last write, also when alternating
  with another one, or the same paragraph 3× in a row, ends the run with what the model already said (`activity info`
  "only re-checking work that is already done"); at the 2nd repeat the result carries a "do not run it again" note. Workers
  are told to answer in one line when an earlier step already did their part. (Demo: a worker looped 14 turns, 3.7 min.)
- `BracketNormalizer` also repairs `<function/name>` / `<function name>` openings and `[path]` / `<path>` / `<path>x</path>` /
  `</path>` parameter drift (known parameter names only, never a name already given in that call, so `<path>` inside a
  file's content stays).
- **No stubs**: agent rule forbids placeholders; `write_file(path, content, append?)` (`append=true` appends, for files over
  ~300 lines); `looksLikeStub(rel, content)` (code files with ≥ 2 placeholder lines and almost no real code) appends a
  one-time "only a skeleton, write the full implementation" note; planner rule: no skeleton-only steps; turn cap 12288.
- Reviewer skip (tiny or test-verified) additionally requires that every file the request names was changed.
- `edit_file` with identical old/new text that is already in the file answers "this change is already done, continue".
- `stats` events carry `promptMs` (server prompt-read time; small on a cache hit).

## Product
- **Setup check** (`main/firstrun.js`, IPC `sys:setupCheck` → `window.api.setupCheck()` →
  `{ ok, checks: [{ id, label, status: 'ok'|'warn'|'fail', detail, fix? }] }`): Ollama, chat/autocomplete/index model,
  Godot 4, ripgrep, git, python3, Chromium sandbox, free memory. Never installs. Renderer `renderer/setup.js`: modal
  `#setup-modal` (`#setup-again`, `#setup-close`) opens at startup only when a check fails; first start without problems →
  toast + Home card `#home-setup`; also in Settings (`#set-setup`) and the palette.
- **Live view**: replay of the last finished task's file edits (`#live-replay`, speed `#live-speed` 0.5×–10×, 60 chars/s at 1×),
  clickable step timeline `#live-timeline .lv-tl-i` (helpers, edits, commands, checks; an edit shows that edit's before/after),
  caret decoration every frame, line-diff decorations throttled to 8× their measured cost (45–700 ms).
- Settings additions: `adaptiveTeam: true`, `verifyBeforeReview: true`.
- Chat plan card folds (`#plan-toggle`, header click): folded shows only the current step + progress bar; stored in
  `localStorage['lc.planOpen']`. `LC.chat.onEvent` is exposed for model-free UI screenshots.
- `llm.health()` waits up to 8 s for `/api/tags` and retries once (busy CPU right after a generation).
- Launcher `local-coder.sh`: checks node_modules / Electron binary / node-pty build, unsets `ELECTRON_RUN_AS_NODE`,
  logs to `~/.cache/local-coder/launcher.log`, desktop notification on fatal errors. Runs with `LOCAL_CODER_CONFIG_DIR`
  use `<dir>/chromium` as Chromium profile (tests never share state with the user's app).
- E2E drivers only clean up processes of their own run (Electron with their config dir / CDP port, their Xvfb; exe checked
  via `/proc/PID/exe`), never the user's app. `scripts/e2e-godot-project.js`: port 9343, refuses a busy port, project copy in
  `~/.cache/local-coder-e2e/project-copy` (created by rsync + git commit "base" when missing or with `--fresh-copy`).
  `scripts/probe-vulkan.js`: A3 measurement, unloads the Ollama model first, Vulkan llama-server on :18091 with `-c 4096`.
- Scripts: `scripts/ui-shots.js` (port 9342, no model: screenshots + Live typing frame times; `--perf-only`, `--app <dir>`),
  `scripts/bench-team.js` logs every model call (`calls[]`, `firstTurnTtft[]`).

## 2026-11-28 additions

- `main/web.js`: `web_search` (DuckDuckGo HTML GET, honest UA `Local-Coder/0.5`, ≥ 3 s between searches, per-session cache) and `fetch_url` (http(s) only, private/LAN addresses refused, HTML→text, 6000 chars). Both are read-only tools (also in Ask mode), listed in the system prompt only when the `webSearch` setting is on (default on, user decision). A bot check (HTTP 202 / anomaly page) is reported to the model with a "read the docs with fetch_url" hint; never worked around.
- `main/chatlog.js`: per-task Markdown log in `<root>/.local-coder/chat-YYYY-MM-DD.md` (`saveChatLog`).
- Renderer: Build-mode turns put text bubbles and non-error rows into `details.think-box` (closed by default, `localStorage lc.thinkOpen`); errors, cards and the final `.bubble.answer` stay outside.
- `problems.js`: `godotDirOf()` finds the nearest `project.godot` (subfolder projects); `mainSceneProblems()` reports a missing or broken `run/main_scene` as a gdlint error on that `project.godot`; the Godot run uses the sub-root and prefixes paths. `fs:read` returns `{ok,error}` instead of throwing.
- `main/knowledge.js`: packs `ui-design`, `game`, `godot`, `python` (≤ ~380 tokens each, max 2) picked from task words (+ project files, except `game`), appended to the worker's user message (not the system prompt, to keep the prompt cache) and to the planner prompt.
- `gdlint.lintScene()`: .tscn errors (format<3, ExtResource with ≠1 arg or unknown id, resource types as nodes, missing parent path, missing ext_resource file, rect_*). `mainSceneProblems` also flags config_version<5. `problems` kind `html`: missing local src/href files.
- `main/pagecheck.js` (Electron only): hidden offscreen sandboxed BrowserWindow in a throwaway session (file:/https: only, no LAN), loads the page, presses keys (default Space, Enter, ArrowDown), reports visible text (computed-style aware, not innerText), JS console errors, drawn share and motion (capturePage sampling) at 1.2 s / +1.5 s / +2.5 s; flags "game over within 1.5 s without input" and blank pages. Tool `check_page(path, keys?)`; `gatherEvidence({ pageCheck })` runs it on up to 2 touched .html files and turns JS errors / self-ending games into checker errors.
- Team step guard: `laterFiles` (new files named only by a later plan step → that step number) is passed to each worker; `write_file`/`edit_file` refuse them.
