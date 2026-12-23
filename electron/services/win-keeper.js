/**
 * Session keeper for LOCAL terminals on Windows: same interface as
 * local-keeper.js (Linux), another way of keeping them. Each kept shell lives
 * in its own process (electron/keeper/win/daemon.js, protocol there), started
 * detached, and a tab talks to it over a named pipe. No attach program and no
 * second pty: open() returns a pty-like object the tab uses as its pty.
 *
 * What that process runs on: a copy of Termilab's own Electron, as plain Node,
 * under %LOCALAPPDATA%\.termilab-keeper\runtime-<…>\termilab-keeper.exe. A copy,
 * because the installer ends every process whose path starts with Termilab's
 * folder (or is called Termilab.exe) before replacing it: a kept session has to
 * outlive an update. The dot keeps the path from starting with an install in
 * %LOCALAPPDATA%\Termilab. ~200 MB, copied once per Electron or keeper version.
 *
 * Sessions belong to a userData (<userData>/keeper): a dev run and the
 * installed app never see each other's.
 */
const fs = require('fs');
const net = require('net');
const os = require('os');
const path = require('path');
const crypto = require('crypto');
const { spawn } = require('child_process');
const keeper = require('./keeper-service');
const { sessionFor } = require('./local-keeper');
const { readLines, send, KV, PROTO } = require('../keeper/win/daemon');

const CAP = 20;
const CONNECT_MS = 3000;
const START_MS = 15000;
const INFO_MS = 10000;
const RUNTIME_KEEP_MS = 14 * 86400000;
const EXE = 'termilab-keeper.exe';
/* What electron.exe needs to run as Node */
const ELECTRON_FILES = ['ffmpeg.dll', 'icudtl.dat', 'snapshot_blob.bin', 'v8_context_snapshot.bin'];
const PACKAGES = ['node-pty', '@xterm/headless', '@xterm/addon-serialize', '@xterm/addon-unicode11'];
const fsp = fs.promises;
const wait = (ms) => new Promise(r => setTimeout(r, ms));

/* ── The runtime ── */

/** Root folder of an installed package (inside app.asar when packaged) */
function packageDir(name) {
  let dir = path.dirname(require.resolve(name));
  while (!fs.existsSync(path.join(dir, 'package.json'))) dir = path.dirname(dir);
  return dir;
}

/* Read and written, not fs.cp: the source may be inside app.asar */
async function copyTree(from, to, skip) {
  await fsp.mkdir(to, { recursive: true });
  for (const e of await fsp.readdir(from, { withFileTypes: true })) {
    const src = path.join(from, e.name);
    if (skip(src, e)) continue;
    if (e.isDirectory()) await copyTree(src, path.join(to, e.name), skip);
    else await fsp.writeFile(path.join(to, e.name), await fsp.readFile(src));
  }
}

const skipFor = (name, root) => (src, e) => {
  if (/\.(pdb|map|ts|cc|h)$/i.test(e.name) || /\.test\.js$/.test(e.name)) return true;
  if (name !== 'node-pty') return false;
  const rel = path.relative(root, src).split(path.sep);
  /* Only what it loads at run time, for this architecture */
  if (rel.length === 1) return !['lib', 'build', 'prebuilds', 'package.json'].includes(rel[0]);
  if (rel[0] === 'build') return rel[1] !== 'Release' || (rel.length === 3 && e.isDirectory() && e.name !== 'conpty');
  return rel[0] === 'prebuilds' && rel[1] !== `win32-${process.arch}`;
};

/* ── One connection ── */

function connect(pipe, timeout = CONNECT_MS) {
  return new Promise((resolve, reject) => {
    const sock = net.connect(pipe);
    const timer = setTimeout(() => { sock.destroy(); reject(new Error('the keeper did not answer')); }, timeout);
    sock.once('connect', () => { clearTimeout(timer); sock.removeListener('error', reject); sock.on('error', () => {}); resolve(sock); });
    sock.once('error', (err) => { clearTimeout(timer); reject(err); });
  });
}

