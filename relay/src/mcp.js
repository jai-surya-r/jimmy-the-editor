// Claude Duet (or any Claude) as a custom connector: a small remote MCP server (Streamable HTTP, answered with plain
// JSON, no session) on the relay. Add it in Claude: Customize › Connectors › Add custom connector, URL
// https://<relay>/mcp, no sign-in, request header  Authorization: Bearer <key from Jimmy › Settings › Phone>.
// (Or the URL https://<relay>/mcp/<key> when headers can't be set.) Each key belongs to one Jimmy mailbox, so one
// Claude account's projects.
//
// Reading (status, messages) always works; telling Jimmy to do something only while remote control is on in Jimmy.

const PROTOCOLS = ['2025-11-25', '2025-06-18', '2025-03-26', '2024-11-05'];
const text = (s, isError = false) => ({ content: [{ type: 'text', text: s }], ...(isError ? { isError: true } : {}) });
const when = (t) => new Date(t).toISOString().replace('T', ' ').slice(0, 16) + ' UTC';

const TOOLS = [
  {
    name: 'jimmy_status',
    description: "Jimmy (the video editor on the user's computer): is it online, is remote control on, how many unread messages, and which projects it has.",
    inputSchema: { type: 'object', properties: {} },
    annotations: { readOnlyHint: true },
  },
  {
    name: 'jimmy_messages',
    description: "Messages from Jimmy: exports finished or failed, Claude (inside Jimmy) finished a task or needs an answer. Each has an id, project and whether it was read.",
    inputSchema: { type: 'object', properties: { unread_only: { type: 'boolean', description: 'Only unread messages (default true)' }, limit: { type: 'number', description: 'How many, newest first (default 20, at most 100)' } } },
    annotations: { readOnlyHint: true },
  },
  {
    name: 'jimmy_mark_read',
    description: 'Mark Jimmy messages as read.',
    inputSchema: { type: 'object', properties: { ids: { type: 'array', items: { type: 'number' }, description: 'Message ids' }, all: { type: 'boolean', description: 'Mark every message read' } } },
  },
  {
    name: 'jimmy_tell_claude',
    description: "Send an instruction to the Claude that works inside Jimmy on one project (it edits the video project). Only while remote control is on in Jimmy. Jimmy sends a message when that Claude is done or needs an answer.",
    inputSchema: { type: 'object', properties: { project: { type: 'string', description: 'Project name (or id) from jimmy_status' }, instruction: { type: 'string', description: 'What Claude in Jimmy should do' }, about_message: { type: 'number', description: 'Optional: the id of the Jimmy message this is about' } }, required: ['instruction'] },
  },
  {
    name: 'jimmy_answer',
    description: 'Answer a question or permission request from Claude inside Jimmy (a message of kind "ask"). Only while remote control is on in Jimmy.',
    inputSchema: { type: 'object', properties: { message_id: { type: 'number' }, decision: { type: 'string', enum: ['allow', 'deny', 'answer'], description: 'allow / deny a permission, or answer a question' }, text: { type: 'string', description: 'The answer (for "answer"), or a note with a denial' } }, required: ['message_id', 'decision'] },
  },
];

export async function mcp(relay, req, url, raw) {
  const reply = (status, body, headers = {}) => new Response(body === null ? null : JSON.stringify(body), { status, headers: { 'content-type': 'application/json', 'cache-control': 'no-store', ...headers } });
  const fromPath = /^\/mcp\/([a-f0-9]+\.[a-f0-9]+)$/.exec(url.pathname)?.[1];
  const bearer = /^Bearer (\S+)$/.exec(req.headers.get('authorization') || '')?.[1];
  const box = await relay.check(bearer || fromPath, 'mailboxes', 'connector_hash');
  if (!box) return reply(401, { error: 'Not signed in: use the connector key from Jimmy › Settings › Phone' });
  if (req.method === 'GET') return reply(405, { error: 'No event stream here: POST JSON-RPC messages' }, { allow: 'POST' });
  if (req.method === 'DELETE') return reply(200, { ok: true });
  if (req.method !== 'POST') return reply(405, { error: 'POST only' }, { allow: 'POST' });

  let msg;
  try { msg = JSON.parse(raw); } catch { return reply(400, { jsonrpc: '2.0', id: null, error: { code: -32700, message: 'Parse error' } }); }
  const batch = Array.isArray(msg);
  const out = [];
  for (const m of batch ? msg : [msg]) {
    const r = await handle(relay, box, m);
    if (r && m.id !== undefined && m.id !== null) out.push({ jsonrpc: '2.0', id: m.id, ...r });
  }
  if (!out.length) return reply(202, null);
  return reply(200, batch ? out : out[0]);
}

