/* `termilab --cli <args>` / `termilab --mcp [args]`: run the command line
   (electron/agent/cli.js) or the MCP server (electron/agent/mcp.js) instead
   of the GUI, so AppImage, Termilab.exe and the mac binary all have the same
   entry points. It re-runs this binary in node mode (ELECTRON_RUN_AS_NODE)
   with stdio inherited; spawnSync blocks before `ready`, so no window and no
   GPU process ever start, and nothing of ours touches stdout. The FIRST of the
   two flags wins: `--cli run web echo --mcp` runs a command, not the server.
   deb and pacman ship /usr/bin/termilab-cli and termilab-mcp, which skip this hop. */
{
  const at = process.argv.findIndex(a => a === '--cli' || a === '--mcp');
  if (at >= 0) {
    const { spawnSync } = require('child_process');
    /* macOS: LaunchServices registers this waiting parent as a visible app
       (Dock icon for as long as the MCP server runs). 'prohibited' takes it
       out of lsappinfo visibleProcessList; measured 2026-10-18 on a packaged
       universal 1.22.0: without it the parent stays listed the whole run, with
       it only for ~150 ms at startup (Electron registers before main.js runs).
       The bin/termilab-* launchers in the .app skip this hop entirely. */
    if (process.platform === 'darwin') {
      try { require('electron').app.setActivationPolicy('prohibited'); } catch { /* old Electron: keep going */ }
    }
    const script = process.argv[at] === '--cli' ? 'cli.js' : 'mcp.js';
    const r = spawnSync(process.execPath, [require('path').join(__dirname, 'agent', script), ...process.argv.slice(at + 1)], {
      stdio: 'inherit',
      windowsHide: true,
      env: { ...process.env, ELECTRON_RUN_AS_NODE: '1' },
    });
    process.exit(r.status ?? 1);
  }
}

/* Linux: type through GTK's built-in input method, not IBus. IBus on X11
   intermittently stops delivering keys to Chromium (spaces vanish, Shift+letter
   stuck in a preedit, inputs stop typing). gtk-im-context-simple still does
   dead keys (´ ¨ ^ `) and Compose; CJK IMEs are lost. GTK reads the variable
   lazily, the first time a text field takes focus, so setting it here works for
   every launch path (deb, pacman, AppImage, updater relaunch, npm run dev).
   Not `--disable-gtk-ime`: that drops dead keys too (´ a gives "a").
   Opt out with TERMILAB_USE_SYSTEM_IME=1. */
if (process.platform === 'linux' && process.env.TERMILAB_USE_SYSTEM_IME !== '1') {
  process.env.GTK_IM_MODULE = 'gtk-im-context-simple';
}

const { app, BrowserWindow, ipcMain, dialog, Menu } = require('electron');
const path = require('path');
/* `npm run dev` gets its own userData (<userData>-dev, hosts seeded from the
   real one) so it runs next to the installed app: electron/dev-data.js.
   Before any service is required: store-service reads userData at load. */
const devData = require('./dev-data').setupDevUserData(app);
const devSeparate = devData.mode === 'separate';
if (devSeparate) {
  console.log(`[Main] Dev run: userData ${devData.dir}${devData.copied.length ? ` (seeded: ${devData.copied.join(', ')})` : ''}`);
}
/* Before any handler is registered: the web mirror's gateway calls the same
   functions (electron/web/ipc-tap.js). Electron's behaviour is unchanged. */
require('./web/ipc-tap').install(ipcMain);

