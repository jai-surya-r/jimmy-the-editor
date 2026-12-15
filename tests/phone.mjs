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
    sequences: [{ id: 's1', name: 'Main', width: 320, height: 180, fps: 25, background: '#000000', tracks: [{ id: 'v1', kind: 'video' }], clips: [{ id: 'c1', type: 'video', track: 'v1', media: 'm1', start: 0, duration: 1, in: 0 }], markers: [{ id: 'mk1', t: 0.4, label: 'Logo in' }] }] }, null, 2));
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
const relay = await startRelay({ onlineS: 12 }); // "offline" after 12 s without a word from Jimmy (150 s for real)
const R = (u, { method = 'GET', body, auth, setup } = {}) => fetch(relay.url + u, { method, headers: { 'content-type': 'application/json', ...(auth ? { authorization: `Bearer ${auth}` } : {}), ...(setup ? { 'x-setup-key': setup } : {}) }, body: body ? JSON.stringify(body) : undefined })
  .then(async (r) => ({ status: r.status, ...(await r.json().catch(() => ({}))) }));
const srv = await startServer({ env: { [pathKey]: `${BIN}${path.delimiter}${process.env[pathKey]}`, JIMMY_PHONE_STANDBY_MS: '2000' } });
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
  await R('/api/desk/hello', { method: 'POST', auth: deskA, body: { standby: true } }); // (a desk that then goes quiet: see "laptop off")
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
  await api('PUT', '/api/phone', { relay: `${relay.url}/`, setupKey: relay.setupKey, phoneOn: false, events: { exports: true, chatDone: true, ask: true } });
  let st = await api('GET', '/api/phone');
  ok(st.relay === relay.url && st.hasSetupKey && !('setupKey' in st), 'relay saved (the setup key is never sent back to the page)');
  ok(st.remote === false && st.ready === false, 'remote control is off to begin with');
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
  const box = async (auth) => R('/api/phone/messages?after=0', { auth });
  const msgs = async (auth) => (await box(auth)).messages || [];
  ok((await msgs(wAuth)).some((m) => m.kind === 'test'), '…and the test message is in its list');

  const { id: pWork } = await api('POST', '/api/projects/open', { path: workDir });
  const { id: pHome } = await api('POST', '/api/projects/open', { path: homeDir });
  await api('POST', `/api/p/${pWork}/account`, { configDir: ACC_WORK });
  await api('POST', `/api/p/${pHome}/account`, { configDir: ACC_HOME });
  const exportOf = (id) => api('POST', `/api/p/${id}/render`, { sequenceId: 's1', quality: 'draft', wait: true });
  const command = (auth, body) => R('/api/phone/commands', { method: 'POST', auth, body });
  const cmdOf = async (auth, id) => (await box(auth)).commands?.find((c) => c.id === id);
  const settled = (auth, id) => until(async () => { const c = await cmdOf(auth, id); return c && ['done', 'failed', 'dropped'].includes(c.status) && c; }, 20000);

  // remote control off: nothing goes to the relay at all (counted in the local relay's request log)
  const deskCalls = () => (fs.readFileSync(path.join(WORK, 'relay.log'), 'utf8').match(/\[wrangler:info\] \w+ \/api\/desk/g) || []).length;
  const calls0 = deskCalls();
  const n0 = (await msgs(wAuth)).length;
  let job = (await exportOf(pWork)).job;
  ok(job?.status === 'done', `an export of the work project (${job?.status} ${job?.error || ''})`);
  await sleep(10000); // more than one command poll and the export message
  ok((await msgs(wAuth)).length === n0 && deskCalls() === calls0, `remote control off: no message, and Jimmy never calls the relay (${deskCalls() - calls0} calls)`);
  ok((await command(wAuth, { type: 'send', pid: pWork, text: 'x' })).status === 409, '…and the phone can send no commands');

  // on (the top bar button)
  const on = await api('POST', '/api/phone/remote', { on: true });
  ok(on.remote === true && on.ready === true, 'remote control on');
  ok(await until(async () => (await box(wAuth)).remote === true), '…the phone sees it on');
  job = (await exportOf(pWork)).job;
  let m = await until(async () => (await msgs(wAuth)).find((x) => x.kind === 'done'));
  ok(m && m.title === 'Export finished: Main (draft)' && m.project === 'Phone work project' && m.pid === pWork && /^Took \d+ s · /.test(m.body) && !m.read, `…the work phone gets "Export finished" (${m?.title} · ${m?.body})`);
  ok(!(await msgs(hAuth)).some((x) => x.kind === 'done'), "…the personal phone doesn't");
  const jobHome = (await exportOf(pHome)).job;
  const homeMsgs = await until(async () => { const l = await msgs(hAuth); return l.some((x) => x.kind === 'done' && x.project === 'Phone personal project') && l; });
  ok(!!homeMsgs, `the personal project goes to the personal phone (${jobHome?.status} ${jobHome?.error || ''})`);
  await R('/api/phone/read', { method: 'POST', auth: wAuth, body: { ids: [m.id] } });
  ok((await msgs(wAuth)).find((x) => x.id === m.id)?.read === true, 'Mark as read');
  await api('PUT', '/api/phone', { events: { exports: false } });
  const n1 = (await msgs(wAuth)).length;
  await exportOf(pWork);
  await sleep(1500);
  ok((await msgs(wAuth)).length === n1, 'exports switched off: nothing');
  await api('PUT', '/api/phone', { events: { exports: true } });

  // Claude (the stand-in): a reply that ended, then the phone sends it on to Claude
  await api('POST', `/api/p/${pWork}/chat/start`, { mode: 'new' });
  await sleep(800);
  await api('POST', `/api/p/${pWork}/chat/send`, { text: 'hello there' });
  m = await until(async () => (await msgs(wAuth)).find((x) => x.kind === 'chat'));
  ok(m && /^Claude finished: hello there/.test(m.title) && m.body === 'Hello.' && m.pid === pWork, `Claude finished, with its reply (${m?.title} · ${m?.body})`);
  let c = await settled(wAuth, (await command(wAuth, { type: 'send', mid: m.id, text: 'Now trim the end' })).id);
  ok(c?.status === 'done' && c.src === 'phone', `Send to Claude: Jimmy picks it up and sends it (${c?.status} ${c?.result || ''})`);
  ok((await msgs(wAuth)).find((x) => x.id === m.id)?.state === 'Sent to Claude: working on it', '…the message says so');
  const m2 = await until(async () => (await msgs(wAuth)).filter((x) => x.kind === 'chat')[1]);
  ok(m2 && m2.body === 'Hello.', `…and Claude worked on it (${m2?.title} · ${m2?.body})`);
  const d2 = m2 && (await R(`/api/phone/messages/${m2.id}`, { auth: wAuth }))?.detail;
  ok(m2 && m2.title === 'Claude finished: Now trim the end' && /\*\*You asked:\*\* Now trim the end/.test(d2 || '') && /\*\*Chat:\*\* hello there/.test(d2 || ''),
    `…its heading says what this reply was for, the chat's name below (${m2?.title})`);
  // a compact is housekeeping, not a reply: no message, and the chat's name stays what was first asked
  const nChat = (await msgs(wAuth)).filter((x) => x.kind === 'chat').length;
  await api('POST', `/api/p/${pWork}/chat/send`, { text: '/compact' });
  await until(async () => !(await api('GET', `/api/p/${pWork}/chat`)).busy);
  await sleep(2500);
  ok((await msgs(wAuth)).filter((x) => x.kind === 'chat').length === nChat, 'compacting the chat sends no "Claude finished" message');
  await api('POST', `/api/p/${pWork}/chat/send`, { text: 'one more thing' });
  const m3 = await until(async () => (await msgs(wAuth)).filter((x) => x.kind === 'chat')[nChat]);
  ok(m3 && m3.title === 'Claude finished: one more thing' && !/command-name|\/compact/.test(`${m3.title}${(await R(`/api/phone/messages/${m3.id}`, { auth: wAuth }))?.detail}`), `after a compact, no command text in the message (${m3?.title})`);
  c = await settled(wAuth, (await command(wAuth, { type: 'send', pid: pHome, text: 'not yours' })).id);
  ok(c?.status === 'failed' && /another Claude account/.test(c.result), `a project of another account can't be reached through this mailbox (${c?.result})`);

  // a permission: Allow from the phone
  await api('POST', `/api/p/${pWork}/chat/send`, { text: 'ask permission please' });
  m = await until(async () => (await msgs(wAuth)).find((x) => x.kind === 'ask'));
  ok(m && /^Claude needs you: /.test(m.title) && m.body === 'Wants to run: vedit render --final' && m.ref?.rid, `Claude needs you: the permission it asks for (${m?.body})`);
  c = await settled(wAuth, (await command(wAuth, { type: 'allow', mid: m.id })).id);
  ok(c?.status === 'done' && (await msgs(wAuth)).find((x) => x.id === m.id)?.state === 'Allowed', `Allow from the phone answers it (${c?.status} ${c?.result})`);
  ok((await command(wAuth, { type: 'deny', mid: m.id })).status === 409, '…and it can only be answered once');
  await sleep(1500);
  await api('POST', `/api/p/${pWork}/chat/stop`);
  await sleep(500);
  // a question: answered with one of its options
  await api('POST', `/api/p/${pWork}/chat/start`, { mode: 'new' });
  await sleep(800);
  await api('POST', `/api/p/${pWork}/chat/send`, { text: 'a question for you' });
  m = await until(async () => (await msgs(wAuth)).filter((x) => x.kind === 'ask')[1]);
  ok(m && m.body === 'Which take should open the reel?' && m.ref?.options?.length > 0, `…and the question it asks, with its options (${m?.body} · ${m?.ref?.options})`);
  c = await settled(wAuth, (await command(wAuth, { type: 'answer', mid: m.id, text: m.ref?.options?.[0] })).id);
  ok(c?.status === 'done' && /^Answered: /.test((await msgs(wAuth)).find((x) => x.id === m.id)?.state || ''), `an answer from the phone (${c?.result})`);
  await api('POST', `/api/p/${pWork}/chat/stop`);
  ok(!(await msgs(hAuth)).some((x) => x.kind === 'chat' || x.kind === 'ask'), "the work project's chat never reaches the personal phone");

  // Claude Duet: the relay as a custom connector (MCP over HTTP)
  const con = await api('POST', '/api/phone/connector', { account: ACC_WORK });
  ok(con.url === `${relay.url}/mcp` && /^Bearer [a-f0-9]+\.[a-f0-9]{64}$/.test(con.header), 'Connect Claude Duet: a URL and an Authorization header');
  const rpc = (method, params, header = con.header, url = con.url) => fetch(url, { method: 'POST', headers: { 'content-type': 'application/json', accept: 'application/json, text/event-stream', ...(header ? { authorization: header } : {}) }, body: JSON.stringify({ jsonrpc: '2.0', id: 1, method, params }) }).then(async (r) => ({ status: r.status, ...(await r.json().catch(() => ({}))) }));
  ok((await rpc('initialize', {}, 'Bearer 00000000.0000000000000000')).status === 401, '…a wrong key is refused');
  const init = await rpc('initialize', { protocolVersion: '2025-06-18', capabilities: {}, clientInfo: { name: 'test', version: '1' } });
  ok(init.result?.serverInfo?.name === 'jimmy' && init.result.protocolVersion === '2025-06-18' && init.result.capabilities?.tools, 'MCP initialize');
  const tools = (await rpc('tools/list', {})).result?.tools?.map((t) => t.name) || [];
  ok(['jimmy_status', 'jimmy_messages', 'jimmy_tell_claude', 'jimmy_answer', 'jimmy_mark_read'].every((n) => tools.includes(n)), `MCP tools (${tools.join(', ')})`);
  const txt = (r) => r.result?.content?.[0]?.text || r.error?.message || '';
  const status = txt(await rpc('tools/call', { name: 'jimmy_status', arguments: {} }));
  ok(/Remote control: on/.test(status) && /Phone work project/.test(status) && !/Phone personal project/.test(status), `jimmy_status: on, with this account's projects only (${status.replace(/\n/g, ' | ')})`);
  ok((await rpc('initialize', {}, null, con.urlWithKey)).result?.serverInfo, '…the URL with the key works too');
  const all = txt(await rpc('tools/call', { name: 'jimmy_messages', arguments: { unread_only: false } }));
  ok(/Export finished: Main \(draft\)/.test(all) && /Claude needs you/.test(all), 'jimmy_messages lists the messages');
  const nope = await rpc('tools/call', { name: 'jimmy_tell_claude', arguments: { project: 'Phone personal project', instruction: 'x' } });
  ok(nope.result?.isError && /No project called/.test(txt(nope)), "jimmy_tell_claude can't name another account's project");
  const chatsBefore = (await msgs(wAuth)).filter((x) => x.kind === 'chat').length;
  const told = txt(await rpc('tools/call', { name: 'jimmy_tell_claude', arguments: { project: 'work project', instruction: 'Hello from Duet' } }));
  const duetCmd = Number(/command #(\d+)/.exec(told)?.[1]);
  c = await settled(wAuth, duetCmd);
  ok(c?.status === 'done' && c.src === 'duet', `jimmy_tell_claude: Claude in Jimmy gets it (${told.slice(0, 60)}… ${c?.status} ${c?.result || ''})`);
  ok(await until(async () => (await msgs(wAuth)).filter((x) => x.kind === 'chat').length > chatsBefore, 15000), '…and its reply comes back as a message');
  await api('POST', `/api/p/${pWork}/chat/stop`);

  // one connector for every account: each task goes to the account of the project it names
  const hub = await api('POST', '/api/phone/connector', { all: true });
  ok(/^Bearer [a-f0-9]+\.[a-f0-9]{64}$/.test(hub.header) && hub.header !== con.header && hub.accounts?.includes('work') && hub.accounts?.includes('personal'), `Connect Claude Duet (every account): one key (${hub.accounts})`);
  ok((await api('GET', '/api/phone')).duetAll === true, '…Settings › Phone shows it connected');
  const hrpc = (method, params) => rpc(method, params, hub.header);
  const hstatus = txt(await hrpc('tools/call', { name: 'jimmy_status', arguments: {} }));
  ok(/Account: work/.test(hstatus) && /Account: personal/.test(hstatus) && /Phone work project/.test(hstatus) && /Phone personal project/.test(hstatus), 'jimmy_status: both accounts and their projects');
  const hm = txt(await hrpc('tools/call', { name: 'jimmy_messages', arguments: { unread_only: false, limit: 100 } }));
  ok(/work account/.test(hm) && /personal account/.test(hm), "jimmy_messages: both accounts' messages, each with its account");
  ok(/more than one project/.test(txt(await hrpc('tools/call', { name: 'jimmy_tell_claude', arguments: { project: 'Phone', instruction: 'x' } }))), 'a name that fits projects of both accounts is asked about');
  const homeChats = (await msgs(hAuth)).filter((x) => x.kind === 'chat').length;
  const toldHome = txt(await hrpc('tools/call', { name: 'jimmy_tell_claude', arguments: { project: 'personal project', instruction: 'Hello from Duet to the personal project' } }));
  ok(/on its "personal" Claude account/.test(toldHome), `a task for the personal project says it runs on the personal account (${toldHome.slice(0, 90)})`);
  c = await settled(hAuth, Number(/command #(\d+)/.exec(toldHome)?.[1]));
  ok(c?.status === 'done' && c.src === 'duet', `…and Jimmy runs it there (${c?.status} ${c?.result || ''})`);
  ok(await until(async () => (await msgs(hAuth)).filter((x) => x.kind === 'chat').length > homeChats, 15000), "…its reply goes to the personal account's phone");
  const workChats = (await msgs(wAuth)).filter((x) => x.kind === 'chat').length;
  const toldWork = txt(await hrpc('tools/call', { name: 'jimmy_tell_claude', arguments: { project: 'work project', instruction: 'Hello from Duet to the work project' } }));
  c = await settled(wAuth, Number(/command #(\d+)/.exec(toldWork)?.[1]));
  ok(/on its "work" Claude account/.test(toldWork) && c?.status === 'done', `the same connector gives the work project a task on the work account (${c?.status})`);
  ok(await until(async () => (await msgs(wAuth)).filter((x) => x.kind === 'chat').length > workChats, 15000), "…its reply goes to the work account's phone");
  ok(/No project called/.test(txt(await rpc('tools/call', { name: 'jimmy_tell_claude', arguments: { project: 'personal project', instruction: 'x' } }))), "the work account's own connector still reaches only the work projects");
  await api('POST', `/api/p/${pWork}/chat/stop`);
  await api('POST', `/api/p/${pHome}/chat/stop`);
  const hub2 = await api('POST', '/api/phone/connector', { all: true, fresh: true });
  ok(hub2.header !== hub.header && (await hrpc('initialize', {})).status === 401 && (await rpc('initialize', {}, hub2.header)).result, 'New key: the old one stops working');
  await api('POST', '/api/phone/connector/remove', { all: true });
  ok((await rpc('initialize', {}, hub2.header)).status === 401 && (await api('GET', '/api/phone')).duetAll === false, 'Disconnect');

  // Claude Duet works on a project: details, frames, the Review tab, exports with a share link, the phone's notes
  console.log('Claude Duet: projects, frames, review, exports');
  const call = async (name, args = {}) => (await rpc('tools/call', { name, arguments: args })).result || {};
  const callTxt = async (name, args) => (await call(name, args)).content?.[0]?.text || '';
  const tools2 = (await rpc('tools/list', {})).result?.tools?.map((t) => t.name) || [];
  ok(['jimmy_project', 'jimmy_frames', 'jimmy_review', 'jimmy_review_add', 'jimmy_review_reply', 'jimmy_export', 'jimmy_job', 'jimmy_activity', 'jimmy_notes', 'jimmy_notify_phone', 'jimmy_result'].every((n) => tools2.includes(n)), 'the new tools are listed');
  const pinfo = await callTxt('jimmy_project', { project: 'work project' });
  ok(/Sequence "Main"/.test(pinfo) && /00:00:01:00/.test(pinfo) && /320×180, 25 fps/.test(pinfo) && /Clips: 1/.test(pinfo) && /00:00:00:10 "Logo in"/.test(pinfo) && /Review:/.test(pinfo), `jimmy_project: duration, size, clips, markers, review (${pinfo.split('\n').slice(2, 6).join(' | ')})`);
  const fr = await call('jimmy_frames', { project: 'work project', times: [0.2, '00:00:00:20'], size: 320 });
  const imgs = (fr.content || []).filter((x) => x.type === 'image');
  ok(imgs.length === 2 && imgs.every((x) => x.mimeType === 'image/jpeg' && x.data.startsWith('/9j/')) && (fr.content || []).some((x) => /at 00:00:00:20/.test(x.text || '')), `jimmy_frames: JPEG frames Claude can look at (${imgs.length}, ${imgs[0]?.data.length} chars)`);
  const rv = await callTxt('jimmy_review', { project: 'work project' });
  ok(/v\d+ of "Main"/.test(rv), `jimmy_review: the versions (${rv.split('\n')[0]})`);
  const add = await callTxt('jimmy_review_add', { project: 'work project', comments: [{ time: 0.5, text: 'Logo too small', author: 'Client', source_id: 'fio-1' }, { time: '00:00:00:05', end: 0.6, text: 'Warmer grade here', source_id: 'fio-2' }] });
  ok(/2 comments added/.test(add), `jimmy_review_add: comments from Frame.io go into the Review tab (${add})`);
  const add2 = await callTxt('jimmy_review_add', { project: 'work project', comments: [{ time: 0.5, text: 'Logo too small', source_id: 'fio-1' }, { time: 0.8, text: 'New one', source_id: 'fio-3' }] });
  ok(/^1 comment added.*1 already there/.test(add2), `…run again, only the new one is added (${add2})`);
  let snap = await api('GET', `/api/p/${pWork}`);
  const cm = snap.reviews?.comments?.find((x) => x.source === 'fio-1');
  ok(cm && cm.author === 'Client' && cm.t === 0.5 && snap.reviews.comments.find((x) => x.source === 'fio-2')?.tEnd === 0.6, "…they are in Jimmy's Review tab, with author, time and range");
  ok(/Logo too small/.test(await callTxt('jimmy_review', { project: 'work project', open_only: true })), '…and jimmy_review lists them');
  const rep1 = await callTxt('jimmy_review_reply', { project: 'work project', comment_id: cm?.id, text: 'Made it bigger', resolve: true });
  snap = await api('GET', `/api/p/${pWork}`);
  const cm2 = snap.reviews?.comments?.find((x) => x.id === cm?.id);
  ok(/Replied, marked resolved/.test(rep1) && cm2?.resolved === true && cm2.replies?.[0]?.text === 'Made it bigger', `jimmy_review_reply: a reply and resolved (${rep1})`);
  const revMsg = (await msgs(wAuth)).find((x) => x.cat === 'review' && /review comment/.test(x.title));
  ok(revMsg && revMsg.more === true, `the phone hears about the comments under Reviews (${revMsg?.title})`);
  const ex = await callTxt('jimmy_export', { project: 'work project', quality: 'draft', share: true });
  const jobId = /job (\S+?),/.exec(ex)?.[1];
  ok(/Export started/.test(ex) && jobId, `jimmy_export: an export starts (${ex.slice(0, 80)}…)`);
  let jt = '';
  await until(async () => { jt = await callTxt('jimmy_job', { project: 'work project', job_id: jobId }); return /Share link \(until/.test(jt) || /failed/.test(jt); }, 60000);
  const shareUrl = /Share link \(until [^)]*\): (\S+)/.exec(jt)?.[1];
  ok(shareUrl && shareUrl.startsWith(`${relay.url}/f/`) && /done/.test(jt) && /Review version: v\d+/.test(jt), `jimmy_job: done, with a share link (${jt.replace(/\n/g, ' | ')})`);
  const fileM = /File: (.+?) \(in (.+)\)/.exec(jt);
  const outFile = fileM ? path.join(fileM[2], fileM[1]) : 'x';
  const local = fs.existsSync(outFile) ? fs.readFileSync(outFile) : null;
  const dl = shareUrl ? Buffer.from(await (await fetch(shareUrl)).arrayBuffer()) : null;
  ok(local && dl && dl.equals(local), `the link downloads the exported file (${dl?.length} bytes)`);
  const part = shareUrl ? await fetch(shareUrl, { headers: { range: 'bytes=10-19' } }) : null;
  ok(part?.status === 206 && part.headers.get('content-range') === `bytes 10-19/${local?.length}` && Buffer.from(await part.arrayBuffer()).equals(local.subarray(10, 20)), '…and plays in a browser (byte ranges)');
  ok((await fetch(`${relay.url}/f/${'0'.repeat(32)}/x.mp4`)).status === 404, '…a made-up link finds nothing');
  const exMsg = await until(async () => (await msgs(wAuth)).find((x) => x.cat === 'export' && x.ref?.url === shareUrl));
  ok(exMsg && /share link ready/.test(exMsg.body), `the phone gets "Export finished" under Exports, with the link (${exMsg?.body})`);
  const act = await callTxt('jimmy_activity');
  ok(/nothing running|as of/.test(act), `jimmy_activity (${act.split('\n')[0]})`);
  ok((await R('/api/phone/notes', { method: 'POST', auth: wAuth, body: { text: 'Please check the Frame.io comments tonight' } })).ok, 'the phone leaves Duet a note');
  ok(/Please check the Frame\.io comments tonight/.test(await callTxt('jimmy_notes')) && /No new notes/.test(await callTxt('jimmy_notes')), "jimmy_notes: Duet reads it (once)");
  ok(/Sent to the phone|Saved for the phone/.test(await callTxt('jimmy_notify_phone', { title: 'Comments added to v2', text: 'Added 2 comments from Frame.io.' })), 'jimmy_notify_phone');
  ok((await msgs(wAuth)).some((x) => x.kind === 'duet' && x.cat === 'duet' && x.title === 'Comments added to v2'), '…the phone has it under Duet');
  // messages: short on the list, the whole text when opened
  const chatMsg = (await msgs(wAuth)).filter((x) => x.kind === 'chat').pop();
  const det = chatMsg && await R(`/api/phone/messages/${chatMsg.id}`, { auth: wAuth });
  ok(chatMsg && chatMsg.cat === 'claude' && chatMsg.more === true && !('detail' in chatMsg) && /\*\*You asked:\*\* Hello from Duet/.test(det?.detail || '') && /\*\*Took:\*\*/.test(det.detail), `a finished task: a short line, and the whole story when opened (${(det?.detail || '').replace(/\n+/g, ' | ').slice(0, 120)})`);
  ok((await R(`/api/phone/messages/${chatMsg?.id}`, { auth: hAuth })).status === 404, "…another account's phone can't open it");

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

  // "Turn off" from the phone; then off means off
  c = await settled(wAuth, (await command(wAuth, { type: 'remote-off' })).id);
  ok(c?.status === 'done' && (await api('GET', '/api/phone/remote')).remote === false && (await box(wAuth)).remote === false, `the phone can turn remote control off (${c?.status})`);
  await sleep(1000);
  const calls1 = deskCalls();
  const n2 = (await msgs(wAuth)).length;
  await exportOf(pWork);
  await sleep(10000);
  ok((await msgs(wAuth)).length === n2 && deskCalls() === calls1, `…after which Jimmy sends nothing and asks nothing (${deskCalls() - calls1} calls)`);
  ok(txt(await rpc('tools/call', { name: 'jimmy_tell_claude', arguments: { project: 'work project', instruction: 'x' } })).match(/Remote control is off/), "…and Claude Duet can't send it work");
  let onCmd = await command(wAuth, { type: 'remote-on' });
  ok(onCmd.status === 409 && /switched off in Jimmy/.test(onCmd.error), `"Turn on" from the phone is refused while Jimmy doesn't allow it (${onCmd.error})`);

  // turning it on from the phone: Jimmy asks now and then while off (and only that), and turns on when asked
  await api('PUT', '/api/phone', { phoneOn: true });
  ok((await api('GET', '/api/phone')).phoneOn === true, 'Settings › Phone: "the phone can turn it on"');
  await sleep(1500);
  const callsS = deskCalls();
  const logS = fs.readFileSync(path.join(WORK, 'relay.log'), 'utf8').length;
  const n3 = (await msgs(wAuth)).length;
  await exportOf(pWork);
  await sleep(5000);
  const standbyCalls = fs.readFileSync(path.join(WORK, 'relay.log'), 'utf8').slice(logS).match(/\[wrangler:info\] \w+ \/api\/desk\S*/g) || [];
  ok(standbyCalls.length > 0 && standbyCalls.every((x) => / \/api\/desk\/poll$/.test(x)) && (await msgs(wAuth)).length === n3, `while off it only asks whether to turn on, and sends nothing (${deskCalls() - callsS} asks)`);
  const viewOff = await box(wAuth);
  ok(viewOff.remote === false && viewOff.standby === true && viewOff.online === true && !viewOff.activity, 'the phone sees: off, can be turned on, laptop online, no activity');
  onCmd = await settled(wAuth, (await command(wAuth, { type: 'remote-on' })).id);
  ok(onCmd?.status === 'done' && (await api('GET', '/api/phone/remote')).remote === true && (await box(wAuth)).remote === true, `the phone turns remote control on (${onCmd?.status} ${onCmd?.result})`);
  ok((await command(wAuth, { type: 'remote-on' })).already === true, '…once (already on)');
  c = await settled(wAuth, (await command(wAuth, { type: 'remote-off' })).id);
  await sleep(500);
  // a laptop that is off: the relay hasn't heard from it (mailbox A has had no Jimmy since the start)
  const offline = await R('/api/phone/commands', { method: 'POST', auth: phoneA, body: { type: 'remote-on' } });
  ok(offline.status === 503 && /laptop looks off or offline/.test(offline.error) && (await R('/api/phone/messages', { auth: phoneA })).online === false, `laptop off: "Turn on" says so (${offline.error})`);
  ok((await R('/api/phone/commands', { method: 'POST', auth: phoneA, body: { type: 'send', pid: 'x', text: 'y' } })).status === 503, '…and so does anything else sent to it');

  // on by itself while away, off again at the next click
  await api('PUT', '/api/phone', { autoAway: true, awayMin: 1 });
  const sock = new WebSocket(`ws://127.0.0.1:${PORT}/ws`);
  await new Promise((r, j) => { sock.once('open', r); sock.once('error', j); });
  sock.send(JSON.stringify({ type: 'activity', input: true }));
  await sleep(1000);
  ok((await api('GET', '/api/phone/remote')).remote === false, 'auto: still off while you work in Jimmy');
  console.log('  (waiting a minute to be away)');
  const autoOn = await until(async () => { const r = await api('GET', '/api/phone/remote'); return r.remote && r; }, 90000);
  ok(autoOn?.remote && autoOn.auto, 'away a minute: it turns itself on');
  sock.send(JSON.stringify({ type: 'activity', input: true }));
  ok(await until(async () => (await api('GET', '/api/phone/remote')).remote === false, 25000), '…and off again when you are back');
  sock.close();
  await api('PUT', '/api/phone', { autoAway: false });
  await api('POST', '/api/phone/remote', { on: true });

  // ------------------------------------------------------------------ the phone app (headless Chrome/Edge)
  console.log('phone app');
  browser = await launchBrowser({ name: 'phone' });
  const page = await browser.newPage();
  const code = (await api('POST', '/api/phone/pair', { account: ACC_WORK })).code;
  await page.go(`${relay.url}/?pair=${code}`);
  ok(await page.until('document.querySelector(".status") && /Remote control is on/.test(document.querySelector(".status").textContent)'), 'a pairing link pairs the phone app by itself (remote control shows as on)');
  const tab = (id) => page.eval(`document.querySelector('[data-tab=${id}]').click(); true`);
  ok(await page.until('[...document.querySelectorAll(".sections .tab")].map((e) => e.textContent.replace(/ \\d+$/, "")).join("|") === "Needs you|Updates|Reviews|Exports|Activity|Chat|Duet"'), 'the app has its sections: Needs you, Updates, Reviews, Exports, Activity, Chat, Duet');
  await tab('exports');
  ok(await page.until('[...document.querySelectorAll(".msg .title")].some((e) => e.textContent === "Export finished: Main (draft)")'), "…Exports shows the account's exports");
  ok(await page.eval('[...document.querySelectorAll(".msg a.chip")].some((a) => a.textContent === "Open" && a.href.includes("/f/")) && !![...document.querySelectorAll("[data-act=copy]")].length'), '…a shared export has Open and Copy link');
  await tab('reviews');
  ok(await page.until('[...document.querySelectorAll(".msg .title")].some((e) => /review comments added to v\\d/.test(e.textContent))'), '…Reviews shows the comments added from Frame.io');
  ok(await page.eval('location.search === ""'), '…the code is taken off the address');
  ok(await page.eval('!!document.querySelector("[data-act=notif]")'), '"Turn on notifications" is offered');
  // a push wakes the service worker, which fetches the new message and shows it
  await page.send('ServiceWorker.enable');
  const reg = await until(async () => page.events.find((e) => e.method === 'ServiceWorker.workerRegistrationUpdated' && e.params.registrations.some((r) => !r.isDeleted))?.params.registrations.find((r) => !r.isDeleted), 10000);
  await browser.send('Browser.grantPermissions', { origin: relay.url, permissions: ['notifications'] });
  await page.until('navigator.serviceWorker.controller !== null || true');
  await tab('updates');
  await api('POST', '/api/phone/test', { account: ACC_WORK });
  await page.send('ServiceWorker.deliverPushMessage', { origin: `${relay.url}/`, registrationId: reg.registrationId, data: '' });
  const shown = await page.until('navigator.serviceWorker.ready.then((r) => r.getNotifications()).then((n) => n.map((x) => x.title).join("|"))', 10000);
  ok(/Test message from Jimmy/.test(shown || ''), `a push shows the new message as a notification (${shown})`);
  ok(await page.until('[...document.querySelectorAll(".msg .title")].filter((e) => e.textContent === "Test message from Jimmy").length >= 2', 3000), '…and the open app shows it at once');
  // the buttons under a message: Mark as read, and Send to Claude (with what to do)
  const unreadBtns = await page.eval('document.querySelectorAll(".msg.new [data-act=read]").length');
  await page.eval('document.querySelector(".msg.new [data-act=read]").click()');
  ok(unreadBtns > 0 && await page.until(`document.querySelectorAll(".msg.new [data-act=read]").length === ${unreadBtns - 1}`), 'Mark as read');
  // a finished task: a short line; tapped, the whole reply with what was asked and how long it took
  await page.eval('[...document.querySelectorAll(".msg .title[data-act=open]")].find((e) => /^Claude finished/.test(e.textContent)).click()');
  ok(await page.until('!!document.querySelector(".detail .prose") && /You asked:/.test(document.querySelector(".detail .prose").textContent) && /Took:/.test(document.querySelector(".detail .prose").textContent)'), 'tapping a message shows all of it (the task, the reply, how long it took)');
  await page.eval('document.querySelector("[data-act=close]").click()');
  await tab('exports');
  await page.until('!!document.querySelector(".msg [data-act=compose]")');
  ok(await page.eval('document.querySelector(".msg [data-act=compose]").textContent === "Send to Claude to do it…"'), 'the button says "Send to Claude to do it…"');
  await page.eval('[...document.querySelectorAll(".msg")].find((e) => /Export finished/.test(e.textContent)).querySelector("[data-act=compose]").click()');
  await page.until('!!document.getElementById("draft")');
  await page.eval('document.getElementById("draft").value = "Make a final export"; document.querySelector("form.compose button.primary").click(); true');
  ok(await page.until('/Sent to Claude: it’s working on it/.test(document.querySelector(".toast")?.textContent || "")'), 'Send to Claude from the app ("Sent to Claude: it’s working on it")');
  const pc = await until(async () => { const l = (await box(wAuth)).commands || []; const x = l.find((y) => y.text === 'Make a final export'); return x && ['done', 'failed'].includes(x.status) && x; }, 20000);
  ok(pc?.status === 'done', `…Jimmy gets it (${pc?.status} ${pc?.result || ''})`);
  await api('POST', `/api/p/${pWork}/chat/stop`);
  await sleep(500);
  // Chat: a project's details and frames, and a task for its Claude
  await tab('chat');
  await page.until('!!document.getElementById("chat-pid")');
  await page.eval(`(() => { const s = document.getElementById("chat-pid"); s.value = "${pWork}"; s.dispatchEvent(new Event("change", { bubbles: true })); return true; })()`);
  await page.eval('document.querySelector("[data-act=q-info]").click(); true');
  ok(await page.until('[...document.querySelectorAll(".convo .bubble .prose")].some((e) => /Sequence "Main"/.test(e.textContent))', 20000), 'Chat › Details: the project details show in the chat');
  await page.eval('document.querySelector("[data-act=q-frames]").click(); true');
  const framesShown = await page.until('document.querySelectorAll(".convo .bubble img").length >= 6', 30000); // (with the 2 Duet asked for above)
  const fc = ((await box(wAuth)).commands || []).find((y) => y.type === 'frames');
  ok(framesShown, `Chat › Show frames: four frames from the timeline (${fc?.status} ${fc?.result} · ${await page.eval('document.querySelectorAll(".convo .bubble img").length')} shown)`);
  await page.eval('document.getElementById("draft").value = "Tighten the first cut"; document.querySelector("form.compose[data-act=chat] button.primary").click(); true');
  const chatCmd = await until(async () => { const x = ((await box(wAuth)).commands || []).find((y) => y.text === 'Tighten the first cut'); return x && ['done', 'failed'].includes(x.status) && x; }, 20000);
  ok(chatCmd?.status === 'done' && chatCmd.pid === pWork, `Chat: a task for the project's Claude (${chatCmd?.status} ${chatCmd?.result || ''})`);
  await api('POST', `/api/p/${pWork}/chat/stop`);
  await tab('activity');
  ok(await page.until('/Nothing running|As of|%/.test(document.querySelector("main").textContent)'), 'Activity shows what Jimmy is doing');
  // Duet: a note for Claude Duet, and what Duet sent
  await tab('duet');
  await page.until('!!document.querySelector("form.compose[data-act=note]")');
  ok(await page.eval('/Comments added to v2/.test(document.querySelector(".convo").textContent)'), 'Duet shows what Duet sent');
  await page.eval('document.getElementById("draft").value = "Upload v4 to Frame.io please"; document.querySelector("form.compose[data-act=note] button.primary").click(); true');
  ok(await page.until('[...document.querySelectorAll(".bubble.me")].some((e) => /Upload v4 to Frame\\.io please/.test(e.textContent) && /Duet reads it/.test(e.textContent))'), '…and a note left for Duet shows as waiting for Duet');
  ok(/Upload v4 to Frame\.io please/.test(txt(await rpc('tools/call', { name: 'jimmy_notes', arguments: {} }))), '…which Duet reads');
  // turned off: the phone turns it on again
  await api('POST', '/api/phone/remote', { on: false });
  await page.eval('document.querySelector("[data-act=refresh]").click(); true');
  ok(await page.until('!!document.querySelector(".status [data-act=remote-on]")'), 'remote control off: the app offers "Turn on"');
  await page.eval('document.querySelector(".status [data-act=remote-on]").click(); true');
  ok(await page.until('/Remote control is on/.test(document.querySelector(".status")?.textContent || "")', 20000) && (await api('GET', '/api/phone/remote')).remote === true, '…which turns it on in Jimmy');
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
