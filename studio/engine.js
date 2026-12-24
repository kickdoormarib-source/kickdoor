// Sound: the mixer graph, playback, the click, recording and export.
import { dbToGain, Limiter, impulse } from './dsp.js';
import * as S from './song.js';

const LOOKAHEAD = 0.3;
const gainFor = db => (db <= -60 ? 0 : dbToGain(db));

function biquad(ctx, type, frequency, q) {
  const node = ctx.createBiquadFilter();
  node.type = type; node.frequency.value = frequency;
  if (q !== undefined) node.Q.value = q;
  return node;
}

// The same graph is used to play and to export, so what you hear is what you download.
class Graph {
  constructor(ctx, meters) {
    this.ctx = ctx; this.meters = meters; this.tracks = new Map();
    this.sum = ctx.createGain();
    this.masterFader = ctx.createGain();
    this.sum.connect(this.masterFader);

    const fx = () => {
      const input = ctx.createGain(), fader = ctx.createGain();
      fader.connect(this.sum);
      return { input, fader, analyser: this.tap(fader) };
    };
    this.reverb = fx();
    const convolver = ctx.createConvolver();
    const [l, r] = impulse(ctx.sampleRate);
    const ir = ctx.createBuffer(2, l.length, ctx.sampleRate);
    ir.copyToChannel(l, 0); ir.copyToChannel(r, 1);
    convolver.buffer = ir;
    this.reverb.input.connect(convolver).connect(this.reverb.fader);

    this.delay = fx();
    this.delayLine = ctx.createDelay(2);
    const feedback = ctx.createGain(); feedback.gain.value = 0.35;
    this.delay.input.connect(this.delayLine);
    this.delayLine.connect(feedback).connect(this.delayLine);
    this.delayLine.connect(this.delay.fader);
  }

  tap(node) {
    if (!this.meters) return null;
    const analyser = this.ctx.createAnalyser();
    analyser.fftSize = 1024;
    node.connect(analyser);
    return analyser;
  }

  track(id) {
    let t = this.tracks.get(id);
    if (t) return t;
    const ctx = this.ctx;
    t = {
      input: ctx.createGain(), lowCut: biquad(ctx, 'highpass', 10, 0.7), low: biquad(ctx, 'lowshelf', 200),
      mid: biquad(ctx, 'peaking', 1500, 0.9), high: biquad(ctx, 'highshelf', 5000), comp: ctx.createDynamicsCompressor(),
      makeup: ctx.createGain(), phase: ctx.createGain(), fader: ctx.createGain(), pan: ctx.createStereoPanner(),
      sendReverb: ctx.createGain(), sendDelay: ctx.createGain(),
    };
    t.input.connect(t.lowCut).connect(t.low).connect(t.mid).connect(t.high).connect(t.comp)
      .connect(t.makeup).connect(t.phase).connect(t.fader).connect(t.pan).connect(this.sum);
    t.pan.connect(t.sendReverb).connect(this.reverb.input);
    t.pan.connect(t.sendDelay).connect(this.delay.input);
    t.analyser = this.tap(t.pan);
    this.tracks.set(id, t);
    return t;
  }

  apply(song) {
    const anySolo = song.tracks.some(t => t.solo);
    for (const track of song.tracks) {
      const t = this.track(track.id), { eq, comp } = track;
      t.lowCut.frequency.value = eq.on ? eq.lowCut : 10;
      t.low.gain.value = eq.on ? eq.low : 0;
      t.mid.gain.value = eq.on ? eq.mid : 0;
      t.high.gain.value = eq.on ? eq.high : 0;
      t.comp.threshold.value = comp.on ? comp.threshold : 0;
      t.comp.ratio.value = comp.on ? comp.ratio : 1;
      t.comp.knee.value = comp.on ? 6 : 0;
      t.comp.attack.value = 0.008; t.comp.release.value = 0.15;
      t.makeup.gain.value = comp.on ? dbToGain(comp.makeup) : 1;
      t.phase.gain.value = track.phase ? -1 : 1;
      t.fader.gain.value = track.mute || (anySolo && !track.solo) ? 0 : gainFor(track.volDb);
      t.pan.pan.value = track.pan;
      t.sendReverb.gain.value = track.sends.reverb <= -40 ? 0 : dbToGain(track.sends.reverb);
      t.sendDelay.gain.value = track.sends.delay <= -40 ? 0 : dbToGain(track.sends.delay);
    }
    this.reverb.fader.gain.value = song.fx.reverb.mute ? 0 : gainFor(song.fx.reverb.volDb);
    this.delay.fader.gain.value = song.fx.delay.mute ? 0 : gainFor(song.fx.delay.volDb);
    this.delayLine.delayTime.value = Math.min(2, 60 / song.bpm * 0.75);
    this.masterFader.gain.value = gainFor(song.master.volDb);
  }
}

