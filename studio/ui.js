// The screens: transport, Tracks, Mixer and the pop-up cards.
import * as S from './song.js';
import { encodeWav, demoBeat } from './dsp.js';
import { Engine } from './engine.js';
import * as store from './store.js';

const $ = s => document.querySelector(s);
const el = (tag, props = {}, ...kids) => {
  const node = document.createElement(tag);
  for (const [k, v] of Object.entries(props))
    if (k in node && k !== 'list') node[k] = v; else node.setAttribute(k, v);
  node.append(...kids.filter(k => k !== null && k !== undefined));
  return node;
};
const button = (text, onclick, props = {}) => el('button', { type: 'button', textContent: text, onclick, ...props });
const clone = o => structuredClone(o);

const buffers = new Map(), peakCache = new Map(), history = new S.History();
let song = S.newSong();
const engine = new Engine(() => song, buffers);

const ui = { view: 'tracks', snap: true, follow: true, pps: 60, scroll: 0, selected: null, takesOpen: new Set() };
let meters = [], drawQueued = false, saveTimer = null, unsaved = false;

// ------------------------------------------------------------------ status and saving
function say(message, bad = false) {
  $('#status').textContent = message;
  $('#status').classList.toggle('bad', bad);
}
const hint = () => say(engine.monitoring ? 'Hear yourself is on. Keep your headphones in.'
  : 'Hear yourself is off so your speakers don’t howl. Plug in headphones, then turn it on.');

function save() {
  unsaved = true;
  $('#saveState').textContent = 'Saving…';
  $('#saveState').classList.add('busy');
  clearTimeout(saveTimer);
  saveTimer = setTimeout(async () => {
    try {
      await store.saveSong(song);
      unsaved = false;
      $('#saveState').textContent = 'Saved on this device';
      $('#saveState').classList.remove('busy');
    } catch {
      $('#saveState').textContent = 'Couldn’t save on this device. Export your mix.';
    }
  }, 500);
}

async function keepAudio(id, buffer) {
  buffers.set(id, buffer);
  try { await store.saveAudio(id, buffer); }
  catch { say('This device is out of room, so that audio won’t be there after a reload. Export your mix.', true); }
}

// `fn` changes the song; one undo step is recorded if it did.
function edit(fn, { restart = true } = {}) {
  const before = clone(song);
  if (fn() === false) return;
  history.push(before);
  changed({ restart });
}

function changed({ restart = false, rebuild = true } = {}) {
  engine.apply();
  if (restart) engine.refresh();
  if (rebuild) render(); else draw();
  save();
}

// ------------------------------------------------------------------ drawing
const trackOf = id => song.tracks.find(t => t.id === id);
const selectedClip = () => {
  for (const t of song.tracks) {
    const clip = t.clips.find(c => c.id === ui.selected);
    if (clip) return { track: t, clip };
  }
  return null;
};

function render() {
  $('#songName').value = song.name;
  $('#bpm').value = Math.round(song.bpm * 10) / 10;
  for (const [id, on] of [['#click', song.click], ['#countIn', song.countIn], ['#loop', song.loop], ['#punch', song.punch],
    ['#snap', ui.snap], ['#follow', ui.follow], ['#hear', engine.monitoring]]) $(id).classList.toggle('on', on);
  $('#undo').disabled = !history.canUndo;
  $('#redo').disabled = !history.canRedo;
  for (const tab of document.querySelectorAll('.tab')) tab.classList.toggle('on', tab.dataset.view === ui.view);
  $('#tracksView').hidden = ui.view !== 'tracks';
  $('#mixerView').hidden = ui.view !== 'mixer';
  meters = [];
  if (ui.view === 'tracks') renderTracks(); else renderMixer();
  clipTools();
}

function clipTools() {
  const found = selectedClip();
  $('#clipTools').hidden = !found;
  if (!found) return;
  $('#clipGain').value = found.clip.gainDb;
  $('#clipGainOut').textContent = `${found.clip.gainDb.toFixed(1)} dB`;
}

function rename(track) {
  const name = prompt('Track name', track.name)?.trim();
  if (name) edit(() => { track.name = name.slice(0, 30); }, { restart: false });
}

function arm(id) {
  if (engine.recording) return;
  engine.armedId = engine.armedId === id ? null : id;
  engine.routeMonitor();
  render();
}

function toggle(track, key) { edit(() => { track[key] = !track[key]; }, { restart: false }); }

function renderTracks() {
  const rows = $('#rows'), top = rows.scrollTop;
  rows.textContent = '';
  for (const track of song.tracks) {
    const isBeat = track.kind === 'beat';
    const line = el('div', { className: 'line' },
      el('span', { className: 'name', textContent: track.name, title: 'Double-click to rename', ondblclick: () => rename(track) }));
    if (!isBeat) line.append(button('R', () => arm(track.id), { className: 'sq arm' + (engine.armedId === track.id ? ' on' : ''), title: 'Arm for recording' }));
    line.append(
      button('M', () => toggle(track, 'mute'), { className: 'sq' + (track.mute ? ' on' : ''), title: 'Mute' }),
      button('S', () => toggle(track, 'solo'), { className: 'sq' + (track.solo ? ' on' : ''), title: 'Solo' }));
    const second = el('div', { className: 'line' });
    if (isBeat) {
      second.append(button(track.clips.length ? 'CHANGE BEAT' : 'LOAD BEAT', () => pickFile(track.id)));
    } else {
      const takes = button(`TAKES ${track.takes.length}`, () => {
        if (!ui.takesOpen.delete(track.id)) ui.takesOpen.add(track.id);
        render();
      }, { className: ui.takesOpen.has(track.id) ? 'on' : '', disabled: !track.takes.length });
      second.append(takes, button('✕', () => removeTrack(track), { className: 'sq', title: 'Remove this track' }));
    }
    const head = el('div', { className: 'head' }, line, second);
    const lane = el('canvas', { className: 'lane' });
    const row = el('div', { className: 'row' + (engine.armedId === track.id ? ' armed' : '') }, head, lane);
    row.style.setProperty('--colour', track.color);
    lane.info = { track };
    wireLane(lane);
    rows.append(row);

    if (ui.takesOpen.has(track.id)) for (const take of track.takes) {
      const takeHead = el('div', { className: 'head' }, el('div', { className: 'line' },
        el('span', { className: 'name', textContent: take.name }), el('small', { textContent: 'drag to use' })));
      const takeLane = el('canvas', { className: 'lane' });
      const takeRow = el('div', { className: 'row take' }, takeHead, takeLane);
      takeRow.style.setProperty('--colour', track.color);
      takeLane.info = { track, take };
      wireLane(takeLane);
      rows.append(takeRow);
    }
  }
  rows.scrollTop = top;
  draw();
}

