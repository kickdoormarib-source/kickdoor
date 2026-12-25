// Every plug-in in the browser studio: its controls, and how it sounds.
// Kick Tune and Pitch shift also work on the whole take first (see stack() in dsp.js).
(function (root) {
  'use strict';
  const num = (k, label, min, max, step, def, unit = '', log = false) => ({ k, label, min, max, step, def, unit, log });
  const pick = (k, label, options, def) => ({ k, label, options, def });
  const db = v => Math.pow(10, v / 20);
  const NOTE_LABELS = ['1/2', '1/4 dotted', '1/4', '1/8 dotted', '1/4 triplet', '1/8', '1/8 triplet', '1/16'];
  const NOTE_BEATS = [2, 1.5, 1, 0.75, 2 / 3, 0.5, 1 / 3, 0.25];

  const set = (node, values) => { for (const [k, v] of Object.entries(values)) { if (node[k] instanceof AudioParam) node[k].value = v; else node[k] = v; } return node; };
  const gain = (c, v) => set(c.createGain(), { gain: v });
  const filter = (c, type, frequency, extra = {}) => set(c.createBiquadFilter(), { type, frequency: Math.min(frequency, c.sampleRate / 2 - 100), ...extra });
  const chain = (input, ...nodes) => nodes.reduce((tail, node) => { tail.connect(node); return node; }, input);
  const comp = (c, threshold, ratio, attack, release, knee = 6) => set(c.createDynamicsCompressor(), { threshold, ratio, attack, release, knee });
  const shaper = (c, curve) => { const n = c.createWaveShaper(); n.curve = Float32Array.from({ length: 1025 }, (_, i) => curve(i / 512 - 1)); return n; };

  // Stereo width of an effect return: 0 is mono, 1 is as it came.
  function widen(c, input, width) {
    const split = c.createChannelSplitter(2), join = c.createChannelMerger(2);
    input.connect(split);
    const same = (1 + width) / 2, other = (1 - width) / 2;
    [[0, 0, same], [1, 0, other], [1, 1, same], [0, 1, other]].forEach(([from, to, v]) => { const g = gain(c, v); split.connect(g, from); g.connect(join, 0, to); });
    return join;
  }

  // Room, plate and hall made from shaped noise, with a few early reflections.
  function impulse(c, { mode, decay, size, distance, early }) {
    const rate = c.sampleRate, n = Math.floor(rate * Math.min(8, decay) + rate * 0.05), out = c.createBuffer(2, n, rate);
    const build = [0.002, 0.012, 0.045][mode], soften = [0.05, 0.35, 0.55][mode];
    let seed = 7 + mode;
    const random = () => (seed = (seed * 16807) % 2147483647) / 2147483647 * 2 - 1;
    for (let ch = 0; ch < 2; ch++) {
      const d = out.getChannelData(ch);
      let last = 0;
      for (let i = 0; i < n; i++) {
        const t = i / rate;
        last = random() * (1 - soften) + last * soften;
        d[i] = last * Math.exp(-6.9 * t / decay) * Math.min(1, t / build) * (0.35 + 0.65 * distance / 100);
      }
      const level = db(early) * (1.3 - distance / 100);
      [7, 11, 17, 23, 31, 41].forEach((ms, i) => {
        const at = Math.floor(rate * (ms + ch * 1.7 * (i % 3)) * (size / 100) * (mode === 0 ? 0.5 : mode === 1 ? 1 : 1.8) / 1000);
        if (at < n) d[at] += level * (i % 2 ? -1 : 1) * (1 - i * 0.12);
      });
    }
    return out;
  }

  // A wet signal that can duck under the voice. `ducks` is filled in for the player to automate.
  const ducking = (c, input, amount, releaseMs, ducks) => {
    if (amount <= 0) return input;
    const g = gain(c, 1);
    input.connect(g);
    ducks.push({ node: g, db: amount, release: releaseMs / 1000 });
    return g;
  };

  const PLUGINS = {
    kicktune: {
      name: 'Kick Tune', group: 'Kick', art: '../christmas/t-tune.svg', note: 'Tunes to the song key at the top.',
      controls: [
        num('speed', 'Speed', 0, 200, 1, 10, 'ms'), num('amount', 'Amount', 0, 100, 1, 100, '%'), num('humanize', 'Humanize', 0, 100, 1, 0, '%'),
        pick('stabilizer', 'Note stabilizer', ['None', 'Short', 'Mid', 'Long'], 1), num('mix', 'Mix', 0, 100, 1, 100, '%'),
        num('reference', 'Pitch reference', 415, 466, 0.5, 440, 'Hz'), num('cleanAmount', 'Noise cut', 0, 24, 0.5, 0, 'dB'),
        num('compThresh', 'Comp threshold', -60, 0, 1, -18, 'dB'), num('compGain', 'Comp gain', -12, 12, 0.5, 0, 'dB'),
        num('squeeze', 'Squeeze', 0, 36, 1, 0, 'dB'), num('gate', 'Gate', -80, -20, 1, -80, 'dB'), num('vocalLevel', 'Vocal level', -36, 0, 0.5, 0, 'dB'),
        num('doubler', 'Doubler level', 0, 100, 1, 0, '%'), num('width', 'Doubler width', 0, 100, 1, 70, '%')
      ],
      build(c, p, song, input) {
        let tail = input;
        if (p.compThresh < 0) tail = chain(tail, comp(c, p.compThresh, 4, 0.016, 0.16), gain(c, db(p.compGain)));
        if (p.squeeze > 0) tail = chain(tail, comp(c, -p.squeeze, 8, 0.005, 0.12, 12), gain(c, db(p.squeeze * 0.25)));
        return chain(tail, gain(c, db(p.vocalLevel)));
      }
    },

    kickdelay: {
      name: 'Kick Delay', group: 'Kick', art: '../christmas/t-delay.svg', note: 'Echo times follow the song BPM.',
      controls: [
        pick('flavor', 'Flavor', ['Clean', 'Tape', 'Dark', 'Crush', 'Radio'], 1), pick('noteL', 'Note L', NOTE_LABELS, 2), pick('noteR', 'Note R', NOTE_LABELS, 3),
        pick('mode', 'Stereo mode', ['Mono', 'Stereo', 'Ping-pong'], 2), num('repeats', 'Repeats', 0, 95, 1, 28, '%'),
        num('lowCut', 'Low cut', 20, 2000, 1, 250, 'Hz', true), num('highCut', 'High cut', 500, 20000, 10, 4500, 'Hz', true),
        num('duck', 'Duck', 0, 24, 0.5, 8, 'dB'), num('duckRelease', 'Duck release', 30, 1000, 5, 220, 'ms'),
        num('mix', 'Mix', 0, 100, 1, 18, '%'), num('drive', 'Drive', 0, 100, 1, 15, '%'), num('wobble', 'Wobble', 0, 100, 1, 10, '%'),
        num('width', 'Width', 0, 100, 1, 70, '%'), num('output', 'Output', -18, 18, 0.5, 0, 'dB')
      ],
      tail: 3,
      build(c, p, song, input, ducks) {
        const out = gain(c, db(p.output)), send = gain(c, 1), back = gain(c, 1);
        input.connect(out);
        input.connect(send);
        const flavor = ['Clean', 'Tape', 'Dark', 'Crush', 'Radio'][p.flavor];
        const low = flavor === 'Radio' ? Math.max(p.lowCut, 500) : p.lowCut;
        const high = flavor === 'Radio' ? Math.min(p.highCut, 3000) : flavor === 'Dark' ? Math.min(p.highCut, 2200) : p.highCut;
        const drive = 1 + p.drive / 100 * (flavor === 'Clean' ? 1 : 4);
        const line = (note, to) => {
          const delay = set(c.createDelay(4), { delayTime: Math.min(3.9, NOTE_BEATS[note] * 60 / song.bpm) });
          const colour = [filter(c, 'highpass', low), filter(c, 'lowpass', high),
            shaper(c, flavor === 'Crush' ? x => Math.round(x * 12) / 12 : x => Math.tanh(x * drive) / Math.tanh(drive))];
          const end = chain(delay, ...colour);
          if (p.wobble > 0) {
            const lfo = set(c.createOscillator(), { frequency: flavor === 'Tape' ? 0.7 : 1.3 }), depth = gain(c, p.wobble / 100 * 0.004);
            lfo.connect(depth);
            depth.connect(delay.delayTime);
            lfo.start(0);
          }
          const pan = set(c.createStereoPanner(), { pan: to * p.width / 100 });
          end.connect(pan);
          pan.connect(back);
          return { delay, end };
        };
        const fb = p.repeats / 100;
        if (p.mode === 0) {
          const one = line(p.noteL, 0);
          send.connect(one.delay);
          chain(one.end, gain(c, fb), one.delay);
        } else if (p.mode === 1) {
          for (const [note, side] of [[p.noteL, -1], [p.noteR, 1]]) {
            const one = line(note, side);
            send.connect(one.delay);
            chain(one.end, gain(c, fb), one.delay);
          }
        } else {
          const left = line(p.noteL, -1), right = line(p.noteR, 1);
          send.connect(left.delay);
          chain(left.end, gain(c, fb), right.delay);
          chain(right.end, gain(c, fb), left.delay);
        }
        chain(ducking(c, back, p.duck, p.duckRelease, ducks), gain(c, p.mix / 100 * 2), out);
        return out;
      }
    },

    kickverb: {
      name: 'Kick Verb', group: 'Kick', art: '../christmas/t-verb.svg', note: 'Stays out of the way of your words.',
      controls: [
        pick('mode', 'Mode', ['Plate', 'Room', 'Hall'], 0), num('decay', 'Decay', 0.2, 8, 0.05, 1.2, 's'), num('preDelay', 'Pre-delay', 0, 250, 1, 40, 'ms'),
        num('distance', 'Near-Far', 0, 100, 1, 20, '%'), num('size', 'Size', 50, 150, 1, 100, '%'), num('early', 'Early', -30, 6, 0.5, -8, 'dB'),
        num('lowCut', 'Low cut', 20, 1000, 1, 250, 'Hz', true), num('highCut', 'High cut', 1000, 20000, 10, 9000, 'Hz', true),
        num('duck', 'Duck', 0, 18, 0.5, 5, 'dB'), num('duckRelease', 'Duck release', 50, 1000, 5, 220, 'ms'),
        num('width', 'Width', 0, 150, 1, 100, '%'), num('mix', 'Mix', -40, 0, 0.5, -16, 'dB'), num('output', 'Output', -18, 18, 0.5, 0, 'dB')
      ],
      tail: 4,
      build(c, p, song, input, ducks) {
        const out = gain(c, db(p.output)), verb = c.createConvolver();
        input.connect(out);
        verb.buffer = impulse(c, p);
        const wet = chain(input, set(c.createDelay(0.5), { delayTime: p.preDelay / 1000 }), filter(c, 'highpass', p.lowCut), filter(c, 'lowpass', p.highCut), verb);
        const wide = widen(c, ducking(c, wet, p.duck, p.duckRelease, ducks), p.width / 100);
        chain(wide, gain(c, p.mix <= -40 ? 0 : db(p.mix) * 2), out);
        return out;
      }
    },

    eq: {
      name: 'EQ', group: 'Stock',
      controls: [
        num('lowCut', 'Low cut', 20, 400, 1, 90, 'Hz', true), num('low', 'Low', -15, 15, 0.5, 0, 'dB'),
        num('mid', 'Mid', -15, 15, 0.5, 0, 'dB'), num('midFreq', 'Mid frequency', 200, 8000, 10, 1000, 'Hz', true),
        num('high', 'High', -15, 15, 0.5, 0, 'dB')
      ],
      build: (c, p, song, input) => chain(input, filter(c, 'highpass', p.lowCut), filter(c, 'lowshelf', 160, { gain: p.low }),
        filter(c, 'peaking', p.midFreq, { gain: p.mid, Q: 0.9 }), filter(c, 'highshelf', 6500, { gain: p.high }))
    },

    compressor: {
      name: 'Compressor', group: 'Stock',
      controls: [
        num('threshold', 'Threshold', -60, 0, 1, -22, 'dB'), num('ratio', 'Ratio', 1, 20, 0.5, 3.5, ':1'),
        num('attack', 'Attack', 1, 100, 1, 10, 'ms'), num('release', 'Release', 20, 800, 5, 160, 'ms'), num('gain', 'Gain', 0, 18, 0.5, 2, 'dB')
      ],
      build: (c, p, song, input) => chain(input, comp(c, p.threshold, p.ratio, p.attack / 1000, p.release / 1000), gain(c, db(p.gain)))
    },

    reverb: {
      name: 'Reverb', group: 'Stock',
      controls: [
        num('size', 'Room size', 0, 100, 1, 40, '%'), num('damping', 'Damping', 0, 100, 1, 50, '%'), num('wet', 'Wet', 0, 100, 1, 20, '%'),
        num('dry', 'Dry', 0, 100, 1, 100, '%'), num('width', 'Width', 0, 100, 1, 100, '%')
      ],
      tail: 4,
      build(c, p, song, input) {
        const out = gain(c, 1), verb = c.createConvolver();
        chain(input, gain(c, p.dry / 100), out);
        verb.buffer = impulse(c, { mode: 1, decay: 0.3 + p.size / 100 * 4.5, size: 60 + p.size, distance: 60, early: -10 });
        const wet = chain(input, verb, filter(c, 'lowpass', 16000 - p.damping * 130));
        chain(widen(c, wet, p.width / 100), gain(c, p.wet / 100), out);
        return out;
      }
    },

    delay: {
      name: 'Delay', group: 'Stock',
      controls: [num('time', 'Time', 1, 1000, 1, 250, 'ms'), num('feedback', 'Feedback', -30, 0, 0.5, -9, 'dB'), num('mix', 'Mix', 0, 100, 1, 25, '%')],
      tail: 3,
      build(c, p, song, input) {
        const out = gain(c, 1), delay = set(c.createDelay(2), { delayTime: p.time / 1000 });
        chain(input, gain(c, 1 - p.mix / 200), out);
        input.connect(delay);
        chain(delay, gain(c, Math.min(0.95, db(p.feedback))), delay);
        chain(delay, gain(c, p.mix / 100), out);
        return out;
      }
    },

    pitch: {
      name: 'Pitch shift', group: 'Stock',
      controls: [num('semitones', 'Semitones', -12, 12, 1, 0, 'st')],
      build: (c, p, song, input) => input
    },

    lowpass: {
      name: 'Low-pass filter', group: 'Stock',
      controls: [pick('mode', 'Type', ['Low-pass', 'High-pass'], 0), num('frequency', 'Frequency', 40, 20000, 10, 4000, 'Hz', true), num('resonance', 'Resonance', 0, 12, 0.5, 0, 'dB')],
      build: (c, p, song, input) => chain(input, filter(c, p.mode ? 'highpass' : 'lowpass', p.frequency, { Q: p.resonance }))
    }
  };

  const defaults = type => Object.fromEntries(PLUGINS[type].controls.map(x => [x.k, x.def]));
  const make = (type, over = {}) => ({ id: Math.random().toString(36).slice(2, 9), type, on: true, p: { ...defaults(type), ...over } });

  root.KDP = { PLUGINS, defaults, make };
})(window);