const { registerIpcHandlers, removeIpcHandlers, attachWindow, attachWebClient, detachWebClient, setQuitting, keptSessionsOf, endKeptWhenClosed, captureKeptForQuit, noteKeptOnQuit } = require('./ipc-handlers');
const { guardNavigation } = require('./navigation-guard');
const windowRegistry = require('./window-registry');
const sshService = require('./services/ssh-service');
const sftpService = require('./services/sftp-service');
const transferService = require('./services/transfer-service');
const sftpEditService = require('./services/sftp-edit-service');
const portForwardService = require('./services/port-forward-service');
const localShellService = require('./services/local-shell-service');
const syncService = require('./services/sync-service');
const hostKeyService = require('./services/host-key-service');
const connectionLogService = require('./services/connection-log-service');
const workspaceService = require('./services/workspace-service');
const agentService = require('./agent/agent-service');
const singleInstance = require('./single-instance');
const remoteAccess = require('./web/remote-access');

// Every open window (keeps them from being garbage collected). Several since
// multi-window; what goes to which one is electron/window-registry.js.
const windows = new Set();
let handlersRegistered = false;
// before-quit holds the first quit until the history is written (see below)
let quitCleanupDone = false;
let installingUpdate = false;
/* deb/pacman: relaunch ourselves after the install (see updater:install).
   Armed only once the updater says it is really quitting for the update. */
let relaunchAfterUpdate = false;   // asked for: a deb/pacman install was clicked
let relaunchArmed = false;         // the install succeeded and the app is quitting for it
let relaunchScheduled = false;     // one waiter, however many will-quit passes
let quittingForUpdate = false;     // before-quit-for-update came: the install went through
// Windows exist (or the restore is creating them): second-instance may act
let launched = false;
const QUIT_LOG_TIMEOUT_MS = 2000;
// Windows closed by the user after saying yes to "close its sessions?"
const closeConfirmed = new WeakSet();

/**
 * A full Termilab window (tab bar, Hosts, sidebar). `bounds` places it: a tab
 * dropped outside a window opens one where it was dropped.
 */
function createWindow(bounds = {}, { maximized = false } = {}) {
  const preloadPath = path.join(__dirname, 'preload.js');
  const first = windows.size === 0;

  const place = {};
  for (const k of ['x', 'y', 'width', 'height']) {
    if (Number.isFinite(bounds[k])) place[k] = Math.round(bounds[k]);
  }

  const win = new BrowserWindow({
    width: 1200,
    height: 800,
    ...place,
    minWidth: 900,
    minHeight: 600,
    frame: false,
    titleBarStyle: process.platform === 'darwin' ? 'hidden' : undefined,
    backgroundColor: '#0d1117',
    show: false,
    icon: path.join(__dirname, '../assets/icon.png'),
    webPreferences: {
      preload: preloadPath,
      nodeIntegration: false,
      contextIsolation: true,
      sandbox: false,
      webSecurity: true,
      spellcheck: false,
      webviewTag: false,
    },
  });
  windows.add(win);

  // IPC handlers once, with the first window; every window joins the registry
  if (!handlersRegistered) {
    handlersRegistered = true;
    registerIpcHandlers(win);
  } else {
    attachWindow(win);
  }

  // Show window once content is ready to avoid white flash
  win.once('ready-to-show', () => {
    if (maximized) win.maximize();
    win.show();
  });

  // Load the app
  if (process.env.VITE_DEV_SERVER_URL) {
    win.loadURL(process.env.VITE_DEV_SERVER_URL);
    // DevTools in development, for the first window only (they steal focus)
    if (first && !process.env.TERMILAB_NO_DEVTOOLS) win.webContents.openDevTools({ mode: 'detach' });
  } else {
    win.loadFile(path.join(__dirname, '../dist/index.html'));
  }

  // Never navigate away from the app (a dropped file, a stray link); external
  // http(s)/mailto links open in the default browser, file:// never does
  guardNavigation(win);

  win.on('close', (event) => {
    if (hideForWeb(win, event)) return;
    confirmClose(win, event);
  });

  /* Windows shutting down or logging off kills us without a before-quit:
     save the workspace now, before the shells (and what runs in them) die */
  if (process.platform === 'win32' && primaryInstance) {
    const save = (fn) => { try { fn(); } catch (err) { console.error('[Main] Could not save the workspace:', err.message); } };
    win.on('query-session-end', () => save(() => workspaceService.sessionEnding()));
    win.on('session-end', () => save(() => workspaceService.quitFlushSync()));
  }

  win.on('closed', () => {
    windows.delete(win);
  });

  return win;
}