// Schedules every clip between two song times so that `from` is heard at context time `at`.
function schedule(graph, song, buffers, from, at, until, hole, into) {
  const ctx = graph.ctx;
  for (const track of song.tracks) {
    for (const c of track.clips) {
      const buffer = buffers.get(c.audioId);
      if (!buffer) continue;
      const cs = c.start, ce = c.start + c.length;
      let spans = [[Math.max(cs, from), Math.min(ce, until)]];
      if (hole && hole.track === track.id)
        spans = spans.flatMap(([s, e]) => [[s, Math.min(e, hole.from)], [Math.max(s, hole.to), e]]);
      const full = dbToGain(c.gainDb);
      const level = t => full * Math.min(1, c.fadeIn ? (t - cs) / c.fadeIn : 1, c.fadeOut ? (ce - t) / c.fadeOut : 1);
      for (const [s, e] of spans) {
        if (e - s < 0.002) continue;
        const source = ctx.createBufferSource(), gain = ctx.createGain();
        source.buffer = buffer;
        gain.gain.setValueAtTime(Math.max(0, level(s)), at + (s - from));
        for (const k of [cs + c.fadeIn, ce - c.fadeOut].sort((a, b) => a - b))
          if (k > s && k < e) gain.gain.linearRampToValueAtTime(Math.max(0, level(k)), at + (k - from));
        gain.gain.linearRampToValueAtTime(Math.max(0, level(e)), at + (e - from));
        source.connect(gain).connect(graph.track(track.id).input);
        source.start(at + (s - from), c.offset + (s - cs), e - s);
        if (into) {
          into.add(source);
          source.onended = () => { into.delete(source); gain.disconnect(); };
        }
      }
    }
  }
}

export class Engine {
  constructor(getSong, buffers) {
    this.getSong = getSong; this.buffers = buffers;
    this.sources = new Set();
    this.playing = false; this.recording = false; this.pos = 0;
    this.offsetMs = 0; this.monitoring = false; this.armedId = null;
    this.master = { peaks: [0, 0], hardest: 1, momentary: -100, shortTerm: -100, integrated: -100 };
  }

  async init() {
    const ctx = new AudioContext({ latencyHint: 'interactive' });
    this.ctx = ctx;
    await ctx.audioWorklet.addModule(new URL('./worklets.js', import.meta.url));
    this.graph = new Graph(ctx, true);
    this.limiterNode = new AudioWorkletNode(ctx, 'kd-master', { outputChannelCount: [2], channelCount: 2, channelCountMode: 'explicit' });
    this.limiterNode.port.onmessage = e => {
      const m = e.data;
      this.master = { ...m, peaks: [Math.max(m.peaks[0], this.master.peaks[0]), Math.max(m.peaks[1], this.master.peaks[1])] };
    };
    this.graph.masterFader.connect(this.limiterNode).connect(ctx.destination);
    this.apply();
  }

  // Browsers only let sound start from a tap or key press.
  wake() { if (this.ctx.state !== 'running') return this.ctx.resume(); }

  apply() {
    const song = this.getSong();
    this.graph.apply(song);
    this.limiterNode.port.postMessage({ ceiling: dbToGain(song.master.ceilingDb), releaseMs: song.master.releaseMs, enabled: song.master.limiter });
    this.routeMonitor();
  }

  resetLoudness() { this.limiterNode.port.postMessage('reset'); }

  // ---------------------------------------------------------------- transport
  loopRange() {
    const { loop, range } = this.getSong();
    return loop && range[1] - range[0] >= 0.5 ? range : null;
  }

  async play({ countIn = false } = {}) {
    if (this.playing) return;
    await this.wake();
    if (this.playing) return;    // pressed twice while the browser was waking the sound up
    const song = this.getSong(), ctx = this.ctx, beat = 60 / song.bpm;
    const from = this.pos, lead = countIn ? beat * 4 : 0;
    const t0 = ctx.currentTime + 0.08 + lead;
    const loop = this.loopRange();
    this.loop = loop && from < loop[1] ? [...loop] : null;
    this.t0 = t0; this.from = from; this.playing = true;
    schedule(this.graph, song, this.buffers, from, t0, this.loop ? this.loop[1] : Infinity, this.hole, this.sources);
    this.nextLoopAt = this.loop ? t0 + (this.loop[1] - from) : Infinity;
    this.click = { pos: Math.ceil(from / beat - 1e-6) * beat, from, at: t0, end: this.loop ? this.loop[1] : Infinity };
    if (countIn) for (let i = 0; i < 4; ++i) this.tick_(t0 - lead + i * beat, i === 0);
    this.timer = setInterval(() => this.schedule(), 25);
    this.schedule();
  }

