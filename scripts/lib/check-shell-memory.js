/**
 * Local terminals on Windows across a restart (electron/services/shell-memory.js):
 *  SM1  resume command: cmd syntax on win32, sh elsewhere; unquotable paths refused
 *  SM2  PROMPT: keeps the user's own, never added twice, cmd.exe only
 *  SM3  the folder is read from the output, also cut at any point
 *  SM4  ancestry: nearest shell, a reused parent pid is not an ancestor
 *  SM5  conversation: found, follows /clear, dropped when Claude exits, kept on hold()
 *  SM5c a kept shell reattached: its conversation stays, one that ended meanwhile goes
 *  SM5d where a conversation is open: a tab, a background session, elsewhere, nowhere
 *  SM6  workspace: saved, survives an unopened tab and a restart, offered with its command
 *  SM7  (Windows) real cmd.exe + a stand-in for Claude Code: folder and conversation
 *
 * Never opens a real Claude Code: a node process writes the same registry file.
 */
const assert = require('assert');
const fs = require('fs');
const os = require('os');
const path = require('path');

const ID1 = '11111111-1111-4111-8111-111111111111';
const ID2 = '22222222-2222-4222-8222-222222222222';
const wait = (ms) => new Promise(r => setTimeout(r, ms));

async function seccionShellMemory({ check, ROOT }) {
  const svc = (f) => require(path.join(ROOT, 'electron', 'services', f));
  const shellMemory = svc('shell-memory');
  const { ShellMemory, promptEnv, shellAbove } = shellMemory;
  const { resumeCommand, encodeProject } = svc('claude-history');
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'termilab-sm-'));
  const project = path.join(tmp, 'mi proyecto');
  fs.mkdirSync(project);
  fs.mkdirSync(path.join(tmp, 'sessions'));
  const transcript = (id, cwd = project) => {
    const dir = path.join(tmp, 'projects', encodeProject(cwd));
    fs.mkdirSync(dir, { recursive: true });
    fs.writeFileSync(path.join(dir, `${id}.jsonl`), '{}\n');
  };
  const registry = (pid, d) => fs.writeFileSync(path.join(tmp, 'sessions', `${pid}.json`), JSON.stringify({ pid, kind: 'interactive', startedAt: 5000, cwd: project, ...d }));

  try {
    await check('SM1 resume command per platform', () => {
      assert.strictEqual(resumeCommand('C:\\Mis Docs\\p', ID1, 'win32'), `cd /d "C:\\Mis Docs\\p" && claude --resume ${ID1}`);
      assert.strictEqual(resumeCommand('/home/u/p', ID1), `cd '/home/u/p' && claude --resume ${ID1}`);
      for (const bad of ['C:\\%PATH%', '\\\\srv\\share', '/home/u', 'C:\\a"b', 'C:\\a\nb']) assert.strictEqual(resumeCommand(bad, ID1, 'win32'), null, bad);
    });

    await check('SM2 PROMPT', () => {
      assert.deepStrictEqual(promptEnv('C:\\Windows\\system32\\cmd.exe', {}), { PROMPT: '$E]9;9;$P$E\\$P$G' });
      assert.deepStrictEqual(promptEnv('cmd', { Prompt: '$N$G' }), { Prompt: '$E]9;9;$P$E\\$N$G' });
      assert.deepStrictEqual(promptEnv('cmd.exe', { PROMPT: '$E]9;9;$P$E\\$P$G' }), {});
      assert.deepStrictEqual(promptEnv('powershell.exe', {}), {});
    });

    await check('SM3 folder from the output, cut anywhere', () => {
      const text = '\x1b[1mhola\x1b]9;9;C:\\uno\x1b\\C:\\uno>\x1b]0;titulo\x07 x \x1b]9;9;C:\\dos tres\x07fin';
      for (let i = 0; i <= text.length; i++) {
        const m = new ShellMemory({ enabled: true, configDir: tmp, pollMs: 1e6 });
        m.started('s', 'k', { pid: 1 });
        m.output('s', text.slice(0, i));
        m.output('s', text.slice(i));
        m.ended('s');
        assert.strictEqual(m.fields('k').cwd, 'C:\\dos tres', `cut at ${i}`);
      }
    });

    await check('SM4 ancestry', () => {
      const t = new Map([[10, { ppid: 1, created: 100 }], [20, { ppid: 10, created: 200 }], [30, { ppid: 20, created: 300 }], [40, { ppid: 50, created: 100 }], [50, { ppid: 10, created: 900 }]]);
      assert.deepStrictEqual(shellAbove(30, t, new Set([10])), { shell: 10, depth: 2 });
      assert.deepStrictEqual(shellAbove(30, t, new Set([10, 20])), { shell: 20, depth: 1 });
      assert.strictEqual(shellAbove(40, t, new Set([10])), null, 'a younger "parent" is a reused pid');
    });

    await check('SM5 conversation followed, dropped, held', async () => {
      const alive = new Set([200, 300]);
      let reads = 0;
      const table = async () => { reads++; return new Map([[100, { ppid: 1, created: 1000 }], [200, { ppid: 100, created: 4900 }], [300, { ppid: 1, created: 4900 }]]); };
      const m = new ShellMemory({ enabled: true, configDir: tmp, pollMs: 1e6, table, alive: (p) => alive.has(p) });
      m.started('s', 'k', { pid: 100 });
      registry(200, { sessionId: ID1 });
      registry(300, { sessionId: ID2 });   // a Claude outside Termilab
      await m.poll();
      assert.strictEqual(m.fields('k').resume, undefined, 'no transcript yet: nothing to resume');
      transcript(ID1);
      await m.poll();
      assert.deepStrictEqual(m.fields('k').resume, { id: ID1, project });
      transcript(ID2);
      registry(200, { sessionId: ID2 });
      await m.poll();
      assert.strictEqual(m.fields('k').resume.id, ID2);
      assert.strictEqual(reads, 1, 'the process table is read once per new process');
      alive.delete(200);
      m.hold();
      await m.poll(); await m.poll(); await m.poll();
      assert.ok(m.fields('k').resume, 'dropped while Windows shuts down');
      m._holdUntil = 0;
      await m.poll();
      assert.ok(m.fields('k').resume, 'dropped at the first miss');
      await m.poll();
      assert.strictEqual(m.fields('k').resume, undefined, 'Claude left: nothing to offer');
      m.ended('s');
    });

    await check('SM5b a conversation of another project, resumed from here', async () => {
      const id = '33333333-3333-4333-8333-333333333333';
      const other = path.join(tmp, 'otro-proyecto');
      transcript(id, other);
      fs.writeFileSync(path.join(tmp, 'projects', encodeProject(other), `${id}.jsonl`), `${JSON.stringify({ cwd: project })}\n${JSON.stringify({ type: 'user', cwd: other })}\n`);
      const table = async () => new Map([[100, { ppid: 1, created: 1000 }], [200, { ppid: 100, created: 4900 }]]);
      const m = new ShellMemory({ enabled: true, configDir: tmp, pollMs: 1e6, table, alive: (p) => p === 200 });
      m.started('s', 'k', { pid: 100 });
      registry(200, { sessionId: id });
      await m.poll();
      m.ended('s');
      assert.deepStrictEqual(m.fields('k').resume, { id, project: other });
    });

    await check('SM5c a kept shell reattached', async () => {
      const alive = new Set([200]);
      const table = async () => new Map([[100, { ppid: 1, created: 1000 }], [101, { ppid: 1, created: 1000 }], [200, { ppid: 100, created: 4900 }]]);
      const m = new ShellMemory({ enabled: true, configDir: tmp, pollMs: 1e6, table, alive: (p) => alive.has(p) });
      registry(200, { sessionId: ID1 });
      const saved = { kind: 'local', sessionKey: 'k', resume: { id: ID1, project } };
      m.seed([saved]);
      m.started('other', 'k2', { pid: 101 });
      await m.poll();                                        // before this tab attached: in no tab
      m.started('s1', 'k', { pid: 100 }, { existed: true });
      await m.poll();
      assert.strictEqual(m.fields('k').resume?.id, ID1, 'after a restart');
      m.ended('s1');
      m.started('s2', 'k', { pid: 100 }, { existed: true });
      await m.poll();
      assert.strictEqual(m.fields('k').resume?.id, ID1, 'closed and reopened');
      m.ended('s2');
      alive.delete(200);
      m.started('s3', 'k', { pid: 100 }, { existed: true });
      await m.poll();
      assert.strictEqual(m.fields('k').resume, undefined, 'ended while detached');
      m.ended('s3');
      m.ended('other');
    });

    await check('SM5d where a conversation is open', async () => {
      const id = (n) => `4444444${n}-4444-4444-8444-444444444444`;
      const table = async () => new Map([[100, { ppid: 1, created: 1000 }], [101, { ppid: 1, created: 1000 }], [201, { ppid: 100, created: 4900 }], [202, { ppid: 101, created: 4900 }], [203, { ppid: 1, created: 4900 }], [204, { ppid: 100, created: 9000 }]]);
      const m = new ShellMemory({ enabled: true, configDir: tmp, pollMs: 1e6, table, alive: (p) => p > 200 && p < 205 });
      for (let n = 1; n <= 4; n++) registry(200 + n, { sessionId: id(n) });
      const at = (n) => m.whereIs(id(n), async () => [{ pid: 100, sessionId: 's' }, { pid: 101, keeperId: 'k' }, { pid: null, sessionId: 'x' }]);
      assert.strictEqual((await at(1)).shell.sessionId, 's');
      assert.strictEqual((await at(2)).shell.keeperId, 'k');
      assert.deepStrictEqual(await at(3), { running: true, shell: null });
      assert.strictEqual(await at(4), null, 'its pid is another process now');
      assert.strictEqual(await at(5), null);
      for (let n = 1; n <= 4; n++) fs.unlinkSync(path.join(tmp, 'sessions', `${200 + n}.json`));
    });

    await check('SM6 workspace: saved, kept for an unopened tab, offered', () => {
      const { WorkspaceService, sanitizeWindow } = svc('workspace-service');
      const before = { enabled: shellMemory.enabled, records: shellMemory.records, onChange: shellMemory.onChange };
      shellMemory.enabled = true;
      shellMemory.records = new Map();
      try {
        const s = new WorkspaceService();
        s.screenInfo = () => ({ displays: [], primaryId: null });
        s.schedule = () => {};
        const saved = { tabs: [
          { id: 'a', kind: 'local', sessionKey: 'ka', cwd: project, resume: { id: ID1, project } },
          { id: 'b', kind: 'local', sessionKey: 'kb', cwd: 'relativa', resume: { id: 'x; rm', project } },
          { id: 'c', kind: 'local', sessionKey: 'kc', resume: { id: ID1, project: path.join(tmp, 'borrada') } },
        ] };
        const wc = {};
        s.assign({ webContents: wc }, { payload: sanitizeWindow(saved) });
        const got = s.take(wc);
        const cmd = resumeCommand(project, ID1, process.platform);
        assert.strictEqual(got.tabs[0].resume.command, cmd);
        assert.ok(!got.tabs[1].resume && !got.tabs[1].cwd, 'bad values accepted');
        assert.ok(!got.tabs[2].resume, 'offered for a folder that is gone');
        assert.strictEqual(shellMemory.cwdFor('ka'), project);
        assert.strictEqual(shellMemory.cwdFor('kc'), null);
        /* The renderer reports its tabs, which carry neither field */
        s.report(wc, { tabs: [{ id: 'a', kind: 'local', sessionKey: 'ka' }] });
        assert.deepStrictEqual(s.serialize().windows[0].tabs[0], { id: 'a', kind: 'local', label: 'Local Terminal', sessionKey: 'ka', cwd: project, resume: { id: ID1, project } });
        shellMemory.forget('ka');
        assert.strictEqual(s.serialize().windows[0].tabs[0].resume, undefined, 'dismissed but saved');
      } finally {
        Object.assign(shellMemory, before);
      }
    });

    if (process.platform === 'win32') await check('SM7 real cmd.exe and a stand-in for Claude Code', async () => {
      const pty = require('node-pty');
      const fake = path.join(tmp, 'fake-claude.js');
      fs.writeFileSync(fake, `require('fs').writeFileSync(${JSON.stringify(path.join(tmp, 'sessions'))} + '/' + process.pid + '.json',
        JSON.stringify({ pid: process.pid, kind: 'interactive', startedAt: Date.now(), cwd: process.cwd(), sessionId: '${ID1}' }));
        setInterval(() => {}, 1000);`);
      const m = new ShellMemory({ enabled: true, configDir: tmp, pollMs: 1e6 });
      const shell = process.env.COMSPEC;
      const p = pty.spawn(shell, [], { cols: 100, rows: 30, cwd: os.homedir(), env: { ...process.env, ...promptEnv(shell) } });
      const until = async (what, fn) => {
        for (let i = 0; i < 60; i++) { if (await fn()) return; await wait(200); }
        assert.fail(`timed out: ${what}`);
      };
      try {
        m.started('s', 'k', p);
        p.onData(d => m.output('s', d));
        await until('first prompt', () => m.fields('k').cwd === os.homedir());
        p.write(`cd /d "${project}"\r`);
        await until('cd', () => m.fields('k').cwd === project);
        p.write(`"${process.execPath}" "${fake}"\r`);
        await until('conversation', async () => { await m.poll(); return m.fields('k').resume; });
        assert.deepStrictEqual(m.fields('k').resume, { id: ID1, project });
        p.write('\x03');
        await until('conversation dropped', async () => { await m.poll(); return !m.fields('k').resume; });
      } finally {
        m.ended('s');
        p.kill();
      }
    });
  } finally {
    await wait(300);
    fs.rmSync(tmp, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 });
  }
}

module.exports = { seccionShellMemory };
