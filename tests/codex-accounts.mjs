// Codex accounts, like Claude's: each a Codex home folder (~/.codex, ~/.codex-<name>). A project picks one; its chat
// runs there (CODEX_HOME), with that account's models and limits; the history lists chats from every account and a
// chat picked from another is copied over and continued; accounts are added, signed in and out, and removed (Settings
// › Codex accounts). A fake `codex` (tests/lib/fake-codex.mjs) and scratch folders: nothing real is touched.
//   node tests/codex-accounts.mjs
import fs from 'node:fs';
import path from 'node:path';
import { WORK, ROOT, startServer, api, PORT } from './lib/server.mjs';

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
let failed = 0;
const ok = (c, m) => { console.log(`  ${c ? 'ok  ' : 'FAIL'}  ${m}`); if (!c) failed++; };
const isWin = process.platform === 'win32';
const norm = (p) => path.resolve(String(p || '')).toLowerCase();

const BASE = path.join(WORK, 'codex-accounts');
fs.rmSync(BASE, { recursive: true, force: true });
const PARENT = path.join(BASE, 'home'), DEF = path.join(PARENT, '.codex'), WORKACC = path.join(PARENT, '.codex-work');
const BIN = path.join(BASE, 'bin'), PROJ = path.join(BASE, 'Accounts Project'), LOG = path.join(BASE, 'codex.jsonl'), TRASH = path.join(BASE, 'trash'), OPENED = path.join(BASE, 'opened.txt');
for (const d of [DEF, WORKACC, BIN, path.join(PROJ, '.claude-edit')]) fs.mkdirSync(d, { recursive: true });
const model = (slug, name, priority) => ({ slug, display_name: name, priority, visibility: 'list', supported_reasoning_levels: [{ effort: 'low' }, { effort: 'high' }] });
fs.writeFileSync(path.join(DEF, 'models_cache.json'), JSON.stringify({ models: [model('home-model', 'Home Model', 1)] }));
fs.writeFileSync(path.join(WORKACC, 'models_cache.json'), JSON.stringify({ models: [model('work-model', 'Work Model', 1)] }));
fs.writeFileSync(path.join(DEF, 'auth.json'), '{"fake":true}');
fs.writeFileSync(path.join(WORKACC, 'auth.json'), '{"fake":true}');
// each account's own limits, and a chat of this project made on the default account
const now = Math.floor(Date.now() / 1000);
const session = (home, id, text, used) => {
  const d = path.join(home, 'sessions', '2026', '12', '10');
  fs.mkdirSync(d, { recursive: true });
  fs.writeFileSync(path.join(d, `rollout-2026-12-10T09-00-00-${id}.jsonl`), [
    { type: 'session_meta', payload: { id, cwd: PROJ } },
    { type: 'event_msg', payload: { type: 'item_completed', item: { type: 'UserMessage', id: 'u1', content: [{ type: 'text', text }] } } },
    { type: 'event_msg', payload: { type: 'item_completed', item: { type: 'AgentMessage', id: 'a1', content: [{ type: 'Text', text: `Answer to ${text}` }] } } },
    { type: 'event_msg', payload: { type: 'task_complete' } },
    { type: 'event_msg', payload: { type: 'token_count', info: null, rate_limits: { primary: { used_percent: used, window_minutes: 300, resets_at: now + 3600 }, plan_type: used > 50 ? 'pro' : 'plus' } } },
  ].map((x) => JSON.stringify(x)).join('\n') + '\n');
};
session(DEF, 'aaaaaaaa-home-chat', 'Cut the intro', 10);
session(WORKACC, 'bbbbbbbb-work-chat', 'Grade the night shots', 70);
const fake = path.join(ROOT, 'tests', 'lib', 'fake-codex.mjs');
if (isWin) fs.writeFileSync(path.join(BIN, 'codex.cmd'), `@node "${fake}" %*\r\n`);
else fs.writeFileSync(path.join(BIN, 'codex'), `#!/bin/sh\nexec node "${fake}" "$@"\n`, { mode: 0o755 });
fs.writeFileSync(path.join(PROJ, 'project.json'), JSON.stringify({ format: 'claude-edit/1', name: 'Accounts Project', settings: {}, folders: [], media: [],
  sequences: [{ id: 's1', name: 's1', width: 1920, height: 1080, fps: 25, tracks: [{ id: 'v1', kind: 'video' }, { id: 'a1', kind: 'audio' }], clips: [] }] }));
