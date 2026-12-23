// OpenAI Codex as the project's agent, instead of Claude Code. The chat runs one `codex exec --json` per
// message (resuming the same thread), and its events are translated into the same log messages the Claude
// chat produces, so the chat panel renders both. Codex reads AGENTS.md (the same managed block as CLAUDE.md).
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawn } from 'node:child_process';
import { readJsonSafe } from './util.js';

const isWin = process.platform === 'win32';
// A Codex account is a Codex home folder (CODEX_HOME): ~/.codex, or another one such as ~/.codex-work (codexaccounts.js).
// home: the account's folder; none = the default (CODEX_HOME as Jimmy was started with, else ~/.codex).
export const codexHome = (home) => home || process.env.CODEX_HOME || path.join(os.homedir(), '.codex');
export const codexEnv = (env, home) => { if (home) env.CODEX_HOME = home; return env; };
const same = (a, b) => {
  const n = (p) => { try { return fs.realpathSync.native(p).toLowerCase(); } catch { return path.resolve(p).toLowerCase(); } };
  return n(a) === n(b);
};

// The models Codex offers this account, as its own /model picker lists them (in its order), from a catalog:
// `codex debug models` output or Codex's cache of it (models_cache.json).
export function codexModels(catalog, home) {
  if (catalog === undefined) catalog = readJsonSafe(path.join(codexHome(home), 'models_cache.json'), null);
  const list = (catalog?.models || []).filter((m) => m?.slug && m.visibility === 'list')
    .sort((a, b) => (a.priority ?? 999) - (b.priority ?? 999)).map((m) => ({
      value: m.slug, displayName: m.display_name || m.slug, description: m.description || '',
      efforts: (m.supported_reasoning_levels || []).map((x) => x?.effort || x).filter((e) => typeof e === 'string' && /^[a-z]+$/.test(e)),
    }));
  const def = codexDefaultModel(home);
  const named = list.find((m) => m.value === def)?.displayName || def;
  return [{ value: '', displayName: `Default${named ? ` · ${named}` : ''}`, description: 'Your Codex default model', efforts: [] }, ...list];
}

