// Messages to the phone (Settings › Phone, server/phone.js) through the relay (relay/), run locally with
// `wrangler dev` (nothing on Cloudflare) and a stand-in push service that checks every push's VAPID signature.
// Uses tests/lib/fake-claude.mjs in place of `claude`: no Claude is started. The phone app is driven in a headless
// Chrome/Edge. Plain server (no desktop app needed):
//   node tests/phone.mjs
import fs from 'node:fs';
import path from 'node:path';
import WebSocket from 'ws';
import { spawnSync } from 'node:child_process';
import { startServer, api, WORK, ROOT, PORT } from './lib/server.mjs';
import { startRelay } from './lib/relay.mjs';
import { launchBrowser } from './lib/browser.mjs';
import { FFMPEG } from '../server/ffmpeg.js';

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
let failed = 0;
const ok = (c, m) => { console.log(`  ${c ? 'ok  ' : 'FAIL'}  ${m}`); if (!c) failed++; };
const until = async (fn, ms = 10000) => { const t = Date.now(); for (;;) { const v = await fn(); if (v) return v; if (Date.now() - t > ms) return v; await sleep(200); } };
const DIR = path.join(WORK, 'phone');
const ACC_WORK = path.join(DIR, 'accounts', '.claude-work');
const ACC_HOME = path.join(DIR, 'accounts', '.claude-personal');

// two small projects: one on the "work" account, one on the "personal" one
fs.rmSync(DIR, { recursive: true, force: true });
for (const d of [ACC_WORK, ACC_HOME]) fs.mkdirSync(d, { recursive: true });
const project = (name) => {
  const dir = path.join(DIR, name);
  fs.mkdirSync(path.join(dir, 'media'), { recursive: true });
  const r = spawnSync(FFMPEG, ['-v', 'error', '-y', '-f', 'lavfi', '-i', 'color=c=0x3355ff:size=320x180:rate=25:duration=1', '-c:v', 'libx264', '-preset', 'ultrafast', '-pix_fmt', 'yuv420p', path.join(dir, 'media', 'clip.mp4')]);
  if (r.status !== 0) throw new Error(String(r.stderr));
  fs.writeFileSync(path.join(dir, 'project.json'), JSON.stringify({ format: 'claude-edit/1', name, folders: [],
    media: [{ id: 'm1', name: 'clip.mp4', path: 'media/clip.mp4', type: 'video', hasVideo: true, hasAudio: false, duration: 1, width: 320, height: 180, fps: 25 }],
    sequences: [{ id: 's1', name: 'Main', width: 320, height: 180, fps: 25, background: '#000000', tracks: [{ id: 'v1', kind: 'video' }], clips: [{ id: 'c1', type: 'video', track: 'v1', media: 'm1', start: 0, duration: 1, in: 0 }], markers: [] }] }, null, 2));
  return dir;
};
const workDir = project('Phone work project');
const homeDir = project('Phone personal project');

// `claude` on the PATH is the stand-in
const BIN = path.join(DIR, 'bin');
fs.mkdirSync(BIN, { recursive: true });
const fake = path.join(ROOT, 'tests', 'lib', 'fake-claude.mjs');
fs.writeFileSync(path.join(BIN, 'claude.cmd'), `@node "${fake}" %*\r\n`);
fs.writeFileSync(path.join(BIN, 'claude'), `#!/bin/sh\nexec node "${fake}" "$@"\n`);
fs.chmodSync(path.join(BIN, 'claude'), 0o755);
const pathKey = Object.keys(process.env).find((k) => k.toUpperCase() === 'PATH') || 'PATH';

console.log('starting the relay locally (wrangler dev)…');
const relay = await startRelay();
const R = (u, { method = 'GET', body, auth, setup } = {}) => fetch(relay.url + u, { method, headers: { 'content-type': 'application/json', ...(auth ? { authorization: `Bearer ${auth}` } : {}), ...(setup ? { 'x-setup-key': setup } : {}) }, body: body ? JSON.stringify(body) : undefined })
  .then(async (r) => ({ status: r.status, ...(await r.json().catch(() => ({}))) }));
