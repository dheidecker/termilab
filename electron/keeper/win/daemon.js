/**
 * Session keeper for Windows: one process per kept local terminal, outside
 * Termilab, so its shell (an agent mid-task) outlives the tab, the window and
 * the app. Counterpart of the Linux C keeper (../README.md); started and spoken
 * to only by electron/services/win-keeper.js, which copies this file to the
 * runtime folder it runs from.
 *
 *   termilab-keeper.exe daemon.js <runDir> <id>
 *
 * It listens on a named pipe with a random name and writes
 * `<runDir>/<id>.json` {pipe, token, pid, kv, proto}. That folder is private to
 * the user, and every connection must send the token first: a pipe's default
 * ACL alone lets other users read from it.
 *
 * Protocol: one JSON object per line. The first one from the client is
 *   {op:'attach', token, cols, rows, spec?}   spec {shell, args, cwd, env, idleMs}
 *                                             creates the shell when there is none
 *   {op:'info', token} -> {t:'info', …}       then the connection ends
 *   {op:'kill', token} -> {t:'ok'}
 * After attach: c->d {t:'d',s} {t:'r',cols,rows}; d->c {t:'attached',created,
 * shellPid} {t:'d',s} {t:'exit',code}. Exit codes are those of the C keeper's
 * attach (0 shell exited, 75 replaced, 76 killed or expired, 102 no session).
 *
 * The screen is followed by a headless xterm (the renderer's own emulator), so
 * an attach gets the state itself, not a replay of raw output cut somewhere.
 */
const fs = require('fs');
const net = require('net');
const path = require('path');
const crypto = require('crypto');
const { fork, execFile } = require('child_process');

const KV = 1;
const PROTO = 1;
const SCROLLBACK = 5000;
const FIRST_ATTACH_MS = 20000;
const HELLO_MS = 5000;
const HELLO_MAX = 1024 * 1024;           // attach carries the environment
const LINE_MAX = 16 * 1024 * 1024;
const PAUSE_AT = 1024 * 1024;            // unsent bytes before the pty is paused
const SNAPSHOT_CHUNK = 1024 * 1024;     // a coloured scrollback can be longer than LINE_MAX
const STALL_MS = 60000;                  // a client that takes nothing for this long is dropped
/* DEC private modes the serializer leaves out */
const EXTRA_MODES = new Set([25, 1006, 1016]);

/** Calls onMessage for each JSON line; a bad or huge line ends the socket */
function readLines(sock, onMessage, max = LINE_MAX) {
  let parts = [];
  let size = 0;
  const limits = { max };
  sock.setEncoding('utf8');
  sock.on('data', (chunk) => {
    let rest = chunk;
    for (let nl = rest.indexOf('\n'); nl >= 0 && !sock.destroyed; nl = rest.indexOf('\n')) {
      const line = parts.join('') + rest.slice(0, nl);
      parts = []; size = 0;
      rest = rest.slice(nl + 1);
      let msg;
      try { msg = JSON.parse(line); } catch (_) { sock.destroy(); return; }
      onMessage(msg);
    }
    if (rest) { parts.push(rest); size += rest.length; }
    if (size > limits.max) sock.destroy();
  });
  return limits;
}

const send = (sock, msg) => { if (!sock.destroyed && sock.writable) sock.write(`${JSON.stringify(msg)}\n`); };
const clamp = (n, d) => Math.max(2, Math.min(1000, Math.floor(Number(n)) || d));

/* ── The screen ── */

