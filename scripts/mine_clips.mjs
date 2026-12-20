#!/usr/bin/env node
// Mines animation clips out of SkillCorner body-pose files: the real walk,
// run, sprint, sidestep, backpedal and standing turns of the players in the
// data, as averaged joint trajectories the viewer retargets onto its
// skeleton at load (match/mined.js). The GameplayFootball library has no
// walk, no backpedal, a half-second throw and turns that the engine
// rotates; the pose data has thousands of each.
//
// Every posed player's continuous runs of frames are scanned for:
//   walk     a full stride at walking pace, moving the way the hips face
//   run      a full stride at running pace; sprint, one at sprinting pace
//   side     a sidestep cycle (step out, close), moving across the hips
//   back     a full stride at walking pace, moving against the hips
//   turn     a standing change of hip facing of 30 deg or more, binned by
//            45 / 90 / 135 / 180 and mirrored onto left turns; the same
//            with the feed's possession on the turner as ballturn
//   throw    (off by default) both wrists above the nose for 0.2 s or more,
//            then the release; 1.2 s before it to 0.6 s after
//   slide, fall, getup  (off by default, not shipped: too few samples to
//            average without contorting the trunk) the one-shots, clustered
// Each sample is put in a canonical frame (mid-hip over the origin, facing
// +z as the viewer's natural pose does, scaled to a 0.506 m torso), strides
// and turns are resampled onto a fixed number of phase samples, and the
// per-joint median over the samples is the clip. Strides are symmetrised
// with their own mirrored half-phase shift, so the loop closes.
//
// Coordinates: provider x -> x, provider z (height) -> y, provider y -> -z,
// the viewer's frame (pose.js), metres.
//
//   node scripts/mine_clips.mjs <pose files...> [--out match/assets/mined_clips.json]
//                                [--limit <lines>] [--what walk,back,side,run,sprint,turn]
// A pose file is a .jsonl, a .jsonl.gz or the published .jsonl.zip (one
// entry, zip64). Files from the internet are untrusted: they are parsed as
// JSON only, never executed.
import fs from 'node:fs';
import zlib from 'node:zlib';
import readline from 'node:readline';
import { Readable } from 'node:stream';

const JOINTS = ['nose', 'neck', 'lEye', 'rEye', 'lEar', 'rEar', 'lShoulder', 'rShoulder',
  'lElbow', 'rElbow', 'lWrist', 'rWrist', 'lThumb', 'rThumb', 'lPinky', 'rPinky', 'midHip', 'lHip',
  'rHip', 'lKnee', 'rKnee', 'lAnkle', 'rAnkle', 'lHeel', 'rHeel', 'lBigToe', 'rBigToe', 'lSmallToe', 'rSmallToe'];
const NJ = JOINTS.length;
const JI = Object.fromEntries(JOINTS.map((n, i) => [n, i]));
const CORE = ['midHip', 'lHip', 'rHip', 'neck', 'lShoulder', 'rShoulder', 'lKnee', 'rKnee', 'lAnkle', 'rAnkle'].map(n => JI[n]);
const MIRROR = JOINTS.map(n => JI[n.startsWith('l') ? 'r' + n.slice(1) : n.startsWith('r') ? 'l' + n.slice(1) : n]);
const FPS = 25;
const TORSO = 0.5058;             // m, mid-hip to neck in the viewer's natural pose
const MAX_GAP = 3;                // frames bridged by interpolation inside a run

// ---- arguments -----------------------------------------------------------------------------
const args = process.argv.slice(2);
const opt = (name, dflt) => { const i = args.indexOf(name); return i < 0 ? dflt : args.splice(i, 2)[1]; };
const OUT = opt('--out', 'match/assets/mined_clips.json');
const LIMIT = Number(opt('--limit', Infinity));
if (!OUT || OUT.startsWith('--')) { console.error('--out needs a path'); process.exit(2); }
if (Number.isNaN(LIMIT)) { console.error('--limit needs a number of lines'); process.exit(2); }
// the throw is not mined by default: the data's wrists peak about 1.6 m on
// a throw-in (22 of them in 1925299), a hand's reach short of a real one,
// so the averaged throw keeps the hands at head height; the GRF throw stays
const WHAT = new Set(opt('--what', 'walk,back,side,run,sprint,turn').split(','));
const files = args;
if (!files.length) { console.error('usage: node scripts/mine_clips.mjs <pose files...> [--out f] [--limit n] [--what a,b]'); process.exit(2); }

// ---- the lines of a pose file ---------------------------------------------------------------
// the published matches are a zip of one .jsonl (deflate, zip64 sizes): the
// entry is found through the central directory, as pose-store.js does
function zipEntry(path) {
  const fd = fs.openSync(path, 'r');
  const size = fs.fstatSync(fd).size;
  const read = (off, len) => { const b = Buffer.alloc(len); fs.readSync(fd, b, 0, len, off); return b; };
  const tailLen = Math.min(size, 65557), tail = read(size - tailLen, tailLen);
  let e = -1;
  for (let i = tail.length - 22; i >= 0; i--) if (tail.readUInt32LE(i) === 0x06054b50) { e = i; break; }
  if (e < 0) throw new Error(`${path}: no end-of-central-directory record`);
  let entries = tail.readUInt16LE(e + 10), cdSize = tail.readUInt32LE(e + 12), cdOff = tail.readUInt32LE(e + 16);
  if (entries === 0xffff || cdSize === 0xffffffff || cdOff === 0xffffffff) {
    const l = e - 20;
    if (l < 0 || tail.readUInt32LE(l) !== 0x07064b50) throw new Error('zip64: locator missing');
    const rec = read(Number(tail.readBigUInt64LE(l + 8)), 56);
    if (rec.readUInt32LE(0) !== 0x06064b50) throw new Error('zip64: end record missing');
    entries = Number(rec.readBigUInt64LE(32)); cdSize = Number(rec.readBigUInt64LE(40)); cdOff = Number(rec.readBigUInt64LE(48));
  }
  const cd = read(cdOff, cdSize);
  let p = 0, pick = null;
  for (let i = 0; i < entries && p + 46 <= cd.length; i++) {
    if (cd.readUInt32LE(p) !== 0x02014b50) break;
    const method = cd.readUInt16LE(p + 10);
    let csize = cd.readUInt32LE(p + 20), usize = cd.readUInt32LE(p + 24);
    const nLen = cd.readUInt16LE(p + 28), xLen = cd.readUInt16LE(p + 30), cLen = cd.readUInt16LE(p + 32);
    let off = cd.readUInt32LE(p + 42);
    const name = cd.toString('utf8', p + 46, p + 46 + nLen);
    let x = p + 46 + nLen; const xEnd = x + xLen;
    while (x + 4 <= xEnd) {
      const id = cd.readUInt16LE(x), len = cd.readUInt16LE(x + 2); let q = x + 4;
      if (id === 1) {
        if (usize === 0xffffffff) { usize = Number(cd.readBigUInt64LE(q)); q += 8; }
        if (csize === 0xffffffff) { csize = Number(cd.readBigUInt64LE(q)); q += 8; }
        if (off === 0xffffffff) { off = Number(cd.readBigUInt64LE(q)); q += 8; }
      }
      x += 4 + len;
    }
    const entry = { name, method, csize, usize, off };
    if (!pick || (name.endsWith('.jsonl') && !name.startsWith('__MACOSX') && !pick.name.endsWith('.jsonl'))) pick = entry;
    if (name.endsWith('.jsonl') && !name.startsWith('__MACOSX')) { pick = entry; break; }
    p = p + 46 + nLen + xLen + cLen;
  }
  if (!pick) throw new Error(`${path}: empty zip`);
  const lh = read(pick.off, 30);
  if (lh.readUInt32LE(0) !== 0x04034b50) throw new Error('zip: local header missing');
  const dataOff = pick.off + 30 + lh.readUInt16LE(26) + lh.readUInt16LE(28);
  fs.closeSync(fd);
  return { ...pick, dataOff };
}

function lineStream(path) {
  let s;
  if (path.endsWith('.zip')) {
    const e = zipEntry(path);
    if (e.method !== 8 && e.method !== 0) throw new Error(`zip: compression method ${e.method} not supported`);
    const raw = fs.createReadStream(path, { start: e.dataOff, end: e.dataOff + e.csize - 1, highWaterMark: 1 << 20 });
    s = e.method === 8 ? raw.pipe(zlib.createInflateRaw()) : raw;
  } else if (path.endsWith('.gz')) {
    s = fs.createReadStream(path, { highWaterMark: 1 << 20 }).pipe(zlib.createGunzip());
  } else s = fs.createReadStream(path, { highWaterMark: 1 << 20 });
  return readline.createInterface({ input: Readable.from(s), crlfDelay: Infinity });
}

