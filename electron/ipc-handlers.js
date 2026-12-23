const { ipcMain, dialog, BrowserWindow, app, clipboard } = require('electron');
const path = require('path');
const os = require('os');

const sshService = require('./services/ssh-service');
const sftpService = require('./services/sftp-service');
const transferService = require('./services/transfer-service');
const sftpEditService = require('./services/sftp-edit-service');
const localFsService = require('./services/local-fs-service');
const storeService = require('./services/store-service');
const keyService = require('./services/key-service');
const portForwardService = require('./services/port-forward-service');
const localShellService = require('./services/local-shell-service');
const syncService = require('./services/sync-service');
const hostKeyService = require('./services/host-key-service');
const connectionLogService = require('./services/connection-log-service');
const { parseKnownHosts } = require('./services/known-hosts');
const windowRegistry = require('./window-registry');
const workspaceService = require('./services/workspace-service');
const backgroundSessions = require('./services/background-sessions');
const uploadService = require('./services/upload-service');
const claudeHistory = require('./services/claude-history');
const shellMemory = require('./services/shell-memory');
const openPathService = require('./services/open-path-service');
const cliInstallService = require('./services/cli-install-service');
const agentService = require('./agent/agent-service');
const agentApprovals = require('./agent/approval');
const procAgent = require('./agent/proc-agent');
const remoteAccess = require('./web/remote-access');
const mirror = require('./web/mirror');

/**
 * Wraps an async handler with standardized error handling.
 * Returns { success: true, data } on success, { success: false, error } on failure.
 */
function wrapHandler(fn) {
  return async (event, ...args) => {
    try {
      const result = await fn(event, ...args);
      return { success: true, data: result };
    } catch (err) {
      console.error(`[IPC] Handler error:`, err.message);
      return { success: false, error: err.message };
    }
  };
}

/* ─── Windows ─────────────────────────────────────────────
   Every window is a full Termilab window. What goes where is the window
   registry's job (electron/window-registry.js): per-session events to the
   window that owns the session, the rest to all of them. */

let quitting = false;
/** main.js: from before-quit on, closing windows ends nothing (quit tears down). */
function setQuitting(v) { quitting = !!v; }

/* Per window: the SFTP temp folders (owner = tab id) and transfers its
   renderer started, so closing the window leaves nothing behind. */
const editOwnersByWindow = new Map();   // webContents -> Set(owner)
const transfersByWindow = new Map();    // webContents -> Set(transfer id)
const remember = (map, wc, value) => {
  if (!wc || value == null) return;
  if (!map.has(wc)) map.set(wc, new Set());
  map.get(wc).add(value);
};

/* Kept sessions (session keeper) a window owns. Closing the window only
   detaches them: they keep running on the server, listed in Background
   sessions. main.js asks whether to keep them or end them. */
function isKept(sid) {
  const s = sshService.sessions && sshService.sessions.get(sid);
  return !!(s && s.keeper) || localShellService.isKept(sid);
}
function keptSessionsOf(win) {
  if (!win || !win.webContents) return [];
  return windowRegistry.sessionsOf(win.webContents).filter(isKept);
}
/* What a kept session is, for the Sessions dock's Background list: from the
   service that holds it, never the connection config (no secrets) */
function keptInfo(sid) {
  const s = sshService.sessions && sshService.sessions.get(sid);
  if (s && s.keeper && s.keeper.session && s.config) {
    return {
      kind: 'ssh', keeperId: s.keeper.session.id, sessionKey: s.config.sessionKey || null,
      hostId: s.config.hostId || null, label: s.config.label || s.config.host || 'SSH',
    };
  }
  const l = localShellService.keptInfo && localShellService.keptInfo(sid);
  if (l) return { kind: 'local', keeperId: l.id, sessionKey: l.sessionKey, hostId: null, label: 'Local Terminal' };
  return null;
}
/* Kept session `sid` is detached with no tab left to show it (tab closed
   with Keep, window closed with Keep, renderer gone): list it in Background */
function noteBackground(sid) {
  const info = keptInfo(sid);
  return info ? backgroundSessions.noteDetach(sid, info) : null;
}
/* before-quit: the kept sessions there are now (captured before anything
   disconnects); then, with "Restore tabs on startup" off, nothing brings
   them back as tabs, so they go to Background. With it on, the workspace
   restores them as tabs and they are not listed. */
function captureKeptForQuit() {
  const ids = [...(sshService.sessions ? sshService.sessions.keys() : []), ...(localShellService.shells ? localShellService.shells.keys() : [])];
  return ids.map(sid => [sid, keptInfo(sid)]).filter(([, info]) => info);
}
async function noteKeptOnQuit(captured) {
  if (!captured || !captured.length) return 0;
  let settings = null;
  try { settings = await storeService.getSettings(); } catch (_) { settings = null; }
  if (settings && settings.general && settings.general.restoreTabs === false) {
    for (const [sid, info] of captured) backgroundSessions.noteDetach(sid, info);
    return captured.length;
  }
  return 0;
}
backgroundSessions.onChange = () => {
  windowRegistry.broadcast('window:background-sessions', backgroundSessions.list());
};

/* Windows whose kept sessions are to be ended (KILL) when they close */
const endKeptOnClose = new WeakSet();   // webContents
function endKeptWhenClosed(win) {
  if (win && win.webContents) endKeptOnClose.add(win.webContents);
}

/** End sessions whose window is gone (closing a window = closing its tabs).
 *  Kept sessions are detached (disconnect), or ended on the server with
 *  `endKept` (the same keeperEnd as the tab's "End session"). */
async function endWindowSessions(sessionIds, { endKept = false } = {}) {
  for (const sid of sessionIds) {
    try {
      if (endKept && localShellService.isKept(sid)) {
        await localShellService.keeperEnd(sid);
      } else if (endKept && isKept(sid)) {
        await sshService.keeperEnd(sid);
        sftpService.closeSFTP(sid);
      } else if (sshService.isConnected(sid)) {
        noteBackground(sid);
        await sshService.disconnect(sid);
        sftpService.closeSFTP(sid);
      } else if (localShellService.isActive(sid)) {
        noteBackground(sid);
        await localShellService.kill(sid);
      } else if (sshService.isPending(sid)) {
        /* Still connecting (or on its host-key prompt): it must not come up
           ownerless once the window is gone */
        sshService.cancelPending(sid);
      }
    } catch (err) {
      console.error('[IPC] Could not end a session of a closed window:', err.message);
    }
  }
}
windowRegistry.onOrphaned = (ids) => { endWindowSessions(ids); };

/** Hook a window into the registry and its per-window events. Every window, the first included. */
function attachWindow(win) {
  const entry = windowRegistry.addWindow(win);
  const wc = entry.wc;
  /* Its bounds and tabs go into the workspace restored on the next launch */
  workspaceService.attach(win);
  win.on('maximize', () => windowRegistry.sendTo(wc, 'window:maximize-change', true));
  win.on('unmaximize', () => windowRegistry.sendTo(wc, 'window:maximize-change', false));
  /* Looking at it again: the taskbar stops asking for attention */
  win.on('focus', () => stopFlash(win));
  win.on('closed', () => {
    const owned = windowRegistry.removeWindow(wc);
    /* Browsers mirroring it fall back to another window */
    mirror.windowGone(wc);
    setBadge();
    /* Its agents leave every other window's panel */
    broadcastAgents();
    // A prompt nobody can answer any more is a rejection, not a 2-minute hang.
    hostKeyService.rejectFor(wc);
    // Same for an agent's destructive command waiting on this window: another window, or Block.
    agentApprovals.rejectFor(wc);
    const edits = editOwnersByWindow.get(wc) || new Set();
    const transfers = transfersByWindow.get(wc) || new Set();
    editOwnersByWindow.delete(wc);
    transfersByWindow.delete(wc);
    /* Quitting, or the last window going on Linux/Windows (quit follows):
       before-quit tears everything down, as it always did. */
    const lastAndQuitting = windowRegistry.pcWindows().length === 0 && process.platform !== 'darwin';
    /* Closing one window of several ends its tabs: it leaves the workspace.
       The close that quits the app keeps it (that is what is restored). */
    workspaceService.windowClosed(wc, { keep: quitting || lastAndQuitting });
    if (quitting || lastAndQuitting) return;
    for (const id of transfers) { try { transferService.cancel(id); } catch (_) { /* done already */ } }
    for (const owner of edits) sftpEditService.cleanup(owner).catch(() => {});
    endWindowSessions(owned, { endKept: endKeptOnClose.has(wc) });
  });
  return entry;
}

