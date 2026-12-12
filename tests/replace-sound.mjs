// Replace footage with a file that has no sound: keep the current file's sound (only the picture is replaced), or
// replace both (the audio clips go silent). By real mouse in the desktop app.
//   JIMMY_APP=electron node tests/replace-sound.mjs
import fs from 'node:fs';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { startServer, api, WORK, PORT } from './lib/server.mjs';
import { FFMPEG } from '../server/ffmpeg.js';

if (process.env.JIMMY_APP !== 'electron') { console.error('run with JIMMY_APP=electron'); process.exit(1); }
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
let failed = 0;
const ok = (c, m) => { console.log(`  ${c ? 'ok  ' : 'FAIL'}  ${m}`); if (!c) failed++; };
const DEBUG_PORT = 9348;
const DIR = path.join(WORK, 'replace-sound');
const ff = (args) => { const r = spawnSync(FFMPEG, ['-v', 'error', '-y', ...args]); if (r.status !== 0) throw new Error(String(r.stderr).slice(-400)); };

fs.rmSync(DIR, { recursive: true, force: true });
fs.mkdirSync(path.join(DIR, 'media'), { recursive: true });
const pic = (color) => ['-f', 'lavfi', '-i', `color=c=${color}:size=640x360:rate=25:duration=6`];
ff([...pic('0x3355ff'), '-f', 'lavfi', '-i', 'sine=frequency=440:sample_rate=48000:duration=6,volume=0.5', '-c:v', 'libx264', '-preset', 'ultrafast', '-pix_fmt', 'yuv420p', '-c:a', 'aac', '-shortest', path.join(DIR, 'media', 'camera.mp4')]);
ff([...pic('0xff3355'), '-c:v', 'libx264', '-preset', 'ultrafast', '-pix_fmt', 'yuv420p', path.join(DIR, 'media', 'vfx-render.mp4')]);
ff([...pic('0x33ff55'), '-c:v', 'libx264', '-preset', 'ultrafast', '-pix_fmt', 'yuv420p', path.join(DIR, 'media', 'vfx-render-2.mp4')]);
const doc = {
  format: 'claude-edit/1', name: 'Replace sound test',
  media: [{ id: 'm_cam', name: 'camera.mp4', path: 'media/camera.mp4', type: 'video', hasAudio: true, hasVideo: true, duration: 6, width: 640, height: 360, fps: 25, tags: ['plate'] }],
  sequences: [{ id: 's_main', name: 'Main', width: 640, height: 360, fps: 25, background: '#000000',
    tracks: [{ id: 'v1', kind: 'video' }, { id: 'a1', kind: 'audio' }],
    clips: [
      { id: 'c_v1', type: 'video', track: 'v1', media: 'm_cam', start: 0, duration: 2, in: 0, link: 'l_1' },
      { id: 'c_a1', type: 'audio', track: 'a1', media: 'm_cam', start: 0, duration: 2, in: 0, link: 'l_1' },
      { id: 'c_v2', type: 'video', track: 'v1', media: 'm_cam', start: 2, duration: 2, in: 3, link: 'l_2' },
      { id: 'c_a2', type: 'audio', track: 'a1', media: 'm_cam', start: 2, duration: 2, in: 3, link: 'l_2' },
    ], markers: [] }],
};
fs.writeFileSync(path.join(DIR, 'project.json'), JSON.stringify(doc, null, 2));