async function handle(relay, box, m) {
  if (!m || typeof m.method !== 'string') return { error: { code: -32600, message: 'Invalid request' } };
  if (m.method.startsWith('notifications/')) return null;
  if (m.method === 'initialize') {
    const asked = m.params?.protocolVersion;
    return { result: {
      protocolVersion: PROTOCOLS.includes(asked) ? asked : PROTOCOLS[1],
      capabilities: { tools: { listChanged: false } },
      serverInfo: { name: 'jimmy', title: 'Jimmy - The Editor', version: '1.0.0' },
      instructions: `Jimmy is a video editor on the user's computer, with its own Claude working on each project (this connector is for the "${box.label}" account). Use jimmy_status first; jimmy_messages for what Jimmy reported; jimmy_tell_claude to hand Claude in Jimmy a task; jimmy_answer when it asks something. Telling Jimmy anything only works while remote control is on in Jimmy.`,
    } };
  }
  if (m.method === 'ping') return { result: {} };
  if (m.method === 'tools/list') return { result: { tools: TOOLS } };
  if (m.method === 'tools/call') {
    try { return { result: await call(relay, box, m.params?.name, m.params?.arguments || {}) }; } catch (err) { return { result: text(err.message, true) }; }
  }
  if (m.method === 'resources/list') return { result: { resources: [] } };
  if (m.method === 'prompts/list') return { result: { prompts: [] } };
  return { error: { code: -32601, message: `Unknown method ${m.method}` } };
}

function projectsOf(box) { try { return JSON.parse(box.projects || '[]'); } catch { return []; } }

function findProject(box, want) {
  const list = projectsOf(box);
  const w = String(want || '').trim().toLowerCase();
  if (!w) throw new Error(`Which project? Jimmy has: ${list.map((p) => p.name).join('; ') || '(none yet)'}`);
  const exact = list.filter((p) => p.id === want || p.name.toLowerCase() === w);
  const near = exact.length ? exact : list.filter((p) => p.name.toLowerCase().includes(w));
  if (near.length === 1) return near[0];
  if (!near.length) throw new Error(`No project called "${want}". Jimmy has: ${list.map((p) => p.name).join('; ') || '(none yet)'}`);
  throw new Error(`"${want}" matches more than one project: ${near.map((p) => p.name).join('; ')}`);
}

async function call(relay, box0, name, a) {
  const box = relay.row('SELECT * FROM mailboxes WHERE id = ?', box0.id) || box0;
  const online = Date.now() - (box.last_seen || 0) < 7 * 60000;
  if (name === 'jimmy_status') {
    const unread = relay.row('SELECT COUNT(*) AS n FROM messages WHERE mailbox = ? AND read = 0', box.id)?.n || 0;
    return text([
      `Account: ${box.label}`,
      `Remote control: ${box.remote ? 'on' : 'off (Jimmy takes no instructions until it is turned on in Jimmy)'}`,
      `Jimmy last heard from: ${box.last_seen ? when(box.last_seen) : 'never'}${box.remote && online ? ' (online)' : ''}`,
      `Unread messages: ${unread}`,
      `Projects: ${projectsOf(box).map((p) => p.name).join('; ') || '(none reported yet)'}`,
    ].join('\n'));
  }
  if (name === 'jimmy_messages') {
    const list = relay.messages(box.id, { unread: a.unread_only !== false, limit: Math.max(1, Math.min(100, Number(a.limit) || 20)) });
    if (!list.length) return text(a.unread_only !== false ? 'No unread messages from Jimmy.' : 'No messages from Jimmy.');
    return text(list.reverse().map((x) => `#${x.id} [${x.kind}${x.read ? '' : ', unread'}${x.state ? `, ${x.state}` : ''}] ${when(x.at)}${x.project ? ` · ${x.project}` : ''}\n${x.title}${x.body ? `\n${x.body}` : ''}${x.kind === 'ask' && x.ref?.options?.length ? `\nOptions: ${x.ref.options.join(' / ')}` : ''}`).join('\n\n'));
  }
  if (name === 'jimmy_mark_read') {
    relay.markRead(box.id, { ids: a.ids, all: !!a.all });
    return text('Marked as read.');
  }
  if (name === 'jimmy_tell_claude') {
    const instruction = String(a.instruction || '').trim();
    if (!instruction) throw new Error('What should Claude in Jimmy do?');
    let pid = '';
    if (a.about_message) pid = relay.row('SELECT pid FROM messages WHERE id = ? AND mailbox = ?', Number(a.about_message), box.id)?.pid || '';
    const project = pid ? projectsOf(box).find((p) => p.id === pid) || { id: pid, name: pid } : findProject(box, a.project);
    const r = relay.command(box, { type: 'send', pid: project.id, mid: a.about_message || null, text: instruction }, 'duet');
    return text(`Sent to Claude in Jimmy (project "${project.name}", command #${r.id}). ${online ? 'Jimmy picks it up within seconds.' : 'Jimmy has not been heard from for a while: it runs once Jimmy is online.'} Jimmy sends a message when Claude is done or needs an answer.`);
  }
  if (name === 'jimmy_answer') {
    const decision = String(a.decision || '');
    if (!['allow', 'deny', 'answer'].includes(decision)) throw new Error('decision is allow, deny or answer');
    const r = relay.command(box, { type: decision, mid: Number(a.message_id), text: a.text || '' }, 'duet');
    return text(`Passed to Jimmy (command #${r.id}).`);
  }
  throw new Error(`Unknown tool ${name}`);
}
