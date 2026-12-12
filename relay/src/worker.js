// Jimmy's phone relay: a mailbox between the Jimmy desktop app and the owner's phone, on the owner's own Cloudflare
// account (free plan). Jimmy only ever calls out to it (nothing on the computer is opened to the internet); the
// phone app (public/, a web app added to the home screen) reads it and gets a push when something new arrives.
//
// One mailbox per Claude account in Jimmy, each with its own key, so a phone paired with the work account never sees
// the personal one's messages (and the other way round). Messages are kept 30 days (300 per mailbox at most).
//
// Remote control: while it is on in Jimmy, the phone (or Claude Duet, through the connector at /mcp) can leave
// commands (send something to a project's Claude, allow or deny what Claude asks, answer its question); Jimmy picks
// them up and says how they went. While it is off, Jimmy doesn't call the relay at all and commands are refused.
//
// Desktop (Jimmy):  Authorization: Bearer <mailbox id>.<mailbox key>
//   POST   /api/mailboxes          { label }  (X-Setup-Key: the relay's SETUP_KEY) → { mailbox, key }
//   POST   /api/desk/messages      { kind, project, pid, ref, title, body } → { id, pushed }
//   POST   /api/desk/hello         { label, remote, projects } (Jimmy is online) → { phones }
//   POST   /api/desk/pair          → { code, expires }   a one-time code for the phone (10 minutes)
//   GET    /api/desk/commands      the commands waiting for Jimmy (taken by this call)
//   POST   /api/desk/commands/:id  { ok, result, state }  how a command went
//   POST   /api/desk/connector     → { key }  a (new) key for this mailbox's Claude Duet connector; DELETE: none
//   POST   /api/desk/hub           → { key }  a new connector for several mailboxes (this one first)
//   POST   /api/desk/hub/link      { hub }  add this mailbox to it (needs the hub's key); /unlink takes it off
//   DELETE /api/desk/hub           { hub }  delete it
//   DELETE /api/desk/phones/:id    unpair one phone
//   DELETE /api/desk               forget the mailbox (its phones, messages and commands too)
// Phone:  Authorization: Bearer <phone id>.<phone key>
//   POST   /api/pair               { code, name } → { mailbox, label, phoneId, key, last }
//   PUT    /api/phone/push         { endpoint, keys }  the browser's push subscription
//   GET    /api/phone/messages?after=<id> → { label, desk, remote, messages, commands }
//   POST   /api/phone/read         { ids } or { all: true }
//   POST   /api/phone/commands     { type, mid, pid, text } → { id }   (only while remote control is on)
//   DELETE /api/phone              unpair this phone
// Claude Duet (a custom connector):  POST /mcp  with  Authorization: Bearer <mailbox id>.<connector key> (one account)
//   or <hub id>.<hub key> (every mailbox linked to the hub: one connector for all of Jimmy's accounts, each command
//   going to the mailbox of the project it names, so it runs on that project's own Claude account)
// Anyone: GET /api/health, GET /api/vapid (the public push key)
import { DurableObject } from 'cloudflare:workers';
import { sendPush } from './webpush.js';
import { mcp } from './mcp.js';

const KINDS = new Set(['done', 'failed', 'ask', 'chat', 'info', 'test']);
const COMMANDS = new Set(['send', 'allow', 'deny', 'answer', 'remote-off']);
const KEEP_DAYS = 30;
const KEEP_COUNT = 300;
const COMMAND_TTL = 10 * 60000; // a command Jimmy hasn't picked up in 10 minutes is dropped
const CODE_ABC = 'ABCDEFGHJKMNPQRSTUVWXYZ23456789';