// ---- geometry helpers ------------------------------------------------------------------------
const wrap = a => { while (a > Math.PI) a -= 2 * Math.PI; while (a < -Math.PI) a += 2 * Math.PI; return a; };
const unwrap = arr => { const o = new Float64Array(arr.length); o[0] = arr[0]; for (let i = 1; i < arr.length; i++) o[i] = o[i - 1] + wrap(arr[i] - arr[i - 1]); return o; };
function smooth(arr, half) {
  const n = arr.length, o = new Float64Array(n);
  for (let i = 0; i < n; i++) {
    let s = 0, k = 0;
    for (let j = Math.max(0, i - half); j <= Math.min(n - 1, i + half); j++) { s += arr[j]; k++; }
    o[i] = s / k;
  }
  return o;
}
// joints of frame i of a run, as a view
const J = (run, i, j) => run.J.subarray(i * NJ * 3 + j * 3, i * NJ * 3 + j * 3 + 3);
// the run's joints at a fractional frame t (linear between neighbours)
function sampleAt(run, t, out) {
  const i0 = Math.max(0, Math.min(run.n - 1, Math.floor(t))), i1 = Math.min(run.n - 1, i0 + 1), k = t - i0;
  const a = run.J.subarray(i0 * NJ * 3, (i0 + 1) * NJ * 3), b = run.J.subarray(i1 * NJ * 3, (i1 + 1) * NJ * 3);
  for (let i = 0; i < NJ * 3; i++) out[i] = isNaN(a[i]) ? b[i] : isNaN(b[i]) ? a[i] : a[i] + (b[i] - a[i]) * k;
  return out;
}
// canonical frame: mid-hip over the origin (heights kept), rotated about y by
// -yaw so a facing of yaw becomes +z, scaled to the natural torso
function canon(buf, yaw, scale) {
  const hx = buf[JI.midHip * 3], hz = buf[JI.midHip * 3 + 2];
  const c = Math.cos(-yaw), s = Math.sin(-yaw);
  for (let j = 0; j < NJ; j++) {
    const x = buf[j * 3] - hx, z = buf[j * 3 + 2] - hz;
    buf[j * 3] = (x * c + z * s) * scale;        // rotation about y: x' = x cos + z sin, z' = -x sin + z cos
    buf[j * 3 + 1] = buf[j * 3 + 1] * scale;
    buf[j * 3 + 2] = (-x * s + z * c) * scale;
  }
  return buf;
}
// mirror across the sagittal plane: x -> -x and left <-> right
function mirror(buf) {
  const o = new Float32Array(buf.length);
  for (let j = 0; j < NJ; j++) {
    const m = MIRROR[j];
    o[j * 3] = -buf[m * 3]; o[j * 3 + 1] = buf[m * 3 + 1]; o[j * 3 + 2] = buf[m * 3 + 2];
  }
  return o;
}
function median(arr) {
  const a = arr.filter(v => !isNaN(v)).sort((p, q) => p - q);
  return a.length ? (a.length & 1 ? a[a.length >> 1] : (a[a.length / 2 - 1] + a[a.length / 2]) / 2) : NaN;
}

// ---- the samples -----------------------------------------------------------------------------
// a sample is Float32Array(T * NJ * 3) in the canonical frame; collected per clip key
const samples = new Map();              // key -> { T, list: [], meta: [] }
// The pose data loses a player on the ground for a frame or two (the neck
// lands on the hip: a spine of a few cm, with no direction left to
// retarget; half the slide and fall samples have such a frame). A frame
// whose spine is under SPINE_MIN of the natural torso is blanked (NaN,
// which the median and the viewer skip). The stride loops average
// thousands of samples, so this is for the one-shots only. A sample with a
const SPINE_MIN = Number(process.env.MINE_SPINE_MIN || 0.35);
const malformed = new Map(), blanked = new Map();
// quarter of its frames blank, or a blank among its first or last EDGE
// frames, is dropped: a fall is its lie, a get-up its rise, and the
// viewer holds the last good pose over a blank (the first run-falls'
// medoid ended in a blank, so it played as a crouch)
const EDGE = 4, verdicts = new WeakMap();   // one sample is kept under several keys: judged once
function cleanSample(key, T, arr) {
  if (verdicts.has(arr)) { if (!verdicts.get(arr)) malformed.set(key, (malformed.get(key) || 0) + 1); return verdicts.get(arr); }
  let bad = 0, edge = false;
  for (let s = 0; s < T; s++) {
    const o = s * NJ * 3, a = JI.neck * 3, b = JI.midHip * 3;
    const t = Math.hypot(arr[o + a] - arr[o + b], arr[o + a + 1] - arr[o + b + 1], arr[o + a + 2] - arr[o + b + 2]);
    if (isNaN(t) || t >= SPINE_MIN * TORSO) continue;
    arr.fill(NaN, o, o + NJ * 3); bad++;
    if (s < EDGE || s >= T - EDGE) edge = true;
  }
  if (bad) blanked.set(key, (blanked.get(key) || 0) + 1);
  const ok = !(bad > T / 4 || edge);
  verdicts.set(arr, ok);
  if (!ok) malformed.set(key, (malformed.get(key) || 0) + 1);
  return ok;
}
function keep(key, T, arr, meta) {
  if ((key.startsWith('slide') || key.startsWith('fall') || key.startsWith('getup')) && !cleanSample(key, T, arr)) return;
  let s = samples.get(key);
  if (!s) { s = { T, list: [], meta: [] }; samples.set(key, s); }
  s.list.push(arr); s.meta.push(meta);
}

// per-run signals: smoothed mid-hip path, speed, heading, hip facing
function signals(run) {
  const n = run.n;
  const hx = new Float64Array(n), hz = new Float64Array(n), fy = new Float64Array(n), torso = new Float64Array(n);
  for (let i = 0; i < n; i++) {
    const h = J(run, i, JI.midHip), l = J(run, i, JI.lHip), r = J(run, i, JI.rHip), nk = J(run, i, JI.neck);
    hx[i] = h[0]; hz[i] = h[2];
    const lx = l[0] - r[0], lz = l[2] - r[2];
    fy[i] = Math.atan2(-lz, lx);                 // facing yaw: fwd = lateral x up = (-lz, 0, lx)
    torso[i] = Math.hypot(nk[0] - h[0], nk[1] - h[1], nk[2] - h[2]);
  }
  const sx = smooth(hx, 2), sz = smooth(hz, 2);
  const vx = new Float64Array(n), vz = new Float64Array(n), sp = new Float64Array(n), hd = new Float64Array(n);
  for (let i = 0; i < n; i++) {
    const a = Math.max(0, i - 1), b = Math.min(n - 1, i + 1);
    vx[i] = (sx[b] - sx[a]) / ((b - a) / FPS); vz[i] = (sz[b] - sz[a]) / ((b - a) / FPS);
    sp[i] = Math.hypot(vx[i], vz[i]); hd[i] = Math.atan2(vx[i], vz[i]);
  }
  const yaw = smooth(unwrap(fy), 2);
  const yawRate = new Float64Array(n), hdRate = new Float64Array(n), hdu = smooth(unwrap(hd), 2);
  for (let i = 0; i < n; i++) {
    const a = Math.max(0, i - 1), b = Math.min(n - 1, i + 1);
    yawRate[i] = (yaw[b] - yaw[a]) / ((b - a) / FPS);
    hdRate[i] = (hdu[b] - hdu[a]) / ((b - a) / FPS);         // how fast the travel turns (meaningless when still)
  }
  return { sp, hd, hdu, yaw, yawRate, hdRate, torso: median(Array.from(torso)) };
}

