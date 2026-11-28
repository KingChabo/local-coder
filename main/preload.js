'use strict';
/*
 * Preload bridge: exposes window.api (see ARCHITECTURE.md).
 *
 * IPC channels (ns:method). invoke = request/response, send = fire-and-forget, on = main -> renderer.
 *   invoke  project:openDialog, project:open, project:recent, project:current, project:tree
 *   on      project:changed ({root})
 *   invoke  fs:read, fs:write
 *   on      fs:changed (paths[])
 *   invoke  settings:get, settings:set
 *   invoke  llm:listModels, llm:health, servers:status
 *   invoke  llm:fim ({prefix,suffix,path,requestId})      send  llm:cancelFim (requestId)
 *   invoke  agent:send ({text,mode,activeFile,selection,files}) -> {taskId}
 *   send    agent:stop (taskId), agent:reset, agent:approve (commandId, approved, alwaysAllowPrefix?)
 *   invoke  problems:get, problems:check (paths?)      on  problems:changed (list)
 *   invoke  history:get (newest first), position:get (root), position:set (root, path, line), sys:info, sys:setupCheck
 *   on      agent:event (event)
 *   invoke  changes:list, changes:acceptFile, changes:rejectFile, changes:acceptHunk, changes:rejectHunk,
 *           changes:acceptAll, changes:rejectAll, checkpoints:list, checkpoints:restore
 *   invoke  index:build, index:status        on  index:progress ({done,total})
 *   invoke  git:status, git:diff, git:stage, git:unstage, git:commit
 *   invoke  term:create ({cols,rows})        send  term:write, term:resize, term:kill
 *   on      term:data (id,data), term:exit (id,code)
 */
const { contextBridge, ipcRenderer } = require('electron');

const invoke = (ch) => (...args) => ipcRenderer.invoke(ch, ...args);
const send = (ch) => (...args) => { ipcRenderer.send(ch, ...args); };
function on(ch, cb) {
  const h = (_e, ...args) => cb(...args);
  ipcRenderer.on(ch, h);
  return () => ipcRenderer.removeListener(ch, h);
}

contextBridge.exposeInMainWorld('api', {
  // project & files
  openProjectDialog: invoke('project:openDialog'),
  openProject: invoke('project:open'),
  getRecentProjects: invoke('project:recent'),
  // extras (not in ARCHITECTURE.md): current project at startup + switch notifications
  getCurrentProject: invoke('project:current'),
  onProjectChanged: (cb) => on('project:changed', cb),
  tree: invoke('project:tree'),
  readFile: async (rel) => { const r = await ipcRenderer.invoke('fs:read', rel); if (!r || !r.ok) throw new Error((r && r.error) || 'read failed'); return r.content; },
  writeFile: invoke('fs:write'),
  onFsChanged: (cb) => on('fs:changed', cb),

  // settings & models
  getSettings: invoke('settings:get'),
  setSettings: invoke('settings:set'),
  listModels: invoke('llm:listModels'),
  health: invoke('llm:health'),
  serverStatus: invoke('servers:status'),

  // autocomplete
  fim: invoke('llm:fim'),
  cancelFim: send('llm:cancelFim'),

  // agent / chat
  chatSend: invoke('agent:send'),
  chatStop: send('agent:stop'),
  chatReset: send('agent:reset'),
  approveCommand: send('agent:approve'),  // (commandId, approved, alwaysAllowPrefix?)
  onAgentEvent: (cb) => on('agent:event', cb),

  // problems, history, position, system
  getProblems: invoke('problems:get'),
  checkProblems: invoke('problems:check'),
  onProblems: (cb) => on('problems:changed', cb),
  getHistory: invoke('history:get'),
  getLastPosition: invoke('position:get'),
  setLastPosition: invoke('position:set'),
  systemInfo: invoke('sys:info'),
  setupCheck: invoke('sys:setupCheck'),     // -> { ok, checks: [{ id, label, status: 'ok'|'warn'|'fail', detail, fix? }] }

  // run anything
  runDetect: invoke('run:detect'),          // (relFile?) -> RunPlan[]
  runStart: invoke('run:start'),            // (planId | {command, cwd?}) -> {runId, termId}
  runStop: invoke('run:stop'),              // (runId)
  runList: invoke('run:list'),
  setRunCommand: invoke('run:setCommand'),  // (cmd|null)
  onRunEvent: (cb) => on('run:event', cb),  // {type:'started'|'exited', runId, termId, label, title, code}
  termBacklog: invoke('term:backlog'),      // (termId) -> output so far of a run terminal (race-free tab opening)

  // changes & checkpoints
  listChanges: invoke('changes:list'),
  acceptFile: invoke('changes:acceptFile'),
  rejectFile: invoke('changes:rejectFile'),
  acceptHunk: invoke('changes:acceptHunk'),
  rejectHunk: invoke('changes:rejectHunk'),
  acceptAll: invoke('changes:acceptAll'),
  rejectAll: invoke('changes:rejectAll'),
  listCheckpoints: invoke('checkpoints:list'),
  restoreCheckpoint: invoke('checkpoints:restore'),

  // index
  buildIndex: invoke('index:build'),
  indexStatus: invoke('index:status'),
  onIndexProgress: (cb) => on('index:progress', cb),

  // git
  gitStatus: invoke('git:status'),
  gitDiff: invoke('git:diff'),
  gitStage: invoke('git:stage'),
  gitUnstage: invoke('git:unstage'),
  gitCommit: invoke('git:commit'),

  // terminal
  termCreate: invoke('term:create'),
  termWrite: send('term:write'),
  termResize: send('term:resize'),
  termKill: send('term:kill'),
  onTermData: (cb) => on('term:data', cb),
  onTermExit: (cb) => on('term:exit', cb),
});