const json = (o, status = 200) => new Response(JSON.stringify(o), { status, headers: { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store' } });
const fail = (status, error) => Object.assign(new Error(error), { status });
const rand = (n) => crypto.getRandomValues(new Uint8Array(n));
const hex = (bytes) => [...new Uint8Array(bytes)].map((b) => b.toString(16).padStart(2, '0')).join('');
const token = (n) => hex(rand(n));
const sha = async (s) => hex(await crypto.subtle.digest('SHA-256', new TextEncoder().encode(s)));
const clip = (s, n) => String(s ?? '').replace(/\s+/g, ' ').trim().slice(0, n);
const parse = (s, fallback) => { try { return s ? JSON.parse(s) : fallback; } catch { return fallback; } };

export default {
  async fetch(req, env) {
    const url = new URL(req.url);
    if (url.pathname === '/manifest.webmanifest') return manifest(url);
    if (!url.pathname.startsWith('/api/') && !/^\/mcp(\/|$)/.test(url.pathname)) return env.ASSETS.fetch(req);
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
    this.sql.exec('CREATE TABLE IF NOT EXISTS commands (id INTEGER PRIMARY KEY AUTOINCREMENT, mailbox TEXT NOT NULL, at INTEGER, src TEXT, type TEXT, pid TEXT, mid INTEGER, text TEXT, status TEXT, result TEXT)');
    this.sql.exec('CREATE INDEX IF NOT EXISTS commands_box ON commands (mailbox, status)');
    // columns added after the first version (an older relay's database gets them here)
    const add = (table, col) => { try { this.sql.exec(`ALTER TABLE ${table} ADD COLUMN ${col}`); } catch { /* there already */ } };
    add('mailboxes', 'remote INTEGER DEFAULT 0');
    add('mailboxes', 'projects TEXT');
    add('mailboxes', 'connector_hash TEXT');
    this.sql.exec('CREATE TABLE IF NOT EXISTS hubs (id TEXT PRIMARY KEY, key_hash TEXT NOT NULL, created INTEGER)');
    this.sql.exec('CREATE TABLE IF NOT EXISTS hub_boxes (hub TEXT NOT NULL, mailbox TEXT NOT NULL, PRIMARY KEY (hub, mailbox))');
    add('messages', 'pid TEXT');
    add('messages', 'ref TEXT');
    add('messages', 'read INTEGER DEFAULT 0');
    add('messages', 'state TEXT');
  }

  rows(q, ...args) { return this.sql.exec(q, ...args).toArray(); }
  row(q, ...args) { return this.rows(q, ...args)[0] || null; }

  async fetch(req) {
    const url = new URL(req.url);
    try {
      // the body is read first, whatever the answer: a refusal sent before it was read breaks the next request on the
      // same connection
      const raw = req.method === 'GET' || req.method === 'HEAD' ? '' : await req.text();
      if (/^\/mcp(\/|$)/.test(url.pathname)) return await mcp(this, req, url, raw);
      return json(await this.route(req, url, raw));
    } catch (err) {
      return json({ error: err.status ? err.message : 'The relay failed' }, err.status || 500);
    }
  }

  body(text) {
    if (text.length > 20000) throw fail(413, 'Too long');
    try { return text ? JSON.parse(text) : {}; } catch { throw fail(400, 'Not JSON'); }
  }

  // "<id>.<key>" → the row of `table` with that id, if the key matches its `col` hash
  async check(cred, table, col = 'key_hash') {
    const m = /^([a-f0-9]{8,64})\.([a-f0-9]{16,128})$/.exec(cred || '');
    if (!m) return null;
    const rec = this.row(`SELECT * FROM ${table} WHERE id = ?`, m[1]);
    return rec && rec[col] && rec[col] === await sha(m[2]) ? rec : null;
  }
  async auth(req, table) {
    const m = /^Bearer (\S+)$/.exec(req.headers.get('authorization') || '');
    const rec = m && await this.check(m[1], table);
    if (!rec) throw fail(401, !m ? 'Not signed in' : table === 'phones' ? 'This phone is not paired any more' : 'Unknown mailbox');
    return rec;
  }

  async route(req, url, raw) {
    const p = url.pathname, method = req.method, env = this.env;
    if (p === '/api/health') return { ok: true, app: 'jimmy-relay', version: 2, push: !!(env.VAPID_PUBLIC && env.VAPID_PRIVATE), setup: !!env.SETUP_KEY };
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
      // (written at most every 30 s: Jimmy asks for commands every few seconds, and the free plan counts writes)
      this.sql.exec('UPDATE mailboxes SET last_seen = ? WHERE id = ? AND (last_seen IS NULL OR last_seen < ?)', Date.now(), box.id, Date.now() - 30000);
      if (p === '/api/desk/messages' && method === 'POST') return this.post(box, this.body(raw), url);
      if (p === '/api/desk/hello' && method === 'POST') {
        const b = this.body(raw);
        if (b.label) this.sql.exec('UPDATE mailboxes SET label = ? WHERE id = ?', clip(b.label, 60), box.id);
        if (typeof b.remote === 'boolean') this.sql.exec('UPDATE mailboxes SET remote = ? WHERE id = ?', b.remote ? 1 : 0, box.id);
        if (Array.isArray(b.projects)) this.sql.exec('UPDATE mailboxes SET projects = ? WHERE id = ?', JSON.stringify(b.projects.slice(0, 60).map((x) => ({ id: clip(x.id, 40), name: clip(x.name, 120) }))), box.id);
        if (b.remote === false) this.sql.exec("UPDATE commands SET status = 'dropped', result = 'Remote control was turned off' WHERE mailbox = ? AND status = 'queued'", box.id);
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
      if (p === '/api/desk/commands' && method === 'GET') {
        this.sql.exec("UPDATE commands SET status = 'dropped', result = 'Jimmy did not pick it up in time' WHERE mailbox = ? AND status = 'queued' AND at < ?", box.id, Date.now() - COMMAND_TTL);
        const cmds = this.rows("SELECT id, at, src, type, pid, mid, text FROM commands WHERE mailbox = ? AND status = 'queued' ORDER BY id", box.id);
        if (!cmds.length) return { commands: [] };
        for (const c of cmds) {
          this.sql.exec("UPDATE commands SET status = 'taken' WHERE id = ?", c.id);
          if (c.mid) { const m = this.row('SELECT title, body, ref FROM messages WHERE id = ? AND mailbox = ?', c.mid, box.id); if (m) c.message = { title: m.title, body: m.body, ref: parse(m.ref, null) }; }
        }
        return { commands: cmds };
      }
      const cmd = /^\/api\/desk\/commands\/(\d+)$/.exec(p);
      if (cmd && method === 'POST') {
        const b = this.body(raw);
        const c = this.row('SELECT * FROM commands WHERE id = ? AND mailbox = ?', Number(cmd[1]), box.id);
        if (!c) throw fail(404, 'No such command');
        this.sql.exec('UPDATE commands SET status = ?, result = ? WHERE id = ?', b.ok ? 'done' : 'failed', clip(b.result, 300), c.id);
        if (c.mid && b.state) this.sql.exec('UPDATE messages SET state = ?, read = 1 WHERE id = ? AND mailbox = ?', clip(b.state, 60), c.mid, box.id);
        return { ok: true };
      }
      if (p === '/api/desk/connector' && method === 'POST') {
        const key = token(32);
        this.sql.exec('UPDATE mailboxes SET connector_hash = ? WHERE id = ?', await sha(key), box.id);
        return { key: `${box.id}.${key}` };
      }
      if (p === '/api/desk/hub' && method === 'POST') {
        const id = token(12), key = token(32);
        this.sql.exec('INSERT INTO hubs (id, key_hash, created) VALUES (?, ?, ?)', id, await sha(key), Date.now());
        this.sql.exec('INSERT OR IGNORE INTO hub_boxes (hub, mailbox) VALUES (?, ?)', id, box.id);
        return { key: `${id}.${key}` };
      }
      if (p.startsWith('/api/desk/hub')) {
        const hub = await this.check(this.body(raw).hub, 'hubs');
        if (!hub) throw fail(404, 'No such connector');
        if (p === '/api/desk/hub/link' && method === 'POST') this.sql.exec('INSERT OR IGNORE INTO hub_boxes (hub, mailbox) VALUES (?, ?)', hub.id, box.id);
        else if (p === '/api/desk/hub/unlink' && method === 'POST') this.sql.exec('DELETE FROM hub_boxes WHERE hub = ? AND mailbox = ?', hub.id, box.id);
        else if (p === '/api/desk/hub' && method === 'DELETE') { this.sql.exec('DELETE FROM hub_boxes WHERE hub = ?', hub.id); this.sql.exec('DELETE FROM hubs WHERE id = ?', hub.id); }
        else throw fail(404, 'Not found');
        return { ok: true, mailboxes: this.rows('SELECT COUNT(*) AS n FROM hub_boxes WHERE hub = ?', hub.id)[0].n };
      }
      if (p === '/api/desk/connector' && method === 'DELETE') {
        this.sql.exec('UPDATE mailboxes SET connector_hash = NULL WHERE id = ?', box.id);
        return { ok: true };
      }
      const one = /^\/api\/desk\/phones\/([a-f0-9]+)$/.exec(p);
      if (one && method === 'DELETE') {
        this.sql.exec('DELETE FROM phones WHERE id = ? AND mailbox = ?', one[1], box.id);
        return { ok: true, phones: this.phones(box.id) };
      }
      if (p === '/api/desk' && method === 'DELETE') {
        for (const t of ['phones', 'messages', 'pairs', 'commands', 'hub_boxes']) this.sql.exec(`DELETE FROM ${t} WHERE mailbox = ?`, box.id);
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
        return { label: box.label, desk: { lastSeen: box.last_seen }, remote: !!box.remote, messages: this.messages(box.id, { after }), commands: this.commands(box.id) };
      }
      if (p === '/api/phone/read' && method === 'POST') return this.markRead(box.id, this.body(raw));
      if (p === '/api/phone/commands' && method === 'POST') return this.command(box, this.body(raw), 'phone');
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

  // newest last; { after, unread, limit }
  messages(mailbox, { after = 0, unread = false, limit = 100 } = {}) {
    return this.rows(`SELECT id, at, kind, project, pid, ref, title, body, read, state FROM messages WHERE mailbox = ? AND id > ?${unread ? ' AND read = 0' : ''} ORDER BY id DESC LIMIT ?`, mailbox, after, limit)
      .reverse().map((m) => ({ ...m, read: !!m.read, ref: parse(m.ref, null) }));
  }

  commands(mailbox) {
    return this.rows('SELECT id, at, src, type, pid, mid, text, status, result FROM commands WHERE mailbox = ? ORDER BY id DESC LIMIT 30', mailbox);
  }

  markRead(mailbox, b) {
    if (b.all) this.sql.exec('UPDATE messages SET read = 1 WHERE mailbox = ?', mailbox);
    else for (const id of (Array.isArray(b.ids) ? b.ids : []).slice(0, 300)) this.sql.exec('UPDATE messages SET read = 1 WHERE id = ? AND mailbox = ?', Number(id), mailbox);
    return { ok: true };
  }

  // a command for Jimmy, from the phone or from Claude Duet → { id }
  command(box, b, src) {
    if (!box.remote) throw fail(409, 'Remote control is off in Jimmy. Turn it on in Jimmy (the phone button at the top) to send it commands.');
    const type = String(b.type || '');
    if (!COMMANDS.has(type)) throw fail(400, 'Unknown command');
    let pid = clip(b.pid, 40), mid = Number(b.mid) || null;
    if (mid) {
      const m = this.row('SELECT pid, ref, kind, state FROM messages WHERE id = ? AND mailbox = ?', mid, box.id);
      if (!m) throw fail(404, 'No such message');
      pid = pid || m.pid || '';
      if (type !== 'send' && (m.kind !== 'ask' || !parse(m.ref, null)?.rid)) throw fail(400, 'That message is not a question from Claude');
      if (type !== 'send' && m.state) throw fail(409, `Already handled: ${m.state}`);
    } else if (type !== 'send' && type !== 'remote-off') throw fail(400, 'Which message?');
    if (type === 'send' && !pid) throw fail(400, 'Which project?');
    const text = String(b.text ?? '').trim().slice(0, 4000);
    if ((type === 'answer') && !text) throw fail(400, 'An answer needs some text');
    this.sql.exec("INSERT INTO commands (mailbox, at, src, type, pid, mid, text, status) VALUES (?, ?, ?, ?, ?, ?, ?, 'queued')", box.id, Date.now(), src, type, pid, mid, text);
    const id = this.row('SELECT last_insert_rowid() AS id').id;
    this.sql.exec('DELETE FROM commands WHERE mailbox = ? AND id NOT IN (SELECT id FROM commands WHERE mailbox = ? ORDER BY id DESC LIMIT 100)', box.id, box.id);
    if (mid) this.sql.exec('UPDATE messages SET read = 1 WHERE id = ?', mid);
    return { id };
  }

  async post(box, b, url) {
    const kind = KINDS.has(b.kind) ? b.kind : 'info';
    const title = clip(b.title, 200);
    if (!title) throw fail(400, 'A message needs a title');
    const ref = b.ref && typeof b.ref === 'object' ? JSON.stringify(b.ref).slice(0, 3000) : null;
    const at = Date.now();
    this.sql.exec('INSERT INTO messages (mailbox, at, kind, project, pid, ref, title, body) VALUES (?, ?, ?, ?, ?, ?, ?, ?)', box.id, at, kind, clip(b.project, 120), clip(b.pid, 40) || null, ref, title, String(b.body ?? '').trim().slice(0, 1000));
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