/** A pty as local-shell-service uses one, whose shell is in a keeper */
class KeptPty {
  constructor(sock, shellPid) {
    this.pid = shellPid;
    this._sock = sock;
    this._pending = [];
    this._onData = null;
    this._onExit = null;
    this._exit = null;
    /* Closed without a word: that process died, and the shell with it */
    sock.on('close', () => this._end(101));
  }

  _message(m) {
    if (m.t === 'd') { if (this._onData) this._onData(m.s); else this._pending.push(m.s); }
    else if (m.t === 'exit') this._end(m.code);
  }

  _end(code) {
    if (this._exit) return;
    this._exit = { exitCode: code, signal: 0 };
    if (this._onExit) this._onExit(this._exit);
  }

  onData(cb) {
    /* Not now: the tab does not know its session id yet */
    setImmediate(() => {
      this._onData = cb;
      for (const s of this._pending.splice(0)) cb(s);
      if (this._exit && this._onExit) this._onExit(this._exit);
    });
  }

  onExit(cb) {
    this._onExit = (e) => { if (this._onData) { this._onExit = null; cb(e); } };
  }

  write(s) { send(this._sock, { t: 'd', s }); }
  resize(cols, rows) { send(this._sock, { t: 'r', cols, rows }); }
  /** Detach: the shell goes on */
  kill() { this._sock.end(); this._end(77); }
}

class WinKeeper {
  constructor() {
    /* null = Settings → Terminal → Keep sessions alive; the harness sets a boolean */
    this.keepOverride = null;
    /* The harness replaces these */
    this.baseDir = null;
    this.runDir = null;
    this.idleMs = null;
    this._prepared = null;
    /** id -> Promise: opens of one session, one after another */
    this._opening = new Map();
  }

  _base() { return this.baseDir || path.join(process.env.LOCALAPPDATA || path.join(os.homedir(), 'AppData', 'Local'), '.termilab-keeper'); }
  _run() { return this.runDir || path.join(require('electron').app.getPath('userData'), 'keeper'); }

  /** Is the option on? (global setting: local terminals have no host override) */
  async wanted() {
    if (typeof this.keepOverride === 'boolean') return this.keepOverride;
    try {
      const settings = await require('./store-service').getSettings();
      return settings?.terminal?.keepSessions !== false;
    } catch (_) { return false; }
  }

  prepare() {
    if (!this._prepared) {
      this._prepared = this._install().catch(err => ({ fallback: true, reason: `could not install the keeper (${err.code || err.message})` }));
      this._prepared.then((r) => { if (r.fallback) this._prepared = null; });
    }
    return this._prepared;
  }

  async _install() {
    await fsp.mkdir(this._run(), { recursive: true });
    const daemon = await fsp.readFile(path.join(__dirname, '..', 'keeper', 'win', 'daemon.js'));
    const roots = PACKAGES.map(name => [name, packageDir(name)]);
    const h = crypto.createHash('sha256').update(daemon);
    for (const [name, dir] of roots) h.update(`${name}@${JSON.parse(await fsp.readFile(path.join(dir, 'package.json'), 'utf-8')).version}\n`);
    const engine = process.versions.electron ? `e${process.versions.electron}` : `n${process.versions.node}`;
    const dir = path.join(this._base(), `runtime-${KV}-${engine}-${process.arch}-${h.digest('hex').slice(0, 10)}`);
    const ready = { exe: path.join(dir, EXE), script: path.join(dir, 'app', 'daemon.js') };
    if (!fs.existsSync(ready.exe)) {
      const tmp = path.join(this._base(), `.tmp-${crypto.randomBytes(6).toString('hex')}`);
      try {
        await fsp.mkdir(path.join(tmp, 'app'), { recursive: true });
        await fsp.copyFile(process.execPath, path.join(tmp, EXE));
        if (process.versions.electron) {
          for (const f of ELECTRON_FILES) await fsp.copyFile(path.join(path.dirname(process.execPath), f), path.join(tmp, f));
        }
        for (const [name, from] of roots) await copyTree(from, path.join(tmp, 'app', 'node_modules', ...name.split('/')), skipFor(name, from));
        await fsp.writeFile(path.join(tmp, 'app', 'daemon.js'), daemon);
        await this._rename(tmp, dir);
      } catch (err) {
        await fsp.rm(tmp, { recursive: true, force: true }).catch(() => {});
        if (!fs.existsSync(ready.exe)) throw err;   // else another Termilab installed it meanwhile
      }
    }
    const now = new Date();
    await fsp.utimes(dir, now, now).catch(() => {});
    this._prune(dir).catch(() => {});
    return ready;
  }

