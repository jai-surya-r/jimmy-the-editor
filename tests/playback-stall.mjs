// A player whose file reads hang (a busy or network drive; nothing arrives and the browser reports no error) is made
// again, so playback recovers by itself: before, the playhead ran on with no picture and no sound until the editor
// was reloaded. The test holds back every read of the preview files (DevTools Fetch) until 3 s after Play; reads
// held before then never get an answer.
//   JIMMY_APP=electron node tests/playback-stall.mjs
import { startServer, openGolden, PORT } from './lib/server.mjs';

if (process.env.JIMMY_APP !== 'electron') { console.error('run with JIMMY_APP=electron'); process.exit(1); }
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
let failed = 0;
const ok = (c, m) => { console.log(`  ${c ? 'ok  ' : 'FAIL'}  ${m}`); if (!c) failed++; };
const DEBUG_PORT = 9378;

const srv = await startServer({ env: { JIMMY_DEBUG_PORT: String(DEBUG_PORT) }, visible: true });
let page;
const held = [];
let holdUntil = Infinity, passed = 0;
try {
  const { id } = await openGolden();
  page = await connectPage((msg) => {
    if (msg.method !== 'Fetch.requestPaused') return;
    const p = msg.params;
    if (Date.now() < holdUntil) held.push(p.requestId);
    else { passed++; page.send('Fetch.continueRequest', { requestId: p.requestId }).catch(() => {}); }
  });
  await page.send('Fetch.enable', { patterns: [{ urlPattern: '*/media/*/preview*', requestStage: 'Request' }] });
  await page.call(() => { localStorage.removeItem('ce.tabs'); localStorage.removeItem('ce.activeTab'); location.reload(); });
  await sleep(1500);
  for (let i = 0; i < 50 && !(await page.call(() => !!window.__jimmy).catch(() => false)); i++) await sleep(200);
  await page.call((pid) => { window.__jimmy.openProject(pid); }, id);
  for (let i = 0; i < 50 && !(await page.call(() => !!window.__jimmy.activeTab()?.doc).catch(() => false)); i++) await sleep(200);
  await page.call(() => { const t = window.__jimmy.activeTab(); t.setSequence('s_cuts'); t.ui.set({ mode: 'edit' }); });
  await sleep(1500);
  await page.call(() => { const e = window.__jimmy.activeTab().engine; e.seek(0.2); });
  await sleep(1000);
  ok(held.length > 0, `the players' first reads are held back (${held.length})`);
  holdUntil = Date.now() + 3000;
  // slowed down: the playhead stays on the first file's clips (0–6 s) for the whole test
  await page.call(() => { const e = window.__jimmy.activeTab().engine; e.rate = 0.4; e.play(); });
  const t0 = Date.now();
  const state = () => page.call(() => {
    const e = window.__jimmy.activeTab().engine;
    const layer = e.frame.flatMap((tr) => tr.layers).find((l) => l.clip.type === 'video');
    const v = layer && e.clipVideo.get(layer.clip.id);
    const a = e.clipAudio.get('c_tone');
    return { t: e.t, clip: layer?.clip.id, playing: e.playing, v: v && { rs: v.el.readyState, ct: v.el.currentTime, err: v.error }, a: a && { rs: a.el.readyState, ct: a.el.currentTime, paused: a.el.paused, err: a.error } };
  });
  await sleep(4000);
  const s0 = await state();
  ok(s0.playing && (!s0.v || s0.v.rs < 2), `4 s into playback the held players still have nothing (video ready state ${s0.v?.rs}, audio ${s0.a?.rs})`);
  let s1;
  while (Date.now() - t0 < 13000) { await sleep(250); s1 = await state(); if (s1.v?.rs >= 2 && s1.a?.rs >= 3 && !s1.a.paused) break; }
  await sleep(700);
  const s2 = await state();
  ok(s2.playing && s2.v?.rs >= 2 && s2.v.ct > s1.v.ct, `the video player was made again and plays (${s2.clip} at ${s2.t.toFixed(2)} s: ready state ${s2.v?.rs}, ${s1.v?.ct?.toFixed(2)} → ${s2.v?.ct?.toFixed(2)} s; ${passed} reads answered)`);
  ok(s2.a && s2.a.rs >= 3 && !s2.a.paused && s2.a.ct > s1.a.ct, `…and the sound too (ready state ${s2.a?.rs}, ${s1.a?.ct?.toFixed(2)} → ${s2.a?.ct?.toFixed(2)} s)`);
  await page.call(() => window.__jimmy.activeTab().engine.pause());
} finally {
  if (page) {
    for (const requestId of held) await page.send('Fetch.failRequest', { requestId, errorReason: 'Aborted' }).catch(() => {});
    await page.send('Fetch.disable').catch(() => {});
  }
  await srv.stop();
}
console.log(failed ? `playback-stall: ${failed} failed` : 'playback-stall: all checks passed');
process.exit(failed ? 1 : 0);

async function connectPage(onEvent) {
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
    if (msg.id == null) { onEvent(msg); return; }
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
  await send('Page.bringToFront').catch(() => {});
  return { send, call };
}
