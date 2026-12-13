// Remote control: Jimmy and the owner's phone, through their own relay (relay/ in this repository: a Cloudflare Worker
// they put on their own account with relay/deploy.mjs). Jimmy only calls out to the relay; nothing on this computer
// is opened to the internet. The phone app (served by the relay, added to the home screen) shows the messages,
// notifies, and can send a message on to Claude, or answer what Claude asks. Claude Duet can do the same through the
// relay's connector (/mcp, one key per mailbox).
//
// Remote control is on or off (the phone button on the top bar, Settings › Phone, or the phone app). On: messages go,
// and one request every 5 s (for every account at once) picks up commands and says what Jimmy is doing (exports,
// Claude working, …, sent when it changed). Off: nothing is sent; only if "turn on from the phone" is allowed does
// Jimmy ask every 30 s whether the phone wants it on (that request carries nothing else). It can also turn itself on
// after a few minutes away from Jimmy and off at the next click or key.
//
// One mailbox per Claude account: a project's messages go to the mailbox of the account that project uses, and a
// command only reaches projects of that account.
//
//   getConfig().phone = {
//     relay: 'https://jimmy-relay.<name>.workers.dev', setupKey: '…',   (from relay/deploy.mjs)
//     remote: false, remoteAuto: false,   on, and whether it turned itself on
//     autoAway: false, awayMin: 3,        turn on by itself after awayMin minutes without a click or key in Jimmy
//     phoneOn: true,                      the phone app may turn it on (Jimmy asks every 30 s while it is off)
//     events: { exports, chatDone, ask }, which kinds of message are sent
//     boxes: { [account key]: { mailbox, key, label, connector } },
//     duetAll: '<hub id>.<hub key>',     one Claude Duet connector for every account (each task goes to the account
//                                        of the project it names)
//   }
// Messages wait in data/phone-outbox.json while the relay can't be reached (and are dropped when remote control is
// turned off).
import os from 'node:os';
import path from 'node:path';
import qrcode from 'qrcode-generator';
import { getConfig, updateConfig } from './config.js';
import { DATA_DIR, readJsonSafe, writeFileAtomic } from './util.js';
import { listClaudeProfiles } from './terminals.js';

const OUTBOX_FILE = path.join(DATA_DIR, 'phone-outbox.json');
const HEARTBEAT_MS = 5 * 60 * 1000;
const POLL_MS = 5000; // commands and activity, while remote control is on (17,000 requests a day if on all day, of 100,000)
const STANDBY_MS = Number(process.env.JIMMY_PHONE_STANDBY_MS) || 30000; // while off: does the phone want it on? (2,900 a day)
const KEEP_MS = 2 * 86400000; // a message that couldn't go out for 2 days is dropped
const DEFAULTS = { relay: '', setupKey: '', remote: false, remoteAuto: false, autoAway: false, awayMin: 3, phoneOn: true, events: { exports: true, chatDone: true, ask: true }, boxes: {} };

const DEFAULT_DIR = path.join(os.homedir(), '.claude');
export const accountKey = (dir) => path.resolve(dir || DEFAULT_DIR).toLowerCase();
// ~/.claude → "Default", ~/.claude-work → "work"
export const accountLabel = (dir) => {
  const base = path.basename(dir || DEFAULT_DIR);
  return base.toLowerCase() === '.claude' ? 'Default' : base.replace(/^\.claude[-_.]?/i, '') || base;
};

const httpError = (status, message) => Object.assign(new Error(message), { status });
export function phoneConfig() {
  const c = getConfig().phone || {};
  return { ...DEFAULTS, ...c, events: { ...DEFAULTS.events, ...(c.events || {}) }, boxes: { ...(c.boxes || {}) } };
}
async function savePhone(patch) {
  await updateConfig({ phone: { ...phoneConfig(), ...patch } });
}