// ---- strides: walk, backpedal and sidestep ---------------------------------------------------
const STRIDE_T = 48;
const WALK = { lo: 0.8, hi: 2.3, dur: [0.75, 1.7] };     // m/s, s per full stride
const SIDE = { lo: 0.5, hi: 2.3, dur: [0.4, 1.4] };      // a sidestep cycle: one step out, one close
// the run and the sprint: the same stride cut, at pace. The bands leave a
// gap either side of the jog/sprint boundary so each is a clean gait; the
// viewer scales the stride rate to the player's speed between them
const RUN = { lo: 3.2, hi: 5.4, dur: [0.55, 1.05] };
const SPRINT = { lo: 6.2, hi: 10, dur: [0.42, 0.8] };
function mineStrides(run, S) {
  const n = run.n;
  if (n < 30) return;
  // ankle separation along the facing (positive = left ankle ahead) and
  // across it (positive = left ankle out to the +x side of the hips)
  const sep = new Float64Array(n), lat = new Float64Array(n);
  for (let i = 0; i < n; i++) {
    const l = J(run, i, JI.lAnkle), r = J(run, i, JI.rAnkle);
    const fx = Math.sin(S.yaw[i]), fz = Math.cos(S.yaw[i]);
    sep[i] = (l[0] - r[0]) * fx + (l[2] - r[2]) * fz;
    lat[i] = (l[0] - r[0]) * fz - (l[2] - r[2]) * fx;
  }
  const ssep = smooth(sep, 1), slat = smooth(lat, 1);
  // one stride from t0 to t1 (fractional frames), kept under key if the
  // pace is steady and the travel direction against the hips fits `want`
  // (along = +1 the way the hips face, 0 across, -1 against). A sidestep
  // the other way is mirrored, so every 'side' sample travels toward +x
  // (the player's left in the canonical frame).
  const take = (t0, t1, want) => {
    const dur = (t1 - t0) / FPS, i0 = Math.ceil(t0), i1 = Math.floor(t1);
    let spMin = Infinity, spMax = 0, dirSum = 0, latSum = 0, k = 0;
    for (let i = i0; i <= i1; i++) {
      spMin = Math.min(spMin, S.sp[i]); spMax = Math.max(spMax, S.sp[i]);
      dirSum += Math.cos(S.hd[i] - S.yaw[i]); latSum += Math.sin(S.hd[i] - S.yaw[i]); k++;
    }
    const lim = want === 'side' ? SIDE : spMin >= RUN.lo && spMax <= RUN.hi ? RUN : spMin >= SPRINT.lo ? SPRINT : WALK;
    if (spMin < lim.lo || spMax > lim.hi || spMax > (lim === WALK || lim === SIDE ? 1.6 : 1.3) * spMin) return;
    if (dur < lim.dur[0] || dur > lim.dur[1]) return;
    const along = dirSum / k, across = latSum / k;
    let key = null;
    if (want === 'side') { if (Math.abs(along) < Math.cos(55 * Math.PI / 180) && Math.abs(across) > Math.sin(55 * Math.PI / 180) && WHAT.has('side')) key = 'side'; }
    else if (lim === RUN) { if (along > Math.cos(25 * Math.PI / 180) && WHAT.has('run')) key = 'run'; }
    else if (lim === SPRINT) { if (along > Math.cos(25 * Math.PI / 180) && WHAT.has('sprint')) key = 'sprint'; }
    else if (along > Math.cos(35 * Math.PI / 180) && WHAT.has('walk')) key = 'walk';
    else if (along < -Math.cos(35 * Math.PI / 180) && WHAT.has('back')) key = 'back';
    if (!key) return;
    // a stride on a bend (the heading turning more than 20 deg over it)
    // is not a straight stride: the medians stay straight-line gaits
    if (Math.abs(S.hdu[i1] - S.hdu[i0]) > 20 * Math.PI / 180) return;
    // the facing reference: a line fitted to the unwrapped yaw over the
    // stride, so a curved path is straightened and the hips' own swing kept
    let sx = 0, sy = 0, sxx = 0, sxy = 0;
    for (let i = i0; i <= i1; i++) { sx += i; sy += S.yaw[i]; sxx += i * i; sxy += i * S.yaw[i]; }
    const m = (k * sxy - sx * sy) / (k * sxx - sx * sx || 1), b = (sy - m * sx) / k;
    const scale = TORSO / S.torso;
    const flip = key === 'side' && across < 0;
    const out = new Float32Array(STRIDE_T * NJ * 3);
    let buf = new Float32Array(NJ * 3);
    for (let s = 0; s < STRIDE_T; s++) {
      const t = t0 + (t1 - t0) * s / STRIDE_T;
      canon(sampleAt(run, t, buf), m * t + b, scale);
      out.set(flip ? mirror(buf) : buf, s * NJ * 3);
    }
    let spSum = 0; for (let i = i0; i <= i1; i++) spSum += S.sp[i];
    keep(key, STRIDE_T, out, { dur, speed: spSum / k, pid: run.pid, frame: run.f0 + i0 });
  };
  // walk / back: up-crossings of the fore-aft separation (the left foot
  // passes the right going forward), one down-crossing between, clear amplitude
  const ups = [];
  for (let i = 1; i < n; i++) if (ssep[i - 1] <= 0 && ssep[i] > 0) ups.push(i - 1 + (-ssep[i - 1]) / (ssep[i] - ssep[i - 1]));
  for (let u = 0; u + 1 < ups.length; u++) {
    const t0 = ups[u], t1 = ups[u + 1], dur = (t1 - t0) / FPS;
    if (dur < SPRINT.dur[0] || dur > WALK.dur[1]) continue;      // the band's own limits apply in take()
    const i0 = Math.ceil(t0), i1 = Math.floor(t1);
    let downs = 0, amp = 0;
    for (let i = i0 + 1; i <= i1; i++) { if (ssep[i - 1] >= 0 && ssep[i] < 0) downs++; amp = Math.max(amp, Math.abs(ssep[i])); }
    if (downs !== 1 || amp < 0.15) continue;
    take(t0, t1, 'fore');
  }
  // side: a shuffle never crosses the feet, so its cycle is peak to peak
  // of the lateral separation (the feet at their widest), one trough
  // between, the stance closing by 0.15 m or more
  if (WHAT.has('side')) {
    const peaks = [];
    for (let i = 1; i + 1 < n; i++) if (slat[i] >= slat[i - 1] && slat[i] > slat[i + 1] && Math.abs(slat[i]) > 0.2) peaks.push(i);
    for (let u = 0; u + 1 < peaks.length; u++) {
      const i0 = peaks[u], i1 = peaks[u + 1], dur = (i1 - i0) / FPS;
      if (dur < SIDE.dur[0] || dur > SIDE.dur[1]) continue;
      let lo = Infinity, troughs = 0;
      for (let i = i0 + 1; i < i1; i++) { lo = Math.min(lo, slat[i]); if (slat[i] <= slat[i - 1] && slat[i] < slat[i + 1]) troughs++; }
      if (troughs !== 1 || Math.min(slat[i0], slat[i1]) - lo < 0.15) continue;
      take(i0, i1, 'side');
    }
  }
}

// ---- the throw-in ----------------------------------------------------------------------------
const THROW_PRE = 30, THROW_POST = 15, HOLD_MIN = 5;   // frames: 1.2 s before the release, 0.6 s after
const TOUCHLINE = 4;                                     // m, how far in from the line a thrower's hips can be
function mineThrows(run, S) {
  const n = run.n;
  const up = new Uint8Array(n);
  for (let i = 0; i < n; i++) {
    const l = J(run, i, JI.lWrist), r = J(run, i, JI.rWrist), no = J(run, i, JI.nose);
    up[i] = !isNaN(l[1]) && !isNaN(r[1]) && !isNaN(no[1]) && l[1] > no[1] && r[1] > no[1] ? 1 : 0;
  }
  for (let i = 0; i < n; i++) {
    if (!up[i]) continue;
    let j = i; while (j + 1 < n && up[j + 1]) j++;
    const len = j - i + 1;
    if (len >= HOLD_MIN && j + 1 < n) {            // the hands came down inside the run: a release at j
      const rel = j;
      if (rel - THROW_PRE >= 0 && rel + THROW_POST < n) {
        let spMax = 0; for (let t = rel - THROW_PRE; t <= rel + THROW_POST; t++) spMax = Math.max(spMax, S.sp[t]);
        // a thrower: on the touchline (provider |y| within TOUCHLINE of the
        // 68 m pitch's edge), not a player running or appealing with his arms up
        const hz = Math.abs(J(run, rel, JI.midHip)[2]);
        if (spMax < 2.5 && hz > 34 - TOUCHLINE) {
          const scale = TORSO / S.torso;
          const T = THROW_PRE + THROW_POST + 1;
          const out = new Float32Array(T * NJ * 3), buf = new Float32Array(NJ * 3);
          for (let s = 0; s < T; s++) { canon(sampleAt(run, rel - THROW_PRE + s, buf), S.yaw[rel], scale); out.set(buf, s * NJ * 3); }
          // diagnostics: how high the wrists go, and when, relative to the release
          let peak = -Infinity, peakAt = 0;
          for (let s = 0; s < T; s++) {
            const y = Math.max(out[s * NJ * 3 + JI.lWrist * 3 + 1], out[s * NJ * 3 + JI.rWrist * 3 + 1]);
            if (y > peak) { peak = y; peakAt = s - THROW_PRE; }
          }
          keep('throw', T, out, { hold: len / FPS, pid: run.pid, frame: run.f0 + rel, peak, peakAt, nose: out[THROW_PRE * NJ * 3 + JI.nose * 3 + 1] });
        }
      }
    }
    i = j;
  }
}