class Screen {
  constructor(cols, rows) {
    const { Terminal } = require('@xterm/headless');
    const { SerializeAddon } = require('@xterm/addon-serialize');
    const { Unicode11Addon } = require('@xterm/addon-unicode11');
    this.term = new Terminal({ cols, rows, scrollback: SCROLLBACK, allowProposedApi: true });
    this.serializer = new SerializeAddon();
    this.term.loadAddon(this.serializer);
    this.term.loadAddon(new Unicode11Addon());
    this.term.unicode.activeVersion = '11';   // as the renderer
    this.title = '';
    this.cwd = '';
    this.modes = new Map();
    this.term.onTitleChange((t) => { this.title = t; });
    for (const final of ['h', 'l']) {
      this.term.parser.registerCsiHandler({ prefix: '?', final }, (params) => {
        for (const p of params) if (EXTRA_MODES.has(p)) this.modes.set(p, final);
        return false;
      });
    }
    this.term.parser.registerEscHandler({ final: 'c' }, () => { this.modes.clear(); return false; });
    /* The shell's folder (shell-memory.js), told again to whoever attaches */
    this.term.parser.registerOscHandler(9, (d) => { if (d.startsWith('9;')) this.cwd = d.slice(2); return false; });
  }

  write(data, done) { this.term.write(data, done); }

  resize(cols, rows) { if (cols !== this.term.cols || rows !== this.term.rows) this.term.resize(cols, rows); }

  /** What repaints a blank terminal of this size */
  snapshot() {
    return `\x1bc${this.serializer.serialize({ scrollback: SCROLLBACK })}`
      + [...this.modes].map(([p, f]) => `\x1b[?${p}${f}`).join('')
      + (this.title ? `\x1b]0;${this.title}\x07` : '')
      + (this.cwd ? `\x1b]9;9;${this.cwd}\x1b\\` : '');
  }
}

/* ── What runs in the console ── */

/** pids attached to the shell's console, the shell's included (the asking process, attached to
 *  ask, is not); [] when it could not be read */
function consolePids(shellPid) {
  return new Promise((resolve) => {
    const agent = fork(path.join(path.dirname(require.resolve('node-pty')), 'conpty_console_list_agent.js'), [String(shellPid)], { silent: true });
    const done = (pids) => { clearTimeout(timer); resolve(pids); };
    const timer = setTimeout(() => { agent.kill(); done([]); }, 5000);
    agent.on('message', m => done(Array.isArray(m.consoleProcessList) ? m.consoleProcessList.filter(p => p !== agent.pid) : []));
    agent.on('error', () => done([]));
    agent.on('exit', () => done([]));
  });
}

function processNames() {
  return new Promise((resolve) => {
    execFile('tasklist.exe', ['/fo', 'csv', '/nh'], { windowsHide: true, timeout: 5000, maxBuffer: 4 * 1024 * 1024 }, (err, stdout) => {
      const names = new Map();
      for (const m of String(stdout || '').matchAll(/^"([^"]+)","(\d+)"/gm)) names.set(Number(m[2]), m[1]);
      resolve(names);
    });
  });
}

/**
 * What runs in the shell: {isShell, fgCommand}. isShell only when it is known to
 * sit at its prompt: a tab in that state is ended without asking, so "could not
 * tell" must read as a program without a name.
 */
async function foreground(shellPid) {
  const pids = await consolePids(shellPid);
  if (!pids.includes(shellPid)) return { isShell: false, fgCommand: null };
  const others = pids.filter(p => p !== shellPid && p > 0);
  if (!others.length) return { isShell: true, fgCommand: null };
  const names = await processNames();
  /* The list is newest first: the last is what the shell itself started */
  const found = others.map(p => names.get(p)).filter(n => n && !/^(conhost|openconsole)\.exe$/i.test(n));
  return { isShell: false, fgCommand: found.length ? found[found.length - 1].replace(/\.exe$/i, '') : null };
}

/* ── The session ── */

class Session {
  constructor({ id, stateFile, pty = null }) {
    this.id = id;
    this.stateFile = stateFile;
    this.ptyLib = pty;
    this.token = crypto.randomBytes(32).toString('hex');
    this.pipe = `\\\\.\\pipe\\termilab-keeper-${crypto.randomBytes(16).toString('hex')}`;
    this.shell = null;
    this.screen = null;
    this.client = null;       // { sock, ready, queue, stalled }
    this.created = Math.floor(Date.now() / 1000);
    this.lastAttach = null;
    this.idleMs = 14 * 86400000;
    this.idleTimer = null;
    this.over = false;
  }

