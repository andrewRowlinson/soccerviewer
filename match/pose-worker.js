// Converts a SkillCorner body-pose file (gzip, zip or plain NDJSON) into the
// frame-indexed cache described in pose-store.js. Streaming: one line of
// JSON in memory at a time, records staged in a 4 MB buffer and written to
// OPFS through a sync access handle (worker-only, so this runs here).
// Messages out: { type: 'progress', frames, records, inBytes, inTotal },
// { type: 'done', meta } or { type: 'error', message }.
import { containerOf, decodedStream, encodeRecord, isPoseLine, POSE_FILES, REC, Q } from './pose-store.js';

self.onmessage = async e => {
  const { file, matchId } = e.data;
  const post = m => self.postMessage(m);
  let dir = null, binH = null;
  try {
    const root = await navigator.storage.getDirectory();
    dir = await (await root.getDirectoryHandle('matches', { create: true }))
      .getDirectoryHandle(matchId, { create: true });
    for (const n of POSE_FILES) await dir.removeEntry(n).catch(() => {});
    binH = await (await dir.getFileHandle('pose.bin', { create: true })).createSyncAccessHandle();
    binH.truncate(0);

    const info = await containerOf(file);
    let inBytes = 0;
    const reader = decodedStream(file, info, { onBytes: n => { inBytes = n; } })
      .pipeThrough(new TextDecoderStream()).getReader();

    const CHUNK = Math.floor((4 << 20) / REC);
    const stage = new ArrayBuffer(CHUNK * REC), dv = new DataView(stage), u8 = new Uint8Array(stage);
    let staged = 0, binOff = 0;
    const flush = () => {
      if (!staged) return;
      binH.write(u8.subarray(0, staged * REC), { at: binOff });
      binOff += staged * REC;
      staged = 0;
    };
    const idx = [];                                  // frame, first record, count: per frame with records
    const players = new Set();
    let frames = 0, records = 0, first = Infinity, last = -Infinity, prev = -Infinity, sorted = true, judged = false;
    const take = line => {
      if (!line.trim()) return;
      const f = JSON.parse(line);
      if (!judged && Array.isArray(f.player_data) && f.player_data.length) {
        judged = true;                               // the first line with players says what the file is
        if (!isPoseLine(f)) throw new Error('not a body-pose file: its players carry no joints');
      }
      const fr = f.frame;
      if (!Number.isInteger(fr)) return;
      let count = 0;
      for (const p of f.player_data || []) {
        if (!p || !p.joints || !Number.isInteger(p.player_id)) continue;
        if (!encodeRecord(dv, staged * REC, p.player_id, p.joints)) continue;
        staged++; count++;
        players.add(p.player_id);
        if (staged === CHUNK) flush();
      }
      frames++;
      if (fr < first) first = fr;
      if (fr > last) last = fr;
      if (fr <= prev) sorted = false;
      prev = fr;
      if (count) { idx.push(fr, records, count); records += count; }
    };
    let carry = '', lastPost = 0;
    for (;;) {
      const { value, done } = await reader.read();
      if (done) break;
      carry += value;
      let s = 0, nl;
      while ((nl = carry.indexOf('\n', s)) >= 0) { take(carry.slice(s, nl)); s = nl + 1; }
      carry = carry.slice(s);
      const now = performance.now();
      if (now - lastPost > 200) {
        lastPost = now;
        post({ type: 'progress', frames, records, inBytes, inTotal: info.total });
      }
    }
    if (carry.trim()) take(carry);
    flush();
    binH.flush(); binH.close(); binH = null;
    if (!frames) throw new Error('the pose file has no frames');

    // the index, by frame. The file is in frame order, so this is a copy;
    // were it not, the records stay addressed by their offsets
    const nF = idx.length / 3;
    const order = Array.from({ length: nF }, (_, i) => i);
    if (!sorted) order.sort((a, b) => idx[a * 3] - idx[b * 3]);
    const ix = new Uint32Array(idx.length);
    for (let k = 0; k < nF; k++) {
      const i = order[k];
      ix[k * 3] = idx[i * 3]; ix[k * 3 + 1] = idx[i * 3 + 1]; ix[k * 3 + 2] = idx[i * 3 + 2];
    }
    const write = async (name, bytes) => {
      const h = await (await dir.getFileHandle(name, { create: true })).createSyncAccessHandle();
      try { h.truncate(0); h.write(bytes, { at: 0 }); h.flush(); } finally { h.close(); }
    };
    await write('pose.idx', new Uint8Array(ix.buffer));
    const meta = {
      version: 1, rec: REC, q: Q, frames, indexed: nF, records, first, last,
      players: [...players].sort((a, b) => a - b),
      source: { name: file.name, size: file.size, container: info.container }, cachedAt: Date.now(),
    };
    await write('pose.json', new TextEncoder().encode(JSON.stringify(meta)));
    post({ type: 'done', meta });
  } catch (err) {
    try { if (binH) binH.close(); } catch { /* already closed */ }
    if (dir) for (const n of POSE_FILES) await dir.removeEntry(n).catch(() => {});
    post({ type: 'error', message: String(err && err.message || err) });
  }
};
