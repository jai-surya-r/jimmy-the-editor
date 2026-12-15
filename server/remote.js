// Remote control's work inside Jimmy (server/phone.js carries it to and from the relay): what the phone and Claude
// Duet ask of a project (send Claude a task, answer it, project details, frames, review comments, exports with a share
// link), the messages Claude's chats and exports send to the phone, and what Jimmy is doing now (the phone's Activity).
// Every command arrives through the mailbox of one Claude account and only reaches that account's projects.
import path from 'node:path';
import fsp from 'node:fs/promises';
import { timecode, sequenceDuration, uid } from '../public/js/core/model.js';
import { FFMPEG, run as runProc } from './ffmpeg.js';

// ------------------------------------------------------------------ text for a phone screen

// Claude's reply without what clutters a phone: code blocks, tables (made into lines), link and image markup,
// inline code marks. Headings, bold and lists stay (the phone shows them).
export function cleanText(md) {
  return String(md || '')
    .replace(/```[\s\S]*?(```|$)/g, '')
    .replace(/^\s*\|.*\|\s*$/gm, (row) => (/^\s*\|[\s:|-]+\|\s*$/.test(row) ? '' : row.replace(/^\s*\||\|\s*$/g, '').split('|').map((c) => c.trim()).filter(Boolean).join(' · ')))
    .replace(/!\[[^\]]*\]\([^)]*\)/g, '')
    .replace(/\[([^\]]+)\]\(([^)]+)\)/g, '$1')
    .replace(/`([^`\n]+)`/g, '$1')
    .replace(/[ \t]+$/gm, '')
    .replace(/\n{3,}/g, '\n\n')
    .trim();
}

// a line or two of plain text: the start of a message, cut at a word
export function summaryOf(md, n = 220) {
  const plain = cleanText(md)
    .replace(/^#{1,6}\s+/gm, '').replace(/^\s*>\s?/gm, '').replace(/^-{3,}$/gm, '')
    .replace(/^\s*[-*+]\s+/gm, '• ').replace(/\*\*([^*]+)\*\*/g, '$1').replace(/__([^_]+)__/g, '$1')
    .replace(/(^|[\s(])[*_]([^*_\n]+)[*_](?=[\s).,;:!?]|$)/g, '$1$2')
    .replace(/\s*\n+\s*/g, ' ').trim();
  if (plain.length <= n) return plain;
  const cut = plain.slice(0, n);
  const sp = cut.lastIndexOf(' ');
  return `${cut.slice(0, sp > n * 0.6 ? sp : n).replace(/[\s,.;:–-]+$/, '')}…`;
}

const took = (ms) => { const s = Math.round(ms / 1000); return s >= 3600 ? `${Math.floor(s / 3600)} h ${Math.round((s % 3600) / 60)} min` : s >= 60 ? `${Math.floor(s / 60)} min ${s % 60} s` : `${s} s`; };
const mins = (s) => `${Math.max(1, Math.round(s / 60))} min`;
const step = (p) => Math.round(Math.max(0, Math.min(1, +p || 0)) * 20) / 20; // 5 % steps: the activity changes less often
const plural = (n, w) => `${n} ${w}${n === 1 ? '' : 's'}`;

// seconds, "12.5", "12s", "MM:SS", "HH:MM:SS" or "HH:MM:SS:FF" → seconds
export function parseTime(v, fps = 25) {
  if (typeof v === 'number') return v;
  const s = String(v ?? '').trim().replace(/s$/i, '');
  if (/^-?\d+(\.\d+)?$/.test(s)) return Number(s);
  const p = s.split(/[:;]/).map(Number);
  if (p.some((x) => !Number.isFinite(x))) return NaN;
  if (p.length === 4) return p[0] * 3600 + p[1] * 60 + p[2] + p[3] / fps;
  if (p.length === 3) return p[0] * 3600 + p[1] * 60 + p[2];
  if (p.length === 2) return p[0] * 60 + p[1];
  return NaN;
}

export function createRemote(ctx) {
  const { projects, renders, chats, media, motion, prerender, accountFor, agentFor, kitLaunch, phoneNotify, shareFile, accountKey, accountLabel } = ctx;
  const shares = new Map(); // export job id → { account, project, pid, name, state: waiting|uploading|done|failed, progress, url, expires, error }
  const projectName = (id) => { const h = projects.handles.get(id); return h ? h.doc?.name || path.basename(h.dir) : ''; };
  const no = (text) => ({ ok: false, result: String(text).slice(0, 300), data: { text } });
  const yes = (text, extra = {}) => ({ ok: true, result: String(text).split('\n')[0].slice(0, 300), data: { text, ...extra } });

  function seqOf(h, name) {
    const seqs = h.doc?.sequences || [];
    if (name) {
      const w = String(name).trim().toLowerCase();
      const s = seqs.find((x) => x.name.toLowerCase() === w || x.id === name) || seqs.find((x) => x.name.toLowerCase().includes(w));
      if (!s) throw new Error(`No sequence called "${name}". The project has: ${seqs.map((x) => x.name).join('; ')}`);
      return s;
    }
    const s = seqs.find((x) => x.id === h.focus?.sequenceId) || seqs[0];
    if (!s) throw new Error('This project has no sequence');
    return s;
  }
  const seqName = (h, id) => h.doc?.sequences.find((s) => s.id === id)?.name || '';
  // a review version by name ("v3") or id; else the newest
  function versionOf(h, want) {
    const vs = h.reviews?.versions || [];
    if (want) {
      const w = String(want).trim().toLowerCase();
      const v = vs.find((x) => x.id === want || x.name.toLowerCase() === w) || vs.find((x) => `${seqName(h, x.sequence)} ${x.name}`.toLowerCase().includes(w));
      if (!v) throw new Error(`No review version "${want}". The project has: ${vs.map((x) => `${x.name} of ${seqName(h, x.sequence) || x.sequenceName}`).join('; ') || 'none'}`);
      return v;
    }
    return vs.slice().sort((a, b) => String(b.createdAt).localeCompare(String(a.createdAt)))[0] || null;
  }

  // ------------------------------------------------------------------ project details (Duet: jimmy_project)
  function info(h) {
    const doc = h.doc;
    const out = [`Project "${doc.name}" (Claude account: ${accountLabel(accountFor(h.id))})`];
    for (const seq of doc.sequences) {
      const dur = sequenceDuration(seq);
      const kindOf = new Map(seq.tracks.map((t) => [t.id, t.kind]));
      const tracks = {};
      for (const t of seq.tracks) (tracks[t.kind] ||= { tracks: 0, clips: 0 }).tracks++;
      for (const c of seq.clips) (tracks[kindOf.get(c.track) || 'other'] ||= { tracks: 0, clips: 0 }).clips++;
      const types = {};
      for (const c of seq.clips) types[c.type] = (types[c.type] || 0) + 1;
      out.push('', `Sequence "${seq.name}"${seq.id === h.focus?.sequenceId ? ' (open now)' : ''}: ${timecode(dur, seq.fps)} (${dur.toFixed(2)} s), ${seq.width}×${seq.height}, ${seq.fps} fps`);
      out.push(`  Tracks: ${Object.entries(tracks).map(([k, v]) => `${v.tracks} ${k} (${plural(v.clips, 'clip')})`).join(', ')}`);
      out.push(`  Clips: ${seq.clips.length}${seq.clips.length ? ` (${Object.entries(types).map(([k, n]) => `${n} ${k}`).join(', ')})` : ''}`);
      const mk = (seq.markers || []).slice().sort((a, b) => a.t - b.t);
      out.push(mk.length ? `  Markers (${mk.length}): ${mk.map((m) => `${timecode(m.t, seq.fps)}${m.label ? ` "${m.label}"` : ''}`).join('; ')}` : '  Markers: none');
    }
    const byType = {};
    for (const m of doc.media || []) if (!m.motion) byType[m.type || 'other'] = (byType[m.type || 'other'] || 0) + 1;
    const graphics = (doc.media || []).filter((m) => m.motion).length;
    out.push('', `Media: ${plural((doc.media || []).length, 'item')}${Object.keys(byType).length ? ` (${Object.entries(byType).map(([k, n]) => `${n} ${k}`).join(', ')}${graphics ? `, ${graphics} motion graphics` : ''})` : ''}`);
    const vs = h.reviews?.versions || [];
    if (vs.length) {
      out.push('', 'Review:');
      const latest = new Map();
      for (const v of vs) if (!latest.has(v.sequence) || latest.get(v.sequence).number < v.number) latest.set(v.sequence, v);
      for (const v of vs) {
        const cs = h.reviews.comments.filter((c) => c.version === v.id);
        const open = cs.filter((c) => !c.resolved).length;
        if (latest.get(v.sequence) !== v && !open) continue;
        out.push(`  ${v.name} of "${seqName(h, v.sequence) || v.sequenceName}" (${v.kind === 'timeline' ? 'timeline round, ' : ''}${String(v.status || '').replace(/_/g, ' ')}): ${plural(cs.length, 'comment')}, ${open} open`);
      }
    } else out.push('', 'Review: no versions yet');
    const jobs = renders.list().filter((j) => j.projectId === h.id && (j.kind === 'video' || j.kind === 'audio')).slice(0, 3);
    if (jobs.length) out.push('', `Exports (this session): ${jobs.map((j) => `${j.label}: ${j.status}${j.status === 'running' ? ` ${Math.round(j.progress * 100)}%` : ''}`).join('; ')}`);
    return yes(out.join('\n'));
  }

  // ------------------------------------------------------------------ frames (Duet: jimmy_frames)
  async function frames(h, args) {
    const seq = seqOf(h, args.sequence);
    const dur = sequenceDuration(seq);
    // the times asked for, or a few spread over the sequence (count)
    const count = Math.max(1, Math.min(6, Math.round(Number(args.count) || 4)));
    const asked = (Array.isArray(args.times) ? args.times : [args.times]).filter((x) => x != null && x !== '');
    const times = asked.length ? asked.slice(0, 6).map((v) => parseTime(v, seq.fps)) : Array.from({ length: count }, (_, i) => (dur * (i + 0.5)) / count);
    if (!times.length || times.some((t) => !Number.isFinite(t))) return no('Give the times in seconds or as timecode (HH:MM:SS:FF).');
    const size = Math.max(240, Math.min(1600, Math.round(Number(args.size) || 960)));
    const out = [];
    for (const t0 of times) {
      const t = Math.max(0, Math.min(t0, Math.max(0, dur - 1 / seq.fps)));
      const png = path.join(h.layout.state, 'frames', `remote-${process.pid}-${Date.now()}-${Math.random().toString(36).slice(2, 8)}.png`);
      const jpg = png.replace(/\.png$/, '.jpg');
      await fsp.mkdir(path.dirname(png), { recursive: true });
      const job = await renders.create(h, 'still', { sequenceId: seq.id, time: t, maxSide: size, out: png, quiet: true });
      await job.done;
      renders.jobs.delete(job.id);
      try {
        if (job.status !== 'done') return no(`The frame at ${timecode(t, seq.fps)} could not be rendered: ${job.error || 'unknown error'}`);
        await runProc(FFMPEG, ['-v', 'error', '-y', '-i', png, '-q:v', '4', jpg]);
        out.push({ t, label: `"${seq.name}" at ${timecode(t, seq.fps)} (${t.toFixed(2)} s)`, jpeg: (await fsp.readFile(jpg)).toString('base64') });
      } finally { fsp.unlink(png).catch(() => {}); fsp.unlink(jpg).catch(() => {}); }
    }
    let dropped = 0;
    while (out.length > 1 && JSON.stringify(out).length > 1700000) { out.pop(); dropped++; } // the relay holds ~1.9 MB per answer
    return yes(`${plural(out.length, 'frame')} of "${seq.name}" (${seq.width}×${seq.height}, at most ${size} px)${dropped ? `; ${dropped} left out (too big together: ask for them separately or smaller)` : ''}`, { frames: out });
  }

  // ------------------------------------------------------------------ the Review tab (Duet: jimmy_review…)
  function reviewList(h, args) {
    const r = h.reviews;
    if (!r?.versions.length) return yes('No review versions yet: an export (jimmy_export) makes one.');
    let versions = r.versions.slice();
    if (args.version) versions = [versionOf(h, args.version)];
    else {
      const latest = new Map();
      for (const v of versions) if (!latest.has(v.sequence) || latest.get(v.sequence).number < v.number) latest.set(v.sequence, v);
      const withOpen = new Set(r.comments.filter((c) => !c.resolved).map((c) => c.version));
      versions = versions.filter((v) => latest.get(v.sequence) === v || withOpen.has(v.id)).sort((a, b) => a.number - b.number);
    }
    const out = [];
    for (const v of versions) {
      const fps = v.fps || h.doc.sequences.find((s) => s.id === v.sequence)?.fps || 25;
      let list = r.comments.filter((c) => c.version === v.id).sort((a, b) => a.t - b.t);
      if (args.open_only) list = list.filter((c) => !c.resolved);
      out.push(`${v.name} of "${seqName(h, v.sequence) || v.sequenceName}" (version ${v.id}; ${v.kind === 'timeline' ? 'timeline round, times are sequence times' : `file ${v.file}`}; ${String(v.status || '').replace(/_/g, ' ')})`);
      if (!list.length) out.push(`  (no ${args.open_only ? 'open ' : ''}comments)`);
      for (const c of list) {
        out.push(`  [${c.id}] ${c.resolved ? 'resolved' : 'open'} · ${timecode((v.kind === 'timeline' ? v.start || 0 : 0) + c.t, fps)}${c.tEnd != null ? `–${timecode((v.kind === 'timeline' ? v.start || 0 : 0) + c.tEnd, fps)}` : ''} · ${c.author}: ${c.text}${c.drawing?.length ? ' (has a drawing)' : ''}`);
        for (const x of c.replies || []) out.push(`      ↳ ${x.author}: ${x.text}`);
      }
      out.push('');
    }
    return yes(out.join('\n').trim());
  }

  async function reviewAdd(h, args) {
    const v = versionOf(h, args.version);
    if (!v) return no('This project has no review versions yet: export one first (jimmy_export), then add the comments to it.');
    const fps = v.fps || h.doc.sequences.find((s) => s.id === v.sequence)?.fps || 25;
    const r = h.reviews;
    const have = r.comments.filter((c) => c.version === v.id);
    const added = [];
    let skipped = 0, bad = 0;
    const now = new Date().toISOString();
    for (const x of (Array.isArray(args.comments) ? args.comments : []).slice(0, 300)) {
      const t = parseTime(x?.time, fps);
      const text = String(x?.text ?? '').trim();
      if (!text || !Number.isFinite(t) || t < 0) { bad++; continue; }
      const sid = x.source_id != null ? String(x.source_id) : null;
      if ([...have, ...added].some((c) => (sid && c.source === sid) || (Math.abs(c.t - t) < 0.05 && c.text.trim() === text))) { skipped++; continue; }
      const end = x.end != null ? parseTime(x.end, fps) : null;
      added.push({ id: uid('cm'), version: v.id, t, tEnd: Number.isFinite(end) && end > t ? end : null, text: text.slice(0, 4000), author: String(x.author || 'Frame.io').slice(0, 60), createdAt: now, resolved: false, drawing: [], refs: [], replies: [], ...(sid ? { source: sid } : {}) });
    }
    if (added.length) await h.commitReviews({ ...r, comments: [...r.comments, ...added] }, { origin: 'remote' });
    if (added.length) {
      phoneNotify({ account: accountFor(h.id), event: null, kind: 'info', cat: 'review', project: h.doc.name, pid: h.id, ref: { versionId: v.id },
        title: `${plural(added.length, 'review comment')} added to ${v.name}`, body: summaryOf(added.map((c) => `${timecode(c.t, fps)} ${c.text}`).join(' · ')),
        detail: `**${v.name} of "${seqName(h, v.sequence) || v.sequenceName}"**, from ${[...new Set(added.map((c) => c.author))].join(', ')}:\n\n${added.map((c) => `- ${timecode(c.t, fps)}: ${c.text}`).join('\n')}` });
    }
    return yes(`${plural(added.length, 'comment')} added to ${v.name} of "${seqName(h, v.sequence) || v.sequenceName}"${skipped ? `, ${skipped} already there` : ''}${bad ? `, ${bad} left out (no text or no time)` : ''}.`);
  }

  async function reviewReply(h, args) {
    const r = h.reviews;
    const c = r.comments.find((x) => x.id === args.comment_id);
    if (!c) return no(`No comment ${args.comment_id} (jimmy_review lists them with their ids)`);
    const next = { ...c, replies: [...(c.replies || [])] };
    if (args.text) next.replies.push({ id: uid('r'), author: String(args.author || 'Duet').slice(0, 60), text: String(args.text).slice(0, 4000), createdAt: new Date().toISOString() });
    if (typeof args.resolve === 'boolean') next.resolved = args.resolve;
    await h.commitReviews({ ...r, comments: r.comments.map((x) => (x.id === c.id ? next : x)) }, { origin: 'remote' });
    return yes(`${args.text ? 'Replied' : 'Updated'}${typeof args.resolve === 'boolean' ? (args.resolve ? ', marked resolved' : ', open again') : ''}.`);
  }

  // ------------------------------------------------------------------ exports (Duet: jimmy_export, jimmy_job)
  async function exportSeq(h, args) {
    const seq = seqOf(h, args.sequence);
    const quality = ['draft', 'standard', 'high'].includes(args.quality) ? args.quality : 'high';
    const job = await renders.create(h, 'video', { sequenceId: seq.id, quality });
    if (args.share) shares.set(job.id, { account: accountFor(h.id), project: h.doc.name, pid: h.id, name: '', state: 'waiting', progress: 0 });
    return yes(`Export started: "${job.label}" of project "${h.doc.name}" (job ${job.id}, ${quality} quality${args.share ? ', with a share link when it is done' : ''}). It becomes a new version in the Review tab. Check it with jimmy_job; Jimmy also sends a message when it is done.`, { job: job.id });
  }

  function jobText(h, id) {
    const j = renders.jobs.get(id);
    if (!j || j.projectId !== h.id) return no(`No export ${id} in this project (exports are kept until Jimmy restarts)`);
    const p = renders.publicJob(j);
    const sh = shares.get(id);
    const lines = [`${p.label}: ${p.status}${p.status === 'running' ? ` ${Math.round((p.progress || 0) * 100)}%${p.eta ? `, about ${mins(p.eta)} left` : ''}` : ''}${p.paused ? ' (paused)' : ''}`];
    if (p.error) lines.push(`Error: ${p.error}`);
    if (p.output) lines.push(`File: ${path.basename(p.output)} (in ${path.dirname(p.output)})`);
    const v = p.versionId && h.reviews?.versions.find((x) => x.id === p.versionId);
    if (v) lines.push(`Review version: ${v.name}`);
    if (sh) lines.push(sh.state === 'done' ? `Share link (until ${new Date(sh.expires).toISOString().slice(0, 16).replace('T', ' ')} UTC): ${sh.url}` : sh.state === 'uploading' ? `Share link: uploading, ${Math.round(sh.progress * 100)}%` : sh.state === 'failed' ? `Share link failed: ${sh.error}` : 'Share link: made when the export is done');
    return yes(lines.join('\n'), { status: p.status, url: sh?.url || null });
  }

  // an export finished or failed: a message to the phone (after its share link is made, when one was asked for)
  async function exportFinished(job) {
    if (job.opts?.quiet || (job.kind !== 'video' && job.kind !== 'audio') || job.status === 'canceled') { shares.delete(job.id); return; }
    const account = accountFor(job.projectId);
    const project = projectName(job.projectId);
    const time = took((job.finishedAt || Date.now()) - job.createdAt);
    const h = projects.handles.get(job.projectId);
    const v = job.versionId && h?.reviews?.versions.find((x) => x.id === job.versionId);
    const sh = shares.get(job.id);
    if (job.status !== 'done') {
      if (sh) Object.assign(sh, { state: 'failed', error: 'the export failed' });
      phoneNotify({ account, event: 'exports', kind: 'failed', cat: 'export', project, pid: job.projectId, ref: { jobId: job.id },
        title: `Export failed: ${job.label}`, body: summaryOf(String(job.error || 'Unknown error')), detail: `**${job.label}** (${project})\n\nAfter ${time}:\n\n${String(job.error || 'Unknown error')}` });
      return;
    }
    const facts = [`**Sequence:** ${job.sequenceName}`, `**Quality:** ${job.opts?.quality || 'high'}`, `**Took:** ${time}`, job.output ? `**File:** ${path.basename(job.output)}` : '', v ? `**Review:** new version ${v.name}` : ''].filter(Boolean);
    let url = null, linkNote = '';
    if (sh && job.output) {
      Object.assign(sh, { state: 'uploading', name: path.basename(job.output), progress: 0 });
      try {
        const r = await shareFile(account, job.output, { onProgress: (p) => { sh.progress = p; } });
        Object.assign(sh, { state: 'done', url: r.url, expires: r.expires, progress: 1 });
        url = r.url;
        facts.push(`**Share link** (3 days): ${r.url}`);
      } catch (err) {
        Object.assign(sh, { state: 'failed', error: err.message });
        linkNote = ` · share link failed: ${err.message}`;
        facts.push(`**Share link failed:** ${err.message}`);
      }
    }
    phoneNotify({ account, event: 'exports', kind: 'done', cat: 'export', project, pid: job.projectId, ref: { jobId: job.id, url, versionId: job.versionId || null },
      title: `Export finished: ${job.label}`, body: `Took ${time}${job.output ? ` · ${path.basename(job.output)}` : ''}${url ? ' · share link ready' : ''}${linkNote}`, detail: facts.join('\n\n') });
  }

  // ------------------------------------------------------------------ Claude's chats → the phone
  function chatToPhone(s, kind, info) {
    const who = s.agent === 'codex' ? 'Codex' : 'Claude';
    const project = projectName(s.projectId);
    const account = s.agent !== 'codex' && 'configDir' in s ? s.configDir : accountFor(s.projectId); // (Codex: the project's Claude account gets it)
    if (kind === 'ask') {
      const inp = info.input || {};
      const q = info.tool === 'AskUserQuestion' ? inp.questions?.[0] : null;
      const what = q?.question || info.description || (inp.command ? `Wants to run: ${String(inp.command).slice(0, 200)}` : inp.file_path ? `Wants to use ${info.tool} on ${path.basename(String(inp.file_path))}` : `Wants to use ${info.tool}`);
      const options = q ? (q.options || []).map((o) => String(o.label || '')).filter(Boolean).slice(0, 6) : [];
      const detail = q
        ? `**${q.question}**\n\n${(q.options || []).map((o) => `- **${o.label}**${o.description ? `: ${o.description}` : ''}`).join('\n')}`
        : [info.description ? `**${info.description}**` : `**Claude wants to use ${info.tool}**`, inp.command ? `Command: ${String(inp.command).slice(0, 2000)}` : '', inp.file_path ? `File: ${inp.file_path}` : ''].filter(Boolean).join('\n\n');
      phoneNotify({ account, event: 'ask', kind: 'ask', cat: 'needs', project, pid: s.projectId, ref: { rid: info.rid, tool: info.tool, sessionId: s.sessionId || null, options },
        title: `Claude needs you: ${info.title}`, body: summaryOf(what), detail });
      return;
    }
    const turn = info.turn || {};
    const reply = cleanText(info.text);
    const prompt = String(turn.prompt || '').split('\n\n(About this message from Jimmy')[0];
    const review = /review comment/i.test(prompt);
    const task = review ? summaryOf(prompt.replace(/ Run `?vedit[\s\S]*$/, ''), 300) : summaryOf(prompt, 300);
    // the heading says what this reply was for (this turn's request), not the chat's first message: a chat has many replies
    const asked = /I left (\d+) review comments? on "([^"]+)"(?: (v\d+))?/.exec(prompt);
    const headline = asked ? `${asked[1]} comment${asked[1] === '1' ? '' : 's'} on "${asked[2]}"${asked[3] ? ` ${asked[3]}` : ''}` : summaryOf(prompt, 70) || info.title;
    const todos = Array.isArray(turn.todos) ? turn.todos : null;
    const doneSteps = todos ? todos.filter((t) => t.status === 'completed').length : 0;
    const facts = [];
    if (task) facts.push(`**You asked:** ${task}`);
    if (info.title && info.title !== headline && !task.startsWith(info.title.replace(/…$/, ''))) facts.push(`**Chat:** ${info.title}`);
    if (todos?.length) facts.push(`**Progress:** ${doneSteps} of ${todos.length} steps done\n\n${todos.map((t) => `- ${t.status === 'completed' ? '✓' : t.status === 'in_progress' ? '▸' : '○'} ${t.text}`).join('\n')}`);
    facts.push(`**Took:** ${took(info.durationMs || 0)}${turn.tools ? ` · ${plural(turn.tools, 'step')} with tools` : ''}`);
    phoneNotify({ account, event: 'chatDone', kind: kind === 'error' ? 'failed' : 'chat', cat: review ? 'review' : 'claude', project, pid: s.projectId,
      ref: { sessionId: s.sessionId || null, steps: todos?.length ? [doneSteps, todos.length] : null },
      title: `${kind === 'error' ? `${who} stopped with an error` : review ? 'Review fixes done' : `${who} finished`}: ${headline}`,
      body: summaryOf(reply) || (kind === 'error' ? 'It stopped with an error.' : `${who} finished without a written reply.`),
      detail: `${reply || '(no written reply)'}\n\n---\n\n${facts.join('\n\n')}` });
  }

  // ------------------------------------------------------------------ what Jimmy is doing (the phone's Activity, jimmy_activity)
  function activityOf(key) {
    const mine = (pid) => accountKey(accountFor(pid)) === key;
    const items = [];
    for (const j of renders.list()) {
      if ((j.kind !== 'video' && j.kind !== 'audio') || ['done', 'error', 'canceled'].includes(j.status) || !mine(j.projectId)) continue;
      items.push({ kind: 'export', project: j.projectName, text: `Exporting ${j.label}`, progress: step(j.progress), detail: j.status === 'queued' ? 'waiting its turn' : j.paused ? 'paused' : j.eta ? `about ${mins(j.eta)} left` : '' });
    }
    for (const sh of shares.values()) if (sh.state === 'uploading' && accountKey(sh.account) === key) items.push({ kind: 'upload', project: sh.project, text: `Making a share link: ${sh.name}`, progress: step(sh.progress) });
    for (const h of projects.handles.values()) {
      if (!mine(h.id)) continue;
      const name = h.doc?.name || path.basename(h.dir);
      for (const c of chats.activity(h.id)) {
        items.push({ kind: 'claude', project: name,
          text: c.waiting ? `Claude is waiting for you: ${c.title}` : c.compacting ? `Claude is tidying up its memory: ${c.title}` : c.busy ? `Claude is working: ${c.title}` : `Claude's background work: ${c.title}`,
          detail: [c.since ? `for ${mins((Date.now() - c.since) / 1000)}` : '', c.tasks.length ? `${plural(c.tasks.length, 'background task')}: ${c.tasks.join('; ')}` : ''].filter(Boolean).join(' · ') });
      }
      try {
        const pr = prerender.info(h.id);
        if (pr.enabled && !pr.paused && !pr.held) {
          for (const [sid, st] of Object.entries(pr.sequences || {})) {
            if (!st.total || st.ready >= st.total || !(pr.on || []).includes(sid)) continue;
            items.push({ kind: 'prerender', project: name, text: `Pre-rendering "${seqName(h, sid) || 'a sequence'}"`, progress: step(st.ready / st.total) });
          }
        }
      } catch { /* not known yet */ }
    }
    const count = (list, kind, label) => {
      const by = new Map();
      for (const x of list) {
        if (!mine(x.projectId)) continue;
        const e = by.get(x.project) || { running: 0, queued: 0 };
        e[x.state === 'running' ? 'running' : 'queued']++;
        by.set(x.project, e);
      }
      for (const [project, e] of by) items.push({ kind, project, text: `${label}: ${e.running} being made${e.queued ? `, ${e.queued} waiting` : ''}` });
    };
    try { count(media.proxyQueue(), 'proxies', 'Preview files'); } catch { /* none */ }
    try { count(motion.stack(), 'motion', 'Motion graphics'); } catch { /* none */ }
    return { items };
  }

  // ------------------------------------------------------------------ a command from the phone or Claude Duet
  // → { ok, result, state, data }   (data.text, data.frames: Duet's answer)
  async function command(cmd, key) {
    if (cmd.type === 'job' && !cmd.pid) return no('Which project?');
    const h = cmd.pid && await projects.get(cmd.pid).catch(() => null);
    if (!h) return no('That project was not found in Jimmy');
    const id = h.id;
    if (accountKey(accountFor(id)) !== key) return no('That project uses another Claude account');
    const ref = cmd.message?.ref || {};
    const args = cmd.args || {};
    try {
      if (cmd.type === 'info') return info(h);
      if (cmd.type === 'frames') return await frames(h, args);
      if (cmd.type === 'review-list') return reviewList(h, args);
      if (cmd.type === 'review-add') return await reviewAdd(h, args);
      if (cmd.type === 'review-reply') return await reviewReply(h, args);
      if (cmd.type === 'export') return await exportSeq(h, args);
      if (cmd.type === 'job') return jobText(h, String(args.job_id || ''));
    } catch (err) { return no(err.message); }
    if (cmd.type === 'send') {
      const about = cmd.message ? `${cmd.message.title}${cmd.message.body ? `\n${cmd.message.body}` : ''}` : '';
      const text = cmd.text && about ? `${cmd.text}\n\n(About this message from Jimmy: ${about})`
        : cmd.text || `Please take this over (sent from my phone):\n\n${about}`;
      const kit = await kitLaunch(h.doc?.ip).catch(() => null);
      let s = null;
      if (ref.sessionId && agentFor(id) !== 'codex' && !(chats.info(id).running && chats.info(id).sessionId === ref.sessionId)) {
        s = chats.find(id, ref.sessionId) || chats.startBackground(id, h.dir, { sessionId: ref.sessionId, configDir: accountFor(id), kit });
      }
      if (!s) {
        if (!chats.info(id).running) chats.start(id, h.dir, { mode: 'continue', configDir: accountFor(id), kit, agent: agentFor(id) });
        s = chats.sessions.get(id);
      }
      if (!s?.running) return no("Claude couldn't be started for that project");
      if (s.busy || s.compacting || s.afterCompact) return no('Claude is still working on that project: send it again when it finishes');
      if (!chats.sendTo(s, text)) return no('Nothing to send');
      chats.emitLive(id);
      const who = s.agent === 'codex' ? 'Codex' : 'Claude';
      return { ok: true, result: `Sent to ${who}: it is working on it`, state: `Sent to ${who}: working on it` };
    }
    if (cmd.type === 'allow' || cmd.type === 'deny' || cmd.type === 'answer') {
      const found = ref.rid && chats.pendingAsk(id, ref.rid);
      if (!found) return { ok: false, result: 'Already answered at the computer (or that chat ended)', state: 'Answered at the computer' };
      if (cmd.type === 'deny') { chats.respond(id, ref.rid, { behavior: 'deny', message: cmd.text ? `The user denied this from their phone: ${cmd.text}` : 'The user denied this from their phone.' }); return { ok: true, result: 'Denied', state: 'Denied' }; }
      if (cmd.type === 'answer') {
        const input = found.req.input || {};
        const answers = Object.fromEntries((input.questions || []).slice(0, 1).map((q) => [q.question, cmd.text]));
        chats.respond(id, ref.rid, { behavior: 'allow', updatedInput: { ...input, answers } });
        return { ok: true, result: 'Answered', state: `Answered: ${String(cmd.text).slice(0, 40)}` };
      }
      chats.respond(id, ref.rid, { behavior: 'allow' });
      return { ok: true, result: 'Allowed', state: 'Allowed' };
    }
    return no('Unknown command');
  }

  return { command, chatToPhone, exportFinished, activityOf, projectName, shares };
}
