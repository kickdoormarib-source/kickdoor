// node --test tests/studio/
import test from 'node:test';
import assert from 'node:assert/strict';
import * as S from '../../studio/song.js';
import * as D from '../../studio/dsp.js';

const clip = (start, length, extra = {}) => ({ id: S.uid(), audioId: 'a', start, offset: 0, length, gainDb: 0, fadeIn: 0, fadeOut: 0, ...extra });
const spans = clips => clips.map(c => [+c.start.toFixed(3), +c.length.toFixed(3), +c.offset.toFixed(3)]);

test('punching into the middle of a clip keeps both sides lined up with their audio', () => {
  const out = S.punchIn([clip(0, 10)], clip(4, 2, { audioId: 'b' }));
  assert.deepEqual(spans(out), [[0, 4, 0], [4, 2, 0], [6, 4, 6]]);
  assert.deepEqual(out.map(c => c.audioId), ['a', 'b', 'a']);
  assert.equal(new Set(out.map(c => c.id)).size, 3);
});

test('a longer new clip replaces what it covers and trims what it overlaps', () => {
  const out = S.punchIn([clip(0, 3), clip(3, 2), clip(5, 3)], clip(2, 4, { audioId: 'b' }));
  assert.deepEqual(spans(out), [[0, 2, 0], [2, 4, 0], [6, 2, 1]]);
});

test('split only inside the clip', () => {
  const c = clip(2, 4);
  assert.deepEqual(spans(S.splitClip([c], c.id, 3)), [[2, 1, 0], [3, 3, 1]]);
  assert.equal(S.splitClip([c], c.id, 9).length, 1);
});

test('trimming cannot reach past the recorded audio', () => {
  const c = clip(5, 4, { offset: 1 });
  assert.deepEqual(spans([S.trimStart(c, 0)]), [[4, 5, 0]]);
  assert.deepEqual(spans([S.trimEnd(c, 99, 8)]), [[5, 7, 1]]);
  assert.ok(S.trimStart(c, 20).length > 0);
});

test('using part of a take only covers where the take exists', () => {
  const take = { id: 't1', name: 'Take 1', audioId: 'b', start: 2, offset: 0.5, length: 4 };
  const track = { clips: [clip(0, 10)], takes: [take] };
  S.useTake(track, 't1', 0, 3);
  assert.deepEqual(spans(track.clips), [[0, 2, 0], [2, 1, 0.5], [3, 7, 3]]);
});

test('loop recording makes one take per pass', () => {
  const passes = S.loopPasses({ start: 2, offset: 0.1, length: 10 }, 0, 4);
  assert.deepEqual(spans(passes), [[2, 2, 0.1], [0, 4, 2.1], [0, 4, 6.1]]);
});

test('punch keeps only the audio inside the range', () => {
  assert.deepEqual(spans([S.punchWindow({ start: 1, offset: 0.2, length: 8 }, 3, 5)]), [[3, 2, 2.2]]);
  assert.equal(S.punchWindow({ start: 1, offset: 0, length: 1 }, 3, 5), null);
});

test('delay correction shifts what was captured back into time', () => {
  // capture began 0.5 s before the song started; the round trip is 0.1 s
  const t = S.alignTake({ capturedFrom: 10, songStarts: 10.5, from: 4, latency: 0.1, captured: 3 });
  assert.deepEqual(spans([t]), [[4, 2.4, 0.6]]);
  const late = S.alignTake({ capturedFrom: 11, songStarts: 10.5, from: 4, latency: 0, captured: 1 });
  assert.deepEqual(spans([late]), [[4.5, 1, 0]]);
  assert.equal(S.alignTake({ capturedFrom: 10, songStarts: 12, from: 0, latency: 0, captured: 1 }), null);
});

test('undo and redo', () => {
  const h = new S.History();
  let state = { n: 1 };
  h.push(state); state = { n: 2 };
  state = h.undo(state); assert.equal(state.n, 1);
  state = h.redo(state); assert.equal(state.n, 2);
  assert.equal(h.canRedo, false);
});

test('bar and beat readout and snapping', () => {
  assert.equal(S.barBeat(0, 120), '1.1');
  assert.equal(S.barBeat(4.5, 120), '3.2');
  assert.equal(S.clock(66.84), '1:06.8');
  assert.equal(S.snap(1.1, 120, 'beat'), 1);
  assert.equal(S.snap(1.1, 120, 'bar'), 2);
  assert.equal(S.snap(1.1, 120, 'off'), 1.1);
});

test('limiter holds peaks under the ceiling', () => {
  const l = new D.Limiter(); l.prepare(48000);
  const a = Float32Array.from({ length: 4800 }, (_, i) => 2 * Math.sin(i / 7));
  const b = a.slice();
  l.process(a, b, a.length, D.dbToGain(-1), 100, true);
  assert.ok(Math.max(...a.map(Math.abs)) <= D.dbToGain(-1) + 1e-6);
});

test('loudness of a full-scale 997 Hz sine in one channel is about -3 LUFS', () => {
  const m = new D.LoudnessMeter(); m.prepare(48000);
  const a = Float32Array.from({ length: 48000 * 5 }, (_, i) => Math.sin(2 * Math.PI * 997 * i / 48000));
  m.process(a, new Float32Array(a.length), a.length);
  assert.ok(Math.abs(m.integrated + 3.01) < 0.1, String(m.integrated));
});

test('WAV files have the right header and samples', () => {
  for (const bits of [16, 24]) {
    const v = new DataView(D.encodeWav([Float32Array.of(0, 1, -1), Float32Array.of(0, 0, 0)], 44100, bits));
    const tag = o => String.fromCharCode(v.getUint8(o), v.getUint8(o + 1), v.getUint8(o + 2), v.getUint8(o + 3));
    assert.equal(tag(0), 'RIFF'); assert.equal(tag(8), 'WAVE');
    assert.equal(v.getUint16(22, true), 2);
    assert.equal(v.getUint32(24, true), 44100);
    assert.equal(v.getUint16(34, true), bits);
    assert.equal(v.getUint32(40, true), 3 * 2 * bits / 8);
    assert.equal(v.byteLength, 44 + 3 * 2 * bits / 8);
  }
});

test('demo beat is the length asked for and not silent or clipping', () => {
  const [l] = D.demoBeat(8000, 120, 2);
  assert.equal(l.length, 8000 * 4);
  const peak = l.reduce((p, x) => Math.max(p, Math.abs(x)), 0);
  assert.ok(peak > 0.3 && peak <= 1, String(peak));
});