/* Closing one of several windows ends its sessions (like closing its tabs):
   ask first if it has any. The last window closes as it always did.
   Kept sessions (session keeper) are the exception: closing only detaches
   them, so the question is whether to leave them running in the background
   (the Sessions dock lists them under Background) or end them too. */
function confirmClose(win, event) {
  if (quitCleanupDone || closeConfirmed.has(win)) return;
  const others = [...windows].filter(w => w !== win && !w.isDestroyed());
  if (others.length === 0) return;
  const open = windowRegistry.sessionsOf(win.webContents).length;
  if (open === 0) return;
  event.preventDefault();
  const kept = keptSessionsOf(win).length;
  const plural = (n, one, many) => (n === 1 ? one : many.replace('#', n));
  const ask = kept === 0
    ? {
      buttons: ['Close Window', 'Cancel'],
      defaultId: 1,
      cancelId: 1,
      message: plural(open, 'Close this window and its open session?', 'Close this window and its # open sessions?'),
      detail: 'Any running process in them will be terminated.',
    }
    : {
      buttons: ['Keep Running in Background', 'End Sessions', 'Cancel'],
      defaultId: 0,
      cancelId: 2,
      message: plural(kept, 'This window has a session kept alive in the background.', 'This window has # sessions kept alive in the background.'),
      detail: plural(kept, 'Keep running — find it under Sessions → Background to reopen it later. Or end it and every process in it.',
        'Keep running — find them under Sessions → Background to reopen them later. Or end them and every process in them.')
        + (open > kept ? ` ${plural(open - kept, 'The other open session', `The other ${open - kept} open sessions`)} will be terminated either way.` : ''),
    };
  dialog.showMessageBox(win, { type: 'question', ...ask }).then(({ response }) => {
    if (response === ask.cancelId || win.isDestroyed()) return;
    if (kept > 0 && response === 1) endKeptWhenClosed(win);
    closeConfirmed.add(win);
    win.close();
  }).catch(() => {});
}

windowRegistry.setWindowFactory((bounds) => createWindow(bounds));

// ─── Web mirror (electron/web/) ─────────────────────────
/* The server is required lazily: nothing of it loads unless remote access is
   on. Wiring (electron/web/remote-access.js) calls syncWebServer(identity) at
   boot and on every change, or startWebServer/stopWebServer directly.
   identity = { getAllowedLogin(), getDnsName(), getPort()?, listenPort }.
   Linux only: server.js start() refuses elsewhere (no listener at all).

   TERMILAB_TEST_WEB_PEER_ROOT=1 (scripts/e2e-web-*.mjs only, and only in an
   unpackaged app) makes the server treat every loopback peer as uid 0, so the
   e2e proxy can stand in for tailscaled. It is an environment variable on
   purpose: no setting can turn it on, and a packaged build ignores it. */
let webServer = null;
let webStarting = null;

function webTestPeerRoot() {
  if (process.env.TERMILAB_TEST_WEB_PEER_ROOT !== '1' || app.isPackaged) return false;
  console.warn('[web] TEST MODE (TERMILAB_TEST_WEB_PEER_ROOT=1): every loopback peer is taken for tailscaled');
  return true;
}

function webServerActive() {
  return !!(webServer && webServer.isRunning());
}