// the model set in Codex's config.toml (`model = "…"`), if any
function codexDefaultModel(home) {
  try {
    const top = fs.readFileSync(path.join(codexHome(home), 'config.toml'), 'utf8').split(/^\s*\[/m)[0]; // before the first [table]
    return /^\s*model\s*=\s*["']([^"']+)["']/m.exec(top)?.[1] || '';
  } catch { return ''; }
}

// Asks Codex for the account's current catalog (it refreshes its cache when that is old). Resolves the list, or null.
export function fetchCodexModels(home) {
  return new Promise((resolve) => {
    let proc;
    try { proc = spawn(isWin ? 'codex debug models' : 'codex', isWin ? [] : ['debug', 'models'], { shell: isWin, windowsHide: true, cwd: os.tmpdir(), env: codexEnv({ ...process.env }, home) }); } catch { resolve(null); return; }
    let out = '';
    const timer = setTimeout(() => { try { proc.kill(); } catch { /* gone */ } }, 30000);
    proc.stdout.on('data', (d) => { out += d; });
    proc.stderr.on('data', () => {});
    proc.on('error', () => { clearTimeout(timer); resolve(null); });
    proc.on('close', (code) => {
      clearTimeout(timer);
      let catalog = null;
      try { catalog = code === 0 ? JSON.parse(out) : null; } catch { /* not JSON */ }
      resolve(Array.isArray(catalog?.models) && catalog.models.length ? codexModels(catalog, home) : null);
    });
  });
}

// Codex's own session files: ~/.codex/sessions/YYYY/MM/DD/rollout-<time>-<thread id>.jsonl, the newest first
// (`limit` of them, from the newest days).
function sessionFiles(limit = 8, home) {
  const root = path.join(codexHome(home), 'sessions');
  const out = [];
  const names = (d) => { try { return fs.readdirSync(d).sort().reverse(); } catch { return []; } };
  for (const y of names(root)) for (const m of names(path.join(root, y))) for (const d of names(path.join(root, y, m))) {
    for (const f of names(path.join(root, y, m, d))) if (f.endsWith('.jsonl')) out.push(path.join(root, y, m, d, f));
    if (out.length >= limit) return out;
  }
  return out;
}

// the file of one thread (its id ends the file name)
export function codexSessionFile(threadId, home) {
  if (!threadId) return null;
  return sessionFiles(400, home).find((f) => f.endsWith(`${threadId}.jsonl`)) || null;
}

// What Codex last noted in a session file: usage limits and how long the chat is. Codex writes a token_count event
// after each model call: { info: { last_token_usage, model_context_window }, rate_limits: { primary, secondary, plan_type, … } }.
export function codexUsage(file) {
  let text = '';
  try {
    const fd = fs.openSync(file, 'r');
    try {
      const size = fs.fstatSync(fd).size, n = Math.min(size, 512 * 1024);
      const b = Buffer.alloc(n);
      fs.readSync(fd, b, 0, n, size - n);
      text = b.toString('utf8');
    } finally { fs.closeSync(fd); }
  } catch { return null; }
  const lines = text.split('\n');
  let limits = null, context = null, contextWindow = null;
  for (let i = lines.length - 1; i >= 0 && !(limits && context); i--) {
    if (!lines[i].includes('"token_count"')) continue;
    let p; try { p = JSON.parse(lines[i]).payload; } catch { continue; }
    if (p?.type !== 'token_count') continue;
    if (!limits && p.rate_limits) limits = codexLimits(p.rate_limits);
    const last = p.info?.last_token_usage;
    if (!context && last) { context = (last.input_tokens || 0) + (last.output_tokens || 0); contextWindow = p.info.model_context_window || null; }
  }
  return limits || context ? { limits, context, contextWindow } : null;
}

// Codex's limits in the shape the chat footer shows for Claude (chats.js rate_limit_event): windows by length
// (5 hours = the session, a week), used share 0–1, reset time in seconds; "rejected" once one is reached.
export function codexLimits(rl, at = Date.now()) {
  if (!rl) return null;
  const windows = {};
  for (const w of [rl.primary, rl.secondary]) {
    if (!w || w.used_percent == null) continue;
    const key = w.window_minutes === 300 ? 'five_hour' : w.window_minutes === 10080 ? 'seven_day' : `w${w.window_minutes || 0}m`;
    windows[key] = { utilization: Math.max(0, Number(w.used_percent) || 0) / 100, resetsAt: w.resets_at || null, minutes: w.window_minutes || null };
  }
  if (!Object.keys(windows).length) return null;
  const reached = rl.rate_limit_reached_type || null;
  const full = Object.entries(windows).find(([, v]) => v.utilization >= 1);
  const near = Object.entries(windows).find(([, v]) => v.utilization >= 0.9); // an early warning, as Claude Code gives
  const which = full || near;
  return {
    unifiedWindows: windows, plan: rl.plan_type || null, at, codex: true,
    status: reached || full ? 'rejected' : near ? 'allowed_warning' : null,
    rateLimitType: which?.[0] || null, resetsAt: which?.[1].resetsAt || null,
  };
}

// The account's limits as Codex last saw them (its newest session file that has them), for the footer before a turn.
export function codexLatestLimits(home) {
  let best = null;
  for (const f of sessionFiles(6, home)) {
    let mt = 0; try { mt = fs.statSync(f).mtimeMs; } catch { continue; }
    if (best && mt <= best.mt) continue;
    const u = codexUsage(f);
    if (u?.limits) best = { mt, limits: { ...u.limits, at: mt } };
  }
  return best?.limits || null;
}

// Saved Codex sessions for this folder, newest first: { id, file }.
export function codexSessions(cwd, limit = 50, home) {
  const root = path.join(codexHome(home), 'sessions');
  const files = [];
  const walk = (d, depth) => {
    let ents = [];
    try { ents = fs.readdirSync(d, { withFileTypes: true }); } catch { return; }
    for (const e of ents.sort((a, b) => b.name.localeCompare(a.name))) {
      if (files.length >= 400) return;
      const p = path.join(d, e.name);
      if (e.isDirectory() && depth < 3) walk(p, depth + 1);
      else if (e.isFile() && e.name.endsWith('.jsonl')) files.push(p);
    }
  };
  walk(root, 0);
  const out = [];
  for (const file of files) {
    let first = '';
    try { const fd = fs.openSync(file, 'r'); const b = Buffer.alloc(16384); first = b.toString('utf8', 0, fs.readSync(fd, b, 0, b.length, 0)).split('\n')[0]; fs.closeSync(fd); } catch { continue; }
    const id = /"id":"([^"]+)"/.exec(first)?.[1];
    const dir = /"cwd":"((?:[^"\\]|\\.)*)"/.exec(first)?.[1];
    if (id && dir && same(JSON.parse(`"${dir}"`), cwd)) out.push({ id, file, home: codexHome(home) });
    if (out.length >= limit) break;
  }
  return out;
}