let hooks = {
  lastInput: () => 0, // when the last click or key reached an editor window (budget.js)
  onCommand: async () => ({ ok: false, result: 'Jimmy is not ready' }), // (command, account key) → { ok, result, state }
  projectsOf: async () => [], // account key → [{ id, name }] for the connector and the phone
  onChange: () => {}, // remote control went on or off: (state)
  activityOf: () => null, // account key → { items: [{ kind, text, detail, progress, project }] } (what Jimmy is doing)
};
const sentActivity = new Map(); // mailbox id → the activity last sent (JSON)
let standbyTimer = null;
const phones = new Map(); // account key → [{ id, name, created, lastSeen, push }] from the last hello
const errors = new Map(); // account key → the last error talking to the relay for that mailbox
let outbox = [];
let flushing = false;
let retryTimer = null;
let retryMs = 5000;
let beat = null;
let poller = null;
let polling = false;
let awayTimer = null;

export function initPhone(h = {}) {
  hooks = { ...hooks, ...h };
  outbox = (readJsonSafe(OUTBOX_FILE, []) || []).filter((m) => Date.now() - m.at < KEEP_MS);
  const c = phoneConfig();
  // turned on by itself before Jimmy closed: off again (nobody is away from a Jimmy that just started)
  if (c.remote && c.remoteAuto) savePhone({ remote: false, remoteAuto: false }).then(() => syncStandby()).catch(() => {});
  else if (c.remote) startRemote();
  else syncStandby();
  if (!c.remote || c.remoteAuto) outbox = [];
  clearInterval(awayTimer);
  awayTimer = setInterval(checkAway, 15000);
  awayTimer.unref?.();
}

const saveOutbox = () => writeFileAtomic(OUTBOX_FILE, JSON.stringify(outbox)).catch((err) => console.warn('[phone] outbox:', err.message));

async function relay(pathname, { method = 'GET', body, box, setupKey, base } = {}) {
  const url = String(base ?? phoneConfig().relay).trim().replace(/\/+$/, '');
  if (!/^https?:\/\/[^/]+$/i.test(url)) throw httpError(400, 'Set the relay address first (Settings › Phone)');
  const headers = { 'content-type': 'application/json' };
  if (box) headers.authorization = `Bearer ${box.mailbox}.${box.key}`;
  if (setupKey) headers['x-setup-key'] = setupKey;
  let res;
  try {
    res = await fetch(url + pathname, { method, headers, body: body ? JSON.stringify(body) : undefined, signal: AbortSignal.timeout(15000) });
  } catch (err) {
    throw Object.assign(httpError(502, `Can't reach the relay (${err.cause?.code || err.name === 'TimeoutError' ? 'no answer' : err.message})`), { offline: true });
  }
  const data = await res.json().catch(() => ({}));
  if (!res.ok) throw Object.assign(httpError(res.status === 401 || res.status === 403 ? 400 : 502, data.error || `The relay answered ${res.status}`), { relayStatus: res.status });
  return data;
}

function profiles() {
  const list = listClaudeProfiles().map((p) => p.dir);
  const out = new Map(list.map((dir) => [accountKey(dir), dir]));
  if (!out.has(accountKey(null))) out.set(accountKey(null), DEFAULT_DIR);
  return out; // key → dir
}

export const remoteState = () => { const c = phoneConfig(); return { remote: !!c.remote, auto: !!c.remoteAuto, ready: !!(c.relay && Object.keys(c.boxes).length) }; };