async function startWebServer(identity) {
  if (devSeparate) throw new Error('No web server in a development run');
  if (webServerActive()) return webServer.address();
  if (webStarting) return webStarting;
  webStarting = (async () => {
    const { createWebServer } = require('./web/server');
    const storeService = require('./services/store-service');
    const srv = createWebServer({
      listenPort: identity.listenPort,
      ...(webTestPeerRoot() ? { peerUid: () => 0 } : {}),
      getAllowedLogin: identity.getAllowedLogin,
      getDnsName: identity.getDnsName,
      getPort: identity.getPort,
      info: { name: identity.name || require('os').hostname(), version: app.getVersion() },
      gateway: {
        /* The browser never holds a password: ssh:connect from it uses the saved one */
        getHost: async (id) => (await storeService.getHosts()).find(h => h && h.id === id) || null,
        /* Each browser is one more (virtual, never owning) window in the registry */
        onConnect: (wc) => attachWebClient(wc),
        onDisconnect: (wc) => detachWebClient(wc),
      },
    });
    const address = await srv.start();
    webServer = srv;
    return address;
  })();
  try { return await webStarting; } finally { webStarting = null; }
}

async function stopWebServer() {
  if (webStarting) { try { await webStarting; } catch (_) { /* failed: nothing to stop */ } }
  const srv = webServer;
  webServer = null;
  if (srv) await srv.stop();
}

/** Start or stop per settings.remoteAccess.enabled. */
async function syncWebServer(identity) {
  const storeService = require('./services/store-service');
  const settings = await storeService.getSettings();
  const enabled = !!(settings && settings.remoteAccess && settings.remoteAccess.enabled);
  if (enabled && identity) return startWebServer(identity);
  await stopWebServer();
  return null;
}

/* remote-access.js starts/stops the server with the Tailscale identity.
   A separate dev run never serves: the installed app owns Tailscale serve
   and :7444, and the dev copy must not take them over or switch them off. */
remoteAccess.configure({ syncServer: syncWebServer, ...(devSeparate ? { blocked: 'Remote access is off in a development run (npm run dev): the installed Termilab serves it' } : {}) });

/* While the web mirror is on, closing the last window hides it instead: the
   browser mirrors this renderer's tabs, and the app keeps running for it
   (second-instance / dock click shows it again). macOS quits from its app
   menu (Cmd+Q). Linux and Windows have no menu, so there the user is asked:
   keep running (the default, also Escape) or quit. Settings → Remote access
   has a Quit button too (app:quit). */
let askingKeepRunning = false;
function hideForWeb(win, event) {
  if (quitCleanupDone || !webServerActive()) return false;
  const others = [...windows].filter(w => w !== win && !w.isDestroyed() && w.isVisible());
  if (others.length > 0) return false;
  event.preventDefault();
  if (process.platform === 'darwin') { win.hide(); return true; }
  if (askingKeepRunning) return true;
  askingKeepRunning = true;
  const hide = () => { try { if (!win.isDestroyed()) win.hide(); } catch (_) { /* gone */ } };
  Promise.resolve(dialog.showMessageBox(win, {
    type: 'question',
    buttons: ['Keep running for remote access', 'Quit Termilab'],
    defaultId: 0,
    cancelId: 0,
    message: 'Keep Termilab running for remote access?',
    detail: 'Remote access is on: your browser keeps using this computer while Termilab runs hidden. Open Termilab again to bring the window back.',
  })).then(({ response }) => {
    if (response === 1) app.quit();
    else hide();
  }).catch(hide).finally(() => { askingKeepRunning = false; });
  return true;
}

/* macOS has a visible app menu: give it New Window (Cmd+Shift+N). Elsewhere
   the window is frameless with no menu bar; the renderer handles Ctrl+Shift+N. */
function setupMenu() {
  if (process.platform !== 'darwin') return;
  Menu.setApplicationMenu(Menu.buildFromTemplate([
    { role: 'appMenu' },
    {
      label: 'File',
      submenu: [
        { label: 'New Window', accelerator: 'CmdOrCtrl+Shift+N', click: () => createWindow(nextToFocused()) },
        { role: 'close' },
      ],
    },
    { role: 'editMenu' },
    { role: 'viewMenu' },
    { role: 'windowMenu' },
  ]));
}