// What Jimmy put before a message (the IP kit note at a chat's start) isn't part of what the user said.
export const stripJimmyNote = (text) => String(text || '').replace(/^\(From Jimmy: [\s\S]*?\)\n\n/, '');

// A command as the chat shows it: without the shell it was wrapped in ("powershell.exe -Command '…'") and with
// Jimmy's vedit called by name rather than through its full install path.
export function commandLabel(cmd) {
  let c = Array.isArray(cmd) ? (cmd.length >= 3 && /^-(Command|c|lc)$|^\/c$/i.test(cmd[cmd.length - 2]) ? cmd[cmd.length - 1] : cmd.join(' ')) : String(cmd || '');
  const m = /^\s*"?[^"\s]*?(?:powershell|pwsh|bash|zsh|sh|cmd)(?:\.exe)?"?\s+(?:-NoProfile\s+|-NonInteractive\s+)*(?:-Command|-lc|-c|\/c)\s+([\s\S]+)$/i.exec(c);
  if (m) { c = m[1].trim(); if (/^'[\s\S]*'$/.test(c)) c = c.slice(1, -1).replace(/''/g, "'"); else if (/^"[\s\S]*"$/.test(c)) c = c.slice(1, -1); }
  const v = /\$(\w+)\s*=\s*'[^']*[\\/]vedit(?:\.cmd|\.mjs)?'\s*;\s*/i.exec(c);
  if (v) c = c.replace(v[0], '').replace(new RegExp(`&\\s*\\$${v[1]}\\b`, 'g'), 'vedit');
  return c.trim();
}

const fromFileUrl = (u) => { try { return u.startsWith('file:') ? decodeURIComponent(new URL(u).pathname).replace(/^\/([A-Za-z]:)/, '$1') : u; } catch { return u; } };

// One finished item of a saved session (Codex 0.177+: event_msg item_completed) → chat log messages
function historyItem(it, n) {
  const id = it.id || `h${n}`;
  const step = (name, input) => ({ type: 'assistant', message: { id: `hx-${id}`, content: [{ type: 'tool_use', id, name, input }] }, history: true });
  const result = (text, isError) => ({ type: 'user', message: { role: 'user', content: [{ type: 'tool_result', tool_use_id: id, content: String(text || '').slice(-20000), is_error: !!isError }] }, history: true });
  const text = (c) => (Array.isArray(c) ? c : []).map((b) => b?.text || '').filter(Boolean).join('\n');
  switch (it.type) {
    case 'UserMessage': { const t = stripJimmyNote(text(it.content)); return t ? [{ type: 'user', message: { role: 'user', content: [{ type: 'text', text: t }] }, history: true }] : []; }
    case 'AgentMessage': { const t = text(it.content); return t ? [{ type: 'assistant', message: { id: `h-${id}`, content: [{ type: 'text', text: t }] }, history: true }] : []; }
    case 'CommandExecution': return [step('Bash', { command: commandLabel(it.command) }), result(it.aggregated_output, it.status === 'failed' || (it.exit_code != null && it.exit_code !== 0))];
    case 'FileChange': return [step('ApplyPatch', { files: Object.entries(it.changes || {}).map(([p, c]) => `${c?.type || 'update'} ${p}`) }), result(it.status || 'done', it.status === 'failed')];
    case 'McpToolCall': return [step(it.appName && it.actionName ? `${it.appName}.${it.actionName}` : `${it.server}.${it.tool}`, it.arguments || {}), result(text(it.result?.content) || it.status, it.status === 'failed' || it.result?.isError)];
    case 'ImageView': return [step('Read', { file_path: fromFileUrl(String(it.path || '')) }), result('viewed')];
    case 'Extension': return it.kind === 'web.search' ? [step('WebSearch', { query: it.query || it.action?.url || '' }), result('done')] : [];
    default: return [];
  }
}