// ---- the slide tackle and the get-up ---------------------------------------------------------
// A spell on the ground is the hips under LOW. The slide: a player who came
// in at pace (over 3.5 m/s in the half second before), went right down
// (hips under 0.3 m) and stayed down 0.6 s or more — a keeper's dive is
// told apart by where it is (deep in a box) and that it goes sideways. The
// clip runs from 0.4 s before the hips go down to 0.8 s after, in the
// frame of the approach heading (the slide travels along it; the viewer
// carries the travel with the tracked position), mirrored so the left leg
// leads; the viewer mirrors it back for a right-footed one.
// The get-up: from any spell (slides and falls, not dives) the hips leave
// for over UP within 3 s. It runs from 0.2 s before the rise starts (the
// last frame with the hips near their lowest) to 1.2 s after, in the frame
// of the facing at the end, standing. Kept by how the body lay as the rise
// began: chest down (getup_front), chest up (getup_back) or on a side
// (getup_side, mirrored so the chest faces +x, the player's left).
const SLIDE_PRE = 10, SLIDE_POST = 20, GETUP_PRE = 5, GETUP_POST = 30, LOW = 0.55, UP = 0.8;
const mirrorAll = (buf, T) => { const o = new Float32Array(buf.length); for (let s = 0; s < T; s++) o.set(mirror(buf.subarray(s * NJ * 3, (s + 1) * NJ * 3)), s * NJ * 3); return o; };
const chestNormal = (buf, s, out) => {           // cross(lShoulder - rShoulder, neck - midHip), unit
  const o = s * NJ * 3, ls = buf.subarray(o + JI.lShoulder * 3, o + JI.lShoulder * 3 + 3), rs = buf.subarray(o + JI.rShoulder * 3, o + JI.rShoulder * 3 + 3);
  const nk = buf.subarray(o + JI.neck * 3, o + JI.neck * 3 + 3), h = buf.subarray(o + JI.midHip * 3, o + JI.midHip * 3 + 3);
  const ax = ls[0] - rs[0], ay = ls[1] - rs[1], az = ls[2] - rs[2], bx = nk[0] - h[0], by = nk[1] - h[1], bz = nk[2] - h[2];
  out[0] = ay * bz - az * by; out[1] = az * bx - ax * bz; out[2] = ax * by - ay * bx;
  const l = Math.hypot(out[0], out[1], out[2]) || 1; out[0] /= l; out[1] /= l; out[2] /= l;
  return out;
};
function mineGround(run, S) {
  const n = run.n, scale = TORSO / S.torso;
  const hy = new Float64Array(n);
  for (let i = 0; i < n; i++) hy[i] = J(run, i, JI.midHip)[1];
  const buf = new Float32Array(NJ * 3), nrm = [0, 0, 0];
  for (let i = 0; i < n; i++) {
    if (!(hy[i] < LOW)) continue;
    let j = i; while (j + 1 < n && hy[j + 1] < LOW) j++;
    const dur = (j - i + 1) / FPS;
    let minY = Infinity, minAt = i; for (let t = i; t <= j; t++) if (hy[t] < minY) { minY = hy[t]; minAt = t; }
    let spMax = 0, lat = 0, k = 0;
    for (let t = Math.max(0, i - 12); t < i; t++) { spMax = Math.max(spMax, S.sp[t]); lat += Math.abs(Math.sin(S.hd[t] - S.yaw[t])); k++; }
    const keeper = Math.abs(J(run, i, JI.midHip)[0]) > 40 && k && lat / k > 0.6;
    const kind = spMax > 3.5 ? 'slide' : 'fall';
    let slid = false;
    if (WHAT.has('slide') && !keeper && kind === 'slide' && minY < 0.3 && dur >= 0.6 && i - SLIDE_PRE >= 0 && i + SLIDE_POST < n) {
      let sx = 0, sz = 0; for (let t = i - 5; t < i; t++) { sx += Math.sin(S.hd[t]); sz += Math.cos(S.hd[t]); }
      const hd = Math.atan2(sx, sz), T = SLIDE_PRE + SLIDE_POST + 1;
      let out = new Float32Array(T * NJ * 3);
      for (let s = 0; s < T; s++) { canon(sampleAt(run, i - SLIDE_PRE + s, buf), hd, scale); out.set(buf, s * NJ * 3); }
      const o = (SLIDE_PRE + 5) * NJ * 3, leftLeads = out[o + JI.lAnkle * 3 + 2] > out[o + JI.rAnkle * 3 + 2];
      // the shape, 0.2 s after going down: a slide has a leg out in front
      // (the lead ankle well ahead of the hips) and the trunk up (the neck
      // above the hips)
      const lead = Math.max(out[o + JI.lAnkle * 3 + 2], out[o + JI.rAnkle * 3 + 2]), neckUp = out[o + JI.neck * 3 + 1] - out[o + JI.midHip * 3 + 1], neckZ = out[o + JI.neck * 3 + 2];
      if (!leftLeads) out = mirrorAll(out, T);
      // the man he went in on: the nearest other player at the frame, within
      // 3 m; the challenge's geometry as the feed states it, the angle at the
      // victim between his heading and the slider: 0 from the front, 90 the
      // side, 180 from behind (a chase back). And which side of the slider's
      // path the victim is on, against the lead leg (after mirroring, left)
      let cls = 'alone', vside = 0, vsp = NaN;
      const F = run.f0 + i, me = J(run, i, JI.midHip);
      let best = null, bd = 3;
      for (const [pid, x, z] of hips.get(F) || []) {
        if (pid === run.pid) continue;
        const d = Math.hypot(x - me[0], z - me[2]);
        if (d < bd) { bd = d; best = pid; }
      }
      if (best !== null) {
        const at = f => (hips.get(f) || []).find(e => e[0] === best);
        const a = at(F - 3), b = at(F + 3), c = at(F);
        if (a && b && c) {
          const vx = (b[1] - a[1]) * FPS / 6, vz = (b[2] - a[2]) * FPS / 6;
          vsp = Math.hypot(vx, vz);
          const tx = me[0] - c[1], tz = me[2] - c[2];
          const ang = vsp > 0.7 ? Math.abs(wrap(Math.atan2(tx, tz) - Math.atan2(vx, vz))) * 180 / Math.PI : NaN;
          cls = isNaN(ang) ? 'still' : ang > 135 ? 'behind' : ang > 45 ? 'side' : 'front';
          // the victim's side of the slider's path (+1 left), in the left-leads frame
          const side = Math.sign(Math.cos(hd) * (c[1] - me[0]) - Math.sin(hd) * (c[2] - me[2]));
          vside = leftLeads ? side : -side;
        }
      }
      // how the pace goes: hip speed 0.4 s and 0.8 s after going down, for the viewer's slide test
      const meta = { pid: run.pid, frame: F, dur, spMax, minY, leftLeads, sp10: S.sp[i + 10], sp20: S.sp[i + 20], lead, neckUp, neckZ, cls, vside, vsp, vd: best === null ? NaN : bd };
      // a leg out in front is the slide; a man felled at pace lands with his
      // legs behind him (lead about 0 or less), whatever his trunk does
      if (lead > 0.3 && neckUp > 0.1) { keep('slide', T, out, meta); if (cls === 'behind' || cls === 'side' || cls === 'front') keep('slide_' + cls, T, out, meta); slid = true; }
      else if (process.env.MINE_DEBUG) process.stderr.write(`  not a slide: pid ${run.pid} frame ${F} lead ${lead.toFixed(2)} neck up ${neckUp.toFixed(2)} fwd ${neckZ.toFixed(2)} (${cls})\n`);
    }
    // the fall: a man who went right down (hips under 0.3 m) and was not
    // sliding — felled at pace, or taken down from a walk. The same window
    // as the slide, in the frame of the heading he was moving along; kept
    // by how he lay 0.4 s after going down (face down, on his back, on a
    // side) and by his pace (fall_run over 3.5 m/s, fall_walk 1–3.5), with
    // side and back lies mirrored so the chest faces +x
    // ... and he was upright as the window opens and lying as it closes
    // (hips under 0.25 m, trunk flat): a stumble to a knee and up again,
    // or a fall caught in a crouch, is not one; the viewer keeps the GRF
    // stumble for those
    if (WHAT.has('fall') && !keeper && !slid && minY < 0.3 && dur >= 0.3 && spMax > 1 && i - SLIDE_PRE >= 0 && i + SLIDE_POST < n
        && hy[i - SLIDE_PRE] > 0.6 && hy[i + SLIDE_POST] < 0.25 && J(run, i + SLIDE_POST, JI.neck)[1] - hy[i + SLIDE_POST] < 0.3) {
      let sx = 0, sz = 0; for (let t = i - 5; t < i; t++) { sx += Math.sin(S.hd[t]); sz += Math.cos(S.hd[t]); }
      const hd = Math.atan2(sx, sz), T = SLIDE_PRE + SLIDE_POST + 1;
      let out = new Float32Array(T * NJ * 3);
      for (let s = 0; s < T; s++) { canon(sampleAt(run, i - SLIDE_PRE + s, buf), hd, scale); out.set(buf, s * NJ * 3); }
      chestNormal(out, SLIDE_PRE + 10, nrm);
      const lie = nrm[1] < -0.4 ? 'front' : nrm[1] > 0.4 ? 'back' : 'side';
      if (lie !== 'front' && nrm[0] < 0) out = mirrorAll(out, T);
      else if (lie === 'front') {              // face down: the arm reaching further forward on the left
        const o = (SLIDE_PRE + 10) * NJ * 3;
        if (out[o + JI.lWrist * 3 + 2] < out[o + JI.rWrist * 3 + 2]) out = mirrorAll(out, T);
      }
      const pace = spMax > 3.5 ? 'run' : 'walk';
      const o = (SLIDE_PRE + 10) * NJ * 3, hipY = out[o + JI.midHip * 3 + 1], neckUp = out[o + JI.neck * 3 + 1] - hipY;
      const meta = { pid: run.pid, frame: run.f0 + i, dur, spMax, minY, lie, ny: nrm[1], hipY, neckUp, sp10: S.sp[i + 10], sp20: S.sp[i + 20] };
      if (process.env.MINE_DEBUG) process.stderr.write(`  fall pid ${run.pid} frame ${run.f0 + i} ${pace} ${lie} approach ${spMax.toFixed(1)} dur ${dur.toFixed(2)} minY ${minY.toFixed(2)} chest.y ${nrm[1].toFixed(2)} hip at +0.4s ${hipY.toFixed(2)} neck up ${neckUp.toFixed(2)}\n`);
      keep('fall', T, out, meta); keep('fall_' + pace, T, out, meta); keep('fall_' + lie, T, out, meta);
    }
    // a get-up from a body really down (hips under 0.22 m): the viewer plays
    // it after a slide or a hard trip; a stumble to the knees is not one
    if (WHAT.has('getup') && !keeper && minY < 0.22 && dur >= 0.3) {
      let upAt = -1; for (let t = j + 1; t < Math.min(n, j + 1 + 3 * FPS); t++) if (hy[t] > UP) { upAt = t; break; }
      let r = upAt; while (r > minAt && hy[r] > minY + 0.08) r--;
      if (upAt > 0 && r - GETUP_PRE >= 0 && r + GETUP_POST < n) {
        const T = GETUP_PRE + GETUP_POST + 1, yaw = S.yaw[r + GETUP_POST];
        let out = new Float32Array(T * NJ * 3);
        for (let s = 0; s < T; s++) { canon(sampleAt(run, r - GETUP_PRE + s, buf), yaw, scale); out.set(buf, s * NJ * 3); }
        chestNormal(out, GETUP_PRE, nrm);
        const side = nrm[1] < -0.4 ? 'front' : nrm[1] > 0.4 ? 'back' : 'side';
        if (side === 'side' && nrm[0] < 0) out = mirrorAll(out, T);
        // the torso's lie as the rise begins: where the head points, against the final facing
        const o = GETUP_PRE * NJ * 3, az = Math.atan2(out[o + JI.neck * 3] - out[o + JI.midHip * 3], out[o + JI.neck * 3 + 2] - out[o + JI.midHip * 3 + 2]) * 180 / Math.PI;
        keep('getup_' + side, T, out, { pid: run.pid, frame: run.f0 + r, kind, minY, rise: (upAt - r) / FPS, ny: nrm[1], headAz: az, standY: hy[Math.min(n - 1, r + GETUP_POST)] });
      }
    }
    i = j;
  }
}