function removeTrack(track) {
  if (track.clips.length && !confirm(`Remove “${track.name}” and what’s on it? You can undo this.`)) return;
  edit(() => {
    song.tracks = song.tracks.filter(t => t !== track);
    if (engine.armedId === track.id) engine.armedId = null;
  });
}

function draw() {
  if (drawQueued) return;
  drawQueued = true;
  requestAnimationFrame(() => {
    drawQueued = false;
    if (ui.view !== 'tracks') return;
    for (const lane of document.querySelectorAll('.lane')) drawLane(lane);
    drawRuler();
    updateScroll();
    placePlayhead();
  });
}

function canvas2d(node) {
  const dpr = window.devicePixelRatio || 1, w = node.clientWidth, h = node.clientHeight;
  if (node.width !== Math.round(w * dpr) || node.height !== Math.round(h * dpr)) {
    node.width = Math.round(w * dpr); node.height = Math.round(h * dpr);
  }
  const g = node.getContext('2d');
  g.setTransform(dpr, 0, 0, dpr, 0, 0);
  g.clearRect(0, 0, w, h);
  return { g, w, h };
}

const xOf = t => (t - ui.scroll) * ui.pps;
const timeAt = x => Math.max(0, ui.scroll + x / ui.pps);
const snapped = (t, e) => (ui.snap && !e?.altKey ? S.snap(t, song.bpm, $('#snapMode').value) : t);

function grid(g, w, h) {
  const beat = 60 / song.bpm, step = beat * ui.pps < 12 ? beat * 4 : beat;
  for (let i = Math.floor(ui.scroll / step); xOf(i * step) < w; ++i) {
    const bar = Math.abs((i * step) / (beat * 4) % 1) < 1e-6;
    g.fillStyle = `rgba(238,235,228,${bar ? 0.13 : 0.05})`;
    g.fillRect(Math.round(xOf(i * step)), 0, 1, h);
  }
  if ((song.loop || song.punch) && song.range[1] > song.range[0]) {
    g.fillStyle = 'rgba(53,211,196,.07)';
    g.fillRect(xOf(song.range[0]), 0, (song.range[1] - song.range[0]) * ui.pps, h);
  }
}

const PEAKS_PER_SECOND = 200;
function peaks(audioId) {
  let p = peakCache.get(audioId);
  if (p) return p;
  const buffer = buffers.get(audioId);
  if (!buffer) return null;
  const data = buffer.getChannelData(0), per = buffer.sampleRate / PEAKS_PER_SECOND;
  p = new Float32Array(Math.ceil(data.length / per));
  for (let i = 0; i < data.length; ++i) {
    const at = Math.floor(i / per), v = Math.abs(data[i]);
    if (v > p[at]) p[at] = v;
  }
  peakCache.set(audioId, p);
  return p;
}

function drawWave(g, clip, x, width, top, height, laneWidth) {
  const p = peaks(clip.audioId);
  if (!p) return;
  const mid = top + height / 2;
  for (let px = Math.max(0, Math.floor(x)); px < Math.min(laneWidth, x + width); ++px) {
    const a = clip.offset + (px - x) / ui.pps, b = a + 1 / ui.pps;
    let v = 0;
    for (let i = Math.max(0, Math.floor(a * PEAKS_PER_SECOND)); i <= b * PEAKS_PER_SECOND && i < p.length; ++i) v = Math.max(v, p[i]);
    const half = Math.max(0.5, Math.min(1, v * 10 ** ((clip.gainDb || 0) / 20)) * height / 2);
    g.fillRect(px, mid - half, 1, half * 2);
  }
}

function drawLane(lane) {
  const { g, w, h } = canvas2d(lane), { track, take } = lane.info;
  grid(g, w, h);
  if (take) {
    const x = xOf(take.start), width = take.length * ui.pps;
    g.fillStyle = track.color; g.globalAlpha = 0.1; g.fillRect(x, 4, width, h - 8);
    g.globalAlpha = 0.55; drawWave(g, take, x, width, 6, h - 12, w);
    g.globalAlpha = 0.25; g.fillStyle = '#35d3c4';
    for (const c of track.clips.filter(c => c.takeId === take.id)) {
      g.fillRect(xOf(c.start), 4, c.length * ui.pps, h - 8);
      g.globalAlpha = 1; g.fillRect(xOf(c.start), 4, c.length * ui.pps, 3); g.globalAlpha = 0.25;
    }
    g.globalAlpha = 1;
    return;
  }
  if (!track.clips.length && track.kind === 'beat') {
    g.fillStyle = 'rgba(238,235,228,.45)'; g.font = '13px Inter, sans-serif';
    g.fillText('Drop a beat here, or press LOAD BEAT.', 16, h / 2);
  }
  for (const c of track.clips) {
    const x = xOf(c.start), width = c.length * ui.pps;
    if (x > w || x + width < 0) continue;
    const chosen = c.id === ui.selected;
    g.fillStyle = track.color; g.globalAlpha = chosen ? 0.28 : 0.16; g.fillRect(x, 6, width, h - 12);
    g.globalAlpha = 1; drawWave(g, c, x, width, 26, h - 40, w);
    g.strokeStyle = chosen ? '#eeebe4' : track.color; g.lineWidth = chosen ? 2 : 1;
    g.strokeRect(x + 0.5, 6.5, Math.max(1, width - 1), h - 13);
    g.save(); g.beginPath(); g.rect(x, 6, width, h - 12); g.clip();
    g.strokeStyle = '#eeebe4'; g.lineWidth = 1.5; g.beginPath();
    g.moveTo(x, h - 7); g.lineTo(x + c.fadeIn * ui.pps, 7);
    g.moveTo(x + width, h - 7); g.lineTo(x + width - c.fadeOut * ui.pps, 7);
    if (c.fadeIn || c.fadeOut || chosen) g.stroke();
    if (chosen) {
      g.fillStyle = '#eeebe4';
      g.fillRect(x + c.fadeIn * ui.pps - 4, 6, 9, 9); g.fillRect(x + width - c.fadeOut * ui.pps - 5, 6, 9, 9);
    }
    g.fillStyle = '#eeebe4'; g.font = '11px Inter, sans-serif';
    g.fillText(c.name || '', Math.max(x, 0) + 8, 20);
    g.restore();
  }
}

