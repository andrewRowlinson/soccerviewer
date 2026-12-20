// SkillCorner body-pose files: identified by content, converted to a
// frame-indexed binary cached in OPFS beside the match's parquet, and read
// back by frame window in the viewer. The whole file never sits in memory:
// a full match is 3.3 GB of JSON, some 45 million joint observations.
//
// Containers: the published sample is a .jsonl.gz, the full matches are a
// zip holding one <id>.jsonl, so a file arrives as gzip, zip or plain
// NDJSON. Every line is a 25 fps tracking line (frame, timestamp, period,
// ball_data, possession, player_data) whose players carry `joints`: 29
// named points with xyz (x, y pitch metres; z metres, relative to the
// player) and p90_mae_cm, or null when the pose was not resolved. Pose
// frame = 2.5 x tracking frame.
//
// The cache, in matches/<match id>/ next to the parquet:
//   pose.bin   one record of REC bytes per player with joints, in file order:
//              u32 player_id; f32 x3 ref, the mean of the joints given, in the
//              provider's frame; i16 x 29 x 3 joints as (xyz - ref) / Q, MISSING
//              for a joint not given; u8 x 29 p90_mae_cm (255 = not given)
//   pose.idx   u32 triples [pose frame, first record, count], sorted by frame
//   pose.json  { version, rec, q, frames, indexed, records, first, last, players,
//              source, cachedAt }; written last, so its presence means the
//              entry is whole
// A pose file does not name its match: the id comes from the match.json
// dropped with it, or from the cached match whose roster holds its players.

export const JOINTS = ['nose', 'neck', 'lEye', 'rEye', 'lEar', 'rEar', 'lShoulder', 'rShoulder',
  'lElbow', 'rElbow', 'lWrist', 'rWrist', 'lThumb', 'rThumb', 'lPinky', 'rPinky', 'midHip', 'lHip',
  'rHip', 'lKnee', 'rKnee', 'lAnkle', 'rAnkle', 'lHeel', 'rHeel', 'lBigToe', 'rBigToe', 'lSmallToe', 'rSmallToe'];
export const NJ = JOINTS.length;
export const POSE_PER_TRACKING = 2.5;

export const REC = 220;              // bytes per record: 4 + 12 + 29*6 + 29, padded to a multiple of 4
export const Q = 0.00025;            // m per quantum: +-8.19 m about the ref, 0.25 mm steps
export const MISSING = -32768;

// a line of a body-pose file: a tracking line whose players have a joints field
export const isPoseLine = o => !!o && typeof o === 'object' && 'frame' in o && 'ball_data' in o
  && Array.isArray(o.player_data) && o.player_data.some(p => p && typeof p === 'object' && 'joints' in p);

// ---- containers ---------------------------------------------------------------------------
const isGzip = b => b.length >= 2 && b[0] === 0x1f && b[1] === 0x8b;
const isZip = b => b.length >= 4 && b[0] === 0x50 && b[1] === 0x4b && b[2] === 0x03 && b[3] === 0x04;
const bytesOf = async blob => new Uint8Array(await blob.arrayBuffer());
const viewOf = async blob => new DataView(await blob.arrayBuffer());

