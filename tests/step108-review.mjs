// Step 108, in the desktop app (tests/lib/fake-claude.mjs stands in for `claude`, nothing is sent to Claude): a batch
//   of review comments goes to Claude with its sequence (so only that sequence's graphics wait), the prompt has Claude
//   check each fix as it makes it, mark them with `vedit fixed` and leave the editor's own changes alone; a turn that
//   stops before resolving shows the fixed ones as "fixed, not checked" and the others as "needs you".
//   JIMMY_APP=electron node tests/step108-review.mjs
import fs from 'node:fs';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { startServer, openGolden, api, PORT, WORK, ROOT, GOLDEN_DIR } from './lib/server.mjs';

if (process.env.JIMMY_APP !== 'electron') { console.error('run with JIMMY_APP=electron'); process.exit(1); }
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
let failed = 0;
const ok = (c, m) => { console.log(`  ${c ? 'ok  ' : 'FAIL'}  ${m}`); if (!c) failed++; };
const until = async (fn, ms = 15000) => { const t = Date.now(); for (;;) { const v = await fn(); if (v) return v; if (Date.now() - t > ms) return v; await sleep(200); } };
const DEBUG_PORT = 9377;
const REVIEWS = path.join(GOLDEN_DIR, 'reviews.json');
const keep = fs.existsSync(REVIEWS) ? fs.readFileSync(REVIEWS) : null;

const BIN = path.join(WORK, 'step108-bin');
fs.mkdirSync(BIN, { recursive: true });
const fake = path.join(ROOT, 'tests', 'lib', 'fake-claude.mjs');
fs.writeFileSync(path.join(BIN, 'claude.cmd'), `@node "${fake}" %*\r\n`);
fs.writeFileSync(path.join(BIN, 'claude'), `#!/bin/sh\nexec node "${fake}" "$@"\n`);
fs.chmodSync(path.join(BIN, 'claude'), 0o755);
const pathKey = Object.keys(process.env).find((k) => k.toUpperCase() === 'PATH') || 'PATH';

const srv = await startServer({ env: { JIMMY_DEBUG_PORT: String(DEBUG_PORT), FAKE_CLAUDE_REVIEW_HOLD: '1', [pathKey]: `${BIN}${path.delimiter}${process.env[pathKey]}` }, visible: true });
let page;
try {
  const { id } = await openGolden();
  const { versionId } = await api('POST', `/api/p/${id}/rounds`, { sequence: 's_cuts' });
  await api('POST', `/api/p/${id}/autofix`, { on: true });
  page = await connectPage();
  await page.call(() => { localStorage.removeItem('ce.tabs'); localStorage.removeItem('ce.activeTab'); location.reload(); });
  await sleep(1500);
  await until(() => page.call(() => !!window.__jimmy).catch(() => false));
  await page.call((pid) => { window.__jimmy.openProject(pid); }, id);
  await until(() => page.call(() => !!window.__jimmy.activeTab()?.store.get().reviews).catch(() => false));
  await page.call(() => window.__jimmy.activeTab().setSequence('s_cuts'));
  await sleep(500);
  // what the editor sends to the chat
  await page.call(() => {
    window.__sent = [];
    const f0 = window.fetch;
    window.fetch = (url, o) => { if (/\/chat\/send$/.test(String(url)) && o?.body) window.__sent.push(JSON.parse(o.body)); return f0(url, o); };
  });
  await page.call((vid) => {
    const t = window.__jimmy.activeTab();
    const note = (cid, ts) => ({ id: cid, version: vid, t: ts, tEnd: null, text: `note ${cid}`, author: 'You', createdAt: new Date().toISOString(), resolved: false, replies: [], drawing: [], refs: [] });
    t.updateReviews((r) => { r.comments.push(note('cm_a', 0.5), note('cm_b', 6)); });
    t.ui.set({ mode: 'review', reviewVersion: vid });
  }, versionId);
  await sleep(800);
  // "Send to Claude" (fewer than five)
  await page.call(async (pid) => { const m = await import('/js/ui/autofix.js'); m.sendNow(pid, 's_cuts'); }, id);
  const auto = (cid) => page.call((c) => window.__jimmy.activeTab().store.get().reviews.comments.find((x) => x.id === c)?.auto?.state || null, cid);
  ok(await until(async () => (await auto('cm_a')) === 'working' && (await auto('cm_b')) === 'working'), 'the batch is sent: both comments are being worked on');
  ok(await until(async () => (await api('GET', `/api/p/${id}/chat`)).busy), '…and the (stand-in) Claude is working on it');
  const sent = (await page.call(() => window.__sent))[0] || {};
  ok(sent.batch === true && sent.batchSeq === 's_cuts', `sent as a batch for its sequence (batch ${sent.batch}, batchSeq ${sent.batchSeq})`);
  const text = String(sent.text || '');
  ok(/CHECK each right after making it/.test(text) && /vedit fixed <id1> <id2>/.test(text), 'the prompt: check each fix right after making it, then mark the group with vedit fixed');
  ok(/Leave anything I changed on the timeline myself as it is\./.test(text), "the prompt: leave the editor's own changes alone");

  // Claude marks one fixed, then the turn stops before the final check
  execFileSync(process.execPath, [path.join(ROOT, 'bin', 'vedit.mjs'), 'fixed', 'cm_a'], { cwd: GOLDEN_DIR, env: { ...process.env, CLAUDE_EDIT_URL: `http://127.0.0.1:${PORT}` } });
  const tags = () => page.call(() => [...document.querySelectorAll('.auto-tag')].map((e) => e.textContent.trim()));
  const t1 = await until(async () => { const t = await tags(); return t.includes('Claude · fixed') && t; });
  ok(!!t1, `while it works, the fixed one says so (${JSON.stringify(t1 || await tags())})`);
  // (a test window in the background gets its 1 s timer rarely: the turn's end may only be noticed by the 60 s fallback)
  await api('POST', `/api/p/${id}/chat/stop`);
  ok(await until(async () => (await auto('cm_a')) === 'fixed' && (await auto('cm_b')) === 'needs', 75000), 'the turn stopped: the fixed one is "fixed", the other "needs you"');
  const t2 = await until(async () => { const t = await tags(); return t.includes('fixed, not checked') && t.includes('needs you') && t; });
  ok(!!t2, `the Review tab tags them (${JSON.stringify(t2 || await tags())})`);
  const stuck = await page.call(async () => { const m = await import('/js/ui/autofix.js'); return m.stalled(window.__jimmy.activeTab().store.get().reviews).map((c) => c.id); });
  ok(stuck.length === 1 && stuck[0] === 'cm_b', `"Send to Claude" would send only the one not fixed again (${stuck})`);
  fs.writeFileSync(path.join(WORK, 'step108-review.png'), Buffer.from((await page.send('Page.captureScreenshot', { format: 'png' })).data, 'base64'));
} finally {
  if (keep) fs.writeFileSync(REVIEWS, keep); else fs.rmSync(REVIEWS, { force: true });
  await srv.stop();
}
console.log(failed ? `step108-review: ${failed} failed` : 'step108-review: all checks passed');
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
  await send('Page.bringToFront').catch(() => {});
  return { send, call };
}