function nextToFocused() {
  const w = BrowserWindow.getFocusedWindow() || [...windows][0];
  if (!w || w.isDestroyed()) return {};
  const b = w.getBounds();
  return { x: b.x + 32, y: b.y + 32, width: b.width, height: b.height };
}

// ─── Auto-Updater ───────────────────────────────────────

function setupAutoUpdater() {
  // Always register IPC handlers so Settings UI doesn't crash
  const isDev = !!process.env.VITE_DEV_SERVER_URL;

  if (isDev) {
    // Dev mode: register stub handlers
    ipcMain.handle('updater:version', () => app.getVersion());
    ipcMain.handle('updater:check', async () => ({ success: false, error: 'Updates not available in dev mode' }));
    ipcMain.handle('updater:download', async () => ({ success: false, error: 'Updates not available in dev mode' }));
    ipcMain.handle('updater:install', () => {});
    return;
  }

  try {
    const { autoUpdater } = require('electron-updater');

    autoUpdater.autoDownload = false;
    autoUpdater.autoInstallOnAppQuit = true;

    autoUpdater.on('checking-for-update', () => {
      sendUpdateStatus('checking');
    });

    autoUpdater.on('update-available', (info) => {
      sendUpdateStatus('available', {
        version: info.version,
        releaseDate: info.releaseDate,
        releaseNotes: info.releaseNotes,
      });
    });

    autoUpdater.on('update-not-available', () => {
      sendUpdateStatus('up-to-date');
    });

    autoUpdater.on('download-progress', (progress) => {
      sendUpdateStatus('downloading', {
        percent: Math.round(progress.percent),
        transferred: progress.transferred,
        total: progress.total,
      });
    });

    autoUpdater.on('update-downloaded', (info) => {
      sendUpdateStatus('ready', { version: info.version });
    });

    autoUpdater.on('error', (err) => {
      sendUpdateStatus('error', { message: err.message });
    });

    /* Emitted only when the update really is being installed (electron's
       native autoUpdater; electron-updater's BaseUpdater emits it on it after a
       successful install, right before app.quit()). */
    try {
      require('electron').autoUpdater.on('before-quit-for-update', () => {
        quittingForUpdate = true;
        installingUpdate = true;
        if (relaunchAfterUpdate) relaunchArmed = true;
      });
    } catch (err) {
      console.error('[Updater] before-quit-for-update unavailable:', err.message);
    }

    // IPC: Check for updates
    ipcMain.handle('updater:check', async () => {
      try {
        const result = await autoUpdater.checkForUpdates();
        return { success: true, data: result };
      } catch (err) {
        return { success: false, error: err.message };
      }
    });

    // IPC: Download update
    ipcMain.handle('updater:download', async () => {
      try {
        await autoUpdater.downloadUpdate();
        return { success: true };
      } catch (err) {
        return { success: false, error: err.message };
      }
    });

    // IPC: Install update (quit and install)
    ipcMain.handle('updater:install', () => {
      // The updater drives its own quit; before-quit must not hold it.
      installingUpdate = true;
      /* deb/pacman: electron-updater would relaunch through app.relaunch(),
         and Chromium's relauncher starts the new Termilab with
         no_new_privs set, which breaks snap/sudo in local terminals until
         the user reopens the app by hand. Relaunch it ourselves instead,
         from a detached waiter (through systemd --user when there is one, so
         it never inherits our own no_new_privs either). */
      const pkgType = linuxPackageType();
      relaunchAfterUpdate = pkgType === 'deb' || pkgType === 'pacman';
      if (relaunchAfterUpdate) autoUpdater.autoRunAppAfterInstall = false;
      autoUpdater.quitAndInstall(false, true);
      /* The deb/pacman/NSIS/AppImage install runs synchronously inside
         quitAndInstall; on success electron-updater queues
         before-quit-for-update + app.quit() with setImmediate (queued before
         this one). Still not quitting here = it failed (pkexec cancelled,
         dpkg/pacman error, already running): undo, so the next ordinary
         quit is ordinary. macOS installs asynchronously (Squirrel): left as is. */
      if (process.platform !== 'darwin') {
        setImmediate(() => {
          if (quittingForUpdate || quitCleanupDone) return;
          installingUpdate = false;
          relaunchAfterUpdate = false;
          autoUpdater.autoRunAppAfterInstall = true;
        });
      }
    });

    // IPC: Get current version
    ipcMain.handle('updater:version', () => {
      return app.getVersion();
    });

    // Check for updates after a short delay.
    // Log the failure: swallowing it meant a broken update feed looked
    // identical to "you are up to date", with nothing in the console.
    setTimeout(() => {
      autoUpdater.checkForUpdates().catch((err) => {
        console.error('[Updater] Startup check failed:', err.message);
      });
    }, 5000);

  } catch (err) {
    console.log('[Updater] electron-updater not available:', err.message);
  }
}

