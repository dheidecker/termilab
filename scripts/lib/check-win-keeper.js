/**
 * Kept local terminals on Windows (electron/services/win-keeper.js, electron/keeper/win/daemon.js):
 *  WK1  screen: colours, cursor, modes, title and folder come back in a snapshot
 *  WK2  (Windows, real cmd.exe from here on) kept, detached, reattached: same shell,
 *       a program that went on meanwhile, and what it printed
 *  WK3  the process that opened it dies (hard): the session lives on, another attaches
 *  WK4  foreground: nothing at the prompt, the program's name while it runs, never
 *       "at the prompt" when it cannot tell; a session that does not answer stays listed
 *  WK5  End: the program, the shell and the keeper are gone; also after `exit` and on expiry
 *  WK6  newest attach wins (75), a missing adopted session says 102, a wrong token gets nothing
 *  WK7  a lot of output, complete and in order, also with nobody reading for a while; a huge
 *       coloured scrollback still reattaches
 *  WK8  local-shell-service: kept/existed, closing the tab detaches, End ends, option off = plain shell
 *
 * Its own runtime and sessions, in a temporary folder.
 */
const assert = require('assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { spawn } = require('child_process');

const wait = (ms) => new Promise(r => setTimeout(r, ms));
const alive = (pid) => { try { process.kill(pid, 0); return true; } catch (err) { return err.code === 'EPERM'; } };
async function until(what, fn, ms = 15000) {
  for (const end = Date.now() + ms; Date.now() < end; await wait(50)) { const v = await fn(); if (v) return v; }
  return assert.fail(`timed out: ${what}`);
}

async function seccionWinKeeper({ check, ROOT }) {
  const { Screen } = require(path.join(ROOT, 'electron', 'keeper', 'win', 'daemon.js'));
  const screenOf = async (text, cols = 40, rows = 10) => {
    const s = new Screen(cols, rows);
    await new Promise(r => s.write(text, r));
    return s;
  };
  const lines = (s) => Array.from({ length: s.term.buffer.active.length }, (_, i) => s.term.buffer.active.getLine(i).translateToString(true));

  await check('WK1 screen snapshot', async () => {
    const text = `${Array.from({ length: 30 }, (_, i) => `linea ${i} 🚀`).join('\r\n')}\r\n\x1b[1;31mrojo\x1b[0m\x1b]0;mi titulo\x07\x1b]9;9;C:\\uno\x1b\\`
      + '\x1b[?2004h\x1b[?1000h\x1b[?1006h\x1b[?25l\x1b[3;5H';
    const a = await screenOf(text);
    const b = await screenOf(`basura${a.snapshot()}`);
    assert.deepStrictEqual(lines(b), lines(a));
    assert.strictEqual(b.snapshot(), a.snapshot());
    assert.deepStrictEqual([b.title, b.cwd], ['mi titulo', 'C:\\uno']);
    assert.deepStrictEqual([b.term.buffer.active.cursorX, b.term.buffer.active.cursorY], [4, 2]);
    for (const m of ['?1006h', '?25l', '?2004h']) assert.ok(a.snapshot().includes(m), m);
    const alt = await screenOf('normal\x1b[?1049h\x1b[Halterna');
    const alt2 = await screenOf(alt.snapshot());
    assert.strictEqual(alt2.term.buffer.active.type, 'alternate');
    await new Promise(r => alt2.write('\x1b[?1049l', r));
    assert.strictEqual(lines(alt2)[0], 'normal');
  });

  if (process.platform !== 'win32') return;

  const { WinKeeper } = require(path.join(ROOT, 'electron', 'services', 'win-keeper.js'));
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'termilab-wk-'));
  const make = (o = {}) => Object.assign(new WinKeeper(), { baseDir: path.join(tmp, 'base'), runDir: path.join(tmp, 'run'), keepOverride: true }, o);
  const wk = make();
  const env = { ...process.env, PROMPT: '$E]9;9;$P$E\\$P$G' };
  const node = `"${process.execPath}"`;
  const script = (name, src) => { const f = path.join(tmp, name); fs.writeFileSync(f, src); return `${node} "${f}"`; };
  const open = async (key, o = {}, k = wk) => {
    const r = await k.open({ sessionKey: key, cols: 100, rows: 30, cwd: tmp, shell: process.env.COMSPEC, env, ...o });
    assert.ok(!r.fallback, r.reason);
    const t = { ...r, out: '', exit: null };
    r.pty.onData((d) => { t.out += d; });
    r.pty.onExit((e) => { t.exit = e.exitCode; });
    return t;
  };
  const daemonPid = (id) => JSON.parse(fs.readFileSync(path.join(tmp, 'run', `${id}.json`), 'utf-8')).pid;
  const ticker = script('ticker.js', `let n = 0; console.log('PID=' + process.pid + ';'); setInterval(() => { console.log('tick ' + (n++) + ';'); require('fs').writeFileSync(${JSON.stringify(path.join(tmp, 'ticks'))}, String(n)); }, 100);`);
  const ticks = () => { try { return Number(fs.readFileSync(path.join(tmp, 'ticks'), 'utf-8')) || 0; } catch (_) { return 0; } };

  try {
    let a;
    let progPid;
    await check('WK2 kept, detached and reattached', async () => {
      a = await open('uno');
      assert.strictEqual(a.existed, false);
      await until('prompt', () => a.out.includes(`]9;9;${tmp}`));
      a.pty.write(`${ticker}\r`);
      progPid = Number((await until('program', () => /PID=(\d+);/.exec(a.out)))[1]);
      await until('ticks', () => a.out.includes('tick 3;'));
      a.pty.kill();
      const n = ticks();
      await until('it goes on alone', () => ticks() > n + 5);
      const b = await open('uno', { cols: 120, rows: 35 });
      assert.strictEqual(b.existed, true);
      assert.strictEqual(b.pty.pid, a.pty.pid, 'another shell');
      await until('its screen', () => b.out.includes('tick 3;'));
      const seen = [...b.out.matchAll(/tick (\d+);/g)].map(m => Number(m[1]));
      const last = seen[seen.length - 1];
      await until('live output', () => b.out.includes(`tick ${last + 5};`));
      assert.ok(b.out.includes(`]9;9;${tmp}`), 'the folder is told again');
      a = b;
    });

    await check('WK3 the opener dies, the session does not', async () => {
      const driver = path.join(tmp, 'driver.js');
      fs.writeFileSync(driver, `const { WinKeeper } = require(${JSON.stringify(path.join(ROOT, 'electron', 'services', 'win-keeper.js'))});
        const k = Object.assign(new WinKeeper(), { baseDir: ${JSON.stringify(wk.baseDir)}, runDir: ${JSON.stringify(wk.runDir)} });
        k.open({ sessionKey: 'dos', cols: 80, rows: 24, cwd: ${JSON.stringify(tmp)}, shell: process.env.COMSPEC, env: process.env })
          .then((r) => { r.pty.onData(() => {}); r.pty.write('set MARCA=viva\\r'); setTimeout(() => console.log('PID=' + r.pty.pid + ';'), 1000); });
        setInterval(() => {}, 1000);`);
      const child = spawn(process.execPath, [driver], { windowsHide: true, stdio: ['ignore', 'pipe', 'inherit'] });
      let out = '';
      child.stdout.on('data', (d) => { out += d; });
      const pid = Number((await until('driver', () => /PID=(\d+);/.exec(out)))[1]);
      child.kill('SIGKILL');
      await until('driver gone', () => child.exitCode !== null || child.signalCode !== null);
      await wait(500);
      const b = await open('dos');
      assert.deepStrictEqual([b.existed, b.pty.pid], [true, pid]);
      b.pty.write('echo [%MARCA%]\r');
      await until('same environment', () => b.out.includes('[viva]'));
      await wk.kill(null, b.id);
      await until('told', () => b.exit === 76);
    });

    await check('WK4 foreground', async () => {
      assert.deepStrictEqual(await wk.foreground(null, a.id), { fgCommand: 'node', isShell: false, shellPid: a.pty.pid });
      const c = await open('tres');
      await until('prompt', () => c.out.includes(']9;9;'));
      assert.deepStrictEqual(await wk.foreground(null, c.id), { fgCommand: null, isShell: true, shellPid: c.pty.pid });
      assert.deepStrictEqual((await wk.list()).map(r => [r.id, r.attached, r.fgCommand]).sort(), [[a.id, true, 'node'], [c.id, true, null]].sort());
      const deaf = make();
      deaf._ask = async () => null;
      assert.deepStrictEqual((await deaf.list()).map(r => r.id).sort(), [a.id, c.id].sort());
      /* A shell whose console cannot be read */
      const { Session } = require(path.join(ROOT, 'electron', 'keeper', 'win', 'daemon.js'));
      const s = new Session({ id: 'abcdefgh12', stateFile: path.join(tmp, 'nada') });
      s.shell = { pid: 999999 };
      const info = await s._info();
      assert.deepStrictEqual([info.isShell, info.fgCommand], [false, null]);
    });

    await check('WK5 End, exit and expiry leave nothing running', async () => {
      const pids = [progPid, a.pty.pid, daemonPid(a.id)];
      assert.ok(pids.every(alive));
      await wk.kill(null, a.id);
      await until('all gone', () => !pids.some(alive));
      assert.strictEqual(a.exit, 76);
      const c = await open('tres');
      const d = daemonPid(c.id);
      c.pty.write('exit\r');
      await until('exit', () => c.exit === 0);
      await until('keeper gone', () => !alive(d));
      const e = await open('cuatro', {}, make({ idleMs: 1000 }));
      const left = [e.pty.pid, daemonPid(e.id)];
      e.pty.kill();
      await until('expired', () => !left.some(alive));
      assert.deepStrictEqual(await wk.list(), []);
    });

    await check('WK6 replaced, missing, wrong token', async () => {
      const x = await open('cinco');
      const y = await open('cinco');
      await until('replaced', () => x.exit === 75);
      assert.ok(y.existed && y.exit === null);
      const file = path.join(tmp, 'run', `${y.id}.json`);
      const good = fs.readFileSync(file, 'utf-8');
      fs.writeFileSync(file, JSON.stringify({ ...JSON.parse(good), token: 'f'.repeat(64) }));
      assert.strictEqual(await wk._ask(y.id, 'info', 3000), null);
      fs.writeFileSync(file, good);
      await wk.kill(null, y.id);
      const z = await open('keeper:abcdefgh12');
      await until('missing', () => z.exit === 102);
    });

    await check('WK7 a lot of output', async () => {
      const t = await open('seis');
      await until('prompt', () => t.out.includes(']9;9;'));
      t.pty._sock.pause();
      t.pty.write(`${script('mucho.js', "for (let i = 0; i < 40000; i++) console.log('fila ' + i + ' ' + 'x'.repeat(60) + ';'); console.log('FIN' + ';');")}\r`);
      await wait(2000);
      t.pty._sock.resume();
      await until('the end', () => t.out.includes('FIN;'), 40000);
      const rows = [...t.out.matchAll(/fila (\d+) x{60};/g)].map(m => Number(m[1]));
      assert.ok(rows.every((n, i) => !i || n >= rows[i - 1]), 'out of order');
      assert.strictEqual(new Set(rows).size, 40000);
      await wk.kill(null, t.id);
      const big = await open('colores', { cols: 200 });
      big.pty.write(`${script('colores.js', "for (let i = 0; i < 5100; i++) { let s = ''; for (let c = 0; c < 198; c++) s += '\\x1b[38;2;' + (c + 50) + ';' + (i % 200 + 50) + ';' + (c * i % 200 + 50) + 'mX'; console.log(s); } console.log('\\x1b[0mLIS' + 'TO;');")}\r`);
      await until('painted', () => big.out.includes('LISTO;'), 40000);
      big.pty.kill();
      const again = await open('colores', { cols: 200 });
      await until('reattached', () => again.out.includes('LISTO;'), 20000);
      assert.ok(again.out.length > 16 * 1024 * 1024, `only ${again.out.length}`);
      assert.strictEqual(again.exit, null);
      await wk.kill(null, again.id);
    });

    await check('WK8 local-shell-service', async () => {
      const file = path.join(ROOT, 'electron', 'services', 'local-shell-service.js');
      const lss = require(file);
      const single = require(path.join(ROOT, 'electron', 'services', 'win-keeper.js'));
      const before = { baseDir: single.baseDir, runDir: single.runDir, keepOverride: single.keepOverride };
      Object.assign(single, { baseDir: wk.baseDir, runDir: wk.runDir, keepOverride: true });
      const out = new Map();
      const send = lss._send;
      lss._send = (ch, sid, d) => { if (ch === 'local:data') out.set(sid, (out.get(sid) || '') + d); };
      try {
        const s1 = await lss.spawn({ sessionKey: 'siete', cols: 90, rows: 25 });
        assert.deepStrictEqual(lss.spawnInfo(s1), { kept: true, notice: null });
        await until('prompt', () => (out.get(s1) || '').includes(']9;9;'));
        lss.write(s1, 'echo hola-%TERMILAB_SESSION_ID%\r');
        await until('echo', () => (out.get(s1) || '').includes(`hola-${lss.talkIdOf(s1)}`));
        assert.deepStrictEqual(await lss.keeperForeground(s1), { keeper: true, fgCommand: null, isShell: true, jobs: [] });
        const { pid } = lss.shells.get(s1);
        await lss.kill(s1);
        const s2 = await lss.spawn({ sessionKey: 'siete' });
        assert.strictEqual(lss.spawnInfo(s2).existed, true);
        assert.strictEqual(lss.shells.get(s2).pid, pid);
        await until('screen back', () => (out.get(s2) || '').includes('hola-k'));
        assert.strictEqual((await lss.keeperList()).rows.length, 1);
        await lss.keeperEnd(s2);
        await until('ended', () => !alive(pid));
        single.keepOverride = false;
        const s3 = await lss.spawn({ sessionKey: 'ocho' });
        assert.deepStrictEqual(lss.spawnInfo(s3), { kept: false, notice: null });
        await lss.kill(s3);
      } finally {
        lss._send = send;
        Object.assign(single, before);
      }
    });
  } finally {
    const left = wk._ids().map(daemonPid);
    for (const id of wk._ids()) await wk.kill(null, id).catch(() => {});
    await until('keepers gone', () => !left.some(alive));
    await wait(500);
    fs.rmSync(tmp, { recursive: true, force: true, maxRetries: 20, retryDelay: 200 });
  }
}

module.exports = { seccionWinKeeper };