// ---- survey: time on the ground (slides, falls, dives, get-ups) ---------------------------------
// --what ground prints what the data holds for the clips the GRF library does
// badly: a spell with the hips below 0.55 m, how fast the player came into
// it (a slide tackle arrives at pace, a dive or a fall does not), whether he
// went sideways (a keeper's dive) and whether a get-up follows (hips back
// above 0.8 m within 3 s, and how long that took). Nothing is kept.
const ground = { spells: [] };
function surveyGround(run, S) {
  const n = run.n, LOW = 0.55, UP = 0.8;
  const hy = new Float64Array(n);
  for (let i = 0; i < n; i++) hy[i] = J(run, i, JI.midHip)[1];
  for (let i = 0; i < n; i++) {
    if (!(hy[i] < LOW)) continue;
    let j = i; while (j + 1 < n && hy[j + 1] < LOW) j++;
    const dur = (j - i + 1) / FPS;
    if (dur >= 0.3 && i > 12) {
      // the approach: speed and direction against the facing over the 0.5 s before going down
      let spMax = 0, lat = 0, k = 0;
      for (let t = Math.max(0, i - 12); t < i; t++) { spMax = Math.max(spMax, S.sp[t]); lat += Math.abs(Math.sin(S.hd[t] - S.yaw[t])); k++; }
      // the get-up: hips back above UP within 3 s of the spell's end
      let up = -1;
      for (let t = j + 1; t < Math.min(n, j + 1 + 3 * FPS); t++) if (hy[t] > UP) { up = (t - j) / FPS; break; }
      let minY = Infinity; for (let t = i; t <= j; t++) minY = Math.min(minY, hy[t]);
      ground.spells.push({ pid: run.pid, frame: run.f0 + i, dur, spMax, lat: lat / k, minY, up, hz: Math.abs(J(run, i, JI.midHip)[2]), hx: Math.abs(J(run, i, JI.midHip)[0]) });
    }
    i = j;
  }
}

// ---- survey: keepers' catches (the hands closing on the ball) ---------------------------------
// --what catch: the wrists come together (under 0.35 m apart, from over 0.5 m
// within the previous 0.6 s) and stay so for 0.4 s+. Keepers are the pids
// with the most frames deep in a box (|x| > 40 m), four over two matches.
// Per catch: the wrist midpoint's height and forward offset at the close,
// the hold's length, the pace. Nothing is kept.
const catches = { list: [], boxFrames: new Map() };
function surveyCatch(run, S) {
  const n = run.n;
  const dist = new Float64Array(n), mid = [];
  let box = 0;
  for (let i = 0; i < n; i++) {
    const l = J(run, i, JI.lWrist), r = J(run, i, JI.rWrist), h = J(run, i, JI.midHip);
    dist[i] = Math.hypot(l[0] - r[0], l[1] - r[1], l[2] - r[2]);
    mid.push([(l[0] + r[0]) / 2, (l[1] + r[1]) / 2, (l[2] + r[2]) / 2]);
    if (Math.abs(h[0]) > 40) box++;
  }
  catches.boxFrames.set(run.pid, (catches.boxFrames.get(run.pid) || 0) + box);
  for (let i = 15; i < n; i++) {
    if (!(dist[i] < 0.35)) continue;
    let j = i; while (j + 1 < n && dist[j + 1] < 0.35) j++;
    const hold = (j - i + 1) / FPS;
    let wasOpen = false; for (let t = i - 15; t < i; t++) if (dist[t] > 0.5) wasOpen = true;
    if (hold >= 0.4 && wasOpen) {
      const h = J(run, i, JI.midHip), m = mid[i];
      const fx = Math.sin(S.yaw[i]), fz = Math.cos(S.yaw[i]);
      const fwd = (m[0] - h[0]) * fx + (m[2] - h[2]) * fz;
      let spMax = 0; for (let t = i - 10; t <= Math.min(n - 1, i + 5); t++) spMax = Math.max(spMax, S.sp[t]);
      catches.list.push({ pid: run.pid, frame: run.f0 + i, y: m[1], fwd, hold, spMax, hx: Math.abs(h[0]), hipY: h[1] });
    }
    i = j;
  }
}

// ---- standing turns --------------------------------------------------------------------------
const TURN_T = 40, TURN_RATE = 40 * Math.PI / 180, TURN_BINS = [45, 90, 135, 180];
const turnHeld = [];   // per standing turn: [share of frames the feed gives him the ball, share with any possession stated]
function mineTurns(run, S) {
  const n = run.n;
  let i = 0;
  while (i < n) {
    if (Math.abs(S.yawRate[i]) < TURN_RATE) { i++; continue; }
    const rateSign = Math.sign(S.yawRate[i]);
    let j = i, gap = 0;
    for (let t = i + 1; t < n; t++) {
      if (Math.sign(S.yawRate[t]) === rateSign && Math.abs(S.yawRate[t]) >= TURN_RATE) { j = t; gap = 0; }
      else if (++gap > 5) break;
    }
    const a = Math.max(0, i - 5), b = Math.min(n - 1, j + 5);     // settle either side
    const angle = S.yaw[b] - S.yaw[a], deg = Math.abs(angle) * 180 / Math.PI, dur = (b - a) / FPS;
    let spMax = 0; for (let t = a; t <= b; t++) spMax = Math.max(spMax, S.sp[t]);
    if (deg >= 30 && deg <= 205 && dur >= 0.3 && dur <= 2.2 && spMax < 1.5 && a > 0 && b < n - 1) {
      const bin = TURN_BINS.find(v => deg < v + 22.5) ?? 180;
      const binRad = bin * Math.PI / 180;
      const sign = Math.sign(angle);   // the settled angle's sense, the same one yawRef uses (the first fast frame's can differ)
      const scale = TORSO / S.torso;
      const out = new Float32Array(TURN_T * NJ * 3), buf = new Float32Array(NJ * 3);
      for (let s = 0; s < TURN_T; s++) {
        const t = a + (b - a) * s / (TURN_T - 1);
        const ti = Math.min(n - 1, Math.round(t));
        // progress through the turn, so every sample sweeps exactly the bin's angle
        const p = Math.max(0, Math.min(1, (S.yaw[ti] - S.yaw[a]) / angle));
        const yawRef = S.yaw[a] + (angle - Math.sign(angle) * binRad) * p;    // takes out the excess over the bin
        canon(sampleAt(run, t, buf), yawRef, scale);
        out.set(sign < 0 ? mirror(buf) : buf, s * NJ * 3);                 // right turns mirrored onto left
      }
      keep(`turn_${bin}`, TURN_T, out, { deg, dur, pid: run.pid, frame: run.f0 + a });
      // the same turn with the ball at his feet (the feed's possession on
      // him through most of it): the receiver's turn after a touch. Written
      // as ballturn_<bin>; the output branch is the standing turns' own
      let held = 0, any = 0; for (let t = a; t <= b; t++) { if (poss.has(run.f0 + t)) any++; if (poss.get(run.f0 + t) === run.pid) held++; }
      turnHeld.push([held / (b - a + 1), any / (b - a + 1)]);
      if (held >= 0.6 * (b - a + 1)) keep(`ballturn_${bin}`, TURN_T, out, { deg, dur, pid: run.pid, frame: run.f0 + a });
    }
    i = b + 1;
  }
}

// ---- turning with the ball at pace -----------------------------------------------------------
// A carrier (the feed's possession on him) travelling over 2.5 m/s whose
// heading turns at 60 deg/s or more, through 30 deg to 160 deg in 0.3 s to
// 1.6 s. The clip runs from 0.2 s before to 0.2 s after, in the frame of
// the heading as it turns (so the body turns through exactly the bin's
// angle in the clip; the viewer holds the rig's yaw through it and folds
// the turn in, as the standing turns do), right turns mirrored onto left.
const CTURN_RATE = 60 * Math.PI / 180, CTURN_BINS = [45, 90, 135];
function mineBallTurns(run, S) {
  const n = run.n;
  let i = 0;
  while (i < n) {
    if (S.sp[i] < 2.5 || Math.abs(S.hdRate[i]) < CTURN_RATE) { i++; continue; }
    const sign = Math.sign(S.hdRate[i]);
    let j = i, gap = 0;
    for (let t = i + 1; t < n; t++) {
      if (S.sp[t] >= 2.5 && Math.sign(S.hdRate[t]) === sign && Math.abs(S.hdRate[t]) >= CTURN_RATE) { j = t; gap = 0; }
      else if (++gap > 4) break;
    }
    const a = Math.max(0, i - 5), b = Math.min(n - 1, j + 5);
    const angle = S.hdu[b] - S.hdu[a], deg = Math.abs(angle) * 180 / Math.PI, dur = (b - a) / FPS;
    let spMin = Infinity, spMax = 0, held = 0;
    for (let t = a; t <= b; t++) { spMin = Math.min(spMin, S.sp[t]); spMax = Math.max(spMax, S.sp[t]); if (poss.get(run.f0 + t) === run.pid) held++; }
    const ball = held / (b - a + 1);
    if (deg >= 30 && deg <= 160 && dur >= 0.3 && dur <= 1.6 && spMin > 2 && a > 0 && b < n - 1) {
      const bin = CTURN_BINS.find(v => deg < v + 22.5) ?? 135;
      if (process.env.MINE_DEBUG) process.stderr.write(`  cturn pid ${run.pid} frame ${run.f0 + a} ${deg.toFixed(0)} deg in ${dur.toFixed(2)} s at ${spMin.toFixed(1)}-${spMax.toFixed(1)} m/s, ball ${(ball * 100).toFixed(0)}%\n`);
      if (ball > 0.6) {
        const binRad = bin * Math.PI / 180, scale = TORSO / S.torso;
        const out = new Float32Array(TURN_T * NJ * 3), buf = new Float32Array(NJ * 3);
        for (let s = 0; s < TURN_T; s++) {
          const t = a + (b - a) * s / (TURN_T - 1);
          const ti = Math.min(n - 1, Math.round(t));
          const p = Math.max(0, Math.min(1, (S.hdu[ti] - S.hdu[a]) / angle));
          const ref = S.hdu[a] + (angle - Math.sign(angle) * binRad) * p;
          canon(sampleAt(run, t, buf), ref, scale);
          out.set(sign < 0 ? mirror(buf) : buf, s * NJ * 3);
        }
        keep(`cturn_${bin}`, TURN_T, out, { deg, dur, speed: (spMin + spMax) / 2, pid: run.pid, frame: run.f0 + a });
      }
    }
    i = b + 1;
  }
}

