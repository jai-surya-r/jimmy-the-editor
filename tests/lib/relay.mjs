// The phone relay (relay/) run locally for tests: `wrangler dev` (the Workers runtime on this computer, nothing
// on Cloudflare), with its own push keys and a stand-in push service that checks each push's VAPID signature.
import fs from 'node:fs';
import http from 'node:http';
import path from 'node:path';
import crypto from 'node:crypto';
import { spawn, spawnSync } from 'node:child_process';
import { ROOT, WORK } from './server.mjs';

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

export async function startRelay({ port = 8799, pushPort = 8798, pairTtl = 600, onlineS = 0 } = {}) {
  const { privateKey, publicKey } = crypto.generateKeyPairSync('ec', { namedCurve: 'prime256v1' });
  const jwk = privateKey.export({ format: 'jwk' });
  const vapidPublic = Buffer.concat([Buffer.from([4]), Buffer.from(jwk.x, 'base64url'), Buffer.from(jwk.y, 'base64url')]).toString('base64url');
  const setupKey = crypto.randomBytes(16).toString('hex');
  const url = `http://127.0.0.1:${port}`;

  // the stand-in push service: POST /push/<name> → 201, or 410 for names starting with "gone"
  const pushes = [];
  const pushSrv = http.createServer((req, res) => {
    let body = '';
    req.on('data', (d) => { body += d; });
    req.on('end', () => {
      const rec = { path: req.url, at: Date.now(), ttl: req.headers.ttl, urgency: req.headers.urgency, bodyLength: body.length, ...checkVapid(req.headers.authorization, publicKey, `http://127.0.0.1:${pushPort}`, url) };
      pushes.push(rec);
      res.writeHead(/^\/push\/gone/.test(req.url) ? 410 : 201).end();
    });
  });
  await new Promise((r) => pushSrv.listen(pushPort, '127.0.0.1', r));

  const state = path.join(WORK, 'relay-state');
  fs.rmSync(state, { recursive: true, force: true });
  const vars = { SETUP_KEY: setupKey, VAPID_PUBLIC: vapidPublic, VAPID_PRIVATE: jwk.d, ALLOW_HTTP_PUSH: '1', PAIR_TTL_S: String(pairTtl), ONLINE_S: String(onlineS) };
  const args = ['--yes', 'wrangler@4', 'dev', '--local', '--ip', '127.0.0.1', '--port', String(port), '--persist-to', '../tests/.work/relay-state', '--show-interactive-dev-session=false',
    ...Object.entries(vars).flatMap(([k, v]) => ['--var', `${k}:${v}`])];
  const logFile = path.join(WORK, 'relay.log');
  fs.writeFileSync(logFile, '');
  let proc = null;
  const launch = () => {
    proc = spawn('npx', args, { cwd: path.join(ROOT, 'relay'), shell: process.platform === 'win32', env: { ...process.env, WRANGLER_SEND_METRICS: 'false', CI: '1' } });
    const log = fs.createWriteStream(logFile, { flags: 'a' });
    proc.stdout.pipe(log);
    proc.stderr.pipe(log);
  };
  const kill = async () => {
    if (!proc || proc.exitCode != null) return;
    const p = proc;
    if (process.platform === 'win32') spawnSync('taskkill', ['/PID', String(p.pid), '/T', '/F']);
    else p.kill('SIGTERM');
    for (let i = 0; i < 40 && p.exitCode == null; i++) await sleep(250);
  };
  const ready = async () => {
    for (let i = 0; i < 240; i++) {
      try { const r = await fetch(`${url}/api/health`); if (r.ok) return true; } catch { /* not yet */ }
      if (proc.exitCode != null) return false;
      await sleep(500);
    }
    return false;
  };
  const stop = async () => { await kill(); await new Promise((r) => pushSrv.close(r)); };
  // stopped (Jimmy can't reach it) and started again with the same keys and the same stored mailboxes
  const pause = kill;
  const resume = async () => { launch(); if (!(await ready())) throw new Error(`the local relay did not start again (see ${logFile})`); };
  launch();
  if (await ready()) return { url, setupKey, vapidPublic, pushes, pushUrl: `http://127.0.0.1:${pushPort}/push`, stop, pause, resume };
  await stop();
  throw new Error(`the local relay did not start (see ${logFile})`);
}

// "vapid t=<jwt>, k=<key>" → { vapidOk, vapidError, aud, sub }
function checkVapid(header, publicKey, aud, sub) {
  try {
    const m = /^vapid t=([^,]+),\s*k=(.+)$/.exec(header || '');
    if (!m) return { vapidOk: false, vapidError: 'no vapid header' };
    const [h, p, s] = m[1].split('.');
    const claims = JSON.parse(Buffer.from(p, 'base64url'));
    const good = crypto.verify('sha256', Buffer.from(`${h}.${p}`), { key: publicKey, dsaEncoding: 'ieee-p1363' }, Buffer.from(s, 'base64url'));
    const keyOk = m[2] === Buffer.concat([Buffer.from([4]), ...['x', 'y'].map((c) => Buffer.from(publicKey.export({ format: 'jwk' })[c], 'base64url'))]).toString('base64url');
    const errs = [!good && 'bad signature', !keyOk && 'wrong k', claims.aud !== aud && `aud ${claims.aud}`, claims.sub !== sub && `sub ${claims.sub}`, !(claims.exp > Date.now() / 1000) && 'expired'].filter(Boolean);
    return { vapidOk: !errs.length, vapidError: errs.join(', '), aud: claims.aud, sub: claims.sub };
  } catch (err) { return { vapidOk: false, vapidError: err.message }; }
}