function drawRuler() {
  const { g, w, h } = canvas2d($('#ruler'));
  const bar = 240 / song.bpm;
  const every = Math.max(1, 2 ** Math.ceil(Math.log2(76 / (bar * ui.pps))));
  g.font = '600 13px Inter, sans-serif';
  for (let i = Math.floor(ui.scroll / (bar * every)) * every; xOf(i * bar) < w; i += every) {
    const x = Math.round(xOf(i * bar));
    g.fillStyle = 'rgba(238,235,228,.25)'; g.fillRect(x, 24, 1, 24);
    g.fillStyle = '#eeebe4'; g.fillText(String(i + 1), x + 5, 40);
    g.fillStyle = 'rgba(238,235,228,.5)'; g.font = '11px Inter, sans-serif';
    g.fillText(S.clock(i * bar).slice(0, -2), x + 30, 40);
    g.font = '600 13px Inter, sans-serif';
  }
  for (const m of song.markers) {
    const x = xOf(m.t);
    g.fillStyle = '#e0a23a'; g.fillRect(x, 4, 2, 44); g.fillRect(x, 4, 11, 12);
    g.fillStyle = '#eeebe4'; g.fillText(m.name.toUpperCase(), x + 16, 15);
  }
  const [a, b] = song.range;
  g.fillStyle = 'rgba(238,235,228,.08)'; g.fillRect(0, h - 18, w, 18);
  if (b > a) {
    g.fillStyle = song.loop || song.punch ? '#35d3c4' : 'rgba(238,235,228,.25)';
    g.fillRect(xOf(a), h - 18, (b - a) * ui.pps, 18);
    g.fillStyle = '#000';
    g.fillText([song.loop && 'LOOP', song.punch && 'PUNCH'].filter(Boolean).join(' + '), xOf(a) + 5, h - 5);
  }
}

const laneWidth = () => $('#ruler').clientWidth;
function updateScroll() {
  const max = Math.max(0, S.songEnd(song) + 30 - laneWidth() / ui.pps);
  ui.scroll = Math.min(ui.scroll, Math.max(max, ui.scroll));
  $('#hscroll').max = max;
  $('#hscroll').value = ui.scroll;
}

function placePlayhead() {
  const x = xOf(engine.position()), head = $('.corner').clientWidth;
  $('#playhead').style.left = `${head + x}px`;
  $('#playhead').hidden = x < 0 || x > laneWidth();
}

function scrollTo(t) { ui.scroll = Math.max(0, t); draw(); }

function zoom(factor, anchorX = laneWidth() / 2) {
  const t = timeAt(anchorX);
  ui.pps = Math.min(600, Math.max(4, ui.pps * factor));
  scrollTo(t - anchorX / ui.pps);
}

// ------------------------------------------------------------------ editing on the lanes
function wireLane(lane) {
  lane.onpointerdown = e => {
    if (e.button > 0 || engine.recording) return;
    const { track, take } = lane.info;
    const x = e.offsetX, y = e.offsetY, t = timeAt(x);
    const drag = { x, before: clone(song), moved: false };

    if (take) {
      drag.kind = 'take'; drag.from = snapped(t, e); drag.to = drag.from;
    } else {
      const clip = [...track.clips].reverse().find(c => t >= c.start - 6 / ui.pps && t <= c.start + c.length + 6 / ui.pps);
      if (!clip) {
        ui.selected = null;
        engine.seek(snapped(t, e));
        clipTools(); draw();
        return;
      }
      const left = x - xOf(clip.start), right = xOf(clip.start + clip.length) - x;
      drag.orig = { ...clip };
      if (y < 20 && ui.selected === clip.id && Math.abs(left - clip.fadeIn * ui.pps) < 12) drag.kind = 'fadeIn';
      else if (y < 20 && ui.selected === clip.id && Math.abs(right - clip.fadeOut * ui.pps) < 12) drag.kind = 'fadeOut';
      else if (left < 9) drag.kind = 'trimStart';
      else if (right < 9) drag.kind = 'trimEnd';
      else drag.kind = 'move';
      ui.selected = clip.id;
      clipTools(); draw();
    }
    lane.setPointerCapture(e.pointerId);

    lane.onpointermove = ev => {
      const dx = ev.offsetX - drag.x;
      if (!drag.moved && Math.abs(dx) < 4) return;
      drag.moved = true;
      if (drag.kind === 'take') { drag.to = snapped(timeAt(ev.offsetX), ev); previewTake(lane, drag); return; }
      const o = drag.orig, i = track.clips.findIndex(c => c.id === o.id), d = dx / ui.pps;
      if (i < 0) return;
      let c = { ...o };
      if (drag.kind === 'move') c.start = Math.max(0, snapped(o.start + d, ev));
      else if (drag.kind === 'trimStart') c = S.trimStart(o, snapped(o.start + d, ev));
      else if (drag.kind === 'trimEnd') c = S.trimEnd(o, snapped(o.start + o.length + d, ev), buffers.get(o.audioId)?.duration ?? o.offset + o.length);
      else if (drag.kind === 'fadeIn') c.fadeIn = Math.min(o.length, Math.max(0, o.fadeIn + d));
      else c.fadeOut = Math.min(o.length, Math.max(0, o.fadeOut - d));
      track.clips[i] = c;
      draw();
    };

    lane.onpointerup = lane.onpointercancel = ev => {
      lane.onpointermove = lane.onpointerup = lane.onpointercancel = null;
      if (drag.kind === 'take') {
        const [a, b] = [drag.from, drag.to].sort((p, q) => p - q);
        const used = drag.moved ? [a, b] : [take.start, take.start + take.length];
        if (ev.type === 'pointerup') edit(() => S.useTake(track, take.id, used[0], used[1]));
        return;
      }
      if (!drag.moved) return;
      const c = track.clips.find(k => k.id === drag.orig.id);
      if (c && drag.kind !== 'fadeIn' && drag.kind !== 'fadeOut') track.clips = S.punchIn(track.clips, c);
      history.push(drag.before);
      changed({ restart: true });
    };
  };
  lane.ondragover = e => e.preventDefault();
  lane.ondrop = e => {
    e.preventDefault();
    const file = e.dataTransfer.files[0];
    if (file && !lane.info.take) importFile(file, lane.info.track.id, snapped(timeAt(e.offsetX), e));
  };
}

