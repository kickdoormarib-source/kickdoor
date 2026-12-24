// Drives the studio in Chromium with a fake microphone.  Run: node tests/studio/browser.test.cjs [screenshot-folder]
const { chromium } = require('playwright');
const http = require('http'), fs = require('fs'), path = require('path'), assert = require('assert/strict');

const root = path.resolve(__dirname, '../..');
const shots = process.argv[2];
const types = { '.html': 'text/html', '.js': 'text/javascript', '.css': 'text/css', '.png': 'image/png', '.jpg': 'image/jpeg', '.json': 'application/json' };
const server = http.createServer((req, res) => {
  let file = path.join(root, decodeURIComponent(req.url.split('?')[0]));
  if (fs.existsSync(file) && fs.statSync(file).isDirectory()) file = path.join(file, 'index.html');
  if (!file.startsWith(root) || !fs.existsSync(file)) { res.writeHead(404); return res.end(); }
  res.writeHead(200, { 'content-type': types[path.extname(file)] || 'application/octet-stream' });
  fs.createReadStream(file).pipe(res);
});

(async () => {
  await new Promise(done => server.listen(0, done));
  const base = `http://localhost:${server.address().port}`;
  const browser = await chromium.launch({ args: ['--use-fake-ui-for-media-stream', '--use-fake-device-for-media-stream', '--autoplay-policy=no-user-gesture-required'] });
  const context = await browser.newContext({ permissions: ['microphone'], viewport: { width: 1440, height: 860 }, acceptDownloads: true, deviceScaleFactor: shots ? 2 : 1 });
  const page = await context.newPage();
  const errors = [];
  page.on('pageerror', e => errors.push(e.message));
  page.on('console', m => { if (m.type() === 'error' && !/fonts\.g|ERR_|Failed to load resource/.test(m.text())) errors.push(m.text()); });
  const song = () => page.evaluate(() => structuredClone(window.kd.song));
  const wait = ms => page.waitForTimeout(ms);
  const step = name => console.log('ok -', name);

  await page.goto(`${base}/`);
  await page.click('#skip');
  await page.click('nav a:has-text("Studio")');
  await page.waitForSelector('body[data-ready]');
  assert.match(page.url(), /\/studio\/$/);
  step('the Studio link in the site menu opens the studio');
  errors.length = 0;    // the home page's outside music embed logs its own errors
  await page.click('button:has-text("TRY THE DEMO BEAT")');
  await page.waitForFunction(() => window.kd.song.tracks[0].clips.length === 1);
  step('loads and takes the demo beat');

  // Record with a count-in at 140 bpm (1.7 s), then about 3 s of singing.
  await page.click('#record');
  await wait(1900 + 3000);
  await page.click('#stop');
  await page.waitForFunction(() => window.kd.song.tracks[1].takes.length === 1);
  let s = await song();
  const take = s.tracks[1].takes[0];
  assert.equal(take.start, 0);
  assert.ok(take.length > 2.5 && take.length < 4, `take length ${take.length}`);
  const loud = await page.evaluate(() => window.kd.buffers.get(window.kd.song.tracks[1].takes[0].audioId).getChannelData(0).reduce((p, x) => Math.max(p, Math.abs(x)), 0));
  assert.ok(loud > 0.01, `mic audio peak ${loud}`);
  step('records a take from the mic at the right place');

  // Second take, then comp: use the first take for the first second again.
  await page.click('#toStart');    // like the Mac app, the playhead stays where you stopped
  await page.click('#record'); await wait(1900 + 1500); await page.click('#stop');
  await page.waitForFunction(() => window.kd.song.tracks[1].takes.length === 2);
  s = await song();
  assert.equal(s.tracks[1].clips[0].takeId, s.tracks[1].takes[1].id);
  await page.click('button:has-text("TAKES 2")');
  const lane = page.locator('.row.take canvas').first();
  const box = await lane.boundingBox();
  await page.mouse.move(box.x + 2, box.y + 30); await page.mouse.down();
  await page.mouse.move(box.x + 60, box.y + 30, { steps: 5 }); await page.mouse.up();
  s = await song();
  assert.equal(s.tracks[1].clips[0].takeId, s.tracks[1].takes[0].id);
  step('a second take replaces the first, and dragging a take lane brings part of it back');

  await page.click('#undo');
  assert.equal((await song()).tracks[1].clips[0].takeId, s.tracks[1].takes[1].id);
  await page.click('#redo');
  step('undo and redo');

  // Split at the playhead.
  await page.evaluate(() => window.kd.engine.seek(2));
  const before = (await song()).tracks[1].clips.length;
  await page.click('#split');
  assert.equal((await song()).tracks[1].clips.length, before + 1);
  step('split');

  // Loop recording: a 1-bar loop gives a take per pass.
  await page.evaluate(() => { const k = window.kd; k.song.range = [0, 240 / k.song.bpm]; k.song.countIn = false; k.engine.seek(0); });
  await page.click('#loop');
  const had = (await song()).tracks[1].takes.length;
  await page.click('#record'); await wait(4200); await page.click('#stop');
  await page.waitForFunction(n => window.kd.song.tracks[1].takes.length >= n + 2, had);
  await page.click('#loop');
  step('loop recording makes a take for each pass');

  // Mixer: effects, sends, faders and meters.
  await page.click('button.tab[data-view=mixer]');
  const vocal = page.locator('.strip').nth(1);
  await vocal.locator('button:has-text("EQ")').click();
  await page.locator('.strip').nth(1).locator('button:has-text("COMP")').click();
  await page.locator('.strip').nth(1).locator('input[aria-label=Reverb]').fill('-12');
  await page.click('#play'); await wait(1500);
  const level = await page.evaluate(() => Math.max(...window.kd.engine.master.peaks, window.kd.engine.peak(window.kd.engine.graph.track(window.kd.song.tracks[0].id).analyser)));
  assert.ok(level > 0.01, `playing level ${level}`);
  assert.notEqual(await page.locator('#lufs-now').textContent(), '-');
  if (shots) await page.screenshot({ path: path.join(shots, 'studio-mixer.png') });
  await page.click('#stop');
  step('mixer plays, meters move, loudness reads');

  // Export a WAV and check what is in it.
  await page.click('#export');
  const [download] = await Promise.all([page.waitForEvent('download'), page.click('dialog button.solid')]);
  const wav = fs.readFileSync(await download.path());
  assert.equal(wav.toString('ascii', 0, 4), 'RIFF');
  assert.equal(wav.readUInt16LE(34), 24);
  let peak = 0;
  for (let i = 44; i + 2 < wav.length; i += 3) peak = Math.max(peak, Math.abs(wav.readIntLE(i, 3)) / 8388607);
  assert.ok(peak > 0.2 && peak <= 0.892, `export peak ${peak}`);
  const seconds = (wav.length - 44) / (48000 * 6);
  assert.ok(seconds > 27, `export length ${seconds}`);
  step(`exports a WAV (${seconds.toFixed(1)} s, peak ${peak.toFixed(2)}, held under the -1 dB ceiling)`);

  // Saved on the device: reload and it is all still there.
  await page.click('button.tab[data-view=tracks]');
  await page.waitForFunction(() => document.querySelector('#saveState').textContent === 'Saved on this device');
  const kept = await song();
  await page.reload();
  await page.waitForSelector('body[data-ready]');
  const again = await song();
  assert.deepEqual(again.tracks.map(t => [t.takes.length, t.clips.length]), kept.tracks.map(t => [t.takes.length, t.clips.length]));
  assert.ok(await page.evaluate(() => window.kd.song.tracks.every(t => t.clips.every(c => window.kd.buffers.has(c.audioId)))));
  assert.equal(await page.locator('dialog[open]').count(), 0);
  step('everything is still there after a reload');

  if (shots) {
    await page.click('button:has-text("TAKES")');
    await page.click('#fit'); await wait(600);
    await page.screenshot({ path: path.join(shots, 'studio-tracks.png') });
    const phone = await browser.newContext({ viewport: { width: 390, height: 844 }, deviceScaleFactor: 2, isMobile: true, hasTouch: true });
    const p = await phone.newPage();
    p.on('pageerror', e => errors.push('phone: ' + e.message));
    await p.goto(`${base}/studio/`); await p.waitForSelector('body[data-ready]');
    await p.screenshot({ path: path.join(shots, 'studio-phone-start.png') });
    await p.click('button:has-text("TRY THE DEMO BEAT")'); await p.waitForFunction(() => window.kd.song.tracks[0].clips.length === 1); await p.waitForTimeout(500);
    await p.screenshot({ path: path.join(shots, 'studio-phone.png') });
    await phone.close();
  }

  assert.deepEqual(errors, []);
  step('no errors in the page');
  await browser.close(); server.close();
})().catch(e => { console.error('FAIL:', e.message, (e.stack.match(/browser.test.cjs:\d+/) || [''])[0]); process.exit(1); });