function sendUpdateStatus(status, data = {}) {
  // Every window: each has its own Settings → About and update banner
  windowRegistry.broadcast('updater:status', { status, ...data });
}

// ─── Relaunch after a Linux package update ─────────────────

/* `resources/package-type` decides electron-updater's Linux updater class:
   'deb' / 'pacman'; the AppImage has none (and relaunches by spawning itself). */
function linuxPackageType() {
  if (process.platform !== 'linux') return null;
  try {
    return require('fs').readFileSync(require('path').join(process.resourcesPath, 'package-type'), 'utf-8').trim();
  } catch (_) {
    return null;
  }
}

/* Waits for this process to exit, then starts Termilab again. */
function relaunchDetached() {
  try {
    /* systemd-run starts the new instance with the user manager's env, not
       ours: carry the IME opt-out across (GTK_IM_MODULE itself is re-set by
       the top of this file on every start). */
    const keepEnv = process.env.TERMILAB_USE_SYSTEM_IME ? '-E TERMILAB_USE_SYSTEM_IME ' : '';
    const script = 'while kill -0 "$1" 2>/dev/null; do sleep 0.2; done; '
      + 'state=$(systemctl --user is-system-running 2>/dev/null); '
      + 'if command -v systemd-run >/dev/null 2>&1 && { [ "$state" = running ] || [ "$state" = degraded ]; }; then '
      + `exec systemd-run --user --collect --quiet ${keepEnv}-- "$0"; fi; exec "$0"`;
    const child = require('child_process').spawn('/bin/sh', ['-c', script, process.execPath, String(process.pid)], {
      detached: true,
      stdio: 'ignore',
    });
    child.unref();
  } catch (err) {
    console.error('[Updater] Could not schedule the relaunch:', err.message);
  }
}

// ─── App Lifecycle ──────────────────────────────────────

/* The single will-quit listener for the deb/pacman relaunch: it acts only
   once the install succeeded (relaunchArmed), and schedules one waiter. */
app.on('will-quit', () => {
  if (!relaunchArmed || relaunchScheduled) return;
  relaunchScheduled = true;
  relaunchDetached();
});

/* One Termilab per user (per userData): a second launch would restore the
   same workspace, re-attach the same kept sessions (kicking the first
   instance's tabs) and both would overwrite workspace.json. The second one
   hands over to the first and quits. A dev run on its own userData
   (dev-data.js) has its own lock, so it starts while the installed app is
   open; one that shares it (TERMILAB_DEV_SHARED_DATA=1, --user-data-dir)
   is exempt, as before.
   The updater relaunch is unaffected: its waiter starts the new instance
   only after this process has exited (and released the lock). */
const isDevRun = !!process.env.VITE_DEV_SERVER_URL;
const lockExempt = isDevRun && !devSeparate;
/* let: a launch that got the lock can still find another Termilab on this
   userData (standDownIfOtherInstance) and turn into a second instance. */