const srv = await startServer({ env: { [pathKey]: `${BIN}${path.delimiter}${process.env[pathKey]}` } });
let browser;
try {
  // ------------------------------------------------------------------ the relay on its own
  console.log('relay');
  const health = await R('/api/health');
  ok(health.ok && health.app === 'jimmy-relay' && health.push && health.setup, 'health: a Jimmy relay with push and a setup key');
  ok((await R('/api/mailboxes', { method: 'POST', body: { label: 'x' }, setup: 'wrong' })).status === 403, 'a mailbox needs the setup key');
  const mbA = await R('/api/mailboxes', { method: 'POST', body: { label: 'A' }, setup: relay.setupKey });
  const mbB = await R('/api/mailboxes', { method: 'POST', body: { label: 'B' }, setup: relay.setupKey });
  const deskA = `${mbA.mailbox}.${mbA.key}`, deskB = `${mbB.mailbox}.${mbB.key}`;
  ok((await R('/api/desk/hello', { method: 'POST', auth: `${mbA.mailbox}.${'0'.repeat(64)}` })).status === 401, 'a wrong mailbox key is refused');
  const codeA = (await R('/api/desk/pair', { method: 'POST', auth: deskA })).code;
  ok(/^[A-Z2-9]{8}$/.test(codeA || ''), `a pairing code (${codeA})`);
  const phA = await R('/api/pair', { method: 'POST', body: { code: codeA, name: 'Test phone' } });
  ok(phA.status === 200 && phA.mailbox === mbA.mailbox && phA.label === 'A', 'the code pairs a phone with that mailbox');
  ok((await R('/api/pair', { method: 'POST', body: { code: codeA, name: 'Other' } })).status === 404, 'a code works once');
  const phB = await R('/api/pair', { method: 'POST', body: { code: (await R('/api/desk/pair', { method: 'POST', auth: deskB })).code, name: 'Phone B' } });
  const phoneA = `${phA.phoneId}.${phA.key}`, phoneB = `${phB.phoneId}.${phB.key}`;
  ok((await R('/api/phone/push', { method: 'PUT', auth: phoneA, body: { endpoint: 'ftp://x' } })).status === 400, 'only a web push address is taken as a subscription');
  await R('/api/phone/push', { method: 'PUT', auth: phoneA, body: { endpoint: `${relay.pushUrl}/a` } });
  await R('/api/phone/push', { method: 'PUT', auth: phoneB, body: { endpoint: `${relay.pushUrl}/gone-b` } });
  relay.pushes.length = 0;
  const sent = await R('/api/desk/messages', { method: 'POST', auth: deskA, body: { kind: 'done', project: 'P', title: 'Export finished: Main', body: 'Took 3 s' } });
  ok(sent.id > 0 && sent.pushed === 1, 'a message is stored and its phone woken');
  const push = relay.pushes[0];
  ok(push && push.path === '/push/a' && push.vapidOk, `the push is signed (VAPID) for the push service ${push?.vapidError || ''}`);
  ok(push && push.bodyLength === 0 && push.ttl === '86400' && push.urgency === 'high', 'the push carries no text (the phone fetches it), TTL a day, urgent');
  const msgsA = await R('/api/phone/messages?after=0', { auth: phoneA });
  ok(msgsA.messages?.length === 1 && msgsA.messages[0].title === 'Export finished: Main' && msgsA.label === 'A', 'the phone reads its message');
  ok((await R('/api/phone/messages?after=0', { auth: phoneB })).messages?.length === 0, "a phone of another mailbox doesn't see it");
  await R('/api/desk/messages', { method: 'POST', auth: deskB, body: { kind: 'info', title: 'For B' } });
  const helloB = await R('/api/desk/hello', { method: 'POST', auth: deskB });
  ok(helloB.phones?.length === 1 && helloB.phones[0].push === false, 'a subscription the push service says is gone (410) is forgotten');
  ok((await R(`/api/desk/phones/${phB.phoneId}`, { method: 'DELETE', auth: deskB })).phones?.length === 0, 'Jimmy can unpair a phone');
  ok((await R('/api/phone/messages', { auth: phoneB })).status === 401, '…which then reads nothing');
  ok((await R('/api/desk', { method: 'DELETE', auth: deskB })).ok && (await R('/api/desk/hello', { method: 'POST', auth: deskB })).status === 401, 'a mailbox can be forgotten');
  ok((await (await fetch(`${relay.url}/manifest.webmanifest?pair=AB12CD34`)).json()).start_url === '/?pair=AB12CD34', 'the manifest opens a home-screen app with its pairing code');

  // ------------------------------------------------------------------ Jimmy: Settings › Phone
  console.log('Jimmy');
  const bad = await api('POST', '/api/phone/check', { relay: `http://127.0.0.1:${PORT}` }).catch((e) => ({ error: e.message }));
  ok(/isn't a Jimmy relay|answered/i.test(bad.error || ''), `another address is not taken for a relay (${bad.error})`);
  await api('PUT', '/api/phone', { relay: `${relay.url}/`, setupKey: relay.setupKey, when: 'away', events: { exports: true, chatDone: true, ask: true } });
  let st = await api('GET', '/api/phone');
  ok(st.relay === relay.url && st.hasSetupKey && !('setupKey' in st), 'relay saved (the setup key is never sent back to the page)');
  const work = await api('POST', '/api/phone/pair', { account: ACC_WORK });
  ok(work.code && work.url === `${relay.url}/?pair=${work.code}` && /^<svg/.test(work.qr || ''), 'Pair a phone: a code, its link and a QR code');
  const wPhone = await R('/api/pair', { method: 'POST', body: { code: work.code, name: 'Work phone' } });
  const home = await api('POST', '/api/phone/pair', { account: ACC_HOME });
  const hPhone = await R('/api/pair', { method: 'POST', body: { code: home.code, name: 'Home phone' } });
  ok(wPhone.label === 'work' && hPhone.label === 'personal', `each account its own mailbox, named after it (${wPhone.label}, ${hPhone.label})`);
  const wAuth = `${wPhone.phoneId}.${wPhone.key}`, hAuth = `${hPhone.phoneId}.${hPhone.key}`;
  await R('/api/phone/push', { method: 'PUT', auth: wAuth, body: { endpoint: `${relay.pushUrl}/work` } });
  ok((await api('POST', '/api/phone/phones', { account: ACC_WORK })).phones?.[0]?.name === 'Work phone', 'the dialog sees the paired phone');
  const test = await api('POST', '/api/phone/test', { account: ACC_WORK });
  ok(test.pushed === 1, 'Send a test reaches the phone');
  const msgs = async (auth) => (await R('/api/phone/messages?after=0', { auth })).messages || [];
  ok((await msgs(wAuth)).some((m) => m.kind === 'test'), '…and the test message is in its list');

  const { id: pWork } = await api('POST', '/api/projects/open', { path: workDir });
  const { id: pHome } = await api('POST', '/api/projects/open', { path: homeDir });
  await api('POST', `/api/p/${pWork}/account`, { configDir: ACC_WORK });
  await api('POST', `/api/p/${pHome}/account`, { configDir: ACC_HOME });
  const exportOf = (id) => api('POST', `/api/p/${id}/render`, { sequenceId: 's1', quality: 'draft', wait: true });

  // nobody has clicked in an editor window: away
  let job = (await exportOf(pWork)).job;
  ok(job?.status === 'done', `an export of the work project (${job?.status} ${job?.error || ''})`);
  let m = await until(async () => (await msgs(wAuth)).find((x) => x.kind === 'done'));
  ok(m && m.title === 'Export finished: Main (draft)' && m.project === 'Phone work project' && /^Took \d+ s · /.test(m.body), `…the work phone gets "Export finished" (${m?.title} · ${m?.body})`);
  ok(!(await msgs(hAuth)).some((x) => x.kind === 'done'), "…the personal phone doesn't");
  const jobHome = (await exportOf(pHome)).job;
  const homeMsgs = await until(async () => { const l = await msgs(hAuth); return l.some((x) => x.kind === 'done' && x.project === 'Phone personal project') && l; });
  ok(!!homeMsgs, `the personal project goes to the personal phone (${jobHome?.status} ${jobHome?.error || ''} ${JSON.stringify((homeMsgs || await msgs(hAuth)).map((x) => x.title))})`);

  // at the computer: a click in an editor window → nothing goes while "Only while I'm away"
  const sock = new WebSocket(`ws://127.0.0.1:${PORT}/ws`);
  await new Promise((r, j) => { sock.once('open', r); sock.once('error', j); });
  sock.send(JSON.stringify({ type: 'activity', input: true }));
  await sleep(300);
  const before = (await msgs(wAuth)).length;
  await exportOf(pWork);
  await sleep(1500);
  ok((await msgs(wAuth)).length === before, 'while you work in Jimmy, an export sends nothing');
  await api('PUT', '/api/phone', { when: 'always' });
  await exportOf(pWork);
  ok(await until(async () => (await msgs(wAuth)).length === before + 1), '"Always": it does');
  await api('PUT', '/api/phone', { events: { exports: false } });
  await exportOf(pWork);
  await sleep(1500);
  ok((await msgs(wAuth)).length === before + 1, 'exports switched off: nothing');
  await api('PUT', '/api/phone', { events: { exports: true } });

  // Claude (the stand-in): a reply that ended, a permission, a question
  const n0 = (await msgs(wAuth)).length;
  await api('POST', `/api/p/${pWork}/chat/start`, { mode: 'new' });
  await sleep(800);
  await api('POST', `/api/p/${pWork}/chat/send`, { text: 'hello there' });
  await sleep(2000);
  ok((await msgs(wAuth)).length === n0, '"Always": a reply under a minute sends nothing');
  await api('PUT', '/api/phone', { when: 'away', awayMin: 1 });
  sock.close();
  // away: the last click was a moment ago, so wait out the minute
  console.log('  (waiting a minute to be away)');
  await sleep(61000);
  await api('POST', `/api/p/${pWork}/chat/send`, { text: 'hello again' });
  m = await until(async () => (await msgs(wAuth)).find((x) => x.kind === 'chat'));
  ok(m && /^Claude finished: hello there/.test(m.title) && m.body === 'Hello.', `away: Claude finished, with its reply (${m?.title} · ${m?.body})`);
  await api('POST', `/api/p/${pWork}/chat/send`, { text: 'ask permission please' });
  m = await until(async () => (await msgs(wAuth)).find((x) => x.kind === 'ask'));
  ok(m && /^Claude needs you: /.test(m.title) && m.body === 'Wants to run: vedit render --final', `Claude needs you: the permission it asks for (${m?.body})`);
  await api('POST', `/api/p/${pWork}/chat/stop`);
  await sleep(500);
  await api('POST', `/api/p/${pWork}/chat/start`, { mode: 'new' });
  await sleep(800);
  await api('POST', `/api/p/${pWork}/chat/send`, { text: 'a question for you' });
  m = await until(async () => (await msgs(wAuth)).filter((x) => x.kind === 'ask')[1]);
  ok(m && m.body === 'Which take should open the reel?', `…and the question it asks (${m?.body})`);
  await api('POST', `/api/p/${pWork}/chat/stop`);
  ok(!(await msgs(hAuth)).some((x) => x.kind === 'chat' || x.kind === 'ask'), "the work project's chat never reaches the personal phone");

  // the relay can't be reached: messages wait and go when it can
  await relay.pause();
  await exportOf(pWork);
  st = await until(async () => { const s = await api('GET', '/api/phone'); return s.queued === 1 && s; });
  ok(st?.queued === 1, 'relay offline: the message waits in the outbox');
  const offErr = st?.accounts.find((a) => a.key === ACC_WORK.toLowerCase())?.error;
  ok(/Can't reach the relay/.test(offErr || ''), `…and Settings › Phone says the relay can't be reached (${offErr})`);
  await relay.resume();
  const doneBefore = (await msgs(wAuth)).filter((x) => x.kind === 'done').length;
  const t0 = Date.now();
  st = await until(async () => { const s = await api('GET', '/api/phone'); return s.queued === 0 && s; }, 70000);
  ok(st?.queued === 0 && (await msgs(wAuth)).filter((x) => x.kind === 'done').length === doneBefore + 1, `back online: it goes by itself (after ${Math.round((Date.now() - t0) / 1000)} s)`);

  // ------------------------------------------------------------------ the phone app (headless Chrome/Edge)
  console.log('phone app');
  browser = await launchBrowser({ name: 'phone' });
  const page = await browser.newPage();
  const code = (await api('POST', '/api/phone/pair', { account: ACC_WORK })).code;
  await page.go(`${relay.url}/?pair=${code}`);
  ok(await page.until('document.querySelector(".status") && /Jimmy/.test(document.querySelector(".status").textContent)'), 'a pairing link pairs the phone app by itself');
  ok(await page.until('[...document.querySelectorAll(".msg .title")].some((e) => e.textContent === "Export finished: Main (draft)")'), "…and shows the account's messages");
  ok(await page.eval('location.search === ""'), '…the code is taken off the address');
  ok(await page.eval('!!document.querySelector("[data-act=notif]")'), '"Turn on notifications" is offered');
  // a push wakes the service worker, which fetches the new message and shows it
  await page.send('ServiceWorker.enable');
  const reg = await until(async () => page.events.find((e) => e.method === 'ServiceWorker.workerRegistrationUpdated' && e.params.registrations.some((r) => !r.isDeleted))?.params.registrations.find((r) => !r.isDeleted), 10000);
  await browser.send('Browser.grantPermissions', { origin: relay.url, permissions: ['notifications'] });
  await page.until('navigator.serviceWorker.controller !== null || true');
  await api('POST', '/api/phone/test', { account: ACC_WORK });
  await page.send('ServiceWorker.deliverPushMessage', { origin: `${relay.url}/`, registrationId: reg.registrationId, data: '' });
  const shown = await page.until('navigator.serviceWorker.ready.then((r) => r.getNotifications()).then((n) => n.map((x) => x.title).join("|"))', 10000);
  ok(/Test message from Jimmy/.test(shown || ''), `a push shows the new message as a notification (${shown})`);
  ok(await page.until('[...document.querySelectorAll(".msg .title")].filter((e) => e.textContent === "Test message from Jimmy").length >= 2', 20000), '…and the list picks it up');
  // iPhone in Safari: add to the Home Screen first
  const ios = await browser.newPage();
  await ios.send('Emulation.setUserAgentOverride', { userAgent: 'Mozilla/5.0 (iPhone; CPU iPhone OS 18_1 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/18.1 Mobile/15E148 Safari/604.1' });
  const code2 = (await api('POST', '/api/phone/pair', { account: ACC_HOME })).code;
  await ios.go(`${relay.url}/?pair=${code2}`);
  ok(await ios.until('/Add Jimmy to your Home Screen/.test(document.body.textContent)'), 'iPhone in Safari: asks to add Jimmy to the Home Screen first');
  ok(await ios.eval(`document.getElementById("manifest").getAttribute("href") === "/manifest.webmanifest?pair=${code2}"`), '…whose app then opens with the code');
  // unpair from the phone
  await page.send('Page.enable');
  page.events.length = 0;
  await page.eval('document.querySelector("[data-act=menu]").click()');
  const confirmSeen = page.until('true').then(async () => {
    const d = await until(async () => page.events.find((e) => e.method === 'Page.javascriptDialogOpening'), 5000);
    if (d) await page.send('Page.handleJavaScriptDialog', { accept: true });
    return !!d;
  });
  page.eval('document.querySelector("[data-act=unpair]").click()').catch(() => {});
  ok(await confirmSeen, 'Remove this phone asks first');
  ok(await page.until('/Pair this phone with Jimmy/.test(document.body.textContent)'), '…then the app is back to pairing');
  const phonesNow = (await api('POST', '/api/phone/phones', { account: ACC_WORK })).phones;
  ok(!phonesNow.some((p) => p.name === 'Browser'), '…and Jimmy no longer lists it');
} catch (err) {
  console.error(err);
  failed++;
} finally {
  await browser?.close().catch(() => {});
  await srv.stop?.();
  await relay.stop();
}
console.log(failed ? `\n${failed} check(s) failed` : '\nall checks passed');
process.exit(failed ? 1 : 0);
