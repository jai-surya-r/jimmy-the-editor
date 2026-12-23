// Timeline review rounds: a version with no video. The Review tab plays the live timeline for it, and its
// comments sit on the sequence's timecodes. Starting a round saves a copy of the sequence (and the media it
// uses) so the editor can go back to how it looked; nothing is rendered.
import path from 'node:path';
import fsp from 'node:fs/promises';
import { uid, sequenceDuration } from '../public/js/core/model.js';

export const roundFile = (h, vid) => path.join(h.layout.files, 'review-rounds', `${String(vid).replace(/[^\w-]/g, '')}.json`);

// the latest round of a sequence: its live Timeline in Review
export const latestRound = (h, seqId) => (h.reviews?.versions || []).filter((v) => v.kind === 'timeline' && v.sequence === seqId).sort((a, b) => b.number - a.number)[0] || null;

// Start a round on the sequence; ensure: reuse its latest round instead of starting another. Returns its version id.
export async function startRound(h, seq, { ensure = false } = {}) {
  const cur = ensure && latestRound(h, seq.id);
  if (cur) return cur.id;
  const versionId = uid('v');
  const used = new Set(seq.clips.map((c) => c.media).filter(Boolean));
  const snap = { sequence: seq, media: h.doc.media.filter((m) => used.has(m.id)), savedAt: new Date().toISOString() };
  await fsp.mkdir(path.dirname(roundFile(h, versionId)), { recursive: true });
  await fsp.writeFile(roundFile(h, versionId), JSON.stringify(snap));
  await h.mutateReviews((r) => {
    const n = r.versions.filter((v) => v.sequence === seq.id).reduce((m, v) => Math.max(m, v.number || 0), 0) + 1;
    r.versions.push({
      id: versionId, kind: 'timeline', sequence: seq.id, sequenceName: seq.name, number: n, name: `v${n}`,
      file: '', createdAt: new Date().toISOString(), status: 'in_review',
      duration: sequenceDuration(seq), start: 0, width: seq.width, height: seq.height, fps: seq.fps || 30, quality: 'timeline',
    });
  });
  return versionId;
}
