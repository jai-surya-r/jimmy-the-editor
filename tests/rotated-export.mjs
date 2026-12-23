// Footage a phone marks as turned (a rotation in its metadata, like an iPhone .MOV shot upright) exports upright and
// unstretched, with the graphics card decoding it (CUDA / Quick Sync kept frames on the card, where ffmpeg can't turn
// them: they came out sideways, squeezed into the upright size) and on the CPU.
//   node tests/rotated-export.mjs
import fs from 'node:fs';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { WORK, startServer, api } from './lib/server.mjs';
import { FFMPEG } from '../server/ffmpeg.js';
import { decodePlan } from '../server/gpu.js';

let failed = 0;
const ok = (c, m) => { console.log(`  ${c ? 'ok  ' : 'FAIL'}  ${m}`); if (!c) failed++; };
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

// the plan itself: a turned clip is never left on the card
for (const dec of ['nvidia', 'intel', 'amd']) {
  const spec = { dec };
  const plain = decodePlan(spec, { codec: 'hevc', width: 1920, height: 1080 });
  const turned = decodePlan(spec, { codec: 'hevc', width: 1080, height: 1920, rotation: -90 });
  if (!plain) { console.log(`  (no ${dec} decoding on this system)`); continue; }
  ok(!turned || (!turned.cuda && !turned.qsv), `${dec}: a turned clip decodes with its frames brought back (${JSON.stringify(plain)} → ${JSON.stringify(turned)})`);
}

const DIR = path.join(WORK, 'rotated-export');
fs.rmSync(DIR, { recursive: true, force: true });
fs.mkdirSync(DIR, { recursive: true });
// 640×360 HEVC, red left half and blue right half, marked "turn 90°": shown upright it is 360×640, blue on top
const src = path.join(DIR, 'flat.mp4'), clip = path.join(DIR, 'phone.mp4');
spawnSync(FFMPEG, ['-v', 'error', '-y', '-f', 'lavfi', '-i', 'color=red:s=320x360:d=2:r=25', '-f', 'lavfi', '-i', 'color=blue:s=320x360:d=2:r=25',
  '-filter_complex', 'hstack', '-c:v', 'libx265', '-pix_fmt', 'yuv420p', src]);
spawnSync(FFMPEG, ['-v', 'error', '-y', '-display_rotation:v:0', '90', '-i', src, '-c', 'copy', clip]);
fs.writeFileSync(path.join(DIR, 'project.json'), JSON.stringify({
  format: 'claude-edit/1', name: 'Rotated export', settings: { defaultScaling: 'fit', stillDuration: 5, transitionDuration: 0.5 }, folders: [],
  media: [{ id: 'm1', name: 'phone.mp4', path: clip, type: 'video' }],
  sequences: [{ id: 's1', name: 'Vertical', width: 360, height: 640, fps: 25, background: '#00ff00',
    tracks: [{ id: 'v1', kind: 'video' }, { id: 'a1', kind: 'audio' }],
    clips: [{ id: 'c1', type: 'video', media: 'm1', track: 'v1', start: 0, duration: 1, in: 0 }] }],
}, null, 2));

// the colour at a point of the export's middle frame
const colourAt = (file, x, y) => {
  const r = spawnSync(FFMPEG, ['-v', 'error', '-ss', '0.5', '-i', file, '-frames:v', '1', '-vf', `crop=4:4:${x}:${y}`, '-f', 'rawvideo', '-pix_fmt', 'rgb24', '-'], { maxBuffer: 1 << 20 });
  if (!r.stdout?.length) return `(nothing read: ${String(r.stderr || r.error || '').slice(0, 160)})`;
  const [R, G, B] = r.stdout;
  return R > 180 && G < 80 && B < 80 ? 'red' : B > 180 && R < 80 && G < 80 ? 'blue' : G > 180 && R < 80 ? 'green' : `${R},${G},${B}`;
};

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
    let m = null;
    for (let i = 0; i < 120; i++) { m = (await api('GET', `/api/p/${id}`)).doc.media[0]; if (m.duration != null) break; await sleep(250); }
    ok(m.width === 360 && m.height === 640, `${gpu ? 'card' : 'CPU '}: the clip is read as upright ${m.width}×${m.height}`);
    fs.rmSync(path.join(DIR, '.cache', 'chunks'), { recursive: true, force: true });
    const r = await api('POST', `/api/p/${id}/render`, { sequenceId: 's1', quality: 'high', addVersion: false, name: `export-${gpu ? 'gpu' : 'cpu'}`, wait: true });
    ok(r.job.status === 'done', `${gpu ? 'card' : 'CPU '}: exported (${r.job.status}${r.job.error ? `: ${r.job.error}` : ''}${r.job.engine ? `, ${r.job.engine}` : ''})`);
    const f = r.job.output && path.isAbsolute(r.job.output) ? r.job.output : path.join(DIR, r.job.outputRel || r.job.output || '');
    const pts = { topLeft: colourAt(f, 20, 20), topRight: colourAt(f, 340, 20), bottomLeft: colourAt(f, 20, 620), bottomRight: colourAt(f, 340, 620) };
    // upright: one colour across the top, the other across the bottom, filling the frame (no green background showing)
    const upright = pts.topLeft === pts.topRight && pts.bottomLeft === pts.bottomRight && pts.topLeft !== pts.bottomLeft && /^(red|blue)$/.test(pts.topLeft) && /^(red|blue)$/.test(pts.bottomLeft);
    ok(upright, `${gpu ? 'card' : 'CPU '}: the export is upright, not sideways or stretched (${JSON.stringify(pts)})`);
  } finally { await srv.stop(); }
}
if (!failed) fs.rmSync(DIR, { recursive: true, force: true });
console.log(failed ? `rotated-export: ${failed} failed` : 'rotated-export: all checks passed');
process.exit(failed ? 1 : 0);