// ---- runs: a player's continuous posed frames ------------------------------------------------
const open = new Map();                 // pid -> { pid, f0, frames: [Float32Array | null] }
const hips = new Map();                 // frame -> [[pid, x, z], ...]: everyone's mid-hip, for who a slide went in on
const poss = new Map();                 // frame -> pid of the man in possession, as the feed states it
let runsClosed = 0, framesIn = 0;
function closeRun(r) {
  open.delete(r.pid);
  // fill the gaps (null frames) by interpolation, trim leading/trailing nulls
  const fr = r.frames;
  let s = 0; while (s < fr.length && !fr[s]) s++;
  let e = fr.length - 1; while (e >= 0 && !fr[e]) e--;
  if (e - s + 1 < 20) return;
  const n = e - s + 1, Jn = new Float32Array(n * NJ * 3);
  for (let i = 0; i < n; i++) {
    let f = fr[s + i];
    if (!f) {
      let p = i - 1; while (!fr[s + p]) p--;
      let q = i + 1; while (!fr[s + q]) q++;
      const A = fr[s + p], B = fr[s + q], k = (i - p) / (q - p);
      f = new Float32Array(NJ * 3);
      for (let c = 0; c < NJ * 3; c++) f[c] = A[c] + (B[c] - A[c]) * k;
    }
    Jn.set(f, i * NJ * 3);
  }
  const run = { pid: r.pid, f0: r.f0 + s, n, J: Jn };
  const S = signals(run);
  if (!(S.torso > 0.3 && S.torso < 0.8)) return;      // a broken skeleton
  if (WHAT.has('walk') || WHAT.has('back') || WHAT.has('side') || WHAT.has('run') || WHAT.has('sprint')) mineStrides(run, S);
  if (WHAT.has('cturn')) mineBallTurns(run, S);
  if (WHAT.has('throw')) mineThrows(run, S);
  if (WHAT.has('turn')) mineTurns(run, S);
  if (WHAT.has('slide') || WHAT.has('fall') || WHAT.has('getup')) mineGround(run, S);
  if (WHAT.has('ground')) surveyGround(run, S);
  if (WHAT.has('catch')) surveyCatch(run, S);
  runsClosed++;
}

async function scan(path) {
  framesIn = 0; runsClosed = 0;   // this file's own totals in its summary line
  let lines = 0, t0 = Date.now(), lastFrame = -1;
  hips.clear(); poss.clear();
  for await (const line of lineStream(path)) {
    if (!line || line[0] !== '{') continue;
    if (++lines > LIMIT) break;
    let o;
    try { o = JSON.parse(line); } catch { continue; }
    if (o.period == null || !Array.isArray(o.player_data)) continue;
    const frame = o.frame;
    if (frame !== lastFrame + 1 && lastFrame >= 0) for (const r of [...open.values()]) closeRun(r);   // a cut in the file
    lastFrame = frame;
    if (o.possession && o.possession.player_id != null) poss.set(frame, o.possession.player_id);
    const seen = new Set();
    for (const p of o.player_data) {
      const j = p && p.joints;
      if (!j || seen.has(p.player_id)) continue;   // a player listed twice in a frame would shift his run's index off its frame
      const a = new Float32Array(NJ * 3).fill(NaN);
      let core = 0;
      for (const name in j) {
        const i = JI[name], v = j[name];
        if (i === undefined || !v || !v.xyz) continue;
        a[i * 3] = v.xyz[0]; a[i * 3 + 1] = v.xyz[2]; a[i * 3 + 2] = -v.xyz[1];
      }
      for (const c of CORE) if (!isNaN(a[c * 3])) core++;
      if (core < CORE.length) continue;
      seen.add(p.player_id); framesIn++;
      if (!hips.has(frame)) hips.set(frame, []);
      hips.get(frame).push([p.player_id, a[JI.midHip * 3], a[JI.midHip * 3 + 2]]);
      let r = open.get(p.player_id);
      if (r && frame - (r.f0 + r.frames.length - 1) > MAX_GAP + 1) { closeRun(r); r = null; }
      if (!r) { r = { pid: p.player_id, f0: frame, frames: [] }; open.set(p.player_id, r); }
      while (r.f0 + r.frames.length < frame) r.frames.push(null);
      r.frames.push(a);
      if (r.frames.length > 6000) { closeRun(r); }
    }
    for (const r of [...open.values()]) if (!seen.has(r.pid) && frame - (r.f0 + r.frames.length - 1) > MAX_GAP) closeRun(r);
    if (lines % 20000 === 0) process.stderr.write(`  ${path}: ${lines} lines, frame ${frame}, ${((Date.now() - t0) / 1000).toFixed(0)} s\n`);
  }
  for (const r of [...open.values()]) closeRun(r);
  process.stderr.write(`  ${path}: ${lines} lines, ${framesIn} posed player-frames, ${runsClosed} runs\n`);
}

