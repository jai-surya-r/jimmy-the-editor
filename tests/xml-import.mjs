// Import a timeline from Final Cut Pro 7 XML (Premiere, Resolve, Final Cut, Jimmy's own Export XML): Bin › More ›
// Import XML. A round trip through Jimmy's own export, and a Premiere-style file with what real ones carry: a stereo
// pair on A1/A2, linked picture and sound, a transition (start/end -1), NTSC rate, a clip at 50% speed, a file that
// moved (found by name next to the XML), one that is gone, a title, markers, a disabled track and a clip with no motion
// settings (fitted to the frame).
//   node tests/xml-import.mjs
import fs from 'node:fs';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { pathToFileURL } from 'node:url';
import { startServer, api, WORK, ROOT } from './lib/server.mjs';

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
let failed = 0;
const ok = (c, m) => { console.log(`  ${c ? 'ok  ' : 'FAIL'}  ${m}`); if (!c) failed++; };
const near = (a, b, e = 1e-3) => Math.abs(a - b) < e;
const DIR = path.join(WORK, 'xml-import');
fs.rmSync(DIR, { recursive: true, force: true });
const SRC = path.join(DIR, 'source'), DEST = path.join(DIR, 'dest'), XMLS = path.join(DIR, 'xml');
for (const d of [path.join(SRC, 'media'), DEST, path.join(XMLS, 'Footage')]) fs.mkdirSync(d, { recursive: true });
const { sequenceToXml } = await import(pathToFileURL(path.join(ROOT, 'public/js/core/xml.js')).href);
const { readXmeml, pathFromUrl } = await import(pathToFileURL(path.join(ROOT, 'server/xmlimport.js')).href);

const ffmpeg = process.env.FFMPEG_PATH || 'ffmpeg';
const make = (file, args) => {
  const r = spawnSync(ffmpeg, ['-v', 'error', '-y', ...args, file], { encoding: 'utf8' });
  if (r.status !== 0) throw new Error(`ffmpeg: ${r.stderr}`);
};
const clip = (file, size = '640x360') => make(file, ['-f', 'lavfi', '-i', `testsrc2=size=${size}:rate=25`, '-f', 'lavfi', '-i', 'sine=frequency=440:sample_rate=48000',
  '-t', '8', '-c:v', 'libx264', '-preset', 'ultrafast', '-pix_fmt', 'yuv420p', '-c:a', 'aac', '-shortest']);
clip(path.join(SRC, 'media', 'A001.mp4'));
clip(path.join(SRC, 'media', 'B002.mp4'), '1280x720');
make(path.join(SRC, 'media', 'music.wav'), ['-f', 'lavfi', '-i', 'sine=frequency=220:sample_rate=48000', '-t', '10']);
fs.copyFileSync(path.join(SRC, 'media', 'B002.mp4'), path.join(XMLS, 'Footage', 'B002.mp4')); // "moved": next to the XML

// ------------------------------------------------------------ the URL forms editors write
const win = process.platform === 'win32';
ok(pathFromUrl('file://localhost/E:/My%20Show/A001.mov') === (win ? 'E:\\My Show\\A001.mov' : 'E:/My Show/A001.mov'), 'Premiere on Windows: file://localhost/E:/…');
ok(pathFromUrl('file:///Volumes/Media/A%20B.mov') === (win ? '\\Volumes\\Media\\A B.mov' : '/Volumes/Media/A B.mov'), 'a Mac path: file:///Volumes/…');
let threw = '';
try { readXmeml('<?xml version="1.0"?><fcpxml version="1.9"/>'); } catch (e) { threw = e.message; }
ok(/not a Final Cut Pro 7 XML/.test(threw), `another format is refused with a hint (${threw.slice(0, 60)}…)`);

