// Audio-thread code: catching the mic, and the master limiter with its loudness meter.
import { Limiter, LoudnessMeter } from './dsp.js';

class Capture extends AudioWorkletProcessor {
  constructor() {
    super();
    this.on = false;
    this.buffer = new Float32Array(4096);
    this.filled = 0;
    this.started = false;
    this.port.onmessage = e => {
      if (e.data === 'start') { this.on = true; this.filled = 0; this.started = false; }
      else { this.flush(); this.on = false; this.port.postMessage({ done: true }); }
    };
  }
  flush() {
    if (this.filled) this.port.postMessage({ samples: this.buffer.slice(0, this.filled) });
    this.filled = 0;
  }
  process(inputs) {
    if (!this.on) return true;
    const input = inputs[0][0];
    if (!this.started) { this.started = true; this.port.postMessage({ firstFrame: currentFrame }); }
    const n = input ? input.length : 128;
    if (this.filled + n > this.buffer.length) this.flush();
    if (input) this.buffer.set(input, this.filled); else this.buffer.fill(0, this.filled, this.filled + n);
    this.filled += n;
    return true;
  }
}

class Master extends AudioWorkletProcessor {
  constructor() {
    super();
    this.limiter = new Limiter(); this.limiter.prepare(sampleRate);
    this.meter = new LoudnessMeter(); this.meter.prepare(sampleRate);
    this.settings = { ceiling: 0.89, releaseMs: 100, enabled: true };
    this.hardest = 1; this.peaks = [0, 0]; this.since = 0;
    this.port.onmessage = e => {
      if (e.data === 'reset') this.meter.prepare(sampleRate);
      else Object.assign(this.settings, e.data);
    };
  }
  process(inputs, outputs) {
    const [left, right] = outputs[0];
    const input = inputs[0];
    if (input[0]) { left.set(input[0]); right.set(input[1] || input[0]); }
    const { ceiling, releaseMs, enabled } = this.settings;
    this.hardest = Math.min(this.hardest, this.limiter.process(left, right, left.length, ceiling, releaseMs, enabled));
    this.meter.process(left, right, left.length);
    for (let i = 0; i < left.length; ++i) {
      this.peaks[0] = Math.max(this.peaks[0], Math.abs(left[i]));
      this.peaks[1] = Math.max(this.peaks[1], Math.abs(right[i]));
    }
    this.since += left.length;
    if (this.since >= sampleRate / 20) {
      const { momentary, shortTerm, integrated } = this.meter;
      this.port.postMessage({ hardest: this.hardest, peaks: this.peaks, momentary, shortTerm, integrated });
      this.hardest = 1; this.peaks = [0, 0]; this.since = 0;
    }
    return true;
  }
}

registerProcessor('kd-capture', Capture);
registerProcessor('kd-master', Master);
