'use strict';
const { app, BrowserWindow, dialog, ipcMain, Menu } = require('electron');
const fs = require('fs');
const os = require('os');
const path = require('path');

app.setName('local-coder');

const APP_DIR = path.join(__dirname, '..');
const STATE_DIR = process.env.LOCAL_CODER_CONFIG_DIR || path.join(os.homedir(), '.config', 'local-coder');
// Test/E2E runs with their own config dir also get their own Chromium profile (localStorage, cache, singleton lock),
// so they never share state with the user's running app.
if (process.env.LOCAL_CODER_CONFIG_DIR) app.setPath('userData', path.join(process.env.LOCAL_CODER_CONFIG_DIR, 'chromium'));
const STATE_FILE = path.join(STATE_DIR, 'state.json');
const MAX_RECENT = 10;

// Wayland/Hyprland: let Chromium pick the right backend; WM class = local-coder
app.commandLine.appendSwitch('ozone-platform-hint', 'auto');

let win = null;
let projectRoot = null;
let state = { lastProject: null, recent: [], history: [], lastPosition: {} };

// modules (loaded in loadModules so a failure shows a dialog naming the module)
let settings, llm, servers, Agent, ChangeTracker;
let fsops, rag, git, terminals, problems, sysinfo, hist, tools, runner;
let tracker = null;
let agent = null;
let stopWatch = null;

// agent task bookkeeping
const tasks = new Map();         // taskId -> AbortController
const fimRequests = new Map();   // requestId -> AbortController
const approvals = new Map();     // commandId -> resolve(bool)
let nextTask = 1;
let nextCommand = 1;

// ---------- state ----------
function loadState() {
  try {
    state = hist.normalizeState(JSON.parse(fs.readFileSync(STATE_FILE, 'utf8')));
  } catch { /* first run */ }
}

function saveState() {
  try {
    fs.mkdirSync(STATE_DIR, { recursive: true });
    fs.writeFileSync(STATE_FILE, JSON.stringify(state, null, 2));
  } catch (e) {
    console.error('Cannot save state:', e.message);
  }
}

function isDir(p) {
  try { return fs.statSync(p).isDirectory(); } catch { return false; }
}

// ---------- helpers ----------
function sendToWin(channel, ...args) {
  if (win && !win.isDestroyed() && !win.webContents.isDestroyed()) win.webContents.send(channel, ...args);
}

function loadModules() {
  const load = (name) => {
    try { return require(name); } catch (e) {
      const err = new Error(`Module "${name}" failed to load:\n${e && e.stack ? e.stack : e}`);
      err.moduleName = name;
      throw err;
    }
  };
  settings = load('./settings');
  llm = load('./llm');
  servers = load('./servers');
  ({ Agent } = load('./agent'));
  ({ ChangeTracker } = load('./changes'));
  const { createFsOps } = load('./fsops');
  const { createRag } = load('./rag');
  const { createGit } = load('./git');
  const { createTerminals } = load('./terminal');
  const { createProblems } = load('./problems');
  const { createRunner } = load('./runner');
  hist = load('./history');
  tools = load('./tools');
  sysinfo = load('./sysinfo');

  const getRoot = () => projectRoot;
  fsops = createFsOps(getRoot);
  rag = createRag({ getRoot, fsops, embed: (texts) => llm.embed(texts) });
  git = createGit(getRoot);
  terminals = createTerminals({ send: sendToWin, getRoot });
  problems = createProblems({ getRoot, settings, send: sendToWin });
  runner = createRunner({ getRoot, settings, terminals, send: sendToWin });
}

function newTracker() {
  tracker = new ChangeTracker(() => projectRoot, fsops);
}

const taskInfo = new Map(); // taskId -> { request, files:Set } for the history
const chatLog = require('./chatlog').createChatLog({ enabled: () => settings.get().saveChatLog !== false });

function onAgentEvent(ev) {
  sendToWin('agent:event', ev);
  chatLog.event(ev);
  const info = ev && taskInfo.get(ev.taskId);
  if (!info) return;
  if (ev.type === 'file-done' && ev.ok && ev.path) info.files.add(ev.path);
  if (ev.type === 'done') {
    taskInfo.delete(ev.taskId);
    if (ev.summary === 'busy' || ev.summary === 'no project') return;
    hist.addHistory(state, { root: info.root, request: info.request, summary: ev.summary, files: [...info.files] });
    saveState();
  }
}

