// Switching a project between Claude and Codex switches the chat's model menu at once, even with a Claude chat open,
// and the Codex list follows what Codex itself offers (its cache first, then `codex debug models`, pushed to the
// panel when it changes). A Codex chat shows Codex's usage limits and its size, Codex is told where the project's IP
// kit is, and its AGENTS.md has a section on its own tools. A fake `codex` (tests/lib/fake-codex.mjs) and `claude` on
// PATH, a scratch Codex folder and data folder: nothing real is started.
//   node tests/codex-models.mjs
import fs from 'node:fs';
import path from 'node:path';
import { WORK, PORT, ROOT, startServer, api } from './lib/server.mjs';

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
let failed = 0;
const ok = (c, m) => { console.log(`  ${c ? 'ok  ' : 'FAIL'}  ${m}`); if (!c) failed++; };
const isWin = process.platform === 'win32';

const BASE = path.join(WORK, 'codex-models');
fs.rmSync(BASE, { recursive: true, force: true });
const HOME = path.join(BASE, 'codex-home'), BIN = path.join(BASE, 'bin'), PROJ = path.join(BASE, 'Codex Models Project'), DATA = path.join(BASE, 'data');
const KIT = path.join(DATA, 'kits', 'Test IP'), LOG = path.join(BASE, 'codex-prompts.jsonl');
for (const d of [HOME, BIN, path.join(PROJ, '.claude-edit'), path.join(KIT, 'skills')]) fs.mkdirSync(d, { recursive: true });
fs.writeFileSync(path.join(KIT, 'kit.json'), JSON.stringify({ name: 'Test IP' }));
// what Codex noted last time it ran (before Jimmy started any Codex chat): 10% of the 5 hours used
const old = path.join(HOME, 'sessions', '2026', '12', '14');
fs.mkdirSync(old, { recursive: true });
fs.writeFileSync(path.join(old, 'rollout-2026-12-14T09-00-00-elsewhere.jsonl'), [{ type: 'session_meta', payload: { id: 'elsewhere', cwd: BASE } },
  { type: 'event_msg', payload: { type: 'token_count', info: null, rate_limits: { primary: { used_percent: 10, window_minutes: 300, resets_at: Math.floor(Date.now() / 1000) + 7200 }, secondary: { used_percent: 20, window_minutes: 10080, resets_at: Math.floor(Date.now() / 1000) + 86400 }, plan_type: 'plus' } } }]
  .map((x) => JSON.stringify(x)).join('\n') + '\n');
const level = (effort) => ({ effort, description: effort });
const model = (slug, name, priority, visibility = 'list', efforts = ['low', 'medium', 'high']) =>
  ({ slug, display_name: name, description: `${name} model`, priority, visibility, supported_reasoning_levels: efforts.map(level) });
// what Codex had cached, and what it says now (a new model, one gone, and a level of its own)
fs.writeFileSync(path.join(HOME, 'models_cache.json'), JSON.stringify({ fetched_at: '2026-01-01T00:00:00Z', models: [
  model('fake-b', 'Fake B', 2), model('fake-a', 'Fake A', 1), model('fake-hidden', 'Fake Hidden', 3, 'hide'), model('fake-old', 'Fake Old', 4)] }));
const catalog = path.join(BASE, 'catalog.json');
fs.writeFileSync(catalog, JSON.stringify({ models: [model('fake-a', 'Fake A', 1), model('fake-b', 'Fake B', 2), model('fake-new', 'Fake New', 3, 'list', ['low', 'ultra'])] }));
fs.writeFileSync(path.join(HOME, 'config.toml'), 'model = "fake-b"\n\n[projects.x]\nmodel = "not-this"\n');
// fake agents: codex (tests/lib/fake-codex.mjs); claude just waits (a chat that is open and idle)
const fake = path.join(ROOT, 'tests', 'lib', 'fake-codex.mjs');
if (isWin) {
  fs.writeFileSync(path.join(BIN, 'codex.cmd'), `@node "${fake}" %*\r\n`);
  fs.writeFileSync(path.join(BIN, 'claude.cmd'), '@node -e "process.stdin.resume()"\r\n');
} else {
  fs.writeFileSync(path.join(BIN, 'codex'), `#!/bin/sh\nexec node "${fake}" "$@"\n`, { mode: 0o755 });
  fs.writeFileSync(path.join(BIN, 'claude'), '#!/bin/sh\nexec node -e "process.stdin.resume()"\n', { mode: 0o755 });
}
fs.writeFileSync(path.join(PROJ, 'project.json'), JSON.stringify({ format: 'claude-edit/1', name: 'Codex Models Project', ip: 'Test IP', settings: {}, folders: [], media: [],
  sequences: [{ id: 's1', name: 's1', width: 1920, height: 1080, fps: 25, tracks: [{ id: 'v1', kind: 'video' }, { id: 'a1', kind: 'audio' }], clips: [] }] }));

