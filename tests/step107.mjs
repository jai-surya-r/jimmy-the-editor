// Step 107 (server; tests/lib/fake-claude.mjs stands in for `claude`, nothing is sent to Claude): review batches.
//   While Claude fixes a batch of review comments (a message sent with batch: true), a graphic it changes waits to
//   render until the turn ends; one changed before the batch keeps rendering; a still of the timeline (vedit frame)
//   draws the changed graphic from its HTML meanwhile; an export (settle) doesn't wait for the batch.
//   node tests/step107.mjs
import fs from 'node:fs';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { startServer, api, WORK, ROOT } from './lib/server.mjs';
import { FFMPEG } from '../server/ffmpeg.js';

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
let failed = 0;
const ok = (c, m) => { console.log(`  ${c ? 'ok  ' : 'FAIL'}  ${m}`); if (!c) failed++; };
const until = async (fn, ms = 20000) => { const t = Date.now(); for (;;) { const v = await fn(); if (v) return v; if (Date.now() - t > ms) return v; await sleep(200); } };
const DIR = path.join(WORK, 'step107');
fs.rmSync(DIR, { recursive: true, force: true });
const BIN = path.join(DIR, 'bin');
fs.mkdirSync(BIN, { recursive: true });
const fake = path.join(ROOT, 'tests', 'lib', 'fake-claude.mjs');
fs.writeFileSync(path.join(BIN, 'claude.cmd'), `@node "${fake}" %*\r\n`);
fs.writeFileSync(path.join(BIN, 'claude'), `#!/bin/sh\nexec node "${fake}" "$@"\n`);
fs.chmodSync(path.join(BIN, 'claude'), 0o755);
const pathKey = Object.keys(process.env).find((k) => k.toUpperCase() === 'PATH') || 'PATH';

// a project with one graphic filling a 640×360 sequence: a plain colour (param bg)
const proj = path.join(DIR, 'proj');
fs.mkdirSync(path.join(proj, 'motion'), { recursive: true });
fs.writeFileSync(path.join(proj, 'motion', 'box.html'), `<!doctype html><html><head>
<script type="application/json" id="motion">{ "duration": 4, "width": 640, "height": 360, "fps": 25, "params": { "bg": "#ff0000" } }</script>
<style>html,body{margin:0;background:transparent}#b{position:absolute;inset:0;background:var(--bg)}</style></head><body><div id="b"></div></body></html>`);
fs.writeFileSync(path.join(proj, 'project.json'), JSON.stringify({ format: 'claude-edit/1', name: 'Batch', media: [], folders: [],
  sequences: [{ id: 's1', name: 'Main', width: 640, height: 360, fps: 25, background: '#000000', tracks: [{ id: 'v1', kind: 'video' }], clips: [] }] }, null, 2));

// the colour in the middle of a PNG: [r, g, b]
const pixel = (file) => [...execFileSync(FFMPEG, ['-v', 'error', '-i', file, '-vf', 'crop=8:8:(iw-8)/2:(ih-8)/2,scale=1:1', '-f', 'rawvideo', '-pix_fmt', 'rgb24', '-'])];
const near = (p, q) => p.every((v, i) => Math.abs(v - q[i]) < 40);
const RED = [255, 0, 0], BLUE = [0, 0, 255], YELLOW = [255, 255, 0], GREEN = [0, 255, 0];