// A saved session as chat log messages: what was said and the steps in between, each turn ended as the live chat
// ends it. Reads both Codex's current format (items) and the older one (user_message / agent_message).
export function loadCodexHistory(file) {
  const log = [];
  let items = false, open = false;
  try {
    for (const l of fs.readFileSync(file, 'utf8').split('\n')) {
      if (!l.includes('"event_msg"')) continue;
      let m; try { m = JSON.parse(l); } catch { continue; }
      const p = m.payload || {};
      if (p.type === 'item_completed' && p.item) {
        items = true;
        const out = historyItem(p.item, log.length);
        if (out.length) open = true;
        log.push(...out);
      } else if (p.type === 'task_complete' && open) { log.push({ type: 'result', history: true }); open = false; }
      else if (!items && p.type === 'user_message' && p.message) log.push({ type: 'user', message: { role: 'user', content: [{ type: 'text', text: stripJimmyNote(p.message) }] }, history: true });
      else if (!items && p.type === 'agent_message' && p.message) log.push({ type: 'assistant', message: { id: `h${log.length}`, content: [{ type: 'text', text: p.message }] }, history: true });
    }
  } catch { /* no history */ }
  // a Compact from Jimmy (chats.js codexTurn) shows as a note, not as something the person said
  return log.map((m) => (m.type === 'user' && /^Jimmy compacted this chat/.test(m.message?.content?.[0]?.text || '') ? { type: 'note', text: 'Chat compacted', history: true } : m));
}

// The project's Codex chats for the history list, from every Codex account (accounts: [{ name, dir }]), newest first, in
// the shape of Claude's (chathistory.js projectChats): { id, title, updatedAt, size, accounts: [names], file, home }.
// A chat on two accounts (continued on another) is listed once, by its newest copy. The title is its first message.
export function codexChats(cwd, limit = 200, accounts = [{ name: 'Codex', dir: codexHome() }]) {
  const byId = new Map();
  for (const a of accounts) {
    for (const c of codexSessions(cwd, limit, a.dir)) {
      let mt = 0; try { mt = fs.statSync(c.file).mtimeMs; } catch { continue; }
      const prev = byId.get(c.id);
      const names = [...new Set([...(prev?.names || []), a.name])];
      if (!prev || mt > prev.mt) byId.set(c.id, { ...c, mt, names }); else prev.names = names;
    }
  }
  const out = [];
  for (const { id, file, home, names } of [...byId.values()].sort((a, b) => b.mt - a.mt).slice(0, limit)) {
    let st; try { st = fs.statSync(file); } catch { continue; }
    let title = '';
    try {
      const fd = fs.openSync(file, 'r');
      const b = Buffer.alloc(Math.min(st.size, 1 << 20));
      const head = b.toString('utf8', 0, fs.readSync(fd, b, 0, b.length, 0));
      fs.closeSync(fd);
      for (const l of head.split('\n')) {
        if (!l.includes('"event_msg"')) continue;
        let m; try { m = JSON.parse(l); } catch { continue; }
        const p = m.payload || {};
        const t = p.type === 'item_completed' && p.item?.type === 'UserMessage' ? (p.item.content || []).map((x) => x?.text || '').join(' ')
          : p.type === 'user_message' ? p.message : '';
        if (t) { title = stripJimmyNote(t).replace(/\s+/g, ' ').trim().slice(0, 80); break; }
      }
    } catch { /* unreadable */ }
    out.push({ id, title: title || 'Untitled chat', updatedAt: st.mtimeMs, size: st.size, accounts: names, file, home });
  }
  return out.sort((a, b) => b.updatedAt - a.updatedAt);
}

// Make a chat continuable on the account at `home`: Codex finds a thread by its file under its own sessions folder, so
// the newest copy (from whichever account) is copied there, at the same place, when this account doesn't have it.
// Returns the file on that account, or null if no account has the chat.
export function bringCodexChat(threadId, home, accounts = []) {
  if (!threadId || !/^[\w-]+$/.test(threadId)) return null;
  let newest = null;
  for (const a of [{ dir: codexHome(home) }, ...accounts]) {
    const f = codexSessionFile(threadId, a.dir);
    if (!f) continue;
    let m = 0; try { m = fs.statSync(f).mtimeMs; } catch { continue; }
    if (!newest || m > newest.m) newest = { f, m, root: path.join(codexHome(a.dir), 'sessions') };
  }
  if (!newest) return null;
  const mine = path.join(codexHome(home), 'sessions', path.relative(newest.root, newest.f));
  if (same(newest.f, mine)) return mine;
  fs.mkdirSync(path.dirname(mine), { recursive: true });
  fs.copyFileSync(newest.f, mine);
  fs.utimesSync(mine, new Date(), new Date(newest.m)); // keeps its place in the list until it's continued
  return mine;
}

