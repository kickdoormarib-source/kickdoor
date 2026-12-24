// The rules of a song: clips, takes, undo, bars and beats. No screen or sound code here.

export const uid = () => Math.random().toString(36).slice(2, 10);
export const MIN_CLIP = 0.05;

const end = c => c.start + c.length;
const byStart = (a, b) => a.start - b.start;

export function clipFromTake(take) {
  return { id: uid(), takeId: take.id, audioId: take.audioId, name: take.name, start: take.start,
           offset: take.offset, length: take.length, gainDb: 0, fadeIn: 0, fadeOut: 0 };
}

// Puts a clip on a track. Whatever it covers is cut away, the rest stays in time.
export function punchIn(clips, incoming) {
  const from = incoming.start, to = end(incoming), out = [];
  for (const c of clips) {
    if (c.id === incoming.id) continue;
    if (end(c) <= from || c.start >= to) { out.push(c); continue; }
    const keepLeft = from - c.start > MIN_CLIP;
    if (keepLeft) out.push({ ...c, length: from - c.start, fadeOut: 0 });
    if (end(c) - to > MIN_CLIP)
      out.push({ ...c, id: keepLeft ? uid() : c.id, start: to, offset: c.offset + (to - c.start), length: end(c) - to, fadeIn: 0 });
  }
  out.push(incoming);
  return out.sort(byStart);
}

export function splitClip(clips, id, at) {
  const c = clips.find(x => x.id === id);
  if (!c || at - c.start < MIN_CLIP || end(c) - at < MIN_CLIP) return clips;
  const left = { ...c, length: at - c.start, fadeOut: 0 };
  const right = { ...c, id: uid(), start: at, offset: c.offset + (at - c.start), length: end(c) - at, fadeIn: 0 };
  return clips.flatMap(x => (x === c ? [left, right] : [x]));
}

export function trimStart(c, newStart) {
  const earliest = Math.max(0, c.start - c.offset);
  const start = Math.min(Math.max(newStart, earliest), end(c) - MIN_CLIP);
  return { ...c, start, offset: c.offset + (start - c.start), length: end(c) - start };
}

export function trimEnd(c, newEnd, audioLength) {
  const latest = c.start + (audioLength - c.offset);
  const to = Math.max(Math.min(newEnd, latest), c.start + MIN_CLIP);
  return { ...c, length: to - c.start };
}

// Comping: use the part of one take between two times.
export function useTake(track, takeId, from, to) {
  const take = track.takes.find(t => t.id === takeId);
  if (!take) return false;
  const a = Math.max(from, take.start), b = Math.min(to, end(take));
  if (b - a < MIN_CLIP) return false;
  track.clips = punchIn(track.clips, { ...clipFromTake(take), start: a, offset: take.offset + (a - take.start), length: b - a });
  return true;
}

// Where a recording sits in the song. `latency` is the delay from hearing the beat to the voice arriving.
export function alignTake({ capturedFrom, songStarts, from, latency, captured }) {
  const lead = songStarts + latency - capturedFrom;    // seconds of audio before the song position `from`
  const take = lead >= 0 ? { start: from, offset: lead, length: captured - lead }
                         : { start: from - lead, offset: 0, length: captured };
  return take.length > MIN_CLIP ? take : null;
}

// One long recording made while looping becomes one take for each time round.
export function loopPasses(take, loopStart, loopEnd) {
  if (take.start >= loopEnd || loopEnd - loopStart <= 0) return [take];
  const passes = [];
  let at = take.start, offset = take.offset, left = take.length;
  while (left > 1e-9) {
    const length = Math.min(left, loopEnd - at);
    passes.push({ start: at, offset, length });
    offset += length; left -= length; at = loopStart;
  }
  return passes.length > 1 ? passes.filter(p => p.length >= 0.25) : passes;
}

export function punchWindow(take, from, to) {
  const a = Math.max(take.start, from), b = Math.min(end(take), to);
  return b - a > MIN_CLIP ? { start: a, offset: take.offset + (a - take.start), length: b - a } : null;
}

export class History {
  constructor(limit = 80) { this.limit = limit; this.past = []; this.future = []; }
  get canUndo() { return this.past.length > 0; }
  get canRedo() { return this.future.length > 0; }
  push(state) {
    this.past.push(structuredClone(state));
    if (this.past.length > this.limit) this.past.shift();
    this.future = [];
  }
  undo(current) {
    if (!this.canUndo) return current;
    this.future.push(structuredClone(current));
    return this.past.pop();
  }
  redo(current) {
    if (!this.canRedo) return current;
    this.past.push(structuredClone(current));
    return this.future.pop();
  }
}

export function barBeat(t, bpm) {
  const beats = Math.floor(t * bpm / 60 + 1e-6);
  return `${Math.floor(beats / 4) + 1}.${(beats % 4) + 1}`;
}

export function clock(t) {
  const tenths = Math.floor(t * 10 + 1e-6);
  const s = Math.floor(tenths / 10) % 60;
  return `${Math.floor(tenths / 600)}:${String(s).padStart(2, '0')}.${tenths % 10}`;
}

export function snap(t, bpm, mode) {
  if (mode !== 'beat' && mode !== 'bar') return t;
  const unit = (60 / bpm) * (mode === 'bar' ? 4 : 1);
  return Math.round(t / unit) * unit;
}

export function newTrack(name, color, kind = 'audio') {
  return { id: uid(), kind, name, color, volDb: 0, pan: 0, mute: false, solo: false, phase: false,
           eq: { on: false, lowCut: 80, low: 0, mid: 0, high: 0 },
           comp: { on: false, threshold: -18, ratio: 3, makeup: 0 },
           sends: { reverb: -40, delay: -40 }, clips: [], takes: [], takeCount: 0 };
}

export const PALETTE = ['#e0a23a', '#9b7fe6', '#6b9fd6', '#d98ab8', '#7fc48b', '#d9735f'];

export function newSong() {
  return {
    name: 'New song', bpm: 140, click: false, countIn: true, loop: false, punch: false, range: [0, 0], markers: [],
    tracks: [newTrack('Beat', '#b9b3aa', 'beat'), newTrack('Lead vocal', PALETTE[0]), newTrack('Double', PALETTE[1]), newTrack('Ad-libs', PALETTE[2])],
    fx: { reverb: { volDb: 0, mute: false }, delay: { volDb: 0, mute: false } },
    master: { volDb: 0, limiter: true, ceilingDb: -1, releaseMs: 100 },
  };
}

export function songEnd(song) {
  let t = 0;
  for (const track of song.tracks) for (const c of track.clips) t = Math.max(t, end(c));
  return t;
}