const srv = await startServer({ env: { JIMMY_DEBUG_PORT: String(DEBUG_PORT) }, visible: true });
let page;
try {
  const { id } = await api('POST', '/api/projects/open', { path: DIR });
  page = await connectPage();
  await page.call(() => { localStorage.removeItem('ce.tabs'); localStorage.removeItem('ce.activeTab'); localStorage.removeItem('ce.edit.muted'); location.reload(); });
  await sleep(1500);
  for (let i = 0; i < 100; i++) { if (await page.call(() => !!window.__jimmy).catch(() => false)) break; await sleep(200); }
  await page.call((p) => { window.__jimmy.openProject(p); }, id);
  for (let i = 0; i < 100; i++) { if (await page.call(() => !!document.querySelector('.tl-row') && !!window.__jimmy.activeTab().store.get().mediaStatus.m_cam?.probed).catch(() => false)) break; await sleep(200); }

  const openReplace = (file) => page.call(async (f) => {
    const t = window.__jimmy.activeTab();
    const { post } = await import('/js/core/api.js');
    const { openDialog } = await import('/js/core/notify.js');
    const { ReplaceDialog } = await import('/js/ui/replace.js');
    const check = await post(`/api/p/${t.projectId}/media/m_cam/replace-check`, { path: f });
    openDialog(ReplaceDialog, { tab: t, media: t.doc.media.find((m) => m.id === 'm_cam'), check });
    await new Promise((r) => setTimeout(r, 300));
    return { audioLost: check.audioLost, warnings: check.warnings };
  }, file);
  const clickAt = async (sel, text) => {
    const r = await page.call((s, tx) => { const el = [...document.querySelectorAll(s)].find((x) => !tx || x.textContent.includes(tx)); if (!el) return null; const b = el.getBoundingClientRect(); return [b.left + Math.min(12, b.width / 2), b.top + b.height / 2]; }, sel, text);
    if (!r) return false;
    await page.send('Input.dispatchMouseEvent', { type: 'mouseMoved', x: r[0], y: r[1] });
    await page.send('Input.dispatchMouseEvent', { type: 'mousePressed', x: r[0], y: r[1], button: 'left', buttons: 1, clickCount: 1 });
    await page.send('Input.dispatchMouseEvent', { type: 'mouseReleased', x: r[0], y: r[1], button: 'left', buttons: 0, clickCount: 1 });
    await sleep(300);
    return true;
  };
  const dialog = () => page.call(() => { const m = document.querySelector('.modal'); if (!m) return null; return { text: m.textContent, radios: [...m.querySelectorAll('.replace-opt input')].map((i) => i.checked), button: [...m.querySelectorAll('button')].map((b) => b.textContent.trim()).filter(Boolean).pop(), warn: [...m.querySelectorAll('.replace-msg.is-warn')].map((x) => x.textContent) }; });
  const state = () => page.call(() => {
    const d = window.__jimmy.activeTab().doc; const by = Object.fromEntries(d.media.map((m) => [m.id, m]));
    const s = d.sequences[0];
    return { media: d.media.map((m) => `${m.id}:${m.path}:${m.hasAudio}`), clips: Object.fromEntries(s.clips.map((c) => [c.id, by[c.media]?.path])), links: s.clips.map((c) => c.link).join(','), names: d.media.map((m) => m.name), tags: d.media.map((m) => (m.tags || []).join('/')) };
  });
  // the loudest moment over a second of playback (sampled every 100 ms), with what was sounding then
  const level = async (from = 0.3) => {
    await page.call((x) => { const e = window.__jimmy.activeTab().engine; e.pause(); e.seek(x); e.play(); }, from);
    const r = await page.call(async () => {
      const { audioGraph } = await import('/js/core/playback.js');
      const a = audioGraph().meters[0]; const b = new Float32Array(a.fftSize);
      let peak = 0, who = '';
      for (let i = 0; i < 12; i++) {
        await new Promise((res) => setTimeout(res, 100));
        a.getFloatTimeDomainData(b);
        let p = 0; for (const x of b) p = Math.max(p, Math.abs(x));
        if (p > peak) { peak = p; who = [...window.__jimmy.activeTab().engine.audios.values()].filter((x) => !x.el.paused).map((x) => `${x.owner}@${x.el.src.split('/').slice(-2).join('/')} g=${x.gain.gain.value.toFixed(2)}`).join(', ') + ` t=${window.__jimmy.activeTab().engine.t.toFixed(2)}`; }
      }
      window.__jimmy.activeTab().engine.pause();
      return { peak: +peak.toFixed(3), who };
    });
    return r;
  };

  // ------------------------------------------------------------ keep the sound
  const chk = await openReplace(path.join(DIR, 'media', 'vfx-render.mp4'));
  ok(chk.audioLost === 2 && !chk.warnings.some((w) => /no audio/.test(w)), `the check counts the 2 audio clips that would lose their sound (${JSON.stringify(chk)})`);
  let dlg = await dialog();
  ok(dlg && /has no sound/.test(dlg.text) && JSON.stringify(dlg.radios) === '[true,false]', `the dialog asks, with "Keep the current sound" chosen (${dlg && JSON.stringify(dlg.radios)})`);
  ok(dlg && dlg.button === 'Replace' && !dlg.warn.length, `keeping the sound: no warning, the button says Replace (${dlg && dlg.button})`);
  await clickAt('.replace-opt', 'Replace both');
  dlg = await dialog();
  ok(dlg && JSON.stringify(dlg.radios) === '[false,true]' && dlg.warn.some((w) => /will be silent/.test(w)) && dlg.button === 'Replace anyway', `"Replace both": warns the audio clips will be silent (${dlg && dlg.warn.join(' | ')})`);
  await clickAt('.replace-opt', 'Keep the current sound');
  await clickAt('.modal button', 'Replace');
  await sleep(500);
  let s = await state();
  ok(s.clips.c_v1 === 'media/vfx-render.mp4' && s.clips.c_v2 === 'media/vfx-render.mp4', `the video clips use the new file (${s.clips.c_v1})`);
  ok(s.clips.c_a1 === 'media/camera.mp4' && s.clips.c_a2 === 'media/camera.mp4', `the audio clips keep the camera file (${s.clips.c_a1})`);
  ok(s.media.length === 2 && s.names.includes('camera.mp4') && s.names.includes('vfx-render.mp4') && s.tags.every((t) => t === 'plate'), `the bin has the new file and an item of its own for the camera sound (${s.media.join(', ')})`);
  ok(s.links === 'l_1,l_1,l_2,l_2', 'the clips stay linked');
  const toast = await page.call(() => [...document.querySelectorAll('.toast')].map((x) => x.textContent).join(' | '));
  ok(/keep the sound of camera\.mp4/.test(toast), `it says so ("${toast.slice(0, 120)}")`);
  for (let i = 0; i < 60; i++) { if (await page.call(() => { const t = window.__jimmy.activeTab(); return t.doc.media.every((m) => t.store.get().mediaStatus[m.id]?.probed); })) break; await sleep(250); }
  const loud = await level();
  ok(loud.peak > 0.01, `the sound plays (level ${loud.peak})`);

  // a second replacement without sound: the camera item already exists, so no third item is made
  await openReplace(path.join(DIR, 'media', 'vfx-render-2.mp4'));
  dlg = await dialog();
  ok(dlg === null || !/has no sound/.test(dlg.text), 'replacing the picture again: no audio clips use it any more, so nothing to ask');
  if (dlg) await clickAt('.modal button', 'Replace');
  await sleep(400);
  s = await state();
  ok(s.media.length === 2 && s.clips.c_v1 === 'media/vfx-render-2.mp4' && s.clips.c_a1 === 'media/camera.mp4', `the picture changes again, the sound stays (${JSON.stringify(s.clips)})`);

  // undo both: everything back on the camera file, one item
  await page.call(() => { const t = window.__jimmy.activeTab(); t.undo(); t.undo(); });
  await sleep(400);
  s = await state();
  ok(s.media.length === 1 && Object.values(s.clips).every((p) => p === 'media/camera.mp4'), `Ctrl+Z twice puts everything back (${s.media.join(', ')})`);

  // ------------------------------------------------------------ replace both
  await openReplace(path.join(DIR, 'media', 'vfx-render.mp4'));
  await clickAt('.replace-opt', 'Replace both');
  await clickAt('.modal button', 'Replace anyway');
  await sleep(500);
  s = await state();
  ok(s.media.length === 1 && Object.values(s.clips).every((p) => p === 'media/vfx-render.mp4'), `"Replace both": every clip uses the new file, no extra item (${JSON.stringify(s.clips)})`);
  for (let i = 0; i < 60; i++) { if (await page.call(() => { const t = window.__jimmy.activeTab(); return t.store.get().mediaStatus.m_cam?.probed && /vfx/.test(t.store.get().mediaStatus.m_cam?.abs || ''); })) break; await sleep(250); }
  const quiet = await level();
  ok(quiet.peak < 0.005, `and they are silent, as the dialog said (level ${quiet.peak}${quiet.who ? `, loudest with ${quiet.who}` : ''})`);
  const cut = await level(1.4);
  ok(cut.peak < 0.005, `also across the cut to the next clip (level ${cut.peak}${cut.who ? `, loudest with ${cut.who}` : ''})`);

  // a file with sound: nothing to ask
  await page.call(() => window.__jimmy.activeTab().undo());
  await sleep(300);
  const withSound = await page.call(async (f) => { const t = window.__jimmy.activeTab(); const { post } = await import('/js/core/api.js'); return (await post(`/api/p/${t.projectId}/media/m_cam/replace-check`, { path: f })).audioLost; }, path.join(DIR, 'media', 'camera.mp4'));
  ok(!withSound, `a new file with sound: no question (audioLost ${withSound})`);
} catch (e) {
  console.error(e); failed++;
} finally {
  try { page?.close(); } catch { /* closed */ }
  await srv.stop();
}
console.log(failed ? `replace-sound: ${failed} failed` : 'replace-sound: all checks passed');
process.exit(failed ? 1 : 0);