const SANDBOX = { plan: 'read-only', auto: 'danger-full-access' }; // everything else: workspace-write

// The chat tools list's name for Codex's ChatGPT apps (connectors), switched with features.apps
export const CODEX_APPS = 'ChatGPT apps';
// The MCP servers a Codex account has set up (`codex mcp list --json`): [{ name, enabled }] (kept 30 s)
const mcpCache = new Map();
export function codexMcpList(home) {
  const key = codexHome(home);
  const hit = mcpCache.get(key);
  if (hit && Date.now() - hit.at < 30000) return hit.p;
  const p = new Promise((resolve, reject) => {
    const proc = spawn(isWin ? 'codex mcp list --json' : 'codex', isWin ? [] : ['mcp', 'list', '--json'], { env: codexEnv({ ...process.env }, home), shell: isWin, windowsHide: true });
    let out = '';
    const t = setTimeout(() => { try { proc.kill(); } catch { /* gone */ } }, 15000);
    proc.stdout.on('data', (d) => { out += d; });
    proc.on('error', (e) => { clearTimeout(t); reject(e); });
    proc.on('close', () => {
      clearTimeout(t);
      try { resolve(JSON.parse(out.slice(out.indexOf('['))).map((x) => ({ name: String(x.name), enabled: x.enabled !== false }))); } catch { resolve([]); }
    });
  });
  mcpCache.set(key, { at: Date.now(), p });
  p.catch(() => mcpCache.delete(key));
  return p;
}

