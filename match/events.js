// What each player does at each event. Read once when the page loads, from
// the common format's events.parquet and frames.parquet in DuckDB (README,
// "The common format"), and handed to the render loop as a schedule keyed
// by player slot: who throws in when and from
// where, which action clip plays at which frame (the timing windows attach
// in clips.js once the clip durations are known), who is on the ball when,
// the ghost touches, the keeper fumbles, the challenges and their victims,
// and the scored balls that must be flown into the net. moments.js builds
// the moments menu and the running score from the same rows.
//
// Positions are pitch metres as the common format gives them; the few that
// the render loop needs ready-made (throw-in spots, ghost-touch stands,
// goal-glue anchors) are converted to the world here, through pitch.js.
import { MathUtils } from 'three';
import { ACTION_CLIPS } from './clips.js';
import { listMoments, recoverGoalsFromScoreline } from './moments.js';

// the schedule, empty: what a match without an events file plays from
export function emptyEvents() {
  return {
    throwsBySlot: new Map(),   // slot -> [{seq, x, z}] snap spot on the touchline
    actionsBySlot: new Map(),  // slot -> sorted [{seq, key, release, fx, fz, ...}]
    possessionSpans: [],       // sorted [{a, b, slot}] — who is on the ball when
    spansBySlot: new Map(),    // slot -> his own spans (filled after the merge)
    carryBySlot: new Map(),    // slot -> sorted [{a, b}] — running with the ball
    holdBySlot: new Map(),     // slot -> sorted [{a, b}] — a keeper with the ball in his hands
    ghostBySlot: new Map(),    // slot -> sorted [{a,b,pre,post,x,z}] — events-vs-track ghost touches
    goalGlues: [],             // sorted [{from,to,...}] — carry scored balls over the line
    moments: { goal: [], shot: [], corner: [], fk: [] },   // the moments menu
    scoreSteps: [],            // the score as it stood, [{seq, h, a}]
  };
}

// loadEvents({conn, match, roster, slotByPid, pitch, FPS, dlog, teamTag})
// -> the schedule above, filled. The events are optional: whatever stage
// fails, the stages before it stand and the viewer plays on.
export async function loadEvents({ conn, match, roster, slotByPid, pitch, FPS, dlog, teamTag }) {
  const out = emptyEvents();
  const ctx = { conn, match, roster, slotByPid, FPS, dlog, teamTag,
                SCALE: pitch.SCALE, HALF_L: pitch.HALF_L };
  try {
    await alignThrowIns(ctx, out);
    const { gkCatches, movingCount, nGhosts, nTurns } = await mapPossessions(ctx, out);
    await keeperFumbles(ctx, out, gkCatches);
    await mapChallenges(ctx, out);
    out.moments = await listMoments(ctx);
    out.scoreSteps = await recoverGoalsFromScoreline(ctx, out.moments);
    const { moments } = out;
    dlog(`[events] moments: ${moments.goal.length} goals, `
      + `${moments.shot.length} shots, ${moments.corner.length} corners, `
      + `${moments.fk.length} free kicks`
      + ` (${moments.fk.filter(m => m.label.startsWith('★')).length} delivered deep)`);
    await glueGoals(ctx, out);
    mergeSpans(out);
    const { actionsBySlot, possessionSpans, ghostBySlot } = out;
    const nActions = [...actionsBySlot.values()].reduce((n, a) => n + a.length, 0);
    dlog('[events]', nActions,
                'possession actions mapped over', possessionSpans.length, 'possessions');
    if (nTurns) dlog('[events]', nTurns, 'standing-carrier turns'
      + ' (ballcontrol/idle, angle from ball-in vs ball-out)');
    if (nGhosts) {
      dlog('[events]', nGhosts, 'ghost touches: the events feed'
        + ' names a player the tracked ball never visited — he runs over, plays'
        + ' it there, runs back (raw shows both feeds verbatim)');
      // match clock (as the HUD and moments dropdown show it) + name, so a
      // suspect moment can be pinned on or cleared of ghost involvement
      for (const [slot, arr] of ghostBySlot)
        for (const g of arr)
          dlog(`[events]   ghost ${g.mm}`
            + ` ${roster[slot - 1]?.name ?? '?'} (seq ${g.a}-${g.b},`
            + ` legs ${g.pre}f/${g.post}f)`);
    }
    dlog(`[events] ${movingCount} of them at pace `
      + `(>${tierSpeeds.walk} m/s) on a walk/sprint clip — these used to play nothing`);
  } catch (e) { console.warn('dynamic events unavailable:', e); }
  return out;
}

// ---------- shared helpers ----------
// the match clock of an event, m:ss, as the HUD and the moments menu show it
const clockText = s => `${Math.floor(s / 60)}:${String(s % 60).padStart(2, '0')}`;
// pitch dx/dy -> world facing dir; under ~0.3 m of ball travel the
// direction is optical noise, not a kick
const wdir = (dx, dy) => {
  const l = Math.hypot(dx, dy);
  return l > 0.3 ? { x: dx / l, z: -dy / l } : null;
};
// Speed tier for the moving action clips. Boundaries sit between the clips'
// measured ground speeds (idle ~0, walk 3.8–4.6 m/s, sprint 4.8–5.8 m/s)
// with a gap either side, so an event must be clearly at pace to leave the
// standing clip. Decided from the tracked speed at the event frame, not the
// render loop's live EMA: the clip choice fixes the pre/post timing window,
// which must be stable under scrubbing.
// Keys without moving variants (keepers, set pieces) pass straight through.
const tierSpeeds = { walk: 2.5, sprint: 5.5 };
const variant = (key, speed) => {
  const s = Number(speed);
  if (!(s > tierSpeeds.walk)) return key;
  const t = s > tierSpeeds.sprint ? 'sprint' : 'walk';
  return ACTION_CLIPS[`${key}_${t}`] ? `${key}_${t}` : key;
};
// the possession starts that are a first touch (a keep or an unknown is not)
const RECEPTIONS = new Set(['reception', 'interception', 'recovery']);

