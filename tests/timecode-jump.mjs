// Clicking the playhead time (under the Program monitor and in the timeline's corner), typing a time and pressing
// Enter moves the playhead there, by real mouse and keys in the desktop app.
//   JIMMY_APP=electron node tests/timecode-jump.mjs
import { startServer, openGolden, PORT } from './lib/server.mjs';

if (process.env.JIMMY_APP !== 'electron') { console.error('run with JIMMY_APP=electron'); process.exit(1); }
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
let failed = 0;
const ok = (c, m) => { console.log(`  ${c ? 'ok  ' : 'FAIL'}  ${m}`); if (!c) failed++; };
const DEBUG_PORT = 9346;

const srv = await startServer({ env: { JIMMY_DEBUG_PORT: String(DEBUG_PORT) }, visible: true });
let page;
try {
  const { id } = await openGolden();
  page = await connectPage();
  await page.call(() => { localStorage.removeItem('ce.tabs'); localStorage.removeItem('ce.activeTab'); location.reload(); });
  await sleep(1500);
  for (let i = 0; i < 100; i++) { if (await page.call(() => !!window.__jimmy).catch(() => false)) break; await sleep(200); }
  await page.call((p) => { window.__jimmy.openProject(p); }, id);
  for (let i = 0; i < 100; i++) { if (await page.call(() => !!document.querySelector('.tl-row') && !!document.querySelector('.transport .tc-jump')).catch(() => false)) break; await sleep(200); }

  // what can be typed
  const parsed = await page.call(async () => {
    const { parseJump } = await import('/js/ui/tcjump.js');
    return [parseJump('00:00:10:00', 25, 0), parseJump('1000', 25, 0), parseJump('112', 25, 0), parseJump('2:30', 25, 0), parseJump('12.5s', 25, 0), parseJump('+1:00', 25, 5), parseJump('-15', 25, 5), parseJump('abc', 25, 0), parseJump('', 25, 0)];
  });
  ok(JSON.stringify(parsed) === JSON.stringify([10, 10, 1.48, 150, 12.5, 65, 4.4, null, null]),
    `timecode, digits filled from the right (1000 = 10 s, 112 = 1 s 12 frames), m:s, seconds, +/- from here, junk refused (${JSON.stringify(parsed)})`);

  const info = await page.call(async () => { const { sequenceDuration } = await import('/js/core/model.js'); const t = window.__jimmy.activeTab(); return { fps: t.seq.fps, dur: sequenceDuration(t.seq) }; });
  const now = () => page.call(() => window.__jimmy.activeTab().time.get().t);
  const mouse = (type, x, y) => page.send('Input.dispatchMouseEvent', { type, x, y, button: 'left', buttons: type === 'mousePressed' ? 1 : 0, clickCount: 1 });
  const clickOn = async (sel) => {
    const r = await page.call((s) => { const b = document.querySelector(s).getBoundingClientRect(); return [b.left + b.width / 2, b.top + b.height / 2]; }, sel);
    await page.send('Input.dispatchMouseEvent', { type: 'mouseMoved', x: r[0], y: r[1] });
    await mouse('mousePressed', r[0], r[1]); await mouse('mouseReleased', r[0], r[1]);
    await sleep(250);
  };
  const KEYS = { Enter: ['Enter', 13], Escape: ['Escape', 27], ' ': ['Space', 32] };
  const key = async (k) => { const [code, vk] = KEYS[k]; await page.send('Input.dispatchKeyEvent', { type: 'rawKeyDown', key: k, code, windowsVirtualKeyCode: vk }); if (k === ' ') await page.send('Input.dispatchKeyEvent', { type: 'char', text: ' ' }); await page.send('Input.dispatchKeyEvent', { type: 'keyUp', key: k, code, windowsVirtualKeyCode: vk }); await sleep(250); };
  const type = async (text) => { await page.send('Input.insertText', { text }); await sleep(100); };
  const near = (a, b) => Math.abs(a - b) < 0.5 / info.fps;

  // the time under the Program monitor
  const target = Math.min(3, info.dur / 2);
  const typed = `00:00:${String(Math.floor(target)).padStart(2, '0')}:${String(Math.round((target % 1) * info.fps)).padStart(2, '0')}`;
  await clickOn('.transport .tc-jump');
  const field = await page.call(() => { const i = document.querySelector('.transport .tc-jump-input'); return i && { focused: document.activeElement === i, selected: i.selectionStart === 0 && i.selectionEnd === i.value.length, value: i.value }; });
  ok(field && field.focused && field.selected, `a click turns the time into a field, focused with its text selected (${JSON.stringify(field)})`);
  await type(typed);
  await key(' ');
  ok(!(await page.call(() => window.__jimmy.activeTab().time.get().playing)), 'Space typed in the field does not start playback');
  await page.call(() => { const i = document.querySelector('.transport .tc-jump-input'); i.select(); });
  await type(typed);
  await key('Enter');
  ok(near(await now(), target), `Enter: the playhead goes to ${typed} (${(await now()).toFixed(3)} s)`);
  ok(await page.call(() => !document.querySelector('.tc-jump-input') && /\d\d:\d\d:\d\d:\d\d/.test(document.querySelector('.transport .tc-jump').textContent)), 'and the field is the time again');

  // digits only, as in Premiere
  await clickOn('.transport .tc-jump');
  await type('100');
  await key('Enter');
  ok(near(await now(), Math.min(1, info.dur)), `"100" goes to 00:00:01:00 (${(await now()).toFixed(3)} s)`);

  // Esc and junk leave the playhead where it is
  await clickOn('.transport .tc-jump');
  await type('2');
  await key('Escape');
  ok(near(await now(), Math.min(1, info.dur)) && await page.call(() => !document.querySelector('.tc-jump-input')), 'Esc: nothing moves, the field closes');
  await clickOn('.transport .tc-jump');
  await type('hello');
  await key('Enter');
  ok(await page.call(() => !!document.querySelector('.tc-jump-input.is-bad')) && near(await now(), Math.min(1, info.dur)), 'something that is not a time: the field stays, marked, and nothing moves');
  await key('Escape');

  // past the end: the end
  await clickOn('.transport .tc-jump');
  await type('99:00:00:00');
  await key('Enter');
  ok(Math.abs((await now()) - info.dur) < 1.5 / info.fps, `a time past the end goes to the end (${(await now()).toFixed(3)} of ${info.dur.toFixed(3)} s)`);

  // the timeline's corner
  ok(await page.call(() => !!document.querySelector('.tl-corner .tc-jump')), 'the timeline shows the same clickable time');
  await clickOn('.tl-corner .tc-jump');
  await type('+-1');
  await key('Enter');
  ok(await page.call(() => !!document.querySelector('.tl-corner .tc-jump-input.is-bad')), '"+-1" is refused');
  await key('Escape');
  await clickOn('.tl-corner .tc-jump');
  await type('0:01');
  await key('Enter');
  ok(near(await now(), Math.min(1, info.dur)), `typed in the timeline's corner, the playhead goes to 0:01 (${(await now()).toFixed(3)} s)`);
  await clickOn('.tl-corner .tc-jump');
  await type('+10');
  await key('Enter');
  ok(near(await now(), Math.min(1 + 10 / info.fps, info.dur)), `"+10" moves on 10 frames (${(await now()).toFixed(3)} s)`);
} catch (e) {
  console.error(e); failed++;
} finally {
  try { page?.close(); } catch { /* closed */ }
  await srv.stop();
}
console.log(failed ? `timecode-jump: ${failed} failed` : 'timecode-jump: all checks passed');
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
  await send('Page.bringToFront').catch(() => {});
  await send('Emulation.setFocusEmulationEnabled', { enabled: true }).catch(() => {});
  return { send, call, close: () => ws.close() };
}