  schedule() {
    const song = this.getSong(), horizon = this.ctx.currentTime + LOOKAHEAD, beat = 60 / song.bpm;
    if (this.loop) {
      const [a, b] = this.loop;
      while (this.nextLoopAt < horizon) {
        schedule(this.graph, song, this.buffers, a, this.nextLoopAt, b, this.hole, this.sources);
        this.nextLoopAt += b - a;
      }
    }
    const c = this.click;
    for (;;) {
      if (c.pos >= c.end - 1e-6) {
        // A short loop at a slow tempo may hold no beat at all, so stop at the horizon here too.
        if (c.at + (c.end - c.from) >= horizon) break;
        c.at += c.end - c.from;
        c.from = this.loop[0]; c.end = this.loop[1];
        c.pos = Math.ceil(c.from / beat - 1e-6) * beat;
        continue;
      }
      const when = c.at + (c.pos - c.from);
      if (when >= horizon) break;
      if (song.click && when >= this.ctx.currentTime) this.tick_(when, Math.round(c.pos / beat) % 4 === 0);
      c.pos += beat;
    }
  }

  tick_(when, accent) {
    const ctx = this.ctx, osc = ctx.createOscillator(), gain = ctx.createGain();
    osc.frequency.value = accent ? 1600 : 1100;
    gain.gain.setValueAtTime(accent ? 0.35 : 0.22, when);
    gain.gain.exponentialRampToValueAtTime(0.001, when + 0.05);
    osc.connect(gain).connect(ctx.destination);
    osc.start(when); osc.stop(when + 0.06);
    this.sources.add(osc);
    osc.onended = () => this.sources.delete(osc);
  }

  position() {
    if (!this.playing) return this.pos;
    const t = this.ctx.currentTime - this.t0;
    if (t < 0) return this.from;
    let p = this.from + t;
    if (this.loop && p >= this.loop[1]) p = this.loop[0] + (p - this.loop[1]) % (this.loop[1] - this.loop[0]);
    return p;
  }

  halt() {
    clearInterval(this.timer);
    for (const s of this.sources) { s.onended = null; try { s.stop(); } catch { /* not started */ } s.disconnect(); }
    this.sources.clear();
    this.playing = false;
  }

  stop() {
    if (!this.playing) return;
    this.pos = this.position();
    this.halt();
  }

  seek(t) {
    if (this.recording) return;
    const was = this.playing;
    if (was) this.halt();
    this.pos = Math.max(0, t);
    if (was) this.play();
  }

  // After an edit while playing, pick up the new clips from the same spot.
  refresh() {
    if (this.playing && !this.recording) this.seek(this.position());
  }

  // ---------------------------------------------------------------- mic and recording
  async openMic(deviceId) {
    if (this.stream && (!deviceId || deviceId === this.deviceId)) return;
    if (!navigator.mediaDevices?.getUserMedia) throw new Error('This browser cannot record here. Open the page over https in Chrome or Safari.');
    const stream = await navigator.mediaDevices.getUserMedia({
      audio: { echoCancellation: false, noiseSuppression: false, autoGainControl: false, channelCount: 1,
               ...(deviceId ? { deviceId: { exact: deviceId } } : {}) },
    });
    this.closeMic();
    const ctx = this.ctx;
    this.stream = stream;
    this.deviceId = stream.getAudioTracks()[0].getSettings().deviceId;
    this.micSource = ctx.createMediaStreamSource(stream);
    this.capture = new AudioWorkletNode(ctx, 'kd-capture', { channelCount: 1, channelCountMode: 'explicit' });
    const sink = ctx.createGain(); sink.gain.value = 0;
    this.micSource.connect(this.capture).connect(sink).connect(ctx.destination);
    this.monitorGain = ctx.createGain(); this.monitorGain.gain.value = 0;
    this.micSource.connect(this.monitorGain);
    this.capture.port.onmessage = e => {
      const m = e.data;
      if (m.firstFrame !== undefined) this.firstFrame = m.firstFrame;
      if (m.samples) this.chunks.push(m.samples);
      if (m.done) this.captureDone?.();
    };
    await this.wake();
    this.routeMonitor();
  }

