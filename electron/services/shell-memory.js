/**
 * What a local terminal was doing, for the next launch (Windows).
 *
 * The session keeper (win-keeper.js) carries a shell through closing Termilab,
 * not through a power-off, and it can be switched off. For when the shell did
 * die, per tab (by its stable sessionKey), this remembers
 *   cwd     the shell's folder: cmd.exe reports it in every prompt (OSC 9;9,
 *           added to PROMPT by promptEnv()); the restored shell starts there
 *   claude  {id, project} of the Claude Code conversation running in it: the
 *           restored tab offers to resume it (never runs it on its own)
 * workspace-service writes both in workspace.json. Never screen contents.
 *
 * Which conversation belongs to which tab is not guessed: Claude Code keeps
 * `~/.claude/sessions/<pid>.json` ({sessionId, cwd, startedAt, kind}) while it
 * runs, and that pid descends from the tab's shell. The process table costs
 * over a second (PowerShell), so it is read only when a pid never seen before
 * shows up; afterwards the small file alone says if the conversation changed
 * (/clear, /resume).
 *
 * A conversation is dropped only when its process is gone for MISSES polls
 * while the shell lives on (the user left Claude). At a Windows shutdown the
 * processes die one by one, Claude maybe first: hold() stops the dropping.
 */
const fs = require('fs');
const os = require('os');
const path = require('path');
const { execFile } = require('child_process');
const { projectOf } = require('./claude-history');

const POLL_MS = 5000;
const MISSES = 2;
const MAX_DEPTH = 32;
const MAX_PATH = 1024;
const TAIL_MAX = MAX_PATH + 16;
const ID_RE = /^[A-Za-z0-9][A-Za-z0-9-]{0,127}$/;
const CWD_MARK = '\x1b]9;9;';
const CWD_RE = /\x1b\]9;9;([^\x07\x1b]*)(?:\x07|\x1b\\)/g;

/** An absolute path with nothing that would act as a key press, or null */
function cleanPath(p) {
  if (typeof p !== 'string' || !p || p.length > MAX_PATH || /[\u0000-\u001f\u007f]/.test(p)) return null;
  return path.win32.isAbsolute(p) || path.posix.isAbsolute(p) ? p : null;
}

/** {id, project} or null */
function cleanConversation(c) {
  if (!c || typeof c !== 'object' || !ID_RE.test(String(c.id || ''))) return null;
  const project = cleanPath(c.project);
  return project ? { id: String(c.id), project } : null;
}

const isCmd = (shell) => /^cmd(\.exe)?$/i.test(path.win32.basename(String(shell || '')));

/** {PROMPT} that makes cmd.exe report its folder, keeping the user's own prompt */
function promptEnv(shell, env = process.env) {
  if (!isCmd(shell)) return {};
  const key = Object.keys(env).find(k => k.toUpperCase() === 'PROMPT') || 'PROMPT';
  const own = env[key] || '$P$G';
  return /\$e\]9;9;/i.test(own) ? {} : { [key]: `$E]9;9;$P$E\\${own}` };
}

/** Map pid -> {ppid, created (ms)} of every process; rejects if it cannot be read */
function processTable() {
  const script = 'Get-CimInstance Win32_Process -Property ProcessId,ParentProcessId,CreationDate | ForEach-Object { '
    + "if ($_.CreationDate) { '{0} {1} {2}' -f $_.ProcessId,$_.ParentProcessId,([DateTimeOffset]$_.CreationDate).ToUnixTimeMilliseconds() } }";
  return new Promise((resolve, reject) => {
    execFile('powershell.exe', ['-NoProfile', '-NonInteractive', '-Command', script],
      { windowsHide: true, timeout: 20000, maxBuffer: 4 * 1024 * 1024 }, (err, stdout) => {
        if (err) { reject(err); return; }
        const table = new Map();
        for (const line of String(stdout).split('\n')) {
          const m = /^(\d+) (\d+) (\d+)\s*$/.exec(line);
          if (m) table.set(Number(m[1]), { ppid: Number(m[2]), created: Number(m[3]) });
        }
        resolve(table);
      });
  });
}

/**
 * The nearest of `shells` (Set of pids) above `pid`: {shell, depth} or null.
 * Windows reuses pids and never clears a dead parent's: a "parent" younger
 * than its child is another process.
 */
function shellAbove(pid, table, shells) {
  let cur = pid;
  for (let depth = 0; depth < MAX_DEPTH; depth++) {
    if (shells.has(cur)) return { shell: cur, depth };
    const p = table.get(cur);
    const parent = p && table.get(p.ppid);
    if (!parent || p.ppid === cur || parent.created > p.created) return null;
    cur = p.ppid;
  }
  return null;
}