// for Settings › Phone
export async function phoneState({ refresh = false } = {}) {
  const c = phoneConfig();
  if (refresh && c.relay && c.remote) await heartbeat().catch(() => {});
  const accounts = [...profiles()].map(([key, dir]) => ({ key, dir, label: c.boxes[key]?.label || accountLabel(dir), paired: !!c.boxes[key], connector: !!c.boxes[key]?.connector, phones: phones.get(key) || [], error: errors.get(key) || null }));
  // a mailbox whose account folder is gone still shows (so it can be removed)
  for (const [key, b] of Object.entries(c.boxes)) if (!accounts.some((a) => a.key === key)) accounts.push({ key, dir: null, label: b.label, paired: true, connector: !!b.connector, phones: phones.get(key) || [], error: errors.get(key) || null, missing: true });
  return { relay: c.relay, hasSetupKey: !!c.setupKey, duetAll: !!c.duetAll, ...remoteState(), phoneOn: c.phoneOn, autoAway: c.autoAway, awayMin: c.awayMin, events: c.events, accounts, queued: outbox.length };
}

export async function setPhone(body = {}) {
  const c = phoneConfig();
  const patch = {};
  if (typeof body.relay === 'string') {
    const relayUrl = body.relay.trim().replace(/\/+$/, '');
    if (relayUrl && !/^https?:\/\/[^/\s]+$/i.test(relayUrl)) throw httpError(400, 'The relay address looks like https://jimmy-relay.<your name>.workers.dev');
    if (relayUrl !== c.relay) { patch.relay = relayUrl; patch.boxes = {}; patch.duetAll = ''; phones.clear(); errors.clear(); } // another relay: its mailboxes are new
  }
  if (typeof body.setupKey === 'string' && body.setupKey.trim()) patch.setupKey = body.setupKey.trim();
  if (typeof body.autoAway === 'boolean') patch.autoAway = body.autoAway;
  if (typeof body.phoneOn === 'boolean') patch.phoneOn = body.phoneOn;
  if (Number(body.awayMin) > 0) patch.awayMin = Math.min(120, Math.round(Number(body.awayMin)));
  if (body.events && typeof body.events === 'object') patch.events = { ...c.events, ...Object.fromEntries(Object.entries(body.events).filter(([k]) => k in DEFAULTS.events).map(([k, v]) => [k, !!v])) };
  await savePhone(patch);
  if (typeof body.remote === 'boolean') await setRemote(body.remote);
  if ('phoneOn' in patch) {
    syncStandby();
    // the relay learns at once whether the phone may turn it on (it says why not, if not)
    await Promise.all(Object.values(phoneConfig().boxes).map((box) => relay('/api/desk/hello', { method: 'POST', box, body: { standby: patch.phoneOn } }).catch(() => {})));
  }
  return phoneState();
}

// Remote control on or off. Turning it off tells each mailbox once (the phone then shows it as off) and then nothing
// more goes to the relay.
export async function setRemote(on, { auto = false } = {}) {
  const c = phoneConfig();
  if (on && !c.relay) throw httpError(400, 'Set up the relay first (Settings › Phone)');
  if (!!c.remote === !!on && (!on || !!c.remoteAuto === auto)) return remoteState();
  await savePhone({ remote: !!on, remoteAuto: !!on && auto });
  if (on) startRemote();
  else {
    stopRemote();
    outbox = [];
    saveOutbox();
    sentActivity.clear();
    await Promise.all(Object.values(c.boxes).map((box) => relay('/api/desk/hello', { method: 'POST', box, body: { remote: false, standby: !!c.phoneOn } }).catch(() => {})));
    syncStandby();
  }
  try { hooks.onChange(remoteState()); } catch { /* the editor tells the windows */ }
  return remoteState();
}

function startRemote() {
  stopRemote();
  clearInterval(standbyTimer); standbyTimer = null;
  sentActivity.clear();
  beat = setInterval(() => heartbeat().catch(() => {}), HEARTBEAT_MS);
  poller = setInterval(() => poll().catch(() => {}), POLL_MS);
  beat.unref?.(); poller.unref?.();
  heartbeat().then(() => poll()).catch(() => {});
  flush();
}
function stopRemote() {
  clearInterval(beat); clearInterval(poller); clearTimeout(retryTimer);
  beat = poller = retryTimer = null;
}
// off, and the phone may turn it on: ask every 30 s (nothing else is sent); otherwise nothing at all
function syncStandby() {
  const c = phoneConfig();
  const want = !c.remote && c.phoneOn && !!c.relay && Object.keys(c.boxes).length > 0;
  if (want && !standbyTimer) {
    standbyTimer = setInterval(() => poll().catch(() => {}), STANDBY_MS);
    standbyTimer.unref?.();
    setTimeout(() => poll().catch(() => {}), 3000).unref?.();
  } else if (!want && standbyTimer) { clearInterval(standbyTimer); standbyTimer = null; }
}