// ---------- throw-ins ----------
// event -> animation alignment: throw-in restarts from the events table,
// joined to the frame axis in SQL (frame_start -> nearest seq)
async function alignThrowIns({ conn, match, roster, slotByPid, SCALE, FPS, dlog }, { throwsBySlot }) {
  // Forward ASOF match (>=): the frames just before a restart are dead time
  // (ball untracked, compressed out of the seq axis), so matching backward
  // lands where the ball went out, seconds earlier and far from the thrower.
  const r = await conn.query(`
    SELECT e.player_id, e.restart_before_against AS against, f.seq
    FROM (SELECT event_no, frame_start, player_id, restart_before_against
          FROM 'events.parquet'
          WHERE kind = 'possession' AND restart_before = 'throw_in') e
    ASOF JOIN (SELECT DISTINCT frame_id, seq FROM 'frames.parquet') f
      ON f.frame_id >= e.frame_start
    ORDER BY f.seq, e.event_no`);
  const rows = r.toArray().map(x => x.toJSON())
    .map(o => ({ seq: Number(o.seq), pid: Number(o.player_id), against: o.against === true }))
    .filter(o => slotByPid.get(o.pid) !== undefined);

  // the event's player is often the receiver (possession = ball at feet);
  // the thrower is the same-team player nearest the touchline crossing at
  // the restart — or the other side's when the first possession after the
  // throw is an interception (throw_in_against)
  const teamByPid = new Map(roster.map(p => [p.player_id, p.team_id]));
  const teamIds = [...new Set(teamByPid.values())];
  // The event frame can be a second or more after the actual release (the
  // ball is then already metres downfield), so look back for the release:
  // the first frame where the ball is moving fast and still near the thrower
  const RELEASE_LOOKBACK = 40;
  const ranges = [...new Set(rows.map(o => o.seq))]
    .map(s => `seq BETWEEN ${s - RELEASE_LOOKBACK} AND ${s + 10}`).join(' OR ') || 'FALSE';   // no throw-ins (a clip of a match): no rows
  const pq = await conn.query(`
    SELECT seq, frame_id, player_id, x, y FROM 'frames.parquet'
    WHERE ${ranges}`);
  const posBySeq = new Map(), ballAtSeq = new Map();
  for (const row of pq.toArray().map(x => x.toJSON())) {
    const sq = Number(row.seq), pid = Number(row.player_id);
    if (pid === 0) { ballAtSeq.set(sq, { x: row.x, y: row.y, frame: Number(row.frame_id) }); continue; }
    if (!posBySeq.has(sq)) posBySeq.set(sq, []);
    posBySeq.get(sq).push({ pid, x: row.x, y: row.y });
  }

  // Anchor on the player, not the ball: restart positions carry metres of
  // extrapolation error. The snap spot is the thrower's x, clamped onto the
  // touchline.
  const halfW = match.pitch_width / 2;   // the touchline, in pitch metres (not the world's HALF_W)
  for (const o of rows) {
    const b0 = ballAtSeq.get(o.seq);
    if (!b0) continue;
    const side = Math.sign(b0.y) || 1;
    const own = teamByPid.get(o.pid);
    const team = o.against ? teamIds.find(t => t !== own) : own;
    let thrower = null, best = Infinity;
    for (const c of posBySeq.get(o.seq) || []) {
      if (teamByPid.get(c.pid) !== team) continue;
      if (Math.sign(c.y) !== side) continue;               // wrong half of the pitch
      // distance to the line dominates; ball x breaks ties between teammates
      const score = Math.abs(side * halfW - c.y) * 2 + Math.abs(c.x - b0.x) * 0.3;
      if (score < best) { best = score; thrower = c; }
    }
    // nobody within ~6 m of the line -> data too shaky, skip reconstruction
    if (!thrower || Math.abs(side * halfW - thrower.y) > 6) continue;
    const slot = slotByPid.get(thrower.pid);
    if (slot === undefined) continue;
    let seq = o.seq, at = thrower;
    for (let sq = o.seq - RELEASE_LOOKBACK + 1; sq <= o.seq; sq++) {
      const b = ballAtSeq.get(sq), bp = ballAtSeq.get(sq - 1);
      const p = (posBySeq.get(sq) || []).find(c => c.pid === thrower.pid);
      if (!b || !bp || !p || b.frame !== bp.frame + 1) continue;  // no cut between
      const v = Math.hypot(b.x - bp.x, b.y - bp.y) * FPS;
      if (v > 4 && Math.hypot(b.x - p.x, b.y - p.y) < 4) { seq = sq; at = p; break; }
    }
    if (!throwsBySlot.has(slot)) throwsBySlot.set(slot, []);
    // 0.45 m outside the line: both feet must be on or behind it, and a spot
    // exactly on the line leaves the front foot inside
    const spot = { x: at.x * SCALE, z: -side * (halfW * SCALE + 0.45) };
    // face where the ball goes (ball ~0.8 s after release), else infield
    let yaw = Math.atan2(0, side);
    for (let sq = seq + 8; sq > seq; sq--) {
      const b = ballAtSeq.get(sq);
      if (!b) continue;
      const dx = b.x * SCALE - spot.x, dz = -b.y * SCALE - spot.z;
      if (Math.hypot(dx, dz) > 2) yaw = Math.atan2(dx, dz);
      break;
    }
    // fid: the tracking frame at the release, for the pose driver to read
    // the thrower's own hands there (it refines seq into seqR: see pose.js)
    throwsBySlot.get(slot).push({ slot, seq, fid: ballAtSeq.get(seq).frame, x: spot.x, z: spot.z, yaw });
  }
  dlog('[events]', [...throwsBySlot.values()].flat().length,
              'throw-ins aligned & snapped to the touchline');
}