// the NDJSON entry of a zip (the first *.jsonl, else the first entry), from
// the central directory at the end of the file. Zip64 sizes and offsets are
// honoured: a full match is over 4 GB uncompressed.
export async function zipEntry(file) {
  const size = file.size;
  const tail = await viewOf(file.slice(Math.max(0, size - 65557), size));
  let e = -1;
  for (let i = tail.byteLength - 22; i >= 0; i--) if (tail.getUint32(i, true) === 0x06054b50) { e = i; break; }
  if (e < 0) throw new Error('zip: no end-of-central-directory record');
  let entries = tail.getUint16(e + 10, true), cdSize = tail.getUint32(e + 12, true), cdOff = tail.getUint32(e + 16, true);
  if (entries === 0xffff || cdSize === 0xffffffff || cdOff === 0xffffffff) {
    const l = e - 20;
    if (l < 0 || tail.getUint32(l, true) !== 0x07064b50) throw new Error('zip64: locator missing');
    const recOff = Number(tail.getBigUint64(l + 8, true));
    const rec = await viewOf(file.slice(recOff, recOff + 56));
    if (rec.getUint32(0, true) !== 0x06064b50) throw new Error('zip64: end record missing');
    entries = Number(rec.getBigUint64(24, true));
    cdSize = Number(rec.getBigUint64(40, true));
    cdOff = Number(rec.getBigUint64(48, true));
  }
  const cd = await bytesOf(file.slice(cdOff, cdOff + cdSize));
  const cv = new DataView(cd.buffer);
  const td = new TextDecoder();
  let pick = null;
  for (let n = 0, p = 0; n < entries && p + 46 <= cd.length; n++) {
    if (cv.getUint32(p, true) !== 0x02014b50) break;
    const method = cv.getUint16(p + 10, true);
    let comp = cv.getUint32(p + 20, true), uncomp = cv.getUint32(p + 24, true);
    const nl = cv.getUint16(p + 28, true), xl = cv.getUint16(p + 30, true), cl = cv.getUint16(p + 32, true);
    let lho = cv.getUint32(p + 42, true);
    const name = td.decode(cd.subarray(p + 46, p + 46 + nl));
    // the zip64 extra field carries the 64-bit values of the fields that overflowed, in this order
    for (let x = p + 46 + nl, end = x + xl; x + 4 <= end;) {
      const id = cv.getUint16(x, true), len = cv.getUint16(x + 2, true);
      if (id === 1) {
        let y = x + 4;
        if (uncomp === 0xffffffff) { uncomp = Number(cv.getBigUint64(y, true)); y += 8; }
        if (comp === 0xffffffff) { comp = Number(cv.getBigUint64(y, true)); y += 8; }
        if (lho === 0xffffffff) lho = Number(cv.getBigUint64(y, true));
      }
      x += 4 + len;
    }
    const ent = { name, method, comp, uncomp, lho };
    if (!pick || (/\.jsonl$/i.test(name) && !/\.jsonl$/i.test(pick.name))) pick = ent;
    p += 46 + nl + xl + cl;
  }
  if (!pick) throw new Error('zip: no entries');
  if (pick.method !== 8 && pick.method !== 0)
    throw new Error(`zip: ${pick.name} uses compression method ${pick.method}, not deflate`);
  const lh = await viewOf(file.slice(pick.lho, pick.lho + 30));
  if (lh.getUint32(0, true) !== 0x04034b50) throw new Error('zip: local file header missing');
  pick.dataStart = pick.lho + 30 + lh.getUint16(26, true) + lh.getUint16(28, true);
  return pick;
}

// what wraps the file, by its first bytes: { container: 'gzip' | 'zip' | 'plain', entry?, total }
// (total: the container bytes a full read consumes, for progress)
export async function containerOf(file) {
  const head = await bytesOf(file.slice(0, 4));
  if (isGzip(head)) return { container: 'gzip', total: file.size };
  if (isZip(head)) { const entry = await zipEntry(file); return { container: 'zip', entry, total: entry.comp }; }
  return { container: 'plain', total: file.size };
}

// the decoded NDJSON bytes as a stream. onBytes gets the running count of
// container bytes consumed; limit caps them (sniffing the head of a file)
export function decodedStream(file, info, { onBytes = null, limit = Infinity } = {}) {
  let raw;
  if (info.container === 'zip') {
    const e = info.entry;
    raw = file.slice(e.dataStart, e.dataStart + Math.min(e.comp, limit)).stream();
  } else raw = file.slice(0, Math.min(file.size, limit)).stream();
  if (onBytes) {
    let n = 0;
    raw = raw.pipeThrough(new TransformStream({
      transform(chunk, ctl) { n += chunk.byteLength; onBytes(n); ctl.enqueue(chunk); } }));
  }
  if (info.container === 'gzip') return raw.pipeThrough(new DecompressionStream('gzip'));
  if (info.container === 'zip' && info.entry.method === 8) return raw.pipeThrough(new DecompressionStream('deflate-raw'));
  return raw;
}

