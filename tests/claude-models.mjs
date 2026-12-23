// The chat's Claude model menu follows Claude Code by itself: its list is asked per account without starting a chat,
// again when Claude Code is updated while Jimmy runs, and a chat still on the old Claude Code offers a restart (same
// conversation). A fake `claude` (tests/lib/fake-claude.mjs) on PATH and a scratch data folder: nothing real is started.
//   node tests/claude-models.mjs            the server
//   JIMMY_APP=electron node tests/claude-models.mjs   and the notice and menu in the desktop app
import fs from 'node:fs';
import path from 'node:path';
import { WORK, PORT, ROOT, startServer, api } from './lib/server.mjs';

const UI = process.env.JIMMY_APP === 'electron' || !!process.env.JIMMY_APP_EXE;
const DEBUG_PORT = 9379;
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const until = async (fn, ms = 12000) => { const t = Date.now(); for (;;) { const v = await fn(); if (v || Date.now() - t > ms) return v; await sleep(100); } };
let failed = 0;
const ok = (c, m) => { console.log(`  ${c ? 'ok  ' : 'FAIL'}  ${m}`); if (!c) failed++; };

const BASE = path.join(WORK, `claude-models-${PORT}`);
fs.rmSync(BASE, { recursive: true, force: true });
const BIN = path.join(BASE, 'bin'), PROJ = path.join(BASE, 'project'), DATA = path.join(BASE, 'data'), ACC = path.join(BASE, 'account'), LOG = path.join(BASE, 'claude.jsonl');
for (const d of [BIN, PROJ, DATA, ACC]) fs.mkdirSync(d, { recursive: true });
const js = path.join(ROOT, 'tests', 'lib', 'fake-claude.mjs');
// (rewriting the command file is what an update of the installed Claude Code looks like)
const install = (note) => {
  if (process.platform === 'win32') fs.writeFileSync(path.join(BIN, 'claude.cmd'), `@rem ${note}\r\n@node "${js}" %*\r\n`);
  else fs.writeFileSync(path.join(BIN, 'claude'), `#!/bin/sh\n# ${note}\nexec node "${js}" "$@"\n`, { mode: 0o755 });
};
const m = (value, resolvedModel, displayName) => ({ value, resolvedModel, displayName, description: displayName, supportsEffort: true, supportedEffortLevels: ['low', 'high'] });
const OFFERS = path.join(BASE, 'offers.json');
const offer = (version, models) => fs.writeFileSync(OFFERS, JSON.stringify({ version, models }));
install('old');
offer('9.0.1', [m('default', 'claude-opus-5-5', 'Default'), m('opus', 'claude-opus-5-5', 'Opus 5.5'), m('haiku', 'claude-haiku-5-5', 'Haiku 5.5')]);
// the list as Jimmy saved it before: one for every account
fs.writeFileSync(path.join(DATA, 'claude-models.json'), JSON.stringify([m('opus', 'claude-opus-4-1', 'Opus 4.1')]));
fs.writeFileSync(path.join(PROJ, 'project.json'), JSON.stringify({ format: 'claude-edit/1', name: 'Claude Models', settings: {}, folders: [], media: [],
  sequences: [{ id: 's1', name: 's1', width: 1920, height: 1080, fps: 25, tracks: [{ id: 'v1', kind: 'video' }, { id: 'a1', kind: 'audio' }], clips: [] }] }));

const pathKey = Object.keys(process.env).find((k) => k.toUpperCase() === 'PATH') || 'PATH';
const srv = await startServer({ env: { JIMMY_DATA_DIR: DATA, FAKE_CLAUDE_MODELS: OFFERS, FAKE_CLAUDE_LOG: LOG, JIMMY_TEST_AGENT_WATCH: '500', CLAUDE_CONFIG_DIR: ACC, JIMMY_DEBUG_PORT: String(DEBUG_PORT),
  [pathKey]: `${BIN}${path.delimiter}${process.env[pathKey]}` }, visible: UI });
