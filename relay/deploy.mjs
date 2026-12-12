// Puts Jimmy's phone relay on your own Cloudflare account (the free Workers plan is plenty: about 4,000 requests a
// day for 100 messages, against 100,000 free).
//   npx wrangler login          (once; it opens the browser)
//   node relay/deploy.mjs [--out <file>]
// Deploys the worker, gives it its push keys (only the first time: new ones would cut off the phones already
// paired) and a new setup key (the one Jimmy needs to make mailboxes), and writes the relay's address and the setup
// key to a text file (default: Documents/Jimmy phone relay - setup.txt) to paste into Jimmy › Settings › Phone.
// The setup key is never printed.
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import crypto from 'node:crypto';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const DIR = path.dirname(fileURLToPath(import.meta.url));
const argOut = process.argv.indexOf('--out');
const OUT = argOut > 0 ? path.resolve(process.argv[argOut + 1]) : path.join(os.homedir(), 'Documents', 'Jimmy phone relay - setup.txt');

function wrangler(args, { quiet = false } = {}) {
  const r = spawnSync('npx', ['--yes', 'wrangler@4', ...args], { cwd: DIR, encoding: 'utf8', shell: process.platform === 'win32', env: { ...process.env, WRANGLER_SEND_METRICS: 'false' } });
  const out = `${r.stdout || ''}${r.stderr || ''}`;
  if (!quiet) process.stdout.write(out);
  return { ok: r.status === 0, out };
}
const b64u = (buf) => Buffer.from(buf).toString('base64url');

console.log('Deploying the relay…');
const dep = wrangler(['deploy']);
if (!dep.ok) { console.error('\nThe deploy failed (signed in? run `npx wrangler login`).'); process.exit(1); }
const url = (dep.out.match(/https:\/\/[a-z0-9.-]+\.workers\.dev/i) || [])[0];
if (!url) { console.error('\nDeployed, but its address was not in the output.'); process.exit(1); }

const list = wrangler(['secret', 'list', '--format', 'json'], { quiet: true });
let have = [];
try { have = JSON.parse(list.out.slice(list.out.indexOf('['))).map((s) => s.name); } catch { /* none yet */ }

const secrets = { SETUP_KEY: crypto.randomBytes(24).toString('hex') };
if (!have.includes('VAPID_PUBLIC') || !have.includes('VAPID_PRIVATE')) {
  const { privateKey } = crypto.generateKeyPairSync('ec', { namedCurve: 'prime256v1' });
  const jwk = privateKey.export({ format: 'jwk' });
  secrets.VAPID_PRIVATE = jwk.d;
  secrets.VAPID_PUBLIC = b64u(Buffer.concat([Buffer.from([4]), Buffer.from(jwk.x, 'base64url'), Buffer.from(jwk.y, 'base64url')]));
  console.log('New push keys made.');
}
// secret bulk reads a file: kept in this folder (no spaces in the path for the shell) and removed straight after
const tmp = '.secrets.tmp.json';
fs.writeFileSync(path.join(DIR, tmp), JSON.stringify(secrets), { mode: 0o600 });
let put;
try { put = wrangler(['secret', 'bulk', tmp], { quiet: true }); } finally { fs.rmSync(path.join(DIR, tmp), { force: true }); }
if (!put.ok) { console.error(put.out.replace(/[a-f0-9]{48}/g, '…')); console.error('\nThe keys could not be saved on the relay.'); process.exit(1); }

const health = await fetch(`${url}/api/health`).then((r) => r.json()).catch((e) => ({ error: e.message }));
fs.mkdirSync(path.dirname(OUT), { recursive: true });
fs.writeFileSync(OUT, [
  "Jimmy's phone relay",
  '',
  'In Jimmy: Settings › Phone, paste these two, then Save:',
  `  Relay address: ${url}`,
  `  Setup key:     ${secrets.SETUP_KEY}`,
  '',
  'Keep this file private (the setup key lets someone make mailboxes on your relay). Delete it once Jimmy has it;',
  'running relay/deploy.mjs again makes a new setup key (mailboxes and paired phones keep working).',
  '',
].join(os.EOL));
console.log(`\nRelay: ${url}  (health: ${JSON.stringify(health)})`);
console.log(`Address and setup key written to: ${OUT}`);
