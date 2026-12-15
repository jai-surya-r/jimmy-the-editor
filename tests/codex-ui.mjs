// The chat panel with Codex, in the desktop app: a linked chat's chip has an × that unlinks it; on Codex the footer
// shows Codex's usage limits and the model menu its models; "Send to Claude" says Codex and the text reaches Codex.
// With two Codex accounts: the header picks the project's (the models follow it), the history button is there on Codex,
// and Settings has the default Codex account and a Codex accounts window.
// Fake `codex` (tests/lib/fake-codex.mjs) and `claude` (tests/lib/fake-claude.mjs) on PATH: nothing real is started.
//   JIMMY_APP=electron node tests/codex-ui.mjs
import fs from 'node:fs';
import path from 'node:path';
import { startServer, api, WORK, PORT, ROOT } from './lib/server.mjs';

if (process.env.JIMMY_APP !== 'electron' && !process.env.JIMMY_APP_EXE) { console.error('run with JIMMY_APP=electron'); process.exit(1); }
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
let failed = 0;
const ok = (c, m) => { console.log(`  ${c ? 'ok  ' : 'FAIL'}  ${m}`); if (!c) failed++; };
const DEBUG_PORT = 9376;
const DIR = path.join(WORK, 'codex-ui');
fs.rmSync(DIR, { recursive: true, force: true });
const BIN = path.join(DIR, 'bin'), HOME = path.join(DIR, 'codex-home'), LOG = path.join(DIR, 'codex.jsonl');
for (const d of [BIN, HOME]) fs.mkdirSync(d, { recursive: true });
for (const [name, file] of [['claude', 'fake-claude.mjs'], ['codex', 'fake-codex.mjs']]) {
  const js = path.join(ROOT, 'tests', 'lib', file);
  fs.writeFileSync(path.join(BIN, `${name}.cmd`), `@node "${js}" %*\r\n`);
  fs.writeFileSync(path.join(BIN, name), `#!/bin/sh\nexec node "${js}" "$@"\n`);
  fs.chmodSync(path.join(BIN, name), 0o755);
}
const catalog = path.join(DIR, 'catalog.json');
const level = (effort) => ({ effort, description: effort });
fs.writeFileSync(catalog, JSON.stringify({ models: [
  { slug: 'fake-a', display_name: 'Fake A', description: 'first', priority: 1, visibility: 'list', supported_reasoning_levels: ['low', 'high', 'ultra'].map(level) },
  { slug: 'fake-b', display_name: 'Fake B', description: 'second', priority: 2, visibility: 'list', supported_reasoning_levels: ['low'].map(level) }] }));
fs.copyFileSync(catalog, path.join(HOME, 'models_cache.json'));
// a second Codex account (~/.codex-work, here in a scratch folder), signed in, with a model of its own
const ACCTS = path.join(DIR, 'accounts'), WORKACC = path.join(ACCTS, '.codex-work');
fs.mkdirSync(WORKACC, { recursive: true });
fs.writeFileSync(path.join(WORKACC, 'models_cache.json'), JSON.stringify({ models: [{ slug: 'work-m', display_name: 'Work Model', priority: 1, visibility: 'list', supported_reasoning_levels: [level('low')] }] }));
for (const d of [HOME, WORKACC]) fs.writeFileSync(path.join(d, 'auth.json'), '{"fake":true}');
fs.copyFileSync(path.join(WORKACC, 'models_cache.json'), path.join(WORKACC, 'catalog.json')); // what `codex debug models` says on that account
const pathKey = Object.keys(process.env).find((k) => k.toUpperCase() === 'PATH') || 'PATH';
const until = async (fn, ms = 10000) => { const t = Date.now(); for (;;) { const v = await fn(); if (v) return v; if (Date.now() - t > ms) return v; await sleep(150); } };

const srv = await startServer({ env: { JIMMY_DEBUG_PORT: String(DEBUG_PORT), CODEX_HOME: HOME, JIMMY_CODEX_ACCOUNTS_DIR: ACCTS, FAKE_CODEX_CATALOG: catalog, FAKE_CODEX_LOG: LOG,
  [pathKey]: `${BIN}${path.delimiter}${process.env[pathKey]}` }, visible: true });