function newAgent() {
  agent = new Agent({
    getRoot: () => projectRoot,
    llm,
    rag,
    tracker,
    problems,
    runner,
    autoCheck: () => settings.get().autoCheck !== false,
    teamMode: () => settings.get().teamMode !== false,
    adaptiveTeam: () => settings.get().adaptiveTeam !== false,
    verifyBeforeReview: () => settings.get().verifyBeforeReview !== false,
    web: require('./web').createWeb({ enabled: () => settings.get().webSearch !== false }),
    webSearch: () => settings.get().webSearch !== false,
    pageCheck: require('./pagecheck').createPageCheck(),
    getAllowedCommands: () => settings.get().allowedCommands || [],
    emit: onAgentEvent,
    requestApproval: ({ commandId, command }) => new Promise((resolve) => {
      const id = commandId != null ? commandId : `cmd${nextCommand++}`;
      approvals.set(id, resolve);
    }),
  });
}

function stopAllTasks() {
  for (const ac of tasks.values()) { try { ac.abort(); } catch { /* ignore */ } }
  tasks.clear();
  for (const resolve of approvals.values()) { try { resolve(false); } catch { /* ignore */ } }
  approvals.clear();
}

function startWatcher() {
  if (stopWatch) { try { stopWatch(); } catch { /* ignore */ } stopWatch = null; }
  if (!projectRoot) return;
  try {
    stopWatch = fsops.watch((paths) => sendToWin('fs:changed', paths));
  } catch (e) {
    console.error(e.message);
  }
}

function setProject(p) {
  const root = path.resolve(p);
  if (!isDir(root)) throw new Error(`Not a directory: ${p}`);
  stopAllTasks();
  if (runner) runner.stopAll();
  if (problems) problems.reset();
  projectRoot = fs.realpathSync(root);
  state.lastProject = projectRoot;
  state.recent = [projectRoot, ...state.recent.filter(r => r !== projectRoot)].slice(0, MAX_RECENT);
  saveState();
  newTracker();
  newAgent();
  rag.load();
  startWatcher();
  if (win && !win.isDestroyed()) win.setTitle(`Local Coder — ${path.basename(projectRoot)}`);
  sendToWin('project:changed', { root: projectRoot });
  return { root: projectRoot };
}

function startServersIfNeeded() {
  try {
    const s = settings.get();
    if (s.backend === 'llamacpp') {
      Promise.resolve(servers.ensureRunning(s)).catch(e => console.error('servers.ensureRunning:', e.message));
    }
  } catch (e) {
    console.error('servers:', e.message);
  }
}

function cliProject() {
  const args = process.argv.slice(app.isPackaged ? 1 : 2).filter(a => !a.startsWith('-'));
  for (const a of args) {
    const p = path.resolve(a);
    if (isDir(p)) return p;
  }
  return null;
}