// the file's first line that has players in it, parsed: a match's first
// frames are empty (frame 0 on, no timestamp, nobody on the pitch yet), so
// the first line says nothing. The first object at all when no line in the
// first MBs has players; null when the head is not NDJSON objects. Reading
// stops as soon as that line is in, so the container's cut-off tail never
// has to inflate.
async function firstPlayersLine(file, info) {
  const reader = decodedStream(file, info, { limit: 8 << 20 }).getReader();
  const td = new TextDecoder();
  let carry = '', first = null, lines = 0;
  try {
    for (;;) {
      const { value, done } = await reader.read();
      if (done) break;
      carry += td.decode(value, { stream: true });
      let s = 0, nl;
      while ((nl = carry.indexOf('\n', s)) >= 0) {
        const line = carry.slice(s, nl).replace(/^\uFEFF/, '').trim();
        s = nl + 1;
        if (!line) continue;
        if (!line.startsWith('{')) return first;
        let o;
        try { o = JSON.parse(line); } catch { return first; }
        first ??= o;
        if (Array.isArray(o.player_data) && o.player_data.length) return o;
        if (++lines >= 5000) return first;
      }
      carry = carry.slice(s);
      if (carry.length > 16 << 20) return first;
    }
    const rest = carry.replace(/^\uFEFF/, '').trim();       // no newline at all: one object, perhaps
    if (!first && rest.startsWith('{')) { try { first = JSON.parse(rest); } catch { /* not JSON */ } }
  } catch { /* a cut-off stream: what we have is what we judge */ }
  finally { reader.cancel().catch(() => {}); }
  return first;
}

// is this a SkillCorner body-pose file? -> { container, entry?, total, pids, frame, period } or null.
// Reads the head only (and a zip's directory), whatever the file's size.
export async function sniffPose(file) {
  let info, o;
  try { info = await containerOf(file); o = await firstPlayersLine(file, info); } catch { return null; }
  if (!isPoseLine(o)) return null;
  const pids = [...new Set(o.player_data.map(p => p && p.player_id).filter(Number.isInteger))];
  return { ...info, pids, frame: o.frame, period: o.period };
}

// ---- records --------------------------------------------------------------------------------
const quant = v => Math.max(-32767, Math.min(32767, Math.round(v / Q)));

// one player's joints object -> a record at dv[off]; false when no joint has a position
export function encodeRecord(dv, off, pid, joints) {
  let sx = 0, sy = 0, sz = 0, n = 0;
  for (let i = 0; i < NJ; i++) {
    const j = joints[JOINTS[i]];
    if (j && j.xyz) { sx += j.xyz[0]; sy += j.xyz[1]; sz += j.xyz[2]; n++; }
  }
  if (!n) return false;
  const rx = sx / n, ry = sy / n, rz = sz / n;
  dv.setUint32(off, pid >>> 0, true);
  dv.setFloat32(off + 4, rx, true); dv.setFloat32(off + 8, ry, true); dv.setFloat32(off + 12, rz, true);
  for (let i = 0, o = off + 16, m = off + 16 + NJ * 6; i < NJ; i++, o += 6, m++) {
    const j = joints[JOINTS[i]];
    if (j && j.xyz) {
      dv.setInt16(o, quant(j.xyz[0] - rx), true);
      dv.setInt16(o + 2, quant(j.xyz[1] - ry), true);
      dv.setInt16(o + 4, quant(j.xyz[2] - rz), true);
      const mae = Number(j.p90_mae_cm);
      dv.setUint8(m, Number.isFinite(mae) ? Math.max(0, Math.min(255, Math.round(mae))) : 255);
    } else {
      dv.setInt16(o, MISSING, true); dv.setInt16(o + 2, MISSING, true); dv.setInt16(o + 4, MISSING, true);
      dv.setUint8(m, 255);
    }
  }
  return true;
}

// a record -> the player id, with its joints in the viewer's scene frame
// (provider x, y, z -> x*scale, z, -y*scale; NaN where a joint is missing)
export function decodeRecord(dv, off, scale, out) {
  const pid = dv.getUint32(off, true);
  const rx = dv.getFloat32(off + 4, true), ry = dv.getFloat32(off + 8, true), rz = dv.getFloat32(off + 12, true);
  for (let i = 0, o = off + 16; i < NJ; i++, o += 6) {
    const qx = dv.getInt16(o, true);
    if (qx === MISSING) { out[i * 3] = out[i * 3 + 1] = out[i * 3 + 2] = NaN; continue; }
    out[i * 3] = (rx + qx * Q) * scale;
    out[i * 3 + 1] = rz + dv.getInt16(o + 4, true) * Q;
    out[i * 3 + 2] = -(ry + dv.getInt16(o + 2, true) * Q) * scale;
  }
  return pid;
}

// ---- the cache ------------------------------------------------------------------------------
export const POSE_FILES = ['pose.json', 'pose.idx', 'pose.bin'];

