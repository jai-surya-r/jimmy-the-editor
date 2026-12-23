// Codex accounts. Each is a Codex home folder (CODEX_HOME): ~/.codex, the default, and others beside it such as
// ~/.codex-work, each with its own sign-in, settings and chat history, the way Claude accounts are folders
// (accounts.js). A project uses the one chosen for it; nothing switches accounts by itself.
//
// Signing in and out is Codex's own (its app-server's account/login, `codex logout`, `codex login status`), run with
// CODEX_HOME set to the account's folder. The browser opens OpenAI's sign-in page; Jimmy never sees the email, password
// or token.
import fs from 'node:fs';
import fsp from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { spawn } from 'node:child_process';
import { uid } from '../public/js/core/model.js';
import { agentPath, openInBrowser } from './agents.js';
import { moveToTrash } from './accounts.js';
import { codexHome, codexLatestLimits } from './codex.js';

const isWin = process.platform === 'win32';
const same = (a, b) => (isWin ? path.resolve(a).toLowerCase() === path.resolve(b).toLowerCase() : path.resolve(a) === path.resolve(b));
const err = (status, message) => Object.assign(new Error(message), { status });

function run(args, dir) {
  const env = { ...process.env, PATH: agentPath(), CODEX_HOME: dir };
  delete env.Path;
  return spawn(isWin ? `codex ${args.join(' ')}` : 'codex', isWin ? [] : args, { env, shell: isWin, windowsHide: true });
}
function killTree(p) {
  if (!p || p.exitCode != null) return;
  try { if (isWin && p.pid) spawn('taskkill', ['/pid', String(p.pid), '/t', '/f'], { windowsHide: true }); else p.kill(); } catch { /* gone */ }
}

// ------------------------------------------------------------------ the accounts

// where the ~/.codex-<name> folders are (JIMMY_CODEX_ACCOUNTS_DIR: another folder, for tests)
const parentDir = () => process.env.JIMMY_CODEX_ACCOUNTS_DIR || os.homedir();
const looksLikeCodex = (dir) => ['auth.json', 'config.toml', 'sessions', 'models_cache.json'].some((f) => fs.existsSync(path.join(dir, f)));

// The default account first (CODEX_HOME as Jimmy was started with, else ~/.codex), then ~/.codex-<name> folders.
export function listCodexProfiles() {
  const def = codexHome();
  const out = [{ name: 'Default', dir: def, isDefault: true }];
  try {
    for (const ent of fs.readdirSync(parentDir(), { withFileTypes: true })) {
      if (!ent.isDirectory() || !/^\.codex[-_.].+$/.test(ent.name)) continue;
      const dir = path.join(parentDir(), ent.name);
      if (!same(dir, def) && looksLikeCodex(dir)) out.push({ name: ent.name.replace(/^\.codex[-_.]/, ''), dir, isDefault: false });
    }
  } catch { /* no home folder */ }
  return out;
}
export const knownCodexProfile = (dir) => listCodexProfiles().find((p) => same(p.dir, String(dir || ''))) || null;
function needProfile(dir) {
  const p = knownCodexProfile(dir);
  if (!p) throw err(404, 'Unknown Codex account');
  return p;
}

// A new account: an empty ~/.codex-<name>, until someone signs in to it.
export async function addCodexProfile(name) {
  const slug = String(name || '').trim().toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-+|-+$/g, '').slice(0, 40);
  if (!slug) throw err(400, 'Give the account a short name, like "work" or "personal"');
  const dir = path.join(parentDir(), `.codex-${slug}`);
  if (fs.existsSync(dir) && looksLikeCodex(dir)) throw err(409, `A Codex account called "${slug}" already exists`);
  await fsp.mkdir(dir, { recursive: true });
  const cfg = path.join(dir, 'config.toml');
  if (!fs.existsSync(cfg)) await fsp.writeFile(cfg, '# A Codex account added in Jimmy (its settings: https://developers.openai.com/codex/config)\n');
  statusCache.delete(dir);
  return { name: slug, dir, isDefault: false };
}

// Removes an account from this computer: signed out (Codex's own logout), then its folder (sign-in, settings, chat
// history) goes to the Recycle Bin / Trash, so a mistake can be undone there. The default account can only be signed
// out. Stopping chats that use it is the caller's job (index.js).
export async function removeCodexProfile(dir) {
  const profile = needProfile(dir);
  if (profile.isDefault) throw err(400, "The default Codex account can't be removed, only signed out");
  if (login && login.state === 'waiting' && same(login.dir, profile.dir)) cancelCodexLogin(login.id);
  if ((await codexAccountStatus(profile.dir, { fresh: true })).loggedIn) await codexSignOut(profile.dir);
  try { await moveToTrash(profile.dir); } catch (e) {
    throw err(409, `Signed out of ${profile.name}, but its folder couldn't be moved to the ${isWin ? 'Recycle Bin' : 'Trash'}: ${e.message}. Close anything using it (Codex in a terminal) and try again.`);
  }
  statusCache.delete(profile.dir);
  return profile;
}

// ------------------------------------------------------------------ who is signed in

