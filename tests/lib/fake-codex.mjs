// A stand-in for the `codex` CLI, for tests of Codex in the chat: no Codex is started.
// - `codex debug models` prints the catalog in FAKE_CODEX_CATALOG.
// - `codex exec [resume <id>] … -` reads the prompt from stdin, appends { args, prompt } to FAKE_CODEX_LOG, writes what
//   Codex writes to its session file under CODEX_HOME (the meta line, the messages, a token_count with the chat's size
//   and the account's limits: FAKE_CODEX_LIMITS, JSON, else 42% of the 5 hours and 91% of the week) and prints the
//   JSON events of one turn.
import fs from 'node:fs';
import path from 'node:path';

const args = process.argv.slice(2);
if (args[0] === 'debug' && args[1] === 'models') {
  process.stdout.write(fs.readFileSync(process.env.FAKE_CODEX_CATALOG, 'utf8'));
  process.exit(0);
}
if (args[0] !== 'exec') process.exit(1);

let prompt = '';
process.stdin.on('data', (d) => { prompt += d; });
process.stdin.on('end', () => {
  const resume = args[1] === 'resume' ? args[2] : null;
  const id = resume || `00000000-fake-4000-8000-${String(Date.now()).slice(-12)}`;
  if (process.env.FAKE_CODEX_LOG) fs.appendFileSync(process.env.FAKE_CODEX_LOG, `${JSON.stringify({ args, prompt, cwd: process.cwd() })}\n`);
  const dir = path.join(process.env.CODEX_HOME, 'sessions', '2026', '12', '15');
  fs.mkdirSync(dir, { recursive: true });
  const file = path.join(dir, `rollout-2026-12-15T10-00-00-${id}.jsonl`);
  const line = (type, payload) => `${JSON.stringify({ timestamp: new Date().toISOString(), type, payload })}\n`;
  const now = Math.floor(Date.now() / 1000);
  const limits = process.env.FAKE_CODEX_LIMITS ? JSON.parse(process.env.FAKE_CODEX_LIMITS) : {
    limit_id: 'codex', primary: { used_percent: 42, window_minutes: 300, resets_at: now + 3600 },
    secondary: { used_percent: 91, window_minutes: 10080, resets_at: now + 3 * 86400 }, plan_type: 'plus', rate_limit_reached_type: null,
  };
  const reply = `Done: ${prompt.trim().split('\n').pop().slice(0, 60)}`;
  if (!fs.existsSync(file)) fs.writeFileSync(file, line('session_meta', { id, cwd: process.cwd(), originator: 'codex_exec' }));
  fs.appendFileSync(file, line('event_msg', { type: 'user_message', message: prompt })
    + line('event_msg', { type: 'agent_message', message: reply })
    + line('event_msg', { type: 'token_count', info: { last_token_usage: { input_tokens: 12000, cached_input_tokens: 11000, output_tokens: 345 }, model_context_window: 258400 }, rate_limits: limits }));
  const out = (o) => process.stdout.write(`${JSON.stringify(o)}\n`);
  if (!resume) out({ type: 'thread.started', thread_id: id });
  out({ type: 'turn.started' });
  out({ type: 'item.completed', item: { id: 'item_0', type: 'agent_message', text: reply } });
  out({ type: 'turn.completed', usage: { input_tokens: 12000, cached_input_tokens: 11000, output_tokens: 345 } });
});
