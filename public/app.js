/* FPV Latency Meter: flash test + frame-exact video analysis. Runs fully client-side. */
'use strict';
(() => {
const $ = s => document.querySelector(s);
const sleep = ms => new Promise(r => setTimeout(r, ms));
const clamp = (v, a, b) => Math.min(b, Math.max(a, v));
const num = (sel, d) => { const v = parseFloat($(sel).value); return Number.isFinite(v) ? v : d; };
const COL = { ref: '#338ced', fpv: '#e76624', ink: '#efefef', ink2: '#9c9c9c', grid: '#303030', axis: '#474747', surface: '#191919' };
const store = {
  get(k, d) { try { const v = localStorage.getItem('fpvlat.' + k); return v == null ? d : JSON.parse(v); } catch { return d; } },
  set(k, v) { try { localStorage.setItem('fpvlat.' + k, JSON.stringify(v)); } catch { /* storage unavailable */ } },
};
const fmt = (v, d = 1) => (v == null || !Number.isFinite(v)) ? '–' : v.toFixed(d);

/* ================================ Tabs ================================ */
function route() {
  const t = location.hash === '#calc' ? 'calc' : 'test';
  $('#page-test').hidden = t !== 'test';
  $('#page-calc').hidden = t !== 'calc';
  $('#tab-test').classList.toggle('active', t === 'test');
  $('#tab-calc').classList.toggle('active', t === 'calc');
  $('#tab-test').setAttribute('aria-selected', t === 'test');
  $('#tab-calc').setAttribute('aria-selected', t === 'calc');
  if (t === 'calc') requestAnimationFrame(redrawAll);
}
window.addEventListener('hashchange', route);

/* ============================== Flash test ============================= */
const F = { on: false, raf: 0, white: false, next: 0, count: 0, wake: null };
['fWhite', 'fBlackMin', 'fBlackMax'].forEach(id => {
  const el = $('#' + id); el.value = store.get(id, el.value);
  el.addEventListener('change', () => store.set(id, el.value));
});
$('#fCounter').checked = store.get('fCounter', false);
$('#fCounter').addEventListener('change', e => store.set('fCounter', e.target.checked));

async function startFlash() {
  const st = $('#flashStage');
  const white = clamp(num('#fWhite', 250), 30, 5000);
  let bmin = clamp(num('#fBlackMin', 450), 50, 10000), bmax = clamp(num('#fBlackMax', 900), 50, 10000);
  if (bmax < bmin) [bmin, bmax] = [bmax, bmin];
  st.hidden = false; st.style.background = '#000';
  F.on = true; F.count = 0; F.white = false;
  const cnt = $('#flashCount'); cnt.hidden = !$('#fCounter').checked; cnt.textContent = '';
  const hint = $('#flashHint'); hint.style.opacity = 1; setTimeout(() => { hint.style.opacity = 0; }, 1200);
  try { F.wake = await navigator.wakeLock?.request('screen'); } catch { F.wake = null; }
  F.next = performance.now() + 2500; // black pre-roll
  const loop = now => {
    if (!F.on) return;
    if (now >= F.next) {
      F.white = !F.white;
      st.style.background = F.white ? '#fff' : '#000';
      if (F.white) { F.count++; cnt.textContent = F.count; }
      F.next = now + (F.white ? white : bmin + Math.random() * (bmax - bmin));
    }
    F.raf = requestAnimationFrame(loop);
  };
  F.raf = requestAnimationFrame(loop);
}
function stopFlash() {
  if (!F.on) return;
  F.on = false; cancelAnimationFrame(F.raf);
  $('#flashStage').hidden = true;
  try { F.wake?.release?.(); } catch { /* ignore */ }
  F.wake = null;
  $('#flashSummary').textContent = `Last run: ${F.count} flash${F.count === 1 ? '' : 'es'}.` + (F.count < 15 ? ' Aim for at least 20 for a steady average.' : '');
}
$('#startFlash').addEventListener('click', startFlash);
$('#flashStage').addEventListener('pointerdown', stopFlash);
document.addEventListener('keydown', e => { if (F.on && (e.key === 'Escape' || e.key === ' ' || e.key === 'Enter')) { e.preventDefault(); stopFlash(); } });

/* ============================ Video source ============================ */
// V holds the loaded video. Frames are addressed by presentation index p (0..n-1).
let V = null;

function parseMp4(buf) {
  return new Promise((resolve, reject) => {
    const f = MP4Box.createFile();
    let done = false;
    f.onError = e => { if (!done) { done = true; reject(new Error(String(e))); } };
    f.onReady = info => {
      const t = info.videoTracks[0];
      if (!t) { done = true; reject(new Error('No video track found')); return; }
      f.setExtractionOptions(t.id, null, { nbSamples: t.nb_samples });
      f.onSamples = (id, user, samples) => { if (!done) { done = true; resolve({ file: f, info, track: t, samples }); } };
      f.start();
    };
    buf.fileStart = 0;
    f.appendBuffer(buf);
    f.flush();
    setTimeout(() => { if (!done) { done = true; reject(new Error('Could not read the video container')); } }, 20000);
  });
}

function decoderConfig(p) {
  const trak = p.file.getTrackById(p.track.id);
  const codec = p.track.codec;
  const cfg = { codec: codec.startsWith('vp08') ? 'vp8' : codec, codedWidth: p.track.video.width, codedHeight: p.track.video.height };
  if (/^(avc|hev|hvc)/.test(codec)) {
    for (const e of trak.mdia.minf.stbl.stsd.entries) {
      const box = e.avcC || e.hvcC;
      if (box) {
        const ds = new DataStream(undefined, 0, DataStream.BIG_ENDIAN);
        box.write(ds);
        cfg.description = new Uint8Array(ds.buffer, 8); // strip box header
        break;
      }
    }
  }
  return cfg;
}

function rotFromMatrix(m) {
  if (!m) return 0;
  const deg = Math.round(Math.atan2(m[1] / 65536, m[0] / 65536) * 180 / Math.PI / 90) * 90;
  return ((deg % 360) + 360) % 360;
}

function median(arr) {
  if (!arr.length) return NaN;
  const s = Float64Array.from(arr).sort();
  const m = s.length >> 1;
  return s.length % 2 ? s[m] : (s[m - 1] + s[m]) / 2;
}

function fpsFromSamples(samples) {
  const t = samples.map(s => s.cts / s.timescale).sort((a, b) => a - b);
  const d = [];
  for (let i = 1; i < t.length; i++) if (t[i] > t[i - 1]) d.push(t[i] - t[i - 1]);
  const md = median(d);
  return md > 0 ? 1 / md : 30;
}

function buildWebCodecs(p, cfg) {
  const s = p.samples, n = s.length;
  const ts = s.map(x => Math.round(x.cts * 1e6 / x.timescale));
  const pres = [...Array(n).keys()].sort((a, b) => ts[a] - ts[b]);
  const tsToPres = new Map(); pres.forEach((d, i) => tsToPres.set(ts[d], i));
  return {
    mode: 'wc', cfg, samples: s, ts, pres, tsToPres, n,
    rawW: p.track.video.width, rawH: p.track.video.height,
    rot: rotFromMatrix(p.track.matrix), codec: p.track.codec,
    fileFps: fpsFromSamples(s),
    key: keyFlags(p, cfg),
  };
}

// Real keyframes from the NAL unit types (some files mark every frame, or the wrong frames, as sync).
function keyFlags(p, cfg) {
  const s = p.samples, codec = p.track.codec;
  const sync = s.map(x => !!x.is_sync);
  const avc = /^avc/.test(codec), hevc = /^(hev|hvc)/.test(codec), d = cfg.description;
  if (!(avc || hevc) || !d || d.length < 23) return sync;
  const L = ((avc ? d[4] : d[21]) & 3) + 1;
  const key = s.map(x => {
    const b = x.data;
    for (let o = 0; o + L < b.length;) {
      let n = 0; for (let i = 0; i < L; i++) n = n * 256 + b[o + i];
      const h = b[o + L];
      if (avc ? (h & 31) === 5 : (((h >> 1) & 63) >= 16 && ((h >> 1) & 63) <= 21)) return true;
      if (n <= 0) break;
      o += L + n;
    }
    return false;
  });
  return key.some(Boolean) ? key : sync;
}

async function buildElement(file, parsed) {
  const v = document.createElement('video');
  v.muted = true; v.playsInline = true; v.preload = 'auto';
  v.style.cssText = 'position:fixed;left:0;top:0;width:4px;height:4px;opacity:0;pointer-events:none';
  document.body.append(v);
  v.src = URL.createObjectURL(file);
  await new Promise((res, rej) => {
    v.onloadeddata = res;
    v.onerror = () => rej(new Error('cannot-decode'));
    setTimeout(() => rej(new Error('cannot-decode')), 15000);
  });
  let fps, n;
  if (parsed) { fps = fpsFromSamples(parsed.samples); n = parsed.samples.length; }
  else { fps = await estimateFps(v); n = Math.max(1, Math.floor(v.duration * fps)); }
  return { mode: 'el', video: v, n, rawW: v.videoWidth, rawH: v.videoHeight, rot: 0, fileFps: fps, codec: parsed?.track.codec || 'unknown' };
}

async function estimateFps(v) {
  if (!v.requestVideoFrameCallback) return 30;
  const times = [];
  await new Promise(res => {
    const cb = (now, md) => { times.push(md.mediaTime); if (times.length < 20) v.requestVideoFrameCallback(cb); else res(); };
    v.requestVideoFrameCallback(cb);
    v.play().catch(res);
    setTimeout(res, 3000);
  });
  v.pause(); v.currentTime = 0;
  const d = []; for (let i = 1; i < times.length; i++) if (times[i] > times[i - 1]) d.push(times[i] - times[i - 1]);
  const md = median(d);
  return md > 0 ? 1 / md : 30;
}

function waitDequeue(dec) {
  return new Promise(r => {
    let done = false; const fin = () => { if (!done) { done = true; r(); } };
    try { dec.addEventListener('dequeue', fin, { once: true }); } catch { /* old browser */ }
    setTimeout(fin, 15);
  });
}

// Decode samples in decode order [d0..d1]; cb(frame, presIdx) for every output frame.
async function decodeRange(d0, d1, cb, onProgress) {
  let err = null;
  const dec = new VideoDecoder({
    output: f => { try { if (!err) cb(f, V.tsToPres.get(f.timestamp)); } catch (e) { err = e; } finally { f.close(); } },
    error: e => { err = err || e; },
  });
  dec.configure(V.cfg);
  for (let d = d0; d <= d1 && !err; d++) {
    const s = V.samples[d];
    dec.decode(new EncodedVideoChunk({
      type: d === d0 || V.key[d] ? 'key' : 'delta', timestamp: V.ts[d],
      duration: Math.round(s.duration * 1e6 / s.timescale), data: s.data,
    }));
    while (dec.decodeQueueSize > 8 && !err) await waitDequeue(dec);
    if (onProgress && (d & 31) === 0) { onProgress((d - d0) / (d1 - d0 + 1)); await sleep(0); }
  }
  if (!err) { try { await dec.flush(); } catch (e) { err = err || e; } }
  try { dec.close(); } catch { /* already closed */ }
  if (err) throw err;
}

async function seekElement(p) {
  const v = V.video;
  const t = Math.min((p + 0.5) / V.fileFps, Math.max(0, v.duration - 0.0005));
  await new Promise(res => {
    const done = () => { v.removeEventListener('seeked', done); res(); };
    v.addEventListener('seeked', done);
    v.currentTime = t;
    setTimeout(done, 3000);
  });
  if (v.requestVideoFrameCallback) await Promise.race([new Promise(r => v.requestVideoFrameCallback(() => r())), sleep(80)]);
}

// Only one decode job at a time: hardware decoders fail when too many run at once.
let decLock = Promise.resolve();
function locked(fn) { const run = decLock.then(fn, fn); decLock = run.catch(() => {}); return run; }
const keyAtOrBefore = d => { while (d > 0 && !V.key[d]) d--; return Math.max(0, d); };
const keyAfter = d => { d++; while (d < V.n && !V.key[d]) d++; return d; };

// Call fn(source, p) for each presentation index in `list`. The source is only valid during the call.
// On a decoder error it restarts from another keyframe and keeps going; frames it still can't get are skipped.
function forFrames(list, fn, onProgress) {
  if (!list.length) return Promise.resolve();
  stopPlay();
  return locked(async () => {
    if (V.mode !== 'wc') {
      const sorted = [...list].sort((a, b) => a - b);
      for (let i = 0; i < sorted.length; i++) {
        await seekElement(sorted[i]);
        fn(V.video, sorted[i]);
        if (onProgress && (i & 7) === 0) onProgress(i / sorted.length);
      }
      return;
    }
    const want = new Set(list), got = new Set(), skipped = new Set();
    let dmax = -1; for (const p of list) dmax = Math.max(dmax, V.pres[p]);
    const firstMissing = () => { let m = Infinity; for (const p of want) if (!got.has(p) && !skipped.has(p)) m = Math.min(m, V.pres[p]); return m; };
    const tried = new Set();
    let start = keyAtOrBefore(firstMissing()), lastErr = null;
    for (let attempt = 0; attempt < 8 && start <= dmax; attempt++) {
      tried.add(start);
      try {
        await decodeRange(start, dmax, (f, p) => { if (want.has(p) && !got.has(p)) { got.add(p); fn(f, p); } }, onProgress);
        lastErr = null;
      } catch (e) { lastErr = e; }
      const fm = firstMissing();
      if (fm === Infinity) break;
      // Next try: the keyframe before the first missing frame, else one keyframe earlier, else skip ahead.
      let next = keyAtOrBefore(fm);
      if (tried.has(next)) next = keyAtOrBefore(Math.max(0, Math.min(...tried) - 1));
      if (tried.has(next)) { next = keyAfter(fm); want.forEach(p => { if (!got.has(p) && V.pres[p] < next) skipped.add(p); }); }
      if (attempt >= 3 && /^avc/.test(V.codec) && !V.cfg.hardwareAcceleration) V.cfg = { ...V.cfg, hardwareAcceleration: 'prefer-software' };
      start = next;
    }
    if (!got.size) throw lastErr || new Error('no frame could be decoded');
  });
}

/* ---- playback ---- */
const PB = { on: false, raf: 0, dec: null, queue: [], t0: null, p0: 0, release: null };
function setPlayBtn() { $('#playBtn').textContent = PB.on ? '❚❚ Pause' : '▶ Play'; }
function showPlayFrame(src, p) {
  const ctx = P.img.getContext('2d');
  ctx.setTransform(P.scale, 0, 0, P.scale, 0, 0); drawDisplay(ctx, src);
  P.have = P.want = p; $('#frameSlider').value = p; frameLabel(p); renderPreview();
}
function stopPlay() {
  if (!PB.on) return;
  PB.on = false; cancelAnimationFrame(PB.raf);
  if (PB.dec) { try { PB.dec.close(); } catch { /* closed */ } PB.dec = null; }
  PB.queue.forEach(q => q.f.close()); PB.queue = [];
  if (V?.video) V.video.pause();
  setPlayBtn();
  const r = PB.release; PB.release = null; r?.();
}
function restartClock() { PB.t0 = null; PB.p0 = Math.max(0, P.have); }
async function play() {
  if (!V || PB.on) return;
  const start = P.have >= 0 && P.have < V.n - 1 ? P.have : 0;
  PB.on = true; setPlayBtn();
  // hold the decoder lock while playing; anything else that needs frames stops playback first
  await new Promise(acquired => { locked(() => new Promise(res => { PB.release = res; acquired(); })); });
  if (!PB.on) { const r = PB.release; PB.release = null; r?.(); return; }
  PB.p0 = start; PB.t0 = null;
  const fps = Math.max(1, num('#capFps', 240));
  if (V.mode !== 'wc') {
    const v = V.video;
    v.playbackRate = clamp(fps / V.fileFps / +$('#speed').value, 0.0625, 16);
    v.currentTime = (start + 0.5) / V.fileFps;
    const cb = (now, md) => {
      if (!PB.on) return;
      const p = clamp(Math.round(md.mediaTime * V.fileFps - 0.5), 0, V.n - 1);
      showPlayFrame(v, p);
      if (p >= V.n - 1) stopPlay(); else v.requestVideoFrameCallback(cb);
    };
    if (v.requestVideoFrameCallback) v.requestVideoFrameCallback(cb);
    v.onended = () => stopPlay();
    v.play().catch(() => stopPlay());
    return;
  }
  let d = keyAtOrBefore(V.pres[start]), flushed = false;
  const dec = PB.dec = new VideoDecoder({
    output: f => {
      const p = V.tsToPres.get(f.timestamp);
      if (!PB.on || p == null || p < start) { f.close(); return; }
      PB.queue.push({ p, f });
    },
    error: () => stopPlay(),
  });
  dec.configure(V.cfg);
  const feed = () => {
    while (PB.on && d < V.n && dec.decodeQueueSize < 6 && PB.queue.length < 10) {
      const smp = V.samples[d];
      dec.decode(new EncodedVideoChunk({ type: V.key[d] || d === 0 ? 'key' : 'delta', timestamp: V.ts[d], duration: Math.round(smp.duration * 1e6 / smp.timescale), data: smp.data }));
      d++;
    }
    if (PB.on && d >= V.n && !flushed) { flushed = true; dec.flush().catch(() => {}); }
  };
  const tick = now => {
    if (!PB.on) return;
    try { feed(); } catch { stopPlay(); return; }
    if (PB.t0 == null && PB.queue.length) { PB.t0 = now; PB.p0 = Math.max(PB.p0, PB.queue[0].p); }
    if (PB.t0 != null) {
      const target = PB.p0 + Math.floor((now - PB.t0) / 1000 * num('#capFps', 240) / +$('#speed').value);
      let show = null;
      while (PB.queue.length && PB.queue[0].p <= target) { if (show) show.f.close(); show = PB.queue.shift(); }
      if (show) { showPlayFrame(show.f, show.p); show.f.close(); }
      if (flushed && !PB.queue.length && dec.decodeQueueSize === 0 && P.have >= V.n - 1) { stopPlay(); return; }
    }
    PB.raf = requestAnimationFrame(tick);
  };
  PB.raf = requestAnimationFrame(tick);
}
$('#playBtn').addEventListener('click', () => { if (PB.on) stopPlay(); else play(); });
$('#speed').addEventListener('change', () => {
  if (!PB.on) return;
  if (V.mode !== 'wc') V.video.playbackRate = clamp(num('#capFps', 240) / V.fileFps / +$('#speed').value, 0.0625, 16);
  else restartClock();
});
document.addEventListener('keydown', e => {
  if ($('#page-calc').hidden || !V || $('#selectCard').hidden || e.ctrlKey || e.metaKey || e.altKey) return;
  const tg = e.target;
  if (tg.closest('input[type=number], select, textarea')) return;
  if (tg.matches('input[type=range]') && e.key !== ' ') return; // the slider moves itself with the arrows
  if (e.key === ' ') { e.preventDefault(); if (tg.blur && tg !== document.body) tg.blur(); markFrame(); }
  else if (e.key === 'p' || e.key === 'P') { e.preventDefault(); if (PB.on) stopPlay(); else play(); }
  else if (e.key === 'Escape' && M.marks.length) { M.marks = []; renderManual(); }
  else if (e.key === 'Backspace' && (M.marks.length || M.list.length)) { e.preventDefault(); if (M.marks.length) M.marks.pop(); else M.list.pop(); renderManual(); }
  else if (e.key === 'ArrowLeft' || e.key === 'ArrowRight') {
    e.preventDefault();
    const p = clamp(P.want + (e.key === 'ArrowLeft' ? -1 : 1) * (e.shiftKey ? 10 : 1), 0, V.n - 1);
    $('#frameSlider').value = p; requestPreview(p);
  }
});

const dispW = () => (V.rot % 180 ? V.rawH : V.rawW);
const dispH = () => (V.rot % 180 ? V.rawW : V.rawH);
// Draw a raw frame in display orientation, on top of the context's current transform.
function drawDisplay(ctx, src) {
  ctx.save();
  if (V.rot === 90) ctx.transform(0, 1, -1, 0, V.rawH, 0);
  else if (V.rot === 180) ctx.transform(-1, 0, 0, -1, V.rawW, V.rawH);
  else if (V.rot === 270) ctx.transform(0, -1, 1, 0, 0, V.rawW);
  ctx.drawImage(src, 0, 0, V.rawW, V.rawH);
  ctx.restore();
}

/* ============================= Calculator ============================= */
const P = { img: document.createElement('canvas'), scale: 1, want: 0, have: -1, busy: false, mode: 'ref', drag: null };
const boxes = { ref: null, fpv: null };
let A = null;   // analysis data (per-frame grids)
let R = null;   // computed result
let selEv = -1;
const cal = { ref: { white: null, dark: null }, fpv: { white: null, dark: null } }; // {frame, mean}

const SETTINGS = ['capFps', 'sColor', 'sLevel', 'sFirst', 'sFull', 'sContrast'];
SETTINGS.forEach(id => {
  const el = $('#' + id); el.value = store.get(id, el.value);
  el.addEventListener('change', () => { store.set(id, el.value); if (A) { compute(); renderResults(); } });
});

function resetCalc() {
  stopPlay();
  M.marks = []; M.list = []; renderManual();
  if (V?.video) { URL.revokeObjectURL(V.video.src); V.video.remove(); }
  V = null; A = null; R = null; selEv = -1;
  boxes.ref = boxes.fpv = null;
  P.have = -1; P.want = 0;
  $('#selectCard').hidden = true; $('#settingsCard').hidden = true; $('#results').hidden = true;
  $('#analyseMsg').textContent = '';
  for (const k of ['ref', 'fpv']) cal[k].white = cal[k].dark = null;
  renderCal();
  setMode('ref');
}

/* ---- manual white / dark levels ---- */
function boxMean(b) {
  const x = Math.max(0, Math.floor(b.x * P.scale)), y = Math.max(0, Math.floor(b.y * P.scale));
  const w = Math.max(1, Math.round(b.w * P.scale)), h = Math.max(1, Math.round(b.h * P.scale));
  const d = P.img.getContext('2d').getImageData(x, y, w, h).data;
  let sum = 0; for (let q = 0; q < d.length; q += 4) sum += 0.2126 * d[q] + 0.7152 * d[q + 1] + 0.0722 * d[q + 2];
  return sum / (d.length / 4);
}
function renderCal() {
  const names = { ref: 'reference', fpv: 'FPV' };
  let warn = '';
  for (const kind of ['ref', 'fpv']) {
    for (const role of ['white', 'dark']) {
      const el = document.querySelector(`.calrow[data-kind="${kind}"] [data-v="${role}"]`);
      const c = cal[kind][role];
      el.classList.toggle('set', !!c);
      el.innerHTML = c ? `frame ${c.frame} · level ${Math.round(c.mean)}<button title="Clear" data-clear="${kind}.${role}">✕</button>` : 'auto';
    }
    const { white, dark } = cal[kind];
    if (white && dark && white.mean - dark.mean < 15) warn = `The ${names[kind]} white and dark frames look almost the same. Check that you marked the right frames.`;
  }
  $('#calMsg').textContent = warn;
}
document.querySelectorAll('.calrow button[data-role]').forEach(btn => btn.addEventListener('click', () => {
  const kind = btn.closest('.calrow').dataset.kind, role = btn.dataset.role;
  if (!V) return;
  if (!boxes[kind]) { $('#calMsg').textContent = `Draw the ${kind === 'ref' ? 'reference' : 'FPV'} box first.`; return; }
  if (P.have !== P.want) { $('#calMsg').textContent = 'Wait until the frame has loaded.'; return; }
  cal[kind][role] = { frame: P.have, mean: boxMean(boxes[kind]) };
  renderCal();
  if (A) { compute(); renderResults(); }
}));
$('#calib').addEventListener('click', e => {
  const b = e.target.closest('[data-clear]'); if (!b) return;
  const [kind, role] = b.dataset.clear.split('.');
  cal[kind][role] = null; renderCal();
  if (A) { compute(); renderResults(); }
});
function calFrames() {
  const f = new Set();
  for (const k of ['ref', 'fpv']) for (const r of ['white', 'dark']) if (cal[k][r]) f.add(cal[k][r].frame);
  return f;
}
// Grid of one box at a marked frame, from the analysed data (null if that frame wasn't read).
function calGrid(kind, role) {
  const c = cal[kind][role]; if (!c || !A) return null;
  const r = A.rois[kind];
  if (A.calGrids.has(c.frame)) return A.calGrids.get(c.frame)[kind][colorKey()];
  if (c.frame >= A.a && c.frame <= A.b) return r.data.subarray((c.frame - A.a) * r.cells, (c.frame - A.a + 1) * r.cells);
  return undefined;
}

async function loadFile(file) {
  resetCalc();
  const info = $('#fileInfo');
  info.innerHTML = `<span>Reading <b>${esc(file.name)}</b>…</span>`;
  let parsed = null, why = '';
  try { parsed = await parseMp4(await file.arrayBuffer()); } catch (e) { why = e.message; }
  if (parsed && 'VideoDecoder' in window) {
    try {
      const cfg = decoderConfig(parsed);
      const sup = await VideoDecoder.isConfigSupported(cfg);
      if (sup.supported) {
        V = buildWebCodecs(parsed, cfg);
        // make sure the first frame really decodes
        let ok = false;
        await forFrames([0], () => { ok = true; });
        if (!ok) throw new Error('no frame');
      } else why = `WebCodecs can't decode ${parsed.track.codec} here`;
    } catch (e) { V = null; why = why || e.message; }
  }
  if (!V) {
    try { V = await buildElement(file, parsed); }
    catch {
      const hevc = parsed && /^(hev|hvc)/.test(parsed.track.codec);
      info.innerHTML = `<span class="bad">This browser can't decode this video${parsed ? ` (${esc(parsed.track.codec)})` : ''}.</span>` +
        (hevc ? '<span>It is HEVC/H.265. Try Chrome or Edge on Windows/Mac, or Safari. You can also record in H.264 (iPhone: Settings → Camera → Formats → Most Compatible).</span>' : '<span>Try converting it to an H.264 MP4.</span>');
      return;
    }
  }
  if (parsed) parsed.file = null; // let mp4box internals go
  const fps = V.fileFps;
  const cap = $('#capFps');
  if (fps >= 100) cap.value = [120, 240, 480, 960].reduce((b, c) => Math.abs(c - fps) < Math.abs(b - fps) ? c : b, 240);
  else cap.value = store.get('capFps', 240);
  store.set('capFps', cap.value);
  info.innerHTML = [
    `<span><b>${esc(file.name)}</b></span>`,
    `<span>${V.rawW}×${V.rawH}${V.rot ? ` · rotated ${V.rot}°` : ''}</span>`,
    `<span>${V.n} frames</span>`,
    `<span>file frame rate <b>${fmt(fps, fps < 100 ? 2 : 0)} fps</b></span>`,
    `<span>${esc(V.codec)}</span>`,
    `<span>${V.mode === 'wc' ? 'frame-exact decoding (WebCodecs)' : '<span class="bad">fallback decoding: seeking frame by frame (slower)</span>'}</span>`,
    fps < 100 ? `<span class="bad">The file plays at ${fmt(fps, 0)} fps. If it is a slow-motion recording that was retimed on export, keep "Recorded at" set to the real capture rate (e.g. 240).</span>` : '',
  ].join('');
  $('#frameSlider').max = V.n - 1; $('#frameSlider').value = 0;
  $('#rangeA').value = 0; $('#rangeB').value = V.n - 1;
  $('#rangeA').max = $('#rangeB').max = V.n - 1;
  $('#selectCard').hidden = false; $('#settingsCard').hidden = false;
  setupPreviewCanvas();
  requestPreview(0);
  updateAnalyseBtn();
}

function esc(s) { return String(s).replace(/[&<>"]/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' }[c])); }

/* ---- preview + box drawing ---- */
function setupPreviewCanvas() {
  P.scale = Math.min(1, 1600 / Math.max(dispW(), dispH()));
  const w = Math.round(dispW() * P.scale), h = Math.round(dispH() * P.scale);
  P.img.width = w; P.img.height = h;
  const cv = $('#preview'); cv.width = w; cv.height = h;
  P.have = -1;
}
function frameLabel(p) { $('#frameLabel').textContent = `frame ${p} · ${fmt(p / num('#capFps', 240), 3)} s`; manualStatus(); }

/* ---- manual measuring: Space 3× — screen changes, goggles start, goggles fully changed ---- */
const M = { marks: [], list: [] };
const STEP = ['the computer screen starts to change', 'the goggles start to change (first pixel)', 'the whole goggles image has changed'];
function markFrame() {
  if (!V) return;
  if (PB.on) stopPlay();
  const p = P.want, last = M.marks[M.marks.length - 1];
  if (last != null && p < last) { $('#mStatus').innerHTML = `That frame is before the one you marked (#${last}). Step forward to the frame where ${STEP[M.marks.length]}.`; return; }
  M.marks.push(p);
  if (M.marks.length === 3) { const [a, f, w] = M.marks; M.list.push({ a, f, w }); M.marks = []; }
  renderManual();
}
function manualStatus() {
  const el = $('#mStatus'); if (!el || !V) return;
  const fps = Math.max(1, num('#capFps', 240)), p = P.want, n = M.marks.length;
  const ms = d => `${d} frame${Math.abs(d) === 1 ? '' : 's'} = ${fmt(d * 1000 / fps)} ms`;
  if (!n) {
    el.innerHTML = (M.list.length ? `Saved ${M.list.length}. Next flash: ` : '') + `<b>Step 1 of 3</b> · press <kbd>Space</kbd> where ${STEP[0]}.`;
  } else {
    const a = M.marks[0];
    let done = `Screen <b>#${a}</b>`;
    if (n === 2) done += ` · goggles start <b>#${M.marks[1]}</b> (${fmt((M.marks[1] - a) * 1000 / fps)} ms)`;
    el.innerHTML = `<b>Step ${n + 1} of 3</b> · ${done} · now at #${p}: <span class="live">${ms(p - a)}</span>. Press <kbd>Space</kbd> where ${STEP[n]}.`;
  }
}
function renderManual() {
  manualStatus();
  const fps = Math.max(1, num('#capFps', 240));
  $('#mRes').hidden = !M.list.length;
  if (!M.list.length) return;
  const t = d => d * 1000 / fps;
  const first = M.list.map(m => t(m.f - m.a)), whole = M.list.map(m => t(m.w - m.a)), fill = M.list.map(m => t(m.w - m.f));
  const avg = arr => arr.reduce((x, y) => x + y, 0) / arr.length;
  const k = (l, arr) => `<div class="kpi"><div class="kpi-label">${l}</div><div class="kpi-val">${fmt(avg(arr))}<small>ms</small></div><div class="kpi-sub">median ${fmt(median(arr))} · range ${fmt(Math.min(...arr))}–${fmt(Math.max(...arr))} ms</div></div>`;
  $('#mKpis').innerHTML = k('First pixel change', first) + k('Whole image changed', whole) + k('Fill time', fill) +
    `<div class="kpi"><div class="kpi-label">Measurements</div><div class="kpi-val">${M.list.length}</div><div class="kpi-sub">1 frame = ${fmt(1000 / fps, 2)} ms</div></div>`;
  $('#mTable tbody').innerHTML = M.list.map((m, i) => `<tr data-i="${i}"><td>${i + 1}</td><td class="mono">#${m.a}</td><td class="mono">#${m.f}</td><td class="mono">#${m.w}</td><td><span class="ms">${fmt(first[i])} ms</span></td><td><span class="ms">${fmt(whole[i])} ms</span></td><td><button data-del="${i}" title="Delete">✕</button></td></tr>`).reverse().join('');
}
$('#markBtn').addEventListener('click', e => { e.currentTarget.blur(); markFrame(); });
$('#mTable tbody').addEventListener('click', e => {
  const del = e.target.closest('[data-del]');
  if (del) { M.list.splice(+del.dataset.del, 1); renderManual(); return; }
  const tr = e.target.closest('tr'); if (!tr) return;
  const m = M.list[+tr.dataset.i]; $('#frameSlider').value = m.a; requestPreview(m.a);
});
$('#capFps').addEventListener('change', renderManual);
function requestPreview(p) {
  P.want = clamp(p | 0, 0, V.n - 1);
  frameLabel(P.want);
  if (!P.busy) pumpPreview();
}
async function pumpPreview() {
  P.busy = true;
  $('#stageMsg').textContent = P.have < 0 ? 'Decoding…' : '';
  try {
    while (V && P.want !== P.have) {
      const q = P.want;
      const ctx = P.img.getContext('2d');
      await forFrames([q], src => { ctx.setTransform(P.scale, 0, 0, P.scale, 0, 0); drawDisplay(ctx, src); });
      P.have = q;
      renderPreview();
    }
    $('#stageMsg').textContent = '';
  } catch (e) {
    $('#stageMsg').textContent = 'Could not decode this frame: ' + e.message;
  }
  P.busy = false;
}
function renderPreview() {
  const cv = $('#preview'), ctx = cv.getContext('2d');
  ctx.setTransform(1, 0, 0, 1, 0, 0);
  ctx.drawImage(P.img, 0, 0);
  const lw = Math.max(2, Math.round(cv.width / 400));
  const draw = (b, color, label, dashed) => {
    if (!b) return;
    const x = b.x * P.scale, y = b.y * P.scale, w = b.w * P.scale, h = b.h * P.scale;
    ctx.save();
    ctx.lineWidth = lw; ctx.strokeStyle = color; ctx.setLineDash(dashed ? [lw * 3, lw * 2] : []);
    ctx.fillStyle = color + '22'; ctx.fillRect(x, y, w, h); ctx.strokeRect(x, y, w, h);
    const fs = Math.max(12, Math.round(cv.width / 70));
    ctx.font = `700 ${fs}px system-ui, sans-serif`;
    const tw = ctx.measureText(label).width + fs * 0.8;
    const ly = y - fs * 1.5 >= 0 ? y - fs * 1.5 : y;
    ctx.fillStyle = color; ctx.fillRect(x, ly, tw, fs * 1.5);
    ctx.fillStyle = '#fff'; ctx.textBaseline = 'middle'; ctx.fillText(label, x + fs * 0.4, ly + fs * 0.77);
    ctx.restore();
  };
  draw(boxes.ref, COL.ref, 'REFERENCE');
  draw(boxes.fpv, COL.fpv, 'FPV SCREEN');
  if (P.drag) draw(P.drag.box, P.drag.kind === 'ref' ? COL.ref : COL.fpv, P.drag.kind === 'ref' ? 'REFERENCE' : 'FPV SCREEN', true);
}
function setMode(m) {
  P.mode = m;
  $('#modeRef').classList.toggle('active', m === 'ref');
  $('#modeFpv').classList.toggle('active', m === 'fpv');
}
function evToFrame(e) {
  const cv = $('#preview'), r = cv.getBoundingClientRect();
  return {
    x: clamp((e.clientX - r.left) * (cv.width / r.width) / P.scale, 0, dispW()),
    y: clamp((e.clientY - r.top) * (cv.height / r.height) / P.scale, 0, dispH()),
  };
}
$('#preview').addEventListener('pointerdown', e => {
  if (!V) return;
  e.preventDefault();
  $('#preview').setPointerCapture(e.pointerId);
  const s = evToFrame(e);
  P.drag = { kind: P.mode, s, box: { x: s.x, y: s.y, w: 0, h: 0 } };
});
$('#preview').addEventListener('pointermove', e => {
  if (!P.drag) return;
  const c = evToFrame(e), s = P.drag.s;
  P.drag.box = { x: Math.min(s.x, c.x), y: Math.min(s.y, c.y), w: Math.abs(c.x - s.x), h: Math.abs(c.y - s.y) };
  renderPreview();
});
const endDrag = () => {
  if (!P.drag) return;
  const { kind, box } = P.drag; P.drag = null;
  if (box.w >= 6 && box.h >= 6) {
    boxes[kind] = { x: Math.round(box.x), y: Math.round(box.y), w: Math.round(box.w), h: Math.round(box.h) };
    if (kind === 'ref' && !boxes.fpv) setMode('fpv');
  }
  renderPreview(); updateAnalyseBtn();
};
$('#preview').addEventListener('pointerup', endDrag);
$('#preview').addEventListener('pointercancel', endDrag);
$('#modeRef').addEventListener('click', () => setMode('ref'));
$('#modeFpv').addEventListener('click', () => setMode('fpv'));
$('#rotateBtn').addEventListener('click', () => {
  if (!V) return;
  V.rot = (V.rot + 90) % 360; boxes.ref = boxes.fpv = null; setMode('ref');
  setupPreviewCanvas(); requestPreview(P.want); updateAnalyseBtn();
});
$('#frameSlider').addEventListener('input', e => requestPreview(+e.target.value));
$('#stepBack').addEventListener('click', () => { const p = Math.max(0, P.want - 1); $('#frameSlider').value = p; requestPreview(p); });
$('#stepFwd').addEventListener('click', () => { const p = Math.min(V.n - 1, P.want + 1); $('#frameSlider').value = p; requestPreview(p); });
$('#setA').addEventListener('click', () => { $('#rangeA').value = P.want; });
$('#setB').addEventListener('click', () => { $('#rangeB').value = P.want; });
$('#capFps').addEventListener('input', () => V && requestPreview(P.want));

function updateAnalyseBtn() {
  const ok = !!(V && boxes.ref && boxes.fpv);
  $('#analyseBtn').disabled = !ok;
  $('#analyseMsg').textContent = V && !ok ? (boxes.ref ? 'Now draw the FPV box over the goggles / monitor screen.' : 'Draw the reference box over the flashing computer screen.') : '';
}

const dropEl = $('#drop');
$('#fileIn').addEventListener('change', e => { const f = e.target.files[0]; if (f) loadFile(f); });
dropEl.addEventListener('dragover', e => { e.preventDefault(); dropEl.classList.add('over'); });
dropEl.addEventListener('dragleave', () => dropEl.classList.remove('over'));
dropEl.addEventListener('drop', e => {
  e.preventDefault(); dropEl.classList.remove('over');
  const f = e.dataTransfer.files[0]; if (f) loadFile(f);
});

/* ---- analysis: sample both boxes on every frame into small grids ---- */
const MAX_CELLS = 40;
function makeRoi(b, bx, by, k) {
  const lx = Math.floor((b.x - bx) * k), ly = Math.floor((b.y - by) * k);
  const lw = Math.max(1, Math.round(b.w * k)), lh = Math.max(1, Math.round(b.h * k));
  let cols, rows;
  if (lw >= lh) { cols = Math.min(MAX_CELLS, lw); rows = clamp(Math.round(cols * lh / lw), 1, lh); }
  else { rows = Math.min(MAX_CELLS, lh); cols = clamp(Math.round(rows * lw / lh), 1, lw); }
  const cells = cols * rows;
  const idx = new Int32Array(lw * lh), cnt = new Float32Array(cells);
  for (let y = 0; y < lh; y++) {
    const cy = Math.min(rows - 1, Math.floor(y * rows / lh));
    for (let x = 0; x < lw; x++) {
      const c = cy * cols + Math.min(cols - 1, Math.floor(x * cols / lw));
      idx[y * lw + x] = c; cnt[c]++;
    }
  }
  return { lx, ly, lw, lh, cols, rows, cells, idx, cnt, sums: new Float32Array(cells) };
}

async function analyse() {
  if (!V || !boxes.ref || !boxes.fpv) return;
  const a = clamp(Math.floor(num('#rangeA', 0)), 0, V.n - 1);
  const b = clamp(Math.floor(num('#rangeB', V.n - 1)), a, V.n - 1);
  const N = b - a + 1;
  if (N < 20) { $('#analyseMsg').textContent = 'The range is too short. Use at least 20 frames.'; return; }
  const btn = $('#analyseBtn'); btn.disabled = true;
  $('#analyseMsg').textContent = '';
  $('#progWrap').hidden = false;
  const prog = f => { $('#progBar').style.width = (f * 100).toFixed(1) + '%'; $('#progText').textContent = `Reading frames… ${Math.round(f * 100)}%`; };
  prog(0);

  const bx = Math.min(boxes.ref.x, boxes.fpv.x), by = Math.min(boxes.ref.y, boxes.fpv.y);
  const bw = Math.max(boxes.ref.x + boxes.ref.w, boxes.fpv.x + boxes.fpv.w) - bx;
  const bh = Math.max(boxes.ref.y + boxes.ref.h, boxes.fpv.y + boxes.fpv.h) - by;
  const k = Math.min(1, 1280 / Math.max(bw, bh));
  const work = document.createElement('canvas');
  work.width = Math.max(1, Math.ceil(bw * k)); work.height = Math.max(1, Math.ceil(bh * k));
  const ctx = work.getContext('2d', { willReadFrequently: true });
  ctx.imageSmoothingEnabled = true; ctx.imageSmoothingQuality = 'medium';
  const rois = { ref: makeRoi(boxes.ref, bx, by, k), fpv: makeRoi(boxes.fpv, bx, by, k) };
  for (const r of Object.values(rois)) { r.dataL = new Uint8Array(N * r.cells); r.dataW = new Uint8Array(N * r.cells); }
  const got = new Uint8Array(N);
  const list = []; for (let p = a; p <= b; p++) list.push(p);
  const cf = calFrames(), calGrids = new Map();
  for (const p of cf) if (p < a || p > b) list.push(p);
  for (const r of Object.values(rois)) { r.tmpL = new Uint8Array(r.cells); r.tmpW = new Uint8Array(r.cells); r.sumsW = new Float32Array(r.cells); }
  const t0 = performance.now();
  try {
    await forFrames(list, (src, p) => {
      const i = p - a, inRange = i >= 0 && i < N;
      if (!inRange && !cf.has(p)) return;
      ctx.setTransform(k, 0, 0, k, -bx * k, -by * k);
      drawDisplay(ctx, src);
      for (const r of Object.values(rois)) {
        const px = ctx.getImageData(r.lx, r.ly, r.lw, r.lh).data;
        const sums = r.sums, sumsW = r.sumsW; sums.fill(0); sumsW.fill(0);
        const idx = r.idx;
        for (let j = 0, q = 0; j < idx.length; j++, q += 4) {
          const R_ = px[q], G_ = px[q + 1], B_ = px[q + 2];
          sums[idx[j]] += 0.2126 * R_ + 0.7152 * G_ + 0.0722 * B_;
          sumsW[idx[j]] += R_ < G_ ? (R_ < B_ ? R_ : B_) : (G_ < B_ ? G_ : B_); // colours count as dark
        }
        for (let c = 0; c < r.cells; c++) { r.tmpL[c] = Math.round(sums[c] / r.cnt[c]); r.tmpW[c] = Math.round(sumsW[c] / r.cnt[c]); }
        if (inRange) { r.dataL.set(r.tmpL, i * r.cells); r.dataW.set(r.tmpW, i * r.cells); }
      }
      if (cf.has(p)) calGrids.set(p, { ref: { L: rois.ref.tmpL.slice(), W: rois.ref.tmpW.slice() }, fpv: { L: rois.fpv.tmpL.slice(), W: rois.fpv.tmpW.slice() } });
      if (inRange) got[i] = 1;
    }, prog);
  } catch (e) {
    $('#analyseMsg').textContent = 'Decoding failed: ' + e.message;
    $('#progWrap').hidden = true; btn.disabled = false; return;
  }
  // fill any frame the decoder skipped with its neighbour
  let missing = 0;
  for (let i = 0; i < N; i++) if (!got[i]) {
    missing++;
    const src = i > 0 ? i - 1 : (got.indexOf(1));
    for (const r of Object.values(rois)) for (const d of [r.dataL, r.dataW]) d.copyWithin(i * r.cells, src * r.cells, src * r.cells + r.cells);
  }
  for (const r of Object.values(rois)) { delete r.idx; delete r.sums; delete r.sumsW; delete r.tmpL; delete r.tmpW; }
  A = { a, b, N, rois, missing, calGrids, boxes: { ref: { ...boxes.ref }, fpv: { ...boxes.fpv } }, secs: (performance.now() - t0) / 1000 };
  $('#progWrap').hidden = true; btn.disabled = false;
  selEv = -1;
  edits.clear();
  compute();
  $('#results').hidden = false;
  renderResults();
  if (R.events.length) showDetail(R.events.findIndex(e => e.ok) >= 0 ? R.events.findIndex(e => e.ok) : 0);
  $('#results').scrollIntoView({ behavior: 'smooth', block: 'start' });
}
$('#analyseBtn').addEventListener('click', analyse);

/* ---- detection ---- */
const edits = new Map(); // manual fixes per flash, keyed by absolute trigger frame: {first, full, excluded}

// Mark cells that really change: at least minC, at least 40% of the contrast of the strongest cells,
// and (when known) at least 3× the cell's own frame-to-frame noise.
function finishLevels(lo, hi, minC, noise) {
  const cells = lo.length, con = new Float32Array(cells);
  for (let c = 0; c < cells; c++) con[c] = hi[c] - lo[c];
  const sorted = Float32Array.from(con).sort();
  const need = Math.max(minC, 0.4 * (sorted[Math.floor((cells - 1) * 0.9)] || 0));
  const valid = new Uint8Array(cells); let nValid = 0;
  for (let c = 0; c < cells; c++) if (con[c] >= need && (!noise || con[c] >= 3 * noise[c])) { valid[c] = 1; nValid++; }
  return { lo, hi, valid, nValid };
}
// Whole-video levels: 5th / 95th percentile per cell, or the frames you marked.
function globalLevels(r, minC, wGrid, dGrid) {
  const { cells, data } = r, N = data.length / cells;
  const lo = new Float32Array(cells), hi = new Float32Array(cells), hist = new Uint32Array(256);
  const pLo = Math.floor(N * 0.05), pHi = Math.floor(N * 0.95);
  for (let c = 0; c < cells; c++) {
    let l = -1, h = -1;
    if (!wGrid || !dGrid) {
      hist.fill(0);
      for (let i = 0; i < N; i++) hist[data[i * cells + c]]++;
      for (let v = 0, acc = 0; v < 256; v++) { acc += hist[v]; if (l < 0 && acc > pLo) l = v; if (acc > pHi) { h = v; break; } }
    }
    lo[c] = dGrid ? dGrid[c] : l; hi[c] = wGrid ? wGrid[c] : h;
  }
  return finishLevels(lo, hi, minC);
}
function quant(buf, n, q) { const a = buf.slice(0, n).sort(); return a[Math.min(n - 1, Math.round(q * (n - 1)))]; }
// Levels for one flash: dark = median just before it, white = 90th percentile after it.
function localLevels(r, d0, d1, w0, w1, minC, wGrid, dGrid) {
  const { cells, data } = r, lo = new Float32Array(cells), hi = new Float32Array(cells);
  const noise = dGrid ? null : new Float32Array(cells);
  const buf = new Float32Array(Math.max(d1 - d0, w1 - w0) + 1);
  for (let c = 0; c < cells; c++) {
    if (dGrid) lo[c] = dGrid[c];
    else {
      let n = 0; for (let j = d0; j <= d1; j++) buf[n++] = data[j * cells + c];
      lo[c] = quant(buf, n, 0.5);
      for (let q = 0; q < n; q++) buf[q] = Math.abs(buf[q] - lo[c]);
      noise[c] = Math.max(1, 1.4826 * quant(buf, n, 0.5));
    }
    if (wGrid) hi[c] = wGrid[c];
    else { let n = 0; for (let j = w0; j <= w1; j++) buf[n++] = data[j * cells + c]; hi[c] = quant(buf, n, 0.9); }
  }
  return finishLevels(lo, hi, minC, noise);
}
// Mean brightness of the changing cells, 0 = dark and 1 = white, for every frame.
function signal(r, L) {
  const { cells, data } = r, N = data.length / cells, out = new Float32Array(N);
  if (!L.nValid) return out;
  for (let i = 0; i < N; i++) {
    let s = 0; const off = i * cells;
    for (let c = 0; c < cells; c++) if (L.valid[c]) s += clamp((data[off + c] - L.lo[c]) / Math.max(1, L.hi[c] - L.lo[c]), 0, 1);
    out[i] = s / L.nValid;
  }
  return out;
}
// Share of changing cells past the brightness level, for frames i0..i1.
function fracs(r, L, level, i0, i1) {
  const { cells, data } = r, out = new Float32Array(i1 - i0 + 1);
  if (!L.nValid) return out;
  const thr = new Float32Array(cells); for (let c = 0; c < cells; c++) thr[c] = L.lo[c] + level * (L.hi[c] - L.lo[c]);
  for (let i = i0; i <= i1; i++) {
    let n = 0; const off = i * cells;
    for (let c = 0; c < cells; c++) if (L.valid[c] && data[off + c] >= thr[c]) n++;
    out[i - i0] = n / L.nValid;
  }
  return out;
}

let R_ambient = null;
// Mean 0..1 brightness of the changing cells of a box, per frame i0..i1.
function meanNorm(r, L, i0, i1) {
  const { cells, data } = r, out = new Float32Array(i1 - i0 + 1);
  if (!L.nValid) return out;
  for (let i = i0; i <= i1; i++) {
    let sum = 0; const off = i * cells;
    for (let c = 0; c < cells; c++) if (L.valid[c]) sum += clamp((data[off + c] - L.lo[c]) / Math.max(1, L.hi[c] - L.lo[c]), 0, 1);
    out[i - i0] = sum / L.nValid;
  }
  return out;
}
// Is FPV cell c "changed" in frame i of flash e, after removing the reflection part?
function cellOn(e, c, i, level) {
  const L = e.Lf, x = A.rois.fpv.data[i * A.rois.fpv.cells + c];
  const v = (x - L.lo[c]) / Math.max(1, L.hi[c] - L.lo[c]);
  if (!e.model) return v >= level;
  return v - e.model.a[c] * e.refMean[i - e.d0] >= level * e.model.b[c];
}
function fracsModel(r, L, e, level) {
  const out = new Float32Array(e.end - e.d0 + 1);
  if (!L.nValid) return out;
  for (let i = e.d0; i <= e.end; i++) {
    let n = 0;
    for (let c = 0; c < r.cells; c++) if (L.valid[c] && cellOn(e, c, i, level)) n++;
    out[i - e.d0] = n / L.nValid;
  }
  return out;
}
const colorKey = () => ($('#sColor').value === 'luma' ? 'L' : 'W');
function compute() {
  for (const r of Object.values(A.rois)) r.data = colorKey() === 'L' ? r.dataL : r.dataW;
  const fps = Math.max(1, num('#capFps', 240));
  const level = clamp(num('#sLevel', 50), 5, 95) / 100;
  const first = clamp(num('#sFirst', 1), 0.01, 50) / 100;
  const full = clamp(num('#sFull', 95), 10, 100) / 100;
  const minC = clamp(num('#sContrast', 12), 1, 255);
  const msg = [], used = [];
  const g = {};
  for (const kind of ['ref', 'fpv']) for (const role of ['white', 'dark']) {
    const v = calGrid(kind, role);
    if (v === undefined) msg.push(`Press Analyse again to use the ${role} frame you marked for the ${kind === 'ref' ? 'reference' : 'FPV screen'} (frame ${cal[kind][role].frame}).`);
    g[kind + role] = v || null;
    if (v) used.push(`${kind === 'ref' ? 'reference' : 'FPV'} ${role} = frame ${cal[kind][role].frame}`);
  }
  const N = A.N, rr = A.rois.ref, fr = A.rois.fpv;
  const gRef = globalLevels(rr, minC, g.refwhite, g.refdark), gFpv = globalLevels(fr, minC, g.fpvwhite, g.fpvdark);
  const refSig = signal(rr, gRef), fpvSig = signal(fr, gFpv);
  const events = [];
  if (!gRef.nValid) msg.push('No flashing found inside the reference box. Is it on the computer screen?');
  if (!gFpv.nValid) msg.push('No change found inside the FPV box. Is it on the goggles/monitor screen?');
  if (gRef.nValid) {
    // 1) find flashes on the reference (with hysteresis so noise can't double-trigger)
    const trig = [];
    let armed = false;
    for (let i = 0; i < N; i++) {
      if (refSig[i] < 0.25) armed = true;
      else if (armed && refSig[i] >= 0.5) { trig.push(i); armed = false; }
    }
    if (!trig.length) msg.push('No flashes were detected in the reference box.');
    const back = Math.max(4, Math.round(fps * 0.03)), darkLen = Math.max(3, Math.round(fps * 0.04));
    // first frame j in [from, to] where f stays >= t for this and the next frame
    // first frame j in [from, to] where f >= t, and the next `hold` frames stay >= t2
    const cross = (f, off, from, to, t, t2, hold = 1) => {
      outer: for (let j = from; j <= to; j++) {
        if (f[j - off] < t) continue;
        for (let k = 1; k <= hold && j + k <= to; k++) if (f[j + k - off] < t2) continue outer;
        return j;
      }
      return null;
    };
    // 2) measure each flash with its own dark / white levels
    const measureFpv = (e, valid) => {
      const Lf = { ...e.Lf0, valid, nValid: valid.reduce((s, v) => s + v, 0) };
      e.Lf = Lf; e.fpvFirst = e.fpvFull = null; e.status = e.preStatus;
      e.ff = e.model ? fracsModel(fr, Lf, e, level) : fracs(fr, Lf, level, e.d0, e.end);
      if (e.status) return;
      if (!Lf.nValid) { e.status = 'FPV screen did not change'; return; }
      // search from right after the dark window, so an FPV change before the reference is noticed
      e.fpvFirst = cross(e.ff, e.d0, e.d1 + 1, e.end, first, first, 2);
      if (e.fpvFirst != null && e.fpvFirst < e.refFirst) { e.status = 'FPV changed before the reference'; return; }
      if (e.fpvFirst != null) e.fpvFull = cross(e.ff, e.d0, e.fpvFirst, e.end, full, full - 0.05);
      if (e.fpvFirst == null) e.status = e.end >= N - 1 ? 'video ends too soon' : 'no FPV change found';
      else if (e.fpvFull == null) e.status = e.end >= N - 1 ? 'video ends too soon' : `FPV never reached ${Math.round(full * 100)}%`;
    };
    trig.forEach((t, n) => {
      const e = { n: n + 1, t, key: A.a + t, ok: false, status: '', edited: false, excluded: false };
      const prev = n ? trig[n - 1] : -1, next = n + 1 < trig.length ? trig[n + 1] : N + back;
      e.d0 = Math.max(0, prev + 1, t - back - darkLen); e.d1 = t - back;
      e.end = Math.min(N - 1, next - back - 1, t + Math.round(fps * 0.5));
      e.refFirst = t; e.refFull = null;
      if (e.d1 < e.d0) { e.d0 = e.d1 = Math.max(0, t - 1); e.status = 'too close to the start'; }
      e.preStatus = e.status;
      const Lr = e.Lr = localLevels(rr, e.d0, e.d1, t, Math.min(e.end, t + Math.round(fps * 0.15)), minC, g.refwhite, g.refdark);
      e.Lf0 = localLevels(fr, e.d0, e.d1, t, e.end, minC, g.fpvwhite, g.fpvdark);
      e.rf = fracs(rr, Lr, level, e.d0, e.end);
      // The reference start uses a low level (15%), so a fast FPV link can't "beat" a slowly rising monitor.
      const rLow = fracs(rr, Lr, Math.min(level, 0.15), e.d0, e.end);
      let j = t; while (j - 1 > e.d1 && rLow[j - 1 - e.d0] >= first) j--;
      e.refFirst = j;
      e.refFull = cross(e.rf, e.d0, e.refFirst, e.end, full, full - 0.05);
      measureFpv(e, e.Lf0.valid);
      events.push(e);
    });

    // 3) Reflections. Light from the monitor bouncing off the goggles brightens the FPV box at the
    //    same instant as the computer screen. Model every FPV cell as
    //        brightness = a · reference(t)  +  b · reference(t − L)
    //    (a = reflection, b = the video arriving L frames later), fitted over all flashes.
    //    The reflection part is then subtracted before the video's first change is looked for.
    const fc = fr.cells, fdat = fr.data, kb = 3;
    const good = events.filter(e => !e.preStatus);
    for (const e of events) e.refMean = meanNorm(rr, e.Lr, e.d0, e.end);
    let model = null;
    const Kmax = Math.min(Math.round(fps * 0.3), ...good.map(e => e.end - e.refFirst));
    if (good.length >= 2 && Kmax >= 8) {
      const K = Kmax + kb + 1, Ref = new Float64Array(K), Rc = new Float64Array(fc * K), cnt = new Uint16Array(fc);
      for (const e of good) {
        for (let k = 0; k < K; k++) Ref[k] += e.refMean[e.refFirst - kb + k - e.d0] / good.length;
        for (let c = 0; c < fc; c++) {
          if (!e.Lf0.valid[c]) continue;
          cnt[c]++;
          const lo = e.Lf0.lo[c], rg = Math.max(1, e.Lf0.hi[c] - lo);
          for (let k = 0; k < K; k++) Rc[c * K + k] += (fdat[(e.refFirst - kb + k) * fc + c] - lo) / rg;
        }
      }
      const A_ = new Float32Array(fc), B_ = new Float32Array(fc), Ld = new Int16Array(fc).fill(-1);
      const uu = Ref.reduce((s, v) => s + v * v, 0);
      for (let c = 0; c < fc; c++) {
        if (cnt[c] < Math.max(2, good.length * 0.5)) continue;
        let uR = 0, RR = 0;
        for (let k = 0; k < K; k++) { const r = Rc[c * K + k] / cnt[c]; Rc[c * K + k] = r; uR += Ref[k] * r; RR += r * r; }
        let best = { res: RR - (uR * uR) / uu, a: Math.max(0, uR / uu), b: 0, L: 0 };
        for (let L = 1; L < K - 2; L++) {
          let ww = 0, uw = 0, wR = 0;
          for (let k = L; k < K; k++) { const w = Ref[k - L], r = Rc[c * K + k]; ww += w * w; uw += Ref[k] * w; wR += w * r; }
          const det = uu * ww - uw * uw;
          if (ww <= 0 || det <= 1e-9 * uu * ww) continue;
          let a_ = (uR * ww - wR * uw) / det, b_ = (wR * uu - uR * uw) / det;
          if (a_ < 0) { a_ = 0; b_ = wR / ww; }
          if (b_ < 0) { b_ = 0; a_ = uR / uu; }
          const res = RR - 2 * a_ * uR - 2 * b_ * wR + a_ * a_ * uu + 2 * a_ * b_ * uw + b_ * b_ * ww;
          if (res < best.res - 1e-9) best = { res, a: a_, b: b_, L };
        }
        A_[c] = best.a; B_[c] = best.b; Ld[c] = best.L;
      }
      model = { a: A_, b: B_, L: Ld };
      let nRefl = 0, nCells = 0;
      for (let c = 0; c < fc; c++) if (Ld[c] >= 0) { nCells++; if (A_[c] > 0.3) nRefl++; }
      R_ambient = { share: nCells ? nRefl / nCells : 0 };
      const mask = Uint8Array.from({ length: fc }, (_, c) => (Ld[c] >= 0 && B_[c] >= 0.25 ? 1 : 0));
      if (mask.some(Boolean)) {
        for (const e of events) { e.model = model; measureFpv(e, e.Lf0.valid.map((v, c) => (v && mask[c] ? 1 : 0))); }
        if (R_ambient.share >= 0.1) msg.push(`Light from the computer screen reflecting off the goggles was found in ${Math.round(R_ambient.share * 100)}% of the FPV box. It was subtracted, so only the video counts.`);
      } else msg.push('The FPV box only shows reflections of the computer screen, no delayed video. Check that the box is on the goggles / monitor picture.');
    }
    // 4) your manual fixes, then the times
    for (const e of events) {
      e.autoFirst = e.fpvFirst; e.autoFull = e.fpvFull;
      const ed = edits.get(e.key);
      if (ed) {
        if (ed.first != null) { e.fpvFirst = ed.first - A.a; e.edited = true; }
        if (ed.full != null) { e.fpvFull = ed.full - A.a; e.edited = true; }
        e.excluded = !!ed.excluded;
      }
      if (e.fpvFirst != null && e.fpvFull != null && e.fpvFull >= e.fpvFirst && (e.edited || !e.status)) { e.ok = true; e.status = e.edited ? 'edited' : 'ok'; }
      else if (e.edited && e.fpvFirst != null && !e.status) e.status = 'whole image not set';
      const ms = f => (f - e.refFirst) * 1000 / fps;
      e.firstMs = e.fpvFirst != null && (e.ok || !e.status.startsWith('FPV changed')) ? ms(e.fpvFirst) : null;
      e.fullMs = e.ok ? ms(e.fpvFull) : null;
      e.fillMs = e.ok ? (e.fpvFull - e.fpvFirst) * 1000 / fps : null;
    }
  }
  const stat = arr => {
    if (!arr.length) return null;
    const mean = arr.reduce((s, v) => s + v, 0) / arr.length;
    const sd = Math.sqrt(arr.reduce((s, v) => s + (v - mean) ** 2, 0) / Math.max(1, arr.length - 1));
    return { mean, sd, med: median(arr), min: Math.min(...arr), max: Math.max(...arr), n: arr.length };
  };
  const use = events.filter(e => !e.excluded);
  R = {
    fps, level, first, full, refSig, fpvSig, events, msg, used,
    sFirst: stat(use.filter(e => e.firstMs != null).map(e => e.firstMs)),
    sFull: stat(use.filter(e => e.fullMs != null).map(e => e.fullMs)),
    sFill: stat(use.filter(e => e.fillMs != null).map(e => e.fillMs)),
  };
}

/* ---- results rendering ---- */
function kpi(id, s) {
  $('#' + id).innerHTML = s ? `${fmt(s.mean)}<small>ms</small>` : '–';
  $('#' + id + 'Sub').textContent = s ? `median ${fmt(s.med)} · range ${fmt(s.min)}–${fmt(s.max)} · σ ${fmt(s.sd)} ms` : '';
}
function renderResults() {
  if (!R) return;
  kpi('kFirst', R.sFirst); kpi('kFull', R.sFull);
  $('#kScan').innerHTML = R.sFill ? `${fmt(R.sFill.mean)}<small>ms</small>` : '–';
  $('#kScanSub').textContent = R.sFill ? 'from first change to whole image' : '';
  const okN = R.events.filter(e => e.ok && !e.excluded).length;
  $('#kCount').textContent = `${okN} / ${R.events.length}`;
  $('#kCountSub').textContent = R.events.length ? 'complete / detected' : '';
  const frameMs = 1000 / R.fps;
  const notes = [...R.msg];
  if (R.sFirst) notes.push(`Timed from the reference screen's first change. One frame at ${fmt(R.fps, 0)} fps is ${fmt(frameMs, 2)} ms, so a single flash is only accurate to ±${fmt(frameMs, 1)} ms. The average of ${R.sFirst.n} flashes is about ±${fmt(Math.max(R.sFirst.sd, frameMs / Math.sqrt(12)) / Math.sqrt(R.sFirst.n), 1)} ms.`);
  if (R.sFirst && R.sFirst.n < 10) notes.push('Fewer than 10 flashes measured. Record a longer clip for a steadier average.');
  notes.push(R.used.length ? `Levels you set: ${R.used.join(', ')}.${R.used.length < 4 ? ' The rest are automatic.' : ''}` : 'White and dark levels were set automatically.');
  if (A.missing) notes.push(`${A.missing} frame(s) could not be decoded and were filled with the neighbouring frame.`);
  $('#resNote').textContent = notes.join(' ');
  const tb = $('#evTable tbody');
  tb.innerHTML = R.events.map((e, i) => `<tr data-i="${i}" class="${i === selEv ? 'sel' : ''}">
    <td>${e.n}</td><td class="mono">${A.a + e.refFirst}</td>
    <td>${e.firstMs != null ? `<span class="ms">${fmt(e.firstMs)} ms</span><span class="fr">${e.fpvFirst - e.refFirst} fr</span>` : '–'}</td>
    <td>${e.fullMs != null ? `<span class="ms">${fmt(e.fullMs)} ms</span><span class="fr">${e.fpvFull - e.refFirst} fr</span>` : '–'}</td>
    <td>${e.fillMs != null ? `${fmt(e.fillMs)} ms` : '–'}</td>
    <td class="${e.excluded ? 'bad' : e.ok ? 'ok' : 'bad'}">${e.excluded ? 'excluded' : e.ok ? (e.edited ? '✓ set by you' : '✓ ok') : esc(e.status)}</td></tr>`).join('');
  drawOverview();
  if (selEv >= 0 && selEv < R.events.length) showDetail(selEv, true); else $('#detail').hidden = true;
}
$('#evTable tbody').addEventListener('click', e => { const tr = e.target.closest('tr'); if (tr) showDetail(+tr.dataset.i); });
$('#detPrev').addEventListener('click', () => R && selEv > 0 && showDetail(selEv - 1));
$('#detNext').addEventListener('click', () => R && selEv < R.events.length - 1 && showDetail(selEv + 1));

$('#csvBtn').addEventListener('click', () => {
  if (!R) return;
  const rows = [['flash', 'ref_first_frame', 'ref_full_frame', 'fpv_first_frame', 'fpv_full_frame', 'first_change_ms', 'whole_image_ms', 'fill_ms', 'status']];
  for (const e of R.events) rows.push([e.n, A.a + e.refFirst, e.refFull != null ? A.a + e.refFull : '', e.fpvFirst != null ? A.a + e.fpvFirst : '', e.fpvFull != null ? A.a + e.fpvFull : '',
    e.firstMs != null ? e.firstMs.toFixed(2) : '', e.fullMs != null ? e.fullMs.toFixed(2) : '', e.fillMs != null ? e.fillMs.toFixed(2) : '', e.excluded ? 'excluded' : e.status]);
  rows.push([]);
  rows.push(['capture_fps', R.fps]);
  if (R.sFirst) rows.push(['first_change_mean_ms', R.sFirst.mean.toFixed(2), 'median', R.sFirst.med.toFixed(2)]);
  if (R.sFull) rows.push(['whole_image_mean_ms', R.sFull.mean.toFixed(2), 'median', R.sFull.med.toFixed(2)]);
  const blob = new Blob([rows.map(r => r.join(',')).join('\n')], { type: 'text/csv' });
  const a = document.createElement('a'); a.href = URL.createObjectURL(blob); a.download = 'fpv-latency.csv'; a.click();
  setTimeout(() => URL.revokeObjectURL(a.href), 2000);
});

/* ---- charts ---- */
function setupCanvas(cv) {
  const dpr = window.devicePixelRatio || 1, w = cv.clientWidth, h = cv.clientHeight;
  if (cv.width !== Math.round(w * dpr) || cv.height !== Math.round(h * dpr)) { cv.width = Math.round(w * dpr); cv.height = Math.round(h * dpr); }
  const ctx = cv.getContext('2d'); ctx.setTransform(dpr, 0, 0, dpr, 0, 0); ctx.clearRect(0, 0, w, h);
  return { ctx, w, h };
}
function niceStep(range, target) {
  const raw = range / Math.max(1, target), p = 10 ** Math.floor(Math.log10(raw)), m = raw / p;
  return (m < 1.5 ? 1 : m < 3.5 ? 2 : m < 7.5 ? 5 : 10) * p;
}
// o: {x0,x1, series:[{v:Float32Array, off, color}], step, dots, markers:[{x,color,label,dash}], ticks:{unit, scale, origin}, hover}
function lineChart(cv, o) {
  const { ctx, w, h } = setupCanvas(cv);
  if (w < 20) return null;
  const top = o.markers?.some(m => m.label) ? 34 : 10;
  const pad = { l: 44, r: 14, t: top, b: 26 };
  const pw = w - pad.l - pad.r, ph = h - pad.t - pad.b;
  const X = x => pad.l + (x - o.x0) / Math.max(1e-9, o.x1 - o.x0) * pw;
  const Y = v => pad.t + (1 - v) * ph;
  ctx.font = '11px system-ui, sans-serif'; ctx.textBaseline = 'middle';
  // y grid
  for (const v of [0, 0.5, 1]) {
    ctx.strokeStyle = v === 0 ? COL.axis : COL.grid; ctx.lineWidth = 1;
    ctx.beginPath(); ctx.moveTo(pad.l, Math.round(Y(v)) + 0.5); ctx.lineTo(w - pad.r, Math.round(Y(v)) + 0.5); ctx.stroke();
    ctx.fillStyle = COL.ink2; ctx.textAlign = 'right'; ctx.fillText(Math.round(v * 100) + '%', pad.l - 6, Y(v));
  }
  // x ticks (in display units: value = (x - origin) * scale)
  const t = o.ticks, uRange = (o.x1 - o.x0) * t.scale, st = niceStep(uRange, Math.max(2, pw / 90));
  const u0 = Math.ceil(((o.x0 - t.origin) * t.scale) / st) * st;
  ctx.textAlign = 'center'; ctx.textBaseline = 'top'; ctx.fillStyle = COL.ink2;
  for (let u = u0; u <= (o.x1 - t.origin) * t.scale + 1e-9; u += st) {
    const x = X(u / t.scale + t.origin);
    ctx.fillText(`${+u.toFixed(3)}${t.unit}`, x, h - pad.b + 7);
    ctx.strokeStyle = COL.axis; ctx.beginPath(); ctx.moveTo(Math.round(x) + 0.5, h - pad.b); ctx.lineTo(Math.round(x) + 0.5, h - pad.b + 4); ctx.stroke();
  }
  // markers
  let lastLabelX = -1e9, row = 0;
  for (const m of (o.markers || [])) {
    const x = Math.round(X(m.x)) + 0.5;
    if (x < pad.l - 1 || x > w - pad.r + 1) continue;
    ctx.strokeStyle = m.color; ctx.lineWidth = m.width || 1.5; ctx.setLineDash(m.dash ? [4, 3] : []);
    ctx.beginPath(); ctx.moveTo(x, m.short ? Y(0) - 8 : pad.t); ctx.lineTo(x, Y(0)); ctx.stroke(); ctx.setLineDash([]);
    if (m.label) {
      row = x - lastLabelX < 120 ? (row ? 0 : 1) : 0; lastLabelX = x;
      ctx.font = '600 11px system-ui, sans-serif'; ctx.textBaseline = 'middle';
      ctx.textAlign = x > w - 90 ? 'right' : x < pad.l + 60 ? 'left' : 'center';
      ctx.fillStyle = COL.ink; ctx.fillText(m.label, x, 8 + row * 13);
      ctx.font = '11px system-ui, sans-serif';
    }
  }
  // series
  for (const s of o.series) {
    ctx.strokeStyle = s.color; ctx.lineWidth = 2; ctx.lineJoin = 'round'; ctx.beginPath();
    const off = s.off || 0, val = i => s.v[i - off];
    const i0 = Math.max(off, Math.floor(o.x0)), i1 = Math.min(off + s.v.length - 1, Math.ceil(o.x1));
    for (let i = i0; i <= i1; i++) {
      const x = X(i), y = Y(val(i));
      if (i === i0) ctx.moveTo(x, y);
      else if (o.step) { ctx.lineTo(x, Y(val(i - 1))); ctx.lineTo(x, y); }
      else ctx.lineTo(x, y);
    }
    ctx.stroke();
    if (o.dots) {
      for (let i = i0; i <= i1; i++) {
        ctx.beginPath(); ctx.arc(X(i), Y(val(i)), 4, 0, Math.PI * 2);
        ctx.fillStyle = s.color; ctx.fill(); ctx.lineWidth = 2; ctx.strokeStyle = COL.surface; ctx.stroke();
      }
    }
  }
  // hover crosshair
  if (o.hover != null && o.hover >= o.x0 && o.hover <= o.x1) {
    const x = Math.round(X(o.hover)) + 0.5;
    ctx.strokeStyle = COL.ink2; ctx.lineWidth = 1; ctx.beginPath(); ctx.moveTo(x, pad.t); ctx.lineTo(x, Y(0)); ctx.stroke();
    for (const s of o.series) { const v = s.v[o.hover - (s.off || 0)]; if (v == null) continue; ctx.beginPath(); ctx.arc(X(o.hover), Y(v), 5, 0, Math.PI * 2); ctx.fillStyle = s.color; ctx.fill(); ctx.lineWidth = 2; ctx.strokeStyle = COL.surface; ctx.stroke(); }
  }
  return { X, Y, pad, pw, ph, w, h, invX: px => o.x0 + (px - pad.l) / pw * (o.x1 - o.x0) };
}

const OV = { hover: null, geo: null };
function drawOverview() {
  if (!R || $('#results').hidden) return;
  const markers = R.events.map((e, i) => ({ x: e.refFirst, color: i === selEv ? COL.ink : (e.ok && !e.excluded ? COL.ink2 : '#806000'), short: i !== selEv, width: i === selEv ? 2 : 1.5 }));
  OV.geo = lineChart($('#overview'), {
    x0: 0, x1: A.N - 1, series: [{ v: R.refSig, color: COL.ref }, { v: R.fpvSig, color: COL.fpv }],
    markers, ticks: { unit: ' s', scale: 1 / R.fps, origin: 0 }, hover: OV.hover,
  });
}
function tipHtml(title, rows) {
  return `<div style="font-weight:600;margin-bottom:2px">${title}</div>` + rows.map(([c, l, v]) => `<div class="r"><i class="sw" style="background:${c}"></i>${l}<b style="margin-left:auto;padding-left:10px">${v}</b></div>`).join('');
}
function placeTip(tip, cv, px, py) {
  tip.hidden = false;
  const w = tip.offsetWidth, cw = cv.clientWidth;
  tip.style.left = (px + 14 + w > cw ? px - 14 - w : px + 14) + 'px';
  tip.style.top = Math.max(0, py - 40) + 'px';
}
$('#overview').addEventListener('pointermove', e => {
  if (!R || !OV.geo) return;
  const r = e.currentTarget.getBoundingClientRect(), px = e.clientX - r.left;
  const i = clamp(Math.round(OV.geo.invX(px)), 0, A.N - 1);
  if (i !== OV.hover) { OV.hover = i; drawOverview(); }
  $('#ovTip').innerHTML = tipHtml(`frame ${A.a + i} · ${fmt(i / R.fps, 3)} s`, [[COL.ref, 'Reference', Math.round(R.refSig[i] * 100) + '%'], [COL.fpv, 'FPV screen', Math.round(R.fpvSig[i] * 100) + '%']]);
  placeTip($('#ovTip'), e.currentTarget, px, e.clientY - r.top);
});
$('#overview').addEventListener('pointerleave', () => { OV.hover = null; $('#ovTip').hidden = true; drawOverview(); });
$('#overview').addEventListener('click', e => {
  if (!R || !OV.geo || !R.events.length) return;
  const r = e.currentTarget.getBoundingClientRect(), x = OV.geo.invX(e.clientX - r.left);
  let best = 0; R.events.forEach((ev, i) => { if (Math.abs(ev.refFirst - x) < Math.abs(R.events[best].refFirst - x)) best = i; });
  showDetail(best);
  $('#detail').scrollIntoView({ behavior: 'smooth', block: 'start' });
});

const EV = { hover: null, geo: null, token: 0 };
function evWindow(e) {
  const last = e.fpvFull ?? e.fpvFirst ?? Math.min(A.N - 1, e.refFirst + Math.round(R.fps * 0.1));
  return { x0: Math.max(e.d0, e.refFirst - 5), x1: Math.min(e.end, Math.max(last + 6, e.refFirst + 12)) };
}
function drawEvChart() {
  if (selEv < 0 || !R) return;
  const e = R.events[selEv], win = evWindow(e);
  const markers = [{ x: e.refFirst, color: COL.ref, dash: true, label: 'reference starts' }];
  if (e.fpvFirst != null) markers.push({ x: e.fpvFirst, color: COL.fpv, label: `first change ${fmt(e.firstMs)} ms` });
  if (e.fpvFull != null) markers.push({ x: e.fpvFull, color: COL.ink, label: `whole image ${fmt(e.fullMs)} ms` });
  EV.geo = lineChart($('#evChart'), {
    ...win, series: [{ v: e.rf, off: e.d0, color: COL.ref }, { v: e.ff, off: e.d0, color: COL.fpv }], step: true, dots: true,
    markers, ticks: { unit: ' ms', scale: 1000 / R.fps, origin: e.refFirst }, hover: EV.hover,
  });
}
$('#evChart').addEventListener('pointermove', ev => {
  if (!EV.geo || selEv < 0) return;
  const e = R.events[selEv], win = evWindow(e);
  const r = ev.currentTarget.getBoundingClientRect(), px = ev.clientX - r.left;
  const i = clamp(Math.round(EV.geo.invX(px)), win.x0, win.x1);
  if (i !== EV.hover) { EV.hover = i; drawEvChart(); }
  $('#evTip').innerHTML = tipHtml(`${fmt((i - e.refFirst) * 1000 / R.fps)} ms · frame ${A.a + i}`, [[COL.ref, 'Reference', Math.round(e.rf[i - e.d0] * 100) + '%'], [COL.fpv, 'FPV screen', Math.round(e.ff[i - e.d0] * 100) + '%']]);
  placeTip($('#evTip'), ev.currentTarget, px, ev.clientY - r.top);
});
$('#evChart').addEventListener('pointerleave', () => { EV.hover = null; $('#evTip').hidden = true; drawEvChart(); });

async function showDetail(i, keepFilm) {
  if (!R || i < 0 || i >= R.events.length) return;
  const changed = i !== selEv;
  selEv = i;
  const e = R.events[i];
  $('#detail').hidden = false;
  [...$('#evTable tbody').children].forEach((tr, j) => tr.classList.toggle('sel', j === i));
  $('#detTitle').textContent = `Flash #${e.n}`;
  $('#detPrev').disabled = i === 0; $('#detNext').disabled = i === R.events.length - 1;
  const k = (l, v, s) => `<div class="kpi"><div class="kpi-label">${l}</div><div class="kpi-val">${v}</div><div class="kpi-sub">${s}</div></div>`;
  $('#detKpis').innerHTML =
    k('First pixel change', e.firstMs != null ? `${fmt(e.firstMs)}<small>ms</small>` : '–', e.fpvFirst != null ? `${e.fpvFirst - e.refFirst} frames · frame ${A.a + e.fpvFirst}` : esc(e.status)) +
    k('Whole image changed', e.fullMs != null ? `${fmt(e.fullMs)}<small>ms</small>` : '–', e.fpvFull != null ? `${e.fpvFull - e.refFirst} frames · frame ${A.a + e.fpvFull}` : '') +
    k('Fill time', e.fillMs != null ? `${fmt(e.fillMs)}<small>ms</small>` : '–', 'first change → whole image') +
    k('Reference start', `<span class="mono" style="font-size:22px">#${A.a + e.refFirst}</span>`, e.refFull != null ? `whole reference after ${fmt((e.refFull - e.refFirst) * 1000 / R.fps)} ms` : '');
  const ed = edits.get(e.key);
  $('#detExclude').textContent = e.excluded ? 'Include this flash' : 'Exclude this flash';
  $('#detReset').hidden = !(ed && (ed.first != null || ed.full != null));
  drawOverview();
  drawEvChart();
  drawScanMap(e);
  if (!keepFilm || changed) await drawFilm(e); else markFilm(e);
}
function setEdit(e, patch) {
  const ed = { ...(edits.get(e.key) || {}), ...patch };
  edits.set(e.key, ed);
  compute(); renderResults();
}
$('#detExclude').addEventListener('click', () => { if (!R || selEv < 0) return; const e = R.events[selEv]; setEdit(e, { excluded: !e.excluded }); });
$('#detReset').addEventListener('click', () => { if (!R || selEv < 0) return; const e = R.events[selEv]; setEdit(e, { first: null, full: null }); });
$('#film').addEventListener('click', ev => {
  const b = ev.target.closest('button[data-set]'); if (!b || !R || selEv < 0) return;
  const e = R.events[selEv], abs = A.a + +b.closest('.tile').dataset.j;
  if (b.dataset.set === 'first') setEdit(e, { first: abs, ...(e.fpvFull != null && e.fpvFull + A.a < abs ? { full: abs } : {}) });
  else setEdit(e, { full: abs, ...(e.fpvFirst == null || e.fpvFirst + A.a > abs ? { first: abs } : {}) });
});
function markFilm(e) {
  for (const tile of $('#film').querySelectorAll('.tile')) {
    const j = +tile.dataset.j;
    tile.classList.toggle('k-ref', j === e.refFirst);
    tile.classList.toggle('k-first', j === e.fpvFirst);
    tile.classList.toggle('k-full', j === e.fpvFull);
    tile.querySelector('.tag').textContent = j === e.fpvFull ? 'WHOLE IMAGE' : j === e.fpvFirst ? 'FIRST PIXEL' : j === e.refFirst ? 'REF START' : '';
    const ms = (j - e.refFirst) * 1000 / R.fps;
    tile.querySelector('.tms').textContent = `${ms >= 0 ? '+' : ''}${fmt(ms)} ms`;
  }
}

function drawScanMap(e) {
  const r = A.rois.fpv, cv = $('#scanMap'), legend = $('#scanLegend');
  cv.width = r.cols; cv.height = r.rows;
  const ctx = cv.getContext('2d'), img = ctx.createImageData(r.cols, r.rows);
  const t = new Float32Array(r.cells).fill(NaN);
  let tmin = Infinity, tmax = -Infinity;
  if (e.fpvFirst != null) {
    for (let c = 0; c < r.cells; c++) {
      if (!e.Lf.valid[c]) continue;
      for (let j = e.refFirst; j <= e.end; j++) if (cellOn(e, c, j, R.level)) {
        t[c] = (j - e.refFirst) * 1000 / R.fps; tmin = Math.min(tmin, t[c]); tmax = Math.max(tmax, t[c]); break;
      }
    }
  }
  // sequential orange ramp, light = early, dark = late
  const L = [253, 214, 189], D = [122, 44, 8];
  for (let c = 0; c < r.cells; c++) {
    const q = c * 4;
    if (Number.isNaN(t[c])) { img.data[q] = img.data[q + 1] = img.data[q + 2] = 40; }
    else {
      const f = tmax > tmin ? (t[c] - tmin) / (tmax - tmin) : 0;
      for (let ch = 0; ch < 3; ch++) img.data[q + ch] = Math.round(L[ch] + (D[ch] - L[ch]) * f);
    }
    img.data[q + 3] = 255;
  }
  ctx.putImageData(img, 0, 0);
  cv.style.aspectRatio = `${A.boxes.fpv.w} / ${A.boxes.fpv.h}`;
  legend.innerHTML = tmin <= tmax
    ? `<div class="wrap"><div class="bar" style="background:linear-gradient(rgb(${L}),rgb(${D}))"></div><div class="lbls"><span>${fmt(tmin)} ms</span><span>${fmt(tmax)} ms</span></div></div>`
    : '<span>no change</span>';
}

async function drawFilm(e) {
  const token = ++EV.token, film = $('#film');
  film.innerHTML = '<div class="film-msg">Decoding frames…</div>';
  const last = Math.max(e.fpvFull ?? e.fpvFirst ?? 0, e.refFirst + Math.round(R.fps * 0.12));
  let frames = [];
  for (let j = Math.max(0, e.refFirst - 2); j <= Math.min(A.N - 1, last + 2); j++) frames.push(j);
  const key = new Set([e.refFirst - 1, e.refFirst, e.fpvFirst - 1, e.fpvFirst, e.fpvFirst + 1, e.fpvFull - 1, e.fpvFull, last + 1].filter(x => Number.isFinite(x)));
  if (frames.length > 80) {
    const step = frames.length / 70;
    const pick = new Set([...key].filter(x => x >= frames[0] && x <= frames[frames.length - 1]));
    for (let q = 0; q < frames.length; q += step) pick.add(frames[Math.floor(q)]);
    frames = [...pick].sort((x, y) => x - y);
  }
  const H = 192; // device px per crop
  const crop = (b) => { const c = document.createElement('canvas'); c.height = H; c.width = Math.max(8, Math.round(H * b.w / b.h)); return c; };
  const tiles = new Map();
  try {
    await forFrames(frames.map(j => A.a + j), (src, p) => {
      if (token !== EV.token) return;
      const j = p - A.a, cs = [];
      for (const kind of ['ref', 'fpv']) {
        const b = A.boxes[kind], c = crop(b), cx = c.getContext('2d'), s = H / b.h;
        cx.fillStyle = '#000'; cx.fillRect(0, 0, c.width, c.height);
        cx.setTransform(s, 0, 0, s, -b.x * s, -b.y * s); drawDisplay(cx, src);
        cs.push(c);
      }
      tiles.set(j, cs);
    });
  } catch (err) {
    if (token === EV.token) film.innerHTML = `<div class="film-msg">Could not decode frames: ${esc(err.message)}</div>`;
    return;
  }
  if (token !== EV.token) return;
  film.innerHTML = '';
  for (const j of frames) {
    const cs = tiles.get(j); if (!cs) continue;
    const tile = document.createElement('div'); tile.className = 'tile'; tile.dataset.j = j;
    const pair = document.createElement('div'); pair.className = 'pair';
    cs.forEach(c => { c.style.height = '72px'; pair.append(c); });
    tile.innerHTML = '<div class="tag"></div>';
    tile.append(pair);
    tile.insertAdjacentHTML('beforeend', `<div class="t"><span class="tms"></span> <span style="color:#777">#${A.a + j}</span></div>
      <div class="setbtns"><button data-set="first" title="The FPV screen starts to change in this frame">First</button><button data-set="full" title="The whole FPV screen is white in this frame">Whole</button></div>`);
    film.append(tile);
  }
  markFilm(e);
}

function redrawAll() { drawOverview(); drawEvChart(); }
let rT = 0;
window.addEventListener('resize', () => { clearTimeout(rT); rT = setTimeout(redrawAll, 100); });

// debug hook (handy from the browser console)
window.__fpv = { get V() { return V; }, get R() { return R; }, get A() { return A; }, boxes, cal, loadFile, analyse, requestPreview };

/* ---- installable app (Chrome / Edge "Install"), works offline ---- */
let installEvt = null;
window.addEventListener('beforeinstallprompt', e => { e.preventDefault(); installEvt = e; $('#installBtn').hidden = false; });
window.addEventListener('appinstalled', () => { installEvt = null; $('#installBtn').hidden = true; });
$('#installBtn').addEventListener('click', async () => {
  if (!installEvt) return;
  installEvt.prompt();
  try { await installEvt.userChoice; } catch { /* dismissed */ }
  installEvt = null; $('#installBtn').hidden = true;
});
if ('serviceWorker' in navigator && (location.protocol === 'https:' || location.hostname === 'localhost')) {
  window.addEventListener('load', () => { navigator.serviceWorker.register('sw.js').catch(() => { /* not allowed here */ }); });
}

route();
})();