  closeMic() {
    this.stream?.getTracks().forEach(t => t.stop());
    this.micSource?.disconnect(); this.capture?.disconnect(); this.monitorGain?.disconnect();
    this.stream = this.micSource = this.capture = this.monitorGain = null;
  }

  get micName() { return this.stream?.getAudioTracks()[0].label || ''; }

  routeMonitor() {
    if (!this.monitorGain) return;
    this.monitorGain.disconnect();
    if (!this.armedId) return;
    this.monitorGain.connect(this.graph.track(this.armedId).input);
    this.monitorGain.gain.value = this.monitoring ? 1 : 0;
  }

  get delaySeconds() {
    const output = this.ctx.outputLatency || this.ctx.baseLatency || 0;
    const input = this.stream?.getAudioTracks()[0].getSettings().latency || 0;
    return output + input;
  }

  async record() {
    if (this.recording || this.starting) return;
    this.starting = true;    // the mic permission prompt can sit open for a while
    try { await this.openMic(); await this.wake(); } finally { this.starting = false; }
    const song = this.getSong();
    this.pos = this.position();
    this.halt();
    if (this.loopRange() && this.pos >= song.range[1]) this.pos = song.range[0];
    this.chunks = []; this.firstFrame = null; this.recording = true;
    const punch = song.punch && song.range[1] > song.range[0] ? [...song.range] : null;
    this.punch = punch;
    this.hole = { track: this.armedId, from: punch ? punch[0] : 0, to: punch ? punch[1] : Infinity };
    this.capture.port.postMessage('start');
    await this.play({ countIn: song.countIn });
  }

  // Returns the audio and where it belongs, or null if nothing usable was caught.
  async finishRecording() {
    if (!this.recording) return null;
    const songStarts = this.t0, from = this.from, loop = this.loop, punch = this.punch;
    this.pos = loop ? from : this.position();
    await new Promise(done => { this.captureDone = done; this.capture.port.postMessage('stop'); setTimeout(done, 500); });
    this.halt();
    this.recording = false; this.hole = null;
    const length = this.chunks.reduce((n, c) => n + c.length, 0);
    if (!length || this.firstFrame === null) return null;
    const samples = new Float32Array(length);
    let at = 0;
    for (const c of this.chunks) { samples.set(c, at); at += c.length; }
    this.chunks = [];
    const sr = this.ctx.sampleRate;
    const take = S.alignTake({ capturedFrom: this.firstFrame / sr, songStarts, from,
      latency: this.delaySeconds + this.offsetMs / 1000, captured: length / sr });
    if (!take) return null;
    let passes = loop ? S.loopPasses(take, loop[0], loop[1]) : [take];
    if (punch) passes = passes.map(p => S.punchWindow(p, punch[0], punch[1])).filter(Boolean);
    return passes.length ? { samples, sampleRate: sr, passes } : null;
  }

  // ---------------------------------------------------------------- levels and export
  peak(analyser) {
    if (!analyser) return 0;
    this.scope ||= new Float32Array(analyser.fftSize);
    analyser.getFloatTimeDomainData(this.scope);
    let p = 0;
    for (const x of this.scope) p = Math.max(p, Math.abs(x));
    return p;
  }

  takeMasterPeaks() {
    const p = this.master.peaks;
    this.master.peaks = [0, 0];
    return p;
  }

  async render({ what = 'mix', from = 0, to, sampleRate = 48000 }) {
    const song = structuredClone(this.getSong());
    for (const t of song.tracks) {
      t.solo = false;    // solo is for listening; muted tracks stay out
      if (what === 'instrumental' && t.kind !== 'beat') t.mute = true;
      if (what === 'acapella' && t.kind === 'beat') t.mute = true;
    }
    const wet = song.tracks.some(t => !t.mute && (t.sends.reverb > -40 || t.sends.delay > -40));
    const length = to - from + (wet ? 2 : 0);
    const off = new OfflineAudioContext(2, Math.ceil(length * sampleRate), sampleRate);
    const graph = new Graph(off, false);
    graph.apply(song);
    graph.masterFader.connect(off.destination);
    schedule(graph, song, this.buffers, from, 0, to, null, null);
    const out = await off.startRendering();
    const limiter = new Limiter(); limiter.prepare(sampleRate);
    const late = limiter.latencySamples;
    const [left, right] = [0, 1].map(c => { const a = new Float32Array(out.length + late); a.set(out.getChannelData(c)); return a; });
    limiter.process(left, right, left.length, dbToGain(song.master.ceilingDb), song.master.releaseMs, song.master.limiter);
    return [left.subarray(late), right.subarray(late)];
  }
}
