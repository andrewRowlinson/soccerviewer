// An MP4 file around H.264 frames: one silent video track, the index ahead
// of the pictures so a player or an upload can start at once. Only what
// record.js needs, which is why it is here and not a package.
//
// const mp4 = new Mp4Writer({ width, height, fps });
// mp4.add(chunk, meta)   an EncodedVideoChunk as VideoEncoder hands it over,
//                        timestamps counting frames at fps from 0
// mp4.blob()             the finished file
const TICKS = 1000;            // per video frame: the track's timescale is fps x this
const PER_CHUNK = 30;          // frames per chunk in the index
const ROLL = 8 << 20;          // bytes held in memory before they go into a Blob

const u8 = (...v) => Uint8Array.from(v);
const u16 = (...v) => { const b = new DataView(new ArrayBuffer(v.length * 2)); v.forEach((n, i) => b.setUint16(i * 2, n)); return new Uint8Array(b.buffer); };
const u32 = (...v) => u32s(v);
const u32s = v => { const b = new DataView(new ArrayBuffer(v.length * 4)); v.forEach((n, i) => b.setUint32(i * 4, n)); return new Uint8Array(b.buffer); };
const text = s => new TextEncoder().encode(s);
const zeros = n => new Uint8Array(n);

function join(parts) {
  const out = new Uint8Array(parts.reduce((n, p) => n + p.length, 0));
  let at = 0;
  for (const p of parts) { out.set(p, at); at += p.length; }
  return out;
}
const box = (type, ...parts) => {
  const body = join(parts);
  return join([u32(body.length + 8), text(type), body]);
};
const MATRIX = u32(0x10000, 0, 0, 0, 0x10000, 0, 0, 0, 0x40000000);

// the colour description, so players undo the conversion the encoder did
const PRIMARIES = { bt709: 1, bt470bg: 5, smpte170m: 6, bt2020: 9, smpte432: 12 };
const TRANSFER = { bt709: 1, smpte170m: 6, linear: 8, 'iec61966-2-1': 13 };
const MATRICES = { rgb: 0, bt709: 1, bt470bg: 5, smpte170m: 6, 'bt2020-ncl': 9 };
function colr(cs) {
  const p = PRIMARIES[cs?.primaries], t = TRANSFER[cs?.transfer], m = MATRICES[cs?.matrix];
  if (p === undefined || t === undefined || m === undefined) return [];
  return [box('colr', text('nclx'), u16(p, t, m), u8(cs.fullRange ? 0x80 : 0))];
}

export class Mp4Writer {
  constructor({ width, height, fps }) {
    this.width = width; this.height = height; this.fps = fps;
    this.sizes = []; this.keys = []; this.shown = [];   // per frame, in decoding order
    this.parts = []; this.fresh = []; this.freshBytes = 0; this.bytes = 0;
    this.config = null;
  }

  add(chunk, meta) {
    if (meta?.decoderConfig?.description && !this.config) {
      const d = meta.decoderConfig.description;
      this.config = { colorSpace: meta.decoderConfig.colorSpace,
        avcC: ArrayBuffer.isView(d) ? new Uint8Array(d.buffer, d.byteOffset, d.byteLength).slice()
                                    : new Uint8Array(d).slice() };
    }
    const data = new Uint8Array(chunk.byteLength);
    chunk.copyTo(data);
    this.sizes.push(data.length);
    if (chunk.type === 'key') this.keys.push(this.sizes.length);
    this.shown.push(Math.round(chunk.timestamp * this.fps / 1e6));
    this.fresh.push(data); this.freshBytes += data.length; this.bytes += data.length;
    if (this.freshBytes > ROLL) this.roll();
  }

  // the browser may keep a Blob on disk, where a long clip belongs
  roll() {
    if (this.fresh.length) this.parts.push(new Blob(this.fresh));
    this.fresh = []; this.freshBytes = 0;
  }

  get frames() { return this.sizes.length; }

  blob() {
    if (!this.frames) throw new Error('no frames were recorded');
    if (!this.config) throw new Error('the browser gave no H.264 description');
    this.roll();
    const ftyp = box('ftyp', text('isom'), u32(0x200), text('isomiso2avc1mp41'));
    // the index has the same length whatever the offsets in it say
    const at = ftyp.length + this.moov(0).length + 8;
    return new Blob([ftyp, this.moov(at), u32(this.bytes + 8), text('mdat'), ...this.parts],
                    { type: 'video/mp4' });
  }

  moov(dataAt) {
    const n = this.frames, { width: w, height: h } = this;
    const scale = this.fps * TICKS, length = n * TICKS;
    // An encoder may send frames in another order than they are shown in.
    // Frame i is decoded at i; shown[i] says when it is seen. All are shown
    // `late` frames later, so none is seen before it is decoded, and the
    // edit list takes the delay off again.
    const late = this.shown.reduce((m, s, i) => Math.max(m, i - s), 0);
    const reordered = this.shown.some((s, i) => s !== i);

    const offsets = [];
    for (let i = 0, at = dataAt; i < n; i++) {
      if (i % PER_CHUNK === 0) offsets.push(at);
      at += this.sizes[i];
    }
    const full = Math.floor(n / PER_CHUNK), rest = n % PER_CHUNK;
    const runs = [];
    if (full) runs.push(1, PER_CHUNK, 1);
    if (rest) runs.push(full + 1, rest, 1);

    const avc1 = box('avc1', zeros(6), u16(1), zeros(16), u16(w, h), u32(0x480000, 0x480000, 0), u16(1),
      zeros(32), u16(24, 0xffff), box('avcC', this.config.avcC), ...colr(this.config.colorSpace));
    const stbl = box('stbl',
      box('stsd', u32(0, 1), avc1),
      box('stts', u32(0, 1, n, TICKS)),
      ...(reordered ? [box('ctts', u32(0, n), u32s(this.shown.flatMap((s, i) => [1, (s - i + late) * TICKS])))] : []),
      box('stss', u32(0, this.keys.length), u32s(this.keys)),
      box('stsc', u32(0, runs.length / 3), u32s(runs)),
      box('stsz', u32(0, 0, n), u32s(this.sizes)),
      box('stco', u32(0, offsets.length), u32s(offsets)));
    const mdia = box('mdia',
      box('mdhd', u32(0, 0, 0, scale, length), u16(0x55c4, 0)),            // language: undetermined
      box('hdlr', u32(0, 0), text('vide'), zeros(12), text('video\0')),
      box('minf', box('vmhd', u32(1), zeros(8)),
        box('dinf', box('dref', u32(0, 1), box('url ', u32(1)))), stbl));
    const trak = box('trak',
      box('tkhd', u32(3, 0, 0, 1, 0, length), zeros(16), MATRIX, u32(w << 16, h << 16)),
      ...(late ? [box('edts', box('elst', u32(0, 1, length, late * TICKS, 0x10000)))] : []),
      mdia);
    return box('moov',
      box('mvhd', u32(0, 0, 0, scale, length, 0x10000), u16(0x100), zeros(10), MATRIX, zeros(24), u32(2)),
      trak);
  }
}