function previewTake(lane, drag) {
  drawLane(lane);
  const g = lane.getContext('2d');
  g.fillStyle = 'rgba(53,211,196,.4)';
  g.fillRect(xOf(Math.min(drag.from, drag.to)), 4, Math.abs(drag.to - drag.from) * ui.pps, lane.clientHeight - 8);
}

// ------------------------------------------------------------------ ruler
function wireRuler() {
  const ruler = $('#ruler');
  const markerAt = x => song.markers.find(m => x >= xOf(m.t) - 4 && x <= xOf(m.t) + 60);
  ruler.onpointerdown = e => {
    if (e.button > 0 || engine.recording) return;
    const x = e.offsetX;
    if (e.offsetY < 24) { const m = markerAt(x); if (m) { engine.seek(m.t); draw(); return; } }
    if (e.offsetY < ruler.clientHeight - 18) { engine.seek(snapped(timeAt(x), e)); draw(); return; }
    const anchor = snapped(timeAt(x), e), before = clone(song);
    let moved = false;
    ruler.setPointerCapture(e.pointerId);
    ruler.onpointermove = ev => {
      moved = true;
      song.range = [anchor, snapped(timeAt(ev.offsetX), ev)].sort((p, q) => p - q);
      if (!song.punch) song.loop = true;
      draw();
    };
    ruler.onpointerup = ruler.onpointercancel = () => {
      ruler.onpointermove = ruler.onpointerup = ruler.onpointercancel = null;
      if (!moved) { engine.seek(anchor); draw(); return; }
      history.push(before);
      changed({ restart: true });
    };
  };
  ruler.ondblclick = e => {
    const m = e.offsetY < 24 && markerAt(e.offsetX);
    if (!m) return;
    const name = prompt('Marker name (leave empty to remove it)', m.name);
    if (name === null) return;
    edit(() => {
      if (name.trim()) m.name = name.trim().slice(0, 20);
      else song.markers.splice(song.markers.indexOf(m), 1);
    }, { restart: false });
  };
}

function setRange(key) {
  edit(() => {
    song[key] = !song[key];
    if (song[key] && song.range[1] - song.range[0] < 0.5) {
      const bar = 240 / song.bpm, from = Math.floor(engine.position() / bar) * bar;
      song.range = [from, from + 4 * bar];
    }
  });
}

// ------------------------------------------------------------------ mixer
const FADER = [[0, -60], [0.15, -48], [0.27, -36], [0.4, -24], [0.57, -12], [0.7, -6], [0.82, 0], [1, 6]];
const along = (v, from, to) => {
  let i = 1;
  while (i < FADER.length - 1 && v > FADER[i][from]) ++i;
  const [a, b] = [FADER[i - 1], FADER[i]];
  return a[to] + (v - a[from]) / (b[from] - a[from]) * (b[to] - a[to]);
};
const dbText = db => (db <= -60 ? '-inf' : `${db.toFixed(1)} dB`);

// A slider that records one undo step per drag.
function slider(value, min, max, step, set, label, props = {}) {
  let before = null;
  const input = el('input', { type: 'range', min, max, step, value, 'aria-label': label, ...props });
  input.value = value;
  input.oninput = () => {
    before ||= clone(song);
    set(+input.value);
    engine.apply();
    save();
  };
  input.onchange = () => {
    if (before) history.push(before);
    before = null;
    $('#undo').disabled = !history.canUndo;
  };
  return input;
}

const knob = (label, ...args) => el('label', { className: 'knob' }, el('span', { textContent: label }), slider(...args, label));

function fader(get, set, peak) {
  const readout = el('div', { className: 'db', textContent: dbText(get()) });
  const input = slider(along(get(), 1, 0), 0, 1, 0.001, v => {
    const db = Math.round(along(v, 0, 1) * 10) / 10;
    set(db);
    readout.textContent = dbText(db);
  }, 'Volume', { className: 'fader' });
  input.ondblclick = () => edit(() => { set(0); }, { restart: false });
  const meter = el('canvas', {});
  meters.push({ canvas: meter, peak, level: [0], clip: false });
  return [el('div', { className: 'faderArea' }, input, meter), readout];
}

const panText = p => (Math.abs(p) < 0.005 ? 'C' : `${p < 0 ? 'L' : 'R'}${Math.round(Math.abs(p) * 100)}`);

// Effects scroll in the middle of a strip, so every fader stays level at the bottom.
function strip(name, kind, colour, body, ...kids) {
  const node = el('div', { className: 'strip' }, el('span', { className: 'name', textContent: name }), el('div', { className: 'kind', textContent: kind }),
    el('div', { className: 'body' }, ...body), ...kids);
  node.style.setProperty('--colour', colour);
  return node;
}

