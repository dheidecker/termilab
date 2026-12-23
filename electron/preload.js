const { contextBridge, ipcRenderer, webUtils } = require('electron');

/**
 * Unwrap the { success, data, error } envelope produced by wrapHandler()
 * in ipc-handlers.js so renderer code receives raw data.
 */
async function invoke(channel, ...args) {
  const result = await ipcRenderer.invoke(channel, ...args);
  if (result && typeof result === 'object' && 'success' in result) {
    if (!result.success) throw new Error(result.error || 'Unknown error');
    return result.data;
  }
  return result;
}

contextBridge.exposeInMainWorld('electronAPI', {
  /**
   * Exposed synchronously so the renderer can branch on the platform during its
   * first paint. The `system:info` channel also reports this, but it is async:
   * using it for layout makes the window controls flash on the wrong side.
   */
  platform: process.platform,

  // ─── SSH ──────────────────────────────────────────────
  ssh: {
    connect: (config) => invoke('ssh:connect', config),
    disconnect: (sessionId) => invoke('ssh:disconnect', sessionId),
    sendData: (sessionId, data) => ipcRenderer.send('ssh:send-data', sessionId, data),
    resize: (sessionId, cols, rows) => ipcRenderer.send('ssh:resize', sessionId, cols, rows),
    onData: (callback) => {
      const listener = (event, sessionId, data) => callback(sessionId, data);
      ipcRenderer.on('ssh:data', listener);
      return listener;
    },
    /* info: {reason: exited|replaced|killed|gone|error|lost|closed} (older
       mains send nothing) */
    onClose: (callback) => {
      const listener = (event, sessionId, info) => callback(sessionId, info || {});
      ipcRenderer.on('ssh:close', listener);
      return listener;
    },
    /* Session keeper. keeperForeground → {keeper:false} | {keeper:true,
       fgCommand, isShell}; keeperEnd kills the kept session and disconnects;
       keeperList/keeperKill take any connection to the host (purpose:'sftp'). */
    keeperForeground: (sessionId) => invoke('ssh:keeper-foreground', sessionId),
    keeperEnd: (sessionId) => invoke('ssh:keeper-end', sessionId),
    keeperList: (sessionId) => invoke('ssh:keeper-list', sessionId),
    keeperKill: (sessionId, id) => invoke('ssh:keeper-kill', sessionId, id),
    onError: (callback) => {
      const listener = (event, sessionId, error) => callback(sessionId, error);
      ipcRenderer.on('ssh:error', listener);
      return listener;
    },
    /* { sessionId, os } once per SSH session, when the remote OS could be
       identified. Deliberately not in removeAllListeners below: its only
       subscriber is AppContext, and a terminal tab clearing it would leave the
       whole app deaf. */
    onOsDetected: (callback) => {
      const listener = (event, payload) => callback(payload);
      ipcRenderer.on('ssh:os-detected', listener);
      return listener;
    },
    removeOsDetectedListener: (listener) => {
      if (listener) ipcRenderer.removeListener('ssh:os-detected', listener);
    },
    /* Host key verification. Main pushes
         {requestId, host, port, keyType, fingerprint,
          reason: 'unknown'|'changed'|'new-key-type',
          previousFingerprint?, knownTypes?, knownFingerprints?: [{keyType, fingerprint}]}
       and waits (120 s max) for respondHostKey. 'ssh:host-key-prompt-cancel'
       {requestId} means main gave up (timeout, connection gone): close the
       dialog. Same rule as onOsDetected: one subscriber (HostKeyPrompt), not
       cleared by removeAllListeners below. */
    onHostKeyPrompt: (callback) => {
      const listener = (event, payload) => callback(payload);
      ipcRenderer.on('ssh:host-key-prompt', listener);
      return listener;
    },
    onHostKeyPromptCancel: (callback) => {
      const listener = (event, payload) => callback(payload);
      ipcRenderer.on('ssh:host-key-prompt-cancel', listener);
      return listener;
    },
    removeHostKeyPromptListener: (listener) => {
      if (!listener) return;
      ipcRenderer.removeListener('ssh:host-key-prompt', listener);
      ipcRenderer.removeListener('ssh:host-key-prompt-cancel', listener);
    },
    respondHostKey: (requestId, accept) => invoke('ssh:host-key-response', { requestId, accept: accept === true }),
    /* Auto-reconnect after a drop: {sessionId, state: 'lost'|'reconnecting'|
       'reconnected'|'failed', attempt, delayMs?, error?}. The session id does
       not change; 'failed' is followed by the usual ssh:close. One per
       terminal; removeReconnectListener(listener) detaches it. */
    onReconnect: (callback) => {
      const listener = (event, payload) => callback(payload);
      ipcRenderer.on('ssh:reconnect', listener);
      return listener;
    },
    removeReconnectListener: (listener) => {
      if (listener) ipcRenderer.removeListener('ssh:reconnect', listener);
    },
    removeAllListeners: () => {
      ipcRenderer.removeAllListeners('ssh:data');
      ipcRenderer.removeAllListeners('ssh:close');
      ipcRenderer.removeAllListeners('ssh:error');
    },
  },

  // ─── SFTP ─────────────────────────────────────────────
  // Desktop only (the Android shim omits the namespace). Remote operations
  // take an ssh sessionId: a terminal's, or one from ssh.connect with
  // purpose:'sftp' (no shell). Paths are absolute POSIX; mkdir/createFile/
  // rename take a directory (or path) plus ONE name segment.
  sftp: {
    list: (sessionId, path) => invoke('sftp:list', sessionId, path),
    realpath: (sessionId, path) => invoke('sftp:realpath', sessionId, path),
    /* entry or null when nothing is there (lstat) */
    stat: (sessionId, path) => invoke('sftp:stat', sessionId, path),
    mkdir: (sessionId, dir, name) => invoke('sftp:mkdir', sessionId, dir, name),
    createFile: (sessionId, dir, name) => invoke('sftp:create-file', sessionId, dir, name),
    rename: (sessionId, path, newName) => invoke('sftp:rename', sessionId, path, newName),
    /* Permanent, recursive for folders */
    delete: (sessionId, path) => invoke('sftp:delete', sessionId, path),
    chmod: (sessionId, path, mode) => invoke('sftp:chmod', sessionId, path, mode),

    /* Transfers. spec = {src, srcPath, dst, dstDir, name?, conflict?: 'overwrite'|'rename'}
       with src/dst = {kind:'local'} | {kind:'remote', sessionId}. Resolves
       {id, bytes, files, skipped, target}; rejects on error or cancel. */
    transferStart: (id, spec) => invoke('sftp:transfer-start', id, spec),
    transferCancel: (id) => invoke('sftp:transfer-cancel', id),
    /* {id, transferred, total, files, filesDone, current} */
    onTransferProgress: (callback) => {
      const listener = (event, progress) => callback(progress);
      ipcRenderer.on('sftp:transfer-progress', listener);
      return listener;
    },
    offTransferProgress: (listener) => {
      if (listener) ipcRenderer.removeListener('sftp:transfer-progress', listener);
    },

    /* Remote files through a temp copy owned by `owner` (the SFTP tab id).
       cleanup(owner) stops its watchers and deletes its temp folder. */
    openRemote: (sessionId, path, owner) => invoke('sftp:open-remote', sessionId, path, owner),
    editStart: (sessionId, path, owner) => invoke('sftp:edit-start', sessionId, path, owner),
    editUpload: (editId) => invoke('sftp:edit-upload', editId),
    editStop: (editId) => invoke('sftp:edit-stop', editId),
    cleanup: (owner) => invoke('sftp:cleanup', owner),
    /* {editId, owner, type:'changed', name, remotePath} */
    onEditEvent: (callback) => {
      const listener = (event, payload) => callback(payload);
      ipcRenderer.on('sftp:edit-event', listener);
      return listener;
    },
    offEditEvent: (listener) => {
      if (listener) ipcRenderer.removeListener('sftp:edit-event', listener);
    },

    /* The pane's ssh session went away ('ssh:close'). Its own listener, so a
       pane can detach just that one (ssh.removeAllListeners would deafen
       every terminal). */
    onSessionClose: (callback) => {
      const listener = (event, sessionId) => callback(sessionId);
      ipcRenderer.on('ssh:close', listener);
      return listener;
    },
    offSessionClose: (listener) => {
      if (listener) ipcRenderer.removeListener('ssh:close', listener);
    },

    /* Absolute path of a File dropped from the OS file manager. Electron 32+
       removed File.path; webUtils is the replacement. */
    pathForFile: (file) => {
      try { return webUtils.getPathForFile(file) || null; } catch (_) { return null; }
    },
  },

  // ─── Images into a terminal (drag & drop, clipboard) ───
  // Desktop only (omitted in the Android shim). items: [{path} | {data, name}].
  attach: {
    pathForFile: (file) => {
      try { return webUtils.getPathForFile(file) || null; } catch (_) { return null; }
    },
    saveLocal: (items) => invoke('attach:save-local', items),
    upload: (sessionId, uploadId, items) => invoke('attach:upload', sessionId, uploadId, items),
    /* { uploadId, index, count, name, sent, total, done } */
    onProgress: (callback) => {
      const listener = (event, payload) => callback(payload);
      ipcRenderer.on('attach:progress', listener);
      return listener;
    },
    offProgress: (listener) => {
      if (listener) ipcRenderer.removeListener('attach:progress', listener);
    },
  },

  // ─── Claude Code conversations (Sessions dock) ─────────
  // Desktop only (omitted in the Android shim). target: {kind:'local'} |
  // {kind:'ssh', sessionId}. → {rows, found, at, cached?}
  claudeHistory: {
    list: (target, opts) => invoke('claude-history:list', target, opts || {}),
    // null | {sessionId, keeperId} (both null: open outside Termilab)
    where: (id) => invoke('claude-history:where', id),
  },

  // ─── File paths printed in a terminal ──────────────────
  // Desktop only (omitted in the Android shim). spec: {kind:'local'|'ssh',
  // sessionId, path, line, col, osc:{host,path}|null, owner}.
  paths: {
    open: (spec) => invoke('paths:open', spec),
    resolve: (spec) => invoke('paths:resolve', spec),
  },

  // ─── Command line tools on the PATH (macOS) ─────────────
  // CliStatus = {supported, reason ('linux-packaged'|'windows'|'dev-build'|
  // 'scripts-missing'|null), binDir, installed, stale, onPath, pathLine,
  // shellRc, entries:[{name, linkPath, target}]}. install/uninstall reject
  // with a readable message when unsupported or a name is taken by a non-Termilab file.
  cli: {
    status: () => invoke('cli:status'),
    install: () => invoke('cli:install'),
    uninstall: () => invoke('cli:uninstall'),
  },

  // ─── Remote access (web mirror through Tailscale, desktop only) ─────
  // Each returns RemoteAccessState = {tailscale: {installed, running, login,
  // dnsName, httpsEnabled, tagged, reason}, remoteAccess: {enabled, port,
  // hostName}, serving, url, error: null|{code, message, command?}}.
  web: {
    status: () => invoke('web:status'),
    enable: () => invoke('web:enable'),
    disable: () => invoke('web:disable'),
    setName: (name) => invoke('web:set-name', name),
    grantOperator: () => invoke('web:grant-operator'),
    /* Browsers connected right now: [{id, login, userAgent, connectedAt}] */
    clients: () => invoke('web:clients'),
    kick: (clientId) => invoke('web:kick', clientId),
    /* {clients, connected: {id, login} | null}: the list changed (connected = one just arrived) */
    onClients: (cb) => {
      const listener = (event, payload) => cb(payload);
      ipcRenderer.on('web:clients', listener);
      return listener;
    },
    offClients: (listener) => { if (listener) ipcRenderer.removeListener('web:clients', listener); },
    /* [{name, dnsName, url, self, version}]: this PC + the other Termilabs of the tailnet */
    peers: () => invoke('web:peers'),
  },

  // ─── App lifecycle (desktop only, never from the web) ─────
  // quit(): really quit. With remote access on, closing the last window only hides it.
  lifecycle: {
    quit: () => invoke('app:quit'),
  },

  // ─── Local filesystem (SFTP Local pane) ────────────────
  // Absolute paths; names are one segment; trash() uses the OS trash.
  localFs: {
    home: () => invoke('local-fs:home'),
    list: (dir) => invoke('local-fs:list', dir),
    stat: (p) => invoke('local-fs:stat', p),
    mkdir: (dir, name) => invoke('local-fs:mkdir', dir, name),
    createFile: (dir, name) => invoke('local-fs:create-file', dir, name),
    rename: (p, newName) => invoke('local-fs:rename', p, newName),
    trash: (p) => invoke('local-fs:trash', p),
    copy: (src, dstDir, name) => invoke('local-fs:copy', src, dstDir, name),
    chmod: (p, mode) => invoke('local-fs:chmod', p, mode),
    open: (p) => invoke('local-fs:open', p),
  },

  // ─── Store ────────────────────────────────────────────
  store: {
    // Hosts
    getHosts: () => invoke('store:get-hosts'),
    saveHost: (host) => invoke('store:save-host', host),
    // Only `os`, read-modify-write in main; resolves the host or null (no-op)
    setHostOs: (hostId, os) => invoke('store:set-host-os', hostId, os),
    // Only `color` (null | '#rrggbb'), same as setHostOs; rejects for a host
    // sealed by another device, resolves the host or null (no-op)
    setHostColor: (hostId, color) => invoke('store:set-host-color', hostId, color),
    deleteHost: (id) => invoke('store:delete-host', id),

    // Groups
    getGroups: () => invoke('store:get-groups'),
    saveGroup: (group) => invoke('store:save-group', group),
    deleteGroup: (id) => invoke('store:delete-group', id),

    // Snippets
    getSnippets: () => invoke('store:get-snippets'),
    saveSnippet: (snippet) => invoke('store:save-snippet', snippet),
    deleteSnippet: (id) => invoke('store:delete-snippet', id),

    // Keys
    getKeys: () => invoke('store:get-keys'),
    saveKey: (key) => invoke('store:save-key', key),
    deleteKey: (id) => invoke('store:delete-key', id),
    importKey: () => invoke('store:import-key'),
    generateKey: (options) => invoke('store:generate-key', options),
    pasteKey: (data) => invoke('store:paste-key', data),

    // Port Forwards (stored configs)
    getPortForwards: () => invoke('store:get-port-forwards'),
    savePortForward: (forward) => invoke('store:save-port-forward', forward),
    deletePortForward: (id) => invoke('store:delete-port-forward', id),

    // Settings
    getSettings: () => invoke('app:get-settings'),
    saveSettings: (settings) => invoke('app:save-settings', settings),
  },

  // ─── Known Hosts (local only) ──────────────────────────
  knownHosts: {
    list: () => invoke('known-hosts:list'),
    delete: (id) => invoke('known-hosts:delete', id),
    /* Reads ~/.ssh/known_hosts in main. Resolves
       {file, imported, duplicates, skipped, reasons: {hashed, unsupported, malformed}} */
    importFromSsh: () => invoke('known-hosts:import'),
  },

  // ─── Connection Logs (local only) ─────────────────────
  logs: {
    list: () => invoke('logs:list'),
    clear: () => invoke('logs:clear'),
  },

  // ─── AI agents (termilab-mcp → electron/agent/agent-service.js) ───
  agents: {
    /* {listening, shells: [{session_id, host, kind, startedAt}]} */
    status: () => invoke('agent:status'),
    /* [{id, type:'agent', tool, host, command?, exitCode?, ok, error?, durationMs, startedAt, endedAt}] */
    logs: () => invoke('agent:logs'),
    clearLogs: () => invoke('agent:clear-logs'),
    onStatus: (callback) => {
      const listener = (event, payload) => callback(payload);
      ipcRenderer.on('agent:status', listener);
      return listener;
    },
    removeStatusListener: (listener) => {
      if (listener) ipcRenderer.removeListener('agent:status', listener);
      else ipcRenderer.removeAllListeners('agent:status');
    },
    /* A destructive command waits for the user (electron/agent/approval.js). Main pushes
         {requestId, client, host, tool, category, label, reason, command, cwd?, timeoutMs}
       and blocks it after timeoutMs (2 min) unless respondApproval(requestId, true).
       'agent:approval-cancel' {requestId, reason} = main gave up: close the dialog.
       One subscriber (AgentApproval). */
    onApprovalPrompt: (callback) => {
      const listener = (event, payload) => callback(payload);
      ipcRenderer.on('agent:approval-prompt', listener);
      return listener;
    },
    onApprovalCancel: (callback) => {
      const listener = (event, payload) => callback(payload);
      ipcRenderer.on('agent:approval-cancel', listener);
      return listener;
    },
    removeApprovalListener: (listener) => {
      if (!listener) return;
      ipcRenderer.removeListener('agent:approval-prompt', listener);
      ipcRenderer.removeListener('agent:approval-cancel', listener);
    },
    respondApproval: (requestId, approve) => invoke('agent:approval-response', { requestId, approve: approve === true }),
    /* Agent to agent (electron/agent/agent-talk.js): main asks the window that
       owns a terminal to type a message into it, or to read what it answered:
         {opId, kind: 'send'|'read'|'watch', tabId, sessionId, deliveryId, text?}
       The window answers talkReply(opId, result) and, when the turn ends,
       talkReply(deliveryId, {event: 'done'|'blocked', reply, truncated}).
       One subscriber (useAgentTalk). */
    onTalkOp: (callback) => {
      const listener = (event, payload) => callback(payload);
      ipcRenderer.on('agent-talk:op', listener);
      return listener;
    },
    removeTalkListener: (listener) => {
      if (listener) ipcRenderer.removeListener('agent-talk:op', listener);
    },
    talkReply: (id, payload) => invoke('agent-talk:reply', id, payload || {}),
  },

  // ─── Port Forwarding (Active Tunnels) ─────────────────
  portForward: {
    /* Rule ids only: main resolves the host and its credentials itself.
       start() resolves {ruleId, state:'running', boundPort, activeConnections}
       (a no-op if it is already running) and rejects with a readable message. */
    start: (ruleId) => invoke('port-forward:start', ruleId),
    stop: (ruleId) => invoke('port-forward:stop', ruleId),
    /* [{ruleId, state, error?, boundPort?, activeConnections}] — rules not stopped */
    status: () => invoke('port-forward:status'),
    /* {ruleId, state: 'starting'|'running'|'error'|'stopped', error?} */
    onStatus: (callback) => {
      const listener = (event, payload) => callback(payload);
      ipcRenderer.on('port-forward:status', listener);
      return listener;
    },
    removeStatusListener: (listener) => {
      if (listener) ipcRenderer.removeListener('port-forward:status', listener);
      else ipcRenderer.removeAllListeners('port-forward:status');
    },
  },

  // ─── Local Shell ───────────────────────────────────────
  localShell: {
    spawn: (options) => invoke('local:spawn', options),
    write: (sessionId, data) => ipcRenderer.send('local:write', sessionId, data),
    resize: (sessionId, cols, rows) => ipcRenderer.send('local:resize', sessionId, cols, rows),
    kill: (sessionId) => invoke('local:kill', sessionId),
    /* Windows: a restored tab's `resume` offer was dismissed (by sessionKey) */
    resumeForget: (sessionKey) => invoke('local:resume-forget', sessionKey),
    /* Local session keeper (Linux): same shapes as ssh.keeper*. keeperList /
       keeperKill take no tab: they act on this computer's kept sessions. */
    keeperForeground: (sessionId) => invoke('local:keeper-foreground', sessionId),
    keeperEnd: (sessionId) => invoke('local:keeper-end', sessionId),
    keeperList: () => invoke('local:keeper-list'),
    keeperKill: (id) => invoke('local:keeper-kill', id),
    onData: (callback) => {
      const listener = (event, sessionId, data) => callback(sessionId, data);
      ipcRenderer.on('local:data', listener);
      return listener;
    },
    onClose: (callback) => {
      const listener = (event, sessionId, exitCode, signal) => callback(sessionId, exitCode, signal);
      ipcRenderer.on('local:close', listener);
      return listener;
    },
    onError: (callback) => {
      const listener = (event, sessionId, error) => callback(sessionId, error);
      ipcRenderer.on('local:error', listener);
      return listener;
    },
    removeAllListeners: () => {
      ipcRenderer.removeAllListeners('local:data');
      ipcRenderer.removeAllListeners('local:close');
      ipcRenderer.removeAllListeners('local:error');
    },
  },

  // ─── Dialog ───────────────────────────────────────────
  dialog: {
    openFile: (options) => invoke('dialog:open-file', options),
    saveFile: (options) => invoke('dialog:save-file', options),
  },

  // ─── Clipboard (terminal; Electron's clipboard in main) ─
  // which: 'clipboard' (default) or 'selection' (Linux PRIMARY).
  clipboard: {
    readText: (which) => invoke('clipboard:read-text', which || 'clipboard'),
    writeText: (text, opts) => invoke('clipboard:write-text', text, opts || {}),
    hasImage: () => invoke('clipboard:has-image'),
    readImage: () => invoke('clipboard:read-image'),
  },

  // ─── Window Controls ─────────────────────────────────
  window: {
    minimize: () => ipcRenderer.send('window:minimize'),
    maximize: () => ipcRenderer.send('window:maximize'),
    close: () => ipcRenderer.send('window:close'),
    isMaximized: () => invoke('window:is-maximized'),
    onMaximizeChange: (callback) => {
      const listener = (event, isMaximized) => callback(isMaximized);
      ipcRenderer.on('window:maximize-change', listener);
      return listener;
    },
    removeMaximizeListener: () => {
      ipcRenderer.removeAllListeners('window:maximize-change');
    },

    /* ── Several windows (desktop only; Android omits `window`) ──
       {id, number} of this window; [{id, number, focused, self, sessions}] of all. */
    info: () => invoke('window:info'),
    list: () => invoke('window:list'),
    /* {unseen, flash}: done-but-unseen panes here (badge = app total); flash a new one if unfocused */
    attention: (spec) => invoke('window:attention', spec || {}),
    /* Sessions panel (the channel names predate it: it listed only agents):
       report this window's terminals [{tabId, groupId, kind, connected, muted,
       alias, host, title, color, agentId, name, state, since}] (agent fields
       null without one); agents() = {windows, rows} of every window (own rows
       self:true); focusAgent({windowId, tabId}) focuses that window and tab */
    reportAgents: (rows) => invoke('window:agents-report', rows || []),
    agents: () => invoke('window:agents'),
    focusAgent: (spec) => invoke('window:focus-agent', spec || {}),
    /* sessionAction({windowId, tabId, action, value}): a terminal of another
       window, from the Sessions panel: action rename|color|mute|close */
    sessionAction: (spec) => invoke('window:session-action', spec || {}),
    /* Sessions dock → Background: kept sessions this device detached
       [{keeperId, sessionKey, kind, hostId, label, alias, color, agent, detachedAt}];
       forget = off the list (the session keeps running); rename = its alias */
    backgroundSessions: () => invoke('window:background-sessions'),
    backgroundForget: (keeperId) => invoke('window:background-forget', keeperId),
    backgroundRename: (keeperId, alias) => invoke('window:background-rename', keeperId, alias || ''),
    /* Workspace restore on launch: workspaceTake() = what this window should
       recreate ({tabs, layouts, activeTabId, focusedPane}, once; null when
       nothing); workspaceReport(snapshot) = its tabs now; workspaceRestored()
       = recreated, reconnects started. See electron/services/workspace-service.js */
    workspaceTake: () => invoke('window:workspace-take'),
    workspaceReport: (snapshot) => invoke('window:workspace-report', snapshot || {}),
    workspaceRestored: () => invoke('window:workspace-restored'),
    /* A new, empty window: {x, y} = screen point to open at (optional) */
    create: (opts) => invoke('window:new', opts || {}),
    /* Moving a tab: see electron/window-registry.js. begin() makes main buffer
       the sessions' output and resolves the move id; transfer() hands over
       {target: windowId|'new', x?, y?, adoption} — but only after the
       'window:move-mark' push for it (onMoveMark); the target answers with
       moveAdopted() once and moveReady() per restored session. */
    moveBegin: (sessionIds) => invoke('window:move-begin', sessionIds),
    moveTransfer: (moveId, spec) => invoke('window:move-transfer', moveId, spec),
    moveAdopted: (moveId) => invoke('window:move-adopted', moveId),
    moveReady: (moveId, sessionId) => invoke('window:move-ready', moveId, sessionId),
    moveAbort: (moveId) => invoke('window:move-abort', moveId),
    takeAdoptions: () => invoke('window:take-adoptions'),
    /* A tab of another window dropped here: {fromWindowId, tabId, index} */
    requestMove: (spec) => invoke('window:request-move', spec),
    /* After a tab drag nobody accepted: {kind: 'self'|'window'|'outside', id?, x, y} */
    dropTarget: () => invoke('window:drop-target'),
    /* Pushes. Each returns its listener; offEvents(listener) detaches it. */
    onAdopt: (cb) => {
      const listener = (event, payload) => cb(payload);
      ipcRenderer.on('window:adopt', listener);
      return listener;
    },
    /* {moveId}: main is buffering; everything sent before it has arrived */
    onMoveMark: (cb) => {
      const listener = (event, payload) => cb(payload);
      ipcRenderer.on('window:move-mark', listener);
      return listener;
    },
    onMoveDone: (cb) => {
      const listener = (event, payload) => cb(payload);
      ipcRenderer.on('window:move-done', listener);
      return listener;
    },
    onMoveAborted: (cb) => {
      const listener = (event, payload) => cb(payload);
      ipcRenderer.on('window:move-aborted', listener);
      return listener;
    },
    onMoveRequest: (cb) => {
      const listener = (event, payload) => cb(payload);
      ipcRenderer.on('window:move-request', listener);
      return listener;
    },
    /* {windows, rows}: the merged agents list changed */
    onAgents: (cb) => {
      const listener = (event, payload) => cb(payload);
      ipcRenderer.on('window:agents', listener);
      return listener;
    },
    /* {tabId}: another window's Agents panel asked for this tab */
    onActivateTab: (cb) => {
      const listener = (event, payload) => cb(payload);
      ipcRenderer.on('window:activate-tab', listener);
      return listener;
    },
    /* {tabId, action, value}: another window's Sessions panel acted on this terminal */
    onSessionRequest: (cb) => {
      const listener = (event, payload) => cb(payload);
      ipcRenderer.on('window:session-request', listener);
      return listener;
    },
    /* [records]: the Background list changed (any window, or main) */
    onBackgroundSessions: (cb) => {
      const listener = (event, payload) => cb(payload);
      ipcRenderer.on('window:background-sessions', listener);
      return listener;
    },
    /* {collection} saved by another window (or 'all' after a sync there) */
    onStoreChanged: (cb) => {
      const listener = (event, payload) => cb(payload);
      ipcRenderer.on('window:store-changed', listener);
      return listener;
    },
    offEvents: (listener) => {
      if (!listener) return;
      ipcRenderer.removeListener('window:adopt', listener);
      ipcRenderer.removeListener('window:move-mark', listener);
      ipcRenderer.removeListener('window:move-done', listener);
      ipcRenderer.removeListener('window:move-aborted', listener);
      ipcRenderer.removeListener('window:move-request', listener);
      ipcRenderer.removeListener('window:store-changed', listener);
      ipcRenderer.removeListener('window:agents', listener);
      ipcRenderer.removeListener('window:activate-tab', listener);
      ipcRenderer.removeListener('window:session-request', listener);
      ipcRenderer.removeListener('window:background-sessions', listener);
    },
  },

  // ─── Viewers: several clients on one session ────────────
  /* See electron/window-registry.js. join(sid) resolves {joinId}; the screen
     then arrives as onJoinScreen {joinId, sessionId, history, data, cols,
     rows, connected} (history:false = the owner did not answer: no screen,
     only what came after), followed by the session's live events. The owner
     gets onSnapshotRequest {joinId, sessionId} and answers snapshot(). */
  session: {
    join: (sessionId) => invoke('session:join', sessionId),
    leave: (sessionId) => invoke('session:leave', sessionId),
    snapshot: (joinId, snap) => invoke('session:snapshot', joinId, snap || null),
    onSnapshotRequest: (cb) => {
      const listener = (event, payload) => cb(payload);
      ipcRenderer.on('session:snapshot-request', listener);
      return listener;
    },
    onJoinScreen: (cb) => {
      const listener = (event, payload) => cb(payload);
      ipcRenderer.on('session:join-screen', listener);
      return listener;
    },
    /* This client clicked / focused that session's pane: it conducts the
       pty's size from now on (window-registry.js takeConductor). Send the
       resize first: it is the size the pty takes. */
    conduct: (sessionId) => ipcRenderer.send('session:conduct', sessionId),
    /* {sessionId, cols, rows}: the pty's size changed (another client conducts) */
    onSize: (cb) => {
      const listener = (event, payload) => cb(payload);
      ipcRenderer.on('session:size', listener);
      return listener;
    },
    /* {sessionId, conducting}: whether this client is the one that typed
       last in that session (OSC 52 copies apply only there) */
    onConductor: (cb) => {
      const listener = (event, payload) => cb(payload);
      ipcRenderer.on('session:conductor', listener);
      return listener;
    },
    offEvents: (listener) => {
      if (!listener) return;
      ipcRenderer.removeListener('session:snapshot-request', listener);
      ipcRenderer.removeListener('session:join-screen', listener);
      ipcRenderer.removeListener('session:size', listener);
      ipcRenderer.removeListener('session:conductor', listener);
    },
  },

  // ─── Web mirror: the tabs of a PC window, in the browser ──
  /* See electron/web/mirror.js. A PC window report()s its tabs; a browser
     reads state() / onState {windows, windowId, number, tabs, layouts,
     focusedPane}, picks the window with select(id) and sends command({type,
     ...}), which the PC window gets as onCommand and runs. */
  mirror: {
    report: (snapshot) => invoke('mirror:report', snapshot),
    state: () => invoke('mirror:state'),
    select: (windowId) => invoke('mirror:select', windowId),
    command: (cmd) => invoke('mirror:command', cmd),
    onState: (cb) => {
      const listener = (event, payload) => cb(payload);
      ipcRenderer.on('mirror:state', listener);
      return listener;
    },
    onCommand: (cb) => {
      const listener = (event, payload) => cb(payload);
      ipcRenderer.on('mirror:command', listener);
      return listener;
    },
    offEvents: (listener) => {
      if (!listener) return;
      ipcRenderer.removeListener('mirror:state', listener);
      ipcRenderer.removeListener('mirror:command', listener);
    },
  },

  // ─── Auto-Updater ───────────────────────────────────────
  updater: {
    check: () => invoke('updater:check'),
    download: () => invoke('updater:download'),
    install: () => invoke('updater:install'),
    getVersion: () => invoke('updater:version'),
    /* Returns the listener so each caller can detach only its own.
       Two components subscribe (UpdateNotification and Settings); a blanket
       removeAllListeners() left the other one deaf until the app restarted. */
    onStatus: (callback) => {
      const listener = (_, data) => callback(data);
      ipcRenderer.on('updater:status', listener);
      return listener;
    },
    removeStatusListener: (listener) => {
      if (listener) ipcRenderer.removeListener('updater:status', listener);
      else ipcRenderer.removeAllListeners('updater:status');
    },
  },

  // ─── Sync ─────────────────────────────────────────────
  sync: {
    status: () => invoke('sync:status'),
    login: () => invoke('sync:login'),
    logout: () => invoke('sync:logout'),
    syncNow: () => invoke('sync:now'),
    // Boveda de la cuenta: crear el passphrase (solo si la cuenta no tiene) o
    // desbloquear este equipo con el que ya existe. Ver status().unlocked.
    setupPassphrase: (passphrase) => invoke('sync:setup-passphrase', passphrase),
    unlock: (passphrase) => invoke('sync:unlock', passphrase),
    devices: () => invoke('sync:devices'),
    revokeDevice: (id) => invoke('sync:revoke-device', id),
    onStatus: (callback) => {
      const listener = (event, status) => callback(status);
      ipcRenderer.on('sync:status', listener);
      return listener;
    },
    removeStatusListener: (listener) => {
      if (listener) ipcRenderer.removeListener('sync:status', listener);
      else ipcRenderer.removeAllListeners('sync:status');
    },
    pairing: {
      request: () => invoke('sync:pair-request'),
      pending: () => invoke('sync:pair-pending'),
      // Dos pasos: approve() manda solo la clave publica (a partir de ahi los
      // dos lados ven los seis digitos) y confirm() es el que entrega la clave
      // maestra, cuando el usuario dice que los digitos coinciden.
      approve: (id) => invoke('sync:pair-approve', id),
      confirm: (id) => invoke('sync:pair-confirm', id),
      reject: (id) => invoke('sync:pair-reject', id),
      claim: (id) => invoke('sync:pair-claim', id),
    },
  },

  // ─── System Info ──────────────────────────────────────────
  system: {
    getInfo: () => invoke('system:info'),
  },
});