// ------------------------------------------------------------ a round trip: Jimmy's own export, imported again
const source = {
  format: 'claude-edit/1', name: 'XML source', settings: {}, folders: [],
  media: [{ id: 'm_a', path: 'media/A001.mp4', type: 'video', width: 640, height: 360, duration: 8, fps: 25 },
    { id: 'm_b', path: 'media/B002.mp4', type: 'video', width: 1280, height: 720, duration: 8, fps: 25 },
    { id: 'm_mu', path: 'media/music.wav', type: 'audio', duration: 10 }],
  sequences: [{
    id: 's1', name: 'Round Trip', width: 1920, height: 1080, fps: 25,
    tracks: [{ id: 'v1', kind: 'video' }, { id: 'v2', kind: 'video' }, { id: 'a1', kind: 'audio' }, { id: 'a2', kind: 'audio' }],
    clips: [
      { id: 'c1', type: 'video', track: 'v1', media: 'm_a', start: 0, duration: 2, in: 1, link: 'l1', transform: { x: 0, y: 0, scale: 3, rotation: 0, opacity: 1 } },
      { id: 'c1a', type: 'audio', track: 'a1', media: 'm_a', start: 0, duration: 2, in: 1, link: 'l1' },
      { id: 'c2', type: 'video', track: 'v1', media: 'm_b', start: 2, duration: 2, in: 0, speed: 2, transform: { x: 96, y: -54, scale: 1.5, rotation: 10, opacity: 0.5 } },
      { id: 'c3', type: 'audio', track: 'a2', media: 'm_mu', start: 0.4, duration: 3, in: 2, volume: 0.5 },
    ],
  }],
};
const { xml } = sequenceToXml(source, source.sequences[0], SRC);
fs.writeFileSync(path.join(XMLS, 'Round Trip.xml'), xml);

// ------------------------------------------------------------ a Premiere-style file
const fileUrl = (p) => `file://localhost/${p.replace(/\\/g, '/').replace(/^\//, '').split('/').map((s, i) => (i === 0 && /:$/.test(s) ? s : encodeURIComponent(s))).join('/')}`;
const A = fileUrl(path.join(SRC, 'media', 'A001.mp4'));
const rate = '<rate><timebase>30</timebase><ntsc>TRUE</ntsc></rate>';
const item = (id, f, start, end, inF, outF, extra = '') => `<clipitem id="${id}"><name>${id}</name><enabled>TRUE</enabled>${rate}<start>${start}</start><end>${end}</end><in>${inF}</in><out>${outF}</out>${f}${extra}</clipitem>`;
const links = (...ids) => ids.map((x) => `<link><linkclipref>${x}</linkclipref></link>`).join('');
const premiere = `<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE xmeml>
<xmeml version="4"><project><name>Show</name><children><sequence id="seq-1"><name>Premiere Cut</name>${rate}<duration>300</duration>
<marker><name>Fix here</name><in>90</in><out>-1</out></marker>
<media><video><format><samplecharacteristics>${rate}<width>1080</width><height>1920</height></samplecharacteristics></format>
<track>${item('v-1', `<file id="f-a"><name>A001.mp4</name><pathurl>${A}</pathurl>${rate}<duration>240</duration></file>`, 0, -1, 30, 90,
  `<filter><effect><name>Basic Motion</name><effectid>basic</effectid><parameter><parameterid>scale</parameterid><value>250</value></parameter></effect></filter>${links('v-1', 'a-1', 'a-2')}`)}
<transitionitem><start>50</start><end>70</end><alignment>center</alignment><effect><name>Cross Dissolve</name></effect></transitionitem>
${item('v-2', '<file id="f-b"><name>B002.mp4</name><pathurl>file://localhost/Z:/Nowhere/B002.mp4</pathurl></file>', -1, 150, 0, 90)}
<generatoritem id="g-1"><name>Title</name><start>150</start><end>200</end></generatoritem>
${item('v-3', '<file id="f-a"/>', 200, 230, 0, 60,
  '<filter><effect><name>Time Remap</name><effectid>timeremap</effectid><parameter><parameterid>speed</parameterid><value>200</value></parameter></effect></filter>')}
<enabled>TRUE</enabled><locked>FALSE</locked></track>
<track>${item('v-4', '<file id="f-gone"><name>gone.mp4</name><pathurl>file://localhost/Q:/gone.mp4</pathurl></file>', 0, 30, 0, 30)}<enabled>FALSE</enabled><locked>TRUE</locked></track>
</video><audio>
<track>${item('a-1', '<file id="f-a"/>', 0, 60, 30, 90, `<sourcetrack><mediatype>audio</mediatype><trackindex>1</trackindex></sourcetrack>${links('v-1', 'a-1', 'a-2')}`)}<enabled>TRUE</enabled></track>
<track>${item('a-2', '<file id="f-a"/>', 0, 60, 30, 90, `<sourcetrack><mediatype>audio</mediatype><trackindex>2</trackindex></sourcetrack>${links('v-1', 'a-1', 'a-2')}`)}<enabled>TRUE</enabled></track>
</audio></media></sequence></children></project></xmeml>`;
fs.writeFileSync(path.join(XMLS, 'Premiere Cut.xml'), premiere);

