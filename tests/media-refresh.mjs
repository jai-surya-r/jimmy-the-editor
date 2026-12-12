// Sound and waveforms that went missing: a project load answered slowly (a busy server) used to replace the
// statuses that came meanwhile with its older copy ("still being read"), leaving those files silent and without a
// waveform until the project was opened again; a waveform that failed to load was never asked for again. Now the
// newest status of each file is kept, failed waveforms are fetched again, and the timeline has a Refresh button.
//   JIMMY_APP=electron node tests/media-refresh.mjs
import { startServer, openGolden, PORT } from './lib/server.mjs';

if (process.env.JIMMY_APP !== 'electron') { console.error('run with JIMMY_APP=electron'); process.exit(1); }
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
let failed = 0;
const ok = (c, m) => { console.log(`  ${c ? 'ok  ' : 'FAIL'}  ${m}`); if (!c) failed++; };
const DEBUG_PORT = 9347;
const TONE = 'm_tone';

const srv = await startServer({ env: { JIMMY_DEBUG_PORT: String(DEBUG_PORT) }, visible: true });
let page;
try {
  const { id } = await openGolden();
  page = await connectPage();
  await page.call(() => { localStorage.removeItem('ce.tabs'); localStorage.removeItem('ce.activeTab'); localStorage.removeItem('ce.edit.muted'); location.reload(); });
  await sleep(1500);
  for (let i = 0; i < 100; i++) { if (await page.call(() => !!window.__jimmy).catch(() => false)) break; await sleep(200); }
  await page.call((p) => { window.__jimmy.openProject(p); }, id);
  for (let i = 0; i < 100; i++) { if (await page.call(() => !!document.querySelector('.tl-row')).catch(() => false)) break; await sleep(200); }
  await page.call(() => { const t = window.__jimmy.activeTab(); t.setSequence('s_cuts'); });
  for (let i = 0; i < 100; i++) { if (await page.call((m) => !!window.__jimmy.activeTab().store.get().mediaStatus[m]?.wave, TONE).catch(() => false)) break; await sleep(200); }

  const st = () => page.call((m) => { const s = window.__jimmy.activeTab().store.get().mediaStatus[m]; return s && { probed: s.probed, wave: s.wave, v: s.v }; }, TONE);
  const now = await st();
  ok(now && now.probed && now.wave && now.v > 0, `the server numbers every status change (${JSON.stringify(now)})`);

  // the race: the load's answer was made before the file was read, and comes after the news that it was
  const audioPlays = async () => {
    await page.call(() => { const e = window.__jimmy.activeTab().engine; e.pause(); e.seek(1); e.play(); });
    await sleep(1200);
    const r = await page.call(async () => {
      const e = window.__jimmy.activeTab().engine;
      const { audioGraph } = await import('/js/core/playback.js');
      const a = audioGraph().meters[0]; const b = new Float32Array(a.fftSize); a.getFloatTimeDomainData(b);
      let peak = 0; for (const x of b) peak = Math.max(peak, Math.abs(x));
      const els = [...e.audios.values()].map((x) => ({ rs: x.el.readyState, paused: x.el.paused }));
      e.pause();
      return { els, peak: +peak.toFixed(3) };
    });
    return r;
  };
  const before = await audioPlays();
  ok(before.els.some((x) => x.rs >= 2 && !x.paused) && before.peak > 0.01, `the tone plays to begin with (${JSON.stringify(before)})`);

  const stale = await page.call(async (m) => {
    const t = window.__jimmy.activeTab();
    const real = window.fetch;
    // the project's answer, slow and from before the file was read
    window.fetch = async (url, o) => {
      const r = await real(url, o);
      if (!/\/api\/p\/[^/]+$/.test(String(url)) || (o && o.method && o.method !== 'GET')) return r;
      const body = await r.json();
      const s = body.mediaStatus[m];
      body.mediaStatus[m] = { ...s, probed: false, wave: false, v: (s.v || 1) - 1000 };
      await new Promise((res) => setTimeout(res, 300));
      return new Response(JSON.stringify(body), { status: 200, headers: { 'Content-Type': 'application/json' } });
    };
    try { await t.refresh(); await t.load(); } finally { window.fetch = real; }
    // and a message about the file that is older than what the editor has
    const cur = t.store.get().mediaStatus[m];
    t.handleMessage({ type: 'mediaStatus', mediaId: m, status: { ...cur, probed: false, v: cur.v - 1 } });
    const s = t.store.get().mediaStatus[m];
    return { probed: s.probed, wave: s.wave };
  }, TONE);
  ok(stale.probed && stale.wave, `an older copy of the statuses (a slow load, an old message) doesn't put the file back to "being read" (${JSON.stringify(stale)})`);
  // as in a project just opened: the player has no file open yet, so it goes by the status alone
  await page.call(() => window.__jimmy.activeTab().engine.reopenMedia());
  const after = await audioPlays();
  ok(after.els.some((x) => x.rs >= 2 && !x.paused) && after.peak > 0.01, `and the tone plays, opened afresh (${JSON.stringify(after)})`);
  const merged = await page.call(async () => {
    const { mergeStatuses } = await import('/js/core/tab.js');
    const r = mergeStatuses({ a: { v: 5, x: 'new' }, b: { v: 1, x: 'old' }, gone: { v: 9 } }, { a: { v: 3, x: 'old' }, b: { v: 2, x: 'new' }, c: { x: 'no v' } });
    return JSON.stringify(r);
  });
  ok(merged === JSON.stringify({ a: { v: 5, x: 'new' }, b: { v: 2, x: 'new' }, c: { x: 'no v' } }), `newest of each kept, files no longer in the project dropped (${merged})`);

  // a waveform that failed to load is asked for again
  const waveTries = await page.call(async (m) => {
    const t = window.__jimmy.activeTab();
    const { clearAssetCaches } = await import('/js/ui/timeline-draw.js');
    const real = window.fetch;
    let n = 0;
    window.__waveFetches = 0;
    window.fetch = (url, o) => {
      if (/\/wave\//.test(String(url)) || /\/wave$/.test(String(url).split('?')[0])) { window.__waveFetches++; if (++n === 1) return Promise.resolve(new Response('busy', { status: 503 })); }
      return real(url, o);
    };
    clearAssetCaches();
    t.ui.set({ pps: t.ui.get().pps * 1.0001 }); // redraw
    await new Promise((r) => setTimeout(r, 4000));
    window.fetch = real;
    return window.__waveFetches;
  }, TONE);
  ok(waveTries >= 2, `a waveform that failed (the server busy) is fetched again (${waveTries} tries in 4 s)`);

  // the Refresh button
  const btn = await page.call(() => { const b = document.querySelector('.tl-toolbar .tl-refresh'); if (!b) return null; const r = b.getBoundingClientRect(); return [r.left + r.width / 2, r.top + r.height / 2, b.title]; });
  ok(!!btn && /Refresh/.test(btn[2]), `the timeline has a Refresh button (${btn && btn[2]})`);
  const els0 = await page.call(() => { window.__oldEls = [...window.__jimmy.activeTab().engine.audios.values()].map((x) => x.el); return window.__oldEls.length; });
  await page.call(() => { window.__waveFetches = 0; const real = window.fetch; window.__realFetch = real; window.fetch = (u, o) => { if (/wave/.test(String(u))) window.__waveFetches++; return real(u, o); }; });
  if (btn) {
    await page.send('Input.dispatchMouseEvent', { type: 'mouseMoved', x: btn[0], y: btn[1] });
    await page.send('Input.dispatchMouseEvent', { type: 'mousePressed', x: btn[0], y: btn[1], button: 'left', buttons: 1, clickCount: 1 });
    await page.send('Input.dispatchMouseEvent', { type: 'mouseReleased', x: btn[0], y: btn[1], button: 'left', buttons: 0, clickCount: 1 });
  }
  let toast = '';
  for (let i = 0; i < 40 && !/refreshed/i.test(toast); i++) { await sleep(250); toast = await page.call(() => [...document.querySelectorAll('.toast')].map((x) => x.textContent).join(' | ')); }
  ok(/Timeline refreshed/.test(toast), `clicking it says so ("${toast.trim().slice(0, 100)}")`);
  await sleep(800);
  const reopened = await page.call(() => { window.fetch = window.__realFetch; return { waves: window.__waveFetches, old: window.__oldEls.length, sameEls: [...window.__jimmy.activeTab().engine.audios.values()].filter((x) => window.__oldEls.includes(x.el)).length }; });
  ok(els0 > 0 && reopened.sameEls === 0 && reopened.waves >= 1, `the player let go of its files and the waveform was fetched again (${JSON.stringify(reopened)})`);
  const again = await audioPlays();
  ok(again.els.some((x) => x.rs >= 2 && !x.paused) && again.peak > 0.01, `after Refresh the tone plays (${JSON.stringify(again)})`);
} catch (e) {
  console.error(e); failed++;
} finally {
  try { page?.close(); } catch { /* closed */ }
  await srv.stop();
}
console.log(failed ? `media-refresh: ${failed} failed` : 'media-refresh: all checks passed');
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
  await send('Page.bringToFront').catch(() => {});
  await send('Emulation.setFocusEmulationEnabled', { enabled: true }).catch(() => {});
  return { send, call };
}