function renderMixer() {
  const strips = $('#strips'), left = strips.scrollLeft;
  strips.textContent = '';
  const flag = (text, on, click, title, cls = '') => button(text, click, { className: (on ? 'on ' : '') + cls, title });
  for (const track of song.tracks) {
    const { eq, comp } = track, inserts = [el('div', { className: 'section', textContent: 'INSERTS' }),
      el('div', { className: 'btns' },
        flag('EQ', eq.on, () => edit(() => { eq.on = !eq.on; }, { restart: false }), '4-band EQ'),
        flag('COMP', comp.on, () => edit(() => { comp.on = !comp.on; }, { restart: false }), 'Compressor'))];
    if (eq.on) inserts.push(
      knob('Low cut', eq.lowCut, 20, 300, 5, v => { eq.lowCut = v; }),
      knob('Low', eq.low, -12, 12, 0.5, v => { eq.low = v; }),
      knob('Mid', eq.mid, -12, 12, 0.5, v => { eq.mid = v; }),
      knob('High', eq.high, -12, 12, 0.5, v => { eq.high = v; }));
    if (comp.on) inserts.push(
      knob('Thresh', comp.threshold, -48, 0, 1, v => { comp.threshold = v; }),
      knob('Ratio', comp.ratio, 1, 12, 0.5, v => { comp.ratio = v; }),
      knob('Gain', comp.makeup, 0, 18, 0.5, v => { comp.makeup = v; }));
    const panOut = el('small', { textContent: panText(track.pan) });
    const buttons = el('div', { className: 'btns' },
      flag('M', track.mute, () => toggle(track, 'mute'), 'Mute'),
      flag('S', track.solo, () => toggle(track, 'solo'), 'Solo'));
    if (track.kind !== 'beat') buttons.append(flag('R', engine.armedId === track.id, () => arm(track.id), 'Arm for recording', 'arm'));
    buttons.append(flag('Ø', track.phase, () => toggle(track, 'phase'), 'Flip phase'));
    const node = strip(track.name, track.kind === 'beat' ? 'Beat' : 'Track', track.color,
      [...inserts,
        el('div', { className: 'section', textContent: 'SENDS' }),
        knob('Reverb', track.sends.reverb, -40, 0, 1, v => { track.sends.reverb = v; }),
        knob('Delay', track.sends.delay, -40, 0, 1, v => { track.sends.delay = v; })],
      slider(track.pan, -1, 1, 0.05, v => { track.pan = v; panOut.textContent = panText(v); }, 'Pan'),
      panOut, buttons,
      ...fader(() => track.volDb, v => { track.volDb = v; }, () => engine.peak(engine.graph.track(track.id).analyser)));
    node.querySelector('.name').ondblclick = () => rename(track);
    if (engine.armedId === track.id) node.classList.add('armed');
    strips.append(node);
  }
  for (const [key, name, colour] of [['reverb', 'Reverb', '#c9b25f'], ['delay', 'Delay', '#8a93ac']]) {
    const fx = song.fx[key];
    strips.append(strip(name, 'FX', colour, [],
      el('div', { className: 'btns' }, flag('M', fx.mute, () => edit(() => { fx.mute = !fx.mute; }, { restart: false }), 'Mute')),
      ...fader(() => fx.volDb, v => { fx.volDb = v; }, () => engine.peak(engine.graph[key].analyser))));
  }
  const m = song.master;
  const master = strip('Master', 'Out', '#eeebe4',
    [flag('LIMITER', m.limiter, () => edit(() => { m.limiter = !m.limiter; }, { restart: false }), 'Holds peaks under the ceiling'),
    knob('Ceiling', m.ceilingDb, -12, 0, 0.1, v => { m.ceilingDb = v; }),
    knob('Release', m.releaseMs, 10, 1000, 10, v => { m.releaseMs = v; }),
    el('small', { id: 'turned', textContent: 'Turned down 0.0 dB' }),
    el('div', { className: 'section', textContent: 'LUFS' }),
    el('div', { className: 'lufs' },
      ...[['now', 'Now'], ['short', '3 sec'], ['whole', 'Whole']].map(([id, label]) =>
        el('div', {}, el('span', { id: 'lufs-' + id, textContent: '-' }), el('small', { textContent: label })))),
    button('RESET', () => engine.resetLoudness())],
    ...fader(() => m.volDb, v => { m.volDb = v; }, () => Math.max(...engine.takeMasterPeaks())));
  master.classList.add('master');
  strips.append(master);
  strips.scrollLeft = left;
}

function drawMeters() {
  for (const meter of meters) {
    const { g, w, h } = canvas2d(meter.canvas);
    const peak = meter.peak();
    if (peak >= 0.999) meter.clip = true;
    const db = peak > 0.001 ? 20 * Math.log10(peak) : -60;
    meter.level[0] = Math.max(along(Math.min(6, db), 1, 0), meter.level[0] - 0.012);
    g.fillStyle = '#000'; g.fillRect(0, 0, w, h);
    g.fillStyle = '#35d3c4'; g.fillRect(3, h - meter.level[0] * h, w - 6, meter.level[0] * h);
    if (meter.clip) { g.fillStyle = '#ff1414'; g.fillRect(0, 0, w, 7); }
    meter.canvas.onclick = () => { meter.clip = false; };
  }
}

function drawMasterNumbers() {
  if (!$('#turned')) return;
  const { hardest, momentary, shortTerm, integrated } = engine.master;
  $('#turned').textContent = `Turned down ${Math.min(0, 20 * Math.log10(hardest)).toFixed(1)} dB`;
  for (const [id, v] of [['now', momentary], ['short', shortTerm], ['whole', integrated]])
    $('#lufs-' + id).textContent = v <= -99 ? '-' : v.toFixed(1);
}

// ------------------------------------------------------------------ transport and recording
async function togglePlay() {
  if (engine.recording) return stopAll();
  if (engine.playing) engine.stop(); else await engine.play();
}

let finishing = false;
async function stopAll() {
  if (!engine.recording) { engine.stop(); draw(); return; }
  if (finishing) return;
  finishing = true;
  try {
    const track = trackOf(engine.armedId);
    const got = await engine.finishRecording();
    if (!got || !track) { say('Nothing was recorded. Wait for the count-in to finish, and check your mic in Audio setup.', true); return; }
    const audioId = S.uid();
    const buffer = new AudioBuffer({ length: got.samples.length, numberOfChannels: 1, sampleRate: got.sampleRate });
    buffer.copyToChannel(got.samples, 0);
    await keepAudio(audioId, buffer);
    edit(() => {
      for (const pass of got.passes) {
        const take = { id: S.uid(), name: `Take ${++track.takeCount}`, audioId, ...pass };
        track.takes.push(take);
        track.clips = S.punchIn(track.clips, S.clipFromTake(take));
      }
    }, { restart: false });
    let loudest = 0;
    for (const s of got.samples) loudest = Math.max(loudest, Math.abs(s));
    say(loudest < 0.005 ? 'That take is silent. Check which mic is picked in Audio setup.' : `Saved to ${track.name}.`, loudest < 0.005);
  } finally {
    finishing = false;
    render();
  }
}

function micProblem(error) {
  const why = { NotAllowedError: 'The mic is blocked. Allow it for this page in your browser, then try again.',
    NotFoundError: 'No microphone was found.', NotReadableError: 'Another app is using the mic.' };
  say(why[error.name] || error.message, true);
}

