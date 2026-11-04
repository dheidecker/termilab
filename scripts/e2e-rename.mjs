// Renombrar paneles y pestanas de punta a punta: Electron real bajo xvfb, una
// pestana local partida en dos paneles (para que haya encabezado).
//
//   npm run build && node scripts/e2e-rename.mjs
//
// Las teclas son eventos de teclado reales del renderer (CDP
// Input.dispatchKeyEvent, el mismo camino que webContents.sendInputEvent), no
// valores puestos a mano: van a donde este el foco, como en la maquina real.
//
//  R1 doble clic en el titulo del panel, «nuevo-nombre» + Enter: el titulo cambia.
//  R2 simulacion de Windows: al abrir el editor (doble clic en el panel, o
//     menu contextual de la pestana → Rename…) se llama a focus() sobre el
//     .xterm-helper-textarea en el mismo tick y otra vez a los 50 ms. Lo que se
//     escribe despues va al nombre, y el xterm no recibe ni una letra.
//  R3 abrir, escribir y hacer clic en la terminal pasados 600 ms: el rename
//     termina guardando lo escrito y no vuelve a robar el foco.
//  R4 Esc cancela: el nombre queda como estaba.
// HOME y userData temporales: no toca tu userData ni tu ~/.termilab.
import { spawn, execSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { createRequire } from 'node:module';

const require = createRequire(import.meta.url);
const ROOT = path.join(path.dirname(new URL(import.meta.url).pathname), '..');
const sleep = (ms) => new Promise(r => setTimeout(r, ms));

const results = [];
const ok = (name, cond, extra = '') => {
  results.push(`${cond ? 'ok  ' : 'FAIL'} ${name}${extra ? ` — ${extra}` : ''}`);
  console.log(results[results.length - 1]);
};

/* Every xterm on screen (fiber walk from .terminal-wrapper, as e2e-terminal-size) */
const TERMS = `[...document.querySelectorAll('.terminal-wrapper')].filter(e => e.offsetParent).map(el => {
  let f = el[Object.keys(el).find(k => k.startsWith('__reactFiber$'))]; let t = null;
  while (f && !t) { let h = f.memoizedState; while (h && typeof h === 'object' && 'next' in h) { const c = h.memoizedState && h.memoizedState.current; if (c && c.buffer && c.buffer.active) { t = c; break; } h = h.next; } f = f.return; }
  return t; }).filter(Boolean)`;

async function launch(userData, env) {
  const CDP = 19000 + Math.floor(Math.random() * 1000);
  const e = { ...process.env, TERMILAB_NO_DEVTOOLS: '1', ...env };
  delete e.VITE_DEV_SERVER_URL; delete e.ELECTRON_RUN_AS_NODE;
  const app = spawn('xvfb-run', ['-a', '-s', '-screen 0 1600x1000x24', require('electron'), ROOT, '--no-sandbox', `--user-data-dir=${userData}`, `--remote-debugging-port=${CDP}`], { env: e, stdio: ['ignore', 'pipe', 'pipe'], detached: true });
  let appLog = ''; app.stdout.on('data', d => { appLog += d; }); app.stderr.on('data', d => { appLog += d; });
  let target = null;
  for (let i = 0; i < 100 && !target; i++) {
    await sleep(300);
    try { target = (await (await fetch(`http://127.0.0.1:${CDP}/json`)).json()).find(t => t.type === 'page' && t.url.endsWith('/dist/index.html')); } catch (_) { /* not yet */ }
  }
  if (!target) throw new Error(`no page target (did you npm run build?)\n${appLog.slice(-1500)}`);
  const ws = new WebSocket(target.webSocketDebuggerUrl);
  await new Promise(r => ws.addEventListener('open', r));
  let cid = 0; const wait = new Map();
  ws.addEventListener('message', (m) => { const d = JSON.parse(m.data); const w = wait.get(d.id); if (w) { wait.delete(d.id); d.error ? w.reject(new Error(d.error.message)) : w.resolve(d.result); } });
  const cdp = (method, params = {}) => new Promise((resolve, reject) => { const i = ++cid; wait.set(i, { resolve, reject }); ws.send(JSON.stringify({ id: i, method, params })); });
  const ev = async (expr) => { const r = await cdp('Runtime.evaluate', { expression: expr, awaitPromise: true, returnByValue: true }); if (r.exceptionDetails) throw new Error(JSON.stringify(r.exceptionDetails).slice(0, 500)); return r.result.value; };
  const waitFor = async (fn, ms = 15000) => { const t0 = Date.now(); for (;;) { const v = await fn(); if (v) return v; if (Date.now() - t0 > ms) return v; await sleep(100); } };
  await waitFor(() => ev('!!document.querySelector(".app")'));
  /* All on-screen terminals' text, joined */
  const screens = () => ev(`(() => ${TERMS}.map(t => { const b = t.buffer.active; const o = []; for (let i = 0; i < b.length; i++) o.push(b.getLine(i).translateToString(true)); return o.join('\\n'); }).join('\\n----\\n'))()`);
  const key = (k, code, vk, modifiers = 0, text) => cdp('Input.dispatchKeyEvent', { type: 'keyDown', key: k, code, windowsVirtualKeyCode: vk, modifiers, ...(text ? { text, unmodifiedText: text } : {}) })
    .then(() => cdp('Input.dispatchKeyEvent', { type: 'keyUp', key: k, code, windowsVirtualKeyCode: vk, modifiers }));
  /* Real key events, one per character (lowercase letters, digits, '-', ' ') */
  const typeKeys = async (s) => {
    for (const ch of s) {
      if (/[a-z]/.test(ch)) await key(ch, `Key${ch.toUpperCase()}`, ch.toUpperCase().charCodeAt(0), 0, ch);
      else if (/[0-9]/.test(ch)) await key(ch, `Digit${ch}`, ch.charCodeAt(0), 0, ch);
      else if (ch === '-') await key('-', 'Minus', 189, 0, '-');
      else if (ch === ' ') await key(' ', 'Space', 32, 0, ' ');
      else throw new Error(`typeKeys: ${ch}`);
    }
  };
  const enter = () => key('Enter', 'Enter', 13, 0, '\r');
  const esc = () => key('Escape', 'Escape', 27);
  const center = (selectorJs) => ev(`(() => { const el = ${selectorJs}; if (!el) return null; const r = el.getBoundingClientRect(); return { x: r.left + r.width / 2, y: r.top + r.height / 2 }; })()`);
  const mouse = async (p, { button = 'left', clicks = 1 } = {}) => {
    await cdp('Input.dispatchMouseEvent', { type: 'mouseMoved', x: p.x, y: p.y, button: 'none' });
    for (let n = 1; n <= clicks; n++) {
      await cdp('Input.dispatchMouseEvent', { type: 'mousePressed', x: p.x, y: p.y, button, clickCount: n });
      await cdp('Input.dispatchMouseEvent', { type: 'mouseReleased', x: p.x, y: p.y, button, clickCount: n });
    }
  };
  const click = async (selectorJs, opts) => { const p = await center(selectorJs); if (!p) return false; await mouse(p, opts); return true; };
  const close = async () => {
    try { ws.close(); } catch (_) { /* gone */ }
    try { process.kill(-app.pid, 'SIGTERM'); } catch (_) { /* gone */ }
    for (let i = 0; i < 80 && app.exitCode === null; i++) await sleep(100);
  };
  return { cdp, ev, waitFor, screens, key, typeKeys, enter, esc, mouse, click, center, close, log: () => appLog };
}

const pane = (id) => `document.querySelector('[data-pane-id="${id}"]')`;
const alias = (id) => `(${pane(id)}.querySelector('.pane-alias') || {}).textContent || ''`;
const editorOpen = `!!document.querySelector('input.inline-rename')`;
const editorFocused = `document.activeElement === document.querySelector('input.inline-rename')`;
const termFocused = (id) => `document.activeElement === ${pane(id)}.querySelector('.xterm-helper-textarea')`;

/* The Windows race: when the editor takes the focus, the terminal takes it
   back in the same tick, and again 50 ms later. Records whether each steal
   actually landed on the terminal. */
const armSteal = (id) => `(() => {
  window.__steals = [];
  const h = (e) => {
    if (!e.target.classList || !e.target.classList.contains('inline-rename')) return;
    document.removeEventListener('focusin', h, true);
    const ta = ${pane(id)}.querySelector('.xterm-helper-textarea');
    ta.focus(); window.__steals.push(document.activeElement === ta);
    setTimeout(() => { ta.focus(); window.__steals.push(document.activeElement === ta); }, 50);
  };
  document.addEventListener('focusin', h, true);
  return true; })()`;

const base = fs.mkdtempSync('/tmp/tlrn-');   // short: the keeper socket must fit in sun_path
const home = path.join(base, 'h');
fs.mkdirSync(home, { recursive: true });
fs.writeFileSync(path.join(home, '.bash_profile'), "PS1='rn\\$ '\nexport LANG=C.UTF-8\n");
const userData = path.join(base, 'ud');
fs.mkdirSync(path.join(userData, 'data'), { recursive: true, mode: 0o700 });
let a = null;
try {
  a = await launch(userData, { HOME: home, SHELL: '/bin/bash', LANG: 'C.UTF-8' });
  await sleep(1200);
  /* A local terminal, from the Hosts tab (in a terminal Ctrl+T is the program's) */
  await a.click(`document.querySelector('.tab.tab-home')`);
  await sleep(400);
  await a.ev('document.activeElement && document.activeElement.blur && document.activeElement.blur()');
  await a.key('t', 'KeyT', 84, 2);
  ok('local terminal opened', !!(await a.waitFor(async () => /rn\$\s*$/m.test(await a.screens()), 30000)));
  ok('split right', await a.click(`[...document.querySelectorAll('button[title="Split Right"]')].find(b => b.offsetParent)`));
  const ids = await a.waitFor(() => a.ev(`(() => { const o = [...document.querySelectorAll('.split-terminal-overlay.multi')].filter(e => e.offsetParent); return o.length === 2 ? o.sort((x, y) => x.getBoundingClientRect().left - y.getBoundingClientRect().left).map(e => e.dataset.paneId) : null; })()`), 10000);
  ok('two panes with a header each', !!ids, JSON.stringify(ids));
  if (!ids) throw new Error('no split');
  const [A, B] = ids;
  await a.waitFor(async () => ((await a.screens()).match(/rn\$/g) || []).length >= 2, 15000);
  await sleep(800);
  ok('window has the focus (blur only counts with it)', await a.ev('document.hasFocus()'));

  const titleOf = (id) => `${pane(id)}.querySelector('.pane-title')`;
  const openByDoubleClick = (id) => a.click(titleOf(id), { clicks: 2 });

  /* R1: double-click, type, Enter */
  ok('R1 double-click on the pane title opens the editor', (await openByDoubleClick(A)) && !!(await a.waitFor(() => a.ev(editorFocused), 2000)));
  await a.typeKeys('nuevo-nombre');
  await a.enter();
  await a.waitFor(async () => (await a.ev(alias(A))) === 'nuevo-nombre', 3000);
  ok('R1 the pane title shows the new name', (await a.ev(alias(A))) === 'nuevo-nombre', JSON.stringify(await a.ev(alias(A))));
  ok('R1 the editor closed', !(await a.ev(editorOpen)));
  await sleep(300);
  ok('R1 Enter hands the keyboard back to that terminal', await a.ev(termFocused(A)));

  /* R2: the terminal steals the focus as the editor opens (as on Windows) */
  const windowsCase = async (label, id, open, name, aliasOf) => {
    await a.ev(armSteal(id));
    await open();
    await sleep(600);   // past both steals and past GRAB_MS
    const steals = await a.ev('window.__steals');
    ok(`R2 ${label}: both steals landed on the terminal (the simulation bites)`, Array.isArray(steals) && steals.length === 2 && steals.every(Boolean), JSON.stringify(steals));
    ok(`R2 ${label}: the editor is still open and has the focus`, (await a.ev(editorOpen)) && (await a.ev(editorFocused)));
    await a.typeKeys(name);
    await a.enter();
    await sleep(500);
    ok(`R2 ${label}: the name changed`, (await a.ev(aliasOf)) === name, JSON.stringify(await a.ev(aliasOf)));
    const scr = await a.screens();
    ok(`R2 ${label}: the terminal got none of those keys`, !scr.includes(name) && !scr.includes(name.slice(1)), scr.includes(name) ? 'typed into the terminal' : '');
  };
  await windowsCase('pane double-click', B, () => openByDoubleClick(B), 'zqxpane', alias(B));
  /* Tab menu: renames the tab's lead (top-left) pane, A */
  await windowsCase('tab menu Rename…', A, async () => {
    await a.click(`document.querySelector('.tab.active')`, { button: 'right' });
    await a.waitFor(() => a.ev(`!!document.querySelector('.tab-context-menu')`), 2000);
    await a.click(`[...document.querySelectorAll('.tab-context-menu .tab-context-menu-item')].find(b => /^Rename/.test(b.textContent))`);
  }, 'zqxtab', alias(A));
  ok('R2 tab menu: the tab label shows it too', /zqxtab/.test(await a.ev(`(document.querySelector('.tab.active .tab-label') || {}).textContent || ''`)), await a.ev(`(document.querySelector('.tab.active .tab-label') || {}).textContent || ''`));

  /* R3: a click in the terminal after 600 ms ends it, keeps the text, and the focus stays there */
  await openByDoubleClick(B);
  await a.waitFor(() => a.ev(editorFocused), 2000);
  const t0 = Date.now();
  await a.typeKeys('tres');
  await sleep(Math.max(0, 600 - (Date.now() - t0)));
  await a.click(`${pane(B)}.querySelector('.xterm-screen')`);
  await sleep(150);
  ok('R3 click in the terminal ends the rename', !(await a.ev(editorOpen)));
  ok('R3 what was typed is kept', (await a.ev(alias(B))) === 'tres', JSON.stringify(await a.ev(alias(B))));
  await sleep(600);
  ok('R3 the focus stays in the terminal (not stolen back)', await a.ev(termFocused(B)), await a.ev('document.activeElement && document.activeElement.className'));
  await a.typeKeys('echo rthree');
  await a.enter();
  ok('R3 typing reaches the shell', !!(await a.waitFor(async () => /^rthree$/m.test(await a.screens()), 5000)));

  /* R4: Esc cancels */
  const before = await a.ev(alias(A));
  await openByDoubleClick(A);
  await a.waitFor(() => a.ev(editorFocused), 2000);
  await a.typeKeys('descartado');
  await a.esc();
  await sleep(300);
  ok('R4 Esc closes the editor', !(await a.ev(editorOpen)));
  ok('R4 Esc keeps the old name', (await a.ev(alias(A))) === before, `${JSON.stringify(await a.ev(alias(A)))} vs ${JSON.stringify(before)}`);
  ok('R4 the discarded text reached nowhere', !(await a.screens()).includes('descartado'));
} catch (e) {
  ok(`no exception (${e.message.split('\n')[0]})`, false, a ? a.log().slice(-800) : '');
} finally {
  if (a) await a.close();
  /* Kill this run's keeper daemons (their binary lives under base) */
  try { execSync(`pkill -f '${base}/'`); } catch (_) { /* none */ }
  await sleep(500);
  fs.rmSync(base, { recursive: true, force: true });
}

const failed = results.filter(r => r.startsWith('FAIL'));
console.log(`\n${results.length - failed.length}/${results.length} ok`);
process.exit(failed.length ? 1 : 0);
