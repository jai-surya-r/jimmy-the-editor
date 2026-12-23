// HDR phone footage (BT.2020 colours with an HLG curve, like an iPhone's) exports with the colours the app's player
// shows, not faded: the export used to read BT.2020 colours as BT.709 ones. Checked with the graphics card decoding it
// and on the CPU. The expected colours were measured from the app's own player (Chromium) on the same clip.
//   node tests/hdr-export.mjs
import fs from 'node:fs';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { WORK, startServer, api } from './lib/server.mjs';
import { FFMPEG } from '../server/ffmpeg.js';
import { wideGamut } from '../server/decodestream.js';

let failed = 0;
const ok = (c, m) => { console.log(`  ${c ? 'ok  ' : 'FAIL'}  ${m}`); if (!c) failed++; };
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

ok(wideGamut({ type: 'video', colorPrimaries: 'bt2020', colorTrc: 'arib-std-b67', colorRange: 'tv' })?.range === 'tv', 'HLG BT.2020 footage is converted');
ok(!!wideGamut({ type: 'video', colorPrimaries: null, colorTrc: 'smpte2084' }), 'PQ footage is converted');
ok(wideGamut({ type: 'video', colorPrimaries: 'bt709', colorTrc: 'bt709' }) === null && wideGamut({ type: 'video' }) === null, 'ordinary footage is left alone');

const DIR = path.join(WORK, 'hdr-export');
fs.rmSync(DIR, { recursive: true, force: true });
fs.mkdirSync(DIR, { recursive: true });
// 640×360 10-bit HEVC marked HLG / BT.2020: left half red at half signal, right half grey at half signal
const clip = path.join(DIR, 'iphone.mov');
const made = spawnSync(FFMPEG, ['-v', 'error', '-y', '-f', 'lavfi', '-i', 'color=0x800000:s=320x360:d=2:r=25', '-f', 'lavfi', '-i', 'color=0x808080:s=320x360:d=2:r=25',
  '-filter_complex', 'hstack,format=gbrp10le,zscale=m=bt2020nc:r=tv,format=yuv420p10le,setparams=color_primaries=bt2020:color_trc=arib-std-b67:colorspace=bt2020nc:range=tv',
  '-c:v', 'libx265', '-x265-params', 'log-level=error', '-pix_fmt', 'yuv420p10le',
  '-color_primaries', 'bt2020', '-color_trc', 'arib-std-b67', '-colorspace', 'bt2020nc', '-color_range', 'tv', clip]);
if (!fs.existsSync(clip)) { console.log(`  (could not make an HEVC test clip: ${String(made.stderr || '').slice(0, 200)})`); process.exit(0); }
fs.writeFileSync(path.join(DIR, 'project.json'), JSON.stringify({
  format: 'claude-edit/1', name: 'HDR export', settings: { defaultScaling: 'fit', stillDuration: 5, transitionDuration: 0.5 }, folders: [],
  media: [{ id: 'm1', name: 'iphone.mov', path: clip, type: 'video' }],
  sequences: [{ id: 's1', name: 'Wide', width: 640, height: 360, fps: 25, background: '#000000',
    tracks: [{ id: 'v1', kind: 'video' }, { id: 'a1', kind: 'audio' }],
    clips: [{ id: 'c1', type: 'video', media: 'm1', track: 'v1', start: 0, duration: 1, in: 0 }] }],
}, null, 2));

const rgbAt = (file, x, y) => {
  const r = spawnSync(FFMPEG, ['-v', 'error', '-ss', '0.5', '-i', file, '-frames:v', '1', '-vf', `crop=4:4:${x}:${y},scale=in_color_matrix=bt709:in_range=tv,format=rgb24`, '-f', 'rawvideo', '-'], { maxBuffer: 1 << 20 });
  return r.stdout?.length ? [...r.stdout.subarray(0, 3)] : null;
};
const near = (a, b, tol) => !!a && a.every((v, i) => Math.abs(v - b[i]) <= tol);
// the player shows half-signal BT.2020 red as about (160, 0, 0) and half-signal grey as (127, 127, 127); read as
// BT.709 (the old export) the red was about (128, 0, 0): faded
const RED = [160, 0, 0], GREY = [127, 127, 127];

for (const gpu of [true, false]) {
  const srv = await startServer({ env: gpu ? {} : { JIMMY_NO_HW_DECODE: '1' } });
  try {
    await api('POST', '/api/settings', { prerender: { enabled: false } });
    if (gpu) {
      const det = await api('POST', '/api/gpu/detect');
      const best = (det.detected?.devices || []).filter((d) => d.encode).sort((a, b) => (b.speedup || 0) - (a.speedup || 0))[0];
      if (!best) { console.log('  (no graphics card for exports here: the card run is skipped)'); continue; }
      await api('POST', '/api/settings', { gpu: { device: best.id, draft: 'gpu', high: 'gpu', battery: 'gpu' } });
      console.log(`  graphics card: ${best.name || best.id}`);
    }
    const { id } = await api('POST', '/api/projects/open', { path: DIR });
    for (let i = 0; i < 120; i++) { if ((await api('GET', `/api/p/${id}`)).doc.media[0].duration != null) break; await sleep(250); }
    fs.rmSync(path.join(DIR, '.cache', 'chunks'), { recursive: true, force: true });
    const who = gpu ? 'card' : 'CPU ';
    const r = await api('POST', `/api/p/${id}/render`, { sequenceId: 's1', quality: 'high', addVersion: false, name: `export-${gpu ? 'gpu' : 'cpu'}`, wait: true });
    ok(r.job.status === 'done', `${who}: exported (${r.job.status}${r.job.error ? `: ${r.job.error}` : ''}${r.job.engine ? `, ${r.job.engine}` : ''})`);
    const f = r.job.output && path.isAbsolute(r.job.output) ? r.job.output : path.join(DIR, r.job.outputRel || r.job.output || '');
    const red = rgbAt(f, 160, 180), grey = rgbAt(f, 480, 180);
    ok(near(red, RED, 8), `${who}: the red is as rich as in the player (${red} vs ${RED})`);
    ok(near(grey, GREY, 6), `${who}: the grey keeps its brightness (${grey} vs ${GREY})`);
  } finally { await srv.stop(); }
}
if (!failed) fs.rmSync(DIR, { recursive: true, force: true });
console.log(failed ? `hdr-export: ${failed} failed` : 'hdr-export: all checks passed');
process.exit(failed ? 1 : 0);
