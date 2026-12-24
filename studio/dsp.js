// Plain sound maths. The limiter and loudness meter are ports of the Mac app's Dsp.h.

export const dbToGain = db => 10 ** (db / 20);
export const gainToDb = g => (g > 1e-7 ? 20 * Math.log10(g) : -140);

class Biquad {
  constructor(b0, b1, b2, a1, a2) { Object.assign(this, { b0, b1, b2, a1, a2, z1: 0, z2: 0 }); }
  process(x) {
    const y = this.b0 * x + this.z1;
    this.z1 = this.b1 * x - this.a1 * y + this.z2;
    this.z2 = this.b2 * x - this.a2 * y;
    return y;
  }
}

// The two K-weighting filters from ITU-R BS.1770, for any sample rate.
function kShelf(sr) {
  const f0 = 1681.974450955533, gain = 3.999843853973347, q = 0.7071752369554196;
  const k = Math.tan(Math.PI * f0 / sr), vh = 10 ** (gain / 20), vb = vh ** 0.4996667741545416;
  const a0 = 1 + k / q + k * k;
  return new Biquad((vh + vb * k / q + k * k) / a0, 2 * (k * k - vh) / a0, (vh - vb * k / q + k * k) / a0,
    2 * (k * k - 1) / a0, (1 - k / q + k * k) / a0);
}
function kHighPass(sr) {
  const f0 = 38.13547087602444, q = 0.5003270373238773;
  const k = Math.tan(Math.PI * f0 / sr), a0 = 1 + k / q + k * k;
  return new Biquad(1, -2, 1, 2 * (k * k - 1) / a0, (1 - k / q + k * k) / a0);
}

export const SILENT = -100;
const BINS = 900;    // -70 to +20 LUFS in tenths
const toLufs = p => (p > 1e-12 ? -0.691 + 10 * Math.log10(p) : SILENT);

export class LoudnessMeter {
  prepare(sr) {
    this.filters = [[kShelf(sr), kHighPass(sr)], [kShelf(sr), kHighPass(sr)]];
    this.stepLength = Math.max(1, Math.round(sr * 0.1));
    this.steps = new Float64Array(30);
    this.counts = new Float64Array(BINS);
    this.sums = new Float64Array(BINS);
    this.sum = 0; this.filled = 0; this.seen = 0;
    this.momentary = this.shortTerm = this.integrated = SILENT;
  }
  process(left, right, n) {
    const [[ls, lh], [rs, rh]] = this.filters;
    for (let i = 0; i < n; ++i) {
      const l = lh.process(ls.process(left[i]));
      const r = right ? rh.process(rs.process(right[i])) : 0;
      this.sum += l * l + r * r;
      if (++this.filled >= this.stepLength) this.finishStep();
    }
  }
  meanOfLast(many) {
    const n = Math.min(many, this.seen);
    let total = 0;
    for (let i = 0; i < n; ++i) total += this.steps[(this.seen - 1 - i) % this.steps.length];
    return n > 0 ? total / n : 0;
  }
  finishStep() {
    this.steps[this.seen % this.steps.length] = this.sum / this.stepLength;
    ++this.seen; this.sum = 0; this.filled = 0;
    const block = this.meanOfLast(4);
    this.momentary = toLufs(block);
    this.shortTerm = toLufs(this.meanOfLast(30));
    if (this.seen >= 4 && toLufs(block) >= -70) {
      const bin = Math.min(BINS - 1, Math.max(0, Math.trunc((toLufs(block) + 70) * 10)));
      ++this.counts[bin];
      this.sums[bin] += block;
      this.updateIntegrated();
    }
  }
  updateIntegrated() {
    let total = 0, count = 0;
    for (let i = 0; i < BINS; ++i) { total += this.sums[i]; count += this.counts[i]; }
    if (!count) return;
    const gate = toLufs(total / count) - 10;
    const first = Math.min(BINS - 1, Math.max(0, Math.floor((gate + 70) * 10)));
    total = 0; count = 0;
    for (let i = first; i < BINS; ++i) { total += this.sums[i]; count += this.counts[i]; }
    if (count) this.integrated = toLufs(total / count);
  }
}