// ---------- possession events -> pass / shot / first-touch / keeper actions ----------
// Both frame anchors ASOF-joined to the seq axis, plus ball rows around each
// anchor (release direction, incoming direction, ball height at the touch).
// Timing windows attach after clips.glb loads — they need clip durations.
// Returns the keeper receptions (checked for spills by keeperFumbles) and
// the counts the load-time narration prints.
async function mapPossessions({ conn, roster, slotByPid, SCALE, FPS, dlog },
                              { possessionSpans, ghostBySlot, carryBySlot, holdBySlot, actionsBySlot }) {
  const gkSlots = new Set(roster.filter(p => p.gk).map(p => slotByPid.get(p.player_id)));
  const pr = await conn.query(`
    WITH fr AS (SELECT DISTINCT frame_id, seq FROM 'frames.parquet'),
         b  AS (SELECT seq, x, y, z FROM 'frames.parquet' WHERE player_id = 0),
         -- flight apex in the 1.5 s after each frame: the feed's high_pass
         -- flag is unreliable (true on 12 m taps, empty on 60 m punts), so
         -- a lofted ball is detected from the tracked height itself
         bapex AS (SELECT seq, max(z) OVER (ORDER BY seq
                     ROWS BETWEEN 1 FOLLOWING AND 15 FOLLOWING) AS apex FROM b),
         -- approach speed at each anchor, for the moving-clip tier. Backward
         -- 3-frame difference, not centred: what decides whether a kick is a
         -- RUNNING kick is the pace the player carried INTO it, and a centred
         -- window smears in the deceleration that follows the touch.
         sp AS (
           SELECT seq, player_id,
                  sqrt(pow((x - LAG(x, 3) OVER w) * ${FPS} / 3, 2)
                     + pow((y - LAG(y, 3) OVER w) * ${FPS} / 3, 2)) AS s
           FROM 'frames.parquet' WHERE player_id != 0
           WINDOW w AS (PARTITION BY player_id ORDER BY seq)),
         ev AS (
           SELECT event_no, player_id, frame_start, frame_end, end_type, start_type,
                  header, high, one_touch, hand, carry, clock_s
           FROM 'events.parquet'
           WHERE kind = 'possession')
    SELECT e.player_id, e.end_type, e.start_type, e.header, e.high,
           e.one_touch, e.hand, e.carry, e.clock_s, e.frame_start, e.frame_end,
           s.frame_id AS fid_start, t.frame_id AS fid_end,
           s.seq AS seq_start, t.seq AS seq_end,
           bs.z AS bz_start, br.z AS bz_end,
           br.x AS rx0, br.y AS ry0, br2.x AS rx1, br2.y AS ry1,
           bi.x AS ix0, bi.y AS iy0, bi2.x AS ix1, bi2.y AS iy1,
           ps.s AS sp_start, pe.s AS sp_end, pm.s AS sp_mid,
           mp.x AS mpx, mp.y AS mpy,
           ba.apex AS apex
    FROM ev e
    ASOF JOIN fr s ON s.frame_id >= e.frame_start
    ASOF JOIN fr t ON t.frame_id >= e.frame_end
    LEFT JOIN (SELECT seq, player_id, x, y FROM 'frames.parquet'
               WHERE player_id != 0) mp
      ON mp.seq = t.seq AND mp.player_id = e.player_id
    LEFT JOIN b bs  ON bs.seq  = s.seq
    LEFT JOIN b br  ON br.seq  = t.seq
    LEFT JOIN b br2 ON br2.seq = t.seq + 3
    LEFT JOIN b bi  ON bi.seq  = s.seq - 3
    LEFT JOIN b bi2 ON bi2.seq = s.seq
    LEFT JOIN bapex ba ON ba.seq = t.seq
    LEFT JOIN sp ps ON ps.seq = s.seq AND ps.player_id = e.player_id
    LEFT JOIN sp pe ON pe.seq = t.seq AND pe.player_id = e.player_id
    LEFT JOIN sp pm ON pm.seq = s.seq + 6 AND pm.player_id = e.player_id
    ORDER BY s.seq, e.event_no`);
  let movingCount = 0, nGhosts = 0, nTurns = 0;
  const lastTouchBySlot = new Map();   // per slot: end seq of his previous possession
  const gkCatches = [];            // keeper receptions, checked for spills below
  for (const raw of pr.toArray().map(x => x.toJSON())) {
    const slot = slotByPid.get(Number(raw.player_id));
    if (slot === undefined) continue;
    const seqS = Number(raw.seq_start), seqE = Number(raw.seq_end);
    possessionSpans.push({ a: seqS, b: Math.max(seqS, seqE), slot });
    const prevTouchEnd = lastTouchBySlot.get(slot) ?? -1e9;
    lastTouchBySlot.set(slot, Math.max(seqS, seqE));
    // ---- ghost touches: events say he plays the ball, the track disagrees ----
    // In camera-blind stretches the events model still logs the possession
    // (usually fully_extrapolated, its ends unmatched to the ball) while the
    // tracking model's ball guess sits many metres away — rendering both
    // verbatim mimes a kick at empty grass. Trust the event: the named
    // player RUNS to the tracked ball, plays his touch there, and runs
    // back. Legs are sized to a run (~6 m/s) so nobody teleports; raw mode
    // keeps both feeds verbatim.
    if (raw.mpx != null && raw.rx0 != null) {
      const gd = Math.hypot(Number(raw.rx0) - Number(raw.mpx),
                            Number(raw.ry0) - Number(raw.mpy));
      if (gd > 6) {
        const bwx = Number(raw.rx0) * SCALE, bwz = -Number(raw.ry0) * SCALE;
        const pwx = Number(raw.mpx) * SCALE, pwz = -Number(raw.mpy) * SCALE;
        const l = Math.hypot(pwx - bwx, pwz - bwz) || 1;
        // the run OUT has a deadline — he must reach the ball before the
        // kick — so it paces at ~6 m/s average. The run BACK has none:
        // nothing awaits him there but his own idle track, and sprinting
        // home at 7.5 m/s after a routine clearance reads wrong (Andy).
        // The return is a jog: ~3.5 m/s average, trapezoid cruise ~4.3.
        const legIn  = Math.round(Math.min(60, Math.max(12, gd / 6 * FPS)));
        const legOut = Math.round(Math.min(85, Math.max(15, gd / 3.5 * FPS)));
        if (!ghostBySlot.has(slot)) ghostBySlot.set(slot, []);
        ghostBySlot.get(slot).push({
          a: seqS, b: Math.max(seqS, seqE), pre: legIn, post: legOut,
          mm: clockText(Number(raw.clock_s)),
          // stand a boot's length on his own side of the ball
          x: bwx + (pwx - bwx) / l * 0.35,
          z: bwz + (pwz - bwz) / l * 0.35 });
        nGhosts++;
      }
    }
    if (raw.carry && seqE > seqS) {
      if (!carryBySlot.has(slot)) carryBySlot.set(slot, []);
      carryBySlot.get(slot).push({ a: seqS, b: seqE });
    }
    // a keeper's handled possession: from the catch (the catch one-shot
    // runs first and wins while it plays) to the release, he holds or carries
    // the ball in his hands (animate.js) and the ball rides in the gloves
    // (ball.js) — not the empty-handed ladder with the ball on a leash
    if (raw.hand && gkSlots.has(slot) && seqE > seqS + 1) {
      if (!holdBySlot.has(slot)) holdBySlot.set(slot, []);
      holdBySlot.get(slot).push({ a: seqS + 1, b: seqE });
    }
    const push = a => {
      if (!actionsBySlot.has(slot)) actionsBySlot.set(slot, []);
      actionsBySlot.get(slot).push(a);
    };
    // release: the ball leaves the player at frame_end. An ASOF anchor that
    // drifted >2 s fell in compressed dead time — skip it.
    let relAct = null;      // the pushed release act — a scheduled turn may retier it
    if (Number(raw.fid_end) - Number(raw.frame_end) <= 20) {
      let key = null;
      if (raw.hand) key = 'gkthrow';
      // high balls get the leap; sub-head-height contact stays a standing
      // header (each player in an aerial duel has its own possession event)
      else if (raw.header)
        key = (Number(raw.bz_end) || 0) > 1.9 ? 'header_jump' : 'header';
      else if (raw.end_type === 'shot') {
        // same apex test as lofted passes: a driven strike tops out around
        // the bar (~2.4 m); a chip, lob, or skied effort arcs well above it
        key = Number(raw.apex) > 3 ? 'shot_loft' : 'shot';
        if (key === 'shot_loft')
          // match clock (as the moments dropdown shows), not the
          // dead-time-compressed timeline clock
          dlog(`[events] lofted shot ${clockText(Number(raw.clock_s))} `
            + `${roster[slot - 1]?.name ?? ''} (apex ${Number(raw.apex).toFixed(1)} m)`);
      }
      else if (raw.end_type === 'clearance' || raw.high) key = 'highpass';
      // lofted long balls the flag misses: the tracked flight arcs metres
      // into the air within 1.5 s of the release — a ground pass never
      // clears ~1 m
      else if (raw.end_type === 'pass' && Number(raw.apex) > 3) key = 'highpass';
      else if (raw.end_type === 'pass') key = 'pass';
      if (key) {
        const d = (raw.rx1 != null && raw.rx0 != null)
          ? wdir(raw.rx1 - raw.rx0, raw.ry1 - raw.ry0) : null;
        const v = variant(key, raw.sp_end);
        if (v !== key) movingCount++;
        relAct = { seq: seqE, key: v, release: true, sp: Number(raw.sp_end) || 0,
                   fx: d ? d.x : 0, fz: d ? d.z : 0 };
        push(relAct);
      }
    }
    // ---- standing-carrier turns ----
    // A player who receives, stands, and plays out a different way TURNS
    // on the ball — previously a bare yaw swivel (the naff half-turn).
    // Schedule a ballcontrol/idle turn one-shot, sized by the angle
    // between the ball's arrival direction and its departure direction,
    // ending shortly before the release so the sequence reads control →
    // turn → pass. Only truly stationary possessions qualify: the facing
    // estimate (he holds the reception facing between touches) is only
    // trustworthy when he never moved. Short possessions keep the
    // existing trap-and-turn path. Standing means under 1.2 m/s at the
    // reception, where the turn anchors (0.6 s later) and at the release:
    // a man walking through the reception, or walking out of it, turns on
    // his stride by the yaw slew, not with a planted turn clip (the mined
    // turners were all under 1.5 m/s; a standing turn under a walking
    // track slid him across the turf, 1886347 at 0:47).
    const STAND = 1.2;
    const standing = v => v != null && Number(v) <= STAND;   // (unknown is not standing)
    if (!gkSlots.has(slot) && seqE - seqS > 12
        && standing(raw.sp_start) && standing(raw.sp_end) && standing(raw.sp_mid)) {
      const din = (raw.ix0 != null && raw.ix1 != null)
        ? wdir(raw.ix0 - raw.ix1, raw.iy0 - raw.iy1) : null;  // faces arrival
      const out = (raw.rx0 != null && raw.rx1 != null)
        ? wdir(raw.rx1 - raw.rx0, raw.ry1 - raw.ry0) : null;  // departure
      if (din && out) {
        const dot = din.x * out.x + din.z * out.z;
        const cross = din.x * out.z - din.z * out.x;   // <0 = turning left
        const mag = Math.acos(Math.max(-1, Math.min(1, dot))) * 180 / Math.PI;
        if (mag > 40) {
          const bucket = mag < 67.5 ? 45 : mag < 112.5 ? 90
                       : mag < 157.5 ? 135 : 180;
          // TIMING: real players turn right after the touch settles, then
          // wait facing their pass — not at the last moment (Andy: "they
          // turn and then wait before passing"). The turn anchors just
          // after the reception; only when the release follows on its
          // heels does it fuse with the kick.
          if (bucket === 180 && relAct && seqE - seqS <= 18
              && ACTION_CLIPS[`${relAct.key}_turn180`]) {
            // quick about-face strike: ONE clip does the turn AND the kick
            // (pass/dribble/180_turn, shot/walk/180_turn,
            // highpass/walk/180_turn) — no chain seam at all. The act
            // becomes the angled strike: body starts at the arrival facing
            // and the travel machinery rotates it through the swing.
            relAct.key = `${relAct.key}_turn180`;
            relAct.turn = cross < 0 ? 180 : -180;
            relAct.fx = din.x; relAct.fz = din.z;
          } else {
            const tseq = Math.max(seqS + 4, Math.min(seqS + 8, seqE - 6));
            push({ seq: tseq, key: `ballturn_${bucket}_${cross < 0 ? 'l' : 'r'}`,   // mined, by side
                   alt: `bturn_${bucket}`,                                      // the GRF turn when the asset lacks it
                   release: false, sp: 0,
                   turn: cross < 0 ? bucket : -bucket, // left = positive, as trap_l
                   fx: din.x, fz: din.z });            // hold pre-turn facing; the fold turns him
            // GRF chaining: the '_accel' turn exits at pace, so a release
            // following straight after must be the walk-tier kick (an
            // idle-incoming clip after a pace-outgoing clip is the
            // forbidden transition). A turn followed by a WAIT settles to
            // idle first, and the standing kick is then the right chain.
            if (relAct && seqE - tseq <= 12
                && ACTION_CLIPS[`${relAct.key}_walk`])
              relAct.key = `${relAct.key}_walk`;
          }
          nTurns++;
        }
      }
    }
    // first touch: cushion the ball facing where it came from. one_touch
    // possessions have no separate touch — the release clip is the touch
    if (!raw.one_touch && RECEPTIONS.has(raw.start_type)
        && Number(raw.fid_start) - Number(raw.frame_start) <= 20) {
      // double-touch chatter: a touch, a bobble, and the regain inside
      // ~0.8 s log as two possessions and re-trigger the trap one-shot —
      // the restart is the visible clunk. One trap is plenty; the
      // possession-span bridge below keeps the ball at the feet through
      // the same gap. Keepers keep their rule: always play the catch.
      if (!gkSlots.has(slot) && seqS - prevTouchEnd < 8) continue;
      const z = Number(raw.bz_start) || 0;
      const d = (raw.ix0 != null && raw.ix1 != null)
        ? wdir(raw.ix0 - raw.ix1, raw.iy0 - raw.iy1) : null;
      let key;
      if (gkSlots.has(slot)) {
        key = z > 1.6 ? 'gk_high' : z > 0.9 ? 'gk_trunk' : z > 0.45 ? 'gk_knee'
            : (raw.start_type === 'interception' || raw.start_type === 'recovery')
              ? 'gk_ground' : 'trap';    // a rolled backpass is played, not picked up
      } else {
        key = z > 1.2 ? 'chest' : 'trap';
        // half-turn reception: turn = incoming pass flight vs outgoing release
        // flight, the only two ball segments the track measures well
        // (post-touch drift is optical noise and classified 85% of receptions
        // as turns). ONLY a one-breath possession (receive-turn-release
        // inside ~1.2 s) turns during the trap — the turn-traps are _accel
        // clips that exit at pace, so a possession with any standing time
        // after them lands in the accel→idle seam (trap_r → idle → pass was
        // the 00:57 clunk). Anything longer takes a plain trap facing the
        // arrival and turns near the RELEASE via the carrier-turn scheduler.
        if (key === 'trap' && d && raw.rx0 != null && raw.rx1 != null
            && seqE - seqS <= 12) {
          const o = wdir(raw.rx1 - raw.rx0, raw.ry1 - raw.ry0);
          if (o) {
            const dot = d.x * o.x + d.z * o.z;
            const cross = d.x * o.z - d.z * o.x;       // <0 = turning left
            const mag = Math.acos(Math.max(-1, Math.min(1, dot))) * 180 / Math.PI;
            if (mag > 115) key = cross < 0 ? 'trap_l' : 'trap_r';
            else if (mag > 60 && cross >= 0) key = 'trap_r90';
            else if (mag > 60) key = 'trap_l';         // no left-90 clip ships
          }
        }
      }
      // trap-and-turns have no _walk variant: they carry baked travel and
      // turn on the spot
      const v = variant(key, raw.sp_start);
      if (v !== key) movingCount++;
      // an in-stride reception gets NO standing one-shot: a planted-foot
      // touch clip (the trap holds one leg raised its whole second) on a
      // moving body glides with the track, and the render-side gates can
      // only cut it after a visible beat. sp_start is the tracked speed at
      // the reception frame itself — no EMA lag. The run cycle plus the
      // contact magnet read the touch fine; keepers keep their catches,
      // travel clips carry their own motion.
      const spec0 = ACTION_CLIPS[v];
      if (v === key && !gkSlots.has(slot) && !spec0.moving && !spec0.travel
          && Number(raw.sp_start) > 2) continue;
      // a reception that flows into a carry gets no moving-trap one-shot
      // either: the shipped moving traps ('..._decel') brake to a stop by
      // design, so their baked stride fights a player who takes the touch
      // and keeps going — the planted pose glides until the dribble cycle
      // takes over. The carry locomotion + contact magnet read the touch.
      if (spec0.moving && raw.carry) continue;
      const act = { seq: seqS, key: v, release: false, sp: Number(raw.sp_start) || 0,
                    fx: d ? d.x : 0, fz: d ? d.z : 0 };
      push(act);
      if (gkSlots.has(slot) && key.startsWith('gk_'))
        gkCatches.push({ slot, pid: Number(raw.player_id), seqS, seqE, act });
    }
  }
  return { gkCatches, movingCount, nGhosts, nTurns };
}

