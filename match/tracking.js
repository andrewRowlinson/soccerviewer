// Tracked positions in windows. The render loop never queries DuckDB: it
// reads a resident window of WINDOW_FRAMES timeline frames (positions,
// velocities, detection flags, the feed's own ball carrier, the broadcast
// frame corners, clock and period), and the next window is fetched ahead
// of the playhead. Each window is one query on the one connection, since
// concurrent queries on DuckDB-WASM deadlock.
//
// Coordinates come out as the common format gives them: pitch metres,
// origin at the centre spot (pitch.js maps them to the world).
export const WINDOW_FRAMES = 300;
export const PREFETCH_AT = 50;

// createTracking({conn, N, NSLOTS, slotByPid, FPS, onBusy}) -> tracking
//   tracking.load(start)   fetch a window and make it the current one
//   tracking.ensure(frame) true when the frame's window is resident
//                          (otherwise a fetch is in flight; onBusy(true) was
//                          called, onBusy(false) follows when it lands)
//   tracking.win           the current window
//   tracking.at(i, slot)   {x, y, vx, vy} of a slot at window index i
//   tracking.query(sql)    a read of the tables of its own (the sightings
//                          gaze.js reads back on a seek), queued behind the
//                          window fetches: one query at a time
export function createTracking({ conn, N, NSLOTS, slotByPid, FPS, onBusy }) {
  // velocity is a SQL window function
  const windowSQL = (a, b) => `
    WITH v AS (
      SELECT seq, frame_id, time_s, period, player_id, x, y, z,
             CAST(detected AS TINYINT) AS det,
             CAST(has_ball AS TINYINT) AS hb,
             -- broadcast frame corners: on the ball row only, null elsewhere
             cam_tlx, cam_tly, cam_trx, cam_try, cam_brx, cam_bry, cam_blx, cam_bly,
             (x - LAG(x, 2) OVER w) * ${FPS} / 2 AS vx,
             (y - LAG(y, 2) OVER w) * ${FPS} / 2 AS vy
      FROM 'frames.parquet'
      WHERE seq BETWEEN ${a - 4} AND ${b}
      WINDOW w AS (PARTITION BY player_id ORDER BY seq)
    ),
    s AS (
      SELECT seq, frame_id, time_s, period, player_id, x, y, z, det, hb,
             cam_tlx, cam_tly, cam_trx, cam_try, cam_brx, cam_bry, cam_blx, cam_bly,
             AVG(vx) OVER s AS vx, AVG(vy) OVER s AS vy
      FROM v
      WINDOW s AS (PARTITION BY player_id ORDER BY seq ROWS BETWEEN 2 PRECEDING AND 2 FOLLOWING)
    ),
    -- ball position per frame, to face players at it while they are near-still
    ball AS (SELECT seq, x AS bx, y AS by FROM s WHERE player_id = 0),
    -- facing estimate. Blend ball-facing -> velocity-facing over a speed band;
    -- a hard switch snaps stationary players around. Unit vectors first, or a
    -- distant ball outvotes the velocity term.
    f AS (
      SELECT s.*, b.bx, b.by,
             sqrt(s.vx * s.vx + s.vy * s.vy) AS sp,
             sqrt(pow(b.bx - s.x, 2) + pow(b.by - s.y, 2)) AS bl
      FROM s LEFT JOIN ball b USING (seq)
    ),
    d AS (
      SELECT *, least(greatest((sp - 0.4) / 0.8, 0), 1) AS mix FROM f
    )
    SELECT d.seq, d.frame_id, d.time_s, d.period, d.player_id,
           d.x, d.y, d.z, d.det, d.hb, d.vx, d.vy,
           d.cam_tlx, d.cam_tly, d.cam_trx, d.cam_try,
           d.cam_brx, d.cam_bry, d.cam_blx, d.cam_bly,
           -- provider orientation wins when it exists; downstream cannot tell
           -- which it got, which is the point
           COALESCE(o.yaw, CASE
             WHEN d.player_id = 0 OR d.bl IS NULL OR d.bl < 1e-6 THEN NULL
             -- world dir = (px, -py): provider +y maps to world -z
             ELSE atan2(
               (d.bx - d.x) / d.bl * (1 - d.mix)
                 + CASE WHEN d.sp < 1e-6 THEN 0 ELSE d.vx / d.sp * d.mix END,
              -((d.by - d.y) / d.bl * (1 - d.mix)
                 + CASE WHEN d.sp < 1e-6 THEN 0 ELSE d.vy / d.sp * d.mix END))
           END) AS yaw
    FROM d LEFT JOIN orientation o
      ON o.frame_id = d.frame_id AND o.player_id = d.player_id
    WHERE d.seq >= ${a}
    ORDER BY d.seq`;

  // one query at a time: concurrent queries on a single DuckDB-WASM
  // connection deadlock, so the window fetches and any other read of the
  // tables while the match plays go through one chain
  let chain = Promise.resolve();
  function serial(fn) {
    const p = chain.then(fn);
    chain = p.then(() => {}, () => {});
    return p;
  }
  const query = sql => serial(() => conn.query(sql));
  async function fetchWindow(start) {
    const end = Math.min(start + WINDOW_FRAMES - 1, N - 1);
    const nf = end - start + 1;
    const tbl = await query(windowSQL(start, end));
    const pos = new Float32Array(nf * NSLOTS * 2).fill(NaN);
    const vel = new Float32Array(nf * NSLOTS * 2);
    const det = new Uint8Array(nf * NSLOTS);
    const zarr = new Float32Array(nf);
    const clockS = new Float32Array(nf), periodA = new Uint8Array(nf);
    const frameIds = new Int32Array(nf);
    // feed's own carrier, one slot per frame (-1 = none); has_ball is true
    // on at most one row per frame
    const carrier = new Int16Array(nf).fill(-1);
    // broadcast frame corners, 8 floats per frame in TL,TR,BR,BL order;
    // NaN = no camera solve for that frame (~11% of them)
    const cam = new Float32Array(nf * 8).fill(NaN);
    const fidC = tbl.getChild('frame_id').toArray();
    const seqC = tbl.getChild('seq').toArray(), pidC = tbl.getChild('player_id').toArray();
    const xC = tbl.getChild('x').toArray(), yC = tbl.getChild('y').toArray(),
          zC = tbl.getChild('z').toArray(), dC = tbl.getChild('det').toArray(),
          vxC = tbl.getChild('vx').toArray(), vyC = tbl.getChild('vy').toArray(),
          tC = tbl.getChild('time_s').toArray(), pC = tbl.getChild('period').toArray(),
          hbC = tbl.getChild('hb')?.toArray();
    const camC = ['cam_tlx', 'cam_tly', 'cam_trx', 'cam_try',
                  'cam_brx', 'cam_bry', 'cam_blx', 'cam_bly']
      .map(n => tbl.getChild(n)?.toArray());
    for (let i = 0; i < seqC.length; i++) {
      const rel = seqC[i] - start;
      clockS[rel] = tC[i]; periodA[rel] = pC[i]; frameIds[rel] = fidC[i];
      const slot = slotByPid.get(pidC[i]);
      if (slot === undefined) continue;
      const o = (rel * NSLOTS + slot) * 2;
      pos[o] = xC[i]; pos[o + 1] = yC[i];
      vel[o] = vxC[i] || 0; vel[o + 1] = vyC[i] || 0;
      det[rel * NSLOTS + slot] = dC[i];
      if (hbC && hbC[i]) carrier[rel] = slot;
      if (slot === 0) {
        zarr[rel] = zC[i];
        // frame corners ride the ball row
        for (let c = 0; c < 8; c++)
          if (camC[c]) cam[rel * 8 + c] = camC[c][i];
      }
    }
    return { start, end, pos, vel, det, carrier, cam, ballZ: zarr, clockS,
             period: periodA, frameIds };
  }

  // synchronous window bookkeeping: the render loop never awaits; at most one
  // query is in flight, and frames without data render the last state
  let win = null, nextWin = null, fetching = false;
  function ensure(frame) {
    const f = Math.floor(frame);
    if (win && f >= win.start && f <= win.end) {
      if (!fetching && !nextWin && win.end < N - 1 && f > win.end - PREFETCH_AT) {
        fetching = true;
        fetchWindow(win.end + 1).then(w => { nextWin = w; fetching = false; });
      }
      return true;
    }
    if (nextWin && f >= nextWin.start && f <= nextWin.end) {
      win = nextWin; nextWin = null;
      return true;
    }
    if (!fetching) {
      fetching = true; onBusy(true);
      fetchWindow(f).then(w => {
        win = w; nextWin = null; fetching = false; onBusy(false);
      });
    }
    return false;
  }
  async function load(start) {
    win = await fetchWindow(start);
    return win;
  }
  const at = (i, slot) => {
    const o = (i * NSLOTS + slot) * 2;
    return { x: win.pos[o], y: win.pos[o + 1], vx: win.vel[o], vy: win.vel[o + 1] };
  };
  return { load, ensure, at, query, get win() { return win; } };
}
