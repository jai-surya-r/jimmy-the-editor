// Install Codex, for real: OpenAI's own installer, started the way the setup window's Install does, on a computer
// without Codex; then the installed Codex gives a sign-in page, which Jimmy opens (written to a file here).
// Only on GitHub's machines (CI=true): it installs a program and changes PATH.
//   CI=true node tests/codex-install.mjs
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

if (process.env.CI !== 'true') { console.log('codex-install: skipped (it installs Codex on this computer; set CI=true to run it)'); process.exit(0); }
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
let failed = 0;
const ok = (c, m) => { console.log(`  ${c ? 'ok  ' : 'FAIL'}  ${m}`); if (!c) failed++; };
const base = fs.mkdtempSync(path.join(os.tmpdir(), 'codex-install-'));
process.env.JIMMY_OPEN_LOG = path.join(base, 'opened.txt');
const { installAgent, installJob, findCommand, agentStatus } = await import('../server/agents.js');
const { startCodexLoginFor, getCodexLogin, cancelCodexLogin, listCodexProfiles } = await import('../server/codexaccounts.js');

console.log(`  before: ${findCommand('codex') || 'no codex'}`);
installAgent('codex');
for (let i = 0; i < 480 && installJob('codex').state === 'running'; i++) await sleep(500);
const job = installJob('codex');
ok(job.state === 'done', `Install finishes without questions (${job.state}${job.error ? `: ${job.error}\n${job.log.slice(-8).join('\n')}` : ''})`);
const st = agentStatus().codex;
ok(st.installed && /^\d+\.\d+/.test(st.version || ''), `Codex is found (${st.version})`);
let l = startCodexLoginFor(listCodexProfiles()[0].dir);
for (let i = 0; i < 60 && l.state === 'waiting' && !l.url; i++) { await sleep(500); l = getCodexLogin(l.id); }
ok(/^https:\/\/auth\.openai\.com\//.test(l.url || ''), `the real Codex gives its sign-in page (${l.state}${l.message ? `: ${l.message}` : ''})`);
ok(fs.existsSync(process.env.JIMMY_OPEN_LOG) && fs.readFileSync(process.env.JIMMY_OPEN_LOG, 'utf8').trim() === l.url, 'and Jimmy opens it');
cancelCodexLogin(l.id);
ok(getCodexLogin(l.id).state === 'canceled', 'Cancel stops it');
await sleep(1000);
console.log(failed ? `codex-install: ${failed} failed` : 'codex-install: all checks passed');
process.exit(failed ? 1 : 0);