async function record() {
  if (engine.recording) return stopAll();
  if (!trackOf(engine.armedId)) return say('Press R on a track first, then record.', true);
  try {
    await engine.record();
    say(song.countIn ? 'Recording after the count-in. Press stop when you’re done.' : 'Recording. Press stop when you’re done.');
    $('#device').textContent = `In: ${engine.micName}`;
    render();
  } catch (error) { micProblem(error); }
}

async function hearYourself() {
  if (!engine.monitoring) {
    if (!trackOf(engine.armedId)) return say('Press R on a track first.', true);
    try { await engine.openMic(); } catch (error) { return micProblem(error); }
    $('#device').textContent = `In: ${engine.micName}`;
  }
  engine.monitoring = !engine.monitoring;
  engine.routeMonitor();
  hint();
  render();
}

let taps = [];
function tap() {
  const now = performance.now();
  if (now - taps.at(-1) > 2000) taps = [];
  taps.push(now);
  taps = taps.slice(-6);
  if (taps.length > 1) setBpm(60000 / ((now - taps[0]) / (taps.length - 1)));
}
function setBpm(v) {
  if (!Number.isFinite(v) || engine.recording) return render();
  edit(() => { song.bpm = Math.round(Math.min(240, Math.max(40, v)) * 10) / 10; });
}

function undoRedo(which) {
  if (engine.recording) return;
  song = history[which](song);
  if (!trackOf(engine.armedId)) engine.armedId = null;
  changed({ restart: true });
}

// ------------------------------------------------------------------ beats and files
let fileTarget = null;
function pickFile(trackId) {
  fileTarget = trackId;
  $('#file').click();
}

async function addAudio(trackId, buffer, name, at) {
  const track = trackOf(trackId);
  if (!track) return;
  const audioId = S.uid();
  await keepAudio(audioId, buffer);
  edit(() => {
    const clip = { id: S.uid(), audioId, name, start: at, offset: 0, length: buffer.duration, gainDb: 0, fadeIn: 0, fadeOut: 0 };
    if (track.kind === 'beat') track.clips = [{ ...clip, start: 0 }];
    else track.clips = S.punchIn(track.clips, clip);
  });
  say(`${name} is on ${track.name}.`);
}

async function importFile(file, trackId, at = 0) {
  if (engine.recording) return;
  say(`Opening ${file.name}…`);
  let buffer;
  try { buffer = await engine.ctx.decodeAudioData(await file.arrayBuffer()); }
  catch { return say('That file didn’t open. Try a WAV or MP3.', true); }
  if (buffer.duration > 600) return say('That file is over 10 minutes. Use a shorter one.', true);
  await addAudio(trackId, buffer, file.name.replace(/\.[^.]+$/, '').slice(0, 40), at);
}

async function loadDemoBeat() {
  const sr = engine.ctx.sampleRate, channels = demoBeat(sr, song.bpm, 16);
  const buffer = new AudioBuffer({ length: channels[0].length, numberOfChannels: 2, sampleRate: sr });
  channels.forEach((data, c) => buffer.copyToChannel(data, c));
  const beat = song.tracks.find(t => t.kind === 'beat');
  await addAudio(beat.id, buffer, 'Demo beat', 0);
}

// ------------------------------------------------------------------ pop-up cards
function card(title, ...body) {
  const d = $('#dialog');
  d.textContent = '';
  d.append(el('div', { className: 'head2' }, el('h2', { textContent: title }), button('CLOSE', () => d.close())), ...body);
  if (!d.open) d.showModal();
  return d;
}
const field = (label, control) => el('label', { className: 'field' }, el('span', { textContent: label }), control);
const select = options => el('select', {}, ...options.map(([value, textContent]) => el('option', { value, textContent })));
const note = textContent => el('p', { className: 'note', textContent });

function exportCard() {
  if (engine.recording) return;
  if (S.songEnd(song) <= 0) return say('There’s nothing to export yet. Load a beat or record something.', true);
  const what = select([['mix', 'Full mix'], ['instrumental', 'Instrumental'], ['acapella', 'Acapella']]);
  const bits = select([['24', '24-bit'], ['16', '16-bit']]);
  const rate = select([['48000', '48 kHz'], ['44100', '44.1 kHz']]);
  const ranged = song.range[1] - song.range[0] >= 0.5;
  const range = select([['all', 'Whole song'], ...(ranged ? [['range', 'Loop range']] : [])]);
  const name = el('input', { type: 'text', value: song.name, maxLength: 60 });
  const go = button('EXPORT', async () => {
    go.disabled = true; go.textContent = 'MAKING YOUR FILE…';
    try {
      const [from, to] = range.value === 'range' ? song.range : [0, S.songEnd(song)];
      const channels = await engine.render({ what: what.value, from, to, sampleRate: +rate.value });
      const blob = new Blob([encodeWav(channels, +rate.value, +bits.value)], { type: 'audio/wav' });
      const suffix = what.value === 'mix' ? '' : ` (${what.value})`;
      const file = `${(name.value.trim() || 'Kick Door song').replace(/[\\/:*?"<>|]/g, '-')}${suffix}.wav`;
      const link = el('a', { href: URL.createObjectURL(blob), download: file });
      document.body.append(link); link.click(); link.remove();
      setTimeout(() => URL.revokeObjectURL(link.href), 60000);
      $('#dialog').close();
      say(`Downloaded ${file}.`);
    } catch {
      go.disabled = false; go.textContent = 'EXPORT';
      say('The export didn’t finish. Try a shorter range.', true);
    }
  }, { className: 'solid' });
  card('Export', field('WHAT', what), field('BIT DEPTH', bits), field('SAMPLE RATE', rate), field('RANGE', range), field('NAME', name),
    note('A WAV file downloads to this device. Muted tracks stay out and solo is ignored.'), el('div', { className: 'actions' }, go));
}