let page;
try {
  const proj = path.join(DIR, 'project');
  fs.mkdirSync(proj, { recursive: true });
  fs.writeFileSync(path.join(proj, 'project.json'), JSON.stringify({ format: 'claude-edit/1', name: 'Codex UI', media: [], folders: [],
    sequences: ['Main', 'Teaser'].map((name, i) => ({ id: `s${i + 1}`, name, width: 1920, height: 1080, fps: 25, background: '#000000', tracks: [{ id: 'v1', kind: 'video' }, { id: 'a1', kind: 'audio' }], clips: [] })) }, null, 2));
  const { id } = await api('POST', '/api/projects/open', { path: proj });
  await api('POST', `/api/p/${id}/account`, { agent: 'claude', codexDir: null });

  page = await connectPage();
  await page.call(() => { localStorage.removeItem('ce.tabs'); localStorage.removeItem('ce.activeTab'); localStorage.setItem('ce.claude.view', JSON.stringify('chat')); location.reload(); });
  await sleep(1500);
  await until(() => page.call(() => !!window.__jimmy).catch(() => false));
  await page.call((pid) => { window.__jimmy.openProject(pid); }, id);
  await until(() => page.call(() => !!document.querySelector('.panel.claude')).catch(() => false));

  // linked chats: each chip has an × that unlinks it
  await api('POST', `/api/p/${id}/chat-links`, { sequenceId: 's2', sessionId: 'fake-session-0002' });
  const chip = await until(() => page.call(() => [...document.querySelectorAll('.claude-linked-chip')].some((c) => /Teaser/.test(c.textContent) && c.querySelector('.claude-linked-x'))));
  ok(chip, "a linked chat's chip has an ×");
  await page.call(() => [...document.querySelectorAll('.claude-linked-chip')].find((c) => /Teaser/.test(c.textContent)).querySelector('.claude-linked-x').click());
  const gone = await until(async () => !(await api('GET', `/api/p/${id}/chat-links`)).links?.s2);
  ok(gone, 'clicking it unlinks the chat from the sequence');
  ok(await until(() => page.call(() => !document.querySelector('.claude-linked-chip'))), 'and the chip goes');

  // Codex: its models, its limits, and sending names it and reaches it
  await page.call(() => { const s = document.querySelector('.claude-agent'); s.value = 'codex'; s.dispatchEvent(new Event('change', { bubbles: true })); });
  // (the switch reaches the panel a moment later: the model menu is opened until it is Codex's, closed in between)
  const menu = await until(() => page.call(() => {
    const pop = document.querySelector('.cc-model-pop');
    if (pop && /Your Codex default/.test(pop.textContent)) return pop.textContent;
    document.querySelector('.cc-pill.is-model')?.click();
    return '';
  }), 15000);
  ok(!!menu, 'switched to Codex in the panel');
  ok(/Fake A/.test(menu) && /Fake B/.test(menu) && !/Opus|Sonnet|Haiku/.test(menu), `the model menu lists Codex's models only (${menu.slice(0, 80)})`);
  await page.call(() => document.querySelector('.cc-pill.is-model').click());

  const res = await page.call(async (pid) => {
    const { sendToClaude, agentName } = await import('/js/ui/ClaudePanel.js');
    const { overlays } = await import('/js/core/notify.js');
    const tab = window.__jimmy.activeTab();
    const sent = await sendToClaude(tab, 'Please tighten the cut', null);
    return { sent, who: agentName(tab), toasts: overlays.get().toasts.map((t) => t.text) };
  }, id);
  ok(res.who === 'Codex', `the project's chat goes to ${res.who}`);
  ok(res.sent && res.toasts.some((t) => t === 'Sent to Codex'), `"Send to Claude" says so (${res.toasts.slice(-1)[0]})`);
  const got = await until(() => { try { return fs.readFileSync(LOG, 'utf8').includes('Please tighten the cut'); } catch { return false; } });
  ok(got, 'and the text reaches Codex');
  // a second and third message in the same chat show live too (Codex numbers each reply's steps from item_0 again)
  // (below the latest message, where it is being watched: with the same step names it went into the first reply, higher up)
  const shown = (t) => until(() => page.call((x) => { const rows = [...document.querySelectorAll('.cc-list > *')]; const u = rows.map((r) => r.classList.contains('is-user')).lastIndexOf(true); return rows.slice(u + 1).some((r) => r.textContent.includes(x)); }, t), 15000);
  ok(await shown('Done: Please tighten the cut'), 'the first reply shows');
  for (const msg of ['Now add the music', 'And fade it out']) {
    await until(async () => !(await api('GET', `/api/p/${id}/chat`)).busy);
    await api('POST', `/api/p/${id}/chat/send`, { text: msg });
    ok(await shown(`Done: ${msg}`), `a later reply shows live in the chat ("${msg}")`);
  }
  const steps = await page.call(() => document.querySelectorAll('.cc-list .cc-tool, .cc-list [class*="tool"]').length);
  console.log('  (steps shown: ' + steps + ')');
  const limits = await until(() => page.call(() => { const t = document.querySelector('.cc-foot')?.textContent || ''; return /Session/.test(t) && /42%/.test(t) && /Week/.test(t) && /91%/.test(t) ? t : ''; }), 15000);
  ok(!!limits, "the footer shows Codex's usage limits (session and week)");
  ok(await page.call(() => /Chat size/.test(document.querySelector('.cc-foot')?.textContent || '') && !/Cache/.test(document.querySelector('.cc-foot')?.textContent || '')), 'and the chat size, without the Claude-only cache line');
  // two Codex accounts: the header picks the project's, and the model menu follows it
  const acct = await until(() => page.call(() => { const s = document.querySelector('select.claude-acct'); return s && /Codex account/.test(s.title) ? [...s.options].map((o) => o.textContent).join(',') : ''; }));
  ok(acct === 'Default,work', `the header has a Codex account menu (${acct})`);
  await page.call(() => { const s = document.querySelector('select.claude-acct'); s.value = [...s.options].find((o) => o.textContent === 'work').value; s.dispatchEvent(new Event('change', { bubbles: true })); });
  const onWork = await until(async () => /codex-work$/i.test(String((await api('GET', `/api/p/${id}/terminal`)).codexDir).replace(/[\\/]+$/, '')));
  ok(onWork, 'picking "work" puts the project on that account');
  await page.call(() => document.querySelector('.cc-pill.is-model').click());
  const menu2 = await until(() => page.call(() => { const t = document.querySelector('.cc-model-pop')?.textContent || ''; return /Work Model/.test(t) ? t : ''; }));
  ok(/Work Model/.test(menu2) && !/Fake A/.test(menu2), `and the model menu shows that account's models (${menu2.slice(0, 60)})`);
  await page.call(() => document.querySelector('.cc-pill.is-model')?.click());
  ok(await page.call(() => !!document.querySelector('.cc-hist-btn')), 'the chat history button is there on Codex');
  await page.call(() => document.querySelector('.cc-hist-btn button').click());
  const hist = await until(() => page.call(() => { const t = document.querySelector('.cc-hist')?.textContent || ''; return /Codex chats for this project/.test(t) && /Please tighten the cut/.test(t) ? t : ''; }));
  ok(!!hist, 'and lists the Codex chats, with the account each is on');
  await page.call(() => document.querySelector('.cc-hist .icon-btn, .cc-hist-head button')?.click());
  // New project: the agent can be Codex, with Codex's accounts to pick from
  await page.call(async () => { const { NewProjectDialog } = await import('/js/ui/kits.js'); const { openDialog } = await import('/js/core/notify.js'); openDialog(NewProjectDialog, {}); });
  await until(() => page.call(() => !!document.querySelector('select.np-agent')));
  await page.call(() => { const s = document.querySelector('select.np-agent'); s.value = 'codex'; s.dispatchEvent(new Event('change', { bubbles: true })); });
  const npAcc = await until(() => page.call(() => { const s = document.querySelector('select.np-account'); const o = s ? [...s.options].map((x) => x.textContent).join(',') : ''; return o === 'Default,work' ? o : ''; }));
  ok(npAcc === 'Default,work', `New project: picking Codex lists the Codex accounts (${npAcc})`);
  await page.call(() => [...document.querySelectorAll('.modal button')].find((b) => b.textContent.trim() === 'Cancel')?.click());
  await sleep(300);
  // Settings: the default Codex account for new projects, and the Codex accounts window
  await page.call(async () => { const { SettingsDialog } = await import('/js/ui/dialogs.js'); const { openDialog } = await import('/js/core/notify.js'); openDialog(SettingsDialog, {}); });
  const field = await until(() => page.call(() => [...document.querySelectorAll('.field')].some((f) => /Default Codex account for new projects/.test(f.textContent) && /work/.test(f.textContent))));
  ok(field, 'Settings has "Default Codex account for new projects"');
  await page.call(() => [...document.querySelectorAll('button')].find((b) => /Codex accounts…/.test(b.textContent)).click());
  const win = await until(() => page.call(() => { const t = [...document.querySelectorAll('.modal')].map((m) => m.textContent).join(' '); return /Codex accounts/.test(t) && /Add another Codex account/.test(t) && (t.match(/Signed in/g) || []).length >= 2 ? t : ''; }), 20000);
  ok(!!win, '"Codex accounts…" opens the window: both accounts signed in, and Add another');
  const shot = await page.send('Page.captureScreenshot', { format: 'png' });
  fs.writeFileSync(path.join(DIR, 'codex-panel.png'), Buffer.from(shot.data, 'base64'));
  await api('POST', `/api/p/${id}/account`, { agent: 'claude', codexDir: null });
} catch (err) {
  console.error(err);
  failed++;
} finally {
  page?.close();
  await srv.stop();
}
console.log(failed ? `codex-ui: ${failed} failed` : 'codex-ui: all checks passed');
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
