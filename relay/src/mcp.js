// Claude Duet (or any Claude) as a custom connector: a small remote MCP server (Streamable HTTP, answered with plain
// JSON, no session) on the relay. Add it in Claude: Customize › Connectors › Add custom connector, URL
// https://<relay>/mcp, no sign-in, request header  Authorization: Bearer <key from Jimmy › Settings › Phone>.
// (Or the URL https://<relay>/mcp/<key> when headers can't be set.)
//
// A key is for one Jimmy account (one mailbox), or for all of them (a hub: Settings › Phone › one connector for every
// account). Either way a task for a project goes to the mailbox of the account that project uses, so Jimmy runs it on
// that project's own Claude account.
//
// Reading what the relay holds (status, messages, activity, notes) always works; anything Jimmy has to do or answer
// (project details, frames, review comments, exports, tasks for Claude) only while remote control is on in Jimmy and
// the laptop is online: those wait up to ~25 s for Jimmy's answer (jimmy_result fetches a late one).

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
    name: 'jimmy_project',
    description: "Details of a Jimmy project without asking its Claude: each sequence's duration, frame rate, size, tracks and clip counts, its markers (time, name), the media, the review versions with open comments, and the last exports.",
    inputSchema: { type: 'object', properties: { project: { type: 'string', description: 'Project name (or part of it)' } }, required: ['project'] },
    annotations: { readOnlyHint: true },
  },
  {
    name: 'jimmy_frames',
    description: 'Look at frames of a sequence as Jimmy renders them (images). Times in seconds or as timecode (HH:MM:SS:FF), or a count of frames spread over the sequence. Up to 6 frames per call.',
    inputSchema: { type: 'object', properties: { project: { type: 'string' }, sequence: { type: 'string', description: 'Sequence name (default: the main one)' }, times: { type: 'array', items: { type: ['number', 'string'] }, description: 'Seconds or timecodes' }, count: { type: 'number', description: 'Without times: this many frames spread over the sequence (default 4)' }, size: { type: 'number', description: 'Longest side in pixels (default 960, at most 1600)' } }, required: ['project'] },
    annotations: { readOnlyHint: true },
  },
  {
    name: 'jimmy_review',
    description: "The project's Review tab: its versions (exports and timeline rounds) with their comments (id, time, author, text, open or resolved, replies).",
    inputSchema: { type: 'object', properties: { project: { type: 'string' }, version: { type: 'string', description: 'A version name like v3 (default: the latest of each sequence, and older ones with open comments)' }, open_only: { type: 'boolean' } }, required: ['project'] },
    annotations: { readOnlyHint: true },
  },
  {
    name: 'jimmy_review_add',
    description: "Add comments to a version in the project's Review tab (for example the comments from Frame.io). A comment with the same source_id, or the same time and text, is not added twice, so this can be run again after more comments come in.",
    inputSchema: { type: 'object', properties: {
      project: { type: 'string' }, version: { type: 'string', description: 'Version name like v3 (default: the latest version)' },
      comments: { type: 'array', items: { type: 'object', properties: { time: { type: ['number', 'string'], description: 'Seconds into the version, or timecode' }, end: { type: ['number', 'string'], description: 'Optional end (a range)' }, text: { type: 'string' }, author: { type: 'string', description: 'Who wrote it (default Frame.io)' }, source_id: { type: 'string', description: "The comment's id where it came from (Frame.io)" } }, required: ['time', 'text'] } },
    }, required: ['project', 'comments'] },
  },
  {
    name: 'jimmy_review_reply',
    description: 'Reply to a review comment in Jimmy, and/or mark it resolved or open again.',
    inputSchema: { type: 'object', properties: { project: { type: 'string' }, comment_id: { type: 'string' }, text: { type: 'string' }, resolve: { type: 'boolean' }, author: { type: 'string' } }, required: ['project', 'comment_id'] },
  },
  {
    name: 'jimmy_export',
    description: "Export a sequence of a project (an H.264 MP4, which also becomes a new version in the Review tab). It runs in the background: check it with jimmy_job. share: true also puts the file on a private link for 3 days (for Slack, Frame.io or Drive; at most 500 MB).",
    inputSchema: { type: 'object', properties: { project: { type: 'string' }, sequence: { type: 'string', description: 'Sequence name (default: the main one)' }, quality: { type: 'string', enum: ['draft', 'standard', 'high'], description: 'default high' }, share: { type: 'boolean' } }, required: ['project'] },
  },
  {
    name: 'jimmy_job',
    description: 'How an export is going: status, progress, time left, the file, and the share link once it is uploaded.',
    inputSchema: { type: 'object', properties: { project: { type: 'string' }, job_id: { type: 'string' } }, required: ['project', 'job_id'] },
    annotations: { readOnlyHint: true },
  },
  {
    name: 'jimmy_activity',
    description: 'What Jimmy is doing right now: exports with progress, preview files, motion graphics, pre-rendering, Claude chats working or waiting, and their background tasks.',
    inputSchema: { type: 'object', properties: {} },
    annotations: { readOnlyHint: true },
  },
  {
    name: 'jimmy_notes',
    description: "Notes the user left for you in Jimmy's phone app (newest last). Unread ones are marked read.",
    inputSchema: { type: 'object', properties: { all: { type: 'boolean', description: 'Also the ones already read' } } },
  },
  {
    name: 'jimmy_notify_phone',
    description: "Send a message to the user's phone through Jimmy's phone app (shown under Duet, with a notification): what you did, a link, a question.",
    inputSchema: { type: 'object', properties: { title: { type: 'string' }, text: { type: 'string' }, project: { type: 'string', description: 'Optional: the project it is about' } }, required: ['title'] },
  },
  {
    name: 'jimmy_result',
    description: 'The answer to an earlier request that Jimmy had not finished when it returned (it gave its number).',
    inputSchema: { type: 'object', properties: { request: { type: 'number' } }, required: ['request'] },
    annotations: { readOnlyHint: true },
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
  relay.origin = url.origin; // (a push's VAPID subject)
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
  if (name === 'jimmy_activity') {
    const parts = boxes.map((box) => {
      const act = (() => { try { return JSON.parse(box.activity || 'null'); } catch { return null; } })();
      const head = boxes.length > 1 ? `${box.label} account: ` : '';
      if (!box.remote) return `${head}remote control is off (no activity is reported)`;
      if (!act?.items?.length) return `${head}nothing running${box.activity_at ? ` (as of ${when(box.activity_at)})` : ''}`;
      return `${head}as of ${when(box.activity_at)}\n` + act.items.map((x) => `- ${x.text}${x.progress != null ? ` (${Math.round(x.progress * 100)}%)` : ''}${x.detail ? `: ${x.detail}` : ''}`).join('\n');
    });
    return text(parts.join('\n\n'));
  }
  if (name === 'jimmy_notes') {
    const notes = boxes.flatMap((box) => relay.rows(`SELECT id, at, text, read FROM notes WHERE mailbox = ?${a.all ? '' : ' AND read = 0'} ORDER BY id`, box.id).map((x) => ({ ...x, box })));
    for (const x of notes) if (!x.read) relay.sql.exec('UPDATE notes SET read = 1 WHERE id = ?', x.id);
    if (!notes.length) return text(a.all ? 'No notes from the phone.' : 'No new notes from the phone.');
    return text(notes.sort((x, y) => x.at - y.at).map((x) => `${when(x.at)}${boxes.length > 1 ? ` (${x.box.label})` : ''}: ${x.text}`).join('\n'));
  }
  if (name === 'jimmy_notify_phone') {
    let box = boxes.find((b) => relay.row('SELECT 1 AS x FROM phones WHERE mailbox = ?', b.id)) || boxes[0];
    let pid = null, project = '';
    if (a.project) { const f = findProject(boxes, a.project); box = f.box; pid = f.project.id; project = f.project.name; }
    const r = await relay.post(box, { kind: 'duet', cat: 'duet', title: String(a.title || '').slice(0, 200), body: String(a.text || '').slice(0, 1000), detail: String(a.text || '').length > 300 ? a.text : '', project, pid }, new URL(relay.origin));
    return text(r.pushed ? 'Sent to the phone.' : 'Saved for the phone (it has no notifications on, so it shows when the app is opened).');
  }
  if (name === 'jimmy_result') {
    const c = relay.row('SELECT id, mailbox, status, result, data FROM commands WHERE id = ?', Number(a.request));
    if (!c || !boxes.some((b) => b.id === c.mailbox)) throw new Error(`No request #${a.request}`);
    return answer(c);
  }
  // the rest is asked of Jimmy, for one project
  const QUERY = { jimmy_project: 'info', jimmy_frames: 'frames', jimmy_review: 'review-list', jimmy_review_add: 'review-add', jimmy_review_reply: 'review-reply', jimmy_export: 'export', jimmy_job: 'job' };
  if (QUERY[name]) {
    const { box, project } = findProject(boxes, a.project);
    const { project: _p, ...args } = a;
    const r = relay.command(box, { type: QUERY[name], pid: project.id, args }, 'duet');
    const c = await relay.waitFor(r.id, name === 'jimmy_frames' ? 45000 : 25000);
    return answer(c);
  }
  throw new Error(`Unknown tool ${name}`);
}

// a command's answer as tool output (frames as images)
function answer(c) {
  if (!c) throw new Error('That request is gone');
  if (c.status === 'queued' || c.status === 'taken') return text(`Jimmy is still on it (request #${c.id}): ask again with jimmy_result in a little while.`);
  if (c.status === 'dropped') throw new Error(c.result || 'Jimmy did not pick it up');
  let data = null;
  try { data = c.data ? JSON.parse(c.data) : null; } catch { /* none */ }
  if (c.status === 'failed') throw new Error(data?.text || c.result || 'It did not work');
  const content = [{ type: 'text', text: data?.text || c.result || 'Done.' }];
  for (const f of data?.frames || []) {
    content.push({ type: 'text', text: f.label });
    content.push({ type: 'image', data: f.jpeg, mimeType: 'image/jpeg' });
  }
  return { content };
}
