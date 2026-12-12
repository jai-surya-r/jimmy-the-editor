// Claude Duet (or any Claude) as a custom connector: a small remote MCP server (Streamable HTTP, answered with plain
// JSON, no session) on the relay. Add it in Claude: Customize › Connectors › Add custom connector, URL
// https://<relay>/mcp, no sign-in, request header  Authorization: Bearer <key from Jimmy › Settings › Phone>.
// (Or the URL https://<relay>/mcp/<key> when headers can't be set.)
//
// A key is for one Jimmy account (one mailbox), or for all of them (a hub: Settings › Phone › one connector for every
// account). Either way a task for a project goes to the mailbox of the account that project uses, so Jimmy runs it on
// that project's own Claude account.
//
// Reading (status, messages) always works; telling Jimmy to do something only while remote control is on in Jimmy.

const PROTOCOLS = ['2025-11-25', '2025-06-18', '2025-03-26', '2024-11-05'];
const text = (s, isError = false) => ({ content: [{ type: 'text', text: s }], ...(isError ? { isError: true } : {}) });
const when = (t) => new Date(t).toISOString().replace('T', ' ').slice(0, 16) + ' UTC';

const TOOLS = [
  {
    name: 'jimmy_status',
    description: "Jimmy (the video editor on the user's computer): for each Claude account in Jimmy, is it online, is remote control on, how many unread messages, and its projects.",
    inputSchema: { type: 'object', properties: {} },
    annotations: { readOnlyHint: true },
  },
  {
    name: 'jimmy_messages',
    description: "Messages from Jimmy: exports finished or failed, Claude (inside Jimmy) finished a task or needs an answer. Each has an id, account, project and whether it was read.",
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
    description: "Give a task to the Claude that works inside Jimmy on one project (it edits the video project). Jimmy runs it on the Claude account that project uses. Only while remote control is on in Jimmy. Jimmy sends a message when that Claude is done or needs an answer.",
    inputSchema: { type: 'object', properties: { project: { type: 'string', description: 'Project name (or part of it) from jimmy_status' }, instruction: { type: 'string', description: 'What Claude in Jimmy should do' }, about_message: { type: 'number', description: 'Optional: the id of the Jimmy message this is about (then the project comes from it)' } }, required: ['instruction'] },
  },
  {
    name: 'jimmy_answer',
    description: 'Answer a question or permission request from Claude inside Jimmy (a message of kind "ask"). Only while remote control is on in Jimmy.',
    inputSchema: { type: 'object', properties: { message_id: { type: 'number' }, decision: { type: 'string', enum: ['allow', 'deny', 'answer'], description: 'allow / deny a permission, or answer a question' }, text: { type: 'string', description: 'The answer (for "answer"), or a note with a denial' } }, required: ['message_id', 'decision'] },
  },
];

// the mailboxes a key reaches: one (an account's connector) or every one linked to a hub
async function keyBoxes(relay, cred) {
  const one = await relay.check(cred, 'mailboxes', 'connector_hash');
  if (one) return { ids: [one.id], hub: false };
  const hub = await relay.check(cred, 'hubs');
  if (hub) return { ids: relay.rows('SELECT mailbox FROM hub_boxes WHERE hub = ?', hub.id).map((r) => r.mailbox), hub: true };
  return null;
}