fs.writeFileSync(path.join(BASE, 'catalog.json'), JSON.stringify({ models: [] })); // `codex debug models` gives nothing: each cache is used

const pathKey = Object.keys(process.env).find((k) => k.toUpperCase() === 'PATH') || 'PATH';
const srv = await startServer({ env: { CODEX_HOME: DEF, JIMMY_CODEX_ACCOUNTS_DIR: PARENT, JIMMY_TRASH_DIR: TRASH, JIMMY_OPEN_LOG: OPENED, FAKE_CODEX_LOG: LOG, FAKE_CODEX_CATALOG: path.join(BASE, 'catalog.json'),
  CLAUDE_CONFIG_DIR: path.join(BASE, 'claude-account'), [pathKey]: `${BIN}${path.delimiter}${process.env[pathKey]}` } });
try {
  const state = await api('GET', '/api/state');
  ok(state.codexProfiles?.length === 2 && state.codexProfiles[0].isDefault && norm(state.codexProfiles[1].dir) === norm(WORKACC) && state.codexProfiles[1].name === 'work',
    `both Codex accounts are found (${(state.codexProfiles || []).map((p) => p.name).join(', ')})`);
  const accts = (await api('GET', '/api/codex-accounts?fresh=1')).accounts;
  ok(accts.every((a) => a.loggedIn) && accts.find((a) => a.name === 'work')?.plan === 'pro', `each says it's signed in, with its plan (${accts.map((a) => `${a.name}: ${a.loggedIn ? a.plan : 'out'}`).join(', ')})`);

  const { id: P } = await api('POST', '/api/projects/open', { path: PROJ });
  await api('GET', `/api/p/${P}`);
  await api('POST', `/api/p/${P}/account`, { agent: 'codex' });
  let chat = await api('GET', `/api/p/${P}/chat`);
  const values = (i) => (i?.models || []).map((m) => m.value);
  ok(values(chat).includes('home-model') && !values(chat).includes('work-model'), `on the default account: its models (${values(chat).join(', ')})`);
  ok(chat.limits?.unifiedWindows?.five_hour?.utilization === 0.1, 'and its limits (10%)');

  const r = await api('POST', `/api/p/${P}/account`, { codexDir: WORKACC });
  ok(norm(r.codexDir) === norm(WORKACC), 'the project picks the work account');
  chat = await api('GET', `/api/p/${P}/chat`);
  ok(values(chat).includes('work-model') && !values(chat).includes('home-model'), `the menu shows the work account's models (${values(chat).join(', ')})`);
  ok(chat.limits?.unifiedWindows?.five_hour?.utilization === 0.7 && chat.limits.plan === 'pro', `and its limits (${Math.round((chat.limits?.unifiedWindows?.five_hour?.utilization || 0) * 100)}%, ${chat.limits?.plan})`);
  ok(norm((await api('GET', `/api/p/${P}/terminal`)).codexDir) === norm(WORKACC), 'the panel is told which account (for its menu)');

  // a message runs on the work account
  await api('POST', `/api/p/${P}/chat/start`, { mode: 'new', agent: 'codex' });
  await api('POST', `/api/p/${P}/chat/send`, { text: 'Trim the end' });
  for (let i = 0; i < 100 && (await api('GET', `/api/p/${P}/chat`)).busy !== false; i++) await sleep(100);
  for (let i = 0; i < 50 && !(await api('GET', `/api/p/${P}/chat`)).sessionId; i++) await sleep(100);
  const runs = () => fs.readFileSync(LOG, 'utf8').trim().split('\n').map((l) => JSON.parse(l));
  ok(norm(runs().at(-1)?.home) === norm(WORKACC), `Codex runs with the work account's folder (CODEX_HOME ${runs().at(-1)?.home})`);
  const newId = (await api('GET', `/api/p/${P}/chat`)).sessionId;
  ok(fs.readdirSync(path.join(WORKACC, 'sessions', '2026', '12', '15')).some((f) => f.endsWith(`${newId}.jsonl`)), "and the chat is saved in that account's folder");

  // the history: chats from both accounts, each with its account's name
  const hist = (await api('GET', `/api/p/${P}/chats`)).chats;
  const home = hist.find((c) => c.id === 'aaaaaaaa-home-chat'), work = hist.find((c) => c.id === 'bbbbbbbb-work-chat');
  ok(hist.length === 3 && home?.accounts.join() === 'Default' && work?.accounts.join() === 'work', `the history lists chats from every Codex account (${hist.map((c) => `${c.title} [${c.accounts}]`).join('; ')})`);
  // picking the default account's chat while the project is on work: copied over and continued there
  await api('POST', `/api/p/${P}/chat/start`, { mode: 'resume', sessionId: 'aaaaaaaa-home-chat', agent: 'codex' });
  ok(fs.existsSync(path.join(WORKACC, 'sessions', '2026', '12', '10', 'rollout-2026-12-10T09-00-00-aaaaaaaa-home-chat.jsonl')), "a chat from the other account is copied to this one's folder");
  await api('POST', `/api/p/${P}/chat/send`, { text: 'And the music' });
  for (let i = 0; i < 100 && (await api('GET', `/api/p/${P}/chat`)).busy !== false; i++) await sleep(100);
  await sleep(300);
  const last = runs().at(-1);
  ok(last.args.includes('aaaaaaaa-home-chat') && norm(last.home) === norm(WORKACC), 'and continues there, on the work account');
  ok((await api('GET', `/api/p/${P}/chats`)).chats.find((c) => c.id === 'aaaaaaaa-home-chat')?.accounts.length === 2, '…the history then names both accounts for it');

  // Chat tools: the work account's MCP servers and ChatGPT apps, switched off for its chats (as -c overrides)
  fs.writeFileSync(path.join(WORKACC, 'mcp.json'), JSON.stringify([{ name: 'frame_tool', enabled: true }, { name: 'off_in_codex', enabled: false }]));
  let tools = await api('GET', `/api/p/${P}/chat/tools`);
  ok(tools.agent === 'codex' && tools.mcp.map((x) => x.name).join() === 'ChatGPT apps,frame_tool' && tools.mcp.every((x) => x.on), `Chat tools lists the account's MCP servers and ChatGPT apps (${tools.mcp.map((x) => x.name).join(', ')})`);
  await api('POST', `/api/p/${P}/chat/tools`, { kind: 'mcp', name: 'frame_tool', on: false });
  await api('POST', `/api/p/${P}/chat/tools`, { kind: 'mcp', name: 'ChatGPT apps', on: false });
  tools = await api('GET', `/api/p/${P}/chat/tools`);
  ok(tools.mcp.every((x) => !x.on), '…both can be switched off');
  await api('POST', `/api/p/${P}/chat/send`, { text: 'Add a title' });
  for (let i = 0; i < 100 && (await api('GET', `/api/p/${P}/chat`)).busy !== false; i++) await sleep(100);
  await sleep(300);
  let la = runs().at(-1).args.join(' ');
  ok(/mcp_servers\.frame_tool\.enabled=false/.test(la) && /features\.apps=false/.test(la) && !/model_auto_compact/.test(la), `…and the next message runs without them (${la.match(/-c \S+=false/g)?.join(' ')})`);
  await api('POST', `/api/p/${P}/chat/tools`, { kind: 'mcp', name: 'frame_tool', on: true });
  await api('POST', `/api/p/${P}/chat/tools`, { kind: 'mcp', name: 'ChatGPT apps', on: true });
  // Compact: a short turn that makes Codex compact the chat now (no "done" message, a note in the chat)
  await api('POST', `/api/p/${P}/chat/send`, { text: '/compact' });
  for (let i = 0; i < 100 && (await api('GET', `/api/p/${P}/chat`)).busy !== false; i++) await sleep(100);
  await sleep(300);
  la = runs().at(-1);
  const clog = (await api('GET', `/api/p/${P}/chat`)).log || [];
  ok(la.args.join(' ').includes('model_auto_compact_token_limit=1000') && /^Jimmy compacted this chat/.test(la.prompt) && !/frame_tool/.test(la.args.join(' ')), 'Compact: Codex compacts the chat now (its compact limit lowered for one short turn)');

  // New project with Codex on the work account
  const np = await api('POST', '/api/projects', { name: 'Codex New', location: BASE, agent: 'codex', codexAccount: WORKACC, useTemplate: false });
  const npT = await api('GET', `/api/p/${np.id}/terminal`);
  ok(npT.agent === 'codex' && norm(npT.codexDir) === norm(WORKACC), `a new project can start on Codex, on a picked Codex account (${npT.agent}, ${path.basename(npT.codexDir || '')})`);

  // Settings › Codex accounts: add one, sign in, sign out
  const added = (await api('POST', '/api/codex-accounts', { name: 'Personal Stuff' })).account;
  ok(added?.name === 'personal-stuff' && fs.existsSync(path.join(PARENT, '.codex-personal-stuff', 'config.toml')), `Add: a new ~/.codex-personal-stuff folder (${added?.dir})`);
  ok((await api('GET', '/api/state')).codexProfiles.length === 3, '…listed with the others');
  let lg = (await api('POST', '/api/codex-accounts/login', { dir: added.dir })).login;
  ok(lg.state === 'waiting', 'Sign in starts Codex\'s own sign-in');
  for (let i = 0; i < 50 && lg.state === 'waiting'; i++) { await sleep(200); lg = (await api('GET', `/api/codex-accounts/login/${lg.id}`)).login; }
  ok(lg.state === 'done' && lg.account?.loggedIn && /auth\.example\.test/.test(lg.url || ''), `…and finishes signed in, with the page's link for "didn't open" (${lg.state} ${lg.url})`);
  const opened = () => (fs.existsSync(OPENED) ? fs.readFileSync(OPENED, 'utf8').trim().split('\n') : []);
  ok(opened().length === 1 && opened()[0] === lg.url, `Jimmy opens the page itself, once (${opened().join(' ')})`);
  const out = (await api('POST', '/api/codex-accounts/logout', { dir: added.dir })).account;
  ok(out.loggedIn === false && !fs.existsSync(path.join(added.dir, 'auth.json')), 'Sign out');
  fs.writeFileSync(path.join(added.dir, 'login-fails'), '');
  lg = (await api('POST', '/api/codex-accounts/login', { dir: added.dir })).login;
  for (let i = 0; i < 50 && lg.state === 'waiting'; i++) { await sleep(200); lg = (await api('GET', `/api/codex-accounts/login/${lg.id}`)).login; }
  ok(lg.state === 'error' && lg.message === 'Access denied', `a refused sign-in says why (${lg.state}: ${lg.message})`);
  const agents = await api('GET', '/api/agents');
  ok(agents.codexAccounts?.length === 3 && agents.codexAccounts.some((a) => a.loggedIn), 'the setup window is told about every Codex account');
  const dup = await fetch(`http://127.0.0.1:${PORT}/api/codex-accounts`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ name: 'work' }) });
  ok(dup.status === 409, `an account name that's taken is refused (${dup.status})`);

  // Remove: the work account goes to the bin; the project goes back to the default
  const settings = await api('POST', '/api/settings', { codexHomeDir: WORKACC });
  ok(settings, 'the default for new projects can be set (Settings)');
  const rm = await api('POST', '/api/codex-accounts/remove', { dir: WORKACC });
  ok(!fs.existsSync(WORKACC) && fs.existsSync(path.join(TRASH, '.codex-work')), 'Remove: signed out and its folder moved to the Recycle Bin / Trash');
  ok(rm.projects === 2 && rm.stopped === 1, `its chat ended and the project let go of it (${rm.stopped} chat, ${rm.projects} project)`);
  const after = await api('GET', `/api/p/${P}/terminal`);
  ok(norm(after.codexDir) === norm(DEF) && !(await api('GET', '/api/state')).codexHomeDir, 'the project is back on the default account, and so is Settings');
  const defRm = await fetch(`http://127.0.0.1:${PORT}/api/codex-accounts/remove`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ dir: DEF }) });
  ok(defRm.status === 400 && fs.existsSync(DEF), `the default account can't be removed (${defRm.status})`);
} finally {
  await srv.stop();
  await sleep(300);
  fs.rmSync(BASE, { recursive: true, force: true });
}
console.log(failed ? `codex-accounts: ${failed} failed` : 'codex-accounts: all checks passed');
process.exit(failed ? 1 : 0);