  async listen() {
    this.server = net.createServer(sock => this._connection(sock));
    this.server.maxConnections = 16;
    await new Promise((resolve, reject) => { this.server.once('error', reject); this.server.listen(this.pipe, resolve); });
    const tmp = `${this.stateFile}.${process.pid}.tmp`;
    fs.writeFileSync(tmp, JSON.stringify({ pipe: this.pipe, token: this.token, pid: process.pid, kv: KV, proto: PROTO }), { mode: 0o600 });
    fs.renameSync(tmp, this.stateFile);
    this.idleTimer = setTimeout(() => this.finish(76), FIRST_ATTACH_MS);
  }

  _authentic(token) {
    const a = Buffer.from(String(token || ''));
    const b = Buffer.from(this.token);
    return a.length === b.length && crypto.timingSafeEqual(a, b);
  }

  _connection(sock) {
    sock.on('error', () => {});
    const timer = setTimeout(() => sock.destroy(), HELLO_MS);
    let handler = null;
    const limits = readLines(sock, (msg) => {
      if (handler) { handler(msg); return; }
      clearTimeout(timer);
      if (!msg || !this._authentic(msg.token)) { sock.destroy(); return; }
      limits.max = LINE_MAX;
      handler = () => {};
      if (msg.op === 'attach') handler = this._attach(sock, msg) || handler;
      else if (msg.op === 'info') this._info().then((i) => { send(sock, i); sock.end(); }, () => sock.destroy());
      else if (msg.op === 'kill') { send(sock, { t: 'ok' }); sock.end(); this.finish(76); }
      else sock.destroy();
    }, HELLO_MAX);
    sock.on('close', () => clearTimeout(timer));
  }

  async _info() {
    return {
      t: 'info', id: this.id, created: this.created, lastAttach: this.lastAttach, pid: process.pid,
      shellPid: this.shell ? this.shell.pid : null, attached: !!this.client, keeperVersion: KV,
      ...(this.shell ? await foreground(this.shell.pid) : { isShell: false, fgCommand: null }),
    };
  }

  _attach(sock, msg) {
    if (this.over || (!this.shell && !msg.spec)) { send(sock, { t: 'exit', code: 102 }); sock.end(); return null; }
    const cols = clamp(msg.cols, 80);
    const rows = clamp(msg.rows, 24);
    const created = !this.shell;
    if (created) {
      try { this._spawn(msg.spec, cols, rows); } catch (err) {
        send(sock, { t: 'error', error: err.message });
        sock.end(() => this.finish(76));
        return null;
      }
    }
    /* The newest attach wins */
    if (this.client) { const old = this.client; this.client = null; send(old.sock, { t: 'exit', code: 75 }); old.sock.end(); }
    clearTimeout(this.idleTimer);
    this.lastAttach = Math.floor(Date.now() / 1000);
    const client = { sock, ready: false, queue: [], stalled: null };
    this.client = client;
    sock.on('drain', () => this._drained(client));
    sock.on('close', () => this._gone(client));
    send(sock, { t: 'attached', created, shellPid: this.shell.pid });
    /* Everything written before this point is in the snapshot; what comes
       after it waits in the queue */
    this.screen.write('', () => {
      if (this.client !== client) return;
      this.screen.resize(cols, rows);
      const snap = this.screen.snapshot();
      for (let i = 0; i < snap.length; i += SNAPSHOT_CHUNK) send(sock, { t: 'd', s: snap.slice(i, i + SNAPSHOT_CHUNK) });
      client.ready = true;
      for (const s of client.queue) send(sock, { t: 'd', s });
      client.queue = [];
      this._resizeShell(cols, rows);
    });
    return (m) => {
      if (this.client !== client || !m) return;
      if (m.t === 'd' && typeof m.s === 'string') { try { this.shell.write(m.s); } catch (_) { /* exiting */ } }
      else if (m.t === 'r') {
        const c = clamp(m.cols, 80);
        const r = clamp(m.rows, 24);
        this.screen.write('', () => { if (!this.over) { this.screen.resize(c, r); this._resizeShell(c, r); } });
      }
    };
  }