  /* An antivirus may hold the new files for a moment */
  async _rename(from, to) {
    for (let i = 0; ; i++) {
      try { await fsp.rename(from, to); return; } catch (err) {
        if (i >= 20 || !['EPERM', 'EACCES', 'EBUSY'].includes(err.code) || fs.existsSync(to)) throw err;
        await wait(250);
      }
    }
  }

  /** Runtimes of older versions nobody uses: a running .exe cannot be deleted, and it goes first */
  async _prune(current) {
    for (const name of await fsp.readdir(this._base())) {
      const dir = path.join(this._base(), name);
      if (!/^(runtime-|\.tmp-)/.test(name) || dir === current) continue;
      if (Date.now() - (await fsp.stat(dir)).mtimeMs < RUNTIME_KEEP_MS) continue;
      try { await fsp.rm(path.join(dir, EXE), { force: true }); } catch (_) { continue; }
      await fsp.rm(dir, { recursive: true, force: true }).catch(() => {});
    }
  }

  /* ── Sessions ── */

  _file(id) {
    if (!keeper.ID_RE.test(String(id))) throw new Error('bad keeper id');
    return path.join(this._run(), `${id}.json`);
  }

  /** Where session `id` listens, or null */
  _state(id) {
    try {
      const s = JSON.parse(fs.readFileSync(this._file(id), 'utf-8'));
      return typeof s.pipe === 'string' && s.pipe.startsWith('\\\\.\\pipe\\termilab-keeper-') && typeof s.token === 'string' ? s : null;
    } catch (_) { return null; }
  }

  _ids() {
    try { return fs.readdirSync(this._run()).map(f => /^([a-z0-9]{8,40})\.json$/.exec(f)).filter(Boolean).map(m => m[1]); } catch (_) { return []; }
  }

  /** Connected to session `id`, or null when it is not running (its file is then cleared) */
  async _dial(id) {
    const state = this._state(id);
    if (!state) return null;
    try { return { sock: await connect(state.pipe), state }; } catch (err) {
      if (err.code === 'ENOENT') { try { fs.unlinkSync(this._file(id)); } catch (_) { /* gone */ } return null; }
      throw err;
    }
  }

  /** One request, one answer. null: no such session */
  async _ask(id, op, timeout) {
    const c = await this._dial(id);
    if (!c) return null;
    return new Promise((resolve) => {
      const timer = setTimeout(() => c.sock.destroy(), timeout);
      c.sock.on('close', () => { clearTimeout(timer); resolve(null); });
      readLines(c.sock, resolve);
      send(c.sock, { op, token: c.state.token });
    });
  }

  /** `bin` (the Linux keeper's program) means nothing here; locate() gives a stand-in */
  locate() { return this._run(); }

  /* One that is there but does not answer in time is still a row: whoever
     compares its records with this list would take it for ended */
  async list() {
    const rows = await Promise.all(this._ids().map(async (id) => {
      const r = await this._ask(id, 'info', INFO_MS).catch(() => null);
      if (r && r.t === 'info') return r;
      return this._state(id) ? { id, isShell: false, fgCommand: null, shellPid: null } : null;
    }));
    return rows.filter(Boolean);
  }

  async kill(_bin, id) {
    this._file(id);
    if (await this._dial(id).then((c) => { if (c) c.sock.destroy(); return c; })) {
      await this._ask(id, 'kill', 6000);
      for (let i = 0; i < 30 && this._state(id); i++) await wait(100);
      if (this._state(id)) throw new Error('could not end the session');
    }
    /* Ended: also off the Sessions dock's Background list */
    require('./background-sessions').remove(id);
    return true;
  }