const pathKey = Object.keys(process.env).find((k) => k.toUpperCase() === 'PATH') || 'PATH';
const srv = await startServer({ env: { CODEX_HOME: HOME, JIMMY_DATA_DIR: DATA, FAKE_CODEX_CATALOG: catalog, FAKE_CODEX_LOG: LOG, CLAUDE_CONFIG_DIR: path.join(BASE, 'claude-account'), [pathKey]: `${BIN}${path.delimiter}${process.env[pathKey]}` } });
let ws;
try {
  const { id: P } = await api('POST', '/api/projects/open', { path: PROJ });
  await api('GET', `/api/p/${P}`);
  const got = [];
  ws = new WebSocket(`ws://127.0.0.1:${PORT}/ws/chat?project=${P}`);
  ws.onmessage = (e) => got.push(JSON.parse(e.data));
  await new Promise((r, j) => { ws.onopen = r; ws.onerror = j; });
  const values = (info) => (info?.models || []).map((m) => m.value);

  const claude = await api('POST', `/api/p/${P}/chat/start`, { mode: 'new', agent: 'claude' });
  ok(claude.running && claude.agent === 'claude', 'a Claude chat is open');
  ok(!values(claude).some((v) => v.startsWith('fake-')), 'with no Codex models in its menu');

  got.length = 0;
  const sw = await api('POST', `/api/p/${P}/account`, { agent: 'codex' });
  ok(sw.agent === 'codex' && sw.chatBusy === false, 'switching to Codex with the chat idle takes effect now');
  const cx = await api('GET', `/api/p/${P}/chat`);
  ok(cx.agent === 'codex' && !cx.running, `the chat is Codex's (${cx.agent}), the Claude chat put aside`);
  const w0 = cx.limits?.unifiedWindows || {};
  ok(w0.five_hour?.utilization === 0.1 && w0.seven_day?.utilization === 0.2 && cx.limits.plan === 'plus', `Codex's limits show before its first chat, as Codex last noted them (${JSON.stringify(w0.five_hour)})`);
  ok(values(cx).includes('fake-a') && values(cx).includes('fake-b'), `the menu lists Codex's models (${values(cx).join(', ')})`);
  ok(!values(cx).some((v) => /opus|sonnet|haiku|default/.test(v)), 'and no Claude ones');
  ok(!values(cx).includes('fake-hidden'), 'models Codex hides are left out');
  ok(cx.models[0].value === '' && /Fake B/.test(cx.models[0].displayName), `Default names Codex's own default (${cx.models[0].displayName})`);
  ok(got.some((m) => m.t === 'reset' && m.info?.agent === 'codex'), 'the open panel is told at once');

  // the list Codex gives now replaces its cache's: pushed to the open panel
  let pushed = null;
  for (let i = 0; i < 100 && !pushed; i++) {
    pushed = got.find((m) => m.t === 'status' && values(m.info).includes('fake-new'));
    if (!pushed) await sleep(100);
  }
  ok(!!pushed, "Codex's current list reaches the open panel by itself");
  const now = await api('GET', `/api/p/${P}/chat`);
  ok(values(now).includes('fake-new') && !values(now).includes('fake-old'), `a new model appears and a removed one goes (${values(now).join(', ')})`);
  ok(now.models.find((m) => m.value === 'fake-new')?.efforts.includes('ultra'), "a model keeps Codex's own effort levels (ultra)");
  ok(values(now).indexOf('fake-a') < values(now).indexOf('fake-b'), "in Codex's order");

  await api('POST', `/api/p/${P}/account`, { agent: 'claude' });
  const back = await api('GET', `/api/p/${P}/chat`);
  ok(back.agent === 'claude' && !values(back).some((v) => v.startsWith('fake-')), 'switching back brings back the Claude models');

  // a Claude chat still replying keeps its agent until it ends
  await api('POST', `/api/p/${P}/chat/start`, { mode: 'new', agent: 'claude' });
  await api('POST', `/api/p/${P}/chat/send`, { text: 'hello' });
  const busy = await api('POST', `/api/p/${P}/account`, { agent: 'codex' });
  const mid = await api('GET', `/api/p/${P}/chat`);
  ok(busy.chatBusy === true && mid.agent === 'claude' && mid.running, 'a chat still replying stays as it is (the switch waits for the next chat)');
  const next = await api('POST', `/api/p/${P}/chat/start`, { mode: 'new', agent: 'codex' });
  ok(next.agent === 'codex' && values(next).includes('fake-a'), 'and the next chat is Codex with its models');

  // a Codex reply: its size and the account's limits come from Codex's session file
  const turn = async (text) => {
    await api('POST', `/api/p/${P}/chat/send`, { text });
    for (let i = 0; i < 150; i++) { const x = await api('GET', `/api/p/${P}/chat`); if (x.sessionId && !x.busy) return x; await sleep(100); }
    return api('GET', `/api/p/${P}/chat`);
  };
  const a = await turn('Trim the intro');
  ok(a.context === 12345 && a.contextWindow === 258400, `the chat's size comes from Codex (${a.context} of ${a.contextWindow})`);
  const w = a.limits?.unifiedWindows || {};
  ok(w.five_hour?.utilization === 0.42 && w.seven_day?.utilization === 0.91, `and the limits after the reply (${Math.round((w.five_hour?.utilization || 0) * 100)}% session, ${Math.round((w.seven_day?.utilization || 0) * 100)}% week)`);
  ok(a.limits?.status === 'allowed_warning' && a.limits.rateLimitType === 'seven_day', 'past 90% of a window: the near-limit warning');
  const prompts = () => fs.readFileSync(LOG, 'utf8').trim().split('\n').map((l) => JSON.parse(l));
  const first = prompts().at(-1);
  ok(first.prompt.includes('Test IP'.replace(' ', ' ')) && first.prompt.includes('SKILL.md') && /Trim the intro$/.test(first.prompt.trim()), "Codex's first message says where the project's IP kit is");
  await turn('Now the outro');
  const second = prompts().at(-1);
  ok(second.args.includes('resume') && !second.prompt.includes('SKILL.md'), 'later messages continue the thread without it');
  const agents = fs.readFileSync(path.join(PROJ, 'AGENTS.md'), 'utf8');
  ok(agents.includes('## You are Codex in Jimmy') && /view_image/.test(agents), "AGENTS.md tells Codex its own tools (view_image, apply_patch)");
  ok(!fs.existsSync(path.join(PROJ, 'CLAUDE.md')) || !fs.readFileSync(path.join(PROJ, 'CLAUDE.md'), 'utf8').includes('You are Codex'), "CLAUDE.md doesn't");

  // commands show without the shell they were wrapped in
  const steps = (log) => (log || []).flatMap((m) => (m.type === 'assistant' ? m.message.content : [])).filter((b) => b.type === 'tool_use');
  const liveSteps = steps(got.filter((m) => m.t === 'msg' || m.t === 'message' || m.m).map((m) => m.m || m.msg || m.message).filter(Boolean));
  const shownCmd = liveSteps.at(-1)?.input?.command;
  ok(shownCmd === 'vedit status', `a command reads as Codex ran it, without the PowerShell wrapper (${shownCmd})`);

  // the history list: Codex's own chats for this project, titled by what was asked (not the IP kit note)
  const sid = a.sessionId;
  await api('POST', `/api/p/${P}/chat/start`, { mode: 'new', agent: 'codex' });
  const hist = await api('GET', `/api/p/${P}/chats`);
  ok(hist.agent === 'codex' && hist.chats.length === 1 && hist.chats[0].id === sid, `the history lists the project's Codex chats (${hist.chats.map((c) => c.id).join(', ')})`);
  ok(hist.chats[0]?.title === 'Trim the intro', `titled by its first message (${hist.chats[0]?.title})`);
  // picking it brings the whole chat back: both messages, the steps and the replies
  got.length = 0;
  const back2 = await api('POST', `/api/p/${P}/chat/start`, { mode: 'resume', sessionId: sid, agent: 'codex' });
  const reset = got.find((m) => m.t === 'reset');
  const said = (reset?.log || []).filter((m) => m.type === 'user' && m.message.content.some((b) => b.type === 'text')).map((m) => m.message.content[0].text);
  const replies = (reset?.log || []).filter((m) => m.type === 'assistant' && m.message.content.some((b) => b.type === 'text'));
  ok(back2.sessionId === sid && said.join('|') === 'Trim the intro|Now the outro' && replies.length === 2, `the picked chat opens with its history (${said.join(' | ')}; ${replies.length} replies)`);
  ok(steps(reset?.log).length === 2 && steps(reset?.log).every((b) => b.input.command === 'vedit status'), `with its steps, tidy (${steps(reset?.log).map((b) => b.input.command).join(', ')})`);
  await turn('And the music');
  ok(prompts().at(-1).args.includes(sid), 'and continues that same Codex thread');
  // chats saved by older Codex versions still open
  const oldFile = path.join(HOME, 'sessions', '2026', '12', '13', 'rollout-2026-12-13T09-00-00-oldfmt.jsonl');
  fs.mkdirSync(path.dirname(oldFile), { recursive: true });
  fs.writeFileSync(oldFile, [{ type: 'session_meta', payload: { id: 'oldfmt', cwd: PROJ } }, { type: 'event_msg', payload: { type: 'user_message', message: 'Old question' } }, { type: 'event_msg', payload: { type: 'agent_message', message: 'Old answer' } }].map((x) => JSON.stringify(x)).join('\n') + '\n');
  got.length = 0;
  await api('POST', `/api/p/${P}/chat/start`, { mode: 'resume', sessionId: 'oldfmt', agent: 'codex' });
  const oldLog = got.find((m) => m.t === 'reset')?.log || [];
  ok(oldLog.length === 2 && oldLog[1].message.content[0].text === 'Old answer', 'a chat in the older format opens too');
} finally {
  try { ws?.close(); } catch { /* closed */ }
  await srv.stop();
  fs.rmSync(BASE, { recursive: true, force: true });
}
console.log(failed ? `codex-models: ${failed} failed` : 'codex-models: all checks passed');
process.exit(failed ? 1 : 0);