  _resizeShell(cols, rows) {
    if (this.over || (this.shell.cols === cols && this.shell.rows === rows)) return;
    try { this.shell.resize(cols, rows); } catch (_) { /* exiting */ }
  }

  _spawn(spec, cols, rows) {
    const pty = this.ptyLib || require('node-pty');
    if (Number.isFinite(spec.idleMs) && spec.idleMs > 0) this.idleMs = Math.min(spec.idleMs, 2 ** 31 - 1);
    this.shell = pty.spawn(String(spec.shell), Array.isArray(spec.args) ? spec.args : [], {
      name: 'xterm-256color', cols, rows, cwd: spec.cwd, env: { ...spec.env, TERMILAB_KEEPER_ID: this.id }, useConpty: true,
    });
    this.screen = new Screen(cols, rows);
    /* With nobody attached, the terminal's own answers (cursor position,
       device attributes) come from here, or a program asking would hang */
    this.screen.term.onData((d) => { if (!this.client) { try { this.shell.write(d); } catch (_) { /* exiting */ } } });
    this.shell.onData((data) => {
      this.screen.write(data);
      const c = this.client;
      if (!c) return;
      if (!c.ready) { c.queue.push(data); return; }
      send(c.sock, { t: 'd', s: data });
      if (c.sock.writableLength > PAUSE_AT && !c.stalled) {
        this.shell.pause();
        c.stalled = setTimeout(() => c.sock.destroy(), STALL_MS);
      }
    });
    this.shell.onExit(() => { this.shellGone = true; this.finish(0); });
  }

  _drained(client) {
    if (!client.stalled) return;
    clearTimeout(client.stalled);
    client.stalled = null;
    if (!this.over) this.shell.resume();
  }

  _gone(client) {
    this._drained(client);
    if (this.client !== client) return;
    this.client = null;
    if (!this.over) this.idleTimer = setTimeout(() => this.finish(76), this.idleMs);
  }

  /** The session is over: tell the client, end what is left of the console, leave */
  finish(code) {
    if (this.over) return;
    this.over = true;
    clearTimeout(this.idleTimer);
    try {
      if (JSON.parse(fs.readFileSync(this.stateFile, 'utf-8')).token === this.token) fs.unlinkSync(this.stateFile);
    } catch (_) { /* already gone, or another daemon's */ }
    if (this.client) { send(this.client.sock, { t: 'exit', code }); this.client.sock.end(); }
    this.server.close();
    this._endShell().finally(() => setTimeout(() => process.exit(0), 200));
  }

  async _endShell() {
    if (!this.shell || this.shellGone) return;
    const pid = this.shell.pid;
    const pids = await consolePids(pid);
    for (const p of new Set([...pids, pid])) { try { process.kill(p); } catch (_) { /* gone */ } }
  }
}

if (require.main === module) {
  const [runDir, id] = process.argv.slice(2);
  if (!runDir || !/^[a-z0-9]{8,40}$/.test(id || '')) process.exit(101);
  /* One bad event must not take the shell down with it */
  process.on('uncaughtException', (err) => {
    try { fs.appendFileSync(path.join(runDir, 'keeper.log'), `${new Date().toISOString()} ${id} ${err.stack || err}\n`); } catch (_) { /* no disk */ }
  });
  new Session({ id, stateFile: path.join(runDir, `${id}.json`) }).listen().catch(() => process.exit(101));
}

module.exports = { Session, Screen, readLines, send, KV, PROTO };
