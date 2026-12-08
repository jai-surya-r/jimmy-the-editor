#!/usr/bin/env node
// Footage dated in the future (a camera whose clock runs ahead) keeps its proxy: before, the proxy next to it was
// always older than the footage's date, so it was made again every time the project opened.
//   node tests/proxy-future.mjs
// A throwaway template project with a 4K clip in 4_Footage/A_Roll dated 60 days ahead: the proxy is made once; after
// a restart it is ready at once and isn't made again. A clip really replaced after its proxy was made (put on the
// drive later, an ordinary date) still gets a new one.
import fs from 'node:fs';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { WORK, startServer, api } from './lib/server.mjs';
import { FFMPEG } from '../server/ffmpeg.js';

const DATA = path.join(WORK, 'proxy-future-data');
const DIR = path.join(WORK, 'proxy-future', 'Proj');
const CLIP = path.join(DIR, '4_Footage', 'A_Roll', 'C0013.MP4');
const PROXY = path.join(DIR, '4_Footage', 'A_Roll', 'Proxies', 'C0013_proxy.mp4');
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
let failed = 0;
const check = (ok, what) => { console.log(`  ${ok ? 'ok  ' : 'FAIL'}  ${what}`); if (!ok) failed++; };
const until = async (fn, ms, what) => {
  const end = Date.now() + ms;
  for (;;) {
    const v = await fn();
    if (v) return v;
    if (Date.now() > end) throw new Error(`timed out waiting for ${what}`);
    await sleep(300);
  }
};

fs.rmSync(path.join(WORK, 'proxy-future'), { recursive: true, force: true });
fs.rmSync(DATA, { recursive: true, force: true });
for (const d of ['1_Assets/4_Overlays', '2_Audio', '3_Exports/1_After Effects Exports', '4_Footage/A_Roll', '5_Projects']) fs.mkdirSync(path.join(DIR, d), { recursive: true });
const clip = (file, color) => {
  const r = spawnSync(FFMPEG, ['-v', 'error', '-y', '-f', 'lavfi', '-i', `color=c=${color}:size=3840x2160:rate=25:duration=1`, '-c:v', 'libx264', '-preset', 'ultrafast', '-pix_fmt', 'yuv420p', file]);
  if (r.status !== 0) throw new Error(`ffmpeg: ${r.stderr}`);
};
clip(CLIP, 'red');
const ahead = new Date(Date.now() + 60 * 86400e3);
fs.utimesSync(CLIP, ahead, ahead);

const env = { JIMMY_DATA_DIR: DATA };
const status = async (id, vid) => (await api('GET', `/api/p/${id}`)).mediaStatus[vid] || {};
let server = await startServer({ env });
let id, vid, made;
try {
  ({ id } = await api('POST', '/api/projects/open', { path: DIR }));
  ([vid] = (await api('POST', `/api/p/${id}/media/link`, { paths: [CLIP] })).ids);
  await until(async () => (await status(id, vid)).proxy === 'ready', 180000, 'the proxy');
  made = fs.statSync(PROXY).mtimeMs;
  check(fs.existsSync(PROXY) && fs.statSync(CLIP).mtimeMs > Date.now() + 86400e3, 'the proxy is made next to footage dated 60 days ahead');
} finally { await server.stop(); }

for (const round of [1, 2]) {
  server = await startServer({ env, log: path.join(WORK, `server-proxy-future-${round}.log`) });
  try {
    await api('POST', '/api/projects/open', { path: DIR });
    const st = await until(async () => { const s = await status(id, vid); return s.probed && s; }, 60000, 'the clip');
    await sleep(1500);
    const later = await status(id, vid);
    check(st.proxy === 'ready' && later.proxy === 'ready' && fs.statSync(PROXY).mtimeMs === made, `restart ${round}: the proxy is ready at once and not made again (${st.proxy}, then ${later.proxy})`);
  } finally { await server.stop(); }
}

// replaced by another take (a new file on the drive, an ordinary date): a new proxy
await sleep(1100);
fs.rmSync(CLIP);
clip(CLIP, 'blue');
server = await startServer({ env, log: path.join(WORK, 'server-proxy-future-3.log') });
try {
  await api('POST', '/api/projects/open', { path: DIR });
  await until(async () => (await status(id, vid)).proxy === 'ready' && fs.statSync(PROXY).mtimeMs > made, 180000, 'a new proxy');
  check(true, 'footage replaced by a newer take: its proxy is made again');
} catch (err) { check(false, err.message); } finally { await server.stop(); }

console.log(failed ? `proxy-future: ${failed} failed` : 'proxy-future: all checks passed');
process.exit(failed ? 1 : 0);