// ---------- IPC ----------
function registerIpc() {
  const h = (ch, fn) => ipcMain.handle(ch, async (_e, ...args) => fn(...args));
  const on = (ch, fn) => ipcMain.on(ch, (_e, ...args) => {
    try { fn(...args); } catch (e) { console.error(`${ch}:`, e.message); }
  });

  // project & files
  h('project:openDialog', async () => {
    const r = await dialog.showOpenDialog(win, {
      title: 'Open project folder',
      properties: ['openDirectory', 'createDirectory'],
      defaultPath: projectRoot || os.homedir(),
    });
    if (r.canceled || !r.filePaths[0]) return null;
    return setProject(r.filePaths[0]);
  });
  h('project:open', (p) => setProject(p));
  h('project:recent', () => state.recent.filter(isDir));
  h('project:current', () => (projectRoot ? { root: projectRoot } : null));
  h('project:tree', () => (projectRoot ? fsops.tree() : { name: '', path: '', type: 'dir', children: [] }));
  // returns { ok, content | error }: a missing file is normal while the AI is creating it, and a thrown error would
  // make Electron print a stack trace for every such look-up (18 in one user run). preload turns it back into a throw.
  h('fs:read', (rel) => { try { return { ok: true, content: fsops.readFile(rel) }; } catch (e) { return { ok: false, error: e.message }; } });
  h('fs:write', (rel, content) => {
    fsops.writeFile(rel, content);
    if (problems && settings.get().autoCheck !== false) problems.check([rel]).catch((e) => console.warn('problems:', e.message));
  });

  // problems, history, position, system info
  h('problems:get', () => (problems ? problems.list() : []));
  h('problems:check', (paths) => (problems ? problems.check(Array.isArray(paths) ? paths : undefined) : []));
  h('history:get', () => state.history.slice().reverse()); // newest first
  h('position:get', (root) => hist.getLastPosition(state, root || projectRoot));
  h('position:set', (root, p, line) => { hist.setLastPosition(state, root || projectRoot, p, line); saveState(); });
  h('sys:info', () => sysinfo.systemInfo({ settings, rag }));
  h('sys:setupCheck', () => require('./firstrun').runChecks({ settings, appDir: path.join(__dirname, '..'), sandboxed: !app.commandLine.hasSwitch('no-sandbox') }));

  // run anything
  h('run:detect', (relFile) => runner.detect(relFile || undefined));
  h('run:start', (planIdOrCmd) => runner.run(planIdOrCmd));
  h('run:stop', (runId) => runner.stop(runId));
  h('run:list', () => runner.list());
  h('run:setCommand', (cmd) => runner.setProjectCommand(cmd));
  h('term:backlog', (id) => terminals.backlog(id));

  // settings & models
  h('settings:get', () => settings.get());
  h('settings:set', (patch) => {
    return settings.set(patch); // settings.onChange (registered at startup) restarts llama servers
  });
  h('llm:listModels', () => llm.listModels());
  h('llm:health', () => llm.health());
  h('servers:status', () => servers.status());

  // autocomplete
  h('llm:fim', async ({ prefix, suffix, path: p, requestId } = {}) => {
    const t0 = Date.now();
    const ac = new AbortController();
    if (requestId != null) {
      const prev = fimRequests.get(requestId);
      if (prev) prev.abort();
      fimRequests.set(requestId, ac);
    }
    try {
      const text = await llm.fim({ prefix, suffix, path: p, maxTokens: settings.get().autocompleteMaxTokens, signal: ac.signal });
      return { text: ac.signal.aborted ? '' : (text || ''), ms: Date.now() - t0 };
    } catch (e) {
      if (ac.signal.aborted || e.name === 'AbortError') return { text: '', ms: Date.now() - t0, cancelled: true };
      throw e;
    } finally {
      if (requestId != null && fimRequests.get(requestId) === ac) fimRequests.delete(requestId);
    }
  });
  on('llm:cancelFim', (requestId) => {
    const ac = fimRequests.get(requestId);
    if (ac) { ac.abort(); fimRequests.delete(requestId); }
  });

  // agent / chat
  h('agent:send', (req = {}) => {
    if (!projectRoot) throw new Error('Open a project first');
    const taskId = `t${nextTask++}`;
    taskInfo.set(taskId, { root: projectRoot, request: req.text, files: new Set() });
    chatLog.start(taskId, { root: projectRoot, request: req.text, mode: req.mode });
    const ac = new AbortController();
    tasks.set(taskId, ac);
    const currentAgent = agent;
    Promise.resolve()
      .then(() => currentAgent.run({
        taskId,
        text: req.text,
        mode: req.mode === 'ask' ? 'ask' : 'agent',
        activeFile: req.activeFile,
        selection: req.selection,
        files: req.files || [],
        signal: ac.signal,
      }))
      .catch((e) => {
        if (ac.signal.aborted && (e.name === 'AbortError')) return;
        sendToWin('agent:event', { taskId, type: 'error', message: e && e.message ? e.message : String(e) });
      })
      .finally(() => { tasks.delete(taskId); });
    return { taskId };
  });
  on('agent:stop', (taskId) => {
    const ac = tasks.get(taskId);
    if (ac) ac.abort();
    for (const resolve of approvals.values()) resolve(false);
    approvals.clear();
  });
  on('agent:reset', () => {
    stopAllTasks();
    if (projectRoot) newAgent();
  });
  on('agent:approve', (commandId, approved, alwaysAllowPrefix) => {
    if (approved && alwaysAllowPrefix) {
      const pre = tools.normalizePrefix(alwaysAllowPrefix);
      if (pre) {
        const cur = settings.get().allowedCommands || [];
        if (!cur.includes(pre)) settings.set({ allowedCommands: [...cur, pre] });
      }
    }
    const resolve = approvals.get(commandId);
    if (resolve) { approvals.delete(commandId); resolve(!!approved); }
  });

  // changes & checkpoints
  const needTracker = () => { if (!tracker) throw new Error('Open a project first'); return tracker; };
  h('changes:list', () => (tracker ? tracker.list() : []));
  h('changes:acceptFile', (p) => needTracker().acceptFile(p));
  h('changes:rejectFile', (p) => needTracker().rejectFile(p));
  h('changes:acceptHunk', (p, id) => needTracker().acceptHunk(p, id));
  h('changes:rejectHunk', (p, id) => needTracker().rejectHunk(p, id));
  h('changes:acceptAll', () => needTracker().acceptAll());
  h('changes:rejectAll', () => needTracker().rejectAll());
  h('checkpoints:list', () => (tracker ? tracker.checkpoints() : []));
  h('checkpoints:restore', (id) => needTracker().restoreCheckpoint(id));

  // index
  h('index:build', () => rag.build((p) => sendToWin('index:progress', p)));
  h('index:status', () => rag.status());

  // git
  h('git:status', () => git.status());
  h('git:diff', (p) => git.diff(p));
  h('git:stage', (p) => git.stage(p));
  h('git:unstage', (p) => git.unstage(p));
  h('git:commit', (m) => git.commit(m));

  // terminal
  h('term:create', ({ cols, rows } = {}) => terminals.create({ cols, rows, cwd: projectRoot || os.homedir() }));
  on('term:write', (id, data) => terminals.write(id, data));
  on('term:resize', (id, cols, rows) => terminals.resize(id, cols, rows));
  on('term:kill', (id) => terminals.kill(id));
}

