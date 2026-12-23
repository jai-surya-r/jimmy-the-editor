// Step 104 (desktop app; tests/lib/fake-claude.mjs stands in for `claude`, nothing is sent to Claude):
//   mute by the transport; Settings without the projects folder lines; the preview keeps its last frame when a
//   clip's video has no frame for a moment; the chat's tools list (MCP servers, skills, plugins) and Auto compact;
//   the power test tells the editor when it is done.
//   JIMMY_APP=electron node tests/step104.mjs
import fs from 'node:fs';
import path from 'node:path';
import { startServer, openGolden, api, WORK, PORT, ROOT, APP_DATA } from './lib/server.mjs';

if (process.env.JIMMY_APP !== 'electron' && !process.env.JIMMY_APP_EXE) { console.error('run with JIMMY_APP=electron'); process.exit(1); }
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
let failed = 0;
const ok = (c, m) => { console.log(`  ${c ? 'ok  ' : 'FAIL'}  ${m}`); if (!c) failed++; };
const DEBUG_PORT = 9376;
const DIR = path.join(WORK, 'step104');
fs.rmSync(DIR, { recursive: true, force: true });
fs.mkdirSync(DIR, { recursive: true });
const BIN = path.join(DIR, 'bin');
fs.mkdirSync(BIN, { recursive: true });
const fake = path.join(ROOT, 'tests', 'lib', 'fake-claude.mjs');
fs.writeFileSync(path.join(BIN, 'claude.cmd'), `@node "${fake}" %*\r\n`);
fs.writeFileSync(path.join(BIN, 'claude'), `#!/bin/sh\nexec node "${fake}" "$@"\n`);
fs.chmodSync(path.join(BIN, 'claude'), 0o755);
const LOG = path.join(DIR, 'control.jsonl');
const pathKey = Object.keys(process.env).find((k) => k.toUpperCase() === 'PATH') || 'PATH';
const controls = () => { try { return fs.readFileSync(LOG, 'utf8').trim().split('\n').filter(Boolean).map((l) => JSON.parse(l)); } catch { return []; } };
const until = async (fn, ms = 10000) => { const t = Date.now(); for (;;) { const v = await fn(); if (v) return v; if (Date.now() - t > ms) return v; await sleep(150); } };
const shot = async (page, name) => { try { const { data } = await page.send('Page.captureScreenshot', { format: 'png' }); fs.writeFileSync(path.join(DIR, `${name}.png`), Buffer.from(data, 'base64')); } catch { /* none */ } };