// Run one turn: `codex exec [resume <thread>] --json … -` with the prompt on stdin. onEvent gets each JSON event.
export function runCodexTurn({ cwd, env, home, threadId, model, effort, permissionMode, images = [], prompt, config = [], onEvent, onClose }) {
  const sandbox = SANDBOX[permissionMode] || 'workspace-write';
  const args = ['exec'];
  if (threadId) args.push('resume', threadId);
  args.push('--json', '--skip-git-repo-check', '-c', `sandbox_mode=${sandbox}`, '-c', 'approval_policy=never',
    // vedit talks to the editor over http://127.0.0.1
    '-c', 'sandbox_workspace_write.network_access=true');
  if (model) args.push('-m', model);
  if (effort) args.push('-c', `model_reasoning_effort=${effort}`);
  for (const c of config) args.push('-c', c);
  for (const img of images) args.push('-i', img);
  args.push('-');
  const q = (a) => (isWin ? (/[\s"&|<>^()]/.test(a) ? `"${a.replace(/"/g, '""')}"` : a) : a);
  const proc = spawn(isWin ? `codex ${args.map(q).join(' ')}` : 'codex', isWin ? [] : args, { cwd, env: codexEnv({ ...env }, home), shell: isWin, windowsHide: true });
  let buf = '', err = '';
  proc.stdout.on('data', (d) => {
    buf += d;
    let i;
    while ((i = buf.indexOf('\n')) >= 0) {
      const line = buf.slice(0, i).trim();
      buf = buf.slice(i + 1);
      if (!line.startsWith('{')) continue;
      try { onEvent(JSON.parse(line)); } catch { /* not an event */ }
    }
  });
  proc.stderr.on('data', (d) => { err = (err + d).slice(-4000); });
  proc.on('error', (e) => { err += `\n${e.message}`; });
  proc.on('close', (code) => onClose(code, err));
  proc.stdin.on('error', () => {});
  proc.stdin.end(prompt);
  return proc;
}

// Manual mode (each command asks first): `codex exec` can't ask, so the turn runs on `codex app-server`, which sends
// an approval request for each command (and file change) it hasn't been told is safe. onApproval({ kind, command,
// cwd, reason, files }, reply) shows it; reply('accept' | 'acceptForSession' | 'decline' | 'cancel') answers it.
// The app-server's notifications are turned into the same events as `codex exec --json` prints, so the chat reads
// both alike. The sandbox is full access (Codex on Windows falls back to read-only for workspace-write): the asking
// is what guards it. Returns the process (stopping it stops the turn).
export function runCodexAppTurn({ cwd, env, home, threadId, model, effort, images = [], prompt, config = [], acceptEdits = false, onEvent, onApproval, onClose }) {
  const args = ['app-server'];
  for (const c of ['sandbox_workspace_write.network_access=true', ...config]) args.push('-c', c);
  const q = (a) => (isWin ? (/[\s"&|<>^()]/.test(a) ? `"${a.replace(/"/g, '""')}"` : a) : a);
  const proc = spawn(isWin ? `codex ${args.map(q).join(' ')}` : 'codex', isWin ? [] : args, { cwd, env: codexEnv({ ...env }, home), shell: isWin, windowsHide: true });
  let buf = '', err = '', next = 0, done = false, thread = threadId || null, turnId = null, usage = null;
  const waiting = new Map();
  const write = (m) => { try { proc.stdin.write(`${JSON.stringify(m)}\n`); } catch { /* gone */ } };
  const call = (method, params) => new Promise((resolve, reject) => { const id = ++next; waiting.set(id, { resolve, reject }); write({ id, method, params }); });
  const stop = () => {
    if (done) return;
    done = true;
    try { proc.stdin.end(); } catch { /* gone */ }
    setTimeout(() => { if (isWin && proc.pid) spawn('taskkill', ['/pid', String(proc.pid), '/t', '/f'], { windowsHide: true }); else try { proc.kill(); } catch { /* gone */ } }, 300);
  };
  // an app-server item → the shape `codex exec --json` prints
  const exec = (it) => {
    const st = it.status === 'completed' ? 'completed' : it.status === 'inProgress' ? 'in_progress' : it.status;
    switch (it.type) {
      case 'commandExecution': return { id: it.id, type: 'command_execution', command: it.command, aggregated_output: it.status === 'declined' ? 'Declined: not allowed to run.' : it.aggregatedOutput || '', exit_code: it.status === 'declined' ? 1 : it.exitCode, status: st };
      case 'agentMessage': return { id: it.id, type: 'agent_message', text: it.text };
      case 'reasoning': return { id: it.id, type: 'reasoning', text: [...(it.summary || []), ...((it.summary || []).length ? [] : it.content || [])].join('\n\n') };
      case 'fileChange': return { id: it.id, type: 'file_change', changes: (it.changes || []).map((c) => ({ kind: c.kind?.type || c.kind, path: c.path })), status: st };
      case 'mcpToolCall': return { id: it.id, type: 'mcp_tool_call', server: it.server, tool: it.tool, arguments: it.arguments, status: st };
      case 'webSearch': return { id: it.id, type: 'web_search', query: it.query };
      default: return null;
    }
  };
  const onMessage = (m) => {
    if (m.id != null && !m.method) { // an answer to one of ours
      const w = waiting.get(m.id);
      waiting.delete(m.id);
      if (w) (m.error ? w.reject(new Error(m.error.message || 'Codex refused')) : w.resolve(m.result));
      return;
    }
    const p = m.params || {};
    if (m.id != null) { // Codex asks something
      const reply = (decision) => write({ id: m.id, result: { decision } });
      if (m.method === 'item/commandExecution/requestApproval') onApproval({ kind: 'command', command: commandLabel(p.command), cwd: p.cwd, reason: p.reason || '' }, reply);
      else if (m.method === 'item/fileChange/requestApproval') { if (acceptEdits) reply('accept'); else onApproval({ kind: 'file', reason: p.reason || '', cwd: p.grantRoot || cwd }, reply); }
      else write({ id: m.id, error: { code: -32601, message: 'Jimmy does not answer this' } });
      return;
    }
    if (p.threadId && thread && p.threadId !== thread) return; // (another thread, e.g. a subagent's)
    if (m.method === 'item/started' && p.item) { const it = exec(p.item); if (it) onEvent({ type: 'item.started', item: it }); }
    else if (m.method === 'item/completed' && p.item) { const it = exec(p.item); if (it) onEvent({ type: 'item.completed', item: it }); }
    else if (m.method === 'thread/tokenUsage/updated') usage = p.tokenUsage?.last || usage;
    else if (m.method === 'error' && p.error) onEvent({ type: 'error', message: [p.error.message, p.error.additionalDetails].filter(Boolean).join(': ') });
    else if (m.method === 'turn/completed' && p.turn && (!turnId || p.turn.id === turnId)) {
      if (p.turn.status === 'failed') onEvent({ type: 'turn.failed', error: { message: p.turn.error?.message || 'Codex failed' } });
      else if (p.turn.status === 'completed') onEvent({ type: 'turn.completed', usage: { input_tokens: usage?.inputTokens || 0, cached_input_tokens: usage?.cachedInputTokens || 0, output_tokens: usage?.outputTokens || 0 } });
      stop();
    }
  };
  proc.stdout.on('data', (d) => {
    buf += d;
    let i;
    while ((i = buf.indexOf('\n')) >= 0) {
      const line = buf.slice(0, i).trim();
      buf = buf.slice(i + 1);
      if (!line.startsWith('{')) continue;
      let m;
      try { m = JSON.parse(line); } catch { continue; }
      try { onMessage(m); } catch (e) { err += `\n${e.message}`; }
    }
  });
  proc.stderr.on('data', (d) => { err = (err + d).slice(-4000); });
  proc.on('error', (e) => { err += `\n${e.message}`; });
  proc.on('close', (code) => { done = true; for (const w of waiting.values()) w.reject(new Error('Codex stopped')); waiting.clear(); onClose(code, err); });
  proc.stdin.on('error', () => {});
  (async () => {
    await call('initialize', { clientInfo: { name: 'jimmy', title: 'Jimmy', version: '1' }, capabilities: null });
    write({ method: 'initialized' });
    const opts = { cwd, sandbox: 'danger-full-access', approvalPolicy: 'untrusted', ...(model ? { model } : {}) };
    if (thread) await call('thread/resume', { threadId: thread, ...opts });
    else {
      const r = await call('thread/start', opts);
      thread = r?.thread?.id;
      onEvent({ type: 'thread.started', thread_id: thread });
    }
    const input = [{ type: 'text', text: prompt, text_elements: [] }, ...images.map((p) => ({ type: 'localImage', path: p }))];
    const r = await call('turn/start', { threadId: thread, input, ...(effort ? { effort } : {}) });
    turnId = r?.turn?.id || null;
  })().catch((e) => { if (!done) { onEvent({ type: 'turn.failed', error: { message: e.message } }); stop(); } });
  return proc;
}

// One Codex event → chat log messages (Claude stream-json shapes) and usage. `turn`: a name for this reply, since
// `codex exec` numbers each reply's items from item_0 again (the chat would file a later reply under the first).
export function codexEventToLog(e, turn = '') {
  const it = e.item && turn ? { ...e.item, id: `${turn}-${e.item.id}` } : e.item;
  const step = (name, input) => ({ type: 'assistant', message: { id: `cx-${it.id}`, content: [{ type: 'tool_use', id: it.id, name, input }] } });
  const result = (text, isError) => ({ type: 'user', message: { role: 'user', content: [{ type: 'tool_result', tool_use_id: it.id, content: String(text || '').slice(-20000), is_error: !!isError }] } });
  if (e.type === 'item.started' && it) {
    if (it.type === 'command_execution') return [step('Bash', { command: commandLabel(it.command) })];
    return [];
  }
  if (e.type === 'item.completed' && it) {
    switch (it.type) {
      case 'agent_message': return it.text ? [{ type: 'assistant', message: { id: `cx-${it.id}`, content: [{ type: 'text', text: it.text }] } }] : [];
      case 'reasoning': return it.text ? [{ type: 'assistant', message: { id: `cx-${it.id}`, content: [{ type: 'thinking', thinking: it.text }] } }] : [];
      case 'command_execution': return [result(it.aggregated_output, it.exit_code !== 0 && it.exit_code != null)];
      case 'file_change': return [step('ApplyPatch', { files: (it.changes || []).map((c) => `${c.kind} ${c.path}`) }), result(it.status, it.status === 'failed')];
      case 'mcp_tool_call': return [step(`${it.server}.${it.tool}`, it.arguments || {}), result(it.status, it.status === 'failed')];
      case 'web_search': return [step('WebSearch', { query: it.query }), result('done')];
      case 'todo_list': return [step('TodoWrite', { todos: (it.items || []).map((t) => ({ content: t.text, status: t.completed ? 'completed' : 'pending' })) }), result('')];
      case 'error': return []; // warnings (model metadata, transport fallback); a failed turn reports its own error
      default: return [];
    }
  }
  return [];
}
