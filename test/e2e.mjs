// End-to-end tests in real browsers (Playwright): import, find moments, edit,
// export (single and multi-range, landscape and vertical sources), the hidden-tab
// pause, touch dragging, and what each browser supports.
//
//   npm run test:e2e                         all browsers, no model downloads
//   npm run test:e2e -- --browser=firefox    one browser
//   npm run test:e2e -- --asr                also run real Whisper transcription (Chromium;
//                                            downloads ~200 MB once into test/.profile)
//
// Fixture videos are generated in Chromium on the first run (test/fixtures, git-ignored).
import { chromium, firefox, webkit } from 'playwright';
import { mkdirSync, existsSync, writeFileSync, readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { serve } from './serve.mjs';

const HERE = fileURLToPath(new URL('.', import.meta.url));
const FIX = `${HERE}fixtures/`;
const args = Object.fromEntries(process.argv.slice(2).map((a) => a.replace(/^--/, '').split('=')).map(([k, v]) => [k, v ?? true]));
const BROWSERS = { chromium, firefox, webkit };
const which = args.browser ? String(args.browser).split(',') : Object.keys(BROWSERS);
const results = [];
const log = (...a) => console.log(...a);

// ---------- fixtures ----------
async function makeFixtures(base) {
  mkdirSync(FIX, { recursive: true });
  const need = ['landscape', 'vertical'].filter((n) => !existsSync(`${FIX}${n}.webm`));
  if (!need.length) return;
  log(`Generating fixture videos: ${need.join(', ')}`);
  const b = await chromium.launch();
  const page = await b.newPage();
  await page.goto(`${base}404.html`);
  for (const name of need) {
    const [W, H] = name === 'vertical' ? [720, 1280] : [1280, 720];
    const b64 = await page.evaluate(async ({ W, H, secs }) => {
      const cv = Object.assign(document.createElement('canvas'), { width: W, height: H });
      const g = cv.getContext('2d');
      const ac = new AudioContext(), dest = ac.createMediaStreamDestination();
      const osc = ac.createOscillator(), amp = ac.createGain();
      osc.frequency.value = 220; amp.gain.value = 0; osc.connect(amp).connect(dest); osc.start();
      for (let t = 0; t < secs; t += 0.5) amp.gain.setValueAtTime(t % 1 ? 0 : 0.3, ac.currentTime + t); // beeps: speech-like on/off
      const stream = cv.captureStream(30); stream.addTrack(dest.stream.getAudioTracks()[0]);
      const rec = new MediaRecorder(stream, { mimeType: 'video/webm;codecs=vp8,opus', videoBitsPerSecond: 3e6 });
      const parts = []; rec.ondataavailable = (e) => e.data.size && parts.push(e.data);
      const stopped = new Promise((r) => { rec.onstop = r; });
      const t0 = performance.now();
      const draw = () => {
        const t = (performance.now() - t0) / 1000;
        const gr = g.createLinearGradient(0, 0, W, H); gr.addColorStop(0, '#3a6ea5'); gr.addColorStop(1, '#a5533a');
        g.fillStyle = gr; g.fillRect(0, 0, W, H);
        const x = W / 2 + Math.sin(t) * W * 0.2;
        g.fillStyle = '#e0b090'; g.beginPath(); g.arc(x, H * 0.4, Math.min(W, H) * 0.1, 0, 7); g.fill();
        g.fillStyle = '#fff'; g.font = `700 ${Math.round(H / 14)}px sans-serif`; g.fillText(`T ${t.toFixed(1)}`, 30, H - 40);
        if (t < secs) requestAnimationFrame(draw); else rec.stop();
      };
      rec.start(500); draw();
      await stopped; ac.close();
      const buf = new Uint8Array(await new Blob(parts).arrayBuffer());
      let s = ''; for (let i = 0; i < buf.length; i += 0x8000) s += String.fromCharCode(...buf.subarray(i, i + 0x8000));
      return btoa(s);
    }, { W, H, secs: 8 });
    writeFileSync(`${FIX}${name}.webm`, Buffer.from(b64, 'base64'));
  }
  await b.close();
}

// ---------- helpers that run in the page ----------
const inPage = {
  mods: `const { R, enqueue, selClip } = await import('/editor.js'); const { P, tx } = await import('/project.js');`,
};
async function waitFor(page, fn, arg, timeout = 30000, what = 'condition') {
  try { await page.waitForFunction(fn, arg, { timeout, polling: 200 }); }
  catch { throw new Error(`timed out waiting for ${what}`); }
}
async function openEdit(page, file) {
  const [chooser] = await Promise.all([page.waitForEvent('filechooser'), page.click('#pickEdit')]);
  await chooser.setFiles(file);
  await waitFor(page, () => !document.getElementById('work').hidden && document.querySelectorAll('#clips .clip').length > 0, null, 20000, 'the editor with one clip');
}
// Trim the selected clip to the given ranges and export it; returns what came out.
async function exportRanges(page, ranges, { hideAt = null, fast = false } = {}) {
  return page.evaluate(async ({ ranges, hideAt, fast }) => {
    const { R, enqueue, selClip } = await import('/editor.js'); const { P, tx } = await import('/project.js');
    const c = selClip();
    tx('test trim', (p) => { const cc = p.clips.find((x) => x.id === c.id); cc.ranges = ranges.map(([a, b], i) => ({ id: `r${i}`, src: cc.ranges[0].src, start: a, end: b })); });
    const before = R.jobs.length;
    const wasFast = R.fast; R.fast = fast;
    enqueue(selClip());
    R.fast = wasFast;
    const job = R.jobs[before];
    if (!job) throw new Error(document.getElementById('status').textContent || 'export did not start');
    const seen = { titles: [], labels: new Set() };
    if (hideAt != null) {
      await new Promise((r) => { const t = setInterval(() => { if (job.label === 'Recording' && job.progress >= hideAt) { clearInterval(t); r(); } }, 50); });
      Object.defineProperty(document, 'hidden', { configurable: true, get: () => true });
      Object.defineProperty(document, 'visibilityState', { configurable: true, get: () => 'hidden' });
      document.dispatchEvent(new Event('visibilitychange'));
      const p0 = job.progress;
      await new Promise((r) => setTimeout(r, 1500));
      seen.titles.push(document.title); seen.labels.add(job.label); seen.heldStill = Math.abs(job.progress - p0) < 0.02;
      delete document.hidden; delete document.visibilityState;
      document.dispatchEvent(new Event('visibilitychange'));
      seen.titles.push(document.title);
    }
    const t0 = performance.now(), labels = new Set();
    while (['queued', 'running'].includes(job.state)) { labels.add(job.label); await new Promise((r) => setTimeout(r, 200)); if (performance.now() - t0 > 120000) throw new Error('export took over 2 minutes'); }
    const ms = performance.now() - t0;
    if (job.state !== 'ready') throw new Error(`export ${job.state}: ${job.error || ''}`);
    // measure the file
    const v = document.createElement('video'); v.muted = true; v.src = job.url;
    await new Promise((res, rej) => { v.onloadedmetadata = res; v.onerror = () => rej(new Error('the exported file does not play in this browser')); });
    if (!Number.isFinite(v.duration)) { v.currentTime = 1e9; await new Promise((r) => { v.ondurationchange = r; setTimeout(r, 3000); }); }
    const dur = v.duration;
    v.currentTime = Math.min(1, dur / 2); await new Promise((r) => { v.onseeked = r; setTimeout(r, 3000); });
    const cv = Object.assign(document.createElement('canvas'), { width: 36, height: 64 });
    const g = cv.getContext('2d'); g.drawImage(v, 0, 0, 36, 64);
    const px = (x, y) => { const d = g.getImageData(x, y, 1, 1).data; return d[0] + d[1] + d[2]; };
    return { ms, jobLabels: [...labels], dur, w: v.videoWidth, h: v.videoHeight, size: job.blob.size, mime: job.blob.type, corners: [px(1, 1), px(34, 1), px(1, 62), px(34, 62)], seen: { ...seen, labels: [...seen.labels] } };
  }, { ranges, hideAt, fast });
}
const near = (a, b, tol) => Math.abs(a - b) <= tol;

// ---------- the tests ----------
async function runBrowser(name, base) {
  const type = BROWSERS[name];
  let browser;
  try { browser = await type.launch(); } catch (e) { results.push({ browser: name, test: 'launch', status: 'fail', note: e.message.split('\n')[0] }); return; }
  const ctx = await browser.newContext({ viewport: { width: 1440, height: 900 }, hasTouch: name === 'chromium' });
  const page = await ctx.newPage();
  const errors = [];
  page.on('pageerror', (e) => errors.push(e.message));
  page.on('console', (m) => { if (m.type() === 'error' && !/favicon|Failed to load resource/.test(m.text())) errors.push(m.text()); });
  const t = async (test, fn) => {
    const t0 = Date.now(); errors.length = 0;
    try {
      const note = await fn();
      if (errors.length) throw new Error(`page errors: ${errors.slice(0, 2).join(' | ')}`);
      results.push({ browser: name, test, status: note?.skip ? 'skip' : 'pass', note: note?.skip || note || '', ms: Date.now() - t0 });
    } catch (e) { results.push({ browser: name, test, status: 'fail', note: e.message.split('\n')[0], ms: Date.now() - t0 }); }
    log(`  ${results.at(-1).status.padEnd(4)} ${test} ${results.at(-1).note ? '· ' + results.at(-1).note : ''}`);
  };
  log(`\n${name} ${browser.version()}`);
  const fresh = async () => { await page.goto(base); await page.evaluate(() => { localStorage.clear(); }); await page.goto(base); };

  let caps = {};
  await t('home page loads', async () => {
    await fresh();
    await page.waitForSelector('#pickShorts');
    caps = await page.evaluate(async () => {
      const { exportMime } = await import('/export.js');
      const { fastSupported } = await import('/fastexport.js').catch(() => ({ fastSupported: () => false }));
      return { exportMime, fast: fastSupported(), webgpu: !!navigator.gpu, worker: typeof Worker, wasm: typeof WebAssembly };
    });
    return `export: ${caps.exportMime || 'none'} · fast export: ${caps.fast ? 'yes' : 'no'} · WebGPU: ${caps.webgpu ? 'yes' : 'no'}`;
  });

  const noAudio = await page.evaluate(() => !window.AudioContext);
  const NOAUDIO = 'this browser build has no AudioContext (Playwright WebKit on Windows), so media cannot open; the app says so on the home page';
  await t('sample podcast: moments found and clean', async () => {
    if (noAudio) return { skip: NOAUDIO };
    await page.click('#trySample');
    await waitFor(page, () => document.querySelectorAll('#clips .clip').length >= 2, null, 30000, 'the clips (Auto: about 1 per 2 min)');
    const clips = await page.evaluate(async () => { const { P } = await import('/project.js'); return P.project.clips.map((c) => ({ title: c.title, s: c.ranges[0].start, e: c.ranges[0].end })); });
    const titles = clips.map((c) => c.title).join(' / ');
    if (!/worst mistake/i.test(titles) || !/work for free/i.test(titles)) throw new Error(`unexpected picks: ${titles}`);
    if (clips.some((c) => /…$/.test(c.title) && c.title.split(' ').length < 6)) throw new Error(`a title is cut too short: ${titles}`);
    return `${clips.length} clips: ${titles}`;
  });

  await t('play button: click plays and pauses', async () => {
    if (noAudio) return { skip: NOAUDIO };
    await page.click('#playBtn'); await page.waitForTimeout(600);
    const a = await page.getAttribute('#playBtn', 'aria-label');
    await page.click('#playBtn'); await page.waitForTimeout(300);
    const b = await page.getAttribute('#playBtn', 'aria-label');
    if (a !== 'Pause' || b !== 'Play') throw new Error(`labels went ${a} → ${b}`);
  });

  await t('click a caption: dock + inspector', async () => {
    if (noAudio) return { skip: NOAUDIO };
    await page.evaluate(async () => { const { goTo } = await import('/editor.js'); await goTo(2); });
    await page.waitForTimeout(300);
    const box = await page.evaluate(async () => {
      const { R } = await import('/editor.js');
      const h = R.hits?.findLast((x) => x.kind === 'caption'); if (!h) return null;
      const cv = document.getElementById('out'), r = cv.getBoundingClientRect(), [W, H] = R.hitWH, k = Math.min(r.width / W, r.height / H);
      return { x: r.left + (r.width - W * k) / 2 + (h.x + h.w / 2) * k, y: r.top + (r.height - H * k) / 2 + (h.y + h.h / 2) * k };
    });
    if (!box) throw new Error('no caption on screen');
    await page.mouse.click(box.x, box.y);
    await page.waitForSelector('#elDock:not([hidden])', { timeout: 3000 });
    const tab = await page.getAttribute('#itCaptions', 'aria-selected');
    if (tab !== 'true') throw new Error('the Captions panel did not open');
    await page.keyboard.press('Escape');
  });

  await t('touch: drag a caption and a timeline edge', async () => {
    if (name !== 'chromium') return { skip: 'real touch input is only scripted in Chromium' };
    const cdp = await ctx.newCDPSession(page);
    const drag = async (x0, y0, x1, y1) => {
      await cdp.send('Input.dispatchTouchEvent', { type: 'touchStart', touchPoints: [{ x: x0, y: y0 }] });
      for (let i = 1; i <= 8; i++) await cdp.send('Input.dispatchTouchEvent', { type: 'touchMove', touchPoints: [{ x: x0 + (x1 - x0) * i / 8, y: y0 + (y1 - y0) * i / 8 }] });
      await cdp.send('Input.dispatchTouchEvent', { type: 'touchEnd', touchPoints: [] });
    };
    const st = await page.evaluate(async () => {
      const { R, selClip } = await import('/editor.js'); const { effStyle } = await import('/project.js');
      const h = R.hits.findLast((x) => x.kind === 'caption');
      const cv = document.getElementById('out'), r = cv.getBoundingClientRect(), [W, H] = R.hitWH, k = Math.min(r.width / W, r.height / H);
      const tl = document.getElementById('timeline').getBoundingClientRect();
      const c = selClip();
      return { y: effStyle(c).y, end: c.ranges[0].end, x: r.left + (r.width - W * k) / 2 + (h.x + h.w / 2) * k, cy: r.top + (r.height - H * k) / 2 + (h.y + h.h / 2) * k, tlRight: tl.right - 24 - 2, tlMid: tl.top + 18 + (tl.height - 44) / 2 };
    });
    await drag(st.x, st.cy, st.x, st.cy - 80);
    await page.waitForTimeout(200);
    // the end edge of the only block sits at the right of a fitted timeline (24 px gutter)
    const tlEdge = await page.evaluate(async () => { const tl = document.getElementById('timeline'); const r = tl.getBoundingClientRect(); return { x: r.left + r.width - 24 + 1, y: r.top + 18 + (r.height - 44) / 2 }; });
    await drag(tlEdge.x - 2, tlEdge.y, tlEdge.x - 120, tlEdge.y);
    await page.waitForTimeout(200);
    const after = await page.evaluate(async () => { const { selClip } = await import('/editor.js'); const { effStyle } = await import('/project.js'); const c = selClip(); return { y: effStyle(c).y, end: c.ranges[0].end }; });
    const problems = [];
    if (!(after.y < st.y - 0.02)) problems.push(`caption did not move (y ${st.y} → ${after.y})`);
    if (!(after.end < st.end - 1)) problems.push(`timeline edge did not trim (end ${st.end.toFixed(1)} → ${after.end.toFixed(1)})`);
    if (problems.length) throw new Error(problems.join('; '));
    return `caption y ${st.y} → ${after.y.toFixed(2)}, end ${st.end.toFixed(1)} → ${after.end.toFixed(1)} s`;
  });

  const exportable = !!caps.exportMime;
  for (const [label, file] of [['landscape', 'landscape.webm'], ['vertical', 'vertical.webm']]) {
    let opened = false;
    await t(`edit a ${label} video: import`, async () => {
      if (noAudio) return { skip: NOAUDIO };
      await fresh(); await openEdit(page, `${FIX}${file}`); opened = true;
      const src = await page.evaluate(async () => { const { P } = await import('/project.js'); const s = P.project.sources[0]; return { s, clipEnd: P.project.clips[0].ranges[0].end, layout: P.project.defaults.layout }; });
      if (!(src.s.duration > 7)) throw new Error(`duration read as ${src.s.duration} s (WebM without a duration header)`);
      if (!near(src.clipEnd, src.s.duration, 0.05)) throw new Error(`the whole-video clip ends at ${src.clipEnd} s`);
      if (label === 'vertical' && src.layout !== 'crop') throw new Error(`vertical source got layout ${src.layout}`);
      return `${src.s.width}×${src.s.height}, ${src.s.duration.toFixed(1)} s, layout ${src.layout}`;
    });
    if (!opened) continue;
    await t(`edit a ${label} video: export 3 s`, async () => {
      if (!exportable) return { skip: 'this browser has no MediaRecorder video format; the app says so when you export' };
      const out = await exportRanges(page, [[1, 4]]);
      const p = [];
      if (out.w !== 1080 || out.h !== 1920) p.push(`size ${out.w}×${out.h}`);
      if (!near(out.dur, 3, 0.6)) p.push(`duration ${out.dur.toFixed(2)} s`);
      if (out.corners.some((c) => c < 30)) p.push(`black corners ${out.corners}`);
      if (p.length) throw new Error(p.join('; '));
      return `${out.w}×${out.h}, ${out.dur.toFixed(2)} s, ${(out.size / 1e6).toFixed(2)} MB ${out.mime}`;
    });
  }
  await t('multi-range export joins ranges', async () => {
    if (!exportable) return { skip: 'no MediaRecorder video format' };
    const out = await exportRanges(page, [[0.5, 2], [5, 6.5]]);
    if (!near(out.dur, 3, 0.6)) throw new Error(`duration ${out.dur.toFixed(2)} s, expected 3`);
    return `${out.dur.toFixed(2)} s from two ranges`;
  });
  await t('background-safe export (WebCodecs): exact length', async () => {
    if (!caps.fast) return { skip: 'this browser has no WebCodecs encoder; the setting is hidden' };
    const out = await exportRanges(page, [[0.5, 2], [5, 6.5]], { fast: true });
    const p = [];
    if (out.w !== 1080 || out.h !== 1920) p.push(`size ${out.w}×${out.h}`);
    if (!near(out.dur, 3, 0.15)) p.push(`duration ${out.dur.toFixed(2)} s, expected 3`);
    if (out.corners.some((c) => c < 30)) p.push(`black corners ${out.corners}`);
    if (p.length) throw new Error(p.join('; '));
    return `${out.dur.toFixed(2)} s in ${(out.ms / 1000).toFixed(1)} s, ${out.mime}`;
  });
  await t('hidden tab pauses the export, title says so', async () => {
    if (!exportable) return { skip: 'no MediaRecorder video format' };
    const out = await exportRanges(page, [[0.5, 4.5]], { hideAt: 0.2 });
    const p = [];
    if (!/Export paused/.test(out.seen.titles[0] || '')) p.push(`hidden title was "${out.seen.titles[0]}"`);
    if (/Export paused/.test(out.seen.titles[1] || '')) p.push('title stayed "paused" after coming back');
    if (!out.seen.labels.includes('Paused') || !out.seen.heldStill) p.push(`export kept going while hidden (${out.seen.labels})`);
    if (!near(out.dur, 4, 0.7)) p.push(`duration ${out.dur.toFixed(2)} s, expected 4`);
    if (p.length) throw new Error(p.join('; '));
    return `paused, resumed, ${out.dur.toFixed(2)} s`;
  });
  await t('unsupported features are explained', async () => {
    const msg = await page.evaluate(async () => {
      const out = [];
      if (!document.getElementById('gpuNote').hidden) out.push(document.getElementById('gpuNote').textContent.trim());
      if (!document.getElementById('exportNote').hidden) out.push(document.getElementById('exportNote').textContent.trim());
      return out;
    });
    await fresh();
    const home = await page.evaluate(() => ['gpuNote', 'exportNote'].map((id) => document.getElementById(id)).filter((e) => !e.hidden).map((e) => e.textContent.trim()));
    if (!caps.exportMime && !home.some((m) => /export/i.test(m))) throw new Error('no export but the home page does not say so');
    if (!caps.webgpu && !home.some((m) => /slower/i.test(m) && /AI/.test(m))) throw new Error(`no WebGPU, but the home page does not explain slower transcription and no AI picking (${home.join(' | ') || 'nothing shown'})`);
    return home.join(' | ') || msg.join(' | ') || 'everything is supported';
  });

  if (args.asr && name === 'chromium') {
    await ctx.close(); await browser.close();
    mkdirSync(`${HERE}.profile`, { recursive: true });
    const pctx = await chromium.launchPersistentContext(`${HERE}.profile`, { viewport: { width: 1440, height: 900 } });
    const pg = pctx.pages()[0] || await pctx.newPage();
    pg.on('pageerror', (e) => errors.push(e.message));
    const tt = async (test, fn) => { const t0 = Date.now(); try { results.push({ browser: name, test, status: 'pass', note: await fn(), ms: Date.now() - t0 }); } catch (e) { results.push({ browser: name, test, status: 'fail', note: e.message.split('\n')[0], ms: Date.now() - t0 }); } log(`  ${results.at(-1).status} ${test} · ${results.at(-1).note}`); };
    await tt('real transcription + moments (Whisper)', async () => {
      await pg.goto(base);
      await pg.click('#settingsToggle'); // the options sit in a panel that starts closed
      await pg.selectOption('#finder', 'instant'); await pg.selectOption('#quality', 'fast');
      const [ch] = await Promise.all([pg.waitForEvent('filechooser'), pg.click('#pickShorts')]);
      await ch.setFiles(`${HERE}podcast.wav`);
      const t0 = Date.now();
      await pg.waitForFunction(() => document.querySelectorAll('#clips .clip').length > 0 || /went wrong|No speech/.test(document.getElementById('status').textContent), null, { timeout: 30 * 60000, polling: 1000 });
      const r = await pg.evaluate(async () => { const { P } = await import('/project.js'); const segs = Object.values(P.project.segments)[0] || []; return { n: P.project.clips.length, titles: P.project.clips.map((c) => c.title), text: segs.map((s) => s.text).join(' '), status: document.getElementById('status').textContent }; });
      if (!r.n) throw new Error(r.status);
      if (!/mistake/i.test(r.text)) throw new Error('the transcript is missing the planted words');
      return `${Math.round((Date.now() - t0) / 1000)} s, ${r.n} clips: ${r.titles.join(' / ')}`;
    });
    await pctx.close();
    return;
  }
  await browser.close();
}

const { server, url } = await serve();
try {
  await makeFixtures(url);
  for (const b of which) await runBrowser(b, url);
} finally { server.close(); }
const fails = results.filter((r) => r.status === 'fail');
log(`\n${results.filter((r) => r.status === 'pass').length} passed, ${fails.length} failed, ${results.filter((r) => r.status === 'skip').length} skipped`);
writeFileSync(`${HERE}e2e-results.json`, JSON.stringify(results, null, 2));
process.exit(fails.length ? 1 : 0);
