// Jimmy's phone relay: a mailbox between the Jimmy desktop app and the owner's phone, on the owner's own Cloudflare
// account (free plan). Jimmy only ever calls out to it (nothing on the computer is opened to the internet); the
// phone app (public/, a web app added to the home screen) reads it and gets a push when something new arrives.
//
// One mailbox per Claude account in Jimmy, each with its own key, so a phone paired with the work account never sees
// the personal one's messages (and the other way round). Messages are kept 30 days (300 per mailbox at most).
//
// Desktop (Jimmy):  Authorization: Bearer <mailbox id>.<mailbox key>
//   POST   /api/mailboxes        { label }  (X-Setup-Key: the relay's SETUP_KEY) → { mailbox, key }
//   POST   /api/desk/messages    { kind, project, title, body } → { id, pushed }
//   POST   /api/desk/hello       (Jimmy is online) → { phones }
//   POST   /api/desk/pair        → { code, expires }   a one-time code for the phone (10 minutes)
//   DELETE /api/desk/phones/:id  unpair one phone
//   DELETE /api/desk             forget the mailbox (its phones and messages too)
// Phone:  Authorization: Bearer <phone id>.<phone key>
//   POST   /api/pair             { code, name } → { mailbox, label, phoneId, key, last }
//   PUT    /api/phone/push       { endpoint, keys }  the browser's push subscription
//   GET    /api/phone/messages?after=<id> → { label, desk: { lastSeen }, messages }
//   DELETE /api/phone            unpair this phone
// Anyone: GET /api/health, GET /api/vapid (the public push key)
import { DurableObject } from 'cloudflare:workers';
import { sendPush } from './webpush.js';

const KINDS = new Set(['done', 'failed', 'ask', 'chat', 'info', 'test']);
const KEEP_DAYS = 30;
const KEEP_COUNT = 300;
const CODE_ABC = 'ABCDEFGHJKMNPQRSTUVWXYZ23456789';

