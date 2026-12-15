// Switching a project between Claude and Codex switches the chat's model menu at once, even with a Claude chat open,
// and the Codex list follows what Codex itself offers (its cache first, then `codex debug models`, pushed to the
// panel when it changes). A fake `codex` and `claude` on PATH and a scratch Codex folder: nothing real is started.
//   node tests/codex-models.mjs
import fs from 'node:fs';
import path from 'node:path';
import { WORK, PORT, startServer, api } from './lib/server.mjs';

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
let failed = 0;
const ok = (c, m) => { console.log(`  ${c ? 'ok  ' : 'FAIL'}  ${m}`); if (!c) failed++; };
const isWin = process.platform === 'win32';

const BASE = path.join(WORK, 'codex-models');
fs.rmSync(BASE, { recursive: true, force: true });
const HOME = path.join(BASE, 'codex-home'), BIN = path.join(BASE, 'bin'), PROJ = path.join(BASE, 'Codex Models Project');
for (const d of [HOME, BIN, path.join(PROJ, '.claude-edit')]) fs.mkdirSync(d, { recursive: true });
const level = (effort) => ({ effort, description: effort });
const model = (slug, name, priority, visibility = 'list', efforts = ['low', 'medium', 'high']) =>
  ({ slug, display_name: name, description: `${name} model`, priority, visibility, supported_reasoning_levels: efforts.map(level) });
// what Codex had cached, and what it says now (a new model, one gone, and a level of its own)
fs.writeFileSync(path.join(HOME, 'models_cache.json'), JSON.stringify({ fetched_at: '2026-01-01T00:00:00Z', models: [
  model('fake-b', 'Fake B', 2), model('fake-a', 'Fake A', 1), model('fake-hidden', 'Fake Hidden', 3, 'hide'), model('fake-old', 'Fake Old', 4)] }));
const catalog = path.join(BASE, 'catalog.json');
fs.writeFileSync(catalog, JSON.stringify({ models: [model('fake-a', 'Fake A', 1), model('fake-b', 'Fake B', 2), model('fake-new', 'Fake New', 3, 'list', ['low', 'ultra'])] }));
fs.writeFileSync(path.join(HOME, 'config.toml'), 'model = "fake-b"\n\n[projects.x]\nmodel = "not-this"\n');
// fake agents: codex prints the catalog for `debug models`; claude just waits (a chat that is open and idle)
if (isWin) {
  fs.writeFileSync(path.join(BIN, 'codex.cmd'), `@echo off\r\nif "%1"=="debug" if "%2"=="models" (type "${catalog}" & exit /b 0)\r\nexit /b 1\r\n`);
  fs.writeFileSync(path.join(BIN, 'claude.cmd'), '@node -e "process.stdin.resume()"\r\n');
} else {
  fs.writeFileSync(path.join(BIN, 'codex'), `#!/bin/sh\nif [ "$1" = debug ] && [ "$2" = models ]; then cat "${catalog}"; exit 0; fi\nexit 1\n`, { mode: 0o755 });
  fs.writeFileSync(path.join(BIN, 'claude'), '#!/bin/sh\nexec node -e "process.stdin.resume()"\n', { mode: 0o755 });
}
fs.writeFileSync(path.join(PROJ, 'project.json'), JSON.stringify({ format: 'claude-edit/1', name: 'Codex Models Project', settings: {}, folders: [], media: [],
  sequences: [{ id: 's1', name: 's1', width: 1920, height: 1080, fps: 25, tracks: [{ id: 'v1', kind: 'video' }, { id: 'a1', kind: 'audio' }], clips: [] }] }));

const pathKey = Object.keys(process.env).find((k) => k.toUpperCase() === 'PATH') || 'PATH';
const srv = await startServer({ env: { CODEX_HOME: HOME, CLAUDE_CONFIG_DIR: path.join(BASE, 'claude-account'), [pathKey]: `${BIN}${path.delimiter}${process.env[pathKey]}` } });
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
} finally {
  try { ws?.close(); } catch { /* closed */ }
  await srv.stop();
  fs.rmSync(BASE, { recursive: true, force: true });
}
console.log(failed ? `codex-models: ${failed} failed` : 'codex-models: all checks passed');
process.exit(failed ? 1 : 0);