const pidAlive = (pid) => {
  try { process.kill(pid, 0); return true; } catch (err) { return err.code === 'EPERM'; }
};

/* A registry file that outlived its Claude: the pid is another process now */
const isReused = (r, own) => !!r.startedAt && own.created > r.startedAt + 1000;

class ShellMemory {
  constructor({ enabled = process.platform === 'win32', configDir = null, table = processTable, alive = pidAlive, pollMs = POLL_MS } = {}) {
    this.enabled = enabled;
    this.configDir = configDir;
    this._table = table;
    this._alive = alive;
    this._pollMs = pollMs;
    /** sessionKey -> { cwd, claude } */
    this.records = new Map();
    /** sessionId -> { key, pty, tail } of the shells running now */
    this._shells = new Map();
    /** `${pid}:${startedAt}` -> { pid, sessionId, depth, misses } | null (not in a tab of ours) */
    this._owners = new Map();
    this._timer = null;
    this._polling = null;
    this._holdUntil = 0;
    /** Something to save changed (workspace-service) */
    this.onChange = null;
  }

  _dir() { return this.configDir || process.env.CLAUDE_CONFIG_DIR || path.join(os.homedir(), '.claude'); }

  _set(key, patch) {
    const old = this.records.get(key) || { cwd: null, claude: null };
    const next = { ...old, ...patch };
    if (JSON.stringify(old) === JSON.stringify(next)) return;
    this.records.set(key, next);
    if (this.onChange) this.onChange();
  }

  /** Tabs about to be restored: what is known until their shells run again */
  seed(tabs) {
    if (!this.enabled) return;
    for (const t of tabs || []) {
      if (t.kind !== 'local' || !t.sessionKey) continue;
      this.records.set(t.sessionKey, { cwd: cleanPath(t.cwd), claude: cleanConversation(t.resume) });
    }
  }

  /** What to save for a tab: {cwd?, resume?} */
  fields(key) {
    const r = this.records.get(key);
    return { ...(r && r.cwd ? { cwd: r.cwd } : {}), ...(r && r.claude ? { resume: { ...r.claude } } : {}) };
  }

  /** The folder a restored shell starts in, if it is still there */
  cwdFor(key) {
    const r = key ? this.records.get(key) : null;
    if (!r || !r.cwd) return null;
    try { return fs.statSync(r.cwd).isDirectory() ? r.cwd : null; } catch (_) { return null; }
  }

  /** The user dismissed the offer to resume */
  forget(key) {
    if (this.records.has(key)) this._set(key, { claude: null });
  }

  /** Windows is shutting down (or asked to): processes dying now were not left by the user */
  hold(ms = 60000) { this._holdUntil = Date.now() + ms; }

  /* ── The shells ── */

  /** existed: a kept shell reattached; Claude may have been left while nobody looked */
  started(sessionId, key, pty, { existed = false } = {}) {
    if (!this.enabled || !key) return;
    this._shells.set(sessionId, { key: String(key), pty, tail: '', verify: existed });
    /* The Claude in it was placed under the tab it had before, or nowhere: look again */
    if (existed) for (const [k, o] of this._owners) if (!o || !this._shells.has(o.sessionId)) this._owners.delete(k);
    if (!this._timer) {
      this._timer = setInterval(() => { this.poll().catch(() => {}); }, this._pollMs);
      if (this._timer.unref) this._timer.unref();
    }
  }

  ended(sessionId) {
    this._shells.delete(sessionId);
    if (!this._shells.size) { clearInterval(this._timer); this._timer = null; }
  }

  /** Output of a shell: the last folder it reported (a report may be cut between chunks) */
  output(sessionId, data) {
    const s = this._shells.get(sessionId);
    if (!s) return;
    if (!s.tail && !data.includes('\x1b')) return;
    const text = s.tail + data;
    let cwd = null;
    let end = 0;
    for (const m of text.matchAll(CWD_RE)) { cwd = cleanPath(m[1]) || cwd; end = m.index + m[0].length; }
    if (cwd) this._set(s.key, { cwd });
    const rest = text.slice(end);
    const at = rest.lastIndexOf('\x1b');
    /* `ESC \` ends a report: with one cut there, keep from its beginning */
    const mark = rest.lastIndexOf(CWD_MARK);
    const from = mark >= 0 ? mark : at;
    const open = from >= 0 && (mark >= 0 || CWD_MARK.startsWith(rest.slice(from)));
    s.tail = open && rest.length - from <= TAIL_MAX ? rest.slice(from) : '';
  }

  /* ── The conversations ── */

  poll() {
    if (!this._polling) this._polling = this._poll().finally(() => { this._polling = null; });
    return this._polling;
  }