// away from Jimmy for awayMin minutes: on by itself (if asked); back (a click or key): off again
function checkAway() {
  const c = phoneConfig();
  if (!c.relay) return;
  if (!c.remote && c.autoAway && isAway()) setRemote(true, { auto: true }).catch(() => {});
  else if (c.remote && c.remoteAuto && Date.now() - (hooks.lastInput() || 0) < 20000) setRemote(false).catch(() => {});
}

// is this a Jimmy relay? (before it is saved)
export async function checkRelay(base) {
  const notRelay = () => httpError(400, "That address answers, but it isn't a Jimmy relay");
  const h = await relay('/api/health', { base }).catch((err) => { throw err.offline || err.status === 400 ? err : notRelay(); });
  if (h.app !== 'jimmy-relay') throw notRelay();
  return h;
}

async function ensureBox(dir) {
  const c = phoneConfig();
  const key = accountKey(dir);
  if (c.boxes[key]) return c.boxes[key];
  if (!c.setupKey) throw httpError(400, 'Paste the setup key first (Settings › Phone)');
  const label = accountLabel(dir);
  const r = await relay('/api/mailboxes', { method: 'POST', body: { label }, setupKey: c.setupKey });
  const box = { mailbox: r.mailbox, key: r.key, label };
  await savePhone({ boxes: { ...phoneConfig().boxes, [key]: box } });
  // a new account's mailbox joins the one-for-all Claude Duet connector
  if (c.duetAll) await relay('/api/desk/hub/link', { method: 'POST', box, body: { hub: c.duetAll } }).catch((err) => console.warn('[phone] duet:', err.message));
  return box;
}

// a one-time code (10 minutes) and its QR code, for the phone app
export async function pairPhone(dir) {
  let box = await ensureBox(dir);
  let r;
  try {
    r = await relay('/api/desk/pair', { method: 'POST', box });
  } catch (err) {
    if (err.relayStatus !== 401) throw err;
    // the mailbox is gone from the relay: make a new one
    const boxes = phoneConfig().boxes;
    delete boxes[accountKey(dir)];
    await savePhone({ boxes });
    box = await ensureBox(dir);
    r = await relay('/api/desk/pair', { method: 'POST', box });
  }
  const url = `${phoneConfig().relay}/?pair=${r.code}`;
  const qr = qrcode(0, 'M');
  qr.addData(url);
  qr.make();
  return { code: r.code, expires: r.expires, url, qr: qr.createSvgTag({ cellSize: 4, margin: 3, scalable: true }) };
}

// The Claude Duet (custom connector) address and key for this account's mailbox. `fresh`: a new key (the old one
// stops working).
export async function connectorFor(dir, { fresh = false } = {}) {
  const key = accountKey(dir);
  const box = await ensureBox(dir);
  let token = box.connector;
  if (!token || fresh) {
    token = (await relay('/api/desk/connector', { method: 'POST', box })).key;
    await savePhone({ boxes: { ...phoneConfig().boxes, [key]: { ...box, connector: token } } });
  }
  const base = phoneConfig().relay;
  // the projects the connector can name, even before remote control is first turned on
  relay('/api/desk/hello', { method: 'POST', box, body: { label: box.label, projects: await hooks.projectsOf(key).catch(() => []) } }).catch(() => {});
  return { url: `${base}/mcp`, header: `Bearer ${token}`, urlWithKey: `${base}/mcp/${token}`, label: box.label };
}

