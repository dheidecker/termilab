/**
 * Seccion SI del arnes del main (scripts/check-main.js): una sola Termilab por
 * userData aunque el candado de Chromium se pierda (electron/single-instance.js).
 *
 *  SI1 sondeo contra un AgentService de verdad en un userData temporal: hello +
 *      app.show llegan, onShow se llama una vez, decide "salir, ya se mostro".
 *      Sin onShow (una Termilab vieja que no conoce app.show): sigue viva,
 *      shown=false, igual sale. Token borrado: unauthorized = viva.
 *  SI2 sin servidor: sin archivo, archivo normal, socket huerfano de un proceso
 *      muerto (SIGKILL) = "primaria sigue". win32 y dev exento = no-op.
 *  SI3 main.js de verdad (electron falso): con candado pero otra Termilab en el
 *      agent.sock, sale sin ventanas, sin dialogo si se mostro, y su
 *      before-quit no retiene nada (no escribe el workspace).
 *  SI4 refresco: SingletonSocket (destino del enlace), su carpeta y el
 *      SingletonCookie (el enlace, colgante) pasan a mtime de ahora; enlace a
 *      un destino borrado o sin enlace: no lanza, no toca nada.
 *
 * Nunca toca ~/.config/termilab ni una Termilab en marcha: todo en mkdtemp.
 * Solo esta seccion: TERMILAB_CHECK_ONLY=SI node scripts/check-main.js
 */
const assert = require('assert');
const fs = require('fs');
const net = require('net');
const os = require('os');
const path = require('path');
const { spawn } = require('child_process');

const esperar = async (cond, ms = 4000) => {
  const fin = Date.now() + ms;
  while (Date.now() < fin) {
    if (cond()) return true;
    await new Promise(r => setTimeout(r, 20));
  }
  return cond();
};