export async function mcp(relay, req, url, raw) {
  const reply = (status, body, headers = {}) => new Response(body === null ? null : JSON.stringify(body), { status, headers: { 'content-type': 'application/json', 'cache-control': 'no-store', ...headers } });
  const fromPath = /^\/mcp\/([a-f0-9]+\.[a-f0-9]+)$/.exec(url.pathname)?.[1];
  const bearer = /^Bearer (\S+)$/.exec(req.headers.get('authorization') || '')?.[1];
  const key = await keyBoxes(relay, bearer || fromPath);
  if (!key) return reply(401, { error: 'Not signed in: use the connector key from Jimmy › Settings › Phone' });
  if (req.method === 'GET') return reply(405, { error: 'No event stream here: POST JSON-RPC messages' }, { allow: 'POST' });
  if (req.method === 'DELETE') return reply(200, { ok: true });
  if (req.method !== 'POST') return reply(405, { error: 'POST only' }, { allow: 'POST' });

  let msg;
  try { msg = JSON.parse(raw); } catch { return reply(400, { jsonrpc: '2.0', id: null, error: { code: -32700, message: 'Parse error' } }); }
  const batch = Array.isArray(msg);
  const out = [];
  for (const m of batch ? msg : [msg]) {
    const r = await handle(relay, key, m);
    if (r && m.id !== undefined && m.id !== null) out.push({ jsonrpc: '2.0', id: m.id, ...r });
  }
  if (!out.length) return reply(202, null);
  return reply(200, batch ? out : out[0]);
}

async function handle(relay, key, m) {
  if (!m || typeof m.method !== 'string') return { error: { code: -32600, message: 'Invalid request' } };
  if (m.method.startsWith('notifications/')) return null;
  if (m.method === 'initialize') {
    const asked = m.params?.protocolVersion;
    return { result: {
      protocolVersion: PROTOCOLS.includes(asked) ? asked : PROTOCOLS[1],
      capabilities: { tools: { listChanged: false } },
      serverInfo: { name: 'jimmy', title: 'Jimmy - The Editor', version: '1.1.0' },
      instructions: `Jimmy is a video editor on the user's computer, with its own Claude working on each project${key.hub ? ' (on whichever Claude account that project uses: this connector reaches all of them)' : ''}. Use jimmy_status first; jimmy_messages for what Jimmy reported; jimmy_tell_claude to hand Claude in Jimmy a task on a project; jimmy_answer when it asks something. Telling Jimmy anything only works while remote control is on in Jimmy.`,
    } };
  }
  if (m.method === 'ping') return { result: {} };
  if (m.method === 'tools/list') return { result: { tools: TOOLS } };
  if (m.method === 'tools/call') {
    try { return { result: await call(relay, key, m.params?.name, m.params?.arguments || {}) }; } catch (err) { return { result: text(err.message, true) }; }
  }
  if (m.method === 'resources/list') return { result: { resources: [] } };
  if (m.method === 'prompts/list') return { result: { prompts: [] } };
  return { error: { code: -32601, message: `Unknown method ${m.method}` } };
}

function projectsOf(box) { try { return JSON.parse(box.projects || '[]'); } catch { return []; } }

// a project by name (or id) across the reachable accounts → { box, project }
function findProject(boxes, want) {
  const all = boxes.flatMap((box) => projectsOf(box).map((project) => ({ box, project })));
  const named = (x) => (boxes.length > 1 ? `${x.project.name} (${x.box.label})` : x.project.name);
  const list = () => all.map(named).join('; ') || '(none reported yet: Jimmy reports them while remote control is on)';
  const w = String(want || '').trim().toLowerCase();
  if (!w) throw new Error(`Which project? Jimmy has: ${list()}`);
  const exact = all.filter((x) => x.project.id === want || x.project.name.toLowerCase() === w);
  const near = exact.length ? exact : all.filter((x) => x.project.name.toLowerCase().includes(w));
  if (near.length === 1) return near[0];
  if (!near.length) throw new Error(`No project called "${want}". Jimmy has: ${list()}`);
  throw new Error(`"${want}" matches more than one project: ${near.map(named).join('; ')}`);
}

