// A headless Chrome or Edge (the one exports use, render.js findBrowser) driven over DevTools, for pages that aren't
// the editor (the phone app the relay serves).
import fs from 'node:fs';
import path from 'node:path';
import { spawn } from 'node:child_process';
import WebSocket from 'ws';
import { WORK } from './server.mjs';
import { findBrowser } from '../../server/render.js';

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

export async function launchBrowser({ port = 9361, name = 'browser' } = {}) {
  const exe = findBrowser();
  if (!exe) throw new Error('no Chrome or Edge found');
  const profile = path.join(WORK, `${name}-profile`);
  fs.rmSync(profile, { recursive: true, force: true });
  const proc = spawn(exe, ['--headless=new', `--remote-debugging-port=${port}`, `--user-data-dir=${profile}`, '--no-first-run', '--no-default-browser-check', '--disable-gpu', '--window-size=420,900', 'about:blank'], { stdio: 'ignore' });
  let info = null;
  for (let i = 0; i < 80 && !info; i++) {
    try { info = await (await fetch(`http://127.0.0.1:${port}/json/version`)).json(); } catch { await sleep(250); }
  }
  if (!info) { proc.kill(); throw new Error('the browser did not start'); }
  const ws = new WebSocket(info.webSocketDebuggerUrl);
  await new Promise((r, j) => { ws.once('open', r); ws.once('error', j); });
  let seq = 0;
  const waiting = new Map();
  const listeners = new Set();
  ws.on('message', (data) => {
    const m = JSON.parse(data);
    if (m.id && waiting.has(m.id)) {
      const { resolve, reject } = waiting.get(m.id);
      waiting.delete(m.id);
      if (m.error) reject(new Error(`${m.error.message} ${m.error.data || ''}`)); else resolve(m.result);
    } else if (m.method) for (const fn of listeners) fn(m);
  });
  const send = (method, params = {}, sessionId) => new Promise((resolve, reject) => {
    const id = ++seq;
    waiting.set(id, { resolve, reject });
    ws.send(JSON.stringify({ id, method, params, ...(sessionId ? { sessionId } : {}) }));
  });

  // a page (its own tab) to drive: page.send, page.eval (an expression, awaited), page.until, page.events
  async function newPage() {
    const { targetId } = await send('Target.createTarget', { url: 'about:blank' });
    const { sessionId } = await send('Target.attachToTarget', { targetId, flatten: true });
    const events = [];
    listeners.add((m) => { if (m.sessionId === sessionId) events.push(m); });
    const page = {
      targetId, sessionId, events,
      send: (method, params) => send(method, params, sessionId),
      async eval(expression) {
        const r = await send('Runtime.evaluate', { expression, awaitPromise: true, returnByValue: true }, sessionId);
        if (r.exceptionDetails) throw new Error(r.exceptionDetails.exception?.description || r.exceptionDetails.text);
        return r.result.value;
      },
      async until(expression, ms = 10000) {
        const t = Date.now();
        for (;;) {
          let v;
          try { v = await page.eval(expression); } catch { v = null; }
          if (v || Date.now() - t > ms) return v;
          await sleep(200);
        }
      },
      async go(url) { await send('Page.navigate', { url }, sessionId); await sleep(300); await page.until('document.readyState === "complete"'); },
      close: () => send('Target.closeTarget', { targetId }),
    };
    await page.send('Page.enable');
    await page.send('Runtime.enable');
    return page;
  }
  const close = async () => {
    try { await send('Browser.close'); } catch { /* gone */ }
    ws.close();
    await sleep(500);
    if (proc.exitCode == null) proc.kill();
  };
  return { send, newPage, close, events: listeners };
}
