// The playhead time (under the Program monitor, and on the timeline): click it, type a time, Enter, and the playhead
// goes there, as in Premiere. Esc or clicking away leaves it where it was.
import { html } from './common.js';
import { useState, useRef, useEffect } from 'preact/hooks';
import { useStore } from '../core/store.js';
import { timecode, parseTime, snapTime, sequenceDuration, clamp } from '../core/model.js';

// What can be typed:
//   01:02:03:04 / 1:02:03 / 2:30   timecode, h:m:s or m:s
//   1000                           digits only, filled from the right as Premiere does: 00:00:10:00
//   12.5 / 12s                     seconds
//   +2:00 / -15                    from where the playhead is now (digits filled the same way)
export function parseJump(text, fps, now) {
  let s = String(text ?? '').trim().replace(/\s+/g, '');
  if (!s) return null;
  const rel = /^[+-]/.test(s) ? (s[0] === '-' ? -1 : 1) : 0;
  if (rel) s = s.slice(1);
  if (/^[+-]/.test(s)) return null;
  let t;
  if (/^\d+$/.test(s)) {
    const d = s.padStart(8, '0').slice(-8); // hhmmssff (anything longer: the last 8)
    t = parseTime(`${d.slice(0, 2)}:${d.slice(2, 4)}:${d.slice(4, 6)}:${d.slice(6, 8)}`, fps);
  } else t = parseTime(s, fps);
  if (t == null || !Number.isFinite(t)) return null;
  return rel ? now + rel * t : t;
}

export function TimecodeJump({ tab, seq, class: cls = 'tc tc-current', title = 'Current time' }) {
  const t = useStore(tab.time, (s) => s.t);
  const [edit, setEdit] = useState(null);
  const [bad, setBad] = useState(false);
  const input = useRef(null);
  useEffect(() => { if (edit != null && input.current) { input.current.focus(); input.current.select(); } }, [edit != null]);
  if (edit == null) {
    return html`<div class=${`${cls} tc-jump`} title=${`${title}: click to type a time to go to`}
      onClick=${() => { setBad(false); setEdit(timecode(t, seq.fps)); }}>${timecode(t, seq.fps)}</div>`;
  }
  const go = () => {
    const to = parseJump(edit, seq.fps, t);
    if (to == null) { setBad(true); input.current?.select(); return; }
    tab.engine.pause();
    tab.engine.seek(snapTime(clamp(to, 0, sequenceDuration(seq)), seq.fps));
    setEdit(null);
  };
  return html`<input class=${`${cls} tc-jump-input${bad ? ' is-bad' : ''}`} ref=${input} value=${edit} spellcheck="false"
    title="Type a time and press Enter: 01:02:03:04, 2:30, 1000 (= 00:00:10:00), 12.5s, or +/- to move from here. Esc cancels."
    onInput=${(e) => { setEdit(e.currentTarget.value); setBad(false); }}
    onKeyDown=${(e) => {
      e.stopPropagation();
      if (e.key === 'Enter') { e.preventDefault(); go(); }
      else if (e.key === 'Escape') { e.preventDefault(); setEdit(null); }
    }}
    onBlur=${() => setEdit(null)} />`;
}
