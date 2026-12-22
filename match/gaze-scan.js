// The sight model (gaze.js) checked against the match's passes. For every
// pass to a teammate: how long before the kick the passer last had the
// receiver in view (the edge of vision or better) and in clear sight, read
// from the tracking table and the pose cache as gaze.js's lookback reads
// them, with the same head frame, zones, occlusion and fixation rule. A
// pass proves awareness, not sight (a back-pass goes on memory and a
// shout), so this is a check on the bands, not a fit: with the passer's
// head in the data over the five seconds before the kick, the share of
// passes whose receiver had been within each angle of the held axis is the
// figure to watch across matches and pose sources. From the match page's
// console, with a player picked or not:
//   await __viewer.scanPasses()                  // the summary, the worst passes, and the rows back
//   await __viewer.scanPasses({ look: 10, worst: 40, pose5: 0.9 })
// Options: look, seconds read back before each kick (15); worst, how many
// of the longest-unseen receivers to table (25); pose5, the share of the
// last five seconds the passer's head must be in the data for a pass to be
// judged (0.8). The kick is the last jump in the ball's speed before the
// possession ends, which lands a second or so before the event's own end
// frame; the receiver is the next possession within five seconds.
import * as THREE from 'three';
import { headFrame, zoneOf, occluded, seenAxis, newFrame, PERI_DEG, FIX_F } from './gaze.js';
import { JOINTS, POSE_PER_TRACKING } from './pose-store.js';

const JI = Object.fromEntries(JOINTS.map((n, i) => [n, i]));
const DEG = 180 / Math.PI;
const TARGET_H = 1.2;                                     // m, where a player is looked at (gaze.js): his chest