// ---------- keeper fumbles ----------
// the feed logs a fumbled catch as ONE possession (catch attempt -> ball
// loose -> collected -> distribution), so the reception clip would play a
// confident catch and the pickup has no animation. When the tracked ball
// leaves the keeper and settles back inside one possession: mark the catch
// as a fumble (its one-shot is cut at contact, so the clean follow-through
// never plays) and synthesize a gk_ground scoop where the ball settles.
async function keeperFumbles({ conn, dlog }, { actionsBySlot }, gkCatches) {
  if (!gkCatches.length) return;
  const pids = [...new Set(gkCatches.map(c => c.pid))];
  const ranges = gkCatches.filter(c => c.seqE - c.seqS >= 18)
    .map(c => `(seq BETWEEN ${c.seqS} AND ${c.seqE})`).join(' OR ');
  if (!ranges) return;
  // shots (possession end_types — the feed has no shot events): a spill
  // right after one is a save attempt, not a handling error
  const shotSeqs = (await conn.query(`
    SELECT t.seq AS seq
    FROM (SELECT frame_end FROM 'events.parquet'
          WHERE kind = 'possession' AND end_type = 'shot') e
    ASOF JOIN (SELECT DISTINCT frame_id, seq FROM 'frames.parquet') t
      ON t.frame_id >= e.frame_end`)).toArray().map(r => Number(r.toJSON().seq));
  const tr = await conn.query(`
    SELECT seq, player_id, x, y, z FROM 'frames.parquet'
    WHERE player_id IN (0, ${pids.join(',')}) AND (${ranges})
    ORDER BY seq`);
  const bySeq = new Map();
  for (const r of tr.toArray().map(x => x.toJSON())) {
    const s = Number(r.seq);
    if (!bySeq.has(s)) bySeq.set(s, {});
    bySeq.get(s)[Number(r.player_id)] = { x: Number(r.x), y: Number(r.y), z: Number(r.z) };
  }
  let fumbles = 0;
  for (const c of gkCatches) {
    if (c.seqE - c.seqS < 18) continue;   // no room for catch + scoop + release windows
    let peak = 0, peakSeq = -1;
    for (let s = c.seqS + 2; s <= c.seqE; s++) {
      const row = bySeq.get(s);
      if (!row || !row[0] || !row[c.pid]) continue;
      const d = Math.hypot(row[0].x - row[c.pid].x, row[0].y - row[c.pid].y);
      if (d > peak) { peak = d; peakSeq = s; }
    }
    if (peak < 3.0) continue;             // within the leash's tolerance band: plays as a
                                          // clean catch, so the clip stays a clean catch
    let rec = -1;
    for (let s = peakSeq + 1; s <= c.seqE; s++) {
      const row = bySeq.get(s);
      if (!row || !row[0] || !row[c.pid]) continue;
      const d = Math.hypot(row[0].x - row[c.pid].x, row[0].y - row[c.pid].y);
      if (d < 0.8 && row[0].z < 0.7) { rec = s; break; }
    }
    if (rec < 0) continue;
    rec = Math.min(rec, c.seqE - 10);     // clear of the release wind-up
    if (rec < c.seqS + 8) continue;       // too close to the catch clip
    // a shot spill passing to the SIDE is a diving save attempt (nobody
    // dives at a ball straight at them). Side and lateral offset come from
    // the spill's settle geometry — the fly-by itself is the track's least
    // accurate stretch. Events can't help: the feed has no no-touch actions.
    let dove = false;
    const isShot = shotSeqs.some(s => c.seqS - s >= 0 && c.seqS - s <= 15);
    const kp = bySeq.get(c.seqS) ? bySeq.get(c.seqS)[c.pid] : null;
    const pk = bySeq.get(peakSeq) ? bySeq.get(peakSeq)[0] : null;
    const bz0 = bySeq.get(c.seqS) && bySeq.get(c.seqS)[0] ? bySeq.get(c.seqS)[0].z : 9;
    if (isShot && kp && pk && (c.act.fx || c.act.fz)) {
      const sw = { x: pk.x - kp.x, z: -(pk.y - kp.y) };          // spill, world
      const cross = c.act.fx * sw.z - c.act.fz * sw.x;          // <0 = keeper's left
      const lat = Math.abs(cross);                              // facing is unit
      if (lat > 1.0) {
        if (cross < 0 && bz0 < 1.0) { c.act.key = 'gk_dive_l'; dove = true; }
        else if (cross > 0 && bz0 < 1.6) { c.act.key = 'gk_dive_r'; dove = true; }
      }
    }
    if (dove) c.act.postHold = rec - c.seqS - 6;   // stay prone till the scoop
    else c.act.fumble = true;                       // failed catch: cut at contact
    const row = bySeq.get(Math.max(c.seqS, rec - 3));
    const d = (row && row[0] && row[c.pid])
      ? wdir(row[0].x - row[c.pid].x, row[0].y - row[c.pid].y) : null;
    actionsBySlot.get(c.slot).push(
      { seq: rec, key: 'gk_ground', release: false, fx: d ? d.x : 0, fz: d ? d.z : 0 });
    fumbles++;
  }
  if (fumbles) dlog('[events]', fumbles, 'keeper fumble(s): catch cut at contact + scoop at recovery');
}

