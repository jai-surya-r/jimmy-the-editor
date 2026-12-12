// Messages to the owner's phone, through their own relay (relay/ in this repository: a Cloudflare Worker they put
// on their own account with relay/deploy.mjs). Jimmy only calls out to the relay; nothing on this computer is opened
// to the internet. The phone app (served by the relay, added to the home screen) shows the messages and notifies.
//
// One mailbox per Claude account: a project's messages go to the mailbox of the account that project uses, so a
// phone paired with the work account never gets the personal account's projects, and the other way round.
//
//   getConfig().phone = {
//     relay: 'https://jimmy-relay.<name>.workers.dev', setupKey: '…',   (from relay/deploy.mjs)
//     when: 'away' | 'always',     away: no click or key in Jimmy for awayMin minutes
//     awayMin: 3,
//     events: { exports, chatDone, ask },   which kinds of message are sent
//     boxes: { [account key]: { mailbox, key, label } },
//   }
// Messages wait in data/phone-outbox.json while the relay can't be reached, and go when it can.
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import qrcode from 'qrcode-generator';
import { getConfig, updateConfig } from './config.js';
import { DATA_DIR, readJsonSafe, writeFileAtomic } from './util.js';
import { listClaudeProfiles } from './terminals.js';

const OUTBOX_FILE = path.join(DATA_DIR, 'phone-outbox.json');
const HEARTBEAT_MS = 5 * 60 * 1000;
const KEEP_MS = 2 * 86400000; // a message that couldn't go out for 2 days is dropped
const DEFAULTS = { relay: '', setupKey: '', when: 'away', awayMin: 3, events: { exports: true, chatDone: true, ask: true }, boxes: {} };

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

let lastInput = () => 0; // when the last click or key reached an editor window (budget.js)
const phones = new Map(); // account key → [{ id, name, created, lastSeen, push }] from the last hello
const errors = new Map(); // account key → the last error talking to the relay for that mailbox
let outbox = [];
let flushing = false;
let retryTimer = null;
let retryMs = 5000;
let beat = null;

export function initPhone({ lastInput: li } = {}) {
  if (li) lastInput = li;
  outbox = (readJsonSafe(OUTBOX_FILE, []) || []).filter((m) => Date.now() - m.at < KEEP_MS);
  clearInterval(beat);
  beat = setInterval(() => heartbeat().catch(() => {}), HEARTBEAT_MS);
  beat.unref?.();
  setTimeout(() => { heartbeat().catch(() => {}); flush(); }, 5000).unref?.();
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

// for Settings › Phone
export async function phoneState({ refresh = false } = {}) {
  const c = phoneConfig();
  if (refresh && c.relay) await heartbeat().catch(() => {});
  const accounts = [...profiles()].map(([key, dir]) => ({ key, dir, label: c.boxes[key]?.label || accountLabel(dir), paired: !!c.boxes[key], phones: phones.get(key) || [], error: errors.get(key) || null }));
  // a mailbox whose account folder is gone still shows (so it can be removed)
  for (const [key, b] of Object.entries(c.boxes)) if (!accounts.some((a) => a.key === key)) accounts.push({ key, dir: null, label: b.label, paired: true, phones: phones.get(key) || [], error: errors.get(key) || null, missing: true });
  return { relay: c.relay, hasSetupKey: !!c.setupKey, when: c.when, awayMin: c.awayMin, events: c.events, accounts, queued: outbox.length };
}

export async function setPhone(body = {}) {
  const c = phoneConfig();
  const patch = {};
  if (typeof body.relay === 'string') {
    const relayUrl = body.relay.trim().replace(/\/+$/, '');
    if (relayUrl && !/^https?:\/\/[^/\s]+$/i.test(relayUrl)) throw httpError(400, 'The relay address looks like https://jimmy-relay.<your name>.workers.dev');
    if (relayUrl !== c.relay) { patch.relay = relayUrl; patch.boxes = {}; phones.clear(); errors.clear(); } // another relay: its mailboxes are new
  }
  if (typeof body.setupKey === 'string' && body.setupKey.trim()) patch.setupKey = body.setupKey.trim();
  if (body.when === 'away' || body.when === 'always') patch.when = body.when;
  if (Number(body.awayMin) > 0) patch.awayMin = Math.min(120, Math.round(Number(body.awayMin)));
  if (body.events && typeof body.events === 'object') patch.events = { ...c.events, ...Object.fromEntries(Object.entries(body.events).filter(([k]) => k in DEFAULTS.events).map(([k, v]) => [k, !!v])) };
  await savePhone(patch);
  return phoneState();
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
  if (!c.relay) return;
  for (const [key, box] of Object.entries(c.boxes)) {
    try {
      const r = await relay('/api/desk/hello', { method: 'POST', box, body: { label: box.label } });
      phones.set(key, r.phones);
      errors.delete(key);
      if (outbox.length && !flushing) { retryMs = 5000; flush(); } // the relay answers again: what waited goes now
    } catch (err) { errors.set(key, err.message); }
  }
}

export const isAway = () => Date.now() - (lastInput() || 0) > phoneConfig().awayMin * 60000;

// A message for the phone paired with this account, if one is and this kind is switched on. → true when queued
//   { account: config dir (null: the default), event: 'exports' | 'chatDone' | 'ask', kind, project, title, body }
export function phoneNotify({ account, event, kind = 'info', project = '', title, body = '' }) {
  const c = phoneConfig();
  if (!c.relay || !title) return false;
  if (event && c.events[event] === false) return false;
  if (c.when === 'away' && !isAway()) return false;
  const key = accountKey(account);
  if (!c.boxes[key]) return false;
  outbox.push({ box: key, kind, project: String(project || '').slice(0, 120), title: String(title).slice(0, 200), body: String(body || '').slice(0, 1000), at: Date.now() });
  if (outbox.length > 200) outbox.splice(0, outbox.length - 200);
  saveOutbox();
  flush();
  return true;
}

async function flush() {
  if (flushing) return;
  flushing = true;
  clearTimeout(retryTimer);
  let offline = false;
  try {
    while (outbox.length) {
      const m = outbox[0];
      const box = phoneConfig().boxes[m.box];
      if (!box || Date.now() - m.at > KEEP_MS) { outbox.shift(); continue; }
      try {
        // sent late (the relay couldn't be reached): say when it happened
        const late = Date.now() - m.at > 120000 ? `${m.body ? '\n' : ''}(at ${new Date(m.at).toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' })})` : '';
        await relay('/api/desk/messages', { method: 'POST', box, body: { kind: m.kind, project: m.project, title: m.title, body: m.body + late } });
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
  if (offline) {
    retryTimer = setTimeout(flush, retryMs);
    retryTimer.unref?.();
    retryMs = Math.min(retryMs * 2, 2 * 60000);
  } else retryMs = 5000;
}

// test hooks
export const _phone = { flush, heartbeat, outbox: () => outbox };