  async _registry() {
    const dir = path.join(this._dir(), 'sessions');
    let names;
    try { names = await fs.promises.readdir(dir); } catch (_) { return []; }
    const out = [];
    for (const name of names) {
      const m = /^(\d+)\.json$/.exec(name);
      if (!m || !this._alive(Number(m[1]))) continue;
      try {
        const d = JSON.parse(await fs.promises.readFile(path.join(dir, name), 'utf-8'));
        if (d.kind && d.kind !== 'interactive') continue;
        out.push({ pid: Number(m[1]), key: `${m[1]}:${d.startedAt || 0}`, startedAt: Number(d.startedAt) || 0, id: d.sessionId, cwd: d.cwd });
      } catch (_) { /* being written: next time */ }
    }
    return out;
  }

  async _poll() {
    if (!this._shells.size) return;
    const verify = [...this._shells].filter(([, s]) => s.verify);
    const reg = await this._registry();
    if (reg.some(r => !this._owners.has(r.key))) await this._locate(reg.filter(r => !this._owners.has(r.key)));

    /* One conversation per tab: the one nearest to its shell */
    const best = new Map();
    for (const r of reg) {
      const o = this._owners.get(r.key);
      if (!o || !this._shells.has(o.sessionId)) continue;
      o.misses = 0;
      const b = best.get(o.sessionId);
      if (!b || o.depth < b.o.depth) best.set(o.sessionId, { r, o });
    }
    for (const [sessionId, { r }] of best) {
      const s = this._shells.get(sessionId);
      if (!s) continue;
      const claude = await this._conversation(r, this.records.get(s.key));
      if (this._shells.get(sessionId) === s) this._set(s.key, { claude });
    }

    const present = new Set(reg.map(r => r.key));
    if (reg.every(r => this._owners.has(r.key))) {
      for (const [sessionId, s] of verify) {
        s.verify = false;
        if (!best.has(sessionId) && this._shells.get(sessionId) === s) this._set(s.key, { claude: null });
      }
    }
    for (const [key, o] of this._owners) {
      if (present.has(key)) continue;
      if (!o) { this._owners.delete(key); continue; }
      if (Date.now() < this._holdUntil) continue;
      o.misses += 1;
      if (o.misses < MISSES) continue;
      this._owners.delete(key);
      const s = this._shells.get(o.sessionId);
      if (s && !best.has(o.sessionId)) this._set(s.key, { claude: null });
    }
  }

  /**
   * Is conversation `id` open in a Claude Code that runs now, and where?
   * shells() → [{pid, ...}], every shell of ours: → null (not running) or
   * {running: true, shell: the entry it runs under, null if not ours}
   */
  async whereIs(id, shells) {
    if (!this.enabled || !ID_RE.test(String(id || ''))) return null;
    const open = (await this._registry()).filter(r => r.id === id);
    if (!open.length) return null;
    const [table, list] = await Promise.all([this._table(), shells()]);
    const byPid = new Map(list.filter(s => s.pid > 0).map(s => [s.pid, s]));
    let running = false;
    for (const r of open) {
      const own = table.get(r.pid);
      if (!own || isReused(r, own)) continue;
      running = true;
      const up = shellAbove(r.pid, table, new Set(byPid.keys()));
      if (up) return { running, shell: byPid.get(up.shell) };
    }
    return running ? { running, shell: null } : null;
  }

  async _locate(list) {
    let table;
    try { table = await this._table(); } catch (err) {
      console.warn('[ShellMemory] Could not read the process table:', err.message);
      return;   // tried again at the next poll
    }
    /* After the wait: a tab may have attached meanwhile */
    const shells = new Map();
    for (const [sessionId, s] of this._shells) if (s.pty && s.pty.pid > 0) shells.set(s.pty.pid, sessionId);
    const pids = new Set(shells.keys());
    for (const r of list) {
      const own = table.get(r.pid);
      if (!own) continue;
      const up = isReused(r, own) ? null : shellAbove(r.pid, table, pids);
      this._owners.set(r.key, up ? { pid: r.pid, sessionId: shells.get(up.shell), depth: up.depth, misses: 0 } : null);
    }
  }

  /* {id, project} once the conversation has a transcript: before its first
     message there is nothing `claude --resume` could open */
  async _conversation(r, record) {
    const prev = record && record.claude;
    if (prev && prev.id === r.id) return prev;
    const c = cleanConversation({ id: r.id, project: r.cwd });
    return c ? cleanConversation({ id: c.id, project: await projectOf(c.id, c.project, this._dir()) }) : null;
  }
}

module.exports = new ShellMemory();
module.exports.ShellMemory = ShellMemory;
module.exports.promptEnv = promptEnv;
module.exports.shellAbove = shellAbove;
module.exports.processTable = processTable;
module.exports.cleanPath = cleanPath;
module.exports.cleanConversation = cleanConversation;