// ---------- challenges: on_ball_engagement -> tackler clip + victim reaction ----------
// Only rows where the defender reached the ball (regain / disruption /
// foul). The far more numerous remaining
// engagements are pressure that achieved nothing; animating them would fire
// a lunge every few seconds. The engagement's frame_end is the moment the
// ball changes hands (equals the victim's possession frame_end on every
// direct row).
async function mapChallenges({ conn, slotByPid, FPS, dlog }, { actionsBySlot }) {
  const er = await conn.query(`
    WITH fr AS (SELECT DISTINCT frame_id, seq FROM 'frames.parquet'),
         sp AS (
           SELECT seq, player_id,
                  sqrt(pow((x - LAG(x, 3) OVER w) * ${FPS} / 3, 2)
                     + pow((y - LAG(y, 3) OVER w) * ${FPS} / 3, 2)) AS s
           FROM 'frames.parquet' WHERE player_id != 0
           WINDOW w AS (PARTITION BY player_id ORDER BY seq)),
         ev AS (
           SELECT event_no, player_id, opponent_id, frame_end, end_type, angle
           FROM 'events.parquet'
           WHERE kind = 'challenge'
             AND end_type IN ('regain', 'disruption', 'foul'))
    SELECT e.player_id, e.opponent_id, e.end_type, e.angle AS ang, e.frame_end,
           f.frame_id AS fid, f.seq AS seq,
           td.s AS sp_tackler, vi.s AS sp_victim
    FROM ev e
    ASOF JOIN fr f ON f.frame_id >= e.frame_end
    LEFT JOIN sp td ON td.seq = f.seq AND td.player_id = e.player_id
    LEFT JOIN sp vi ON vi.seq = f.seq AND vi.player_id = e.opponent_id
    ORDER BY f.seq, e.event_no`);
  let nTackles = 0, nTrips = 0;
  const downs = [];   // foul victims; stand-up time measured from the track below
  for (const raw of er.toArray().map(x => x.toJSON())) {
    // same dead-time guard the possession events use
    if (Number(raw.fid) - Number(raw.frame_end) > 20) continue;
    const seq = Number(raw.seq);
    const foul = raw.end_type === 'foul';

    // tackler: shape from the feed's engagement angle, tier from tracked
    // pace — see the ACTION_CLIPS note on why technique is not available.
    const tSlot = slotByPid.get(Number(raw.player_id));
    if (tSlot !== undefined) {
      const ang = Math.abs(Number(raw.ang) || 0);
      const s = Number(raw.sp_tackler) || 0;
      const key = ang > 135 ? 'tackle_behind'
                : s > tierSpeeds.sprint ? 'tackle_reach'
                : s > tierSpeeds.walk ? 'tackle_stretch'
                : ang > 45 ? 'tackle_side' : 'tackle_front';
      if (!actionsBySlot.has(tSlot)) actionsBySlot.set(tSlot, []);
      // prio: a challenge outranks the possession one-shots it collides with
      // — the tackler usually gains the ball on the same frame, and the first
      // touch would otherwise win the scheduler's last-match-wins.
      // vSlot: the render loop pulls the tackler onto the victim around the
      // contact frame (two independent optical solves can sit metres apart,
      // leaving the authored reach on empty air)
      const ta = { seq, key, release: false, prio: 1, sp: s, fx: 0, fz: 0,
                   vSlot: slotByPid.get(Number(raw.opponent_id)) };
      actionsBySlot.get(tSlot).push(ta);
      nTackles++;
    }

    // victim: a foul puts the player down (and they stay down); a clean
    // dispossession only knocks them off balance.
    const vSlot = slotByPid.get(Number(raw.opponent_id));
    if (vSlot !== undefined) {
      const s = Number(raw.sp_victim) || 0;
      const tierName = s > tierSpeeds.sprint ? 'run'
                     : s > tierSpeeds.walk ? 'walk' : 'idle';
      const key = `trip_${foul ? 'hard' : 'soft'}_${tierName}`;
      if (!actionsBySlot.has(vSlot)) actionsBySlot.set(vSlot, []);
      const va = { seq, key, release: false, prio: 1, sp: s, fx: 0, fz: 0 };
      actionsBySlot.get(vSlot).push(va);
      if (foul) downs.push({ pid: Number(raw.opponent_id), seq, act: va });
      nTrips++;
    }
  }
  // A felled player stays down until the track gets up: per foul, measure
  // when the victim's tracked position leaves the fall spot instead of
  // authoring a hold. Anchor = position once the tumble has landed
  // (contact + 0.8 s ≈ trip clip length); departure = first frame more than
  // 1.2 m from it (the getting-up shuffle stays inside that, walking away
  // leaves it at the first stride). 15 s cap so a long treatment stoppage
  // can't pin the player past the timeline's dead-time cuts.
  if (downs.length) {
    const dsel = downs.map((d, i) =>
      `SELECT ${i} AS k, ${d.pid} AS pid, ${d.seq} AS s0`).join(' UNION ALL ');
    const dres = await conn.query(`
      WITH d AS (${dsel})
      SELECT d.k AS k, f.seq AS seq, f.x AS x, f.y AS y
      FROM 'frames.parquet' f
      JOIN d ON f.player_id = d.pid AND f.seq BETWEEN d.s0 + 8 AND d.s0 + 158
      ORDER BY k, seq`);
    const byK = new Map();
    for (const r of dres.toArray().map(x => x.toJSON())) {
      const k = Number(r.k);
      if (!byK.has(k)) byK.set(k, []);
      byK.get(k).push({ seq: Number(r.seq), x: Number(r.x), y: Number(r.y) });
    }
    for (const [k, rows] of byK) {
      if (!rows.length) continue;
      const a0 = rows[0];
      const dep = rows.find(r => Math.hypot(r.x - a0.x, r.y - a0.y) > 1.2);
      downs[k].act.standSeq = dep ? dep.seq : downs[k].seq + 150;
    }
    dlog('[events] foul victims stay down (track-measured):',
      downs.map(d => d.act.standSeq
        ? `${((d.act.standSeq - d.seq) / FPS).toFixed(1)}s` : '?').join(' '));
  }
  dlog(`[events] ${nTackles} challenges + ${nTrips} victim reactions`
    + ` (sliding/* stays unwired — the feed carries no tackle technique)`);
}