/* ─── Web mirror clients (electron/web/gateway.js onConnect/onDisconnect) ───
   Each browser socket is a virtual webContents: one more client in the
   registry (broadcasts, the sessions it joins), never a PC window. It never
   owns a session or a tab (window-registry.js "Virtual windows"). */
function attachWebClient(wc) {
  windowRegistry.addWindow(wc, { virtual: true });
  mirror.addClient(wc);
  /* A question already waiting (an agent's command, a new host key) is asked
     here too: a reloaded page is a new client and must still be able to answer */
  agentApprovals.addClient(wc);
  hostKeyService.addClient(wc);
}
function detachWebClient(wc) {
  /* Leaves every session it viewed (removeWindow does the leave()s); it owned none */
  const owned = windowRegistry.removeWindow(wc);
  mirror.removeClient(wc);
  /* Like a closing window: it leaves every open question; with nobody else
     left to answer, that is a Block / rejection, not a 2-minute hang */
  hostKeyService.rejectFor(wc);
  agentApprovals.rejectFor(wc);
  if (owned.length) endWindowSessions(owned);
  broadcastAgents();
}

/* ─── "An agent finished" outside the window (window:attention) ───
   The badge (dock on macOS, launcher on Linux with libunity; elsewhere
   setBadgeCount is a no-op that returns false) is the app-wide total of
   unseen panes. A flash is per window and only when it is not focused:
   flashFrame (taskbar/urgency hint) on Windows/Linux until it is focused,
   one informational dock bounce on macOS. */
function setBadge() {
  const total = windowRegistry.totalUnseen();
  try { if (app && typeof app.setBadgeCount === 'function') app.setBadgeCount(total); } catch (_) { /* unsupported */ }
  return total;
}
/* An agent's destructive command is waiting for the user: if the window that
   asks is not in front, bring it there and post a desktop notification. */
function presentApproval(entry, payload) {
  const win = entry && entry.win;
  if (!win) return;
  let focused = false;
  try { focused = !win.isDestroyed() && typeof win.isFocused === 'function' && win.isFocused(); } catch (_) { /* gone */ }
  if (focused) return;
  try {
    if (typeof win.isMinimized === 'function' && win.isMinimized()) win.restore();
    if (typeof win.show === 'function') win.show();
    if (typeof win.focus === 'function') win.focus();
    if (app && typeof app.focus === 'function') app.focus({ steal: true });
    if (process.platform !== 'darwin' && typeof win.flashFrame === 'function') win.flashFrame(true);
    else if (app && app.dock && typeof app.dock.bounce === 'function') app.dock.bounce('critical');
  } catch (_) { /* not supported here */ }
  try {
    const { Notification } = require('electron');
    if (Notification && typeof Notification.isSupported === 'function' && Notification.isSupported()) {
      const n = new Notification({
        title: 'Termilab: approval needed',
        body: `${payload.client || 'An AI agent'} wants to run a destructive command on ${payload.host}.`,
        urgency: 'critical',
      });
      n.on('click', () => { try { if (!win.isDestroyed()) { win.show(); win.focus(); } } catch (_) { /* gone */ } });
      n.show();
    }
  } catch (_) { /* no notifications here */ }
}

function stopFlash(win) {
  if (process.platform === 'darwin') return;
  try { if (win && !win.isDestroyed() && typeof win.flashFrame === 'function') win.flashFrame(false); } catch (_) { /* gone */ }
}
function attention(event, spec) {
  const entry = windowRegistry.entryOf(event && event.sender);
  if (!entry) return { total: windowRegistry.totalUnseen(), flashed: false };
  const unseen = spec && Number.isInteger(spec.unseen) ? spec.unseen : 0;
  windowRegistry.setUnseen(entry.wc, unseen);
  const win = entry.win;
  let flashed = false;
  const alive = !!win && !(typeof win.isDestroyed === 'function' && win.isDestroyed());
  if (spec && spec.flash && unseen > 0 && alive && typeof win.isFocused === 'function' && !win.isFocused()) {
    try {
      if (process.platform === 'darwin') {
        if (app && app.dock && typeof app.dock.bounce === 'function') app.dock.bounce('informational');
      } else if (typeof win.flashFrame === 'function') {
        win.flashFrame(true);
      }
      flashed = true;
    } catch (_) { /* not supported here */ }
  }
  return { total: setBadge(), flashed };
}

/* ─── Sessions panel (window:agents*, window:session-*) ───
   Each window reports its terminals (agent state included); every window gets
   the merged list (its own rows marked self). A click on a row of another
   window focuses that BrowserWindow and tells its renderer which tab. */
function broadcastAgents() {
  for (const e of windowRegistry.liveWindows()) {
    windowRegistry.sendTo(e.wc, 'window:agents', windowRegistry.agentRows(e.wc));
  }
}
function focusAgent(event, spec) {
  const entry = spec && spec.windowId != null ? windowRegistry.byId(spec.windowId) : null;
  const tabId = spec && typeof spec.tabId === 'string' ? spec.tabId : null;
  if (!entry || !tabId || !windowRegistry.liveWindows().includes(entry)) return false;
  const win = entry.win;
  try {
    if (win && typeof win.isMinimized === 'function' && win.isMinimized()) win.restore();
    if (win && typeof win.show === 'function') win.show();
    if (win && typeof win.focus === 'function') win.focus();
  } catch (_) { /* gone meanwhile */ }
  return windowRegistry.sendTo(entry.wc, 'window:activate-tab', { tabId });
}
/* Sessions panel, for a row of another window: that window owns the tab, so
   it applies the action. rename (value: alias, '' = none), color (#rrggbb or
   null), mute (bool), close (the window is focused first: it may ask). */
const SESSION_ACTIONS = new Set(['rename', 'color', 'mute', 'talk', 'close']);
function sessionAction(event, spec) {
  const entry = spec && spec.windowId != null ? windowRegistry.byId(spec.windowId) : null;
  const tabId = spec && typeof spec.tabId === 'string' ? spec.tabId : null;
  const action = spec && SESSION_ACTIONS.has(spec.action) ? spec.action : null;
  if (!entry || !tabId || !action || !windowRegistry.liveWindows().includes(entry)) return false;
  let value = null;
  if (action === 'rename') value = typeof spec.value === 'string' ? spec.value.slice(0, 200) : null;
  else if (action === 'color') value = typeof spec.value === 'string' && /^#[0-9a-fA-F]{6}$/.test(spec.value) ? spec.value : null;
  else if (action === 'mute') value = spec.value === true;
  /* talk: true = do not let agents message this terminal (agent-talk.js) */
  else if (action === 'talk') value = spec.value === true;
  if (action === 'close') {
    const win = entry.win;
    try {
      if (win && typeof win.isMinimized === 'function' && win.isMinimized()) win.restore();
      if (win && typeof win.show === 'function') win.show();
      if (win && typeof win.focus === 'function') win.focus();
    } catch (_) { /* gone meanwhile */ }
  }
  return windowRegistry.sendTo(entry.wc, 'window:session-request', { tabId, action, value });
}

/**
 * Session-scoped calls: only from the window that owns the session (or, while
 * it moves, either end of the move). See windowRegistry.mayUse. One window
 * (Android shim, the single-window app) owns everything it opened.
 */
function mayUse(event, sessionId, channel) {
  if (windowRegistry.mayUse(sessionId, event && event.sender)) return true;
  console.warn(`[IPC] ${channel}: refused, session ${sessionId} belongs to another window`);
  return false;
}
function ensureMayUse(event, sessionId, channel) {
  if (!mayUse(event, sessionId, channel)) throw new Error('That session belongs to another window');
}
/* Transfer endpoints: {kind:'remote', sessionId} on either side */
function ensureMayUseSpec(event, spec, channel) {
  for (const side of ['src', 'dst']) {
    const ep = spec && spec[side];
    if (ep && typeof ep === 'object' && ep.sessionId) ensureMayUse(event, ep.sessionId, channel);
  }
}

