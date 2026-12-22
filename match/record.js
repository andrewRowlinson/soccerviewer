// Recording a clip: the record button among the views, its options, the finished
// clip's preview, and the encoder behind them. The browser's own H.264
// encoder (WebCodecs) makes the frames and mp4.js puts them in a file, so
// nothing is uploaded and nothing is installed. Where the browser has no such
// encoder the button stays hidden.
//
// The video is what the picture shows, whatever view is on and however the
// viewer moves it meanwhile. It is not a screen capture: while it records,
// each picture moves the match on by exactly one video frame, and only once
// the data for it is loaded and the encoder has room (wait). A slow machine
// takes longer over the same smooth video; a hidden tab simply pauses it.
//
// createRecorder({ renderer, picture, ui, match, moments, last, FPS, cutCamera, eyeHud })
//   picture: scene.js's, whose shape becomes the video's while it records
//   last: the timeline's last frame; cutCamera(): the follow cameras arrive
//   framed on the new shape rather than easing to it; eyeHud(): gaze.js's chip
// -> recorder, which the render loop asks, each time round:
//   wait(ready)   true: draw nothing yet. ready(dt) says whether the data for
//                 a picture dt from now is resident
//   dt(real)      the time step to draw with
//   grab()        after the draw: the picture goes into the video
import { Mp4Writer } from './mp4.js';
import { holdTime, stepTime, releaseTime } from './time.js';

const RATE = 30;                       // video frames per second
const MAX_S = 180;                     // the longest clip
const KEY_EVERY = 2 * RATE;            // frames between key frames: seeking lands on one
const QUEUE = 6;                       // frames the encoder may be behind
const ARM_S = 1.2;                     // a whole moment: the camera settles on it before the first frame
const READY_MS = 5000;                 // data that has not come by now is not coming
// Mbit/s: players and lines hold up at far less, the grass is what needs it.
// At 10 it is hard to tell from 16, at 8 and below it smears
const SHAPES = {
  wide: { w: 1920, h: 1080, mbit: 10 },
  square: { w: 1080, h: 1080, mbit: 7 },
  tall: { w: 1080, h: 1920, mbit: 10 },
};
const QUALITY = { low: 0.6, standard: 1, best: 1.6 };   // times the shape's mbit
// H.264 High, Main, then Baseline, at level 4.0: what phones and the social sites take
const CODECS = ['avc1.640028', 'avc1.4d0028', 'avc1.42e028'];
const STORE = 'soccerviewer.record';

const $ = id => document.getElementById(id);
const mmss = s => `${Math.floor(s / 60)}:${String(Math.floor(s % 60)).padStart(2, '0')}`;

const configOf = (codec, { w, h, mbit }) => ({ codec, width: w, height: h, framerate: RATE,
  bitrate: mbit * 1e6, avc: { format: 'avc' } });
async function findCodec() {
  if (!('VideoEncoder' in window && 'VideoFrame' in window)) return null;
  for (const codec of CODECS) {
    try {
      const all = await Promise.all(Object.values(SHAPES).map(s => VideoEncoder.isConfigSupported(configOf(codec, s))));
      if (all.every(r => r.supported)) return codec;
    } catch { /* not this one */ }
  }
  return null;
}