// ---- averaging -------------------------------------------------------------------------------
// A one-shot whose samples differ in shape and timing (the slides, the
// get-ups) is not averaged across the whole set: the per-joint median of a
// leg extended to different places at different moments is a bent leg at
// every moment, and the clip comes out a sit-down. Instead the sample
// nearest all the others (the medoid, by summed joint distance over the
// clip) is found, and the clip is the median of it and the K samples most
// like it: a real motion, with the worst of one player's pose noise taken
// out. The strides and turns, thousands alike, keep the plain median.
function distances(list, T) {
  const n = list.length, D = new Float64Array(n * n);
  for (let a = 0; a < n; a++) for (let b = a + 1; b < n; b++) {
    let d = 0, k = 0;
    for (let c = 0; c < T * NJ * 3; c += 3) {
      const dx = list[a][c] - list[b][c], dy = list[a][c + 1] - list[b][c + 1], dz = list[a][c + 2] - list[b][c + 2];
      if (isNaN(dx + dy + dz)) continue;
      d += dx * dx + dy * dy + dz * dz; k++;
    }
    D[a * n + b] = D[b * n + a] = k ? d / k : Infinity;
  }
  return D;
}
function nearest(list, T, K, D = distances(list, T), members = [...Array(list.length).keys()]) {
  const n = list.length;
  let best = members[0], bestSum = Infinity;
  for (const a of members) { let sum = 0; for (const b of members) sum += D[a * n + b]; if (sum < bestSum) { bestSum = sum; best = a; } }
  const order = [...members].sort((a, b) => D[best * n + a] - D[best * n + b]);
  return { medoid: best, picks: order.slice(0, Math.min(K, members.length)) };
}
// k-medoids (PAM) over the same distances, k chosen by silhouette among
// 2..KMAX with every cluster at least MINCL strong; one cluster when none
// separates well. Returns the clusters, largest first.
const KMAX = 4, MINCL = 3, SIL_MIN = 0.12;
function cluster(list, T, D) {
  const n = list.length, all = [...Array(n).keys()];
  if (n < 2 * MINCL) return { k: 1, sil: 0, groups: [all] };
  const assign = meds => all.map(a => { let bi = 0, bd = Infinity; meds.forEach((m, i) => { if (D[a * n + m] < bd) { bd = D[a * n + m]; bi = i; } }); return bi; });
  const cost = meds => all.reduce((s, a) => s + Math.min(...meds.map(m => D[a * n + m])), 0);
  const pam = k => {
    let meds = [nearest(list, T, 1, D).medoid];
    while (meds.length < k) {   // farthest-first seeding
      let far = -1, fd = -1;
      for (const a of all) { const d = Math.min(...meds.map(m => D[a * n + m])); if (d > fd) { fd = d; far = a; } }
      meds.push(far);
    }
    let c = cost(meds), moved = true;
    while (moved) {
      moved = false;
      for (let i = 0; i < k; i++) for (const a of all) {
        if (meds.includes(a)) continue;
        const t = meds.slice(); t[i] = a;
        const tc = cost(t);
        if (tc < c - 1e-12) { meds = t; c = tc; moved = true; }
      }
    }
    return meds;
  };
  const silhouette = lab => {
    let s = 0;
    for (const a of all) {
      const mine = all.filter(b => b !== a && lab[b] === lab[a]);
      if (!mine.length) continue;
      const ai = mine.reduce((t, b) => t + Math.sqrt(D[a * n + b]), 0) / mine.length;
      let bi = Infinity;
      for (let g = 0; g < KMAX; g++) {
        if (g === lab[a]) continue;
        const o = all.filter(b => lab[b] === g);
        if (o.length) bi = Math.min(bi, o.reduce((t, b) => t + Math.sqrt(D[a * n + b]), 0) / o.length);
      }
      s += (bi - ai) / Math.max(ai, bi);
    }
    return s / n;
  };
  let best = { k: 1, sil: 0, groups: [all] };
  for (let k = 2; k <= Math.min(KMAX, Math.floor(n / MINCL)); k++) {
    const lab = assign(pam(k));
    const groups = [...Array(k).keys()].map(g => all.filter(a => lab[a] === g));
    if (groups.some(g => g.length < MINCL)) continue;
    const sil = silhouette(lab);
    if (sil > best.sil + 0.02) best = { k, sil, groups };
  }
  if (best.sil < SIL_MIN) best = { k: 1, sil: best.sil, groups: [all] };
  best.groups.sort((a, b) => b.length - a.length);
  return best;
}
function medianClip(list, T) {
  const out = new Float32Array(T * NJ * 3), col = new Float64Array(list.length);
  for (let c = 0; c < T * NJ * 3; c++) {
    for (let i = 0; i < list.length; i++) col[i] = list[i][c];
    out[c] = median(Array.from(col));
  }
  return out;
}
// strides: average with the mirrored half-phase shift (a right step is a
// mirrored left step), then a light circular smoothing
function symmetrise(clip, T) {
  const out = new Float32Array(clip.length), half = T >> 1;
  for (let s = 0; s < T; s++) {
    const a = clip.subarray(s * NJ * 3, (s + 1) * NJ * 3);
    const s2 = (s + half) % T;
    const b = mirror(clip.subarray(s2 * NJ * 3, (s2 + 1) * NJ * 3));
    for (let c = 0; c < NJ * 3; c++) out[s * NJ * 3 + c] = isNaN(b[c]) ? a[c] : isNaN(a[c]) ? b[c] : (a[c] + b[c]) / 2;
  }
  return smoothPhase(out, T, true);
}
function smoothPhase(clip, T, circular) {
  const out = new Float32Array(clip.length), w = [0.25, 0.5, 0.25];
  for (let s = 0; s < T; s++) for (let c = 0; c < NJ * 3; c++) {
    let acc = 0, wk = 0;
    for (let d = -1; d <= 1; d++) {
      let q = s + d;
      if (circular) q = (q + T) % T; else if (q < 0 || q >= T) continue;
      const v = clip[q * NJ * 3 + c];
      if (isNaN(v)) continue;
      acc += v * w[d + 1]; wk += w[d + 1];
    }
    out[s * NJ * 3 + c] = wk ? acc / wk : NaN;
  }
  return out;
}
// A blend of bodies rolling at different moments can leave the shoulders
// turned further against the hips than a spine goes (fall_run reached 160
// deg at one frame; a slide's end 70). Past TWIST_MAX the upper body
// (shoulders, arms, neck, head) is turned back about the spine's axis to
// the limit, so the trunk stays one piece
const TWIST_MAX = 55 * Math.PI / 180;
const UPPER = ['nose', 'neck', 'lEye', 'rEye', 'lEar', 'rEar', 'lShoulder', 'rShoulder', 'lElbow', 'rElbow', 'lWrist', 'rWrist', 'lThumb', 'rThumb', 'lPinky', 'rPinky'].map(n => JI[n]);
function limitTwist(clip, T) {
  const g = (s, j) => [clip[s * NJ * 3 + j * 3], clip[s * NJ * 3 + j * 3 + 1], clip[s * NJ * 3 + j * 3 + 2]];
  const sub = (a, b) => [a[0] - b[0], a[1] - b[1], a[2] - b[2]], dot = (a, b) => a[0] * b[0] + a[1] * b[1] + a[2] * b[2];
  const cross = (a, b) => [a[1] * b[2] - a[2] * b[1], a[2] * b[0] - a[0] * b[2], a[0] * b[1] - a[1] * b[0]];
  const unit = a => { const l = Math.hypot(a[0], a[1], a[2]) || 1; return [a[0] / l, a[1] / l, a[2] / l]; };
  let fixed = 0;
  for (let s = 0; s < T; s++) {
    const hip = g(s, JI.midHip), neck = g(s, JI.neck);
    if (isNaN(hip[0] + neck[0])) continue;
    const ax = unit(sub(neck, hip));
    const flat = v => { const d = dot(v, ax); return unit([v[0] - ax[0] * d, v[1] - ax[1] * d, v[2] - ax[2] * d]); };
    const h = flat(sub(g(s, JI.lHip), g(s, JI.rHip))), sh = flat(sub(g(s, JI.lShoulder), g(s, JI.rShoulder)));
    if (isNaN(h[0] + sh[0])) continue;
    const tw = Math.atan2(dot(cross(h, sh), ax), dot(h, sh));
    if (Math.abs(tw) <= TWIST_MAX) continue;
    const a = -(tw - Math.sign(tw) * TWIST_MAX), c = Math.cos(a), si = Math.sin(a);   // Rodrigues about ax through the neck
    for (const j of UPPER) {
      const q = g(s, j);
      if (isNaN(q[0])) continue;
      const r = sub(q, neck), d = dot(r, ax), cr = cross(ax, r);
      const o = s * NJ * 3 + j * 3;
      for (let k = 0; k < 3; k++) clip[o + k] = neck[k] + r[k] * c + cr[k] * si + ax[k] * d * (1 - c);
    }
    fixed++;
  }
  return fixed;
}
const toRows = (clip, T) => {
  const rows = [];
  for (let s = 0; s < T; s++) {
    const row = [];
    for (let c = 0; c < NJ * 3; c++) { const v = clip[s * NJ * 3 + c]; row.push(isNaN(v) ? null : Math.round(v * 1000)); }
    rows.push(row);
  }
  return rows;
};