async function connectPage() {
  let target = null;
  for (let i = 0; i < 100 && !target; i++) {
    try { target = (await (await fetch(`http://127.0.0.1:${DEBUG_PORT}/json/list`)).json()).find((t) => t.type === 'page' && t.url.startsWith(`http://127.0.0.1:${PORT}/`) && !/render\.html|motion/.test(t.url)); } catch { /* not yet */ }
    if (!target) await sleep(200);
  }
  if (!target) throw new Error('the editor window did not show up on the DevTools port');
  const ws = new WebSocket(target.webSocketDebuggerUrl);
  await new Promise((res, rej) => { ws.onopen = res; ws.onerror = rej; });
  let seq = 0;
  const pending = new Map();
  ws.onmessage = (e) => {
    const msg = JSON.parse(e.data);
    const p = pending.get(msg.id);
    if (!p) return;
    pending.delete(msg.id);
    if (msg.error) p.reject(new Error(msg.error.message)); else p.resolve(msg.result);
  };
  const send = (method, params = {}) => new Promise((resolve, reject) => { const i = ++seq; pending.set(i, { resolve, reject }); ws.send(JSON.stringify({ id: i, method, params })); });
  const call = async (fn, ...a) => {
    const r = await send('Runtime.evaluate', { expression: `(${fn})(...${JSON.stringify(a)})`, awaitPromise: true, returnByValue: true });
    if (r.exceptionDetails) throw new Error(r.exceptionDetails.exception?.description || r.exceptionDetails.text);
    return r.result.value;
  };
  for (let i = 0; i < 100; i++) { if (await call(() => !!window.__jimmy).catch(() => false)) break; await sleep(200); }
  await send('Page.bringToFront').catch(() => {});
  await send('Emulation.setFocusEmulationEnabled', { enabled: true }).catch(() => {});
  return { send, call };
}