let ws, page;
try {
  const { id: P } = await api('POST', '/api/projects/open', { path: PROJ });
  await api('GET', `/api/p/${P}`);
  const got = [];
  ws = new WebSocket(`ws://127.0.0.1:${PORT}/ws/chat?project=${P}`);
  ws.onmessage = (e) => got.push(JSON.parse(e.data));
  await new Promise((r, j) => { ws.onopen = r; ws.onerror = j; });
  const ids = (info) => (info?.models || []).map((x) => x.resolvedModel);
  const info = () => api('GET', `/api/p/${P}/chat`);

  ok(await until(() => got.some((x) => x.t === 'status' && ids(x.info).includes('claude-opus-5-5'))), 'with no chat started, the panel gets the models Claude Code offers now');
  ok(!ids(await info()).includes('claude-opus-4-1'), 'not the list saved before');
  const asked = fs.readFileSync(LOG, 'utf8').trim().split('\n').map((l) => JSON.parse(l));
  ok(asked.every((r) => r.subtype === 'initialize'), 'nothing but its list was asked of it');

  if (UI) {
    page = await connectPage();
    await page.call(() => { localStorage.removeItem('ce.tabs'); localStorage.setItem('ce.claude.view', JSON.stringify('chat')); location.reload(); });
    await sleep(1500);
    await until(() => page.call(() => !!window.__jimmy).catch(() => false));
    await page.call((pid) => { window.__jimmy.openProject(pid); }, P);
    await until(() => page.call(() => !!document.querySelector('.cc-pill.is-model')).catch(() => false));
  }
  await api('POST', `/api/p/${P}/chat/start`, { mode: 'new', agent: 'claude' });
  await api('POST', `/api/p/${P}/chat/send`, { text: 'hello' });
  const open = await until(async () => { const i = await info(); return i.sessionId && !i.busy && i.models ? i : null; });
  ok(open && !open.update, 'a chat on the current Claude Code has nothing to restart for');

  // (the chat's file, which the real Claude Code writes: a chat is resumed from it)
  const hist = path.join(ACC, 'projects', path.resolve(PROJ).replace(/[^a-zA-Z0-9]/g, '-'));
  fs.mkdirSync(hist, { recursive: true });
  fs.writeFileSync(path.join(hist, `${open.sessionId}.jsonl`), `${JSON.stringify({ type: 'user', sessionId: open.sessionId, cwd: PROJ, timestamp: new Date().toISOString(), message: { role: 'user', content: 'hello' } })}\n`);

  // Claude Code updates itself while Jimmy and the chat are open, and brings a new model
  got.length = 0;
  offer('9.0.2', [m('default', 'claude-opus-5-6', 'Default'), m('opus', 'claude-opus-5-6', 'Opus 5.6'), m('claude-opus-5-5', 'claude-opus-5-5', 'Opus 5.5'), m('haiku', 'claude-haiku-5-5', 'Haiku 5.5')]);
  install('new, updated');
  const told = await until(() => got.find((x) => x.t === 'status' && x.info.update?.version && x.info.update.models.length));
  ok(told?.info.update.version === '9.0.2' && told.info.update.models.join() === 'claude-opus-5-6', `the open chat is told by itself: Claude Code ${told?.info.update.version}, new ${told?.info.update.models}`);
  ok(told?.info.running && told.info.sessionId === open.sessionId, 'and goes on until it is restarted');
  if (UI) {
    const text = await until(() => page.call(() => document.querySelector('.cc-update')?.textContent || ''));
    ok(/updated to 9\.0\.2/.test(text) && /New: Opus 5\.6/.test(text), `the panel asks to restart (${text})`);
    if (process.env.SHOT) fs.writeFileSync(process.env.SHOT, Buffer.from((await page.send('Page.captureScreenshot', { format: 'png' })).data, 'base64'));
    await page.call(() => document.querySelector('.cc-update button').click());
  } else await api('POST', `/api/p/${P}/chat/start`, { mode: 'resume', sessionId: open.sessionId, restart: true });
  const after = await until(async () => { const i = await info(); return i.running && ids(i).includes('claude-opus-5-6') ? i : null; });
  ok(after && !after.update && after.startedAt !== open.startedAt, 'restarted, the chat has the new model and the notice is gone');
  ok(after?.sessionId === open.sessionId, 'on the same conversation');
  if (UI) {
    ok(await until(() => page.call(() => !document.querySelector('.cc-update'))), 'the notice goes from the panel');
    const menu = await until(() => page.call(() => { const p = document.querySelector('.cc-model-pop'); if (p) return p.textContent; document.querySelector('.cc-pill.is-model')?.click(); return ''; }));
    ok(/Opus 5\.6 · Opus 5\.5/.test(menu), `the model menu lists it (${menu.slice(0, 90)})`);
  }

  const saved = JSON.parse(fs.readFileSync(path.join(DATA, 'claude-models.json'), 'utf8'));
  ok(Object.keys(saved.accounts || {}).length === 1 && Object.values(saved.accounts)[0].some((x) => x.resolvedModel === 'claude-opus-5-6'), 'the list is kept per account for the next start');
} finally {
  try { ws?.close(); page?.close(); } catch { /* closed */ }
  await srv.stop();
  fs.rmSync(BASE, { recursive: true, force: true });
}
console.log(failed ? `claude-models: ${failed} failed` : 'claude-models: all checks passed');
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
  await send('Emulation.setFocusEmulationEnabled', { enabled: true }).catch(() => {});
  return { send, call, close: () => ws.close() };
}
