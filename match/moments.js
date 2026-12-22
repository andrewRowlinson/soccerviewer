// The moments menu and the running score, read from the events table: the
// goals, shots, corners and free kicks worth jumping to, and the score as it
// stood at every point of the match (which also recovers the goals the shot
// chain cannot see: penalties, own goals). Called by events.js while it loads.

// the match clock of an event, m:ss, as the HUD shows it
const clockText = s => `${Math.floor(s / 60)}:${String(s % 60).padStart(2, '0')}`;

// ---- jump-to-moment list: goals, shots, corners, free kicks ----
// A goal is the possession whose shot carries the goal flag (the whole
// build-up chain carries it; only the strike itself earns the ⚽).
// Returns { goal, shot, corner, fk }, each a seq-sorted [{seq, label, pre?, end?}];
// end: where a shot's possession ends, for a clip of the whole of it.
export async function listMoments({ conn, match, roster, teamTag }) {
  const jr = await conn.query(`
    WITH fr AS (SELECT DISTINCT frame_id, seq FROM 'frames.parquet'),
         ev AS (
           SELECT event_no, frame_start, frame_end, clock_s, player_id, team_id, end_type, goal,
                  restart_before, restart_before_against,
                  -- where the ball arrived, read along this team's direction of attack
                  attack_dir * x_start AS x_att,
                  LEAD(attack_dir * x_start) OVER w AS next_x,
                  LEAD(team_id)              OVER w AS next_team,
                  LEAD(frame_start)          OVER w AS next_fs
           FROM 'events.parquet'
           WHERE kind = 'possession'
           WINDOW w AS (ORDER BY frame_start, event_no))
    SELECT e.*, f.seq AS seq FROM ev e
    ASOF JOIN fr f ON f.frame_id >= e.frame_start
    WHERE e.end_type = 'shot' OR e.restart_before IN ('corner', 'free_kick')
    ORDER BY f.seq, e.event_no`);
  const nameByPid = new Map(roster.map(p => [Number(p.player_id), p.name]));
  const teamName = id => Number(id) === 1 ? match.home_name : match.away_name;
  const moments = { goal: [], shot: [], corner: [], fk: [] };
  for (const r of jr.toArray().map(x => x.toJSON())) {
    const seq = Number(r.seq);
    const mm = clockText(Number(r.clock_s));
    // Long labels are fine: they only appear in the open dropdown.
    const team = teamName(r.team_id);
    if (r.end_type === 'shot')
      moments[r.goal ? 'goal' : 'shot'].push({ seq, end: seq + Math.max(0, Number(r.frame_end ?? r.frame_start) - Number(r.frame_start)),
        label: `${r.goal ? '⚽ ' : ''}${mm}  ${teamTag(team)} — ${nameByPid.get(Number(r.player_id)) ?? ''}` });
    // set pieces carry extra pre-roll for the walk-up and wall/box setup.
    // restart_before is relative to the possession that FOLLOWS the restart:
    // 'against' means the other team took it (this row is e.g. the
    // defender's clearance) — credit the label accordingly
    const taker = r.restart_before_against ? teamName(3 - Number(r.team_id)) : team;
    if (r.restart_before === 'corner')
      moments.corner.push({ seq, label: `${mm}  ${teamTag(taker)}`, pre: 50 });
    else if (r.restart_before === 'free_kick') {
      // ★ marks the free kicks worth a look. The kick itself never
      // registers as a possession — this row is the first touch AFTER it
      // (a reception or an interception), so its x_start is where the ball
      // ARRIVED; x_att reads it along this row's team's direction of attack
      // (positive = towards the goal they attack). Star the kicks whose
      // delivery arrives within ~30 m of the taker's target goal: a
      // teammate's reception deep in their attacking end, or an opponent's
      // interception deep in their own defensive end (same spot, read from
      // the other side). A quick short kick still earns the star when the
      // SECOND ball (the LEAD row) arrives that deep within ~15 s — and a
      // shot straight from the restart always does. Quick free kicks tapped
      // back to the keeper (the common case: a GK reception at x ≈ −40)
      // stay unmarked.
      const DEEP = match.pitch_length / 2 - 30;
      const arrOwn = v => v != null && Number(v) >  DEEP;  // in that team's frame
      const arrOpp = v => v != null && Number(v) < -DEEP;  // in the opponent's
      const hot = r.restart_before_against
        ? arrOpp(r.x_att)
        : arrOwn(r.x_att) || r.end_type === 'shot'
          || (r.next_fs != null
              && Number(r.next_fs) - Number(r.frame_start) < 150  // ~15 s at 10 fps
              && (Number(r.next_team) === Number(r.team_id) ? arrOwn(r.next_x) : arrOpp(r.next_x)));
      moments.fk.push({ seq, label: `${hot ? '★ ' : ''}${mm}  ${teamTag(taker)}`,
                        pre: 50 });
    }
  }
  return moments;
}