// One Claude Duet connector for every Claude account on this computer: each account gets its mailbox (made if needed)
// and all of them are linked to one key; a task Duet gives for a project goes to the mailbox of that project's
// account, so it runs on that account. `fresh`: a new key (the old one stops working).
export async function connectorAll({ fresh = false } = {}) {
  // the accounts on this computer, those a project is set to, and those that have a mailbox already
  const dirs = new Map(profiles());
  for (const dir of Object.values(getConfig().projectAccounts || {})) if (dir && !dirs.has(accountKey(dir))) dirs.set(accountKey(dir), dir);
  const boxes = [];
  for (const dir of dirs.values()) boxes.push(await ensureBox(dir));
  for (const [key, box] of Object.entries(phoneConfig().boxes)) if (!dirs.has(key)) boxes.push(box);
  let hub = phoneConfig().duetAll;
  if (hub && fresh) { await relay('/api/desk/hub', { method: 'DELETE', box: boxes[0], body: { hub } }).catch(() => {}); hub = ''; }
  if (hub) {
    // (an account added since, or a key the relay no longer knows: then a new one)
    for (const box of boxes) {
      try { await relay('/api/desk/hub/link', { method: 'POST', box, body: { hub } }); } catch (err) { if (err.relayStatus === 404) { hub = ''; break; } throw err; }
    }
  }
  if (!hub) {
    hub = (await relay('/api/desk/hub', { method: 'POST', box: boxes[0] })).key;
    for (const box of boxes.slice(1)) await relay('/api/desk/hub/link', { method: 'POST', box, body: { hub } });
    await savePhone({ duetAll: hub });
  }
  // each account's projects, so Duet can name them even before remote control is first turned on
  await Promise.all(Object.entries(phoneConfig().boxes).map(async ([key, box]) => relay('/api/desk/hello', { method: 'POST', box, body: { label: box.label, projects: await hooks.projectsOf(key).catch(() => []) } }).catch(() => {})));
  const base = phoneConfig().relay;
  return { url: `${base}/mcp`, header: `Bearer ${hub}`, urlWithKey: `${base}/mcp/${hub}`, accounts: boxes.map((b) => b.label) };
}

export async function removeConnectorAll() {
  const c = phoneConfig();
  if (!c.duetAll) return;
  const box = Object.values(c.boxes)[0];
  if (box) await relay('/api/desk/hub', { method: 'DELETE', box, body: { hub: c.duetAll } }).catch((err) => console.warn('[phone] duet:', err.message));
  await savePhone({ duetAll: '' });
}

export async function removeConnector(dir) {
  const key = accountKey(dir);
  const box = phoneConfig().boxes[key];
  if (!box?.connector) return;
  await relay('/api/desk/connector', { method: 'DELETE', box });
  const { connector, ...rest } = box;
  await savePhone({ boxes: { ...phoneConfig().boxes, [key]: rest } });
}

export async function phonesOf(dir) {
  const key = accountKey(dir);
  const box = phoneConfig().boxes[key];
  if (!box) return [];
  const r = await relay('/api/desk/hello', { method: 'POST', box, body: { label: box.label } });
  phones.set(key, r.phones);
  errors.delete(key);
  return r.phones;
}

export async function removePhone(dir, phoneId) {
  const key = accountKey(dir);
  const box = phoneConfig().boxes[key];
  if (!box) throw httpError(404, 'No phone is paired with this account');
  const r = await relay(`/api/desk/phones/${encodeURIComponent(phoneId)}`, { method: 'DELETE', box });
  phones.set(key, r.phones);
  return r.phones;
}