// ---- main ------------------------------------------------------------------------------------
for (const f of files) { process.stderr.write(`scanning ${f}\n`); await scan(f); }
const clips = {};
const pct = (arr, p) => { const a = arr.filter(v => !isNaN(v)).sort((x, y) => x - y); return a.length ? a[Math.min(a.length - 1, Math.floor(p * a.length))] : NaN; };
if (WHAT.has('catch')) {
  const gks = [...catches.boxFrames.entries()].sort((a, b) => b[1] - a[1]).slice(0, 4).map(e => e[0]);
  const all = catches.list.filter(c => gks.includes(c.pid) && c.fwd > 0.1 && c.hipY > 0.6);
  const tier = c => c.y < 0.45 ? 'ground' : c.y < 0.9 ? 'knee' : c.y < 1.6 ? 'trunk' : 'high';
  const by = {}; for (const c of all) (by[tier(c)] = by[tier(c)] || []).push(c);
  process.stderr.write(`keepers (most frames at |x| > 40): ${gks.join(', ')}; standing catches in front: ${all.length} of ${catches.list.length} hand closures\n`);
  for (const k of ['ground', 'knee', 'trunk', 'high']) {
    const a = by[k] || [];
    if (!a.length) { process.stderr.write(`  ${k}: 0\n`); continue; }
    process.stderr.write(`  ${k}: ${a.length}, wrists at ${pct(a.map(c => c.y), 0.5).toFixed(2)} m, ${pct(a.map(c => c.fwd), 0.5).toFixed(2)} m in front, held ${pct(a.map(c => c.hold), 0.1).toFixed(1)}..${pct(a.map(c => c.hold), 0.5).toFixed(1)}..${pct(a.map(c => c.hold), 0.9).toFixed(1)} s, pace ${pct(a.map(c => c.spMax), 0.5).toFixed(1)} m/s\n`);
  }
  if (process.env.MINE_DEBUG) for (const c of all) process.stderr.write(`  ${tier(c)} pid ${c.pid} frame ${c.frame} y ${c.y.toFixed(2)} fwd ${c.fwd.toFixed(2)} hold ${c.hold.toFixed(2)} pace ${c.spMax.toFixed(2)} |x| ${c.hx.toFixed(1)}\n`);
}
if (WHAT.has('ground')) {
  const sp = ground.spells, f = v => v.toFixed(2);
  const kind = g => g.spMax > 3.5 ? 'slide' : g.lat > 0.6 && g.hx > 40 ? 'dive-at-goal' : 'fall';
  const by = {};
  for (const g of sp) { const k = kind(g); (by[k] = by[k] || []).push(g); }
  process.stderr.write(`ground spells (hips < 0.55 m for 0.3 s+): ${sp.length}\n`);
  for (const k in by) {
    const a = by[k], ups = a.filter(g => g.up > 0);
    process.stderr.write(`  ${k}: ${a.length}, on the ground ${pct(a.map(g => g.dur), 0.1).toFixed(1)}..${pct(a.map(g => g.dur), 0.5).toFixed(1)}..${pct(a.map(g => g.dur), 0.9).toFixed(1)} s, approach ${pct(a.map(g => g.spMax), 0.5).toFixed(1)} m/s, lowest hips ${pct(a.map(g => g.minY), 0.5).toFixed(2)} m, get-up seen ${ups.length} (${ups.length ? pct(ups.map(g => g.up), 0.5).toFixed(1) : '-'} s to standing)\n`);
  }
  if (process.env.MINE_DEBUG) for (const g of sp) process.stderr.write(`  ${kind(g)} pid ${g.pid} frame ${g.frame} ${f(g.dur)}s approach ${f(g.spMax)} lat ${f(g.lat)} minY ${f(g.minY)} up ${f(g.up)} at |x| ${f(g.hx)} |z| ${f(g.hz)}\n`);
}
const NEAR = { slide: 7, fall: 7, getup: 9 };     // samples blended around the medoid (MINE_NEAR=n overrides, for tuning)
if (process.env.MINE_NEAR) for (const k in NEAR) NEAR[k] = Number(process.env.MINE_NEAR);
if (turnHeld.length) { const q = p => turnHeld.map(x => x[0]).sort((a, b) => a - b)[Math.floor(p * (turnHeld.length - 1))]; process.stderr.write(`standing turns: ${turnHeld.length}; share of the turn with the ball on him, deciles ${[0, .5, .8, .9, .95, .99, 1].map(p => q(p).toFixed(2)).join(' ')}; any possession stated in ${(turnHeld.filter(x => x[1] > 0).length / turnHeld.length * 100).toFixed(0)}% of turns; poss map ${poss.size} frames\n`); }
if (blanked.size) process.stderr.write(`squashed frames blanked in: ${[...blanked].map(([k, n]) => `${k} ${n}`).join(', ')}; samples dropped: ${[...malformed].map(([k, n]) => `${k} ${n}`).join(', ') || 'none'}\n`);
// One-shots (slides, falls, get-ups) are too varied to average whole: the
// samples are clustered, and each cluster is built around its medoid with
// its nearest fellows blended in. The largest cluster keeps the key; the
// others become key~2, key~3 (variants the viewer may pick among).
for (const [key, s0] of [...samples]) {
  if (!(key.startsWith('slide') || key.startsWith('fall') || key.startsWith('getup')) || !s0.list.length) continue;
  const n = s0.list.length, D = distances(s0.list, s0.T);
  const { k, sil, groups } = cluster(s0.list, s0.T, D);
  if (k > 1) process.stderr.write(`${key}: ${n} samples in ${k} clusters of ${groups.map(g => g.length).join('/')} (silhouette ${sil.toFixed(2)})\n`);
  groups.forEach((g, gi) => {
    const { medoid, picks } = nearest(s0.list, s0.T, NEAR[key.split('_')[0]], D, g);
    const m = s0.meta[medoid];
    const name = gi ? `${key}~${gi + 1}` : key;
    process.stderr.write(`${name}: medoid pid ${m.pid} frame ${m.frame}, blending ${picks.length} of ${g.length}\n`);
    samples.set(name, { T: s0.T, list: picks.map(i => s0.list[i]), meta: picks.map(i => s0.meta[i]), all: g.length, of: n });
  });
}
for (const [key, s] of samples) {
  const n = s.all || s.list.length;
  if (!n) continue;
  // a variant is kept only with a handful of samples behind it (three
  // frontal slides averaged to a man still on his feet);
  // the viewer falls back to the pooled slide for a variant not here
  if ((key.startsWith('slide_') && n < 4) || (key.startsWith('fall_') && n < 4) || (key.startsWith('getup_') && n < 6) || (key.startsWith('ballturn_') && n < 6)
      || (/^(turn_|walk$|back$|side$|run$|sprint$)/.test(key) && n < 6)) { process.stderr.write(`${key}: ${n} samples, too few, dropped\n`); continue; }
  let clip = medianClip(s.list, s.T), out;
  if (key === 'walk' || key === 'back' || key === 'side' || key === 'run' || key === 'sprint') {
    // a sidestep's step-out and close are different movements: no mirrored
    // half-phase symmetry for it, only the circular smoothing
    clip = key === 'side' ? smoothPhase(clip, s.T, true) : symmetrise(clip, s.T);
    const durs = s.meta.map(m => m.dur), sps = s.meta.map(m => m.speed);
    out = { kind: 'loop', T: s.T, n, duration: +median(durs).toFixed(3), speed: +median(sps).toFixed(3),
            stats: { dur: [pct(durs, 0.1), pct(durs, 0.5), pct(durs, 0.9)], speed: [pct(sps, 0.1), pct(sps, 0.5), pct(sps, 0.9)] } };
  } else if (key === 'throw') {
    clip = smoothPhase(clip, s.T, false);
    if (process.env.MINE_DEBUG) for (const m of s.meta) process.stderr.write(`  throw pid ${m.pid} frame ${m.frame} hold ${m.hold.toFixed(2)}s peak wrist ${m.peak.toFixed(2)} at ${(m.peakAt / FPS).toFixed(2)}s nose ${m.nose.toFixed(2)}\n`);
    out = { kind: 'once', T: s.T, n, duration: +((s.T - 1) / FPS).toFixed(3), release: THROW_PRE / (s.T - 1),
            stats: { hold: [pct(s.meta.map(m => m.hold), 0.1), pct(s.meta.map(m => m.hold), 0.5), pct(s.meta.map(m => m.hold), 0.9)] } };
  } else if (key.startsWith('slide')) {
    clip = smoothPhase(clip, s.T, false);
    const f2 = v => v.toFixed(2);
    if (process.env.MINE_DEBUG && key === 'slide') for (const m of s.meta) process.stderr.write(`  slide pid ${m.pid} frame ${m.frame} ${f2(m.dur)}s approach ${f2(m.spMax)} then ${f2(m.sp10)} ${f2(m.sp20)} minY ${f2(m.minY)} ${m.leftLeads ? 'left' : 'right'} leads, lead ${f2(m.lead)} neck up ${f2(m.neckUp)} fwd ${f2(m.neckZ)}; ${m.cls} victim ${f2(m.vd)} m off at ${f2(m.vsp)} m/s, on the ${m.vside > 0 ? 'lead' : m.vside < 0 ? 'trail' : '?'} side\n`);
    const P = k => [0.1, 0.5, 0.9].map(q => pct(s.meta.map(m => m[k]), q));
    const cnt = {}; for (const m of s.meta) cnt[m.cls] = (cnt[m.cls] || 0) + 1;
    out = { kind: 'once', T: s.T, n, duration: +((s.T - 1) / FPS).toFixed(3), down: SLIDE_PRE / (s.T - 1),
            stats: { dur: P('dur'), approach: P('spMax'), sp10: P('sp10'), sp20: P('sp20'), left: s.meta.filter(m => m.leftLeads).length, victimOnLead: s.meta.filter(m => m.vside > 0).length, cls: cnt } };
  } else if (key.startsWith('fall')) {
    clip = smoothPhase(clip, s.T, false);
    const P = k => [0.1, 0.5, 0.9].map(q => pct(s.meta.map(m => m[k]), q));
    const cnt = {}; for (const m of s.meta) cnt[m.lie] = (cnt[m.lie] || 0) + 1;
    // how the blended clip itself ends up lying: the viewer's get-up after it
    const nrm = chestNormal(clip, s.T - 1, [0, 0, 0]);
    const lieEnd = nrm[1] < -0.4 ? 'front' : nrm[1] > 0.4 ? 'back' : 'side';
    if (process.env.MINE_DEBUG) for (const m of s.meta) process.stderr.write(`  ${key} blends pid ${m.pid} frame ${m.frame} ${m.lie} approach ${m.spMax.toFixed(1)} dur ${m.dur.toFixed(2)}\n`);
    out = { kind: 'once', T: s.T, n, duration: +((s.T - 1) / FPS).toFixed(3), down: SLIDE_PRE / (s.T - 1), lieEnd, speed: +median(s.meta.map(m => m.spMax)).toFixed(2),
            stats: { dur: P('dur'), approach: P('spMax'), minY: P('minY'), hipY: P('hipY'), neckUp: P('neckUp'), lie: cnt } };
  } else if (key.startsWith('getup_')) {
    clip = smoothPhase(clip, s.T, false);
    const f2 = v => v.toFixed(2);
    if (process.env.MINE_DEBUG) for (const m of s.meta) process.stderr.write(`  ${key} pid ${m.pid} frame ${m.frame} after a ${m.kind} minY ${f2(m.minY)} rise ${f2(m.rise)}s chest.y ${f2(m.ny)} head az ${m.headAz.toFixed(0)} standing ${f2(m.standY)}\n`);
    const P = k => [0.1, 0.5, 0.9].map(q => pct(s.meta.map(m => m[k]), q));
    out = { kind: 'once', T: s.T, n, duration: +((s.T - 1) / FPS).toFixed(3), rise: GETUP_PRE / (s.T - 1),
            stats: { rise: P('rise'), minY: P('minY'), headAz: P('headAz'), standY: P('standY'), slides: s.meta.filter(m => m.kind === 'slide').length } };
  } else {
    clip = smoothPhase(clip, s.T, false);
    const durs = s.meta.map(m => m.dur), degs = s.meta.map(m => m.deg);
    out = { kind: 'once', T: s.T, n, duration: +median(durs).toFixed(3), exitDeg: Number(key.split('_')[1]),
            stats: { dur: [pct(durs, 0.1), pct(durs, 0.5), pct(durs, 0.9)], deg: [pct(degs, 0.1), pct(degs, 0.5), pct(degs, 0.9)] } };
  }
  const twisted = limitTwist(clip, s.T);
  if (twisted) process.stderr.write(`${key}: upper body turned back to the spine's limit at ${twisted} of ${s.T} frames\n`);
  out.joints = toRows(clip, s.T);
  if (s.all) out.of = s.all;
  clips[key] = out;
  const st = JSON.stringify(out.stats, (k, v) => typeof v === 'number' ? +v.toFixed(2) : v);
  process.stderr.write(`${key}: ${n} samples, duration ${out.duration} s${out.speed ? `, speed ${out.speed} m/s` : ''} ${st}\n`);
}
const doc = {
  description: 'Motion clips mined from SkillCorner body-pose data by scripts/mine_clips.mjs: per phase sample, the 29 joints (x, y up, z forward; mm, 0.506 m torso) in a canonical frame, mid-hip over the origin, facing +z. Retargeted onto the player skeleton at load by match/mined.js.',
  joints: JOINTS, unit: 'mm', torso: TORSO, fps: FPS,
  sources: files.map(f => f.split('/').pop()),
  minedAt: new Date().toISOString(),
  clips,
};
fs.writeFileSync(OUT, JSON.stringify(doc));
process.stderr.write(`wrote ${OUT} (${(fs.statSync(OUT).size / 1024).toFixed(0)} KB): ${Object.keys(clips).join(', ')}\n`);
