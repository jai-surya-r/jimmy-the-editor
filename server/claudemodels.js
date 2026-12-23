// The models Claude Code offers an account, asked from Claude Code itself: it is started, says what it offers in its
// answer to "initialize", and ends. No message is sent, so nothing counts towards the account's usage, no chat is
// saved, and no MCP server is started. Accounts can differ (a new model may reach one before another).
import os from 'node:os';
import { runClaude, killTree } from './accounts.js';

// the model list of an initialize answer, as the chat's model menu uses it
export const modelList = (models) => models.map((x) => ({ value: x.value, resolvedModel: x.resolvedModel, displayName: x.displayName, description: x.description, efforts: x.supportsEffort ? x.supportedEffortLevels || [] : [] }));

const running = new Set();
export function stopModelFetches() { for (const p of running) killTree(p); running.clear(); }

function ask(args, configDir, { input, done, ms = 30000 }) {
  return new Promise((resolve) => {
    let p, out = '', over = false;
    const end = (v) => { if (over) return; over = true; clearTimeout(timer); running.delete(p); resolve(v); };
    const timer = setTimeout(() => { killTree(p); end(null); }, ms);
    try { p = runClaude(args, configDir, { cwd: os.tmpdir() }); } catch { end(null); return; }
    running.add(p);
    p.stdin.on('error', () => {});
    p.stderr.on('data', () => {});
    p.stdout.on('data', (d) => {
      out += d;
      const v = done(out);
      if (v === undefined) return;
      p.stdin.end(); // it ends by itself then
      end(v);
      setTimeout(() => killTree(p), 5000).unref();
    });
    p.on('error', () => end(null));
    p.on('close', () => end(null));
    if (input) p.stdin.write(input); else p.stdin.end();
  });
}

// Resolves the account's list, or null (not installed, no answer).
export const fetchClaudeModels = (configDir) => ask(['-p', '--input-format', 'stream-json', '--output-format', 'stream-json', '--verbose', '--strict-mcp-config', '--no-session-persistence'], configDir, {
  input: `${JSON.stringify({ type: 'control_request', request_id: 'models', request: { subtype: 'initialize' } })}\n`,
  done(out) {
    for (const line of out.split('\n').slice(0, -1)) {
      let m;
      try { m = JSON.parse(line); } catch { continue; }
      if (m.type !== 'control_response' || m.response?.request_id !== 'models') continue;
      const list = m.response.response?.models;
      return Array.isArray(list) && list.length ? modelList(list) : null;
    }
    return undefined;
  },
});

export const claudeVersion = () => ask(['--version'], null, { done: (out) => /\d+\.\d+\.\d+[\w.-]*/.exec(out)?.[0] });