// forget the account's mailbox (on the relay too, when it can be reached)
export async function forgetBox(dir) {
  const key = accountKey(dir);
  const boxes = phoneConfig().boxes;
  const box = boxes[key];
  if (!box) return;
  await relay('/api/desk', { method: 'DELETE', box }).catch((err) => console.warn('[phone] forget:', err.message));
  delete boxes[key];
  phones.delete(key);
  errors.delete(key);
  outbox = outbox.filter((m) => m.box !== key);
  saveOutbox();
  await savePhone({ boxes });
}

export async function testPhone(dir) {
  const box = phoneConfig().boxes[accountKey(dir)];
  if (!box) throw httpError(400, 'Pair a phone with this account first');
  return relay('/api/desk/messages', { method: 'POST', box, body: { kind: 'test', title: 'Test message from Jimmy', body: `Messages for the "${box.label}" account come here.` } });
}

async function heartbeat() {
  const c = phoneConfig();
  if (!c.relay || !c.remote) return;
  for (const [key, box] of Object.entries(c.boxes)) {
    try {
      const projects = await hooks.projectsOf(key).catch(() => undefined);
      const r = await relay('/api/desk/hello', { method: 'POST', box, body: { label: box.label, remote: true, standby: !!c.phoneOn, projects } });
      phones.set(key, r.phones);
      errors.delete(key);
      if (outbox.length && !flushing) { retryMs = 5000; flush(); } // the relay answers again: what waited goes now
    } catch (err) { errors.set(key, err.message); }
  }
}

// One request for every account: the commands the phone (or Claude Duet) left, and what Jimmy is doing (each
// account's activity, sent when it changed). While remote control is off (standby) only a "turn on" comes back.
async function poll() {
  const c = phoneConfig();
  const mode = c.remote ? 'on' : 'standby';
  if (polling || !c.relay || (!c.remote && !c.phoneOn)) return;
  const entries = Object.entries(c.boxes);
  if (!entries.length) return;
  polling = true;
  try {
    const activity = {};
    if (mode === 'on') {
      for (const [key, box] of entries) {
        let act = null;
        try { act = hooks.activityOf(key); } catch (err) { console.warn('[phone] activity:', err.message); }
        const j = JSON.stringify(act);
        if (sentActivity.get(box.mailbox) !== j) activity[box.mailbox] = act;
      }
    }
    let r;
    try {
      r = await relay('/api/desk/poll', { method: 'POST', body: { boxes: entries.map(([, b]) => `${b.mailbox}.${b.key}`), mode, activity } });
    } catch (err) { for (const [key] of entries) errors.set(key, err.message); return; }
    for (const [id, act] of Object.entries(activity)) sentActivity.set(id, JSON.stringify(act));
    for (const [key, box] of entries) {
      const got = r.boxes?.[box.mailbox];
      if (!got || got.error) { errors.set(key, got?.error || 'No answer for this mailbox'); continue; }
      errors.delete(key);
      for (const cmd of got.commands || []) {
        let res;
        try {
          if (cmd.type === 'remote-on') res = (await setRemote(true), { ok: true, result: 'Remote control turned on' });
          else if (cmd.type === 'remote-off') res = (await setRemote(false), { ok: true, result: 'Remote control turned off' });
          else res = await hooks.onCommand(cmd, key);
        } catch (err) { res = { ok: false, result: err.message }; }
        await relay(`/api/desk/commands/${cmd.id}`, { method: 'POST', box, body: res }).catch((err) => console.warn('[phone] answer:', err.message));
        if (cmd.type === 'remote-off') return;
      }
    }
  } finally { polling = false; }
}

export const isAway = () => Date.now() - (hooks.lastInput() || 0) > phoneConfig().awayMin * 60000;

