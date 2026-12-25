// Kick Door Studio in the browser: load a beat, stack vocal takes, tune, mix, download.
// Everything stays on this device; nothing is uploaded.
(() => {
  'use strict';
  const $ = s => document.querySelector(s);
  const clamp = (v, a, b) => Math.min(b, Math.max(a, v));
  const uid = () => Date.now().toString(36) + Math.random().toString(36).slice(2, 7);

  const state = { bpm: 140, tonic: 0, mode: 'minor', sync: 0, click: false, countIn: true, tracks: [], selected: null };
  let ctx = null, mic = null, micSource = null, recorder = null, monitorGain = null, analyser = null;
  let playing = null;          // { from, t0, nodes, sources, clickTimer }
  let recording = null;        // { track, from, chunks, done }
  let head = 0;                // song position in seconds
  let busy = false;

  const say = text => { $('#hint').textContent = text; };

  // ---------------------------------------------------------------- slow work, off the page
  const worker = new Worker('dsp.js');
  const jobs = new Map();
  worker.onmessage = ({ data }) => { const done = jobs.get(data.id); jobs.delete(data.id); done && done(data); };
  const job = (message, transfer) => new Promise(resolve => {
    const id = uid();
    jobs.set(id, resolve);
    worker.postMessage({ ...message, id }, transfer);
  });

  // ---------------------------------------------------------------- saving on this device
  const db = new Promise((resolve, reject) => {
    const open = indexedDB.open('kick-door-studio', 1);
    open.onupgradeneeded = () => { open.result.createObjectStore('project'); open.result.createObjectStore('audio'); };
    open.onsuccess = () => resolve(open.result);
    open.onerror = () => reject(open.error);
  });
  const store = async (name, mode, run) => {
    const t = (await db).transaction(name, mode);
    const request = run(t.objectStore(name));
    return new Promise((resolve, reject) => { t.oncomplete = () => resolve(request && request.result); t.onerror = () => reject(t.error); });
  };
  let saveTimer = 0;
  function save() {
    clearTimeout(saveTimer);
    saveTimer = setTimeout(() => {
      const { bpm, tonic, mode, sync, click, countIn, selected } = state;
      const tracks = state.tracks.map(t => ({ ...t, clips: t.clips.map(c => ({ id: c.id, start: c.start, rate: c.rate })) }));
      store('project', 'readwrite', s => s.put({ bpm, tonic, mode, sync, click, countIn, selected, tracks }, 'current'))
        .catch(() => say('Could not save on this device. Download your song to keep it.'));
    }, 500);
  }
  const saveAudio = clip => store('audio', 'readwrite', s => s.put(clip.channels, clip.id))
    .catch(() => say('This device is out of room to save takes. Download your song to keep it.'));

  async function restore() {
    try {
      const saved = await store('project', 'readonly', s => s.get('current'));
      if (!saved) return;
      for (const t of saved.tracks) {
        const clips = [];
        for (const c of t.clips) {
          const channels = await store('audio', 'readonly', s => s.get(c.id));
          if (channels) clips.push({ ...c, channels });
        }
        t.clips = clips;
      }
      for (const t of saved.tracks) t.plugins = (t.plugins || []).filter(x => KDP.PLUGINS[x.type]);
      Object.assign(state, saved);
      say('Welcome back. Your last song is still here.');
    } catch (e) { say('Saving is off in this browser, so download your song before you leave.'); }
  }

  // ---------------------------------------------------------------- tracks
  const newTrack = (kind, name) => ({
    id: uid(), kind, name, vol: kind === 'beat' ? 0.75 : 1, pan: 0, mute: false, solo: false,
    plugins: kind === 'beat' ? [] : [KDP.make('eq'), KDP.make('compressor')],
    clips: []
  });
  const addVocal = () => {
    const track = newTrack('vocal', 'Vocal ' + (state.tracks.filter(t => t.kind === 'vocal').length + 1));
    state.tracks.push(track);
    state.selected = track.id;
    return track;
  };
  const length = clip => clip.channels[0].length / clip.rate;
  const songEnd = () => state.tracks.reduce((m, t) => t.clips.reduce((n, c) => Math.max(n, c.start + length(c)), m), 0);
  const span = () => Math.max(30, songEnd() + 4, recording ? head + 8 : 0);
  const audible = () => {
    const solo = state.tracks.some(t => t.solo);
    return state.tracks.filter(t => solo ? t.solo : !t.mute);
  };

  // ---------------------------------------------------------------- Kick Tune and pitch shift (worked out ahead of time)
  const stagesFor = t => t.plugins.filter(x => x.on && (x.type === 'kicktune' || x.type === 'pitch')).map(({ type, p }) => ({ type, p: { ...p } }));
  const renderKey = t => JSON.stringify([stagesFor(t), state.tonic, state.mode]);
  const rendering = new Map();
  function renderClip(clip, track) {
    const key = renderKey(track), waitingFor = clip.id + key;
    if (!rendering.has(waitingFor)) {
      const channels = clip.channels.map(c => c.slice());
      rendering.set(waitingFor, job({ job: 'stack', channels, rate: clip.rate, stages: stagesFor(track), song: { tonic: state.tonic, mode: state.mode } }, channels.map(c => c.buffer))
        .then(result => { clip.rendered = result.channels; clip.renderedKey = key; rendering.delete(waitingFor); }));
    }
    return rendering.get(waitingFor);
  }
  async function ensureRendered() {
    const waits = [];
    for (const t of state.tracks) if (stagesFor(t).length) for (const c of t.clips) if (c.renderedKey !== renderKey(t)) waits.push(renderClip(c, t));
    if (waits.length) { say('Tuning your take…'); await Promise.all(waits); say('Ready.'); }
  }

  // ---------------------------------------------------------------- the mix (used for playback and download)
  function buildMix(c) {
    const master = c.createDynamicsCompressor();
    Object.entries({ threshold: -3, knee: 0, ratio: 20, attack: 0.003, release: 0.25 }).forEach(([k, v]) => { master[k].value = v; });
    master.connect(c.destination);

    const nodes = new Map();
    const heard = new Set(audible());
    for (const t of state.tracks) {
      const input = c.createGain(), ducks = [];
      let tail = input;
      for (const x of t.plugins) if (x.on) tail = KDP.PLUGINS[x.type].build(c, x.p, state, tail, ducks);
      const pan = c.createStereoPanner(), gain = c.createGain();
      pan.pan.value = t.pan;
      gain.gain.value = heard.has(t) ? t.vol : 0;
      tail.connect(pan);
      pan.connect(gain);
      gain.connect(master);
      nodes.set(t.id, { input, pan, gain, ducks });
    }
    return nodes;
  }

  // Echo and reverb step back while there is voice on the track.
  function scheduleDucks(nodes, from, at) {
    const step = 0.01, end = songEnd() + 4;
    for (const t of state.tracks) {
      const { ducks } = nodes.get(t.id);
      if (!ducks.length || end - from < 0.1) continue;
      const levels = new Float32Array(Math.ceil((end - from) / step));
      for (const clip of t.clips) {
        const data = clip.channels[0];
        for (let i = 0; i < levels.length; i++) {
          const first = Math.floor((from + i * step - clip.start) * clip.rate);
          for (let k = Math.max(0, first), last = Math.min(data.length, first + step * clip.rate); k < last; k += 8) levels[i] = Math.max(levels[i], Math.abs(data[k]));
        }
      }
      for (const d of ducks) {
        const curve = KD.duckGains(levels, d.db, d.release, step);
        d.node.gain.setValueCurveAtTime(curve, at, curve.length * step);
      }
    }
  }

  function scheduleClips(c, nodes, from, at) {
    const sources = [];
    for (const t of state.tracks) for (const clip of t.clips) {
      const end = clip.start + length(clip);
      if (end <= from) continue;
      const channels = stagesFor(t).length && clip.renderedKey === renderKey(t) ? clip.rendered : clip.channels;
      const buffer = c.createBuffer(channels.length, channels[0].length, clip.rate);
      channels.forEach((data, i) => buffer.copyToChannel(data, i));
      const source = c.createBufferSource();
      source.buffer = buffer;
      source.connect(nodes.get(t.id).input);
      source.start(at + Math.max(0, clip.start - from), Math.max(0, from - clip.start));
      sources.push(source);
    }
    return sources;
  }

  function beep(at, accent) {
    const osc = ctx.createOscillator(), gain = ctx.createGain();
    osc.frequency.value = accent ? 1568 : 1046;
    gain.gain.setValueAtTime(0.35, at);
    gain.gain.exponentialRampToValueAtTime(0.001, at + 0.05);
    osc.connect(gain);
    gain.connect(ctx.destination);
    osc.start(at);
    osc.stop(at + 0.06);
  }

  function audio() {
    if (!ctx) ctx = new (window.AudioContext || window.webkitAudioContext)({ latencyHint: 'interactive' });
    if (ctx.state !== 'running') ctx.resume();
    return ctx;
  }

  // ---------------------------------------------------------------- transport
  async function play(countBeats = 0) {
    stopSound();
    audio();
    await ensureRendered();
    const nodes = buildMix(ctx);
    const beat = 60 / state.bpm, from = head, t0 = ctx.currentTime + 0.12 + countBeats * beat;
    for (let i = 0; i < countBeats; i++) beep(t0 - (countBeats - i) * beat, i === 0);
    const sources = scheduleClips(ctx, nodes, from, t0);
    scheduleDucks(nodes, from, t0);
    let next = Math.ceil(from / beat - 1e-6);
    const clickTimer = setInterval(() => {
      while (t0 + next * beat - from < ctx.currentTime + 0.2) {
        if (state.click) beep(Math.max(ctx.currentTime, t0 + next * beat - from), next % 4 === 0);
        next++;
      }
    }, 40);
    playing = { from, t0, nodes, sources, clickTimer };
    buttons();
  }

  function stopSound() {
    if (!playing) return;
    clearInterval(playing.clickTimer);
    playing.sources.forEach(s => { try { s.stop(); } catch (e) { /* already stopped */ } });
    playing.nodes.forEach(n => n.gain.disconnect());
    playing = null;
  }

  async function stop() {
    if (recording) await finishTake();
    else if (playing) head = Math.max(playing.from, playing.from + ctx.currentTime - playing.t0);
    stopSound();
    buttons();
    moveHead();
  }

  function seek(seconds) {
    if (recording) return;
    head = Math.max(0, seconds);
    if (playing) play(); else moveHead();
  }

  // ---------------------------------------------------------------- mic and recording
  async function micOn(deviceId) {
    if (!navigator.mediaDevices || !window.AudioWorkletNode) throw new Error('This browser cannot record. Try Chrome or Safari.');
    audio();
    const stream = await navigator.mediaDevices.getUserMedia({ audio: {
      echoCancellation: false, noiseSuppression: false, autoGainControl: false, channelCount: 1,
      ...(deviceId ? { deviceId: { exact: deviceId } } : {})
    } });
    if (!recorder) await ctx.audioWorklet.addModule('recorder-worklet.js');
    if (mic) mic.getTracks().forEach(t => t.stop());
    if (micSource) micSource.disconnect();
    mic = stream;
    micSource = ctx.createMediaStreamSource(mic);
    monitorGain = monitorGain || ctx.createGain();
    monitorGain.gain.value = $('#monitor').getAttribute('aria-pressed') === 'true' ? 1 : 0;
    analyser = analyser || ctx.createAnalyser();
    analyser.fftSize = 1024;
    if (!recorder) {
      recorder = new AudioWorkletNode(ctx, 'kd-recorder');
      const silent = ctx.createGain();
      silent.gain.value = 0;
      recorder.connect(silent);
      silent.connect(ctx.destination);
      recorder.port.onmessage = ({ data }) => {
        if (!recording) return;
        if (data.done) recording.done(); else recording.chunks.push(data);
      };
      monitorGain.connect(ctx.destination);
    }
    micSource.connect(recorder);
    micSource.connect(monitorGain);
    micSource.connect(analyser);
    const inputs = (await navigator.mediaDevices.enumerateDevices()).filter(d => d.kind === 'audioinput');
    const current = mic.getAudioTracks()[0].getSettings().deviceId;
    $('#devices').replaceChildren(...inputs.map((d, i) => new Option(d.label || 'Mic ' + (i + 1), d.deviceId, false, d.deviceId === current)));
    $('#devices').hidden = false;
    $('#micBtn').textContent = 'Mic is on';
    $('#micBtn').setAttribute('aria-pressed', 'true');
  }

  function micTrouble(error) {
    say(error.name === 'NotAllowedError' ? 'The mic is blocked. Allow it for this site in your browser settings, then try again.'
      : error.name === 'NotFoundError' ? 'No mic found. Plug one in and try again.'
      : error.message);
  }

  async function record() {
    if (recording) return stop();
    if (busy) return;
    busy = true;
    try {
      stopSound();
      if (!mic) await micOn();
      let track = state.tracks.find(t => t.id === state.selected);
      if (!track || track.kind !== 'vocal' || track.clips.length) track = state.tracks.find(t => t.kind === 'vocal' && !t.clips.length) || addVocal();
      state.selected = track.id;
      recording = { track, from: head, chunks: [], done: () => {} };
      draw();
      await play(state.countIn ? 4 : 0);
      recorder.port.postMessage('start');
      buttons();
      say(state.countIn ? 'Count-in… then go. Press stop when you are done.' : 'Recording. Press stop when you are done.');
    } catch (error) {
      recording = null;
      micTrouble(error);
      draw();
    } finally { busy = false; buttons(); }
  }

  // How late a take arrives: what you hear is late, and so is what the mic hands back.
  function delaySeconds() {
    const settings = mic.getAudioTracks()[0].getSettings();
    return (ctx.outputLatency || ctx.baseLatency || 0) + (settings.latency || 0.01) + state.sync / 1000;
  }

  async function finishTake() {
    const take = recording;
    const t0 = playing.t0;
    await new Promise(resolve => { take.done = resolve; recorder.port.postMessage('stop'); setTimeout(resolve, 500); });
    recording = null;
    head = take.from;
    if (!take.chunks.length) return say('Nothing came in from the mic. Check which mic is picked.');
    const first = take.chunks[0].frame, last = take.chunks[take.chunks.length - 1];
    const all = new Float32Array(last.frame - first + last.samples.length);
    take.chunks.forEach(c => all.set(c.samples, c.frame - first));
    let start = take.from + first / ctx.sampleRate - t0 - delaySeconds();
    const early = Math.max(0, Math.round((take.from - start) * ctx.sampleRate));   // the count-in
    const samples = all.slice(early);
    start = Math.max(start, take.from);
    if (samples.length < ctx.sampleRate * 0.2) return say('That take was too short to keep.');
    const clip = { id: uid(), start, rate: ctx.sampleRate, channels: [samples] };
    take.track.clips.push(clip);
    saveAudio(clip);
    save();
    draw();
    say('Got it. Press play to hear it. Drag the take to slide it, or record again for another layer.');
    ensureRendered();
  }

  // ---------------------------------------------------------------- beat, download, new song
  async function loadBeat(file) {
    if (recording) return;
    stopSound();
    audio();
    say('Loading the beat…');
    let decoded;
    try { decoded = await ctx.decodeAudioData(await file.arrayBuffer()); }
    catch (e) { return say('That file would not open. Try an MP3, WAV or M4A.'); }
    const channels = [];
    for (let i = 0; i < Math.min(2, decoded.numberOfChannels); i++) channels.push(decoded.getChannelData(i).slice());
    let beat = state.tracks.find(t => t.kind === 'beat');
    if (!beat) { beat = newTrack('beat', 'Beat'); state.tracks.unshift(beat); }
    beat.name = file.name.replace(/\.[^.]+$/, '').slice(0, 40);
    const clip = { id: uid(), start: 0, rate: decoded.sampleRate, channels };
    beat.clips = [clip];
    if (!state.tracks.some(t => t.kind === 'vocal')) addVocal();
    saveAudio(clip);
    head = 0;
    save();
    draw();
    say('Beat loaded. Listening for its key…');
    const mono = Float32Array.from(channels[0], (v, i) => (v + (channels[1] || channels[0])[i]) / 2);
    const { key } = await job({ job: 'key', samples: mono, rate: decoded.sampleRate }, [mono.buffer]);
    if (!key) return say('Beat loaded. Too short to hear a key, so pick one yourself.');
    state.tonic = key.tonic;
    state.mode = key.mode;
    controls();
    save();
    say(`Beat loaded. It sounds like ${KD.NOTES[key.tonic]} ${key.mode}. Put on headphones and press record.`);
  }

  async function download() {
    if (!songEnd()) return say('Load a beat or record something first.');
    await stop();
    await ensureRendered();
    say('Mixing your song…');
    const rate = ctx ? ctx.sampleRate : 48000;
    const tail = state.tracks.reduce((most, t) => t.plugins.reduce((m, x) => Math.max(m, x.on ? KDP.PLUGINS[x.type].tail || 0 : 0), most), 0.3);
    const offline = new OfflineAudioContext(2, Math.ceil((songEnd() + tail) * rate), rate);
    const nodes = buildMix(offline);
    scheduleClips(offline, nodes, 0, 0);
    scheduleDucks(nodes, 0, 0);
    const mixed = await offline.startRendering();
    const file = new Blob([KD.wav([mixed.getChannelData(0), mixed.getChannelData(1)], rate)], { type: 'audio/wav' });
    const link = document.createElement('a');
    link.href = URL.createObjectURL(file);
    link.download = 'kick-door-song.wav';
    document.body.append(link);
    link.click();
    link.remove();
    setTimeout(() => URL.revokeObjectURL(link.href), 60000);
    say('Downloaded: kick-door-song.wav');
  }

  async function newSong() {
    if (!confirm('Start a new song? This removes the beat and every take saved in this browser.')) return;
    await stop();
    state.tracks = [];
    head = 0;
    await store('audio', 'readwrite', s => s.clear()).catch(() => {});
    addVocal();
    save();
    draw();
    say('Fresh start. Load a beat, put on headphones, press record.');
  }

  // ---------------------------------------------------------------- screen
  const open = new Map();      // track id -> id of the plug-in whose controls are showing
  const applyChange = () => { save(); ensureRendered().then(refreshMix); };
  const el = (tag, props = {}, ...kids) => {
    const node = document.createElement(tag);
    for (const [k, v] of Object.entries(props)) { if (k in node && k !== 'list') node[k] = v; else node.setAttribute(k, v); }
    node.append(...kids.filter(Boolean));
    return node;
  };

  function refreshMix() {
    if (!playing || recording) return;
    head = Math.max(0, playing.from + ctx.currentTime - playing.t0);
    play();
  }

  function levels() {
    if (!playing) return;
    const heard = new Set(audible());
    for (const t of state.tracks) {
      const n = playing.nodes.get(t.id);
      if (n) { n.gain.gain.value = heard.has(t) ? t.vol : 0; n.pan.pan.value = t.pan; }
    }
  }

  function trackRow(t) {
    const toggle = (label, on, title, act) => el('button', { type: 'button', className: 'chip', textContent: label, title, ariaPressed: String(!!on), onclick: act });
    const slider = (label, min, max, step, value, act) => el('label', { className: 'slide' }, label,
      el('input', { type: 'range', min, max, step, value, oninput: e => { act(+e.target.value); save(); } }));
    const head_ = el('div', { className: 'thead' },
      el('div', { className: 'row' },
        el('input', { className: 'name', value: t.name, ariaLabel: 'Track name', onchange: e => { t.name = e.target.value; save(); } }),
        toggle('M', t.mute, 'Mute', () => { t.mute = !t.mute; save(); draw(); levels(); }),
        toggle('S', t.solo, 'Solo', () => { t.solo = !t.solo; save(); draw(); levels(); }),
        toggle('✕', false, 'Delete track', async () => {
          if (recording || (t.clips.length && !confirm(`Delete ${t.name} and its audio?`))) return;
          state.tracks = state.tracks.filter(x => x !== t);
          save(); draw(); refreshMix();
        })),
      el('div', { className: 'row' },
        slider('Vol', 0, 1.5, 0.01, t.vol, v => { t.vol = v; levels(); }),
        slider('Pan', -1, 1, 0.05, t.pan, v => { t.pan = v; levels(); })),
      el('div', { className: 'row fx' },
        ...t.plugins.map(x => el('button', {
          type: 'button', textContent: KDP.PLUGINS[x.type].name, title: 'Show its controls',
          className: 'chip insert' + (x.on ? '' : ' off') + (open.get(t.id) === x.id ? ' showing' : ''),
          onclick: () => { open.get(t.id) === x.id ? open.delete(t.id) : open.set(t.id, x.id); draw(); }
        })),
        addMenu(t)));
    const lane = el('div', { className: 'lane' }, el('canvas'), el('i', { className: 'ph' }));
    lane.onpointerdown = e => laneDown(e, t, lane);
    const showing = t.plugins.find(x => x.id === open.get(t.id));
    const row = el('article', { className: 'track' + (t.id === state.selected ? ' picked' : '') + (t.kind === 'beat' ? ' beat' : '') }, head_, lane, showing && panel(t, showing));
    row.dataset.id = t.id;
    head_.addEventListener('pointerdown', () => select(t));
    return row;
  }

  function addMenu(t) {
    const menu = el('select', { className: 'addfx', ariaLabel: 'Add a plug-in to ' + t.name }, new Option('+ Plug-in', ''));
    for (const [group, label] of [['Kick', 'Kick plug-ins'], ['Stock', 'Stock plug-ins']])
      menu.append(el('optgroup', { label }, ...Object.entries(KDP.PLUGINS).filter(([, d]) => d.group === group).map(([type, d]) => new Option(d.name, type))));
    menu.onchange = () => {
      if (!menu.value) return;
      const added = KDP.make(menu.value);
      t.plugins.push(added);
      open.set(t.id, added.id);
      draw();
      applyChange();
    };
    return menu;
  }

  // One slider or list for each control the plug-in has.
  function control(x, c) {
    if (c.options) {
      const list = el('select', {}, ...c.options.map((name, i) => new Option(name, i)));
      list.value = x.p[c.k];
      list.onchange = () => { x.p[c.k] = +list.value; applyChange(); };
      return el('label', { className: 'knob' }, el('span', { textContent: c.label }), list);
    }
    const toSlider = v => c.log ? Math.round(1000 * Math.log(v / c.min) / Math.log(c.max / c.min)) : v;
    const fromSlider = v => c.log ? Math.round(c.min * Math.pow(c.max / c.min, v / 1000) / c.step) * c.step : v;
    const show = el('output', { textContent: `${x.p[c.k]} ${c.unit}` });
    const slider = el('input', c.log ? { type: 'range', min: 0, max: 1000, step: 1 } : { type: 'range', min: c.min, max: c.max, step: c.step });
    slider.value = toSlider(x.p[c.k]);
    slider.oninput = () => { x.p[c.k] = fromSlider(+slider.value); show.textContent = `${x.p[c.k]} ${c.unit}`; };
    slider.onchange = applyChange;
    return el('label', { className: 'knob' }, el('span', { textContent: c.label }), slider, show);
  }

  function panel(t, x) {
    const d = KDP.PLUGINS[x.type];
    const button = (label, act, extra = '') => el('button', { type: 'button', textContent: label, className: 'chip ' + extra, onclick: act });
    const power = button(x.on ? 'On' : 'Off', () => { x.on = !x.on; draw(); applyChange(); });
    power.setAttribute('aria-pressed', String(x.on));
    return el('div', { className: 'panel' + (d.group === 'Kick' ? ' kick' : '') },
      el('div', { className: 'phead' },
        d.art ? el('img', { src: d.art, alt: d.name, className: 'art' }) : el('h2', { textContent: d.name }),
        el('p', { textContent: d.note || '' }),
        power,
        button('Reset', () => { x.p = KDP.defaults(x.type); draw(); applyChange(); }),
        button('Remove', () => { t.plugins = t.plugins.filter(y => y !== x); open.delete(t.id); draw(); applyChange(); }),
        button('Close', () => { open.delete(t.id); draw(); }),
        d.group === 'Kick' && el('img', { src: 'emblem.png', alt: '', className: 'seal' })),
      el('div', { className: 'knobs' }, ...d.controls.map(c => control(x, c))));
  }

  function select(t) {
    if (recording || state.selected === t.id) return;
    state.selected = t.id;
    document.querySelectorAll('.track').forEach(r => r.classList.toggle('picked', r.dataset.id === t.id));
    save();
  }

  // Tap the lane to move the playhead; drag a take to slide it.
  function laneDown(e, track, lane) {
    if (recording) return;
    select(track);
    const box = lane.getBoundingClientRect(), total = span();
    const timeAt = x => clamp((x - box.left) / box.width, 0, 1) * total;
    const at = timeAt(e.clientX);
    const clip = track.kind === 'vocal' && [...track.clips].reverse().find(c => at >= c.start && at <= c.start + length(c));
    const startX = e.clientX, was = clip && clip.start;
    let moved = false;
    lane.setPointerCapture(e.pointerId);
    lane.onpointermove = m => {
      if (!clip || (!moved && Math.abs(m.clientX - startX) < 5)) return;
      moved = true;
      clip.start = Math.max(0, was + (m.clientX - startX) / box.width * total);
      paint(track, lane);
    };
    lane.onpointerup = () => {
      lane.onpointermove = lane.onpointerup = null;
      if (moved) { save(); draw(); refreshMix(); } else seek(at);
    };
  }

  function paint(track, lane) {
    const canvas = lane.querySelector('canvas'), ratio = window.devicePixelRatio || 1;
    const w = Math.max(1, Math.round(lane.clientWidth * ratio)), h = Math.max(1, Math.round(lane.clientHeight * ratio));
    canvas.width = w;
    canvas.height = h;
    const g = canvas.getContext('2d'), total = span(), x = seconds => seconds / total * w;
    g.fillStyle = 'rgba(238,235,228,.07)';
    for (let bar = 0, step = 240 / state.bpm; bar < total; bar += step) g.fillRect(x(bar), 0, ratio, h);
    for (const clip of track.clips) {
      const left = x(clip.start), width = Math.max(2, x(length(clip))), data = clip.channels[0];
      g.fillStyle = track.kind === 'beat' ? 'rgba(238,235,228,.08)' : 'rgba(255,20,20,.16)';
      g.fillRect(left, 0, width, h);
      g.fillStyle = track.kind === 'beat' ? '#bdb8b0' : '#ff1414';
      const per = data.length / width;
      for (let px = 0; px < width; px += ratio) {
        let peak = 0;
        const from = Math.floor(px * per), to = Math.min(data.length, Math.floor((px + ratio) * per));
        for (let i = from; i < to; i += 8) peak = Math.max(peak, Math.abs(data[i]));
        const tall = Math.max(ratio, Math.min(1, peak * 1.6) * (h - 6 * ratio));
        g.fillRect(left + px, (h - tall) / 2, ratio, tall);
      }
    }
  }

  function draw() {
    $('#tracks').replaceChildren(...state.tracks.map(trackRow));
    paintAll();
    moveHead();
  }
  function paintAll() {
    document.querySelectorAll('.track').forEach(row => paint(state.tracks.find(t => t.id === row.dataset.id), row.querySelector('.lane')));
  }

  function moveHead() {
    const now = playing ? Math.max(playing.from, playing.from + ctx.currentTime - playing.t0) : head;
    const total = span(), left = clamp(now / total, 0, 1) * 100 + '%';
    document.querySelectorAll('.ph').forEach(p => { p.style.left = left; });
    $('#time').textContent = `${Math.floor(now / 60)}:${(now % 60).toFixed(1).padStart(4, '0')}`;
    if (recording) {
      const row = document.querySelector(`.track[data-id="${recording.track.id}"] .lane`);
      if (row) {
        let bar = row.querySelector('.live');
        if (!bar) { bar = el('i', { className: 'live' }); row.append(bar); }
        bar.style.left = recording.from / total * 100 + '%';
        bar.style.width = Math.max(0, now - recording.from) / total * 100 + '%';
      }
    }
    return now;
  }

  function buttons() {
    $('#play').textContent = playing ? '■ Stop' : '▶ Play';
    $('#rec').setAttribute('aria-pressed', String(!!recording));
    $('#rec').querySelector('span').textContent = recording ? 'Stop' : 'Record';
  }

  function controls() {
    $('#bpm').value = state.bpm;
    $('#tonic').value = state.tonic;
    $('#mode').value = state.mode;
    $('#sync').value = state.sync;
    $('#syncOut').textContent = state.sync + ' ms';
    $('#click').setAttribute('aria-pressed', String(state.click));
    $('#countin').setAttribute('aria-pressed', String(state.countIn));
  }

  let spanSeen = 0;
  function frame() {
    if (playing) {
      const now = moveHead();
      if (recording && Math.abs(span() - spanSeen) > 4) { spanSeen = span(); paintAll(); }
      if (!recording && now > songEnd() + 0.5 && songEnd()) { stopSound(); head = 0; buttons(); moveHead(); }
    }
    if (analyser && mic) {
      const wave = new Float32Array(analyser.fftSize);
      analyser.getFloatTimeDomainData(wave);
      let peak = 0;
      for (const v of wave) peak = Math.max(peak, Math.abs(v));
      $('#level').style.width = Math.min(100, peak * 130) + '%';
      $('#level').classList.toggle('hot', peak > 0.92);
    }
    requestAnimationFrame(frame);
  }

  // ---------------------------------------------------------------- wiring
  $('#tonic').replaceChildren(...KD.NOTES.map((n, i) => new Option(n, i)));
  $('#rec').onclick = () => record();
  $('#play').onclick = () => (playing ? stop() : play());
  $('#rtz').onclick = () => seek(0);
  $('#micBtn').onclick = () => micOn().then(() => say('Mic is on. Use headphones so the beat stays off your vocal.')).catch(micTrouble);
  $('#devices').onchange = e => micOn(e.target.value).catch(micTrouble);
  $('#monitor').onclick = e => {
    const on = e.currentTarget.getAttribute('aria-pressed') !== 'true';
    e.currentTarget.setAttribute('aria-pressed', String(on));
    if (monitorGain) monitorGain.gain.value = on ? 1 : 0;
    say(on ? 'You will hear yourself. Use headphones or it will squeal.' : 'Hear yourself is off.');
  };
  $('#beatFile').onchange = e => { if (e.target.files[0]) loadBeat(e.target.files[0]); e.target.value = ''; };
  $('#exportBtn').onclick = () => download().catch(e => say('The download failed: ' + e.message));
  $('#newBtn').onclick = () => newSong();
  $('#addTrack').onclick = () => { if (!recording) { addVocal(); save(); draw(); } };
  $('#bpm').onchange = e => { state.bpm = clamp(+e.target.value || 140, 50, 220); controls(); save(); paintAll(); refreshMix(); };
  let taps = [];
  $('#tap').onclick = () => {
    const now = performance.now();
    taps = taps.filter(t => now - t < 3000).concat(now).slice(-6);
    if (taps.length < 3) return;
    state.bpm = clamp(Math.round(60000 * (taps.length - 1) / (now - taps[0])), 50, 220);
    controls(); save(); paintAll();
  };
  $('#click').onclick = () => { state.click = !state.click; controls(); save(); };
  $('#countin').onclick = () => { state.countIn = !state.countIn; controls(); save(); };
  const newKey = () => { state.tonic = +$('#tonic').value; state.mode = $('#mode').value; applyChange(); };
  $('#tonic').onchange = newKey;
  $('#mode').onchange = newKey;
  $('#sync').oninput = e => { state.sync = +e.target.value; controls(); save(); };
  addEventListener('resize', paintAll);
  // A clicked button gives up focus, so Space stays play/stop; keyboard users keep theirs.
  addEventListener('click', e => { if (e.detail > 0) e.target.closest('button, label.btn')?.blur(); });
  $('#beatLabel').onkeydown = e => { if (e.key === 'Enter' || e.key === ' ') { e.preventDefault(); $('#beatFile').click(); } };
  addEventListener('keydown', e => {
    if (/^(INPUT|SELECT|TEXTAREA|BUTTON|LABEL|A)$/.test(e.target.tagName) || e.metaKey || e.ctrlKey) return;
    if (e.code === 'Space') { e.preventDefault(); playing ? stop() : play(); }
    else if (e.key === 'r') record();
    else if (e.key === 'Home') seek(0);
  });
  addEventListener('beforeunload', e => { if (recording) e.preventDefault(); });

  restore().then(() => {
    if (!state.tracks.length) addVocal();
    controls();
    draw();
    buttons();
    requestAnimationFrame(frame);
  });

  window.kdStudio = { state, loadBeat };     // for checking the page
})();