const srv = await startServer();
try {
  fs.writeFileSync(path.join(DEST, 'project.json'), JSON.stringify({ format: 'claude-edit/1', name: 'XML dest', settings: {}, folders: [], sequences: [],
    media: [{ id: 'm_have', path: path.join(SRC, 'media', 'music.wav') }] }));
  const { id: P } = await api('POST', '/api/projects/open', { path: DEST });
  await api('GET', `/api/p/${P}`);

  // round trip
  const rt = await api('POST', `/api/p/${P}/import-xml`, { path: path.join(XMLS, 'Round Trip.xml') });
  ok(rt.sequences?.length === 1 && rt.sequences[0].name === 'Round Trip' && rt.sequences[0].clips === 4, `Round trip: one sequence, 4 clips (${JSON.stringify(rt.sequences)})`);
  ok(rt.media === 2 && rt.reused === 1 && !rt.missing.length, `its files linked in place, the one already in the bin reused (${rt.media} new, ${rt.reused} reused)`);
  let doc = (await api('GET', `/api/p/${P}`)).doc;
  let seq = doc.sequences.find((s) => s.id === rt.sequences[0].id);
  const by = (pred) => seq.clips.find(pred);
  const mA = doc.media.find((m) => /A001/.test(m.path)), mB = doc.media.find((m) => /B002/.test(m.path));
  ok(seq.width === 1920 && seq.height === 1080 && seq.fps === 25 && seq.tracks.map((t) => t.id).join() === 'v1,v2,a1,a2', `the sequence's size, rate and tracks (${seq.tracks.map((t) => t.id)})`);
  const c1 = by((c) => c.type === 'video' && c.media === mA.id), c1a = by((c) => c.type === 'audio' && c.media === mA.id);
  ok(c1 && near(c1.start, 0) && near(c1.duration, 2) && near(c1.in, 1) && near(c1.transform.scale, 3), `a cut keeps its place, length, in-point and scale (${c1?.start}, ${c1?.duration}, in ${c1?.in}, ×${c1?.transform.scale})`);
  ok(c1?.link && c1.link === c1a?.link, 'its sound stays linked to it');
  const c2 = by((c) => c.media === mB.id);
  ok(c2 && near(c2.speed, 2) && near(c2.transform.x, 96, 0.5) && near(c2.transform.y, -54, 0.5) && near(c2.transform.rotation, 10) && near(c2.transform.opacity, 0.5) && near(c2.transform.scale, 1.5),
    `speed, position, rotation and opacity (${c2?.speed}×, ${c2?.transform.x},${c2?.transform.y}, ${c2?.transform.rotation}°, ${c2?.transform.opacity})`);
  const c3 = by((c) => c.media === 'm_have');
  ok(c3 && near(c3.start, 0.4) && near(c3.in, 2) && near(c3.volume, 0.5) && c3.track === 'a2', `music: start, in-point, volume and track (${c3?.start}, ${c3?.in}, ${c3?.volume}, ${c3?.track})`);
  const folder = doc.folders.find((f) => f.id === seq.folder);
  ok(folder?.name === 'Round Trip' && mA.folder === folder.id, `the sequence and its new media go in a bin folder named after the XML (${folder?.name})`);

  // Premiere-style
  const pr = await api('POST', `/api/p/${P}/import-xml`, { path: path.join(XMLS, 'Premiere Cut.xml') });
  ok(pr.sequences?.length === 1 && pr.sequences[0].name === 'Premiere Cut', `Premiere file: its sequence (${JSON.stringify(pr.sequences)})`);
  ok(pr.missing.length === 1 && /gone\.mp4/.test(pr.missing[0]) && pr.missingClips === 1, `a file that's gone is reported and its clip left out (${pr.missing})`);
  ok(pr.skipped.titles === 1 && pr.skipped.transitions === 1, `the title and transition are counted as not brought over (${JSON.stringify(pr.skipped)})`);
  ok(pr.reused >= 1, `A001, already in the bin from the first import, is reused (${pr.reused} reused, ${pr.media} new)`);
  doc = (await api('GET', `/api/p/${P}`)).doc;
  seq = doc.sequences.find((s) => s.id === pr.sequences[0].id);
  const fps = 30000 / 1001;
  ok(near(seq.fps, 29.97, 0.01) && seq.width === 1080 && seq.height === 1920, `NTSC rate and a vertical frame (${seq.fps}, ${seq.width}×${seq.height})`);
  const mB2 = doc.media.find((m) => m.id === seq.clips.find((c) => c.name === 'v-2' || (c.type === 'video' && near(c.start, 60 / fps, 0.05)))?.media);
  ok(mB2 && /xml[\\/]Footage[\\/]B002\.mp4$/.test(mB2.path), `a moved file is found by name next to the XML (${mB2?.path})`);
  const v = seq.clips.filter((c) => c.type === 'video').sort((a, b) => a.start - b.start);
  ok(v.length === 3, `three picture clips: the gone one and the title left out (${v.length})`);
  ok(near(v[0].start, 0, 0.02) && near(v[0].duration, 60 / fps, 0.02) && near(v[0].in, 30 / fps, 0.02), `a clip ending in a transition ends at its middle (${v[0].duration.toFixed(3)} s)`);
  ok(near(v[1].start, 60 / fps, 0.02) && near(v[1].duration, 90 / fps, 0.02), `the next one starts there (${v[1].start.toFixed(3)} s)`);
  ok(near(v[0].transform.scale, 2.5) && near(v[1].transform.scale, Math.min(1080 / 1280, 1920 / 720), 0.01), `scale as written, and fitted to the frame when none is (${v[0].transform.scale}, ${v[1].transform.scale.toFixed(3)})`);
  ok(near(v[2].speed, 2) && near(v[2].duration, 30 / fps, 0.02), `a sped-up clip (${v[2].speed}×)`);
  const a = seq.clips.filter((c) => c.type === 'audio');
  ok(a.length === 1 && a[0].track === 'a1' && near(a[0].in, 30 / fps, 0.02), `a stereo pair on A1/A2 becomes one sound clip (${a.length})`);
  ok(a[0]?.link && a[0].link === v[0].link, 'linked to its picture');
  ok(seq.tracks.find((t) => t.id === 'v2')?.hidden === true && seq.tracks.find((t) => t.id === 'v2')?.locked === true, 'a switched-off, locked track stays so');
  ok(seq.markers?.length === 1 && seq.markers[0].label === 'Fix here' && near(seq.markers[0].t, 90 / fps, 0.02), `markers come along (${seq.markers?.[0]?.label})`);
  const again = await api('POST', `/api/p/${P}/import-xml`, { path: path.join(XMLS, 'Premiere Cut.xml') });
  ok(again.sequences[0].name === 'Premiere Cut 2' && again.media === 0, `imported again: a second sequence, no duplicate media (${again.sequences[0].name}, ${again.media} new)`);
  const bad = await fetch(`http://127.0.0.1:4455/api/p/${P}/import-xml`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ path: path.join(XMLS, 'nope.xml') }) });
  ok(bad.status === 404, `a file that isn't there: an error (${bad.status})`);
} finally {
  await srv.stop();
  await sleep(300);
  fs.rmSync(DIR, { recursive: true, force: true });
}
console.log(failed ? `xml-import: ${failed} failed` : 'xml-import: all checks passed');
process.exit(failed ? 1 : 0);