// ---------- goal-line glue: a scored ball must finish over the line ----------
// The optical track often loses the ball at the net: some goals stall
// ~0.8 m short of the line and the extrapolation wanders back onto the
// pitch, others cross cleanly to ~1.5 m inside. Conditional reconstruction:
// only a goal whose closest approach never makes the line is carried on
// along its incoming flight, over the line, to rest in the net until the
// kickoff cut. Tracks that already cross are left verbatim; raw mode shows
// the stall as tracked.
async function glueGoals({ conn, match, slotByPid, SCALE, HALF_L, FPS, dlog }, { goalGlues }) {
  const gq = await conn.query(`
    WITH fr AS (SELECT DISTINCT frame_id, seq FROM 'frames.parquet'),
         g AS (SELECT frame_end, x_end, y_end, attack_dir, player_id
               FROM 'events.parquet'
               WHERE kind = 'possession' AND end_type = 'shot' AND goal),
         gs AS (SELECT g.x_end AS xe, g.y_end AS ye, g.attack_dir AS adir,
                       g.player_id AS pid, f.seq AS gseq
                FROM g ASOF JOIN fr f ON f.frame_id >= g.frame_end)
    SELECT gs.gseq AS gseq, gs.xe AS xe, gs.ye AS ye, gs.adir AS adir, gs.pid AS pid,
           b.seq AS seq, b.frame_id AS fid, b.x AS x, b.y AS y, b.z AS z,
           CAST(b.detected AS INT) AS det
    FROM gs JOIN (SELECT seq, frame_id, x, y, z, detected FROM 'frames.parquet'
                  WHERE player_id = 0) b
      ON b.seq BETWEEN gs.gseq - 10 AND gs.gseq + 60
    ORDER BY gs.gseq, b.seq`);
  const byGoal = new Map();
  for (const r of gq.toArray().map(x => x.toJSON())) {
    const g = Number(r.gseq);
    if (!byGoal.has(g))
      byGoal.set(g, { xe: r.xe == null ? null : Number(r.xe),
                      ye: r.ye == null ? null : Number(r.ye),
                      adir: Number(r.adir), pid: Number(r.pid), rows: [] });
    byGoal.get(g).rows.push({ seq: Number(r.seq), fid: Number(r.fid),
                              x: Number(r.x), y: Number(r.y), z: Number(r.z),
                              det: Number(r.det) === 1 });
  }
  const LINE = match.pitch_length / 2;   // pitch metres; world line = ±HALF_L after SCALE
  let nFallback = 0;
  for (const [gseq, { xe, ye, adir, pid, rows }] of byGoal) {
    // consider only the frames before the dead-time cut (celebration and
    // kickoff walk are compressed out of the timeline)
    let end = rows.length;
    for (let i = 1; i < rows.length; i++)
      if (rows[i].fid - rows[i - 1].fid > 15) { end = i; break; }
    const flight = rows.slice(0, end);
    // The anchor is the deepest point of the shot's own flight, not of the
    // whole minute: the scan stops when the ball rebounds away from the
    // line (>2 m off its deepest point). Rows far outside the goal's width
    // (|y| > 12) are skipped, not a stop: they can neither anchor nor prove
    // a crossing (a ball carried up the touchline after a goal must not
    // outbid the shot), but a cross-shot can legitimately start wide and
    // curl in, so wide rows can't end the scan (45' and 48' in 1996435).
    let maxProj = 0, best = null;
    const prefix = [];
    for (const r of flight) {
      if (Math.abs(r.y) > 12) continue;
      const proj = Math.abs(r.x);
      if (proj > maxProj) { maxProj = proj; best = r; }
      else if (maxProj - proj > 2) break;
      prefix.push(r);
    }
    // Trust lead_to_goal over the track's goal-mouth geometry: optical ball
    // error peaks in fast flight into net occlusion (some goals "cross"
    // metres outside the post). A flight that ever sits clearly inside the
    // frame is left verbatim. The bar is 0.8 m past the line: a track that
    // only creeps centimetres over is the slow ghost of a strike the
    // broadcast cut away from, not a crossing.
    if (prefix.some(r => Math.abs(r.x) >= LINE + 0.8 && Math.abs(r.y) <= 3.66))
      continue;
    // A goal the camera never saw (zero detected ball frames) is extrapolated
    // fiction end to end: even plausible-looking rows must not anchor. The
    // window includes 1 s before the strike: a header from a tracked cross
    // has every post-strike frame occluded by the net, but its camera-seen
    // delivery vouches for the extrapolation's direction.
    const cameraSawIt = flight.some(r => r.det);
    let start, side, restYP, kick, from;
    if (cameraSawIt && best && Math.abs(best.x) >= LINE - 6) {
      // Tracked anchor. Take over at the release, not at the closest
      // approach: easing a ball back in from the track's wide terminal arc
      // reads as an off-target shot teleporting into the net. The whole
      // flight is replaced: straight from the boot into the mouth, aimed at
      // the post the track leaned toward.
      start = flight.find(r => r.seq >= gseq + 1) ?? flight[0];
      side = Math.sign(best.x) || 1;
      restYP = Math.max(-3.2, Math.min(3.2, best.y));
      kick = start.seq;
      from = Math.max(0, kick - 40);   // runway for the scorer's late run;
                                       // the ball stays tracked until the kick
    } else if (xe != null && ye != null
               && Math.abs(xe) <= LINE && Math.abs(ye) <= match.pitch_width / 2 + 2) {
      // Event-anchored fallback: the tracked flight is unusable (broadcast
      // cut away, extrapolated ball is fiction). The event row still knows
      // where the strike happened, in pitch metres (the converter has
      // turned the provider's attack-relative coordinates onto the pitch),
      // and attack_dir says which goal line it was heading for. The
      // scorer's track is back-filled from the event, so his rig stands
      // there; the ball arcs to his feet (entry trace in the render loop),
      // sits through a short wind-up, then flies in. Raw mode shows the
      // fiction verbatim.
      side = adir;
      start = { seq: gseq, x: xe, y: ye, z: 0.2, evAnchored: true };
      restYP = Math.max(-3.2, Math.min(3.2, ye));
      kick = gseq;
      from = Math.max(0, gseq - 8);   // ball waits at his feet through the wind-up
      nFallback++;
    } else continue;   // no usable anchor — leave it alone
    // Aim at an entry point on the line between the posts and carry straight
    // through it into the net. Aiming directly at a spot deep in the net
    // sends a wide-angle shot through the side netting. Start, entry and
    // rest are collinear, so the crossing is in the mouth by construction;
    // how far it runs on depends on how square the entry is (capped — an
    // oblique finish rolls along the inside).
    const sxW = start.x * SCALE, szW = -start.y * SCALE;
    const exW = side * HALF_L, ezW = -restYP * SCALE;    // entry, on the line
    const dl = Math.hypot(exW - sxW, ezW - szW) || 1;
    const ux = (exW - sxW) / dl, uz = (ezW - szW) / dl;
    const past = Math.min(2.5, 0.9 / Math.max(Math.abs(ux), 0.35));
    // crossing on a shot's own clock (distance at ~8 m/s), never on the
    // track's closest-approach timing: a deflected, looping shot reaches its
    // deepest point seconds after the strike, and a straight line played
    // that slowly floats over the line
    const flightFrames = Math.round(MathUtils.clamp(
      (dl + past) / (8 * SCALE) * FPS, 3, 12));
    goalGlues.push({
      from,
      kick,                                            // strike instant (= from on tracked anchors)
      mid: kick + flightFrames,                        // crossing moment
      to: Math.max(flight[flight.length - 1]?.seq ?? kick + 30, kick + flightFrames + 3),
      evAnchored: !!start.evAnchored,
      slot: slotByPid.get(pid),          // the scorer — pulled to the strike spot
      x0: sxW, z0: szW,
      y0: Math.min(Math.max(start.z, 0.11), 2.0),      // under the bar
      rx: exW + ux * past,
      rz: Math.max(-3.5, Math.min(3.5, ezW + uz * past)),
    });
  }
  goalGlues.sort((a, b) => a.from - b.from);
  if (goalGlues.length)
    dlog(`[events] ${goalGlues.length} goal(s) flown into the net `
      + `(track never finished inside the frame`
      + (nFallback ? `; ${nFallback} anchored on the event — no usable ball track at all` : '')
      + `)`);
}

// ---------- the spans, merged and indexed ----------
function mergeSpans({ possessionSpans, spansBySlot, actionsBySlot, carryBySlot, holdBySlot }) {
  possessionSpans.sort((p, q) => p.a - q.a);
  // bridge micro-gaps: a touch, a few-frame bobble, and the regain read as
  // ONE controlled possession to the eye — holding the leash across the gap
  // stops the ball popping out and snapping back between the two spans
  for (let i = possessionSpans.length - 1; i > 0; i--) {
    const a = possessionSpans[i - 1], b = possessionSpans[i];
    if (a.slot === b.slot && b.a - a.b <= 5) {
      a.b = Math.max(a.b, b.b);
      possessionSpans.splice(i, 1);
    }
  }
  for (const sp of possessionSpans) {
    if (!spansBySlot.has(sp.slot)) spansBySlot.set(sp.slot, []);
    spansBySlot.get(sp.slot).push(sp);
  }
  for (const arr of actionsBySlot.values()) arr.sort((p, q) => p.seq - q.seq);
  for (const arr of carryBySlot.values()) arr.sort((p, q) => p.a - q.a);
  for (const arr of holdBySlot.values()) arr.sort((p, q) => p.a - q.a);
}