async function setupCard() {
  const mics = select([['', 'Default microphone']]);
  const timing = el('input', { type: 'range', min: -200, max: 300, step: 5, 'aria-label': 'Timing' });
  timing.value = engine.offsetMs;
  const out = el('b', { textContent: `${engine.offsetMs} ms` });
  timing.oninput = () => {
    engine.offsetMs = +timing.value;
    out.textContent = `${timing.value} ms`;
    try { localStorage.setItem('kd-studio-timing', timing.value); } catch { /* private window */ }
  };
  const fill = async () => {
    const list = (await navigator.mediaDevices?.enumerateDevices() ?? []).filter(d => d.kind === 'audioinput' && d.deviceId);
    if (list.length) mics.replaceChildren(...list.map((d, i) => el('option', { value: d.deviceId, textContent: d.label || `Microphone ${i + 1}` })));
    if (engine.deviceId) mics.value = engine.deviceId;
  };
  const allow = button('TURN ON THE MIC', async () => {
    try { await engine.openMic(); await fill(); $('#device').textContent = `In: ${engine.micName}`; allow.hidden = true; }
    catch (error) { micProblem(error); $('#dialog').close(); }
  });
  allow.hidden = !!engine.stream;
  mics.onchange = async () => {
    try { await engine.openMic(mics.value); $('#device').textContent = `In: ${engine.micName}`; }
    catch (error) { micProblem(error); }
  };
  card('Audio setup', allow, field('MICROPHONE', mics), field('TIMING', el('div', {}, timing, out)),
    note('If your takes land late, move timing to the right. If they land early, move it left. It applies to the next take.'),
    note(`Delay your browser reports: ${Math.round(engine.delaySeconds * 1000)} ms. Wired headphones work best. Bluetooth adds delay.`),
    el('div', { className: 'actions' }, button('NEW SONG', newSong)));
  await fill();
}

async function newSong() {
  if (engine.recording || !confirm('Start a new song? This deletes the song saved on this device.')) return;
  engine.stop();
  clearTimeout(saveTimer);
  await store.clearAll().catch(() => {});
  buffers.clear(); peakCache.clear();
  history.past = []; history.future = [];
  song = S.newSong();
  engine.pos = 0; ui.scroll = 0; ui.selected = null; ui.takesOpen.clear();
  engine.armedId = song.tracks[1].id;
  $('#dialog').close();
  changed();
}

function helpCard() {
  const keys = [['Space', 'Play or stop'], ['R', 'Record'], ['Enter', 'Go to start'], ['L', 'Loop'], ['S', 'Split at playhead'],
    ['Delete', 'Delete clip'], ['F3', 'Tracks or Mixer'], ['Ctrl/Cmd Z', 'Undo'], ['Ctrl/Cmd Shift Z', 'Redo'], ['Ctrl/Cmd E', 'Export'],
    ['Alt drag', 'Move without snap'], ['?', 'This card']];
  card('Shortcuts', el('div', { className: 'keys' }, ...keys.flatMap(([k, what]) => [el('b', { textContent: k }), el('span', { textContent: what })])));
}

function feedback() {
  const body = ['What did you try?', '', '', 'What broke or felt off?', '', '', '---', `Browser: ${navigator.userAgent}`, `Screen: ${innerWidth}x${innerHeight}`].join('\n');
  location.href = `mailto:info@kickdoor.biz?subject=${encodeURIComponent('Kick Door Studio feedback')}&body=${encodeURIComponent(body)}`;
  say('Your email app should open. If it doesn’t, write to info@kickdoor.biz.');
}

function welcomeCard() {
  const steps = el('ol', {}, ...['Plug in headphones.', 'Load your beat, or try the demo beat.', 'Press the red button (or R), then stop when you’re done.',
    'Press EXPORT to download your song.', 'Press FEEDBACK to tell us what broke.'].map(t => el('li', { textContent: t })));
  card('Kick Door Studio', steps,
    note('This is a test version. Your work stays on this device and nothing is uploaded. It works best on a computer in Chrome or Safari. On an iPhone, turn silent mode off.'),
    el('div', { className: 'actions' },
      button('LOAD MY BEAT', () => { $('#dialog').close(); pickFile(song.tracks.find(t => t.kind === 'beat').id); }),
      button('TRY THE DEMO BEAT', () => { $('#dialog').close(); engine.wake(); loadDemoBeat(); }, { className: 'solid' })));
}