  /** {fgCommand, isShell, shellPid} of session id, or null */
  async foreground(_bin, id) {
    const row = await this._ask(id, 'info', INFO_MS);
    if (!row || row.t !== 'info') return null;
    return { fgCommand: row.fgCommand || null, isShell: row.isShell === true, shellPid: row.shellPid || null };
  }

  /** Everything on the shell's console already counts as its foreground */
  children() { return []; }

  /**
   * Session `sessionKey` for a tab: → { id, adopted, pty, existed } or a fallback.
   * opts: { sessionKey, cols, rows, cwd, shell, env } (env = all the shell gets)
   */
  async open(opts) {
    const sess = sessionFor(opts.sessionKey);
    if (!sess) return { fallback: true, reason: 'no session key' };
    const before = this._opening.get(sess.id) || Promise.resolve();
    const mine = before.catch(() => {}).then(() => this._open(sess, opts));
    this._opening.set(sess.id, mine);
    try { return await mine; } finally { if (this._opening.get(sess.id) === mine) this._opening.delete(sess.id); }
  }

  async _open(sess, { cols, rows, cwd, shell, env }) {
    let c = await this._dial(sess.id);
    let spec = null;
    if (!c) {
      if (sess.adopted) return { bin: this._run(), id: sess.id, adopted: true, existed: false, pty: this._gonePty() };
      if (this._ids().length >= CAP && (await this.list()).length >= CAP) {
        return { fallback: true, reason: `too many background sessions on this computer (${CAP}): end some in Hosts → Background` };
      }
      const prep = await this.prepare();
      if (prep.fallback) return prep;
      c = await this._start(prep, sess.id);
      spec = { shell, args: [], cwd, env, ...(this.idleMs ? { idleMs: this.idleMs } : {}) };
    }
    if (c.state.proto !== PROTO) { c.sock.destroy(); return { fallback: true, reason: 'it was started by another version of Termilab' }; }
    const pty = await this._attach(c, { cols, rows, spec });
    return { bin: this._run(), id: sess.id, adopted: sess.adopted, existed: !pty.created, pty };
  }

  async _start({ exe, script }, id) {
    /* detached: outside the job that ends Termilab's children with it. Its
       folder is ours, so it never holds the user's. */
    const child = spawn(exe, [script, this._run(), id], {
      detached: true, stdio: 'ignore', windowsHide: true, cwd: this._run(), env: { ...process.env, ELECTRON_RUN_AS_NODE: '1' },
    });
    let failed = null;
    child.on('error', (err) => { failed = err.code || err.message; });
    child.on('exit', (code) => { failed = failed || `exit ${code}`; });
    child.unref();
    for (const end = Date.now() + START_MS; Date.now() < end; await wait(25)) {
      const c = await this._dial(id);
      if (c) return c;
      if (failed) throw new Error(`the keeper did not start: ${failed}`);
    }
    throw new Error('the keeper did not start in time');
  }

  _attach({ sock, state }, { cols, rows, spec }) {
    return new Promise((resolve, reject) => {
      let pty = null;
      const timer = setTimeout(() => sock.destroy(), START_MS);
      sock.on('close', () => { clearTimeout(timer); if (!pty) reject(new Error('the keeper closed the connection')); });
      readLines(sock, (m) => {
        if (pty) { pty._message(m); return; }
        clearTimeout(timer);
        if (m.t === 'attached') {
          pty = new KeptPty(sock, m.shellPid);
          pty.created = !!m.created;
          resolve(pty);
        } else reject(new Error(m.error || 'the session is ending'));
      });
      send(sock, { op: 'attach', token: state.token, cols, rows, ...(spec ? { spec } : {}) });
    });
  }

  /* A Background session that is no longer there: the tab hears 102, as on Linux */
  _gonePty() {
    const sock = new net.Socket();
    const pty = new KeptPty(sock, null);
    pty._end(102);
    return pty;
  }
}

const service = new WinKeeper();
module.exports = service;
module.exports.WinKeeper = WinKeeper;
module.exports.sessionFor = sessionFor;
