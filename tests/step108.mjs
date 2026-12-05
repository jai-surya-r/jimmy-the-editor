// Step 108 (server; tests/lib/fake-claude.mjs stands in for `claude`, nothing is sent to Claude): a batch of review
//   comments holds back only the graphics its own sequence shows (directly or through a nested sequence); graphics
//   only other sequences use render as usual. `vedit fixed` marks comments fixed before the final check.
//   node tests/step108.mjs
import fs from 'node:fs';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { startServer, api, WORK, ROOT, PORT } from './lib/server.mjs';

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
let failed = 0;
const ok = (c, m) => { console.log(`  ${c ? 'ok  ' : 'FAIL'}  ${m}`); if (!c) failed++; };
const until = async (fn, ms = 20000) => { const t = Date.now(); for (;;) { const v = await fn(); if (v) return v; if (Date.now() - t > ms) return v; await sleep(200); } };
const DIR = path.join(WORK, 'step108');
fs.rmSync(DIR, { recursive: true, force: true });
const BIN = path.join(DIR, 'bin');
fs.mkdirSync(BIN, { recursive: true });
const fake = path.join(ROOT, 'tests', 'lib', 'fake-claude.mjs');
fs.writeFileSync(path.join(BIN, 'claude.cmd'), `@node "${fake}" %*\r\n`);
fs.writeFileSync(path.join(BIN, 'claude'), `#!/bin/sh\nexec node "${fake}" "$@"\n`);
fs.chmodSync(path.join(BIN, 'claude'), 0o755);
const pathKey = Object.keys(process.env).find((k) => k.toUpperCase() === 'PATH') || 'PATH';

// three sequences: s1 and s2 each with a graphic of their own, s3 nesting s1
const proj = path.join(DIR, 'proj');
fs.mkdirSync(path.join(proj, 'motion'), { recursive: true });
const box = `<!doctype html><html><head>
<script type="application/json" id="motion">{ "duration": 4, "width": 640, "height": 360, "fps": 25, "params": { "bg": "#ff0000" } }</script>
<style>html,body{margin:0;background:transparent}#b{position:absolute;inset:0;background:var(--bg)}</style></head><body><div id="b"></div></body></html>`;
fs.writeFileSync(path.join(proj, 'motion', 'a.html'), box);
fs.writeFileSync(path.join(proj, 'motion', 'b.html'), box);
const seq = (id, name, clips = []) => ({ id, name, width: 640, height: 360, fps: 25, background: '#000000', tracks: [{ id: 'v1', kind: 'video' }], clips });
fs.writeFileSync(path.join(proj, 'project.json'), JSON.stringify({ format: 'claude-edit/1', name: 'Batch', media: [], folders: [],
  sequences: [seq('s1', 'One'), seq('s2', 'Two'),
    seq('s3', 'Outer', [{ id: 'c_n1', type: 'sequence', sequence: 's1', track: 'v1', start: 0, duration: 4, in: 0, transform: { x: 0, y: 0, scale: 1, rotation: 0, opacity: 1 } }])] }, null, 2));

const srv = await startServer({ env: { [pathKey]: `${BIN}${path.delimiter}${process.env[pathKey]}` } });
try {
  const { id } = await api('POST', '/api/projects/open', { path: proj });
  const { id: a } = await api('POST', `/api/p/${id}/motion`, { src: 'motion/a.html', place: { sequenceId: 's1', start: 0 } });
  const { id: b } = await api('POST', `/api/p/${id}/motion`, { src: 'motion/b.html', place: { sequenceId: 's2', start: 0 } });
  const info = (mid) => api('GET', `/api/p/${id}/motion/${mid}`);
  const ready = (mid, color) => until(async () => { const r = await info(mid); return r.status?.state === 'ready' && r.params?.bg === color && r; }, 60000);
  const set = (mid, color) => api('POST', `/api/p/${id}/motion/${mid}/set`, { params: { bg: color } });
  const waiting = (mid, color) => until(async () => { const r = await info(mid); return r.params?.bg === color && r.status?.deferred && r; }, 5000);
  ok((await ready(a, '#ff0000')) && (await ready(b, '#ff0000')), 'both graphics render');

  const batch = async (batchSeq) => {
    await api('POST', `/api/p/${id}/chat/start`, { mode: 'new' });
    await until(async () => (await api('GET', `/api/p/${id}/chat`)).running);
    await api('POST', `/api/p/${id}/chat/send`, { text: 'fg', batch: true, batchSeq });
    await until(async () => (await api('GET', `/api/p/${id}/chat`)).busy);
    await sleep(1200);
  };
  const endBatch = () => api('POST', `/api/p/${id}/chat/stop`);

  // a batch on s2: its graphic waits, s1's renders
  await batch('s2');
  await set(a, '#0000ff');
  await set(b, '#0000ff');
  ok(!!(await waiting(b, '#0000ff')), "a batch on Two: Two's graphic waits");
  ok(!!(await ready(a, '#0000ff')), "…while One's graphic (not in Two) renders at once");
  await sleep(2000);
  ok((await info(b)).status?.state === 'queued', "…and Two's still waits");
  await endBatch();
  ok(!!(await ready(b, '#0000ff')), "the batch ends: Two's graphic renders");

  // a batch on s3, which nests s1: s1's graphic waits (s3 shows it), s2's renders
  await batch('s3');
  await set(a, '#00ff00');
  await set(b, '#00ff00');
  ok(!!(await waiting(a, '#00ff00')), "a batch on Outer (nests One): One's graphic waits");
  ok(!!(await ready(b, '#00ff00')), "…Two's renders at once");
  await endBatch();
  ok(!!(await ready(a, '#00ff00')), "the batch ends: One's graphic renders");

  // a batch whose sequence isn't known holds every graphic, as before
  await batch(undefined);
  await set(a, '#ffff00');
  await set(b, '#ffff00');
  ok(!!(await waiting(a, '#ffff00')) && !!(await waiting(b, '#ffff00')), 'a batch without a sequence: both wait');
  await endBatch();
  ok(!!(await ready(a, '#ffff00')) && !!(await ready(b, '#ffff00')), '…and both render when it ends');

  // vedit fixed: marks comments fixed (the Review tab's "fixed, not checked" when the turn stops before resolving)
  const p = await api('GET', `/api/p/${id}`);
  const doc = p.reviews || { versions: [], comments: [] };
  doc.comments.push({ id: 'cm_one', version: 'v_x', t: 1, tEnd: null, text: 'make it blue', author: 'You', createdAt: new Date().toISOString(), resolved: false, drawing: [], replies: [] },
    { id: 'cm_two', version: 'v_x', t: 2, tEnd: null, text: 'typo', author: 'You', createdAt: new Date().toISOString(), resolved: false, drawing: [], replies: [] });
  await api('PUT', `/api/p/${id}/reviews`, { doc, baseRev: p.reviewsRev, clientId: 'test' });
  const out = execFileSync(process.execPath, [path.join(ROOT, 'bin', 'vedit.mjs'), 'fixed', 'cm_one', 'cm_two'], { cwd: proj, env: { ...process.env, CLAUDE_EDIT_URL: `http://127.0.0.1:${PORT}` }, encoding: 'utf8' });
  const after = (await api('GET', `/api/p/${id}`)).reviews.comments;
  ok(after.filter((c) => c.fixed && !c.resolved).length === 2, `vedit fixed marks both, still open (${out.trim()})`);
} finally { await srv.stop(); }
console.log(failed ? `step108: ${failed} failed` : 'step108: all checks passed');
process.exit(failed ? 1 : 0);