// the power test runs for real here (Windows): JIMMY_NO_MACHINE_TEST off for this run; the test app's settings are
// put back afterwards (a first test applies its tier's settings)
const APPCFG = path.join(APP_DATA, 'config.json');
const appCfg = fs.existsSync(APPCFG) ? fs.readFileSync(APPCFG) : null;
// 0.1.5's one list for every account: set aside at start, not applied (the lists are per account now)
{ let c = {}; try { c = JSON.parse(appCfg || '{}'); } catch { /* new */ } delete c.chatOffBy; delete c.chatOffRestored; fs.mkdirSync(path.dirname(APPCFG), { recursive: true }); fs.writeFileSync(APPCFG, JSON.stringify({ ...c, chatOff: { mcp: ['local-files'], skills: ['pacing'], plugins: [] } })); }
const srv = await startServer({ env: { JIMMY_DEBUG_PORT: String(DEBUG_PORT), FAKE_CLAUDE_LOG: LOG, FAKE_CLAUDE_TOOLS: '1', JIMMY_TEST_CACHE_TTL: '4000', JIMMY_NO_MACHINE_TEST: '', [pathKey]: `${BIN}${path.delimiter}${process.env[pathKey]}` }, visible: true });
let page;
try {
  const { id: gid } = await openGolden();
  page = await connectPage();
  await page.call(() => { localStorage.removeItem('ce.tabs'); localStorage.removeItem('ce.activeTab'); localStorage.removeItem('ce.edit.muted'); location.reload(); });
  await sleep(1500);
  await until(() => page.call(() => !!window.__jimmy).catch(() => false));
  await page.call((p) => { window.__jimmy.openProject(p); }, gid);
  await until(() => page.call(() => !!document.querySelector('.transport')).catch(() => false), 20000);

  // ---- 1. mute
  const muteBtn = () => page.call(() => { const b = [...document.querySelectorAll('.transport-right button')].find((x) => /Mute|muted/.test(x.title)); return b ? { title: b.title, active: b.classList.contains('active') || b.classList.contains('is-active') } : null; });
  ok(!!(await muteBtn()), `a mute button by the transport (${(await muteBtn())?.title})`);
  await page.call(() => [...document.querySelectorAll('.transport-right button')].find((x) => /Mute/.test(x.title)).click());
  await sleep(200);
  const g1 = await page.call(async () => { const p = await import('/js/core/playback.js'); return { out: p.audioGraph().out.gain.value, saved: localStorage.getItem('ce.edit.muted'), title: [...document.querySelectorAll('.transport-right button')].find((x) => /muted/.test(x.title))?.title }; });
  ok(g1.out === 0 && g1.saved === 'true' && /muted/.test(g1.title || ''), `muted: the output is silent, remembered, the button says so (${JSON.stringify(g1)})`);
  await shot(page, 'muted');
  await page.call(() => [...document.querySelectorAll('.transport-right button')].find((x) => /muted/.test(x.title)).click());
  ok((await page.call(async () => (await import('/js/core/playback.js')).audioGraph().out.gain.value)) === 1, 'clicked again: sound back');

  // ---- 7. the last frame stays when a clip's video has no frame for a moment
  const tabState = () => page.call(() => { const t = window.__jimmy.activeTab(); return !!t?.engine; });
  await until(tabState);
  // a time with a video clip on screen
  const tVid = await page.call(() => {
    const t = window.__jimmy.activeTab();
    const v = t.seq.clips.find((c) => c.type === 'video' && !c.disabled);
    return v ? v.start + Math.min(0.5, (v.duration || 1) / 2) : null;
  });
  ok(tVid != null, `the golden sequence has a video clip (at ${tVid})`);
  await page.call((t) => window.__jimmy.activeTab().engine.seek(t), tVid);
  await sleep(2500);
  const lum = () => page.call(() => {
    const c = document.querySelector('.viewer canvas');
    const x = document.createElement('canvas'); x.width = 64; x.height = 36;
    const g = x.getContext('2d'); g.drawImage(c, 0, 0, 64, 36);
    const d = g.getImageData(0, 0, 64, 36).data; let s = 0; for (let i = 0; i < d.length; i += 4) s += d[i] + d[i + 1] + d[i + 2];
    return Math.round(s / (d.length / 4) / 3);
  });
  const before = await lum();
  // no decoded frame from now on (what a busy computer does for a moment), and a redraw
  await page.call(() => { const e = window.__jimmy.activeTab().engine; e.__gs = e.getSource; e.getSource = (l) => (l.clip.type === 'video' ? null : e.__gs(l)); e.invalidate(400); });
  await sleep(300);
  const during = await lum();
  ok(before > 8 && Math.abs(during - before) < 6, `no frame for a moment: the picture stays (brightness ${before} → ${during})`);
  await page.call(() => { const e = window.__jimmy.activeTab().engine; e.getSource = e.__gs; delete e.__gs; e.invalidate(400); });
  // a new preview size (the canvas is cleared) while frames are missing: still not black
  await page.call(() => { const t = window.__jimmy.activeTab(); const e = t.engine; e.__gs = e.getSource; e.getSource = (l) => (l.clip.type === 'video' ? null : e.__gs(l)); t.ui.set({ quality: 'half' }); });
  await sleep(400);
  const resized = await lum();
  ok(resized > 8 && Math.abs(resized - before) < 10, `the preview size changes meanwhile: still the last frame (${resized})`);
  await page.call(() => { const t = window.__jimmy.activeTab(); const e = t.engine; e.getSource = e.__gs; delete e.__gs; t.ui.set({ quality: 'auto' }); });
  // Auto · 1/2 after lag works on every platform now (the menu says so)
  await page.call(() => window.__jimmy.activeTab().ui.set({ autoHalf: true }));
  await sleep(300);
  const label = await page.call(() => [...document.querySelectorAll('.viewer select option')].find((o) => o.value === 'auto')?.textContent);
  ok(label === 'Auto · 1/2', `Auto drops to half after lag (${label})`);
  await page.call(() => window.__jimmy.activeTab().ui.set({ autoHalf: false }));

  // ---- 4 + 3. Settings: no projects folder lines; Test again ends with a notification
  await page.call(async () => { const { SettingsDialog } = await import('/js/ui/dialogs.js'); const { openDialog } = await import('/js/core/notify.js'); openDialog(SettingsDialog, {}); });
  await until(() => page.call(() => !!document.querySelector('.modal')));
  const txt = await page.call(() => document.querySelector('.modal')?.textContent || '');
  ok(!/Projects folder/.test(txt) && !/Claude CLI for project folders/.test(txt), 'Settings has no projects folder / vedit lines');
  const testBtn = await page.call(() => !![...document.querySelectorAll('.modal button')].find((b) => /Test this computer again/.test(b.textContent)));
  // (the power profile is Windows only: on a Mac, Smart scheduling decides)
  ok(process.platform === 'win32' ? testBtn : !testBtn, process.platform === 'win32' ? 'Settings has "Test this computer again" (Windows)' : 'no power profile test on this system (Windows only)');
  if (testBtn) {
    // the first test may still be running from the start: wait for it, then test again by hand
    await until(async () => !(await api('GET', '/api/state')).machine?.testing, 120000);
    await page.call(() => { document.querySelectorAll('.toast').forEach((t) => t.remove()); [...document.querySelectorAll('.modal button')].find((b) => /Test this computer again/.test(b.textContent)).click(); });
    ok(await until(() => page.call(() => /Testing/.test(document.querySelector('.modal')?.textContent || '')), 5000), 'Testing… while it runs');
    const toast = await until(() => page.call(() => [...document.querySelectorAll('.toast')].map((t) => t.textContent).find((t) => /Power profile|didn't finish/.test(t))), 120000);
    ok(/Power profile: (Light|Balanced|Full)/.test(toast || ''), `a notification says the result (${toast})`);
    ok(await until(() => page.call(() => !/Testing…/.test(document.querySelector('.modal')?.textContent || '') && /1080p decode/.test(document.querySelector('.modal')?.textContent || '')), 5000), 'Settings shows the result, not "Testing…"');
    await shot(page, 'settings');
  }
  await page.call(() => document.querySelector('.modal .modal-close, .modal [title="Close"]')?.click());
  await page.call(async () => (await import('/js/core/notify.js')).closeDialog());

  // ---- 2 + 6. the chat: tools list, Auto compact
  const proj = path.join(DIR, 'project');
  fs.mkdirSync(proj, { recursive: true });
  fs.writeFileSync(path.join(proj, 'project.json'), JSON.stringify({ format: 'claude-edit/1', name: 'Tools', media: [], folders: [],
    sequences: [{ id: 's1', name: 'Main', width: 1920, height: 1080, fps: 25, background: '#000000', tracks: [{ id: 'v1', kind: 'video' }, { id: 'a1', kind: 'audio' }], clips: [] }] }, null, 2));
  const { id } = await api('POST', '/api/projects/open', { path: proj });
  await page.call((p) => { window.__jimmy.openProject(p); }, id);
  await until(() => page.call(() => !!document.querySelector('.panel.claude')).catch(() => false));
  await api('POST', `/api/p/${id}/chat/start`, { mode: 'new' });
  await until(async () => (await api('GET', `/api/p/${id}/chat`)).sessionId);
  ok(await until(() => page.call(() => !!document.querySelector('.cc-tools-btn'))), 'a tools button next to MCP');
  const foot = await page.call(() => { const vis = (sel) => [...document.querySelectorAll(sel)].filter((e) => e.getBoundingClientRect().width > 0); const r = (sel) => vis(sel)[0]?.getBoundingClientRect().toJSON(); const m = vis('.cc-foot-side .cc-mcp-switch'); return { mcp: m[0]?.textContent.trim(), ac: m[1]?.textContent.trim(), below: m[1] && m[0] ? m[1].getBoundingClientRect().top >= m[0].getBoundingClientRect().bottom - 1 : false, tools: r('.cc-tools-btn'), main: r('.cc-foot-main') }; });
  ok(/MCP on/.test(foot.mcp || '') && /Auto compact on/.test(foot.ac || '') && foot.below, `MCP on, Auto compact on below it (${foot.mcp} / ${foot.ac})`);
  ok(foot.tools && foot.main && foot.main.right <= foot.tools.left + 1, `nothing overlaps the footer (${JSON.stringify([foot.main?.left, foot.main?.right, foot.tools?.left])})`);
  await shot(page, 'chat-foot');

  await page.call(() => document.querySelector('.cc-tools-btn').click());
  const listed = await until(() => page.call(() => { const rows = [...document.querySelectorAll('.cc-tools-row')].map((r) => r.querySelector('.cc-tools-name > span')?.textContent); return rows.length >= 5 ? rows : null; }));
  ok(listed && ['claude.ai Drive', 'local-files', 'captions', 'pacing', 'reel-kit'].every((n) => listed.includes(n)) && !listed.includes('cc-plugin-telemetry'), `the list: MCP servers, skills, plugins, no built-in plugins (${listed})`);
  await shot(page, 'tools');
  const flip = (name) => page.call((n) => { const r = [...document.querySelectorAll('.cc-tools-row')].find((x) => x.querySelector('.cc-tools-name > span')?.textContent === n); r.querySelector('input[type=checkbox]').click(); }, name);
  await flip('claude.ai Drive');
  const tog = await until(() => controls().find((r) => r.subtype === 'mcp_toggle' && r.serverName === 'claude.ai Drive' && r.enabled === false));
  ok(!!tog, 'an MCP server off: Claude Code switches it off at once (mcp_toggle)');
  ok(await until(async () => (await api('GET', `/api/p/${id}/chat`)).mcp?.find((x) => x.name === 'claude.ai Drive')?.status === 'disabled'), '…and the chat lists it as off');
  await flip('captions');
  await flip('reel-kit');
  await sleep(300);
  const sid = (await api('GET', `/api/p/${id}/chat`)).sessionId;
  const starts = controls().filter((r) => r.subtype === 'started-with').length;
  await page.call(() => [...document.querySelectorAll('.modal button')].find((b) => b.textContent.trim() === 'Done').click());
  const restarted = await until(() => controls().filter((r) => r.subtype === 'started-with').length > starts && controls().filter((r) => r.subtype === 'started-with').pop());
  ok(restarted?.skillOverrides?.captions === 'off' && restarted?.enabledPlugins?.['reel-kit@local'] === false, `Done: the idle chat starts again with the skill and plugin off (${JSON.stringify(restarted)})`);
  ok(await until(async () => (await api('GET', `/api/p/${id}/chat`)).sessionId === sid), '…on the same conversation');
  const offAgain = await until(() => controls().filter((r) => r.subtype === 'mcp_toggle' && r.serverName === 'claude.ai Drive' && r.enabled === false).length >= 2);
  ok(offAgain, 'the restarted chat switches the MCP server off again by itself');
  const cfg = await api('GET', '/api/state');
  ok(!!cfg, 'state still answers');
  // turn them back on (for the next run of this data folder)
  for (const [kind, name] of [['mcp', 'claude.ai Drive'], ['skills', 'captions'], ['plugins', 'reel-kit@local']]) await api('POST', `/api/p/${id}/chat/tools`, { kind, name, on: true });
  ok(!!(await until(() => controls().find((r) => r.subtype === 'mcp_toggle' && r.serverName === 'claude.ai Drive' && r.enabled === true))), 'back on: mcp_toggle enabled');
  ok(!controls().some((r) => r.subtype === 'mcp_toggle' && r.serverName === 'local-files' && r.enabled === false) && (await api('GET', `/api/p/${id}/chat/tools`)).skills.find((x) => x.name === 'pacing')?.on === true,
    "0.1.5's one list for every account is not applied any more");

  // Each Claude account has its own choices: off on one account, still on for the other
  await api('POST', `/api/p/${id}/chat/tools`, { kind: 'skills', name: 'pacing', on: false });
  const acctA = (await api('GET', `/api/p/${id}/chat/tools`)).account; // (the one the chat is on: the default, or the one Settings picks)
  const acctB = path.join(WORK, '.claude-testb');
  fs.mkdirSync(acctB, { recursive: true });
  const switchTo = async (dir) => {
    const n = controls().filter((r) => r.subtype === 'started-with').length;
    await api('POST', `/api/p/${id}/account`, { configDir: dir });
    await api('POST', `/api/p/${id}/chat/start`, { mode: 'resume', sessionId: sid });
    return until(() => controls().filter((r) => r.subtype === 'started-with').length > n && controls().filter((r) => r.subtype === 'started-with').pop());
  };
  const onB = await switchTo(acctB);
  ok(onB && !onB.skillOverrides?.pacing, `another account: its chat starts without the first account's choices (${JSON.stringify(onB)})`);
  ok((await api('GET', `/api/p/${id}/chat/tools`)).skills.find((x) => x.name === 'pacing')?.on === true, '…and its list shows the skill on');
  const onA = await switchTo(acctA);
  ok(onA?.skillOverrides?.pacing === 'off', `back on the first account: the skill is off again (${JSON.stringify(onA)})`);
  await api('POST', `/api/p/${id}/chat/tools`, { kind: 'skills', name: 'pacing', on: true });

  // Auto compact. Cache warm: from 500k, right after the reply. Cache cold (JIMMY_TEST_CACHE_TTL: 4 s here): from
  // 150k, before the next message, which then goes.
  const asked = () => controls().filter((r) => r.subtype === 'compact-asked').length;
  const idle = () => until(async () => { const c = await api('GET', `/api/p/${id}/chat`); return !c.busy && !c.compacting; });
  const panel = () => page.call(() => document.querySelector('.panel.claude')?.textContent || '');
  await idle();
  await api('POST', `/api/p/${id}/chat/send`, { text: 'a big one' });
  await idle();
  await sleep(2500);
  ok(asked() === 0, 'warm and 160k: no compact (under 500k)');
  await api('POST', `/api/p/${id}/chat/send`, { text: 'a huge one' });
  ok(await until(() => asked() === 1, 8000), 'warm and over 500k: the chat compacts by itself after the reply');
  ok(await until(async () => /Compacting by itself/.test(await panel())), 'the chat says why');
  ok(await until(async () => (await api('GET', `/api/p/${id}/chat`)).context === 9000), 'and is short again');
  await idle();
  await api('POST', `/api/p/${id}/chat/send`, { text: 'a big one' });
  await idle();
  await sleep(4500); // the cache runs out
  const hellos = (await panel()).split('Hello.').length;
  const sent = await api('POST', `/api/p/${id}/chat/send`, { text: 'are you there' });
  ok(sent !== null, 'cold and 160k: the message is taken');
  ok(await until(() => asked() === 2, 8000), '…the chat compacts first');
  ok(await until(async () => /Compacting first/.test(await panel())), '…and says so');
  ok(await until(async () => (await panel()).split('Hello.').length > hellos, 8000), '…then the message goes and Claude answers');
  ok(/are you there/.test(await panel()), '…the message is in the chat');
  // off: no compact either way, and the Compact button shows from 150k
  await idle();
  await page.call(() => [...document.querySelectorAll('.cc-foot-side .cc-mcp-switch')].find((b) => /Auto compact/.test(b.textContent)).click());
  ok(await until(async () => (await api('GET', '/api/state')).chatAutoCompact === false), 'Auto compact off is saved');
  await api('POST', `/api/p/${id}/chat/send`, { text: 'another huge one' });
  await idle();
  await sleep(4500);
  await api('POST', `/api/p/${id}/chat/send`, { text: 'still there' });
  await sleep(2000);
  ok(asked() === 2, 'off: no compact by itself, warm or cold');
  await idle();
  await api('POST', `/api/p/${id}/chat/send`, { text: 'a big one' }); // (the stand-in's plain answer made it short)
  await idle();
  const compactBtn = await until(() => page.call(() => { const w = document.querySelector('.cc-cache'); const b = [...document.querySelectorAll('.cc-context button')].find((x) => x.textContent === 'Compact'); return w && b ? b.textContent : null; }));
  ok(!!compactBtn, 'over 150k: a Compact button');
  await shot(page, 'compact-warm');
  await page.call(() => [...document.querySelectorAll('.cc-foot-side .cc-mcp-switch')].find((b) => /Auto compact/.test(b.textContent)).click());
  await api('POST', `/api/p/${id}/chat/stop`);
} catch (err) {
  console.error(err);
  failed++;
} finally {
  page?.close();
  await srv.stop();
  if (appCfg) fs.writeFileSync(APPCFG, appCfg);
}
console.log(failed ? `step104: ${failed} failed` : 'step104: all checks passed');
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