const statusCache = new Map();
function readStatus(dir) {
  return new Promise((resolve) => {
    let out = '';
    let p;
    try { p = run(['login', 'status'], dir); } catch { resolve({ installed: false, loggedIn: false }); return; }
    const timer = setTimeout(() => killTree(p), 20000);
    p.stdout.on('data', (d) => { out += d; });
    p.stderr.on('data', (d) => { out += d; });
    p.on('error', () => { clearTimeout(timer); resolve({ installed: false, loggedIn: false }); });
    p.on('close', () => {
      clearTimeout(timer);
      const loggedIn = /\blogged in\b/i.test(out) && !/not logged in/i.test(out);
      const installed = loggedIn || /not logged in|log ?in/i.test(out);
      const method = /using (chatgpt)/i.test(out) ? 'ChatGPT' : /api key/i.test(out) ? 'API key' : null;
      // the plan, as Codex last noted it in a chat of this account (its sign-in file is left alone)
      const plan = loggedIn ? codexLatestLimits(dir)?.plan || null : null;
      resolve({ installed, loggedIn, method, plan });
    });
  });
}
export async function codexAccountStatus(dir, { fresh = false } = {}) {
  const hit = statusCache.get(dir);
  if (!fresh && hit && Date.now() - hit.at < 30000) return hit.value;
  const value = await readStatus(dir);
  statusCache.set(dir, { at: Date.now(), value });
  return value;
}
export async function listCodexAccounts({ fresh = false } = {}) {
  const profiles = listCodexProfiles();
  const st = await Promise.all(profiles.map((p) => codexAccountStatus(p.dir, { fresh })));
  return profiles.map((p, i) => ({ ...p, ...st[i] }));
}

export async function codexSignOut(dir) {
  const profile = needProfile(dir);
  await new Promise((resolve) => {
    const p = run(['logout'], profile.dir);
    const timer = setTimeout(() => killTree(p), 20000);
    p.stdout.resume(); p.stderr.resume();
    p.on('error', () => { clearTimeout(timer); resolve(); });
    p.on('close', () => { clearTimeout(timer); resolve(); });
  });
  return { ...profile, ...(await codexAccountStatus(profile.dir, { fresh: true })) };
}

// ------------------------------------------------------------------ sign-in: one at a time, as Codex listens on a
// fixed local port for the browser to come back. Codex's app-server gives the page's address and Jimmy opens it:
// `codex login` opens it itself, which does nothing when the default browser is a Microsoft Store app.

let login = null;
const publicLogin = (l) => ({ id: l.id, dir: l.dir, state: l.state, url: l.url, message: l.message, account: l.account || null });

export function startCodexLoginFor(dir) {
  const profile = needProfile(dir);
  if (login?.state === 'waiting') cancelCodexLogin(login.id);
  const l = { id: uid('cxlogin'), dir: profile.dir, state: 'waiting', url: null, message: null, out: '' };
  login = l;
  let proc;
  try { proc = run(['app-server'], profile.dir); } catch (e) { l.state = 'error'; l.message = e.message; return publicLogin(l); }
  l.proc = proc;
  const send = (m) => { try { proc.stdin.write(`${JSON.stringify(m)}\n`); } catch { /* gone */ } };
  let buf = '';
  proc.stdout.on('data', (d) => {
    buf += d;
    for (let i; (i = buf.indexOf('\n')) >= 0;) {
      const line = buf.slice(0, i);
      buf = buf.slice(i + 1);
      let m;
      try { m = JSON.parse(line); } catch { continue; }
      if (l.state !== 'waiting') return;
      if (m.id === 1 && m.result) { send({ method: 'initialized' }); send({ id: 2, method: 'account/login/start', params: { type: 'chatgpt' } }); }
      else if (m.id === 2 && m.result?.authUrl) { l.url = m.result.authUrl; openInBrowser(l.url); }
      else if (m.error || m.id === 2) end(m.error?.message || 'Codex did not give a sign-in page. Update Codex and try again.');
      else if (m.method === 'account/login/completed') end(m.params?.success ? null : m.params?.error || 'Sign-in did not finish.');
    }
  });
  proc.stderr.on('data', (d) => { l.out = (l.out + d).slice(-8000); });
  proc.stdin.on('error', () => {});
  // Codex said how it went (why: null when signed in): its server isn't needed any more
  const end = (why) => { l.why = why; finish(0).finally(() => killTree(proc)); };
  const finish = async (code, e) => {
    clearTimeout(l.timer);
    if (l.state !== 'waiting' || l.finishing) return;
    l.finishing = true;
    const status = await codexAccountStatus(profile.dir, { fresh: true });
    if (l.state !== 'waiting') return; // canceled meanwhile
    l.account = { ...profile, ...status };
    if (status.loggedIn && !e && !l.why) { l.state = 'done'; return; }
    l.state = 'error';
    const last = l.out.replace(/https:\/\/\S+/g, '').split(/\r?\n/).map((x) => x.trim()).filter(Boolean).pop();
    l.message = e?.code === 'ENOENT' || !status.installed ? 'Codex is not installed (the "codex" command was not found). Install it from Settings › Claude Code & Codex setup.'
      : l.why || last || `Sign-in did not finish (exit code ${code}).`;
  };
  proc.on('error', (e) => finish(-1, e));
  proc.on('close', (code) => finish(code));
  send({ id: 1, method: 'initialize', params: { clientInfo: { name: 'jimmy', title: 'Jimmy - The Editor', version: '1' } } });
  l.timer = setTimeout(() => { if (l.state === 'waiting') { l.state = 'error'; l.message = 'Sign-in timed out. Try again.'; killTree(proc); } }, 10 * 60 * 1000);
  return publicLogin(l);
}
export function getCodexLogin(id) {
  if (!login || login.id !== id) throw err(404, 'That sign-in is no longer running');
  return publicLogin(login);
}
export function cancelCodexLogin(id) {
  if (!login || login.id !== id || login.state !== 'waiting') return;
  login.state = 'canceled';
  clearTimeout(login.timer);
  killTree(login.proc);
}
export const cancelAllCodexLogins = () => { if (login) cancelCodexLogin(login.id); };