let primaryInstance = lockExempt || app.requestSingleInstanceLock();
if (!primaryInstance) {
  app.quit();
} else {
  app.on('second-instance', () => onSecondInstance());
  /* A later launch that slipped past a lost lock asks over the agent socket */
  agentService.onShow = () => onSecondInstance();
}

/**
 * The lock can be lost while we run: tmp cleaners delete the files it points
 * to (electron/single-instance.js), and the next launch then gets the lock
 * too. So the primary also asks the agent socket of its userData: a Termilab
 * that answers there is already running. It is asked to come forward and this
 * one quits before creating any window or service (and, as a second instance,
 * never writes the workspace). Resolves true when this launch stands down.
 */
async function standDownIfOtherInstance() {
  if (lockExempt) return false;
  let other = null;
  try {
    other = await singleInstance.otherInstance({ userDataDir: app.getPath('userData') });
  } catch (err) {
    console.error('[Main] Could not check for another Termilab:', err.message);
  }
  if (!other) return false;
  primaryInstance = false;
  console.log(`[Main] Termilab is already running${other.pid ? ` (pid ${other.pid})` : ''} on this userData; ${other.shown ? 'brought it forward' : `it did not come forward (${other.error || 'no answer'})`}. Quitting.`);
  if (!other.shown) {
    /* An older Termilab does not know app.show: say so instead of vanishing */
    try {
      await dialog.showMessageBox({
        type: 'info',
        title: 'Termilab',
        message: 'Termilab is already running',
        detail: `Another Termilab${other.pid ? ` (process ${other.pid})` : ''} is already open with your data, but it did not bring its window forward. `
          + 'Quit it (Settings → Quit Termilab, or end that process) and open Termilab again.',
        buttons: ['OK'],
      });
    } catch (_) { /* no dialog: quit anyway */ }
  }
  app.quit();
  return true;
}

/** Another launch: bring this instance forward (a fresh window if none is open). */
function onSecondInstance() {
  if (!launched) return;   // still restoring: its windows are on their way
  const live = [...windows].filter(w => !w.isDestroyed());
  if (live.length === 0) { createWindow(); return; }
  const win = live.find(w => w.isFocused && w.isFocused()) || live[live.length - 1];
  if (win.isMinimized()) win.restore();
  win.show();
  win.focus();
}

app.whenReady().then(async () => {
  if (!primaryInstance) return;
  if (await standDownIfOtherInstance()) return;
  /* Keep the lock's temp files from looking old to tmpfiles (single-instance.js) */
  if (!lockExempt) singleInstance.keepSingletonFresh(app.getPath('userData'));
  setupMenu();
  /* The windows of the last run (workspace-service.js), each where it was and
     with its tabs to recreate; or one fresh window. Never blocks the launch. */
  let plan = null;
  try {
    plan = await workspaceService.begin();
  } catch (err) {
    console.error('[Main] Could not read the saved workspace:', err.message);
  }
  if (plan && plan.windows.length) {
    for (const w of plan.windows) {
      const win = createWindow(w.bounds || {}, { maximized: w.maximized });
      workspaceService.assign(win, w);
    }
  } else {
    createWindow();
  }
  launched = true;
  setupAutoUpdater();
  /* Local API for AI agents (termilab-mcp): a 0600 unix socket / named pipe
     in userData, never TCP. Another Termilab already serving it (a dev run
     next to the installed app) keeps it. */
  agentService.start({ userDataDir: app.getPath('userData') })
    .catch(err => console.error('[Main] Agent API not started:', err.message));
  /* Remote access (Tailscale serve): revalidate a stored "on" and serve again,
     or turn it off if Tailscale is no longer ready. Never blocks the launch. */
  if (!devSeparate) remoteAccess.resume()
    .catch(err => console.error('[Main] Remote access not resumed:', err.message));

  // Back to the window: pick up what other devices changed meanwhile.
  app.on('browser-window-focus', () => syncService.onFocus());

  // macOS: re-create window when dock icon is clicked
  app.on('activate', () => {
    if (BrowserWindow.getAllWindows().length === 0) {
      createWindow();
    } else if (![...windows].some(w => !w.isDestroyed() && w.isVisible())) {
      onSecondInstance();   // hidden by hideForWeb: bring it back
    }
  });
});

