// Import a timeline from an XML file: Final Cut Pro 7 XML (xmeml), the format Premiere Pro (File > Export > Final Cut
// Pro XML), DaVinci Resolve (Export Timeline > FCP 7 XML) and Jimmy's own Export XML write. Each sequence becomes a
// Jimmy sequence with its tracks, its video, image and audio clips (cuts, source in/out, speed, scale, position,
// rotation, opacity, volume, enabled, linked picture and sound) and markers. Titles, generators, nested sequences
// and transitions have no equivalent here and are counted in `skipped`.
import fs from 'node:fs';
import path from 'node:path';

// ------------------------------------------------------------------ a small XML reader (elements, attributes, text)

const ENT = { amp: '&', lt: '<', gt: '>', quot: '"', apos: "'" };
const decode = (s) => s.replace(/&(#x[0-9a-f]+|#\d+|\w+);/gi, (m, e) => (e[0] === '#' ? String.fromCodePoint(e[1] === 'x' || e[1] === 'X' ? parseInt(e.slice(2), 16) : +e.slice(1)) : ENT[e] ?? m));

export function parseXml(text) {
  const root = { name: '#root', attrs: {}, children: [], text: '' };
  const stack = [root];
  const re = /<!--[\s\S]*?-->|<!\[CDATA\[([\s\S]*?)\]\]>|<![^>]*>|<\?[\s\S]*?\?>|<\/\s*([^\s>]+)\s*>|<([^\s/>]+)((?:\s+[^\s=/>]+\s*=\s*(?:"[^"]*"|'[^']*'))*)\s*(\/?)>|([^<]+)/g;
  let m;
  while ((m = re.exec(text))) {
    const top = stack[stack.length - 1];
    if (m[1] != null) top.text += m[1];
    else if (m[2]) { if (stack.length > 1) stack.pop(); }
    else if (m[3]) {
      const attrs = {};
      for (const a of m[4].matchAll(/([^\s=/>]+)\s*=\s*("([^"]*)"|'([^']*)')/g)) attrs[a[1]] = decode(a[3] ?? a[4] ?? '');
      const el = { name: m[3], attrs, children: [], text: '' };
      top.children.push(el);
      if (!m[5]) stack.push(el);
    } else if (m[6]) top.text += decode(m[6]);
  }
  return root;
}

const kids = (el, name) => (el?.children || []).filter((c) => c.name === name);
const kid = (el, name) => (el?.children || []).find((c) => c.name === name) || null;
const at = (el, ...names) => names.reduce((e, n) => kid(e, n), el);
const txt = (el) => (el ? el.text.trim() : '');
const int = (el, d = null) => { const v = parseInt(txt(el), 10); return Number.isFinite(v) ? v : d; };
const num = (el, d = null) => { const v = parseFloat(txt(el)); return Number.isFinite(v) ? v : d; };
const yes = (el, d) => (el ? /^true$/i.test(txt(el)) : d);
function* walk(el) { for (const c of el.children) { yield c; yield* walk(c); } }

// <rate><timebase>30</timebase><ntsc>TRUE</ntsc></rate> → 29.97
function rateOf(el) {
  const r = kid(el, 'rate');
  const tb = int(kid(r, 'timebase'));
  if (!tb) return null;
  return yes(kid(r, 'ntsc'), false) ? +(tb * 1000 / 1001).toFixed(3) : tb;
}

// file://localhost/E:/A%20B/c.mov, file:///Users/x/c.mov, file://localhost/Volumes/… → a path on this computer
export function pathFromUrl(url) {
  let p = String(url || '').trim();
  if (!p) return '';
  p = p.replace(/^file:\/\/(localhost)?/i, '');
  try { p = decodeURIComponent(p); } catch { /* as written */ }
  if (/^\/[A-Za-z]:[\\/]/.test(p)) p = p.slice(1); // /E:/… → E:/…
  else if (/^[A-Za-z]:[\\/]/.test(p)) { /* E:/… */ }
  else if (/^\/\/[^/]/.test(p)) { /* //server/share/… (UNC) */ }
  return process.platform === 'win32' ? p.replace(/\//g, '\\') : p;
}

const filterParam = (clip, effectId, paramId) => {
  for (const f of kids(clip, 'filter')) {
    const e = kid(f, 'effect');
    if (txt(kid(e, 'effectid')).toLowerCase() !== effectId) continue;
    if (yes(kid(f, 'enabled'), true) === false) continue;
    const p = kids(e, 'parameter').find((x) => txt(kid(x, 'parameterid')).toLowerCase() === paramId);
    if (p) return kid(p, 'value');
  }
  return null;
};

// Every sequence in the file (not the ones nested inside a clip) with its files: plain data, no ids yet.
// { sequences: [{ name, fps, width, height, tracks: [{ kind, enabled, locked, clips: [...] }], markers }],
//   files: Map(key → { path, name, kind }), skipped: { … } }
export function readXmeml(text) {
  const root = parseXml(text);
  const top = kid(root, 'xmeml');
  if (!top) throw new Error('This is not a Final Cut Pro 7 XML file (xmeml). In Premiere: File › Export › Final Cut Pro XML; in Resolve: File › Export › Timeline, "FCP 7 XML".');
  const files = new Map();
  const skipped = { titles: 0, nested: 0, transitions: 0, offline: 0, keyframes: 0, effects: 0 };
  // a file is written in full once and then referred to by id: gather them all first
  for (const el of walk(top)) {
    if (el.name !== 'file' || !el.attrs.id) continue;
    const f = files.get(el.attrs.id) || { key: el.attrs.id, path: '', name: '', duration: null, rate: null };
    const url = txt(kid(el, 'pathurl'));
    if (url && !f.path) f.path = pathFromUrl(url);
    if (!f.name) f.name = txt(kid(el, 'name'));
    if (f.duration == null) f.duration = int(kid(el, 'duration'));
    if (!f.rate) f.rate = rateOf(el);
    files.set(el.attrs.id, f);
  }
  const insideClip = new Set();
  for (const el of walk(top)) if (el.name === 'clipitem') for (const s of walk(el)) if (s.name === 'sequence') insideClip.add(s);
  const sequences = [];
  for (const seqEl of walk(top)) {
    if (seqEl.name !== 'sequence' || insideClip.has(seqEl)) continue;
    const media = kid(seqEl, 'media');
    if (!media) continue;
    const fps = rateOf(seqEl) || 25;
    const sc = at(media, 'video', 'format', 'samplecharacteristics');
    const width = int(kid(sc, 'width')) || 1920, height = int(kid(sc, 'height')) || 1080;
    const tracks = [];
    for (const kind of ['video', 'audio']) {
      for (const tr of kids(kid(media, kind), 'track')) {
        const track = { kind, enabled: yes(kid(tr, 'enabled'), true), locked: yes(kid(tr, 'locked'), false), clips: [] };
        const items = tr.children;
        items.forEach((it, i) => {
          if (it.name === 'transitionitem') { skipped.transitions++; return; }
          if (it.name === 'generatoritem') { skipped.titles++; return; }
          if (it.name !== 'clipitem') return;
          const fileEl = kid(it, 'file');
          if (!fileEl) { if (kid(it, 'sequence')) skipped.nested++; else skipped.titles++; return; }
          const rate = rateOf(it) || fps;
          let start = int(kid(it, 'start'), 0), end = int(kid(it, 'end'), -1);
          const inF = int(kid(it, 'in'), 0), outF = int(kid(it, 'out'), inF);
          // a clip next to a transition has start or end -1: the edit point is the transition's
          const edge = (j) => { const t = items[j]; return t?.name === 'transitionitem' ? t : null; };
          const cutOf = (t) => { const s = int(kid(t, 'start'), 0), e = int(kid(t, 'end'), s); const al = txt(kid(t, 'alignment')); return al === 'start' || al === 'start-black' ? s : al === 'end' || al === 'end-black' ? e : Math.round((s + e) / 2); };
          if (start < 0) { const t = edge(i - 1); start = t ? cutOf(t) : end - (outF - inF); }
          if (end < 0) { const t = edge(i + 1); end = t ? cutOf(t) : start + (outF - inF); }
          if (end <= start) return;
          const remap = num(filterParam(it, 'timeremap', 'speed'));
          const speed = remap ? Math.abs(remap) / 100 : outF > inF ? (outF - inF) / (end - start) : 1;
          const clip = {
            file: fileEl.attrs.id, name: txt(kid(it, 'name')), enabled: yes(kid(it, 'enabled'), true),
            start: start / fps, duration: (end - start) / fps, in: Math.max(0, inF / rate), speed: Math.abs(speed - 1) < 0.005 ? 1 : speed,
            links: kids(it, 'link').map((l) => txt(kid(l, 'linkclipref'))).filter(Boolean), ref: it.attrs.id || null,
            channel: int(at(it, 'sourcetrack', 'trackindex'), 1),
          };
          if (kind === 'video') {
            const scale = num(filterParam(it, 'basic', 'scale'));
            const rot = num(filterParam(it, 'basic', 'rotation'));
            const center = filterParam(it, 'basic', 'center');
            const op = num(filterParam(it, 'opacity', 'opacity'));
            clip.motion = {
              scale: scale != null ? scale / 100 : null, rotation: rot != null ? rot : 0,
              horiz: num(kid(center, 'horiz'), 0), vert: num(kid(center, 'vert'), 0),
              opacity: op != null ? op / 100 : 1, present: scale != null || !!center,
            };
          } else {
            const level = num(filterParam(it, 'audiolevels', 'level'));
            if (level != null) clip.volume = Math.max(0, level);
          }
          if (kids(it, 'filter').some((f) => !/^(basic|opacity|timeremap|audiolevels)$/i.test(txt(at(f, 'effect', 'effectid'))))) skipped.effects++;
          if ([...walk(it)].some((e) => e.name === 'keyframe')) skipped.keyframes++;
          track.clips.push(clip);
        });
        tracks.push(track);
      }
    }
    const markers = kids(seqEl, 'marker').map((mk) => ({ t: Math.max(0, int(kid(mk, 'in'), 0)) / fps, label: txt(kid(mk, 'name')) || txt(kid(mk, 'comment')) }));
    sequences.push({ name: txt(kid(seqEl, 'name')) || 'Imported sequence', fps, width, height, tracks, markers });
  }
  if (!sequences.length) throw new Error('No sequence found in this XML file.');
  return { sequences, files, skipped };
}

// A file the XML names but that isn't there (another drive letter, a copied project): look for it by name next to the
// XML and in the project folder (a few levels down), as an editor's relink would.
export function findMoved(name, dirs, { depth = 4, budget = 20000 } = {}) {
  if (!name) return null;
  const want = name.toLowerCase();
  let seen = 0;
  const look = (d, n) => {
    let ents = [];
    try { ents = fs.readdirSync(d, { withFileTypes: true }); } catch { return null; }
    for (const e of ents) if (e.isFile() && e.name.toLowerCase() === want) return path.join(d, e.name);
    if (n <= 0) return null;
    for (const e of ents) {
      if (++seen > budget) return null;
      if (e.isDirectory() && !e.name.startsWith('.') && !/^(node_modules|\$RECYCLE\.BIN|System Volume Information)$/i.test(e.name)) {
        const r = look(path.join(d, e.name), n - 1);
        if (r) return r;
      }
    }
    return null;
  };
  for (const d of dirs) { const r = d && look(d, depth); if (r) return r; }
  return null;
}

// The sequences as Jimmy sequences, once every file has a media item: mediaOf(fileKey) → the bin item or null.
// uid makes ids. Audio that repeats a clip's sound channel by channel (a stereo pair on A1 and A2) becomes one clip:
// a Jimmy audio clip plays all of its file's channels.
export function buildSequences(read, mediaOf, uid, { folder = null, taken = new Set() } = {}) {
  const out = [];
  let missing = 0, merged = 0;
  for (const s of read.sequences) {
    let name = s.name, n = 2;
    while (taken.has(name)) name = `${s.name} ${n++}`;
    taken.add(name);
    const seq = { id: uid('s'), name, folder, width: s.width, height: s.height, fps: s.fps, background: '#000000', tracks: [], clips: [], markers: s.markers.map((m) => ({ id: uid('mk'), t: m.t, label: m.label, color: '#f5a524' })) };
    const counts = { video: 0, audio: 0 };
    const linkOf = new Map(); // a group of linked clips (their link refs) → one Jimmy link id
    const refGroup = (c) => (c.links.length ? [...new Set([...c.links, c.ref].filter(Boolean))].sort().join('|') : null);
    const soundSeen = new Set();
    for (const t of s.tracks) {
      const id = `${t.kind[0]}${++counts[t.kind]}`;
      seq.tracks.push({ id, kind: t.kind, ...(t.kind === 'video' ? { hidden: !t.enabled } : { muted: !t.enabled }), locked: t.locked });
      for (const c of t.clips) {
        const m = mediaOf(c.file);
        if (!m) { missing++; continue; }
        const type = t.kind === 'audio' ? 'audio' : m.type === 'image' ? 'image' : m.type === 'audio' ? null : 'video';
        if (!type) continue; // sound-only file on a picture track
        if (type === 'audio') {
          if (m.type === 'image' || m.hasAudio === false) continue;
          const key = `${c.file}@${c.start.toFixed(4)}:${c.duration.toFixed(4)}:${c.in.toFixed(4)}`;
          if (soundSeen.has(key)) { merged++; continue; }
          soundSeen.add(key);
        }
        const clip = { id: uid('c'), type, track: id, media: m.id, start: c.start, duration: c.duration, name: c.name && c.name !== m.name ? c.name : '', enabled: c.enabled };
        if (type !== 'image') { clip.in = c.in; clip.speed = c.speed; }
        if (type !== 'audio') {
          const mo = c.motion || {};
          const fit = m.width && m.height ? Math.min(s.width / m.width, s.height / m.height) : 1;
          const w = m.width || s.width, h = m.height || s.height;
          // no motion settings (Resolve often writes none): fit the frame, as both editors show it
          clip.transform = { x: (mo.horiz || 0) * w, y: (mo.vert || 0) * h, scale: mo.scale ?? fit, rotation: mo.rotation || 0, opacity: mo.opacity ?? 1 };
        } else if (c.volume != null) clip.volume = c.volume;
        const g = refGroup(c);
        if (g) { if (!linkOf.has(g)) linkOf.set(g, uid('l')); clip.link = linkOf.get(g); }
        seq.clips.push(clip);
      }
    }
    if (!counts.video) seq.tracks.unshift({ id: 'v1', kind: 'video' });
    if (!counts.audio) seq.tracks.push({ id: 'a1', kind: 'audio' });
    // files that don't say what is linked (Jimmy's own export, often Resolve's): a picture clip and a sound clip of the
    // same file at the same place, length and in-point are one shot
    const same = (p, q) => p.media === q.media && Math.abs(p.start - q.start) < 1e-3 && Math.abs(p.duration - q.duration) < 1e-3 && Math.abs((p.in || 0) - (q.in || 0)) < 1e-3;
    for (const pic of seq.clips) {
      if (pic.type !== 'video' || pic.link) continue;
      const snd = seq.clips.find((q) => q.type === 'audio' && !q.link && same(pic, q));
      if (snd) pic.link = snd.link = uid('l');
    }
    // a link group with one clip left (its partner was merged away or missing) isn't a link
    const per = new Map();
    for (const c of seq.clips) if (c.link) per.set(c.link, (per.get(c.link) || 0) + 1);
    for (const c of seq.clips) if (c.link && per.get(c.link) < 2) delete c.link;
    out.push(seq);
  }
  return { sequences: out, missing, merged };
}