// ---------- window ----------
function createWindow() {
  win = new BrowserWindow({
    width: 1500,
    height: 950,
    backgroundColor: '#0f1117',
    title: 'Local Coder',
    icon: path.join(APP_DIR, 'assets', 'icon.svg'),
    show: false,
    webPreferences: {
      preload: path.join(__dirname, 'preload.js'),
      contextIsolation: true,
      nodeIntegration: false,
      sandbox: true,
    },
  });
  Menu.setApplicationMenu(null);
  win.removeMenu();
  win.once('ready-to-show', () => win.show());
  win.on('page-title-updated', (e) => e.preventDefault());

  win.webContents.on('before-input-event', (event, input) => {
    if (input.type !== 'keyDown') return;
    const key = input.key.toLowerCase();
    if (key === 'f12' || (input.control && input.shift && key === 'i')) {
      win.webContents.toggleDevTools();
      event.preventDefault();
    } else if (input.control && !input.shift && !input.alt && key === 'r') {
      win.webContents.reload();
      event.preventDefault();
    } else if (input.control && input.shift && key === 'r') {
      win.webContents.reloadIgnoringCache();
      event.preventDefault();
    }
  });

  // external links open nowhere inside the app
  win.webContents.setWindowOpenHandler(() => ({ action: 'deny' }));
  win.webContents.on('will-navigate', (e, url) => {
    if (!url.startsWith('file://')) e.preventDefault();
  });

  win.on('closed', () => { win = null; });
  win.loadFile(path.join(APP_DIR, 'renderer', 'index.html'));
}

function shutdown() {
  stopAllTasks();
  if (problems) problems.cancel();
  if (runner) { try { runner.stopAll(); } catch { /* ignore */ } }
  if (stopWatch) { try { stopWatch(); } catch { /* ignore */ } }
  if (terminals) { try { terminals.killAll(); } catch { /* ignore */ } }
  if (servers && typeof servers.stopAll === 'function') { try { servers.stopAll(); } catch { /* ignore */ } }
}

app.whenReady().then(() => {
  try {
    loadModules();
  } catch (e) {
    dialog.showErrorBox(`Local Coder: module ${e.moduleName || '?'} failed`, e.message);
    app.exit(1);
    return;
  }
  loadState();
  registerIpc();
  const initial = cliProject() || (state.lastProject && isDir(state.lastProject) ? state.lastProject : null);
  if (initial) {
    try { setProject(initial); } catch (e) { console.error('Cannot open project:', e.message); }
  }
  createWindow();
  startServersIfNeeded();
  try {
    if (typeof settings.onChange === 'function') settings.onChange(() => startServersIfNeeded());
  } catch { /* ignore */ }
}).catch((e) => {
  dialog.showErrorBox('Local Coder failed to start', e && e.stack ? e.stack : String(e));
  app.exit(1);
});

app.on('window-all-closed', () => { app.quit(); });
app.on('before-quit', shutdown);
