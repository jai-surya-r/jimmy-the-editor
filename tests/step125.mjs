// Step 125 (desktop app): the review dots on the timeline (the newest version with comments, plus comments still open
// on older ones), and which graphic the Motion tab opens (the selected one, else the one under the playhead, the
// top-most layer first, else the nearest).
//   JIMMY_APP=electron node tests/step125.mjs
import { startServer, openGolden, PORT } from './lib/server.mjs';

if (process.env.JIMMY_APP !== 'electron' && !process.env.JIMMY_APP_EXE) { console.error('run with JIMMY_APP=electron'); process.exit(1); }
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
let failed = 0;
const ok = (c, m) => { console.log(`  ${c ? 'ok  ' : 'FAIL'}  ${m}`); if (!c) failed++; };
const DEBUG_PORT = 9377;
const until = async (fn, ms = 10000) => { const t = Date.now(); for (;;) { const v = await fn(); if (v) return v; if (Date.now() - t > ms) return v; await sleep(150); } };

const srv = await startServer({ env: { JIMMY_DEBUG_PORT: String(DEBUG_PORT) } });
let page;
try {
  const { id: gid } = await openGolden();
  page = await connectPage();
  await page.call(() => { localStorage.removeItem('ce.tabs'); localStorage.removeItem('ce.activeTab'); location.reload(); });
  await sleep(1500);
  await until(() => page.call(() => !!window.__jimmy).catch(() => false));
  await page.call((p) => { window.__jimmy.openProject(p); }, gid);
  await until(() => page.call(() => !!document.querySelector('.transport')).catch(() => false), 20000);

  // ---- review dots
  const dots = await page.call(async () => {
    const { reviewMarksFor } = await import('/js/ui/Timeline.js');
    const seq = { id: 's1' };
    const versions = [{ id: 'v1', sequence: 's1', number: 1, start: 0 }, { id: 'v2', sequence: 's1', number: 2, start: 0 }, { id: 'v3', sequence: 's1', number: 3, start: 0 }, { id: 'x', sequence: 'other', number: 9 }];
    const comments = [
      { version: 'v1', t: 1, resolved: false }, { version: 'v1', t: 2, resolved: true },
      { version: 'v2', t: 3, resolved: false }, { version: 'v2', t: 4, resolved: true },
      { version: 'x', t: 5, resolved: false },
    ];
    // v3 (a new export after the fixes) has no comments yet: v2's dots still show, with v1's open one
    const a = reviewMarksFor(seq, { versions, comments });
    const none = reviewMarksFor(seq, { versions, comments: [] });
    return { a: a.map((m) => `${m.t}${m.resolved ? 'g' : 'p'}`).sort().join(), none: none.length };
  });
  ok(dots.a === '1p,3p,4g', `a newer version without comments keeps the dots: open (pink) and resolved (green), and older open ones (${dots.a})`);
  ok(dots.none === 0, 'no comments: no dots');

  // ---- the graphic the Motion tab opens
  const pick = await page.call(async () => {
    const { motionForPlayhead } = await import('/js/ui/motion.js');
    const mediaById = { ma: { motion: { src: 'a' } }, mb: { motion: { src: 'b' } }, mc: { motion: { src: 'c' } }, vid: {} };
    const seq = { tracks: [{ id: 'v1' }, { id: 'v2' }, { id: 'v3' }], clips: [
      { id: 'ca', media: 'ma', track: 'v2', start: 0, duration: 4 },
      { id: 'cb', media: 'mb', track: 'v3', start: 2, duration: 4 },
      { id: 'cc', media: 'mc', track: 'v1', start: 10, duration: 2 },
      { id: 'cv', media: 'vid', track: 'v3', start: 0, duration: 20 },
    ] };
    const tab = (t, selection = []) => ({ seq, mediaById, time: { get: () => ({ t }) }, ui: { get: () => ({ selection }) } });
    return {
      on: motionForPlayhead(tab(1)), top: motionForPlayhead(tab(3)), near: motionForPlayhead(tab(8.5)), after: motionForPlayhead(tab(15)),
      sel: motionForPlayhead(tab(3, ['cc'])), selVideo: motionForPlayhead(tab(1, ['cv'])),
    };
  });
  ok(pick.on === 'ma', `the playhead on a graphic: that one (${pick.on})`);
  ok(pick.top === 'mb', `two graphics under the playhead: the top-most layer (${pick.top})`);
  ok(pick.near === 'mc' && pick.after === 'mc', `none under it: the nearest (${pick.near}, ${pick.after})`);
  ok(pick.sel === 'mc', `one picked by hand: that one, wherever the playhead is (${pick.sel})`);
  ok(pick.selVideo === 'ma', `a selected clip that isn't a graphic doesn't count (${pick.selVideo})`);
} catch (err) {
  console.error(err);
  failed++;
} finally {
  page?.close();
  await srv.stop();
}
console.log(failed ? `step125: ${failed} failed` : 'step125: all checks passed');
process.exit(failed ? 1 : 0);

async function connectPage() {
  let target = null;
  for (let i = 0; i < 100 && !target; i++) {
    try { target = (await (await fetch(`http://127.0.0.1:${DEBUG_PORT}/json/list`)).json()).find((t) => t.type === 'page' && t.url.startsWith(`http://127.0.0.1:${PORT}/`) && !/render\.html|motion/.test(t.url)); } catch { /* not yet */ }
    if (!target) await sleep(200);
  }
  if (!target) throw new Error('the editor window did not show up on the DevTools port');
  const ws = new WebSocket(target.webSocketDebuggerUrl);
  await new Promise((res, rej) => { ws.onopen = res; ws.onerror = rej; });
  let seq = 0;
  const pending = new Map();
  ws.onmessage = (e) => {
    const msg = JSON.parse(e.data);
    const p = pending.get(msg.id);
    if (!p) return;
    pending.delete(msg.id);
    if (msg.error) p.reject(new Error(msg.error.message)); else p.resolve(msg.result);
  };
  const send = (method, params = {}) => new Promise((resolve, reject) => { const i = ++seq; pending.set(i, { resolve, reject }); ws.send(JSON.stringify({ id: i, method, params })); });
  const call = async (fn, ...a) => {
    const r = await send('Runtime.evaluate', { expression: `(${fn})(...${JSON.stringify(a)})`, awaitPromise: true, returnByValue: true });
    if (r.exceptionDetails) throw new Error(r.exceptionDetails.exception?.description || r.exceptionDetails.text);
    return r.result.value;
  };
  for (let i = 0; i < 100; i++) { if (await call(() => !!window.__jimmy).catch(() => false)) break; await sleep(200); }
  return { send, call, close: () => ws.close() };
}