async function seccionSingleton({ check, ROOT }) {
  const si = require(path.join(ROOT, 'electron', 'single-instance.js'));
  const { AgentService } = require(path.join(ROOT, 'electron', 'agent', 'agent-service.js'));
  const base = fs.mkdtempSync(path.join(os.tmpdir(), 'termilab-si-'));
  const posix = process.platform !== 'win32';

  try {
    await check('SI1 otra Termilab viva en agent.sock: hello + app.show, onShow una vez; vieja sin app.show o token malo = viva igual', async () => {
      if (!posix) return;
      const ud = path.join(base, 'si1');
      const svc = new AgentService();
      let mostrada = 0;
      svc.onShow = () => { mostrada++; };
      const r0 = await svc.start({ userDataDir: ud });
      assert.strictEqual(r0.listening, true, 'el AgentService de prueba no escucha');
      try {
        const r = await si.otherInstance({ userDataDir: ud });
        assert.ok(r && r.alive, 'no vio la otra Termilab');
        assert.strictEqual(r.shown, true, `no confirmo app.show: ${JSON.stringify(r)}`);
        assert.strictEqual(r.pid, process.pid, 'pid de hello');
        assert.strictEqual(mostrada, 1, `onShow llamado ${mostrada} veces`);

        /* Una Termilab anterior a app.show: unknown-method/unsupported, sigue viva */
        svc.onShow = null;
        const v = await si.otherInstance({ userDataDir: ud });
        assert.ok(v && v.alive && v.shown === false, `vieja: ${JSON.stringify(v)}`);
        assert.strictEqual(v.pid, process.pid);
        assert.strictEqual(v.error, 'unsupported');

        /* Token que no es el suyo: responde unauthorized, igual hay alguien */
        const tokenFile = path.join(ud, 'agent-token');
        const guardado = fs.readFileSync(tokenFile);
        fs.writeFileSync(tokenFile, `${'0'.repeat(64)}\n`);
        try {
          const u = await si.otherInstance({ userDataDir: ud });
          assert.ok(u && u.alive && !u.shown && u.error === 'unauthorized', `token malo: ${JSON.stringify(u)}`);
        } finally { fs.writeFileSync(tokenFile, guardado); }
      } finally {
        await svc.stop();
      }
      /* Parado: el mismo userData ya no tiene a nadie */
      assert.strictEqual(await si.otherInstance({ userDataDir: ud }), null, 'tras stop sigue viendo otra Termilab');
    });

    await check('SI2 sin servidor (sin archivo, archivo normal, socket huerfano tras SIGKILL) = primaria sigue; win32 y dev exento = no-op', async () => {
      const ud = path.join(base, 'si2');
      fs.mkdirSync(ud, { recursive: true });
      assert.strictEqual(await si.otherInstance({ userDataDir: ud }), null, 'sin agent.sock');
      if (posix) {
        fs.writeFileSync(path.join(ud, 'agent.sock'), 'no soy un socket');
        assert.strictEqual(await si.otherInstance({ userDataDir: ud }), null, 'archivo normal en agent.sock');
        fs.unlinkSync(path.join(ud, 'agent.sock'));

        /* Un proceso que escucha y muere de un SIGKILL deja el socket en disco */
        const sock = path.join(ud, 'agent.sock');
        const hijo = spawn(process.execPath, ['-e', `require('net').createServer().listen(${JSON.stringify(sock)}, () => console.log('ok'))`], { stdio: ['ignore', 'pipe', 'inherit'] });
        await new Promise((res, rej) => { hijo.stdout.once('data', res); hijo.once('exit', () => rej(new Error('el hijo no escucho'))); });
        hijo.kill('SIGKILL');
        await new Promise(r => hijo.once('exit', r));
        assert.ok(fs.lstatSync(sock).isSocket(), 'el SIGKILL no dejo el socket huerfano');
        assert.strictEqual(await si.otherInstance({ userDataDir: ud }), null, 'socket huerfano tomado por una Termilab viva');
      }
      /* win32 (pipe por usuario, no por userData) y dev compartido: ni se pregunta */
      let pregunto = false;
      const srv = posix ? net.createServer(() => { pregunto = true; }) : null;
      const ud3 = path.join(base, 'si2b');
      fs.mkdirSync(ud3, { recursive: true });
      if (srv) await new Promise(r => srv.listen(path.join(ud3, 'agent.sock'), r));
      try {
        assert.strictEqual(await si.otherInstance({ userDataDir: ud3, platform: 'win32' }), null, 'win32 no es no-op');
        assert.strictEqual(await si.otherInstance({ userDataDir: ud3, exempt: true }), null, 'dev exento no es no-op');
        assert.strictEqual(pregunto, false, 'win32/exento se conectaron');
      } finally { if (srv) await new Promise(r => srv.close(r)); }
    });

    await check('SI3 main.js con candado pero otra Termilab en agent.sock: sale sin ventanas ni dialogo, before-quit no retiene', async () => {
      if (!posix) return;
      const { cargaMain } = require('./check-main-lifecycle');
      const agentSingleton = require(path.join(ROOT, 'electron', 'agent', 'agent-service.js'));
      const onShowAntes = agentSingleton.onShow;
      const ud = path.join(base, 'si3');
      const svc = new AgentService();
      let mostrada = 0;
      svc.onShow = () => { mostrada++; };
      await svc.start({ userDataDir: ud });
      try {
        const M = cargaMain(ROOT, { lock: true, ready: true, appExtra: () => ({ getPath: (k) => (k === 'userData' ? ud : os.tmpdir()) }) });
        await esperar(() => M.app.quitCalls > 0);
        assert.strictEqual(M.app.quitCalls, 1, 'no salio habiendo otra Termilab');
        assert.strictEqual(mostrada, 1, 'no le pidio a la otra que se mostrara');
        assert.strictEqual(M.creadas(), 0, 'creo ventanas');
        assert.strictEqual(M.dialogos.length, 0, 'dialogo aunque la otra se mostro');
        assert.strictEqual(M.T.state().primaryInstance, false, 'sigue marcada como primaria');
        let prevenido = false;
        for (const fn of M.app.listeners('before-quit')) await fn({ preventDefault: () => { prevenido = true; } });
        assert.strictEqual(prevenido, false, 'su before-quit retuvo la salida (escribiria el workspace)');

        /* La otra no sabe app.show: sale igual, pero avisa con un dialogo */
        svc.onShow = null;
        const V = cargaMain(ROOT, { lock: true, ready: true, appExtra: () => ({ getPath: (k) => (k === 'userData' ? ud : os.tmpdir()) }) });
        await esperar(() => V.app.quitCalls > 0);
        assert.strictEqual(V.app.quitCalls, 1, 'no salio ante una Termilab vieja');
        assert.strictEqual(V.creadas(), 0);
        assert.strictEqual(V.dialogos.length, 1, 'no aviso que la otra no se mostro');
      } finally {
        await svc.stop();
        agentSingleton.onShow = onShowAntes;
      }
    });

    await check('SI4 refresco del candado: socket, carpeta y cookie a mtime de ahora; destino borrado o sin enlace = sin error', async () => {
      if (!posix) return;
      const ud = path.join(base, 'si4-ud');
      const scoped = path.join(base, 'scoped_dirXYZ');
      fs.mkdirSync(ud, { recursive: true });
      fs.mkdirSync(scoped, { recursive: true });
      const sock = path.join(scoped, 'SingletonSocket');
      const srv = net.createServer();
      await new Promise(r => srv.listen(sock, r));
      try {
        fs.symlinkSync('7012345', path.join(scoped, 'SingletonCookie'));   // como Chromium: un numero, colgante
        fs.symlinkSync(sock, path.join(ud, 'SingletonSocket'));
        fs.symlinkSync('7012345', path.join(ud, 'SingletonCookie'));
        const viejo = new Date('2020-01-01T00:00:00Z');
        fs.utimesSync(sock, viejo, viejo);
        fs.lutimesSync(path.join(scoped, 'SingletonCookie'), viejo, viejo);
        fs.utimesSync(scoped, viejo, viejo);
        const antes = Date.now() - 60 * 1000;
        const tocados = si.freshenSingleton(ud);
        assert.strictEqual(tocados.length, 3, `tocados: ${tocados.join(', ')}`);
        assert.ok(fs.statSync(sock).mtimeMs > antes, 'el socket sigue viejo');
        assert.ok(fs.lstatSync(path.join(scoped, 'SingletonCookie')).mtimeMs > antes, 'la cookie sigue vieja');
        assert.ok(fs.statSync(scoped).mtimeMs > antes, 'la carpeta sigue vieja');
        assert.ok(fs.statSync(sock).isSocket(), 'el socket dejo de ser socket');

        /* keepSingletonFresh: refresca ya, el temporizador no retiene el proceso, para */
        fs.utimesSync(sock, viejo, viejo);
        const parar = si.keepSingletonFresh(ud, { everyMs: 60 * 60 * 1000 });
        assert.ok(fs.statSync(sock).mtimeMs > antes, 'keepSingletonFresh no refresco al empezar');
        parar();
        assert.strictEqual(typeof si.keepSingletonFresh(ud, { platform: 'win32' }), 'function');
      } finally { await new Promise(r => srv.close(r)); }

      /* tmpfiles ya lo borro: enlace a un destino que no existe */
      const ud2 = path.join(base, 'si4-borrado');
      fs.mkdirSync(ud2, { recursive: true });
      fs.symlinkSync(path.join(base, 'scoped_borrado', 'SingletonSocket'), path.join(ud2, 'SingletonSocket'));
      assert.deepStrictEqual(si.freshenSingleton(ud2), [], 'toco algo con el destino borrado');
      assert.ok(!fs.existsSync(path.join(base, 'scoped_borrado')), 'recreo la carpeta borrada');
      /* Sin enlace (Windows, otro userData) */
      assert.deepStrictEqual(si.freshenSingleton(path.join(base, 'no-existe')), []);
    });
  } finally {
    fs.rmSync(base, { recursive: true, force: true });
  }
}

module.exports = { seccionSingleton };