// Holds peaks under the ceiling by turning down just before they arrive.
export class Limiter {
  prepare(sr) {
    this.sr = sr;
    this.window = Math.max(2, Math.round(sr * 0.0015));
    this.delay = [new Float32Array(this.window), new Float32Array(this.window)];
    this.wanted = new Float64Array(this.window).fill(1);
    this.followed = new Float64Array(this.window).fill(1);
    this.followedSum = this.window;
    this.held = 1; this.position = 0;
  }
  get latencySamples() { return this.window - 1; }
  // Returns the hardest turn-down in this block, as a gain (1 = none).
  process(left, right, n, ceiling, releaseMs, enabled) {
    const release = 1 - Math.exp(-1 / (Math.max(1, releaseMs) * 0.001 * this.sr));
    const { wanted, followed, delay, window } = this;
    let hardest = 1;
    for (let i = 0; i < n; ++i) {
      const l = left[i], r = right ? right[i] : l;
      const peak = Math.max(Math.abs(l), Math.abs(r));
      const p = this.position;
      wanted[p] = enabled && peak > ceiling ? ceiling / peak : 1;
      let lowest = 1;
      for (let w = 0; w < window; ++w) if (wanted[w] < lowest) lowest = wanted[w];
      this.held = Math.min(lowest, this.held + (1 - this.held) * release);
      this.followedSum += this.held - followed[p];
      followed[p] = this.held;
      const gain = Math.min(1, this.followedSum / window);
      delay[0][p] = l; delay[1][p] = r;
      this.position = (p + 1) % window;    // now points at the oldest sample
      let outL = delay[0][this.position] * gain, outR = delay[1][this.position] * gain;
      if (enabled) {
        outL = Math.min(ceiling, Math.max(-ceiling, outL));
        outR = Math.min(ceiling, Math.max(-ceiling, outR));
      }
      left[i] = outL;
      if (right) right[i] = outR;
      if (gain < hardest) hardest = gain;
    }
    return hardest;
  }
}

export function encodeWav(channels, sampleRate, bits = 24) {
  const bytes = bits / 8, frames = channels[0].length, block = channels.length * bytes;
  const data = frames * block;
  const buffer = new ArrayBuffer(44 + data + (data & 1));
  const v = new DataView(buffer);
  const tag = (o, s) => [...s].forEach((c, i) => v.setUint8(o + i, c.charCodeAt(0)));
  tag(0, 'RIFF'); v.setUint32(4, buffer.byteLength - 8, true); tag(8, 'WAVE');
  tag(12, 'fmt '); v.setUint32(16, 16, true); v.setUint16(20, 1, true); v.setUint16(22, channels.length, true);
  v.setUint32(24, sampleRate, true); v.setUint32(28, sampleRate * block, true);
  v.setUint16(32, block, true); v.setUint16(34, bits, true);
  tag(36, 'data'); v.setUint32(40, data, true);
  const scale = 2 ** (bits - 1) - 1;
  let o = 44;
  for (let i = 0; i < frames; ++i)
    for (const ch of channels) {
      const s = Math.round(Math.min(1, Math.max(-1, ch[i])) * scale);
      if (bits === 16) v.setInt16(o, s, true);
      else { v.setUint8(o, s & 255); v.setUint8(o + 1, (s >> 8) & 255); v.setUint8(o + 2, (s >> 16) & 255); }
      o += bytes;
    }
  return buffer;
}

// Repeatable noise, so the reverb and demo beat sound the same every visit.
function noise(seed) {
  return () => ((seed = (seed * 16807) % 2147483647) / 2147483647) * 2 - 1;
}

export function impulse(sr, seconds = 1.8) {
  const n = Math.round(sr * seconds);
  return [11, 29].map(seed => {
    const rnd = noise(seed), out = new Float32Array(n);
    for (let i = 0; i < n; ++i) out[i] = rnd() * (1 - i / n) ** 3 * 0.5;
    return out;
  });
}

export function demoBeat(sr, bpm, bars = 8) {
  const beat = 60 / bpm, length = Math.round(sr * beat * 4 * bars);
  const out = new Float32Array(length), rnd = noise(7);
  const add = (at, seconds, f) => {
    const from = Math.round(at * sr), n = Math.round(seconds * sr);
    for (let i = 0; i < n && from + i < length; ++i) out[from + i] += f(i / sr);
  };
  const kick = at => add(at, 0.25, t => Math.sin(2 * Math.PI * (50 * t + 3 * (1 - Math.exp(-t * 30)))) * Math.exp(-t * 14));
  const snare = at => add(at, 0.18, t => rnd() * Math.exp(-t * 26) * 0.6 + Math.sin(2 * Math.PI * 190 * t) * Math.exp(-t * 30) * 0.3);
  const hat = (at, level) => add(at, 0.04, t => rnd() * Math.exp(-t * 120) * level);
  const bass = (at, hz, seconds) => add(at, seconds, t => Math.sin(2 * Math.PI * hz * t) * Math.min(1, t * 200) * Math.exp(-t * 2.2) * 0.55);
  const roots = [43.65, 43.65, 51.91, 38.89];
  for (let bar = 0; bar < bars; ++bar) {
    const at = bar * 4 * beat, root = roots[bar % 4];
    kick(at); kick(at + 1.75 * beat); kick(at + 2.5 * beat);
    bass(at, root, beat * 1.6); bass(at + 2.5 * beat, root, beat * 1.4);
    snare(at + beat); snare(at + 3 * beat);
    for (let h = 0; h < 8; ++h) hat(at + h * beat / 2, h % 2 ? 0.16 : 0.26);
  }
  let peak = 0;
  for (const x of out) peak = Math.max(peak, Math.abs(x));
  for (let i = 0; i < length; ++i) out[i] *= 0.7 / peak;
  return [out, out.slice()];
}