const srv = await startServer({ env: { [pathKey]: `${BIN}${path.delimiter}${process.env[pathKey]}` } });
try {
  const { id } = await api('POST', '/api/projects/open', { path: proj });
  const { id: mid } = await api('POST', `/api/p/${id}/motion`, { src: 'motion/box.html', place: { sequenceId: 's1', start: 0 } });
  const info = () => api('GET', `/api/p/${id}/motion/${mid}`);
  const ready = async (color) => until(async () => { const r = await info(); return r.status?.state === 'ready' && r.params?.bg === color && r; }, 60000);
  ok(await ready('#ff0000'), 'the graphic renders (red)');
  const still = async () => api('POST', `/api/p/${id}/still`, { sequenceId: 's1', time: 1, maxSide: 640 });
  let s = await still();
  ok(near(pixel(s.path), RED) && !s.live.length, `a still shows the rendered graphic (${pixel(s.path)})`);

  const stack = async () => (await api('GET', '/api/motion/stack')).stack.filter((x) => x.projectId === id);
  const batch = async () => {
    await api('POST', `/api/p/${id}/chat/start`, { mode: 'new' });
    await until(async () => (await api('GET', `/api/p/${id}/chat`)).running);
    // "fg": the stand-in runs a command and waits, so the turn stays busy until the chat is stopped
    await api('POST', `/api/p/${id}/chat/send`, { text: 'fg', batch: true });
    await until(async () => (await api('GET', `/api/p/${id}/chat`)).busy);
    await sleep(1200);
  };
  const endBatch = () => api('POST', `/api/p/${id}/chat/stop`);

  // batch 1: a change made during it waits
  await batch();
  await api('POST', `/api/p/${id}/motion/${mid}/set`, { params: { bg: '#0000ff' } });
  const deferred = await until(async () => { const r = await info(); return r.status?.deferred && r.params?.bg === '#0000ff' && r; });
  ok(!!deferred && deferred.status.state === 'queued', `changed during a batch: it waits to render (${JSON.stringify(deferred?.status && { state: deferred.status.state, deferred: deferred.status.deferred })})`);
  await sleep(2500);
  ok((await info()).status?.state === 'queued', '…and still waits a moment later (nothing renders the half-done batch)');
  ok((await stack()).some((x) => x.state === 'deferred'), "the render stack shows it as after Claude's batch");
  s = await still();
  ok(near(pixel(s.path), BLUE) && s.live.length === 1, `vedit frame draws the change from the HTML before any render (${pixel(s.path)}, live: ${s.live})`);
  await endBatch();
  ok(await ready('#0000ff'), 'the batch ends: it renders by itself');
  s = await still();
  ok(near(pixel(s.path), BLUE) && !s.live.length, 'a still now uses the rendered file');

  // a change from before a batch keeps rendering during it; one made during it waits; an export doesn't wait
  await api('POST', `/api/p/${id}/motion/${mid}/set`, { params: { bg: '#ffff00' } });
  await until(async () => (await info()).params?.bg === '#ffff00' && (await info()).status?.state !== 'ready');
  await batch();
  const yellow = await ready('#ffff00');
  ok(!!yellow, 'a render started before the batch finishes during it');
  await api('POST', `/api/p/${id}/motion/${mid}/set`, { params: { bg: '#00ff00' } });
  ok(!!(await until(async () => (await info()).status?.deferred)), 'a new change in this batch waits again');
  const t0 = Date.now();
  const settled = await api('POST', `/api/p/${id}/motion/${mid}/render`, { wait: true });
  ok(settled.status?.state === 'ready' && settled.params?.bg === '#00ff00', `an export needing it doesn't wait for the batch (${Math.round((Date.now() - t0) / 1000)} s)`);
  ok((await api('GET', `/api/p/${id}/chat`)).busy, '…while the batch is still going');
  await endBatch();

  // a message that isn't a batch holds nothing
  await api('POST', `/api/p/${id}/chat/start`, { mode: 'new' });
  await until(async () => (await api('GET', `/api/p/${id}/chat`)).running);
  await api('POST', `/api/p/${id}/chat/send`, { text: 'fg' });
  await until(async () => (await api('GET', `/api/p/${id}/chat`)).busy);
  await sleep(1200);
  await api('POST', `/api/p/${id}/motion/${mid}/set`, { params: { bg: '#ff0000' } });
  ok(await ready('#ff0000'), 'an ordinary message (not a batch): renders as before');
  await endBatch();
} finally { await srv.stop(); }
console.log(failed ? `step107: ${failed} failed` : 'step107: all checks passed');
process.exit(failed ? 1 : 0);