// A message for the phone paired with this account, while remote control is on and this kind is switched on.
// → true when queued
//   { account: config dir (null: the default), event: 'exports' | 'chatDone' | 'ask', kind, cat, project, pid, ref,
//     title, body (short), detail (the whole text, shown when the message is opened) }
export function phoneNotify({ account, event, kind = 'info', cat = null, project = '', pid = null, ref = null, title, body = '', detail = '' }) {
  const c = phoneConfig();
  if (!c.relay || !c.remote || !title) return false;
  if (event && c.events[event] === false) return false;
  const key = accountKey(account);
  if (!c.boxes[key]) return false;
  outbox.push({ box: key, kind, cat, project: String(project || '').slice(0, 120), pid, ref, title: String(title).slice(0, 200), body: String(body || '').slice(0, 1000), detail: String(detail || '').slice(0, 30000), at: Date.now() });
  if (outbox.length > 200) outbox.splice(0, outbox.length - 200);
  saveOutbox();
  flush();
  return true;
}

async function flush() {
  if (flushing || !phoneConfig().remote) return;
  flushing = true;
  clearTimeout(retryTimer);
  let offline = false;
  try {
    while (outbox.length && phoneConfig().remote) {
      const m = outbox[0];
      const box = phoneConfig().boxes[m.box];
      if (!box || Date.now() - m.at > KEEP_MS) { outbox.shift(); continue; }
      try {
        // sent late (the relay couldn't be reached): say when it happened
        const late = Date.now() - m.at > 120000 ? `${m.body ? '\n' : ''}(at ${new Date(m.at).toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' })})` : '';
        await relay('/api/desk/messages', { method: 'POST', box, body: { kind: m.kind, cat: m.cat, project: m.project, pid: m.pid, ref: m.ref, title: m.title, body: m.body + late, detail: m.detail } });
        errors.delete(m.box);
        outbox.shift();
      } catch (err) {
        errors.set(m.box, err.message);
        if (err.offline || err.relayStatus === 429 || err.relayStatus >= 500) { offline = true; break; }
        console.warn('[phone] message dropped:', err.message);
        outbox.shift();
      }
    }
  } finally {
    flushing = false;
    saveOutbox();
  }
  if (offline && phoneConfig().remote) {
    retryTimer = setTimeout(flush, retryMs);
    retryTimer.unref?.();
    retryMs = Math.min(retryMs * 2, 2 * 60000);
  } else retryMs = 5000;
}

// Put a file (an export) on a share link on the relay, through this account's mailbox → { url, expires }.
// onProgress(0..1) as the pieces go.
export async function shareFile(account, file, { name, type = 'video/mp4', onProgress } = {}) {
  const fs = await import('node:fs');
  const box = phoneConfig().boxes[accountKey(account)];
  if (!box) throw httpError(400, "This project's account has no mailbox on the relay (Settings › Phone)");
  const size = (await fs.promises.stat(file)).size;
  const f = await relay('/api/desk/files', { method: 'POST', box, body: { name: name || path.basename(file), size, type } });
  const base = phoneConfig().relay;
  const fh = await fs.promises.open(file, 'r');
  try {
    for (let n = 0; n < f.pieces; n++) {
      const len = Math.min(f.chunk, size - n * f.chunk);
      const buf = Buffer.alloc(len);
      await fh.read(buf, 0, len, n * f.chunk);
      for (let attempt = 0; ; attempt++) {
        try {
          const res = await fetch(`${base}/api/desk/files/${f.id}/${n}`, { method: 'PUT', headers: { authorization: `Bearer ${box.mailbox}.${box.key}`, 'content-type': 'application/octet-stream' }, body: buf, signal: AbortSignal.timeout(120000) });
          if (!res.ok) throw new Error((await res.json().catch(() => ({}))).error || `The relay answered ${res.status}`);
          break;
        } catch (err) { if (attempt >= 3) throw err; await new Promise((r) => setTimeout(r, 2000 * (attempt + 1))); }
      }
      onProgress?.((n + 1) / f.pieces);
    }
  } finally { await fh.close(); }
  return relay(`/api/desk/files/${f.id}/done`, { method: 'POST', box });
}

// test hooks
export const _phone = { flush, heartbeat, poll, checkAway, outbox: () => outbox };
