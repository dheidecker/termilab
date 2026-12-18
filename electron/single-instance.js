/**
 * The second line of "one Termilab per userData", next to Electron's
 * app.requestSingleInstanceLock(). Pure Node, no `electron`: main.js passes
 * the paths in, scripts/lib/check-singleton.js tests it in a temp dir.
 *
 * Why the lock alone is not enough (Linux, seen on the owner's PC): Chromium's
 * lock is <userData>/SingletonLock|Socket|Cookie, symlinks into a
 * /tmp/scoped_dirXXXX/ folder. systemd-tmpfiles (`D /tmp ... 30d`) deletes
 * that folder's SingletonSocket + SingletonCookie once they are 30 days
 * untouched. A Termilab running for a month then cannot be reached: the next
 * launch takes the lock and starts a SECOND main process on the same
 * userData. The agent socket and the web mirror stay with the old one, so
 * the browser and the MCP see stale tabs, and nothing tells the user.
 * (macOS cleans $TMPDIR the same way after a few days.)
 *
 * Two answers:
 *  - otherInstance(): before creating anything, ask <userData>/agent.sock.
 *    A live Termilab answers there; this launch then asks it to show its
 *    window (agent op `app.show`) and quits. POSIX only: on Windows the agent
 *    pipe is per user, not per userData (a dev run would see the installed
 *    app), and the Windows lock has no temp files to lose.
 *  - keepSingletonFresh(): the primary touches those temp files every few
 *    hours, so tmpfiles never sees them as old.
 */
const fs = require('fs');
const net = require('net');
const path = require('path');
const { agentPaths } = require('./agent/paths');

const PROBE_TIMEOUT_MS = 2500;
const FRESHEN_EVERY_MS = 6 * 60 * 60 * 1000;

/**
 * Talk to whatever serves `socket`. Resolves, never rejects:
 *   { alive: false }                         nobody listens (no file, stale file, refused)
 *   { alive: true, pid, shown, error }       a process answered the connect; shown =
 *                                            it acknowledged `app.show` (an older
 *                                            Termilab answers `unknown-method`)
 */
function probeOther({ socket, tokenFile, timeoutMs = PROBE_TIMEOUT_MS }) {
  let token = '';
  try { token = fs.readFileSync(tokenFile, 'utf-8').trim(); } catch (_) { /* answered as unauthorized: still alive */ }
  return new Promise((resolve) => {
    const out = { alive: false, pid: null, shown: false, error: null };
    let settled = false;
    let buf = '';
    const finish = () => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      sock.destroy();
      resolve(out);
    };
    const timer = setTimeout(() => {
      if (out.alive && !out.error) out.error = 'timeout';
      finish();
    }, timeoutMs);
    const sock = net.connect(socket);
    const send = (id, method) => sock.write(`${JSON.stringify({ id, token, method, params: {}, client: 'termilab-second-launch' })}\n`);
    sock.setEncoding('utf-8');
    sock.on('connect', () => { out.alive = true; send(1, 'hello'); });
    sock.on('data', (d) => {
      buf += d;
      let nl;
      while ((nl = buf.indexOf('\n')) >= 0) {
        const line = buf.slice(0, nl);
        buf = buf.slice(nl + 1);
        let msg;
        try { msg = JSON.parse(line); } catch (_) { out.error = 'protocol'; finish(); return; }
        if (msg.error) { out.error = msg.error.code || 'error'; finish(); return; }
        if (msg.id === 1) {
          if (msg.result && Number.isInteger(msg.result.pid)) out.pid = msg.result.pid;
          send(2, 'app.show');
        } else if (msg.id === 2) {
          out.shown = !!(msg.result && msg.result.shown);
          finish();
          return;
        }
      }
    });
    sock.on('error', (err) => { if (out.alive && !out.error) out.error = err.code || 'error'; finish(); });
    sock.on('close', () => { if (out.alive && !out.error && !out.shown) out.error = 'closed'; finish(); });
  });
}

/**
 * Should this launch stand down? Resolves null (go on as the primary) or the
 * probe result (another Termilab owns this userData: quit).
 *   exempt: a dev run sharing the installed app's userData (no lock taken).
 */
async function otherInstance({ userDataDir, platform = process.platform, exempt = false, timeoutMs } = {}) {
  if (exempt || platform === 'win32' || !userDataDir) return null;
  const p = agentPaths(userDataDir, platform);
  const r = await probeOther({ socket: p.socket, tokenFile: p.token, timeoutMs });
  return r.alive ? r : null;
}

/**
 * Touch Chromium's singleton files (the socket the lock points to, its folder
 * and the cookie in that folder) so tmp cleaners leave them alone. Returns
 * the paths it touched; every error is ignored (nothing there, not a link).
 */
function freshenSingleton(userDataDir, now = new Date()) {
  const touched = [];
  let target;
  try {
    target = fs.readlinkSync(path.join(userDataDir, 'SingletonSocket'));
  } catch (_) { return touched; }
  if (!path.isAbsolute(target)) target = path.resolve(userDataDir, target);
  const dir = path.dirname(target);
  const touch = (p, link) => {
    try { (link ? fs.lutimesSync : fs.utimesSync)(p, now, now); touched.push(p); } catch (_) { /* gone */ }
  };
  touch(target, false);
  /* In the folder SingletonCookie is a symlink to a number: touch the link itself */
  touch(path.join(dir, 'SingletonCookie'), true);
  touch(dir, false);   // last: the two above do not change its mtime, but keep it explicit
  return touched;
}

/** Freshen now and every `everyMs` (unref'd). Returns the stop function. POSIX only. */
function keepSingletonFresh(userDataDir, { platform = process.platform, everyMs = FRESHEN_EVERY_MS } = {}) {
  if (platform === 'win32' || !userDataDir) return () => {};
  freshenSingleton(userDataDir);
  const t = setInterval(() => freshenSingleton(userDataDir), everyMs);
  if (t.unref) t.unref();
  return () => clearInterval(t);
}

module.exports = { probeOther, otherInstance, freshenSingleton, keepSingletonFresh, FRESHEN_EVERY_MS };