export function createRecorder({ renderer, picture, ui, match, moments, last, FPS, cutCamera, eyeHud }) {
  const btn = $('rec'), more = $('recMore'), opts = $('recOpts'), label = $('recLabel');
  const hudBox = $('recHud'), caption = $('recCaption'), pick = $('recMoment');
  const done = $('recDone'), video = $('recVideo'), note = $('recNote'), save = $('recSave'), share = $('recShare');

  let codec = null;
  let state = 'off';                   // off → (arming →) on → saving → off
  let shape = null, encoder = null, mp4 = null, failed = null;
  let n = 0, stopAt = Infinity, armed = 0, nextAt = 0, waited = 0, clipName = '';
  const comp = document.createElement('canvas'), g = comp.getContext('2d', { alpha: false });

  // ---- the options ----
  const radio = (name, value) => document.querySelector(`input[name="${name}"]${value ? `[value="${value}"]` : ':checked'}`);
  const shapeNow = () => radio('recShape').value, qualityNow = () => radio('recQuality').value;
  // what ten seconds come to, under each quality
  const showQuality = () => {
    for (const [quality, x] of Object.entries(QUALITY))
      radio('recQuality', quality).parentElement.querySelector('small').textContent =
        `${Math.round(SHAPES[shapeNow()].mbit * x * 10 / 8)} MB per 10 s`;
  };
  try {
    const kept = JSON.parse(localStorage.getItem(STORE) ?? '{}');
    if (Object.hasOwn(SHAPES, kept.shape)) radio('recShape', kept.shape).checked = true;
    if (Object.hasOwn(QUALITY, kept.quality)) radio('recQuality', kept.quality).checked = true;
    if (kept.hud === false) hudBox.checked = false;
  } catch { /* no storage: the defaults */ }
  showQuality();
  opts.addEventListener('change', () => {
    showQuality();
    try { localStorage.setItem(STORE, JSON.stringify({ shape: shapeNow(), quality: qualityNow(), hud: hudBox.checked })); } catch { /* not kept */ }
  });
  const openOpts = on => {
    opts.hidden = !on; more.setAttribute('aria-expanded', on);
    if (on) opts.style.top = btn.getBoundingClientRect().top + 'px';
  };
  more.onclick = () => { more.blur(); openOpts(opts.hidden); };
  addEventListener('pointerdown', e => {
    if (!opts.hidden && !opts.contains(e.target) && !more.contains(e.target)) openOpts(false);
  });
  // what is typed here is not for the viewer's own keys
  for (const el of [opts, done]) for (const type of ['keydown', 'keyup'])
    el.addEventListener(type, e => {
      if (el === opts && type === 'keydown' && e.key === 'Escape') { openOpts(false); more.focus(); }
      e.stopPropagation();
    });

  // whole moments: from the run-up the menu gives to a few seconds after
  const list = [];
  for (const [key, title, after] of [['goal', 'Goals', 5], ['shot', 'Shots', 4], ['corner', 'Corners', 8], ['fk', 'Free kicks', 8]]) {
    if (!moments[key].length) continue;
    const og = document.createElement('optgroup');
    og.label = title;
    for (const m of moments[key]) {
      og.append(new Option(m.label, list.length));
      list.push({ ...m, stop: (m.end ?? m.seq) + after * FPS });
    }
    pick.append(og);
  }
  $('recMomentRow').hidden = !list.length;
  pick.onchange = () => {
    const m = list[pick.value];
    pick.value = '';
    if (m) start(m);
  };

  // ---- start and stop ----
  function show() {
    const on = state === 'on' || state === 'arming';
    document.body.classList.toggle('rec', on);
    btn.classList.toggle('on', on);
    btn.disabled = state === 'saving';
    $('recBox').classList.toggle('busy', state !== 'off');
    btn.setAttribute('aria-pressed', on);
    btn.ariaLabel = on ? 'stop recording' : 'record';
    btn.title = on ? 'stop recording (R)' : 'record what you see as a video (R)';
    label.textContent = state === 'on' ? mmss(n / RATE) : '…';
  }

  function start(moment = null) {
    if (state !== 'off' || !codec) return;
    openOpts(false);
    shape = { ...SHAPES[shapeNow()] };
    shape.mbit *= QUALITY[qualityNow()];
    failed = null; n = 0; armed = 0; waited = 0; nextAt = 0; clipName = '';
    stopAt = moment ? Math.min(moment.stop, last) : Infinity;
    mp4 = new Mp4Writer({ width: shape.w, height: shape.h, fps: RATE });
    encoder = new VideoEncoder({ output: (chunk, meta) => mp4.add(chunk, meta), error: e => { failed ??= e; } });
    encoder.configure(configOf(codec, shape));
    comp.width = shape.w; comp.height = shape.h;
    picture.setShape(shape);
    document.body.append(overlay.canvas);
    overlay.reset();
    cutCamera();
    if (moment) {
      ui.goTo(moment, { play: false });
      state = 'arming';
    } else roll();
    show();
  }
  function roll() {
    state = 'on'; waited = 0;
    holdTime();
    // record on the final whistle would be a clip of one frame
    if (ui.frame < last) ui.setPlaying(true);
    show();
  }

  async function stop() {
    if (state === 'arming') { state = 'off'; encoder.close(); release(); show(); return; }
    if (state !== 'on') return;
    state = 'saving';
    ui.setPlaying(false);
    release();
    show();
    let blob = null;
    try {
      if (encoder.state === 'configured') await encoder.flush();
      if (failed) throw failed;
      blob = mp4.blob();
    } catch (e) { failed ??= e; console.error('[record]', e); }
    if (encoder.state !== 'closed') encoder.close();
    encoder = mp4 = null;
    state = 'off';
    show();
    preview(blob);
  }
  function release() {
    releaseTime();
    picture.setShape(null);
    overlay.canvas.remove();
    cutCamera();
  }

  btn.onclick = () => { btn.blur(); if (state === 'off') start(); else stop(); };
  addEventListener('keydown', e => {
    if (e.key.toLowerCase() !== 'r' || e.repeat || e.metaKey || e.ctrlKey || e.altKey) return;
    if (/^(SELECT|TEXTAREA)$/.test(e.target.tagName)) return;
    if (!btn.hidden) btn.click();
  });

  // ---- the finished clip ----
  let url = null;
  function preview(blob) {
    if (url) URL.revokeObjectURL(url);
    url = blob && URL.createObjectURL(blob);
    video.hidden = save.hidden = !blob;
    share.hidden = true;
    if (blob) {
      const file = new File([blob], `${clipName || 'clip'}.mp4`, { type: 'video/mp4' });
      video.src = url;
      video.play().catch(() => {});
      save.href = url; save.download = file.name;
      share.hidden = !navigator.canShare?.({ files: [file] });
      share.onclick = () => navigator.share({ files: [file] }).catch(e => { if (e.name !== 'AbortError') console.warn('[record] share', e); });
      note.textContent = `${mmss(n / RATE)} · ${shape.w} × ${shape.h} · ${Math.max(1, Math.round(blob.size / 1e6))} MB`
        + (n >= MAX_S * RATE ? ` · stopped at ${MAX_S / 60} minutes, the longest a clip can be` : '');
    } else note.textContent = `The browser could not make this video: ${failed?.message || 'no reason given'}`;
    done.showModal();
    if (blob) save.focus();
  }
  $('recClose').onclick = () => done.close();
  // Escape would throw the clip away unasked
  done.addEventListener('cancel', e => e.preventDefault());
  done.addEventListener('close', () => {
    video.pause(); video.removeAttribute('src'); video.load();
    if (url) { URL.revokeObjectURL(url); url = null; }
  });

  // ---- score, clock, names and caption, drawn as part of the picture ----
  // One canvas does for both: it lies over the picture on the page, where the
  // page's own text is hidden meanwhile, and goes into every video frame.
  const overlay = (() => {
    const canvas = document.createElement('canvas'), c = canvas.getContext('2d');
    canvas.id = 'recOverlay';
    let key = null;
    const font = (weight, px) => { c.font = `${weight} ${px}px system-ui, sans-serif`; };
    const shadow = blur => { c.shadowColor = blur ? 'rgba(0,0,0,.8)' : 'transparent'; c.shadowBlur = blur; };
    const plate = (x, y, w, h, r, fill) => { c.fillStyle = fill; c.beginPath(); c.roundRect(x, y, w, h, r); c.fill(); };
    // the largest size up to px at which s fits
    const fitFont = (weight, px, s, room) => { font(weight, px); const w = c.measureText(s).width; if (w > room) font(weight, px * room / w); };
    // a name chip centred on the picture, with the kit's edge and, for the
    // eye view, the arrow the way their team attacks
    function chip(s, y, edge, ink, k, deg = null) {
      const h = 58 * k, pad = 28 * k, tail = deg === null ? 0 : 40 * k;
      fitFont(600, 30 * k, s, canvas.width - 80 * k - 2 * pad - tail);
      const tw = c.measureText(s).width, w = tw + 2 * pad + tail, x = (canvas.width - w) / 2;
      plate(x, y, w, h, 8 * k, 'rgba(0,0,0,.667)');
      c.fillStyle = edge; c.fillRect(x, y, 6 * k, h);
      c.fillStyle = ink; c.textAlign = 'left';
      c.fillText(s, x + pad, y + h / 2 + k);
      if (deg === null) return;
      c.save();
      c.translate(x + pad + tw + 24 * k, y + h / 2); c.rotate(deg * Math.PI / 180); c.scale(2.1 * k, 2.1 * k);
      c.strokeStyle = ink; c.lineWidth = 1.8; c.lineCap = c.lineJoin = 'round';
      c.beginPath(); c.moveTo(0, 5); c.lineTo(0, -4); c.moveTo(-3.5, -.5); c.lineTo(0, -4.5); c.lineTo(3.5, -.5); c.stroke();
      c.restore();
    }
    function draw(hud, eye, note) {
      const W = canvas.width, H = canvas.height, k = Math.min(W, H) / 1080, edge = 32 * k;
      c.clearRect(0, 0, W, H);
      c.textBaseline = 'middle';
      if (hud || note) {
        const scrim = c.createLinearGradient(0, 0, 0, 170 * k);
        scrim.addColorStop(0, 'rgba(8,12,18,.5)'); scrim.addColorStop(1, 'rgba(8,12,18,0)');
        c.fillStyle = scrim; c.fillRect(0, 0, W, 170 * k);
      }
      const row = 46 * k;
      let x = edge, y = 30 * k, right = W - edge;
      if (hud) {
        c.textAlign = 'left';
        hud.teams.forEach((t, i) => {
          font(800, 31 * k);
          const w = c.measureText(t.tag).width + 34 * k;
          plate(x, y, w, row, 6 * k, t.shirt);
          c.fillStyle = t.ink; c.fillText(t.tag, x + 17 * k, y + row / 2 + k);
          x += w;
          if (i) return;
          c.fillStyle = '#eee'; shadow(6 * k);
          c.fillText(hud.score, x + 14 * k, y + row / 2 + k); shadow(0);
          x += c.measureText(hud.score).width + 28 * k;
        });
        font(700, 46 * k); c.textAlign = 'right'; c.fillStyle = '#eee'; shadow(8 * k);
        c.fillText(hud.clock, right, y + row / 2 + k); shadow(0);
        right -= c.measureText(hud.clock).width + 30 * k;
        x += 24 * k;
      }
      if (note) {                      // beside the score where it fits, else on a line of its own
        font(500, 29 * k);
        if (c.measureText(note).width > right - x) { x = edge; if (hud) y += row + 14 * k; right = W - edge; }
        fitFont(500, 29 * k, note, right - x);
        c.textAlign = 'left'; c.fillStyle = '#e4e8ee'; shadow(6 * k);
        c.fillText(note, x, y + row / 2 + k); shadow(0);
      }
      if (eye) chip(eye.text + (eye.deg === null ? '' : ' · attacking'), y + row + 18 * k,
                    eye.guess ? '#9ab' : '#4fc3f7', eye.guess ? '#cdd' : '#eee', k, eye.deg);
      if (hud?.chip) chip(hud.chip.text, H - 100 * k, hud.chip.colour, '#eee', k);
    }
    return {
      canvas,
      reset() { canvas.width = shape.w; canvas.height = shape.h; key = null; },
      update() {
        const hud = hudBox.checked ? ui.hud : null, eye = hudBox.checked ? eyeHud() : null, note = caption.value.trim();
        const now = JSON.stringify([hud, eye, note]);
        if (now !== key) { key = now; draw(hud, eye, note); }
      },
    };
  })();

  findCodec().then(found => {
    codec = found;
    $('recBox').hidden = !codec;
    if (!codec) console.info('[record] this browser has no H.264 encoder: no record button');
  });
  show();

  return {
    get on() { return state === 'on'; },
    wait(ready) {
      if (state !== 'on' && state !== 'arming') return false;
      if (failed) { if (state === 'arming') roll(); stop(); return false; }
      if (state === 'arming') return false;
      const t = performance.now();
      if (t < nextAt - 4 || encoder.encodeQueueSize > QUEUE) return true;
      if (!ready(1 / RATE)) {
        waited ||= t;
        if (t - waited < READY_MS) return true;
      }
      waited = 0;
      nextAt = Math.max(nextAt + 1000 / RATE, t);    // no faster than life, and no rush after a wait
      stepTime(1000 / RATE);
      return false;
    },
    dt(real) {
      if (state === 'arming') armed += real;
      return state === 'on' ? 1 / RATE : real;
    },
    grab(ready) {
      if (state === 'arming') { overlay.update(); if (armed > ARM_S && ready(0)) roll(); return; }
      if (state !== 'on' || failed) return;
      overlay.update();
      clipName ||= `${match.home_name || 'home'} v ${match.away_name || 'away'} ${ui.hud.clock}`
        .replace(/:/g, '-').replace(/[\\/*?"<>|\p{Cc}]/gu, '').trim();
      g.drawImage(renderer.domElement, 0, 0);
      g.drawImage(overlay.canvas, 0, 0);
      const frame = new VideoFrame(comp, { timestamp: Math.round(n * 1e6 / RATE), duration: Math.round(1e6 / RATE) });
      try { encoder.encode(frame, { keyFrame: n % KEY_EVERY === 0 }); }
      catch (e) { failed ??= e; }
      frame.close();
      n++;
      if (n % RATE === 0) show();
      if (ui.frame >= Math.min(stopAt, last) || n >= MAX_S * RATE) stop();
    },
    // for the console and tests
    start, stop, moments: list,
    get state() { return state; }, get frames() { return n; },
  };
}