async function matchDir(matchId, create = false) {
  const root = await navigator.storage.getDirectory();
  const m = await root.getDirectoryHandle('matches', { create });
  return m.getDirectoryHandle(String(matchId), { create });
}

// does the match have converted pose data on this device?
export async function hasPose(matchId) {
  try { await (await matchDir(matchId)).getFileHandle('pose.json'); return true; } catch { return false; }
}

export async function removePose(matchId) {
  try {
    const dir = await matchDir(matchId);
    for (const n of POSE_FILES) await dir.removeEntry(n).catch(() => {});
  } catch { /* no such match */ }
}

// convert a pose file into the match's cache, in a worker: the file is
// streamed and the records go to OPFS through a sync access handle, so the
// page stays responsive and memory stays flat whatever the file's size.
// onStep gets { frames, records, inBytes, inTotal } every ~200 ms.
export function convertPose(file, matchId, onStep = () => {}) {
  return new Promise((resolve, reject) => {
    const w = new Worker(new URL('./pose-worker.js', import.meta.url), { type: 'module' });
    const stop = () => w.terminate();
    w.onmessage = e => {
      const m = e.data;
      if (m.type === 'progress') onStep(m);
      else if (m.type === 'done') { stop(); resolve(m.meta); }
      else if (m.type === 'error') { stop(); reject(new Error(m.message)); }
    };
    w.onerror = e => { stop(); reject(new Error(e.message || 'pose worker failed')); };
    w.postMessage({ file, matchId: String(matchId) });
  });
}

// the cached pose data of a match, read by pose-frame range into the
// viewer's scene frame. The index is held in memory (12 bytes a frame),
// the records are read from the file as asked.
export async function openPoseStore(matchId, scale = 1) {
  const dir = await matchDir(matchId);
  const meta = JSON.parse(await (await (await dir.getFileHandle('pose.json')).getFile()).text());
  if (meta.version !== 1 || meta.rec !== REC)
    throw new Error(`pose cache version ${meta.version} with ${meta.rec}-byte records: not readable, convert the file again`);
  const idx = new Uint32Array(await (await (await dir.getFileHandle('pose.idx')).getFile()).arrayBuffer());
  const binHandle = await dir.getFileHandle('pose.bin');
  const bin = await binHandle.getFile();
  const n = idx.length / 3;
  const lower = f => {                    // first index whose frame >= f
    let lo = 0, hi = n;
    while (lo < hi) { const m = (lo + hi) >> 1; if (idx[m * 3] < f) lo = m + 1; else hi = m; }
    return lo;
  };
  return {
    meta, indexed: n, bytes: bin.size,
    // Map(pose frame -> Map(player_id -> Float32Array(NJ*3))) for the indexed frames in [from, to]
    async read(from, to) {
      const out = new Map();
      const i0 = lower(from);
      let i1 = i0;
      while (i1 < n && idx[i1 * 3] <= to) i1++;
      if (i1 === i0) return out;
      let rMin = Infinity, rMax = -Infinity;
      for (let i = i0; i < i1; i++) {
        const a = idx[i * 3 + 1], c = idx[i * 3 + 2];
        if (a < rMin) rMin = a;
        if (a + c > rMax) rMax = a + c;
      }
      // a File is a snapshot: Chromium refuses to read one once the file's
      // modification time has moved on, and right after a conversion it
      // does, the access handle's close landing after the first page took
      // its File. So each read takes a fresh File, and takes it once more
      // when the read still fails (the first page after converting read
      // nothing at all while it held the one File from opening)
      let buf;
      for (let attempt = 0; ; attempt++) {
        try { buf = await (await binHandle.getFile()).slice(rMin * REC, rMax * REC).arrayBuffer(); break; }
        catch (e) { if (attempt || e?.name !== 'NotReadableError') throw e; await new Promise(r => setTimeout(r, 250)); }
      }
      const dv = new DataView(buf);
      for (let i = i0; i < i1; i++) {
        const f = idx[i * 3], a = idx[i * 3 + 1], c = idx[i * 3 + 2];
        const per = new Map();
        for (let r = a; r < a + c; r++) {
          const j = new Float32Array(NJ * 3);
          per.set(decodeRecord(dv, (r - rMin) * REC, scale, j), j);
        }
        out.set(f, per);
      }
      return out;
    },
  };
}
