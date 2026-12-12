// Replace Footage (Premiere: Project panel > right-click > Replace Footage…).
//
// How it works — same as Premiere:
//  - Every clip on every sequence refers to the bin item by id; only the item's file path changes.
//  - Clips keep their start, duration, source in point, speed, cuts, effects and keyframes, so each cut
//    shows the same source time — from the new file (e.g. the CG / VFX render of the same plate).
//  - The server checks the new file first: same media type (required), long enough to cover every
//    source range the timeline uses (required), and warns when frame size, frame rate, duration or
//    audio differ. The swap is one undoable step (Ctrl+Z restores the original file).
//  - A new file without sound (a VFX render of a camera clip, say): the audio clips can keep the current file's
//    sound, so only the picture is replaced. They move to a bin item of their own for the current file (one that
//    already points at it, else a copy of this item), and this item takes the new file for the video clips.
import { html, Modal, Button } from './common.js';
import { useState } from 'preact/hooks';
import { post } from '../core/api.js';
import { openDialog, notify } from '../core/notify.js';
import { pickPath } from './dialogs.js';
import { VIDEO_EXT, AUDIO_EXT, IMAGE_EXT, uid, deepClone } from '../core/model.js';

export async function replaceFootage(tab, media) {
  const st = tab.store.get().mediaStatus[media.id];
  const cur = st?.abs || media.path;
  const exts = media.type === 'audio' ? AUDIO_EXT : media.type === 'image' ? IMAGE_EXT : VIDEO_EXT;
  const r = await pickPath({
    title: `Replace footage: ${media.name}`, mode: 'file', exts,
    startPath: /^[a-z]:|^\//i.test(cur) ? cur.replace(/[\\/][^\\/]*$/, '') : tab.store.get().dir, okLabel: 'Check file',
  });
  if (!r?.path) return;
  let check;
  try {
    check = await post(`/api/p/${tab.projectId}/media/${media.id}/replace-check`, { path: r.path });
  } catch (err) { notify(err.message, 'error'); return; }
  openDialog(ReplaceDialog, { tab, media, check });
}

const fmt = {
  size: (m) => (m.width ? `${m.width}×${m.height}` : '—'),
  fps: (m) => (m.fps ? `${Math.round(m.fps * 1000) / 1000} fps` : '—'),
  dur: (m) => (Number.isFinite(m.duration) ? `${m.duration.toFixed(3)}s` : '—'),
  audio: (m) => (m.hasAudio == null ? '—' : m.hasAudio ? 'Yes' : 'No'),
};

export function ReplaceDialog({ close, tab, media, check }) {
  const { old, meta, errors, clips, need } = check;
  const lost = check.audioLost || 0;
  const [sound, setSound] = useState('keep'); // a new file without sound: 'keep' the current file's, or 'none'
  const keepSound = lost > 0 && sound === 'keep';
  const warnings = [...check.warnings, ...(lost && !keepSound ? [`The new file has no audio — ${lost} audio clip${lost > 1 ? 's' : ''} using this item will be silent.`] : [])];
  const rows = [['Type', old.type || '—', meta.type], ['Frame size', fmt.size(old), fmt.size(meta)], ['Frame rate', fmt.fps(old), fmt.fps(meta)], ['Duration', fmt.dur(old), fmt.dur(meta)], ['Audio', fmt.audio(old), fmt.audio(meta)]];
  const go = () => {
    tab.apply(`Replace footage: ${media.name}`, (d) => {
      const m = d.media.find((x) => x.id === media.id);
      if (!m) return false;
      if (keepSound) {
        // the audio clips stay on the current file: a bin item already pointing at it, else a copy of this one
        let kept = d.media.find((x) => x.id !== m.id && x.path === m.path && x.type === m.type && !x.motion);
        if (!kept) {
          kept = { ...deepClone(m), id: uid('m') };
          d.media.splice(d.media.indexOf(m) + 1, 0, kept);
        }
        for (const s of d.sequences) for (const c of s.clips) if (c.media === m.id && c.type === 'audio') c.media = kept.id;
      }
      m.path = check.path;
      m.name = check.name;
      // adopt the new file's metadata right away (the server re-probes and builds new thumbnails/proxies)
      for (const k of ['type', 'duration', 'hasAudio', 'hasVideo', 'codec', 'width', 'height', 'fps', 'sampleRate']) if (meta[k] !== undefined) m[k] = meta[k];
      if (meta.timecode) m.timecode = meta.timecode; else delete m.timecode; // the old file's start timecode no longer applies
      return undefined;
    });
    notify(keepSound
      ? `Replaced the picture in ${clips - lost} clip${clips - lost === 1 ? '' : 's'}; ${lost} audio clip${lost === 1 ? ' keeps' : 's keep'} the sound of ${media.name} — Ctrl+Z to undo`
      : `Replaced footage in ${clips} clip${clips === 1 ? '' : 's'} — Ctrl+Z to undo`, 'success');
    close(true);
  };
  return html`<${Modal} title="Replace footage" onClose=${() => close(null)} width=${540}
    footer=${html`<div class="spacer"></div><${Button} onClick=${() => close(null)}>Cancel</${Button}>
      <${Button} kind="primary" disabled=${errors.length > 0} onClick=${go}>${warnings.length ? 'Replace anyway' : 'Replace'}</${Button}>`}>
    <div class="replace-box">
      <div><b>${media.name}</b> → <b>${check.name}</b></div>
      <div class="dialog-hint">${clips} clip${clips === 1 ? '' : 's'} use this item${need ? `; the timeline needs source time up to ${need.toFixed(3)}s` : ''}. Starts, durations, in points, speed, cuts, effects and keyframes stay exactly as they are.</div>
      <table class="replace-cmp">
        <tr><th></th><th>Current</th><th>New file</th></tr>
        ${rows.map(([k, a, b]) => html`<tr><th>${k}</th><td>${a}</td><td class=${a !== b ? 'is-diff' : ''}>${b}</td></tr>`)}
      </table>
      ${lost ? html`<div class="replace-sound">
        <div class="replace-sound-q">The new file has no sound. ${lost} audio clip${lost > 1 ? 's use' : ' uses'} the sound of ${media.name}:</div>
        <label class="replace-opt"><input type="radio" name="replace-sound" checked=${sound === 'keep'} onChange=${() => setSound('keep')} />
          <span><b>Keep the current sound</b>, replace only the picture<small>The audio clips stay on ${media.name} (a bin item of its own); the video clips use the new file.</small></span></label>
        <label class="replace-opt"><input type="radio" name="replace-sound" checked=${sound === 'none'} onChange=${() => setSound('none')} />
          <span><b>Replace both</b><small>The audio clips use the new file too, so they will be silent.</small></span></label>
      </div>` : null}
      ${errors.map((e) => html`<div class="replace-msg is-error">${e}</div>`)}
      ${warnings.map((w) => html`<div class="replace-msg is-warn">${w}</div>`)}
      ${!errors.length && !warnings.length ? html`<div class="replace-msg is-ok">Matches the original — safe to replace.</div>` : null}
    </div>
  </${Modal}>`;
}