// ------------------------------------------------------------------ wiring
function wire() {
  $('#play').onclick = togglePlay;
  $('#stop').onclick = stopAll;
  $('#record').onclick = record;
  $('#toStart').onclick = () => { engine.seek(0); scrollTo(0); };
  $('#tap').onclick = tap;
  $('#bpm').onchange = () => setBpm(+$('#bpm').value);
  $('#click').onclick = () => edit(() => { song.click = !song.click; }, { restart: false });
  $('#countIn').onclick = () => edit(() => { song.countIn = !song.countIn; }, { restart: false });
  $('#loop').onclick = () => setRange('loop');
  $('#punch').onclick = () => setRange('punch');
  $('#songName').onchange = () => edit(() => { song.name = $('#songName').value.trim() || 'New song'; }, { restart: false });
  for (const tab of document.querySelectorAll('.tab')) tab.onclick = () => { ui.view = tab.dataset.view; render(); };
  $('#undo').onclick = () => undoRedo('undo');
  $('#redo').onclick = () => undoRedo('redo');
  $('#loadBeat').onclick = () => pickFile(song.tracks.find(t => t.kind === 'beat').id);
  $('#file').onchange = () => {
    const file = $('#file').files[0];
    $('#file').value = '';
    engine.wake();
    if (file) importFile(file, fileTarget, 0);
  };
  $('#hear').onclick = hearYourself;
  $('#setup').onclick = setupCard;
  $('#help').onclick = helpCard;
  $('#feedback').onclick = feedback;
  $('#export').onclick = exportCard;

  const addTrack = () => edit(() => {
    const n = song.tracks.length;
    if (n >= 12) return false;
    const track = S.newTrack(`Track ${n}`, S.PALETTE[n % S.PALETTE.length]);
    song.tracks.push(track);
    engine.armedId = track.id;
  });
  $('#addTrack').onclick = $('#addTrack2').onclick = addTrack;
  $('#split').onclick = () => edit(() => {
    const at = engine.position(), found = selectedClip();
    let cut = false;
    for (const t of found ? [found.track] : song.tracks.filter(t => t.kind !== 'beat'))
      for (const c of [...t.clips]) {
        if (found && c.id !== found.clip.id) continue;
        const next = S.splitClip(t.clips, c.id, at);
        if (next !== t.clips) { t.clips = next; cut = true; }
      }
    if (!cut) say('Put the playhead over a clip, then split.');
    return cut;
  });
  $('#snap').onclick = () => { ui.snap = !ui.snap; render(); };
  $('#addMarker').onclick = () => edit(() => {
    song.markers.push({ t: snapped(engine.position()), name: `Marker ${song.markers.length + 1}` });
  }, { restart: false });
  $('#follow').onclick = () => { ui.follow = !ui.follow; render(); };
  $('#zoomIn').onclick = () => zoom(1.4);
  $('#zoomOut').onclick = () => zoom(1 / 1.4);
  $('#fit').onclick = () => { ui.pps = Math.min(600, Math.max(4, (laneWidth() - 30) / Math.max(8, S.songEnd(song)))); scrollTo(0); };
  $('#hscroll').oninput = () => { ui.follow = false; $('#follow').classList.remove('on'); scrollTo(+$('#hscroll').value); };

  let gainBefore = null;
  $('#clipGain').oninput = () => {
    const found = selectedClip();
    if (!found) return;
    gainBefore ||= clone(song);
    found.clip.gainDb = +$('#clipGain').value;
    $('#clipGainOut').textContent = `${found.clip.gainDb.toFixed(1)} dB`;
    draw();
  };
  $('#clipGain').onchange = () => {
    if (gainBefore) history.push(gainBefore);
    gainBefore = null;
    changed({ restart: true, rebuild: false });
    $('#undo').disabled = !history.canUndo;
  };
  const deleteClip = () => {
    const found = selectedClip();
    if (found && !engine.recording) edit(() => { found.track.clips = found.track.clips.filter(c => c !== found.clip); ui.selected = null; });
  };
  $('#deleteClip').onclick = deleteClip;

  $('#timeline').addEventListener('wheel', e => {
    if (e.ctrlKey || e.metaKey) { e.preventDefault(); zoom(Math.exp(-e.deltaY / 200), Math.max(0, e.clientX - $('#ruler').getBoundingClientRect().left)); }
    else if (e.shiftKey || Math.abs(e.deltaX) > Math.abs(e.deltaY)) { e.preventDefault(); scrollTo(ui.scroll + (e.deltaX || e.deltaY) / ui.pps); }
  }, { passive: false });
  wireRuler();
  new ResizeObserver(draw).observe($('#timeline'));
  document.fonts?.ready.then(draw);

  addEventListener('keydown', e => {
    if ($('#dialog').open || e.target.matches('input[type=text],input[type=number],input:not([type]),select')) return;
    const key = e.key.toLowerCase(), mod = e.metaKey || e.ctrlKey;
    let handled = true;
    if (mod && key === 'z') undoRedo(e.shiftKey ? 'redo' : 'undo');
    else if (mod && key === 'y') undoRedo('redo');
    else if (mod && key === 'e') exportCard();
    else if (mod && key === 's') { save(); say('Saved.'); }
    else if (mod || e.altKey) handled = false;
    else if (key === ' ') { if (!e.repeat) togglePlay(); }
    else if (key === 'enter' && !e.target.closest('button,a')) $('#toStart').click();
    else if (key === 'r') { if (!e.repeat) record(); }
    else if (key === 'l') setRange('loop');
    else if (key === 's') $('#split').click();
    else if (key === 'delete' || key === 'backspace') deleteClip();
    else if (key === 'f3') { ui.view = ui.view === 'tracks' ? 'mixer' : 'tracks'; render(); }
    else if (key === '?') helpCard();
    else handled = false;
    if (handled) e.preventDefault();
  });
  // Space presses the transport, not whichever button was clicked last.
  addEventListener('keyup', e => { if (e.key === ' ' && e.target.matches('button')) e.preventDefault(); });
  addEventListener('pointerdown', () => engine.wake(), { capture: true });
  addEventListener('beforeunload', e => { if (engine.recording || unsaved) e.preventDefault(); });
}

let wasPlaying = false;
function frame() {
  const at = engine.position();
  $('#posBars').textContent = S.barBeat(at, song.bpm);
  $('#posTime').textContent = S.clock(at);
  $('#play').classList.toggle('on', engine.playing && !engine.recording);
  $('#record').classList.toggle('on', engine.recording);
  if (ui.view === 'tracks') {
    if (engine.playing && ui.follow) {
      const x = xOf(at);
      if (x < 0 || x > laneWidth() * 0.9) scrollTo(at - laneWidth() * 0.1 / ui.pps);
    }
    placePlayhead();
  } else {
    drawMeters();
    drawMasterNumbers();
  }
  // Stop a little after the song runs out, unless something is being recorded or looped.
  if (engine.playing && !engine.recording && !engine.loop && !song.click && at > S.songEnd(song) + 2 && at - engine.from > 2) engine.stop();
  if (wasPlaying !== engine.playing) { wasPlaying = engine.playing; draw(); }
  requestAnimationFrame(frame);
}

async function start() {
  if (location.protocol === 'http:' && location.hostname.endsWith('kickdoor.biz')) location.replace(location.href.replace('http:', 'https:'));
  if (!window.AudioWorkletNode) {
    say('This browser can’t run the studio. Open it in a current Chrome, Safari, Edge or Firefox over https.', true);
    return;
  }
  await engine.init();
  try { engine.offsetMs = +localStorage.getItem('kd-studio-timing') || 0; } catch { /* private window */ }
  let found = null;
  try {
    found = await store.loadSong();
    if (found) {
      const ids = new Set(found.tracks.flatMap(t => [...t.clips, ...t.takes].map(c => c.audioId)));
      let missing = 0;
      for (const id of ids) {
        const buffer = await store.loadAudio(id);
        if (buffer) buffers.set(id, buffer); else ++missing;
      }
      song = found;
      store.dropAudioExcept(ids).catch(() => {});
      if (missing) say('Some audio from last time couldn’t be read.', true);
    }
  } catch { say('This browser won’t save your work here (private window?). Export before you leave.', true); }
  engine.armedId = song.tracks.find(t => t.kind !== 'beat')?.id ?? null;
  wire();
  engine.apply();
  render();
  if (!$('#status').textContent) hint();
  requestAnimationFrame(frame);
  window.kd = { engine, buffers, get song() { return song; } };    // for the browser test
  document.body.dataset.ready = 'yes';
  if (!found) welcomeCard();
}

start().catch(error => say(`The studio didn’t start: ${error.message}`, true));