const json = (o, status = 200) => new Response(JSON.stringify(o), { status, headers: { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store' } });
const fail = (status, error) => Object.assign(new Error(error), { status });
const rand = (n) => crypto.getRandomValues(new Uint8Array(n));
const hex = (bytes) => [...new Uint8Array(bytes)].map((b) => b.toString(16).padStart(2, '0')).join('');
const token = (n) => hex(rand(n));
const sha = async (s) => hex(await crypto.subtle.digest('SHA-256', new TextEncoder().encode(s)));
const clip = (s, n) => String(s ?? '').replace(/\s+/g, ' ').trim().slice(0, n);

export default {
  async fetch(req, env) {
    const url = new URL(req.url);
    if (url.pathname === '/manifest.webmanifest') return manifest(url);
    if (!url.pathname.startsWith('/api/')) return env.ASSETS.fetch(req);
    return env.RELAY.get(env.RELAY.idFromName('main')).fetch(req);
  },
};

// The home-screen app's manifest. A pairing link (/?pair=CODE) points the page at /manifest.webmanifest?pair=CODE,
// so an iPhone that adds the page to its home screen opens the app with the code and pairs from there (an iPhone
// keeps the home-screen app's storage apart from Safari's).
function manifest(url) {
  const code = (url.searchParams.get('pair') || '').toUpperCase().replace(/[^A-Z0-9]/g, '').slice(0, 12);
  return new Response(JSON.stringify({
    id: '/', name: 'Jimmy', short_name: 'Jimmy', description: 'Messages from Jimmy - The Editor',
    start_url: code ? `/?pair=${code}` : '/', scope: '/', display: 'standalone',
    background_color: '#0b0b0d', theme_color: '#0b0b0d',
    icons: [{ src: '/icon-192.png', sizes: '192x192', type: 'image/png' }, { src: '/icon-512.png', sizes: '512x512', type: 'image/png' }],
  }), { headers: { 'content-type': 'application/manifest+json', 'cache-control': 'no-store' } });
}

export class Relay extends DurableObject {
  constructor(ctx, env) {
    super(ctx, env);
    this.sql = ctx.storage.sql;
    this.sql.exec('CREATE TABLE IF NOT EXISTS mailboxes (id TEXT PRIMARY KEY, key_hash TEXT NOT NULL, label TEXT, created INTEGER, last_seen INTEGER)');
    this.sql.exec('CREATE TABLE IF NOT EXISTS phones (id TEXT PRIMARY KEY, mailbox TEXT NOT NULL, key_hash TEXT NOT NULL, name TEXT, created INTEGER, last_seen INTEGER, sub TEXT)');
    this.sql.exec('CREATE TABLE IF NOT EXISTS messages (id INTEGER PRIMARY KEY AUTOINCREMENT, mailbox TEXT NOT NULL, at INTEGER, kind TEXT, project TEXT, title TEXT, body TEXT)');
    this.sql.exec('CREATE INDEX IF NOT EXISTS messages_box ON messages (mailbox, id)');
    this.sql.exec('CREATE TABLE IF NOT EXISTS pairs (code TEXT PRIMARY KEY, mailbox TEXT NOT NULL, expires INTEGER)');
  }

  rows(q, ...args) { return this.sql.exec(q, ...args).toArray(); }
  row(q, ...args) { return this.rows(q, ...args)[0] || null; }

  async fetch(req) {
    try {
      // the body is read first, whatever the answer: a refusal sent before it was read breaks the next request on the
      // same connection
      const raw = req.method === 'GET' || req.method === 'HEAD' ? '' : await req.text();
      return json(await this.route(req, new URL(req.url), raw));
    } catch (err) {
      return json({ error: err.status ? err.message : 'The relay failed' }, err.status || 500);
    }
  }

  body(text) {
    if (text.length > 20000) throw fail(413, 'Too long');
    try { return text ? JSON.parse(text) : {}; } catch { throw fail(400, 'Not JSON'); }
  }

  // "Bearer <id>.<key>" → the row of `table` with that id, if the key matches
  async auth(req, table) {
    const m = /^Bearer ([a-f0-9]{8,64})\.([a-f0-9]{16,128})$/.exec(req.headers.get('authorization') || '');
    if (!m) throw fail(401, 'Not signed in');
    const rec = this.row(`SELECT * FROM ${table} WHERE id = ?`, m[1]);
    if (!rec || rec.key_hash !== await sha(m[2])) throw fail(401, table === 'phones' ? 'This phone is not paired any more' : 'Unknown mailbox');
    return rec;
  }

  async route(req, url, raw) {
    const p = url.pathname, method = req.method, env = this.env;
    if (p === '/api/health') return { ok: true, app: 'jimmy-relay', version: 1, push: !!(env.VAPID_PUBLIC && env.VAPID_PRIVATE), setup: !!env.SETUP_KEY };
    if (p === '/api/vapid') {
      if (!env.VAPID_PUBLIC) throw fail(503, 'Push is not set up on this relay');
      return { key: env.VAPID_PUBLIC };
    }

    if (p === '/api/mailboxes' && method === 'POST') {
      if (!env.SETUP_KEY || (req.headers.get('x-setup-key') || '') !== env.SETUP_KEY) throw fail(403, 'Wrong setup key');
      const b = this.body(raw);
      const id = token(12), key = token(32);
      this.sql.exec('INSERT INTO mailboxes (id, key_hash, label, created, last_seen) VALUES (?, ?, ?, ?, ?)', id, await sha(key), clip(b.label, 60) || 'Jimmy', Date.now(), Date.now());
      return { mailbox: id, key };
    }

    if (p.startsWith('/api/desk')) {
      const box = await this.auth(req, 'mailboxes');
      this.sql.exec('UPDATE mailboxes SET last_seen = ? WHERE id = ?', Date.now(), box.id);
      if (p === '/api/desk/messages' && method === 'POST') return this.post(box, this.body(raw), url);
      if (p === '/api/desk/hello' && method === 'POST') {
        const b = this.body(raw);
        if (b.label) this.sql.exec('UPDATE mailboxes SET label = ? WHERE id = ?', clip(b.label, 60), box.id);
        return { phones: this.phones(box.id) };
      }
      if (p === '/api/desk/pair' && method === 'POST') {
        this.sql.exec('DELETE FROM pairs WHERE expires < ?', Date.now());
        const ttl = Math.max(30, Math.min(3600, Number(env.PAIR_TTL_S) || 600)) * 1000;
        let code = '';
        for (const b of rand(8)) code += CODE_ABC[b % CODE_ABC.length];
        this.sql.exec('INSERT INTO pairs (code, mailbox, expires) VALUES (?, ?, ?)', code, box.id, Date.now() + ttl);
        return { code, expires: Date.now() + ttl };
      }
      const one = /^\/api\/desk\/phones\/([a-f0-9]+)$/.exec(p);
      if (one && method === 'DELETE') {
        this.sql.exec('DELETE FROM phones WHERE id = ? AND mailbox = ?', one[1], box.id);
        return { ok: true, phones: this.phones(box.id) };
      }
      if (p === '/api/desk' && method === 'DELETE') {
        for (const t of ['phones', 'messages', 'pairs']) this.sql.exec(`DELETE FROM ${t} WHERE mailbox = ?`, box.id);
        this.sql.exec('DELETE FROM mailboxes WHERE id = ?', box.id);
        return { ok: true };
      }
      throw fail(404, 'Not found');
    }

    if (p === '/api/pair' && method === 'POST') {
      const b = this.body(raw);
      const code = String(b.code || '').toUpperCase().replace(/[^A-Z0-9]/g, '');
      const pair = code && this.row('SELECT * FROM pairs WHERE code = ?', code);
      if (!pair || pair.expires < Date.now()) throw fail(404, 'This code has expired or was already used. Make a new one in Jimmy: Settings › Phone › Pair a phone.');
      this.sql.exec('DELETE FROM pairs WHERE code = ?', code); // one phone per code
      const box = this.row('SELECT * FROM mailboxes WHERE id = ?', pair.mailbox);
      if (!box) throw fail(404, 'This mailbox was removed in Jimmy');
      const id = token(12), key = token(32);
      this.sql.exec('INSERT INTO phones (id, mailbox, key_hash, name, created, last_seen) VALUES (?, ?, ?, ?, ?, ?)', id, box.id, await sha(key), clip(b.name, 40) || 'Phone', Date.now(), Date.now());
      const last = this.row('SELECT MAX(id) AS id FROM messages WHERE mailbox = ?', box.id)?.id || 0;
      return { mailbox: box.id, label: box.label, phoneId: id, key, last };
    }

    if (p.startsWith('/api/phone')) {
      const phone = await this.auth(req, 'phones');
      this.sql.exec('UPDATE phones SET last_seen = ? WHERE id = ?', Date.now(), phone.id);
      const box = this.row('SELECT * FROM mailboxes WHERE id = ?', phone.mailbox);
      if (!box) throw fail(401, 'This phone is not paired any more');
      if (p === '/api/phone/push' && method === 'PUT') {
        const b = this.body(raw);
        const ok = typeof b.endpoint === 'string' && (/^https:\/\//.test(b.endpoint) || (env.ALLOW_HTTP_PUSH === '1' && /^http:\/\/(127\.0\.0\.1|localhost)[:/]/.test(b.endpoint)));
        if (!ok || b.endpoint.length > 1000) throw fail(400, 'Not a push subscription');
        this.sql.exec('UPDATE phones SET sub = ? WHERE id = ?', JSON.stringify({ endpoint: b.endpoint }), phone.id);
        return { ok: true };
      }
      if (p === '/api/phone/messages' && method === 'GET') {
        const after = Math.max(0, Number(url.searchParams.get('after')) || 0);
        const messages = this.rows('SELECT id, at, kind, project, title, body FROM messages WHERE mailbox = ? AND id > ? ORDER BY id DESC LIMIT 100', box.id, after).reverse();
        return { label: box.label, desk: { lastSeen: box.last_seen }, messages };
      }
      if (p === '/api/phone' && method === 'DELETE') {
        this.sql.exec('DELETE FROM phones WHERE id = ?', phone.id);
        return { ok: true };
      }
      throw fail(404, 'Not found');
    }
    throw fail(404, 'Not found');
  }

  phones(mailbox) {
    return this.rows('SELECT id, name, created, last_seen, sub FROM phones WHERE mailbox = ? ORDER BY created', mailbox)
      .map((x) => ({ id: x.id, name: x.name, created: x.created, lastSeen: x.last_seen, push: !!x.sub }));
  }

  async post(box, b, url) {
    const kind = KINDS.has(b.kind) ? b.kind : 'info';
    const title = clip(b.title, 200);
    if (!title) throw fail(400, 'A message needs a title');
    const at = Date.now();
    this.sql.exec('INSERT INTO messages (mailbox, at, kind, project, title, body) VALUES (?, ?, ?, ?, ?, ?)', box.id, at, kind, clip(b.project, 120), title, String(b.body ?? '').trim().slice(0, 1000));
    const id = this.row('SELECT last_insert_rowid() AS id').id;
    this.sql.exec('DELETE FROM messages WHERE mailbox = ? AND (at < ? OR id NOT IN (SELECT id FROM messages WHERE mailbox = ? ORDER BY id DESC LIMIT ?))', box.id, at - KEEP_DAYS * 86400000, box.id, KEEP_COUNT);
    // wake every paired phone of this mailbox (a phone whose subscription is gone is forgotten by the push service)
    let pushed = 0;
    const phones = this.rows('SELECT id, sub FROM phones WHERE mailbox = ? AND sub IS NOT NULL', box.id);
    if (phones.length && this.env.VAPID_PUBLIC && this.env.VAPID_PRIVATE) {
      await Promise.all(phones.map(async (ph) => {
        try {
          const status = await sendPush(JSON.parse(ph.sub), this.env, url.origin);
          if (status === 404 || status === 410) this.sql.exec('UPDATE phones SET sub = NULL WHERE id = ?', ph.id);
          else if (status >= 200 && status < 300) pushed++;
          else console.warn('push answered', status);
        } catch (err) { console.warn('push failed', err.message); }
      }));
    }
    return { id, pushed };
  }
}
