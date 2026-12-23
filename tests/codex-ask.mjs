// Codex in the manual modes (Ask, Edits) asks before each command: Jimmy runs the turn on `codex app-server`, and
// Codex's approval request shows as a permission card in the chat, as Claude's do. Allow runs the command, Deny
// doesn't; Auto runs on `codex exec` and never asks. A fake `codex` (tests/lib/fake-codex.mjs): nothing real starts.
//   node tests/codex-ask.mjs
import fs from 'node:fs';
import path from 'node:path';
import { WORK, PORT, ROOT, startServer, api } from './lib/server.mjs';

let failed = 0;
const ok = (c, m) => { console.log(`  ${c ? 'ok  ' : 'FAIL'}  ${m}`); if (!c) failed++; };
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const until = async (fn, ms = 15000) => { const t = Date.now(); for (;;) { const v = await fn(); if (v) return v; if (Date.now() - t > ms) return v; await sleep(100); } };
const isWin = process.platform === 'win32';

const BASE = path.join(WORK, 'codex-ask');
fs.rmSync(BASE, { recursive: true, force: true });
const HOME = path.join(BASE, 'codex-home'), BIN = path.join(BASE, 'bin'), PROJ = path.join(BASE, 'Ask Project'), LOG = path.join(BASE, 'codex.jsonl');
for (const d of [HOME, BIN, path.join(PROJ, '.claude-edit')]) fs.mkdirSync(d, { recursive: true });
fs.writeFileSync(path.join(HOME, 'auth.json'), '{"fake":true}');
const fake = path.join(ROOT, 'tests', 'lib', 'fake-codex.mjs');
if (isWin) {
  fs.writeFileSync(path.join(BIN, 'codex.cmd'), `@node "${fake}" %*\r\n`);
  fs.writeFileSync(path.join(BIN, 'claude.cmd'), '@node -e "process.stdin.resume()"\r\n');
} else {
  fs.writeFileSync(path.join(BIN, 'codex'), `#!/bin/sh\nexec node "${fake}" "$@"\n`, { mode: 0o755 });
  fs.writeFileSync(path.join(BIN, 'claude'), '#!/bin/sh\nexec node -e "process.stdin.resume()"\n', { mode: 0o755 });
}
const catalog = path.join(BASE, 'catalog.json');
fs.writeFileSync(catalog, JSON.stringify({ models: [] }));
fs.writeFileSync(path.join(PROJ, 'project.json'), JSON.stringify({ format: 'claude-edit/1', name: 'Ask Project', settings: {}, folders: [], media: [],
  sequences: [{ id: 's1', name: 's1', width: 1920, height: 1080, fps: 25, tracks: [{ id: 'v1', kind: 'video' }, { id: 'a1', kind: 'audio' }], clips: [] }] }));

const pathKey = Object.keys(process.env).find((k) => k.toUpperCase() === 'PATH') || 'PATH';
const srv = await startServer({ env: { CODEX_HOME: HOME, FAKE_CODEX_CATALOG: catalog, FAKE_CODEX_LOG: LOG, CLAUDE_CONFIG_DIR: path.join(BASE, 'claude-account'), [pathKey]: `${BIN}${path.delimiter}${process.env[pathKey]}` } });
let ws;
try {
  const { id: P } = await api('POST', '/api/projects/open', { path: PROJ });
  await api('GET', `/api/p/${P}`);
  const got = [];
  ws = new WebSocket(`ws://127.0.0.1:${PORT}/ws/chat?project=${P}`);
  ws.onmessage = (e) => got.push(JSON.parse(e.data));
  await new Promise((r, j) => { ws.onopen = r; ws.onerror = j; });
  const runs = () => (fs.existsSync(LOG) ? fs.readFileSync(LOG, 'utf8').trim().split('\n').map((l) => JSON.parse(l)) : []);
  const msgs = () => got.filter((x) => x.t === 'msg').map((x) => x.m);
  const card = () => msgs().find((m) => m.type === 'permission' && !msgs().some((a) => a.type === 'permission-answer' && a.id === m.id));
  const idle = () => until(async () => !(await api('GET', `/api/p/${P}/chat`)).busy);

  // Ask before edits: the command waits for a card
  await api('POST', `/api/p/${P}/account`, { agent: 'codex' });
  await api('POST', `/api/p/${P}/chat/start`, { mode: 'new', agent: 'codex', permissionMode: 'default' });
  await api('POST', `/api/p/${P}/chat/send`, { text: 'Please ask me before you check the project', permissionMode: 'default' });
  const c1 = await until(card);
  ok(c1 && c1.tool === 'Bash' && /vedit status/.test(c1.input?.command || ''), `Ask mode: Codex's command shows as a permission card (${c1?.tool}: ${c1?.input?.command})`);
  ok(runs().some((r) => r.args?.[0] === 'app-server'), 'the turn runs on codex app-server');
  ok((await api('GET', `/api/p/${P}/chat`)).busy, 'the chat waits for the answer');
  ws.send(JSON.stringify({ t: 'perm', id: c1?.id, r: { behavior: 'allow' } }));
  await idle();
  const done1 = msgs();
  ok(runs().some((r) => r.approval === 'accept'), 'Allow: Codex is told to run it');
  ok(done1.some((m) => m.type === 'user' && m.message?.content?.some((b) => b.type === 'tool_result' && /ok/.test(String(b.content)) && !b.is_error)), 'the command ran and its output shows');
  ok(done1.some((m) => m.type === 'result' && !m.isError), 'the turn ends normally');

  // Deny: the command is declined, the turn still ends
  got.length = 0;
  await api('POST', `/api/p/${P}/chat/send`, { text: 'ask me again before checking', permissionMode: 'default' });
  const c2 = await until(card);
  ok(!!c2, 'a second command asks again');
  ws.send(JSON.stringify({ t: 'perm', id: c2?.id, r: { behavior: 'deny' } }));
  await idle();
  ok(runs().some((r) => r.approval === 'decline'), 'Deny: Codex is told not to run it');
  ok(msgs().some((m) => m.type === 'user' && m.message?.content?.some((b) => b.type === 'tool_result' && b.is_error && /Declined/.test(String(b.content)))), 'the chat shows it was declined');
  ok(runs().filter((r) => r.args?.[0] === 'app-server').at(-1)?.args.includes('resume'), 'the same Codex thread goes on');

  // Auto: codex exec, no card
  got.length = 0;
  ws.send(JSON.stringify({ t: 'mode', mode: 'auto' }));
  await sleep(200);
  await api('POST', `/api/p/${P}/chat/send`, { text: 'ask me nothing, just check' });
  await sleep(300);
  await idle();
  ok(runs().at(-1)?.args?.[0] === 'exec' && !msgs().some((m) => m.type === 'permission'), 'Auto mode: codex exec, no card');
} finally {
  try { ws?.close(); } catch { /* closed */ }
  await srv.stop();
  fs.rmSync(BASE, { recursive: true, force: true });
}
console.log(failed ? `codex-ask: ${failed} failed` : 'codex-ask: all checks passed');
process.exit(failed ? 1 : 0);