async function call(relay, key, name, a) {
  const boxes = key.ids.map((id) => relay.row('SELECT * FROM mailboxes WHERE id = ?', id)).filter(Boolean);
  if (!boxes.length) throw new Error('This connector reaches no Jimmy account any more: make a new one in Jimmy › Settings › Phone.');
  const online = (box) => !!box.remote && Date.now() - (box.last_seen || 0) < 7 * 60000;
  // the account a message belongs to
  const boxOfMessage = (id) => {
    const row = relay.row('SELECT mailbox FROM messages WHERE id = ?', Number(id));
    const box = row && boxes.find((b) => b.id === row.mailbox);
    if (!box) throw new Error(`No message #${id}`);
    return box;
  };
  if (name === 'jimmy_status') {
    return text(boxes.map((box) => {
      const unread = relay.row('SELECT COUNT(*) AS n FROM messages WHERE mailbox = ? AND read = 0', box.id)?.n || 0;
      return [
        `Account: ${box.label}`,
        `Remote control: ${box.remote ? 'on' : 'off (Jimmy takes no tasks until it is turned on in Jimmy)'}`,
        `Jimmy last heard from: ${box.last_seen ? when(box.last_seen) : 'never'}${online(box) ? ' (online)' : ''}`,
        `Unread messages: ${unread}`,
        `Projects: ${projectsOf(box).map((p) => p.name).join('; ') || '(none reported yet)'}`,
      ].join('\n');
    }).join('\n\n'));
  }
  if (name === 'jimmy_messages') {
    const opts = { unread: a.unread_only !== false, limit: Math.max(1, Math.min(100, Number(a.limit) || 20)) };
    const label = new Map(boxes.map((b) => [b.id, b.label]));
    const list = boxes.flatMap((box) => relay.messages(box.id, opts).map((x) => ({ ...x, account: box.id })))
      .sort((x, y) => y.id - x.id).slice(0, opts.limit);
    if (!list.length) return text(opts.unread ? 'No unread messages from Jimmy.' : 'No messages from Jimmy.');
    return text(list.map((x) => `#${x.id} [${x.kind}${x.read ? '' : ', unread'}${x.state ? `, ${x.state}` : ''}] ${when(x.at)}${boxes.length > 1 ? ` · ${label.get(x.account)} account` : ''}${x.project ? ` · ${x.project}` : ''}\n${x.title}${x.body ? `\n${x.body}` : ''}${x.kind === 'ask' && x.ref?.options?.length ? `\nOptions: ${x.ref.options.join(' / ')}` : ''}`).join('\n\n'));
  }
  if (name === 'jimmy_mark_read') {
    for (const box of boxes) relay.markRead(box.id, { ids: a.ids, all: !!a.all });
    return text('Marked as read.');
  }
  if (name === 'jimmy_tell_claude') {
    const instruction = String(a.instruction || '').trim();
    if (!instruction) throw new Error('What should Claude in Jimmy do?');
    let box, project;
    if (a.about_message) {
      box = boxOfMessage(a.about_message);
      const pid = relay.row('SELECT pid FROM messages WHERE id = ?', Number(a.about_message))?.pid;
      if (!pid) throw new Error(`Message #${a.about_message} isn't about a project: name the project`);
      project = projectsOf(box).find((p) => p.id === pid) || { id: pid, name: pid };
    } else ({ box, project } = findProject(boxes, a.project));
    const r = relay.command(box, { type: 'send', pid: project.id, mid: a.about_message || null, text: instruction }, 'duet');
    return text(`Sent to Claude in Jimmy: project "${project.name}", on its "${box.label}" Claude account (command #${r.id}). ${online(box) ? 'Jimmy picks it up within seconds.' : 'Jimmy has not been heard from for a while: it runs once Jimmy is online.'} Jimmy sends a message when Claude is done or needs an answer.`);
  }
  if (name === 'jimmy_answer') {
    const decision = String(a.decision || '');
    if (!['allow', 'deny', 'answer'].includes(decision)) throw new Error('decision is allow, deny or answer');
    const box = boxOfMessage(a.message_id);
    const r = relay.command(box, { type: decision, mid: Number(a.message_id), text: a.text || '' }, 'duet');
    return text(`Passed to Jimmy (command #${r.id}).`);
  }
  throw new Error(`Unknown tool ${name}`);
}