export async function scanPasses({ conn, driver, pitch, FPS = 10 }, { look = 15, worst = 25, pose5 = 0.8 } = {}) {
  const { toWorld } = pitch;
  const q = async sql => (await conn.query(sql)).toArray().map(r => {
    const o = r.toJSON(); for (const k in o) if (typeof o[k] === 'bigint') o[k] = Number(o[k]); return o; });
  const passes = await q(`SELECT event_no, frame_end AS fe, period, clock_s, player_id AS pid, team_id
                          FROM 'events.parquet' WHERE kind = 'possession' AND end_type = 'pass' ORDER BY frame_end`);
  const poss = await q(`SELECT frame_start AS fs, player_id AS pid, team_id FROM 'events.parquet'
                        WHERE kind = 'possession' ORDER BY frame_start`);
  const who = Object.fromEntries((await q(`SELECT player_id, number, name, role FROM 'players.parquet'`))
    .map(p => [p.player_id, `#${p.number} ${p.name}${p.role ? ' ' + p.role : ''}`]));
  const L = {};
  for (const k of ['nose', 'lEar', 'rEar', 'lEye', 'rEye', 'midHip']) L[k] = new THREE.Vector3();
  const fr = newFrame(), tgt = new THREE.Vector3(), axis = new THREE.Vector3(), dir = new THREE.Vector3();
  const clock = s => `${Math.floor(s / 60)}:${String(Math.floor(s % 60)).padStart(2, '0')}`;
  const rows = [];
  for (const p of passes) {
    // the receiver: the next possession within five seconds, by someone else
    const nx = poss.find(o => o.fs >= p.fe - 2 && o.fs <= p.fe + 5 * FPS && o.pid !== p.pid);
    if (!nx || nx.team_id !== p.team_id) continue;       // nobody took it, or the other side did
    // the kick: the last jump in the ball's speed before the possession ends
    const ball = await q(`SELECT seq, x, y FROM 'frames.parquet' WHERE player_id = 0
                          AND seq BETWEEN ${p.fe - 15} AND ${p.fe + 3} ORDER BY seq`);
    let kick = null, prev = 0, bestJump = 0, bestAt = p.fe;
    for (let i = 1; i < ball.length; i++) {
      const s = Math.hypot(ball[i].x - ball[i - 1].x, ball[i].y - ball[i - 1].y) * FPS, jump = s - prev;
      if (s >= 4 && jump >= 2.5) kick = ball[i - 1].seq;
      if (s >= 4 && jump > bestJump) { bestJump = jump; bestAt = ball[i - 1].seq; }
      prev = s;
    }
    if (kick === null) kick = bestAt;
    // the window before it, as the lookback reads it
    const a = kick - look * FPS;
    const tbl = await q(`SELECT seq, frame_id, player_id, x, y FROM 'frames.parquet'
                         WHERE seq BETWEEN ${a} AND ${kick} AND player_id <> 0 ORDER BY seq`);
    const by = new Map();
    for (const o of tbl) {
      if (!by.has(o.seq)) by.set(o.seq, { fid: o.frame_id, pos: new Map() });
      const w = toWorld(o.x, o.y);
      by.get(o.seq).pos.set(o.player_id, { x: w.x, z: w.z });
    }
    const seqs = [...by.keys()].sort((x, y) => x - y);
    if (!seqs.length) continue;
    const fids = seqs.map(s => by.get(s).fid);
    const pw = await driver.src.window(Math.floor(Math.min(...fids) * POSE_PER_TRACKING) - 1,
                                       Math.ceil(Math.max(...fids) * POSE_PER_TRACKING) + 1);
    // walked back from the kick to the first cut; a sighting is FIX_F + 1
    // samples running in the zone (pairs, with FIX_F one frame), and a
    // sample with no head or no position breaks the run
    let was2 = 0, was3 = 0, lastView = null, lastClear = null;
    let n5 = 0, posed5 = 0, zoneNow = null, dist = null, nearest = Infinity, span = 0;
    for (let k = seqs.length - 1; k >= 0; k--) {
      const s = seqs[k], o = by.get(s);
      if (k < seqs.length - 1 && by.get(seqs[k + 1]).fid - o.fid > 15) break;    // a cut: before it is another time
      span++;
      const rp = o.pos.get(p.pid), tp = o.pos.get(nx.pid);
      if (!rp || !tp) { was2 = was3 = 0; continue; }
      const in5 = kick - s < 5 * FPS;
      if (in5) n5++;
      const pp = o.fid * POSE_PER_TRACKING;
      const j = pw.get(Math.round(pp))?.get(p.pid) ?? pw.get(Math.floor(pp))?.get(p.pid) ?? pw.get(Math.ceil(pp))?.get(p.pid);
      if (!j) { was2 = was3 = 0; continue; }
      for (const key in L) L[key].set(j[JI[key] * 3], j[JI[key] * 3 + 1], j[JI[key] * 3 + 2]);
      if (!headFrame(L, fr)) { was2 = was3 = 0; continue; }
      if (in5) posed5++;
      if (!isNaN(L.midHip.x)) { fr.eye.x += rp.x - L.midHip.x; fr.eye.z += rp.z - L.midHip.z; }   // the eye over the tracked spot
      tgt.set(tp.x, TARGET_H, tp.z);
      let z = zoneOf(fr, tgt).zone;
      if (z === 2 && occluded(fr.eye, tp, o.pos.values())) z = 1;
      if (zoneNow === null) { zoneNow = z; dist = Math.hypot(tp.x - rp.x, tp.z - rp.z); }
      if (in5) {
        dir.subVectors(tgt, fr.eye).normalize();
        nearest = Math.min(nearest, Math.acos(THREE.MathUtils.clamp(dir.dot(seenAxis(fr.fwd, axis)), -1, 1)) * DEG);
      }
      const in2 = z >= 1 ? 1 : 0, in3 = z === 2 ? 1 : 0;
      if (in2 && was2 && lastView === null) lastView = seqs[k + 1];
      if (in3 && was3 && lastClear === null) lastClear = seqs[k + 1];
      was2 = in2; was3 = in3;
      if (lastView !== null && lastClear !== null) break;
    }
    rows.push({ event: p.event_no, period: p.period, clock: clock(p.clock_s), kick,
                passer: who[p.pid], receiver: who[nx.pid], dist_m: dist == null ? null : +dist.toFixed(1),
                zone_now: zoneNow, nearest_5s: isFinite(nearest) ? Math.round(nearest) : null,
                posed_5s: n5 ? +(posed5 / n5).toFixed(2) : 0, span_s: span / FPS,
                view_s: lastView === null ? null : (kick - lastView) / FPS,
                clear_s: lastClear === null ? null : (kick - lastClear) / FPS });
  }
  // the summary: only the passes with the passer's head in the data are judged
  const judged = rows.filter(r => r.posed_5s >= pose5 && r.span_s >= 5);
  const bucket = r => r.view_s === null ? 'not in ' + look + ' s' : r.view_s <= FIX_F / FPS ? 'now'
    : r.view_s < 1 ? 'under 1 s' : r.view_s < 3 ? '1–3 s' : r.view_s < 8 ? '3–8 s' : '8 s and more';
  const hist = {};
  for (const r of judged) hist[bucket(r)] = (hist[bucket(r)] || 0) + 1;
  const within = lim => judged.filter(r => r.nearest_5s !== null && r.nearest_5s <= lim).length;
  const pct = n => `${n} (${Math.round(100 * n / Math.max(1, judged.length))}%)`;
  console.log(`[scan] ${rows.length} passes to a teammate, ${judged.length} judged (the passer's head in the data for ${pose5 * 100}% of the 5 s before the kick, no cut inside them)`);
  console.log(`[scan] the receiver last in view, within ${PERI_DEG}° of the held axis, before the kick:`, hist);
  console.log('[scan] the receiver within N° of the held axis at some point in the last 5 s:',
    Object.fromEntries([45, 60, 75, 90, 120].map(l => [l + '°', pct(within(l))])));
  console.table(judged.filter(r => r.view_s === null || r.view_s >= 3)
    .sort((x, y) => (y.view_s ?? Infinity) - (x.view_s ?? Infinity)).slice(0, worst));
  return { rows, judged, hist };
}
