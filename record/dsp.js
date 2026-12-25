// Kick Door Studio's sound code: Kick Tune (pitch correction), key finder and WAV export.
// The tuner is a port of the Kick Tune plug-in. Works in the page, in a Web Worker and in Node.
(function (root) {
  'use strict';

  const LOWEST = 60, HIGHEST = 1000;
  const clamp = (v, a, b) => Math.min(b, Math.max(a, v));
  const SCALES = { major: [0, 2, 4, 5, 7, 9, 11], minor: [0, 2, 3, 5, 7, 8, 10], chromatic: [0, 1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 11] };
  const NOTES = ['C', 'C#', 'D', 'D#', 'E', 'F', 'F#', 'G', 'G#', 'A', 'A#', 'B'];

  function allowedNotes(tonic, mode) {
    const a = new Array(12).fill(false);
    for (const s of SCALES[mode] || SCALES.chromatic) a[(tonic + s) % 12] = true;
    return a;
  }

  function lowPass(rate, hz) {
    const n = 1 / Math.tan(Math.PI * hz / rate), n2 = n * n, q = Math.SQRT1_2;
    const c = 1 / (1 + n / q + n2);
    const b0 = c, b1 = 2 * c, b2 = c, a1 = 2 * c * (1 - n2), a2 = c * (1 - n / q + n2);
    let z1 = 0, z2 = 0;
    return x => { const y = b0 * x + z1; z1 = b1 * x - a1 * y + z2; z2 = b2 * x - a2 * y; return y; };
  }

  // YIN on a low-rate copy of the voice, then sharpened on the full-rate signal.
  class PitchDetector {
    constructor(rate) {
      this.rate = rate;
      this.step = Math.max(1, Math.round(rate / 12000));
      this.lowRate = rate / this.step;
      this.maxLag = Math.ceil(this.lowRate / LOWEST);
      this.minLag = Math.max(2, Math.floor(this.lowRate / HIGHEST));
      this.window = Math.floor(this.lowRate * 0.012);
      this.recent = new Float32Array(this.window + this.maxLag);
      this.curve = new Float32Array(this.maxLag + 2);
      this.full = new Float32Array(16384);
      this.low = new Float32Array(4096);
      this.fullCount = this.lowCount = this.phase = 0;
      const cut = Math.min(1800, this.lowRate * 0.4);
      this.f1 = lowPass(rate, cut);
      this.f2 = lowPass(rate, cut);
    }

    push(x) {
      this.full[this.fullCount++ & 16383] = x;
      const y = this.f2(this.f1(x));
      if (++this.phase >= this.step) {
        this.phase = 0;
        this.low[this.lowCount++ & 4095] = y;
      }
    }

    // Returns the pitch in Hz, or 0 for silence, breaths and anything unclear.
    analyse() {
      const { window: w, maxLag, minLag, recent, curve } = this;
      const n = w + maxLag;
      if (this.lowCount < n) return 0;
      for (let i = 0; i < n; i++) recent[i] = this.low[(this.lowCount - n + i) & 4095];
      const end = n - 1;
      let energy = 0;
      for (let j = 0; j < w; j++) energy += recent[end - j] * recent[end - j];
      if (energy < w * 1e-6) return 0;

      let running = 0;
      curve[0] = 1;
      for (let lag = 1; lag <= maxLag; lag++) {
        let d = 0;
        for (let j = 0; j < w; j++) { const e = recent[end - j] - recent[end - j - lag]; d += e * e; }
        running += d;
        curve[lag] = running > 0 ? d * lag / running : 1;
      }

      let best = -1;
      for (let lag = minLag; lag < maxLag; lag++) {
        if (curve[lag] < 0.15) {
          while (lag + 1 < maxLag && curve[lag + 1] < curve[lag]) lag++;
          best = lag;
          break;
        }
      }
      if (best < 0) {
        best = minLag;
        for (let lag = minLag + 1; lag < maxLag; lag++) if (curve[lag] < curve[best]) best = lag;
        if (curve[best] > 0.35) return 0;
      }

      const lag = this.sharpen(best * this.step);
      if (lag <= 0) return 0;
      const hz = this.rate / lag;
      return hz >= LOWEST * 0.95 && hz <= HIGHEST * 1.05 ? hz : 0;
    }

    difference(lag, length) {
      let d = 0;
      const last = this.fullCount - 1;
      for (let j = 0; j < length; j++) {
        const e = this.full[(last - j) & 16383] - this.full[(last - j - lag) & 16383];
        d += e * e;
      }
      return d;
    }

    sharpen(coarse) {
      const length = clamp(coarse * 2, Math.floor(this.rate * 0.004), Math.floor(this.rate * 0.02));
      const reach = this.step + 1;
      let best = 0, bestValue = 0;
      for (let lag = Math.max(2, coarse - reach); lag <= coarse + reach; lag++) {
        const d = this.difference(lag, length);
        if (best === 0 || d < bestValue) { best = lag; bestValue = d; }
      }
      const before = this.difference(best - 1, length), after = this.difference(best + 1, length);
      const bend = before - 2 * bestValue + after;
      return best + (bend > 0 ? clamp(0.5 * (before - after) / bend, -0.5, 0.5) : 0);
    }
  }

  function nearestNote(midi, allowed) {
    let best = -1;
    for (let note = Math.floor(midi) - 11; note <= Math.floor(midi) + 12; note++)
      if (allowed[((note % 12) + 12) % 12] && (best < 0 || Math.abs(note - midi) < Math.abs(best - midi))) best = note;
    return best;
  }

  // Chooses the note and how far to lean toward it.
  class Corrector {
    constructor({ speedMs = 10, amount = 1, humanize = 0, stabilizer = 1 } = {}) {
      Object.assign(this, { speedMs, amount, humanize, stabilizer });
      this.target = this.candidate = -1;
      this.candidateFor = this.heldFor = this.unvoicedFor = this.correction = 0;
    }

    update(voiced, midi, allowed, seconds) {
      const best = voiced ? nearestNote(midi, allowed) : -1;
      if (best < 0) {
        this.correction *= Math.exp(-seconds / 0.03);
        this.unvoicedFor += seconds;
        if (this.unvoicedFor > 0.02) this.target = -1;
        return this.correction;
      }
      this.unvoicedFor = 0;
      const holds = [0, 0.025, 0.06, 0.12][this.stabilizer], margin = [0, 0.1, 0.18, 0.28][this.stabilizer];
      const choose = note => { this.target = note; this.candidate = -1; this.heldFor = 0; };
      if (this.target < 0 || !allowed[((this.target % 12) + 12) % 12] || Math.abs(midi - this.target) > 1.6) {
        if (best !== this.target) choose(best);
      } else if (best !== this.target && Math.abs(midi - this.target) > Math.abs(midi - best) + margin) {
        this.candidateFor = best === this.candidate ? this.candidateFor + seconds : seconds;
        this.candidate = best;
        if (this.candidateFor >= holds || Math.abs(midi - best) < 0.15) choose(best);
      } else this.candidate = -1;

      this.heldFor += seconds;
      // Humanize pulls a held note more gently, so vibrato survives.
      const extra = this.humanize * 250 * clamp((this.heldFor - 0.15) / 0.2, 0, 1);
      const wanted = (this.target - midi) * this.amount, tau = (this.speedMs + extra) * 0.001;
      this.correction += (wanted - this.correction) * (tau <= 0.0005 ? 1 : 1 - Math.exp(-seconds / tau));
      return this.correction;
    }
  }

  // A delay line read a little faster or slower that hops by one period of the voice when it drifts.
  class Shifter {
    constructor(rate) {
      this.rate = rate;
      this.buf = new Float32Array(16384);
      this.count = 0;
      this.read = -21;
      this.next = 0;
      this.mix = 0;
      this.mixStep = 0.01;
      this.fading = false;
    }

    at(p) {
      const i = Math.floor(p), f = p - i, b = this.buf;
      const a = b[(i - 1) & 16383], x = b[i & 16383], y = b[(i + 1) & 16383], z = b[(i + 2) & 16383];
      const c1 = 0.5 * (y - a), c2 = a - 2.5 * x + 2 * y - 0.5 * z, c3 = 0.5 * (z - a) + 1.5 * (x - y);
      return ((c3 * f + c2) * f + c1) * f + x;
    }

    process(sample, ratio, period) {
      this.buf[this.count & 16383] = sample;
      this.count++;
      if (!this.fading) {
        const delay = this.count - 1 - this.read;
        const fade = clamp(Math.floor(period * 0.5), 32, Math.floor(this.rate * 0.004));
        const closest = 3 + fade * Math.max(0, ratio - 1);
        if (delay < closest) this.jump(this.read - period, period, fade);
        else if (delay > closest + period * 1.25 + 20) this.jump(this.read + period, period, fade);
      }
      let out = this.at(this.read);
      if (this.fading) out += this.mix * (this.at(this.next) - out);
      this.read += ratio;
      if (this.fading) {
        this.next += ratio;
        this.mix += this.mixStep;
        if (this.mix >= 1) { this.read = this.next; this.fading = false; }
      }
      return out;
    }

    // Land where the waveform looks most like what is playing now.
    jump(to, period, fade) {
      const reach = clamp(Math.floor(period * 0.12), 2, 80), length = clamp(Math.floor(period), 32, 320);
      const from = Math.floor(this.read), aim = Math.floor(to), b = this.buf;
      let bestScore = -2, bestOffset = 0;
      for (let offset = -reach; offset <= reach; offset++) {
        let both = 0, one = 1e-9, two = 1e-9;
        for (let j = 0; j < length; j += 2) {
          const p = b[(from - j) & 16383], q = b[(aim + offset - j) & 16383];
          both += p * q; one += p * p; two += q * q;
        }
        const score = both / Math.sqrt(one * two);
        if (score > bestScore) { bestScore = score; bestOffset = offset; }
      }
      this.next = Math.min(to + bestOffset, this.count - 4);
      this.mix = 0;
      this.mixStep = 1 / fade;
      this.fading = true;
    }
  }

  // Tunes a whole take. speedMs 0 is the hard effect; larger values sound more natural.
  function tune(input, rate, { tonic = 0, mode = 'chromatic', speedMs = 10, amount = 1, humanize = 0, stabilizer = 1, reference = 440, mix = 1 } = {}) {
    const allowed = allowedNotes(tonic, mode);
    const detector = new PitchDetector(rate), corrector = new Corrector({ speedMs, amount, humanize, stabilizer }), shifter = new Shifter(rate);
    const out = new Float32Array(input.length);
    const block = 128, seconds = block / rate;
    let ratio = 1, period = rate / 150;
    for (let start = 0; start < input.length; start += block) {
      const n = Math.min(block, input.length - start);
      for (let i = 0; i < n; i++) detector.push(input[start + i]);
      const hz = detector.analyse();
      if (hz > 0) period = rate / hz;
      const midi = hz > 0 ? 69 + 12 * Math.log2(hz / reference) : 0;
      ratio = Math.pow(2, corrector.update(hz > 0, midi, allowed, seconds) / 12);
      for (let i = 0; i < n; i++) out[start + i] = shifter.process(input[start + i], ratio, period);
    }
    if (mix < 1) for (let i = 0; i < out.length; i++) out[i] = out[i] * mix + input[i] * (1 - mix);
    return out;
  }

  // Moves a whole take up or down by a fixed number of semitones.
  function shift(input, rate, semitones) {
    const detector = new PitchDetector(rate), shifter = new Shifter(rate), out = new Float32Array(input.length);
    const ratio = Math.pow(2, semitones / 12);
    let period = rate / 150;
    for (let start = 0; start < input.length; start += 128) {
      const n = Math.min(128, input.length - start);
      for (let i = 0; i < n; i++) detector.push(input[start + i]);
      const hz = detector.analyse();
      if (hz > 0) period = rate / hz;
      for (let i = 0; i < n; i++) out[start + i] = shifter.process(input[start + i], ratio, period);
    }
    return out;
  }

  // Takes down steady background noise. It learns the noise from the quietest moments of the take.
  function denoise(input, rate, cutDb) {
    const size = 2048, hop = 512, bins = size / 2 + 1, frames = Math.floor((input.length - size) / hop) + 1;
    if (cutDb <= 0 || frames < 4) return input.slice();
    const win = Float64Array.from({ length: size }, (_, i) => 0.5 - 0.5 * Math.cos(2 * Math.PI * i / size));
    const re = new Float64Array(size), im = new Float64Array(size);
    const spectrum = f => { for (let i = 0; i < size; i++) { re[i] = input[f * hop + i] * win[i]; im[i] = 0; } fft(re, im); };
    const energy = [];
    for (let f = 0; f < frames; f++) { let e = 0; for (let i = 0; i < size; i += 4) e += input[f * hop + i] ** 2; energy.push([e, f]); }
    const quiet = energy.filter(x => x[0] > 0).sort((a, b) => a[0] - b[0]).slice(0, Math.max(4, Math.floor(frames / 10)));
    const noise = new Float64Array(bins);
    for (const [, f] of quiet) { spectrum(f); for (let k = 0; k < bins; k++) noise[k] += Math.hypot(re[k], im[k]) / quiet.length; }

    const out = new Float32Array(input.length), gain = new Float64Array(bins).fill(1), floor = Math.pow(10, -cutDb / 20);
    const weight = new Float32Array(input.length);
    for (let f = 0; f < frames; f++) {
      spectrum(f);
      for (let k = 0; k < bins; k++) {
        const mag = Math.hypot(re[k], im[k]) + 1e-12;
        const wanted = Math.max(floor, Math.min(1, 1 - 1.6 * noise[k] / mag));
        gain[k] += (wanted - gain[k]) * (wanted > gain[k] ? 0.7 : 0.35);
        re[k] *= gain[k]; im[k] *= gain[k];
        if (k > 0 && k < size / 2) { re[size - k] = re[k]; im[size - k] = -im[k]; }
      }
      for (let i = 0; i < size; i++) im[i] = -im[i];
      fft(re, im);
      for (let i = 0; i < size; i++) { out[f * hop + i] += re[i] / size * win[i]; weight[f * hop + i] += win[i] * win[i]; }
    }
    for (let i = 0; i < out.length; i++) out[i] = weight[i] > 0.3 ? out[i] / weight[i] : input[i];
    return out;
  }

  function gate(input, rate, thresholdDb) {
    const out = new Float32Array(input.length), open = Math.pow(10, thresholdDb / 20);
    const fall = Math.exp(-1 / (rate * 0.08)), up = 1 - Math.exp(-1 / (rate * 0.002)), down = 1 - Math.exp(-1 / (rate * 0.06));
    let level = 0, gain = 0;
    for (let i = 0; i < input.length; i++) {
      level = Math.max(Math.abs(input[i]), level * fall);
      const wanted = level >= open ? 1 : 0.02;
      gain += (wanted - gain) * (wanted > gain ? up : down);
      out[i] = input[i] * gain;
    }
    return out;
  }

  // Two slightly detuned, slightly late copies, one toward each side.
  function doubler(input, rate, level, width) {
    const a = shift(input, rate, 0.09), b = shift(input, rate, -0.09);
    const late = [Math.round(rate * 0.014), Math.round(rate * 0.023)], near = 0.5 + width / 2;
    return [0, 1].map(side => Float32Array.from(input, (v, i) => {
      const one = i >= late[0] ? a[i - late[0]] : 0, two = i >= late[1] ? b[i - late[1]] : 0;
      return v + level * (side === 0 ? one * near + two * (1 - near) : two * near + one * (1 - near));
    }));
  }

  // The stages that have to work on the whole take, in insert order.
  function stack(channels, rate, stages, song) {
    let out = channels;
    for (const { type, p } of stages) {
      if (type === 'kicktune') {
        if (p.cleanAmount > 0) out = out.map(c => denoise(c, rate, p.cleanAmount));
        if (p.amount > 0 && p.mix > 0) out = out.map(c => tune(c, rate, {
          tonic: song.tonic, mode: song.mode, speedMs: p.speed, amount: p.amount / 100, humanize: p.humanize / 100,
          stabilizer: p.stabilizer, reference: p.reference, mix: p.mix / 100 }));
        if (p.gate > -80) out = out.map(c => gate(c, rate, p.gate));
        if (p.doubler > 0) out = doubler(out[0], rate, p.doubler / 100, p.width / 100);
      } else if (type === 'pitch' && p.semitones) out = out.map(c => shift(c, rate, p.semitones));
    }
    return out;
  }

  // How far to turn the echo or reverb down while the voice is there. One value every `step` seconds.
  function duckGains(levels, duckDb, releaseSeconds, step) {
    const fall = Math.exp(-step / Math.max(0.01, releaseSeconds));
    let held = 0;
    return Float32Array.from(levels, v => {
      held = Math.max(Math.min(1, v * 6), held * fall);
      return Math.pow(10, -duckDb * held / 20);
    });
  }

  // In-place radix-2 FFT.
  function fft(re, im) {
    const n = re.length;
    for (let i = 1, j = 0; i < n; i++) {
      let bit = n >> 1;
      for (; j & bit; bit >>= 1) j ^= bit;
      j ^= bit;
      if (i < j) { [re[i], re[j]] = [re[j], re[i]]; [im[i], im[j]] = [im[j], im[i]]; }
    }
    for (let len = 2; len <= n; len <<= 1) {
      const ang = -2 * Math.PI / len, wr = Math.cos(ang), wi = Math.sin(ang);
      for (let i = 0; i < n; i += len) {
        let cr = 1, ci = 0;
        for (let k = 0; k < len / 2; k++) {
          const a = i + k, b = a + len / 2;
          const tr = re[b] * cr - im[b] * ci, ti = re[b] * ci + im[b] * cr;
          re[b] = re[a] - tr; im[b] = im[a] - ti; re[a] += tr; im[a] += ti;
          [cr, ci] = [cr * wr - ci * wi, cr * wi + ci * wr];
        }
      }
    }
  }

  // Which key is the beat in? Listens to up to two minutes.
  function findKey(mono, sampleRate) {
    const every = sampleRate > 30000 ? 4 : sampleRate > 15000 ? 2 : 1;
    const rate = sampleRate / every;
    const length = Math.min(Math.floor(mono.length / every), Math.floor(rate * 120));
    const data = new Float32Array(length);
    for (let i = 0; i < length; i++) {
      let s = 0;
      for (let k = 0; k < every; k++) s += mono[i * every + k] || 0;
      data[i] = s / every;
    }
    const size = 8192, chroma = new Array(12).fill(0), bass = new Array(12).fill(0);
    const re = new Float64Array(size), im = new Float64Array(size), mag = new Float64Array(size / 2);
    const binHz = rate / size, from = Math.max(2, Math.floor(55 / binHz)), to = Math.min(size / 2 - 2, Math.floor(2000 / binHz));
    let frames = 0;
    for (let start = 0; start + size <= length; start += size / 2) {
      for (let i = 0; i < size; i++) { re[i] = data[start + i] * (0.5 - 0.5 * Math.cos(2 * Math.PI * i / (size - 1))); im[i] = 0; }
      fft(re, im);
      let loudest = 0;
      for (let k = from - 1; k <= to + 1; k++) { mag[k] = Math.hypot(re[k], im[k]); if (k >= from && k <= to) loudest = Math.max(loudest, mag[k]); }
      if (loudest < 1) continue;
      const peaks = [];
      for (let k = from; k <= to; k++) {
        const m = mag[k], before = mag[k - 1], after = mag[k + 1];
        if (m <= before || m < after || m < loudest * 0.03) continue;
        const a = Math.log(before + 1e-9), b = Math.log(m + 1e-9), c = Math.log(after + 1e-9), bend = a - 2 * b + c;
        peaks.push({ hz: (k + (bend < 0 ? 0.5 * (a - c) / bend : 0)) * binHz, level: m });
      }
      const here = new Array(12).fill(0), low = new Array(12).fill(0);
      for (const peak of peaks) {
        const note = 69 + 12 * Math.log2(peak.hz / 440), close = 1 - 2 * Math.abs(note - Math.round(note));
        if (close <= 0) continue;
        let overtone = 0;
        for (const under of peaks) {
          if (under.hz >= peak.hz) break;
          const times = peak.hz / under.hz, whole = Math.round(times);
          if ((whole === 5 || whole === 10) && Math.abs(times / whole - 1) < 0.0045) overtone = Math.max(overtone, 1.2 * under.level / whole);
        }
        const weight = Math.sqrt(Math.max(0, peak.level - overtone)) * close;
        const pc = ((Math.round(note) % 12) + 12) % 12;
        here[pc] += weight;
        if (peak.hz < 130) low[pc] += weight;
      }
      const add = (into, part) => { const t = part.reduce((s, v) => s + v, 0); if (t > 0) part.forEach((v, i) => { into[i] += v / t; }); };
      add(chroma, here);
      add(bass, low);
      frames++;
    }
    if (frames < 8) return null;

    const major = [0.748, 0.060, 0.488, 0.082, 0.670, 0.460, 0.096, 0.715, 0.104, 0.366, 0.057, 0.400];
    const minor = [0.712, 0.084, 0.474, 0.618, 0.049, 0.460, 0.105, 0.747, 0.404, 0.067, 0.133, 0.330];
    const bassTotal = bass.reduce((s, v) => s + v, 0), mx = chroma.reduce((s, v) => s + v, 0) / 12;
    let best = null;
    for (let tonic = 0; tonic < 12; tonic++) {
      for (const [mode, shape] of [['major', major], ['minor', minor]]) {
        const my = shape.reduce((s, v) => s + v, 0) / 12;
        let top = 0, a = 1e-12, b = 1e-12;
        for (let i = 0; i < 12; i++) {
          const x = chroma[(tonic + i) % 12] - mx, y = shape[i] - my;
          top += x * y; a += x * x; b += y * y;
        }
        const score = top / Math.sqrt(a * b) + (bassTotal > 0 ? 0.25 * bass[tonic] / bassTotal : 0);
        if (!best || score > best.score) best = { tonic, mode, score };
      }
    }
    return { tonic: best.tonic, mode: best.mode };
  }

  // 16-bit stereo (or mono) WAV file from float channels.
  function wav(channels, rate) {
    const n = channels[0].length, ch = channels.length;
    const view = new DataView(new ArrayBuffer(44 + n * ch * 2));
    const text = (at, s) => { for (let i = 0; i < s.length; i++) view.setUint8(at + i, s.charCodeAt(i)); };
    text(0, 'RIFF'); view.setUint32(4, 36 + n * ch * 2, true); text(8, 'WAVE'); text(12, 'fmt ');
    view.setUint32(16, 16, true); view.setUint16(20, 1, true); view.setUint16(22, ch, true);
    view.setUint32(24, rate, true); view.setUint32(28, rate * ch * 2, true);
    view.setUint16(32, ch * 2, true); view.setUint16(34, 16, true); text(36, 'data'); view.setUint32(40, n * ch * 2, true);
    let at = 44;
    for (let i = 0; i < n; i++)
      for (let c = 0; c < ch; c++, at += 2) view.setInt16(at, Math.round(clamp(channels[c][i], -1, 1) * 32767), true);
    return view.buffer;
  }

  const api = { tune, shift, denoise, gate, doubler, stack, duckGains, findKey, wav, PitchDetector, NOTES };
  root.KD = api;
  if (typeof module !== 'undefined') module.exports = api;

  // In a Web Worker: do the slow work away from the page.
  if (typeof WorkerGlobalScope !== 'undefined' && root instanceof WorkerGlobalScope) {
    root.onmessage = ({ data }) => {
      if (data.job === 'stack') {
        const out = stack(data.channels, data.rate, data.stages, data.song);
        root.postMessage({ id: data.id, channels: out }, out.map(c => c.buffer));
      } else if (data.job === 'key') {
        root.postMessage({ id: data.id, key: findKey(data.samples, data.rate) });
      }
    };
  }
})(typeof self !== 'undefined' ? self : globalThis);