// Quit when all windows are closed (except on macOS)
app.on('window-all-closed', () => {
  if (webServerActive()) return;   // the web mirror keeps the app alive
  if (process.platform !== 'darwin') {
    app.quit();
  }
});

// Cleanup on quit.
// Electron does not await this handler, so the FIRST quit is held with
// preventDefault() until the open history entries are stamped under the store
// lock (a synchronous write here could overlap an in-flight async one and
// drop its entry). Then app.quit() again; the flag lets that second pass
// through, so there is no quit loop. closeAllForQuit has its own hard timeout
// and the race below is the backstop: quitting can never hang on it.
// An update install drives its own quit: no hold, synchronous stamp.
app.on('before-quit', async (event) => {
  // The second instance quitting at once owns nothing: it must not write the workspace
  if (!primaryInstance) return;
  if (quitCleanupDone) return;
  quitCleanupDone = true;
  // Windows closing from here on end nothing themselves: this handler does
  setQuitting(true);
  /* Kept sessions as they are now, before anything below disconnects them:
     with "Restore tabs on startup" off they go to Sessions → Background */
  const kept = captureKeptForQuit();
  if (installingUpdate) {
    noteKeptOnQuit(kept).catch(() => {});
    connectionLogService.closeAllSync();
    try { workspaceService.quitFlushSync(); } catch (err) { console.error('[Main] Could not save the workspace:', err.message); }
  } else {
    event.preventDefault();
    let timer;
    Promise.race([
      Promise.all([
        connectionLogService.closeAllForQuit(QUIT_LOG_TIMEOUT_MS),
        /* Windows, tabs and splits for the next launch, before anything closes */
        workspaceService.quitFlush().catch(err => console.error('[Main] Could not save the workspace:', err.message)),
        noteKeptOnQuit(kept).catch(err => console.error('[Main] Could not list background sessions:', err.message)),
      ]),
      new Promise(r => { timer = setTimeout(r, QUIT_LOG_TIMEOUT_MS + 500); }),
    ]).catch(err => console.error('[Main] Could not close history on quit:', err.message))
      .finally(() => { clearTimeout(timer); app.quit(); });
  }
  hostKeyService.rejectAll();
  // Transfers first (each deletes its .termilab-part), then the temp copies
  // of opened/edited remote files: nothing of SFTP may stay in /tmp.
  transferService.cancelAll();
  sftpEditService.closeAllSync();
  try {
    await sshService.disconnectAll();
    sftpService.closeAll();
    await portForwardService.stopAll();
    await agentService.stop();
    await remoteAccess.stop();
    await stopWebServer().catch(err => console.error('[Main] Could not stop the web server:', err.message));
    await localShellService.killAll();
    syncService.stop();
    removeIpcHandlers();
  } catch (err) {
    console.error('[Main] Cleanup error during quit:', err.message);
  }
});

// Prevent the app from crashing on unhandled errors
process.on('uncaughtException', (error) => {
  console.error('[Main] Uncaught exception:', error);
});

process.on('unhandledRejection', (reason) => {
  console.error('[Main] Unhandled rejection:', reason);
});

/* scripts/lib/check-main-lifecycle.js loads this file with a stubbed electron */
module.exports = {
  startWebServer,
  stopWebServer,
  syncWebServer,
  webServerActive,
  _test: {
    windows,
    confirmClose,
    setupAutoUpdater,
    onSecondInstance,
    hideForWeb,
    /* Stand-in web server for hideForWeb ({isRunning}) */
    setWebServer: (srv) => { webServer = srv; },
    markLaunched: () => { launched = true; },
    state: () => ({ installingUpdate, relaunchAfterUpdate, relaunchArmed, relaunchScheduled, primaryInstance }),
  },
};