/** The BrowserWindow an IPC event came from. */
const winOf = (event) => windowRegistry.entryOf(event && event.sender)?.win || null;

/* hosts/groups/… changed in one window: the others reload them */
const storeChanged = (event, collection) => {
  windowRegistry.broadcastExcept(event && event.sender, 'window:store-changed', { collection });
};
/* Saves that change the store from a handler: same result, then broadcast */
const changing = (collection, fn) => async (event, ...args) => {
  const result = await fn(event, ...args);
  storeChanged(event, collection);
  return result;
};

/**
 * Register all IPC handlers.
 * @param {BrowserWindow} mainWindow the first window (more come through attachWindow)
 */
function registerIpcHandlers(mainWindow) {
  /* Services push through the registry's sinks: per-session events go to the
     owning window, the rest to every window. (The harness may still point a
     service at a window of its own with setMainWindow.) */
  sshService.setMainWindow(windowRegistry.sessionSink);
  localShellService.setMainWindow(windowRegistry.sessionSink);
  sftpService.setMainWindow(windowRegistry.broadcastSink);
  transferService.setMainWindow(windowRegistry.broadcastSink);
  sftpEditService.setMainWindow(windowRegistry.broadcastSink);
  portForwardService.setMainWindow(windowRegistry.broadcastSink);
  syncService.setMainWindow(windowRegistry.broadcastSink);
  hostKeyService.setRouter(windowRegistry);
  agentApprovals.setRouter(windowRegistry);
  agentApprovals.present = presentApproval;
  if (mainWindow) attachWindow(mainWindow);
  syncService.start();

  // ─── SSH Handlers ─────────────────────────────────────

  ipcMain.handle('ssh:connect', wrapHandler(async (event, config) => {
    // If a keyId is provided, resolve the private key from the store
    if (config.keyId) {
      const privateKey = await keyService.getPrivateKey(config.keyId);
      config.privateKey = privateKey;
    }
    // Its events go to the window that asked (event.sender)
    const sessionId = await sshService.connect(config, event.sender);
    return { sessionId };
  }));

  ipcMain.handle('ssh:disconnect', wrapHandler(async (event, sessionId) => {
    ensureMayUse(event, sessionId, 'ssh:disconnect');
    /* A kept session's tab closed with "Keep running": Sessions → Background */
    noteBackground(sessionId);
    await sshService.disconnect(sessionId);
    // Also close any associated SFTP session
    sftpService.closeSFTP(sessionId);
    return true;
  }));

  /* Session keeper (keeper-service, ssh-service). foreground: what closing
     the tab would interrupt; end: KILL the kept session, then disconnect;
     list/kill: "Background sessions" over any connection to that host. */
  ipcMain.handle('ssh:keeper-foreground', wrapHandler(async (event, sessionId) => {
    ensureMayUse(event, sessionId, 'ssh:keeper-foreground');
    return sshService.keeperForeground(sessionId);
  }));

  ipcMain.handle('ssh:keeper-end', wrapHandler(async (event, sessionId) => {
    ensureMayUse(event, sessionId, 'ssh:keeper-end');
    await sshService.keeperEnd(sessionId);
    sftpService.closeSFTP(sessionId);
    return true;
  }));

  ipcMain.handle('ssh:keeper-list', wrapHandler(async (event, sessionId) => {
    ensureMayUse(event, sessionId, 'ssh:keeper-list');
    const r = await sshService.keeperList(sessionId);
    /* The server's own list: Background records of this host it lacks are gone */
    const s = sshService.sessions.get(sessionId);
    const hostId = s && s.config && s.config.hostId;
    if (r.installed && hostId) backgroundSessions.reconcile('ssh', hostId, r.rows.map(x => x.id));
    return r;
  }));

  ipcMain.handle('ssh:keeper-kill', wrapHandler(async (event, sessionId, id) => {
    ensureMayUse(event, sessionId, 'ssh:keeper-kill');
    if (typeof id !== 'string' || !/^[a-z0-9]{8,40}$/.test(id)) throw new Error('Invalid session id');
    return sshService.keeperKill(sessionId, id);
  }));

  // Answer to an 'ssh:host-key-prompt' push. Unknown/expired ids are ignored.
  ipcMain.handle('ssh:host-key-response', wrapHandler(async (event, payload) => {
    const { requestId, accept } = payload || {};
    if (typeof requestId !== 'string') throw new Error('requestId missing');
    return await hostKeyService.respond(requestId, accept === true, event && event.sender);
  }));

  // ─── Known Hosts (local only, never synced) ───────────

  ipcMain.handle('known-hosts:list', wrapHandler(async () => {
    return await storeService.getKnownHosts();
  }));

  ipcMain.handle('known-hosts:delete', wrapHandler(async (event, id) => {
    return await storeService.deleteKnownHost(id);
  }));

  // Reads ~/.ssh/known_hosts. Plain entries only: hashed (|1|), @cert-authority,
  // @revoked, wildcard patterns and malformed lines are counted as skipped.
  ipcMain.handle('known-hosts:import', wrapHandler(async () => {
    const file = path.join(os.homedir(), '.ssh', 'known_hosts');
    let text;
    try {
      text = await require('fs/promises').readFile(file, 'utf-8');
    } catch (err) {
      if (err.code === 'ENOENT') throw new Error(`No known_hosts file at ${file}`);
      throw err;
    }
    const parsed = parseKnownHosts(text);
    const { added, duplicates } = await storeService.addKnownHosts(parsed.entries);
    return { file, imported: added, duplicates, skipped: parsed.skipped, reasons: parsed.reasons };
  }));

  // ─── Connection Logs (local only, never synced) ───────

  ipcMain.handle('logs:list', wrapHandler(async () => {
    return await connectionLogService.list();
  }));

  ipcMain.handle('logs:clear', wrapHandler(async () => {
    return await connectionLogService.clear();
  }));

  // ─── AI agents (electron/agent/): what they ran, and their open shells ───
  agentService.broadcast = (channel, data) => windowRegistry.broadcast(channel, data);

  ipcMain.handle('agent:status', wrapHandler(async () => agentService.status()));

  ipcMain.handle('agent:logs', wrapHandler(async () => agentService.log.list()));

  ipcMain.handle('agent:clear-logs', wrapHandler(async () => agentService.log.clear()));

  /* Agent to agent (electron/agent/agent-talk.js): main asks the window that
     OWNS a terminal to type a message into it ('agent-talk:op' {opId, kind:
     send|read|watch, tabId, sessionId, deliveryId, text?}) and that window
     answers here: the op's result, and later the end of the turn under the
     delivery id. Never from a browser: the web gateway does not list it. */
  agentService.talk.configure({
    rows: () => windowRegistry.agentRows(null).rows,
    background: () => backgroundSessions.list(),
    talkIdOf: (sessionId) => localShellService.talkIdOf(sessionId),
    /* Local terminals only (proc-agent.js): an agent process in the foreground
       of the tty, and whether a caller's pid is inside that terminal's tree */
    localAgent: async (sessionId) => {
      const pid = await localShellService.shellPidOf(sessionId);
      return pid ? procAgent.foregroundAgent(pid) : { known: false, why: 'shell pid unknown' };
    },
    pidInSession: async (sessionId, pid) => {
      const shellPid = await localShellService.shellPidOf(sessionId);
      return shellPid ? procAgent.pidUnder(pid, shellPid) : null;
    },
    push: (row, op) => {
      let wc = row.sessionId ? windowRegistry.ownerOf(row.sessionId) : null;
      if (!wc && row.windowId != null) { const e = windowRegistry.byId(row.windowId); wc = e ? e.wc : null; }
      if (!wc || windowRegistry.isVirtual(wc)) return null;
      return windowRegistry.sendTo(wc, 'agent-talk:op', op) ? wc : null;
    },
    home: () => os.homedir(),
    log: agentService.log,
  });
  ipcMain.handle('agent-talk:reply', wrapHandler(async (event, id, payload) => {
    if (windowRegistry.isVirtual(event.sender)) throw new Error('Not available from the web');
    return agentService.talk.reply(event.sender, id, payload);
  }));

  // Answer to an 'agent:approval-prompt' push (a destructive command). Only the
  // window that shows the prompt can answer it; anything but approve === true blocks.
  ipcMain.handle('agent:approval-response', wrapHandler(async (event, payload) => {
    const { requestId, approve } = payload || {};
    if (typeof requestId !== 'string') throw new Error('Missing requestId');
    return agentApprovals.respond(requestId, approve === true, event && event.sender);
  }));

  /* With viewers on a session (windowRegistry: join), whoever types conducts
     its size: noteInput first (it may resize the pty to that client), then
     the keystroke. A resize reaches the pty only from the conductor (or
     the first real size, from anyone); without viewers, every one does. */
  ipcMain.on('ssh:send-data', (event, sessionId, data) => {
    if (!mayUse(event, sessionId, 'ssh:send-data')) return;
    windowRegistry.noteInput(sessionId, event && event.sender, data);
    sshService.sendData(sessionId, data);
  });

  /* Any client of a session (PC window or browser) clicked or focused its
     pane, or resized its window with that pane last touched: it conducts
     the size from now on, as if it had typed. Its resize (sent just before)
     is the size the pty takes. ssh and local sessions alike. */
  ipcMain.on('session:conduct', (event, sessionId) => {
    if (typeof sessionId !== 'string' || !mayUse(event, sessionId, 'session:conduct')) return;
    windowRegistry.takeConductor(sessionId, event && event.sender);
  });

  ipcMain.on('ssh:resize', (event, sessionId, cols, rows) => {
    if (!mayUse(event, sessionId, 'ssh:resize')) return;
    windowRegistry.resize(sessionId, event && event.sender, cols, rows, (c, r) => sshService.resize(sessionId, c, r));
  });

  // ─── SFTP Handlers ────────────────────────────────────
  // Remote side of the SFTP screen. sessionId is an ssh-service session: a
  // terminal's (reused) or one opened with ssh:connect purpose:'sftp'.
  // Paths are absolute POSIX; names that create something are one segment
  // (validated in sftp-service, not here).

  ipcMain.handle('sftp:list', wrapHandler(async (event, sessionId, remotePath) => {
    ensureMayUse(event, sessionId, 'sftp:list');
    return await sftpService.list(sessionId, remotePath);
  }));

  ipcMain.handle('sftp:realpath', wrapHandler(async (event, sessionId, remotePath) => {
    ensureMayUse(event, sessionId, 'sftp:realpath');
    return await sftpService.realpath(sessionId, remotePath);
  }));

  ipcMain.handle('sftp:stat', wrapHandler(async (event, sessionId, remotePath) => {
    ensureMayUse(event, sessionId, 'sftp:stat');
    return await sftpService.stat(sessionId, remotePath);
  }));

  ipcMain.handle('sftp:mkdir', wrapHandler(async (event, sessionId, dir, name) => {
    ensureMayUse(event, sessionId, 'sftp:mkdir');
    return await sftpService.mkdir(sessionId, dir, name);
  }));

  ipcMain.handle('sftp:create-file', wrapHandler(async (event, sessionId, dir, name) => {
    ensureMayUse(event, sessionId, 'sftp:create-file');
    return await sftpService.createFile(sessionId, dir, name);
  }));

  ipcMain.handle('sftp:rename', wrapHandler(async (event, sessionId, remotePath, newName) => {
    ensureMayUse(event, sessionId, 'sftp:rename');
    return await sftpService.rename(sessionId, remotePath, newName);
  }));

  // Permanent (there is no remote trash); the renderer's confirm says so.
  ipcMain.handle('sftp:delete', wrapHandler(async (event, sessionId, remotePath) => {
    ensureMayUse(event, sessionId, 'sftp:delete');
    return await sftpService.delete(sessionId, remotePath);
  }));

  ipcMain.handle('sftp:chmod', wrapHandler(async (event, sessionId, remotePath, mode) => {
    ensureMayUse(event, sessionId, 'sftp:chmod');
    return await sftpService.chmod(sessionId, remotePath, mode);
  }));

  // Transfers between any two endpoints ({kind:'local'} | {kind:'remote', sessionId}).
  // Progress on 'sftp:transfer-progress'; cancel deletes the part file.
  ipcMain.handle('sftp:transfer-start', wrapHandler(async (event, id, spec) => {
    ensureMayUseSpec(event, spec, 'sftp:transfer-start');
    const set = event && event.sender;
    remember(transfersByWindow, set, id);
    try {
      return await transferService.start(id, spec || {});
    } finally {
      transfersByWindow.get(set)?.delete(id);
    }
  }));

  ipcMain.handle('sftp:transfer-cancel', wrapHandler(async (event, id) => {
    return transferService.cancel(id);
  }));

  // Remote files opened/edited through a temp copy owned by an SFTP tab.
  ipcMain.handle('sftp:open-remote', wrapHandler(async (event, sessionId, remotePath, owner) => {
    ensureMayUse(event, sessionId, 'sftp:open-remote');
    remember(editOwnersByWindow, event && event.sender, owner);
    return await sftpEditService.open(sessionId, remotePath, owner);
  }));

  ipcMain.handle('sftp:edit-start', wrapHandler(async (event, sessionId, remotePath, owner) => {
    ensureMayUse(event, sessionId, 'sftp:edit-start');
    remember(editOwnersByWindow, event && event.sender, owner);
    return await sftpEditService.start(sessionId, remotePath, owner);
  }));

  ipcMain.handle('sftp:edit-upload', wrapHandler(async (event, editId) => {
    return await sftpEditService.upload(editId);
  }));

  ipcMain.handle('sftp:edit-stop', wrapHandler(async (event, editId) => {
    return sftpEditService.stop(editId);
  }));

  ipcMain.handle('sftp:cleanup', wrapHandler(async (event, owner) => {
    return await sftpEditService.cleanup(owner);
  }));

  // ─── File paths printed in a terminal (Ctrl+click, context menu) ───
  // open-path-service.js: resolves against the terminal's cwd, never runs
  // anything; remote files go through sftp-edit-service with the terminal
  // tab as owner (cleaned when its window closes, like an SFTP tab's).
  const pathSpecGuard = (event, spec, channel) => {
    if (spec && typeof spec === 'object' && typeof spec.sessionId === 'string') ensureMayUse(event, spec.sessionId, channel);
    if (spec && spec.kind === 'ssh' && typeof spec.sessionId !== 'string') throw new Error('No session.');
  };
  ipcMain.handle('paths:open', wrapHandler(async (event, spec) => {
    pathSpecGuard(event, spec, 'paths:open');
    if (spec && spec.kind === 'ssh') remember(editOwnersByWindow, event && event.sender, spec.owner);
    return await openPathService.open(spec);
  }));

  ipcMain.handle('paths:resolve', wrapHandler(async (event, spec) => {
    pathSpecGuard(event, spec, 'paths:resolve');
    return await openPathService.resolve(spec);
  }));

  // ─── termilab-cli / termilab-mcp on the PATH (macOS only) ───
  // cli-install-service.js: symlinks in ~/.local/bin to the launchers inside
  // the .app. Linux/Windows/dev answer supported:false; install/uninstall throw there.
  ipcMain.handle('cli:status', wrapHandler(async () => cliInstallService.status()));
  ipcMain.handle('cli:install', wrapHandler(async () => cliInstallService.install()));
  ipcMain.handle('cli:uninstall', wrapHandler(async () => cliInstallService.uninstall()));

  // ─── Remote access: web mirror through Tailscale serve (desktop only) ───
  // electron/web/remote-access.js. Every call answers the full state; expected
  // failures (Tailscale not ready, Funnel on, port busy, operator-required)
  // travel in state.error = {code, message, command?}, not as a throw.
  ipcMain.handle('web:status', wrapHandler(async () => remoteAccess.status()));
  ipcMain.handle('web:enable', wrapHandler(async () => remoteAccess.enable()));
  ipcMain.handle('web:disable', wrapHandler(async () => remoteAccess.disable()));
  ipcMain.handle('web:grant-operator', wrapHandler(async () => remoteAccess.grantOperator()));
  ipcMain.handle('web:set-name', wrapHandler(async (event, name) => remoteAccess.setName(name)));
  // The other Termilabs of this tailnet (PC switcher, the one web:* the browser
  // may call: gateway.js). electron/web/discovery.js, cached ~60 s.
  ipcMain.handle('web:peers', wrapHandler(async () => {
    const ra = ((await storeService.getSettings()) || {}).remoteAccess || {};
    const selfName = (typeof ra.hostName === 'string' && ra.hostName.trim()) || os.hostname();
    return require('./web/discovery').peers({ selfName, selfVersion: app.getVersion() });
  }));

  // ─── Images into a terminal (drag & drop, clipboard) ───
  // upload-service.js: saved to / uploaded into ~/.termilab/uploads, the
  // path is typed by the renderer. Progress goes to the window that asked.

  // ─── Claude Code conversations (Sessions dock) ─────────
  // target: {kind:'local'} | {kind:'ssh', sessionId}: one exec on that tab's
  // connection, never a new one. Nothing is stored (60 s in-memory cache).
  ipcMain.handle('claude-history:list', wrapHandler(async (event, target, opts) => {
    if (target && target.kind === 'ssh') ensureMayUse(event, target.sessionId, 'claude-history:list');
    return await claudeHistory.list(target, { fresh: !!(opts && opts.fresh) });
  }));

  /* Where a conversation of this computer is open now (Windows; null elsewhere
     or when it is not): {sessionId} a tab, {keeperId} a background session,
     {} another program */
  ipcMain.handle('claude-history:where', wrapHandler(async (event, id) => {
    const at = await shellMemory.whereIs(id, () => localShellService.runningShells());
    return at && { sessionId: at.shell?.sessionId || null, keeperId: at.shell?.keeperId || null };
  }));

  ipcMain.handle('attach:save-local', wrapHandler(async (event, items) => {
    return await uploadService.saveLocal(items);
  }));

  ipcMain.handle('attach:upload', wrapHandler(async (event, sessionId, uploadId, items) => {
    ensureMayUse(event, sessionId, 'attach:upload');
    const sender = event && event.sender;
    return await uploadService.uploadRemote(sessionId, uploadId, items, (p) => {
      try { if (sender && !sender.isDestroyed()) sender.send('attach:progress', p); } catch (_) { /* window gone */ }
    });
  }));

  // ─── Local filesystem (SFTP screen's Local pane) ───────
  // Absolute paths only, names are one segment, delete goes to the OS trash.

  ipcMain.handle('local-fs:home', wrapHandler(async () => localFsService.home()));

  ipcMain.handle('local-fs:list', wrapHandler(async (event, dir) => {
    return await localFsService.list(dir);
  }));

  ipcMain.handle('local-fs:stat', wrapHandler(async (event, p) => {
    return await localFsService.stat(p);
  }));

  ipcMain.handle('local-fs:mkdir', wrapHandler(async (event, dir, name) => {
    return await localFsService.mkdir(dir, name);
  }));

  ipcMain.handle('local-fs:create-file', wrapHandler(async (event, dir, name) => {
    return await localFsService.createFile(dir, name);
  }));

  ipcMain.handle('local-fs:rename', wrapHandler(async (event, p, newName) => {
    return await localFsService.rename(p, newName);
  }));

  ipcMain.handle('local-fs:trash', wrapHandler(async (event, p) => {
    return await localFsService.trash(p);
  }));

  ipcMain.handle('local-fs:copy', wrapHandler(async (event, src, dstDir, name) => {
    return await localFsService.copy(src, dstDir, name);
  }));

  ipcMain.handle('local-fs:chmod', wrapHandler(async (event, p, mode) => {
    return await localFsService.chmod(p, mode);
  }));

  ipcMain.handle('local-fs:open', wrapHandler(async (event, p) => {
    return await localFsService.open(p);
  }));

  // ─── Store: Hosts ─────────────────────────────────────

  ipcMain.handle('store:get-hosts', wrapHandler(async () => {
    return await storeService.getHosts();
  }));

  /* A host whose password sync could not open here arrives with no password,
     and saving it would replace the sealed remote copy — the only readable one,
     on the computer that sealed it — on every device. Refused unless the save
     brings a password of its own (the user typed it again). Unlike the OS and
     colour writes below, an unknown sync state does not block: signed-out
     users must be able to edit their hosts. */
  const ERR_SEALED_SAVE = 'The password for this host is sealed by another computer. '
    + 'Type it again here to replace it, or unlock that computer with the account passphrase first.';
  const hostIsListedSealed = async (id) => {
    try {
      const s = await syncService.status();
      return !!(s && Array.isArray(s.undecryptableIds) && s.undecryptableIds.includes(`hosts/${id}`));
    } catch (_) {
      return false;
    }
  };
  ipcMain.handle('store:save-host', wrapHandler(changing('hosts', async (event, host) => {
    if (host && host.id && !host.password && await hostIsListedSealed(host.id)) {
      throw new Error(ERR_SEALED_SAVE);
    }
    return await storeService.saveHost(host);
  })));

  /* The detected OS, written field-level in main (see storeService.setHostOs).
     Hosts sync could not open here are never written: that would replace the
     sealed remote copy. Unknown sync state counts as sealed. */
  const hostIsSealed = async (id) => {
    try {
      const s = await syncService.status();
      if (!s || !Array.isArray(s.undecryptableIds)) return true;
      return s.undecryptableIds.includes(`hosts/${id}`);
    } catch (_) {
      return true;
    }
  };
  ipcMain.handle('store:set-host-os', wrapHandler(changing('hosts', async (event, hostId, os) => {
    return await storeService.setHostOs(hostId, os, { isSealed: hostIsSealed });
  })));

  /* The swatch pickers: only `color` (null | #rrggbb), same field-level write
     and same sealed check as the OS; a sealed host rejects with a message
     the popover shows. Resolves the host, or null when nothing changed. */
  ipcMain.handle('store:set-host-color', wrapHandler(changing('hosts', async (event, hostId, color) => {
    return await storeService.setHostColor(hostId, color, { isSealed: hostIsSealed });
  })));

  ipcMain.handle('store:delete-host', wrapHandler(changing('hosts', async (event, id) => {
    return await storeService.deleteHost(id);
  })));

  // ─── Store: Groups ────────────────────────────────────

  ipcMain.handle('store:get-groups', wrapHandler(async () => {
    return await storeService.getGroups();
  }));

  ipcMain.handle('store:save-group', wrapHandler(changing('groups', async (event, group) => {
    return await storeService.saveGroup(group);
  })));

  ipcMain.handle('store:delete-group', wrapHandler(changing('groups', async (event, id) => {
    return await storeService.deleteGroup(id);
  })));

  // ─── Store: Snippets ──────────────────────────────────

  ipcMain.handle('store:get-snippets', wrapHandler(async () => {
    return await storeService.getSnippets();
  }));

  ipcMain.handle('store:save-snippet', wrapHandler(changing('snippets', async (event, snippet) => {
    return await storeService.saveSnippet(snippet);
  })));

  ipcMain.handle('store:delete-snippet', wrapHandler(changing('snippets', async (event, id) => {
    return await storeService.deleteSnippet(id);
  })));

  // ─── Store: Keys ──────────────────────────────────────

  ipcMain.handle('store:get-keys', wrapHandler(async () => {
    return await storeService.getKeys();
  }));

  ipcMain.handle('store:save-key', wrapHandler(changing('keys', async (event, key) => {
    return await storeService.saveKey(key);
  })));

  ipcMain.handle('store:delete-key', wrapHandler(changing('keys', async (event, id) => {
    return await storeService.deleteKey(id);
  })));

  ipcMain.handle('store:import-key', wrapHandler(changing('keys', async (event) => {
    const result = await dialog.showOpenDialog(winOf(event) || mainWindow, {
      title: 'Select SSH Private Key',
      defaultPath: keyService.getDefaultKeyPath(),
      properties: ['openFile', 'showHiddenFiles'],
      filters: [
        { name: 'All Files', extensions: ['*'] },
        { name: 'PEM Files', extensions: ['pem'] },
        { name: 'Key Files', extensions: ['key'] },
      ],
    });

    if (result.canceled || result.filePaths.length === 0) {
      return null;
    }

    const key = await keyService.importKey(result.filePaths[0]);
    return { key };
  })));

  ipcMain.handle('store:generate-key', wrapHandler(changing('keys', async (event, options) => {
    const key = await keyService.generateKey(options);
    return { key };
  })));

  ipcMain.handle('store:paste-key', wrapHandler(changing('keys', async (event, { name, privateKeyContent }) => {
    if (!privateKeyContent || !privateKeyContent.trim()) throw new Error('No key content provided');
    const key = await keyService.importFromContent(name, privateKeyContent);
    return { key };
  })));

  // ─── Store: Port Forwards ─────────────────────────────

  ipcMain.handle('store:get-port-forwards', wrapHandler(async () => {
    return await storeService.getPortForwards();
  }));

  ipcMain.handle('store:save-port-forward', wrapHandler(changing('portForwards', async (event, forward) => {
    return await storeService.savePortForward(forward);
  })));

  ipcMain.handle('store:delete-port-forward', wrapHandler(changing('portForwards', async (event, id) => {
    // A deleted rule has no card left to stop it from: stop it first.
    await portForwardService.stop(id);
    return await storeService.deletePortForward(id);
  })));

  // ─── Settings ─────────────────────────────────────────

  /* Settings → Remote access: quit for real (closing the last window only
     hides it while the web mirror is on). Not reachable from the web. */
  ipcMain.handle('app:quit', wrapHandler(async () => {
    setImmediate(() => { try { app.quit(); } catch (err) { console.error('[IPC] quit failed:', err.message); } });
    return true;
  }));

  ipcMain.handle('app:get-settings', wrapHandler(async () => {
    return await storeService.getSettings();
  }));

  ipcMain.handle('app:save-settings', wrapHandler(changing('settings', async (event, settings) => {
    return await storeService.saveSettings(settings);
  })));

  // ─── Port Forwarding (Active Tunnels) ─────────────────

  // Only a rule id crosses IPC. Main reads the rule, its host and the host's
  // credentials from the store itself (port-forward-service._resolveConnection).
  // Status is pushed on 'port-forward:status' as { ruleId, state, error? }.
  ipcMain.handle('port-forward:start', wrapHandler(async (event, ruleId) => {
    return await portForwardService.start(ruleId);
  }));

  ipcMain.handle('port-forward:stop', wrapHandler(async (event, ruleId) => {
    return await portForwardService.stop(ruleId);
  }));

  ipcMain.handle('port-forward:status', wrapHandler(async () => {
    return portForwardService.status();
  }));

  // ─── Local Shell Handlers ──────────────────────────────

  /* options.sessionKey (the tab's stable key): on Linux and Windows the shell is a
     kept session (local-keeper.js, win-keeper.js) when "Keep sessions alive" is on.
     → { sessionId, kept, notice, existed? } */
  ipcMain.handle('local:spawn', wrapHandler(async (event, options) => {
    const sessionId = await localShellService.spawn(options, event.sender);
    /* Spawned at the pane's size: a viewer's resize is not "the first size" */
    windowRegistry.noteSize(sessionId, options && options.cols, options && options.rows);
    return { sessionId, ...localShellService.spawnInfo(sessionId) };
  }));

  /* The offer to resume a restored tab's Claude conversation was dismissed */
  ipcMain.handle('local:resume-forget', wrapHandler(async (event, sessionKey) => {
    shellMemory.forget(String(sessionKey || ''));
    return true;
  }));

  /* Local session keeper: same shapes as the ssh:keeper-* channels */
  ipcMain.handle('local:keeper-foreground', wrapHandler(async (event, sessionId) => {
    ensureMayUse(event, sessionId, 'local:keeper-foreground');
    return localShellService.keeperForeground(sessionId);
  }));

  ipcMain.handle('local:keeper-end', wrapHandler(async (event, sessionId) => {
    ensureMayUse(event, sessionId, 'local:keeper-end');
    return localShellService.keeperEnd(sessionId);
  }));

  ipcMain.handle('local:keeper-list', wrapHandler(async () => {
    const r = await localShellService.keeperList();
    /* This computer's own list: Background records it lacks are gone */
    if (r.installed) backgroundSessions.reconcile('local', null, r.rows.map(x => x.id));
    return r;
  }));

  ipcMain.handle('local:keeper-kill', wrapHandler(async (event, id) => {
    if (typeof id !== 'string') throw new Error('bad keeper id');
    return localShellService.keeperKill(id);
  }));

  ipcMain.handle('local:kill', wrapHandler(async (event, sessionId) => {
    ensureMayUse(event, sessionId, 'local:kill');
    /* A kept local session's tab closed with "Keep running": Sessions → Background */
    noteBackground(sessionId);
    await localShellService.kill(sessionId);
    return true;
  }));

  ipcMain.on('local:write', (event, sessionId, data) => {
    if (!mayUse(event, sessionId, 'local:write')) return;
    windowRegistry.noteInput(sessionId, event && event.sender, data);
    localShellService.write(sessionId, data);
  });

  ipcMain.on('local:resize', (event, sessionId, cols, rows) => {
    if (!mayUse(event, sessionId, 'local:resize')) return;
    windowRegistry.resize(sessionId, event && event.sender, cols, rows, (c, r) => localShellService.resize(sessionId, c, r));
  });

  // ─── Clipboard (terminal copy / paste) ────────────────
  // From main, not navigator.clipboard: that one rejects whenever the
  // document is not focused (a right-click that is also focusing the window,
  // DevTools, another Termilab window) and the terminal then pasted nothing,
  // silently. 'selection' is Linux's PRIMARY (select / middle-click); other
  // systems have none, so it falls back to the normal clipboard there.
  const primary = (which) => (which === 'selection' && process.platform === 'linux' ? 'selection' : 'clipboard');
  ipcMain.handle('clipboard:read-text', wrapHandler(async (event, which) => clipboard.readText(primary(which))));
  ipcMain.handle('clipboard:write-text', wrapHandler(async (event, text, opts) => {
    if (typeof text !== 'string') throw new Error('clipboard:write-text needs a string');
    // opts: { clipboard: false } = PRIMARY only (a plain selection on Linux)
    if (!opts || opts.clipboard !== false) clipboard.writeText(text);
    if (opts && opts.selection && process.platform === 'linux') clipboard.writeText(text, 'selection');
    return true;
  }));
  ipcMain.handle('clipboard:has-image', wrapHandler(async () => {
    const formats = clipboard.availableFormats() || [];
    if (formats.some((f) => /^image\//i.test(f))) return true;
    const img = clipboard.readImage();
    return !!img && !img.isEmpty();
  }));
  // PNG bytes (a Buffer crosses IPC as a Uint8Array), or null without an image
  ipcMain.handle('clipboard:read-image', wrapHandler(async () => {
    const img = clipboard.readImage();
    if (!img || img.isEmpty()) return null;
    return { png: img.toPNG(), mime: 'image/png' };
  }));

  // ─── Dialog Handlers ──────────────────────────────────

  ipcMain.handle('dialog:open-file', wrapHandler(async (event, options = {}) => {
    const result = await dialog.showOpenDialog(winOf(event) || mainWindow, {
      title: options.title || 'Open File',
      defaultPath: options.defaultPath,
      properties: options.properties || ['openFile'],
      filters: options.filters || [{ name: 'All Files', extensions: ['*'] }],
    });

    if (result.canceled) return null;
    return result.filePaths;
  }));

  ipcMain.handle('dialog:save-file', wrapHandler(async (event, options = {}) => {
    const result = await dialog.showSaveDialog(winOf(event) || mainWindow, {
      title: options.title || 'Save File',
      defaultPath: options.defaultPath,
      filters: options.filters || [{ name: 'All Files', extensions: ['*'] }],
    });

    if (result.canceled) return null;
    return result.filePath;
  }));

  // ─── Window Controls ──────────────────────────────────
  // Each acts on the window that sent it.

  const live = (w) => !!w && !(w.isDestroyed && w.isDestroyed());

  ipcMain.on('window:minimize', (event) => {
    const w = winOf(event);
    if (live(w)) w.minimize();
  });

  ipcMain.on('window:maximize', (event) => {
    const w = winOf(event);
    if (!live(w)) return;
    if (w.isMaximized()) w.unmaximize();
    else w.maximize();
  });

  ipcMain.on('window:close', (event) => {
    const w = winOf(event);
    if (live(w)) w.close();
  });

  ipcMain.handle('window:is-maximized', (event) => {
    const w = winOf(event);
    return live(w) ? w.isMaximized() : false;
  });

  // ─── Windows: several, tabs move between them ─────────
  // See electron/window-registry.js for the hand-off and why it loses nothing.

  ipcMain.handle('window:info', wrapHandler(async (event) => {
    const e = windowRegistry.entryOf(event.sender);
    return e ? { id: e.id, number: e.number } : null;
  }));

  ipcMain.handle('window:list', wrapHandler(async (event) => windowRegistry.list(event.sender)));

  /* {unseen, flash}: this window's done-but-unseen panes; flash = a new one */
  ipcMain.handle('window:attention', wrapHandler(async (event, spec = {}) => attention(event, spec)));

  /* Agents panel: this window's rows in, everybody's merged list out */
  ipcMain.handle('window:agents-report', wrapHandler(async (event, rows) => {
    if (!windowRegistry.setAgents(event.sender, rows)) return false;
    /* What each terminal looks like now: a Background record keeps it */
    const entry = windowRegistry.entryOf(event.sender);
    if (entry) backgroundSessions.noteRows(entry.agents);
    broadcastAgents();
    return true;
  }));
  /* Sessions dock → Background: kept sessions this device detached (list;
     forget = off the list without ending it; rename = its alias). Every
     change is pushed to all windows as 'window:background-sessions'. */
  ipcMain.handle('window:background-sessions', wrapHandler(async () => backgroundSessions.list()));
  ipcMain.handle('window:background-forget', wrapHandler(async (event, keeperId) => {
    if (typeof keeperId !== 'string') throw new Error('Invalid session id');
    return backgroundSessions.remove(keeperId);
  }));
  ipcMain.handle('window:background-rename', wrapHandler(async (event, keeperId, alias) => {
    if (typeof keeperId !== 'string') throw new Error('Invalid session id');
    return backgroundSessions.rename(keeperId, typeof alias === 'string' ? alias : '');
  }));
  ipcMain.handle('window:agents', wrapHandler(async (event) => windowRegistry.agentRows(event.sender)));
  /* {windowId, tabId}: focus that window, which then opens that tab/pane */
  ipcMain.handle('window:focus-agent', wrapHandler(async (event, spec = {}) => focusAgent(event, spec)));
  /* {windowId, tabId, action, value}: that window renames/colours/mutes/closes that terminal */
  ipcMain.handle('window:session-action', wrapHandler(async (event, spec = {}) => sessionAction(event, spec)));

  /* Workspace restore (desktop; window:* is omitted on Android). take: what
     this window should recreate, once (null after, or when nothing is being
     restored). report: its tabs/layouts now. restored: tabs recreated and
     reconnects started (clears the restore-loop guard once all windows did). */
  ipcMain.handle('window:workspace-take', wrapHandler(async (event) => workspaceService.take(event.sender)));
  ipcMain.handle('window:workspace-report', wrapHandler(async (event, snapshot) => workspaceService.report(event.sender, snapshot)));
  ipcMain.handle('window:workspace-restored', wrapHandler(async (event) => workspaceService.restored(event.sender)));

  /* ─── Viewers: several clients on one session (window-registry.js) ───
     A window that does not own a session may show it too. join() answers
     the join id; the screen arrives as 'session:join-screen', then the
     live stream. The owner is asked for its screen with
     'session:snapshot-request' and answers with session:snapshot. */
  ipcMain.handle('session:join', wrapHandler(async (event, sessionId) => {
    return { joinId: windowRegistry.join(sessionId, event.sender) };
  }));
  ipcMain.handle('session:leave', wrapHandler(async (event, sessionId) => windowRegistry.leave(sessionId, event.sender)));
  /* Only the session's owner can answer (answerJoin checks the sender) */
  ipcMain.handle('session:snapshot', wrapHandler(async (event, joinId, snapshot) => {
    return windowRegistry.answerJoin(joinId, event.sender, snapshot || null);
  }));

  /* ─── Web mirror (electron/web/mirror.js) ───
     report: a PC window's tabs (browsers are ignored). state/select/command:
     from a browser (the gateway's allow-list). clients/kick: the PC's list of
     connected browsers (never reachable from one). */
  ipcMain.handle('mirror:report', wrapHandler(async (event, snapshot) => mirror.report(event.sender, snapshot)));
  ipcMain.handle('mirror:state', wrapHandler(async (event) => mirror.stateFor(event.sender)));
  ipcMain.handle('mirror:select', wrapHandler(async (event, windowId) => mirror.select(event.sender, windowId)));
  ipcMain.handle('mirror:command', wrapHandler(async (event, cmd) => {
    if (!windowRegistry.isVirtual(event.sender)) throw new Error('Only a browser sends mirror commands');
    return mirror.command(event.sender, cmd);
  }));
  ipcMain.handle('web:clients', wrapHandler(async (event) => {
    if (windowRegistry.isVirtual(event.sender)) throw new Error('Not available from the web');
    return mirror.clients();
  }));
  ipcMain.handle('web:kick', wrapHandler(async (event, clientId) => {
    if (windowRegistry.isVirtual(event.sender)) throw new Error('Not available from the web');
    return mirror.kick(clientId);
  }));

  /* A new empty window: offset from the one asking, or at {x, y} */
  ipcMain.handle('window:new', wrapHandler(async (event, opts) => {
    const e = windowRegistry.createWindow(placeNear(event, opts));
    return { id: e.id, number: e.number };
  }));

  /* Step 1 (source): main buffers these sessions' output from now on */
  ipcMain.handle('window:move-begin', wrapHandler(async (event, sessionIds) => {
    return windowRegistry.beginMove(Array.isArray(sessionIds) ? sessionIds : [], event.sender);
  }));

  /* Step 2 (source): the serialized tab, and where it goes: {target: id|'new', x?, y?, adoption} */
  ipcMain.handle('window:move-transfer', wrapHandler(async (event, moveId, spec = {}) => {
    const move = windowRegistry.getMove(moveId);
    if (!move || move.from !== event.sender) throw new Error('That move is no longer in progress');
    let target;
    try {
      target = spec.target === 'new' || spec.target == null
        ? windowRegistry.createWindow(placeNear(event, spec))
        : windowRegistry.byId(spec.target);
      if (!target) throw new Error('That window is gone');
      windowRegistry.setTarget(moveId, target.wc, spec.adoption || {});
    } catch (err) {
      windowRegistry.abort(moveId, 'failed');
      throw err;
    }
    return { id: target.id, number: target.number };
  }));

  /* Target: what was handed to it before its renderer listened */
  ipcMain.handle('window:take-adoptions', wrapHandler(async (event) => windowRegistry.takeAdoptions(event.sender)));

  /* Step 3 (target): tabs created; then per session, screen restored */
  ipcMain.handle('window:move-adopted', wrapHandler(async (event, moveId) => windowRegistry.adopted(moveId, event.sender)));
  ipcMain.handle('window:move-ready', wrapHandler(async (event, moveId, sessionId) => {
    return windowRegistry.commit(moveId, sessionId, event.sender);
  }));
  /* Only the two windows of the move may call it off */
  ipcMain.handle('window:move-abort', wrapHandler(async (event, moveId) => {
    const move = windowRegistry.getMove(moveId);
    if (!move) return false;
    if (move.from !== event.sender && move.to !== event.sender) {
      console.warn('[IPC] window:move-abort: refused, not a window of that move');
      throw new Error('That move belongs to another window');
    }
    return windowRegistry.abort(moveId, 'cancelled');
  }));

  /* A tab of window `fromWindowId` dropped on this window's tab bar: ask the
     source to move it here (only the source can serialize its terminals). */
  ipcMain.handle('window:request-move', wrapHandler(async (event, spec = {}) => {
    const from = windowRegistry.byId(spec.fromWindowId);
    const to = windowRegistry.entryOf(event.sender);
    if (!from || !to || from.wc === to.wc) return false;
    return windowRegistry.sendTo(from.wc, 'window:move-request', {
      tabId: spec.tabId, targetId: to.id, index: Number.isInteger(spec.index) ? spec.index : null,
    });
  }));

  /* A tab drag ended without a drop target: where is the pointer? Over
     another Termilab window (move there), outside every window (new window
     there), or over this one (nothing). */
  ipcMain.handle('window:drop-target', wrapHandler(async (event) => {
    const { screen } = require('electron');
    const p = screen.getCursorScreenPoint();
    const self = windowRegistry.entryOf(event.sender);
    const inside = (e) => {
      try {
        const b = e.win.getBounds();
        return p.x >= b.x && p.x < b.x + b.width && p.y >= b.y && p.y < b.y + b.height;
      } catch (_) { return false; }
    };
    if (self && self.win && inside(self)) return { kind: 'self', x: p.x, y: p.y };
    const other = windowRegistry.liveWindows().find(e => e.win && e !== self && inside(e));
    if (other) return { kind: 'window', id: other.id, x: p.x, y: p.y };
    return { kind: 'outside', x: p.x, y: p.y };
  }));

  // ─── Sync ─────────────────────────────────────────────

  ipcMain.handle('sync:status', wrapHandler(async () => {
    return await syncService.status();
  }));

  ipcMain.handle('sync:login', wrapHandler(async () => {
    return await syncService.login();
  }));

  ipcMain.handle('sync:logout', wrapHandler(async () => {
    await syncService.logout();
  }));

  /* A pull rewrites the store under every window. The one that asked
     reloads itself (as before); the others are told. */
  ipcMain.handle('sync:now', wrapHandler(changing('all', async () => {
    return await syncService.syncNow();
  })));

  // Boveda: la clave maestra sale del passphrase de la cuenta. El passphrase
  // llega aqui y va directo al servicio; no se registra ni vuelve en el sobre.
  ipcMain.handle('sync:setup-passphrase', wrapHandler(changing('all', async (event, passphrase) => {
    return await syncService.setupPassphrase(passphrase);
  })));

  ipcMain.handle('sync:unlock', wrapHandler(changing('all', async (event, passphrase) => {
    return await syncService.unlock(passphrase);
  })));

  ipcMain.handle('sync:devices', wrapHandler(async () => {
    return await syncService.devices();
  }));

  ipcMain.handle('sync:revoke-device', wrapHandler(async (event, id) => {
    await syncService.revokeDevice(id);
  }));

  ipcMain.handle('sync:pair-request', wrapHandler(async () => {
    return await syncService.pairingRequest();
  }));

  ipcMain.handle('sync:pair-pending', wrapHandler(async () => {
    return await syncService.pairingPending();
  }));

  // Emparejamiento en dos pasos: 'approve' manda solo la publica y 'confirm'
  // es lo unico que entrega la clave maestra, cuando el usuario ha comparado
  // los seis digitos. Ver el bloque de estados en sync-service.js.
  ipcMain.handle('sync:pair-approve', wrapHandler(async (event, id) => {
    return await syncService.pairingApprove(id);
  }));

  ipcMain.handle('sync:pair-confirm', wrapHandler(async (event, id) => {
    return await syncService.pairingConfirm(id);
  }));

  ipcMain.handle('sync:pair-reject', wrapHandler(async (event, id) => {
    await syncService.pairingReject(id);
  }));

  ipcMain.handle('sync:pair-claim', wrapHandler(async (event, id) => {
    return await syncService.pairingClaim(id);
  }));

  // ─── System Info ──────────────────────────────────────────

  ipcMain.handle('system:info', wrapHandler(async () => {
    return {
      platform: process.platform,
      arch: process.arch,
      hostname: os.hostname(),
      username: os.userInfo().username,
      shell: process.env.SHELL || 'unknown',
    };
  }));
}

/* Where a new window opens: centred-ish on {x, y} (a drop point), else
   offset from the window that asked. Same size as that window. */
function placeNear(event, opts = {}) {
  const src = winOf(event);
  let bounds = null;
  try { bounds = src && src.getBounds ? src.getBounds() : null; } catch (_) { bounds = null; }
  const width = bounds ? bounds.width : 1200;
  const height = bounds ? bounds.height : 800;
  if (Number.isFinite(opts.x) && Number.isFinite(opts.y)) {
    return { x: Math.round(opts.x - Math.min(200, width / 4)), y: Math.round(opts.y - 20), width, height };
  }
  if (bounds) return { x: bounds.x + 32, y: bounds.y + 32, width, height };
  return { width, height };
}

/**
 * Remove all IPC handlers. Called on app shutdown.
 */
function removeIpcHandlers() {
  const channels = [
    'ssh:connect', 'ssh:disconnect', 'ssh:host-key-response',
    'ssh:keeper-foreground', 'ssh:keeper-end', 'ssh:keeper-list', 'ssh:keeper-kill',
    'known-hosts:list', 'known-hosts:delete', 'known-hosts:import',
    'logs:list', 'logs:clear',
    'agent:status', 'agent:logs', 'agent:clear-logs', 'agent:approval-response', 'agent-talk:reply',
    'cli:status', 'cli:install', 'cli:uninstall',
    'web:status', 'web:enable', 'web:disable', 'web:set-name', 'web:grant-operator', 'web:peers', 'app:quit',
    'sftp:list', 'sftp:realpath', 'sftp:stat', 'sftp:mkdir', 'sftp:create-file',
    'sftp:rename', 'sftp:delete', 'sftp:chmod',
    'sftp:transfer-start', 'sftp:transfer-cancel',
    'sftp:open-remote', 'sftp:edit-start', 'sftp:edit-upload', 'sftp:edit-stop', 'sftp:cleanup',
    'local-fs:home', 'local-fs:list', 'local-fs:stat', 'local-fs:mkdir', 'local-fs:create-file',
    'local-fs:rename', 'local-fs:trash', 'local-fs:copy', 'local-fs:chmod', 'local-fs:open',
    'store:get-hosts', 'store:save-host', 'store:set-host-os', 'store:set-host-color', 'store:delete-host',
    'store:get-groups', 'store:save-group', 'store:delete-group',
    'store:get-snippets', 'store:save-snippet', 'store:delete-snippet',
    'store:get-keys', 'store:save-key', 'store:delete-key',
    'store:import-key', 'store:generate-key', 'store:paste-key',
    'store:get-port-forwards', 'store:save-port-forward', 'store:delete-port-forward',
    'app:get-settings', 'app:save-settings',
    'port-forward:start', 'port-forward:stop', 'port-forward:status',
    'local:spawn', 'local:kill', 'local:resume-forget',
    'local:keeper-foreground', 'local:keeper-end', 'local:keeper-list', 'local:keeper-kill',
    'dialog:open-file', 'dialog:save-file',
    'window:is-maximized',
    'window:info', 'window:list', 'window:attention', 'window:new', 'window:move-begin', 'window:move-transfer',
    'window:take-adoptions', 'window:move-adopted', 'window:move-ready', 'window:move-abort',
    'window:request-move', 'window:drop-target',
    'window:agents-report', 'window:agents', 'window:focus-agent', 'window:session-action',
    'window:background-sessions', 'window:background-forget', 'window:background-rename',
    'window:workspace-take', 'window:workspace-report', 'window:workspace-restored',
    'session:join', 'session:leave', 'session:snapshot',
    'mirror:report', 'mirror:state', 'mirror:select', 'mirror:command', 'web:clients', 'web:kick',
    'system:info',
    'sync:status', 'sync:login', 'sync:logout', 'sync:now',
    'sync:devices', 'sync:revoke-device',
    'sync:pair-request', 'sync:pair-pending', 'sync:pair-approve',
    'sync:pair-confirm', 'sync:pair-reject', 'sync:pair-claim',
  ];

  for (const channel of channels) {
    ipcMain.removeHandler(channel);
  }

  ipcMain.removeAllListeners('ssh:send-data');
  ipcMain.removeAllListeners('ssh:resize');
  ipcMain.removeAllListeners('session:conduct');
  ipcMain.removeAllListeners('local:write');
  ipcMain.removeAllListeners('local:resize');
  ipcMain.removeAllListeners('window:minimize');
  ipcMain.removeAllListeners('window:maximize');
  ipcMain.removeAllListeners('window:close');
}

module.exports = { registerIpcHandlers, removeIpcHandlers, attachWindow, attachWebClient, detachWebClient, setQuitting, endWindowSessions, attention, keptSessionsOf, endKeptWhenClosed, captureKeptForQuit, noteKeptOnQuit };