// ---- the running score, and the goals the shot-chain can't see (own goals) ----
// The feed has no own-goal flag, and the goal flag tags only the scoring
// team's possession chain, so an own goal carries neither. But every
// possession row carries home_score/away_score, and any increment is a goal
// whoever scored it. Increments already explained by a flagged shot are
// skipped; the rest get a moment credited to the team whose count rose,
// with a ~ because the clock is the neighbouring possession's, not the
// strike's.
// Returns the running score: [{seq, h, a}], sorted, each entry the score
// from that frame until the next. Adds the recovered goals to moments.goal.
export async function recoverGoalsFromScoreline({ conn, match, teamTag, dlog }, moments) {
  const scoreSteps = [];
  const sr = await conn.query(`
    WITH fr AS (SELECT DISTINCT frame_id, seq FROM 'frames.parquet'),
         ev AS (
           SELECT event_no, frame_start, clock_s, home_score, away_score
           FROM 'events.parquet'
           WHERE kind = 'possession' AND home_score IS NOT NULL)
    SELECT e.*, f.seq AS seq FROM ev e
    ASOF JOIN fr f ON f.frame_id >= e.frame_start
    ORDER BY f.seq, e.event_no`);
  // The increment row is the detector, not the anchor — the score often
  // first ticks over on the kickoff row (or later), so jumping there lands
  // at the restart. Events can't anchor these either: a penalty gets no
  // possession row, so the nearest event can be minutes earlier. The ball
  // is the one witness always present: its last visit to a goal line
  // before the post-goal kickoff is the goal.
  let lh = null, la = null;
  const pending = [];   // unexplained increments, anchored after the scan
  for (const r of sr.toArray().map(x => x.toJSON())) {
    const h = Number(r.home_score), a = Number(r.away_score);
    const seq = Number(r.seq);
    // first row seeds the running score (0-0 at kickoff, or mid-match if
    // the events start late); after that only changes are recorded
    if (lh === null || h !== lh || a !== la) scoreSteps.push({ seq, h, a });
    if (lh !== null && (h > lh || a > la)) {
      const scorer = h > lh ? match.home_name : match.away_name;
      // a flagged goal within the previous minute of timeline already
      // explains this increment
      const known = moments.goal.some(g => seq - g.seq >= -50 && seq - g.seq < 600);
      if (!known) pending.push({ seq, scorer, mm: clockText(Number(r.clock_s)) });
    }
    lh = h; la = a;
  }
  // The feed often does not tick the score over until the restart row,
  // which would leave the HUD on the old score through the celebration.
  // Where a goal moment anchors the goal itself, move the step back onto it.
  for (const st of scoreSteps) {
    let best = null;
    for (const g of moments.goal)
      if (g.seq <= st.seq && st.seq - g.seq < 900
          && (!best || g.seq > best.seq)) best = g;
    if (best) st.seq = best.seq;
  }

  for (const p of pending) {
    const br = (await conn.query(`
      SELECT seq, time_s FROM 'frames.parquet'
      WHERE player_id = 0 AND seq BETWEEN ${p.seq - 3000} AND ${p.seq}
        AND abs(x) >= ${match.pitch_length / 2 - 1}
      ORDER BY seq DESC LIMIT 1`)).toArray().map(x => x.toJSON())[0];
    let seq = p.seq, mm = p.mm;
    if (br) {
      seq = Number(br.seq);
      const t = Number(br.time_s);
      mm = `${Math.floor(t / 60)}:${String(Math.floor(t % 60)).padStart(2, '0')}`;
    }
    // long pre-roll: the anchor is the crossing itself (flagged goals
    // anchor at the possession start), so the run-up sits before it
    moments.goal.push({ seq, label: `⚽ ~${mm}  ${teamTag(p.scorer)}`, pre: 80 });
  }
  if (pending.length) {
    moments.goal.sort((p, q) => p.seq - q.seq);
    dlog(`[events] ${pending.length} goal(s) recovered from the scoreline`
      + ` — no flagged shot (penalty, own goal, or unattributed);`
      + ` anchored on the ball's last visit to the goal line`);
  }
  return scoreSteps;
}
