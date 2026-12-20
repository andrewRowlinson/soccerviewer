// The moments menu and the running score, read from the events: the goals,
// shots, corners and free kicks worth jumping to, and the score as it stood
// at every point of the match (which also recovers the goals the shot chain
// cannot see: penalties, own goals). Called by events.js while it loads.

// ---- jump-to-moment list: goals, shots, corners, free kicks ----
// A goal is the possession whose shot has lead_to_goal (the whole build-up
// chain carries the flag; only the strike itself earns the ⚽). Booleans go
// through VARCHAR — the CSV reader types them by sample, and both BOOL and
// 'True' must match.
// Returns { goal, shot, corner, fk }, each a seq-sorted [{seq, label, pre?}].
export async function listMoments({ conn, match, teamTag }) {
  const jr = await conn.query(`
    WITH fr AS (SELECT DISTINCT frame_id, seq FROM 'frames.parquet'),
         ev AS (
           SELECT frame_start, minute_start, second_start, player_name,
                  team_shortname AS team, end_type,
                  lower(CAST(lead_to_goal AS VARCHAR)) AS ltg,
                  coalesce(game_interruption_before, '') AS gib,
                  x_start,
                  LEAD(x_start)        OVER w AS next_x,
                  LEAD(team_shortname) OVER w AS next_team,
                  LEAD(frame_start)    OVER w AS next_fs
           FROM read_csv_auto('events.csv')
           WHERE event_type = 'player_possession'
           WINDOW w AS (ORDER BY frame_start))
    SELECT e.*, f.seq AS seq FROM ev e
    ASOF JOIN fr f ON f.frame_id >= e.frame_start
    WHERE e.end_type = 'shot' OR e.gib LIKE 'corner%' OR e.gib LIKE 'free_kick%'
    ORDER BY f.seq`);
  const moments = { goal: [], shot: [], corner: [], fk: [] };
  for (const r of jr.toArray().map(x => x.toJSON())) {
    const seq = Number(r.seq);
    const mm = `${r.minute_start}:${String(r.second_start).padStart(2, '0')}`;
    // team is the feed's own short_name, verbatim (same string the HUD shows).
    // Long labels are fine: they only appear in the open dropdown.
    const team = r.team ?? '';
    if (r.end_type === 'shot')
      moments[r.ltg === 'true' ? 'goal' : 'shot'].push({ seq,
        label: `${r.ltg === 'true' ? '⚽ ' : ''}${mm}  ${teamTag(team)} — ${r.player_name}` });
    // set pieces carry extra pre-roll for the walk-up and wall/box setup.
    // gib is relative to the possession that FOLLOWS the restart: '_for'
    // means that team took it, '_against' means the other team did (this
    // row is e.g. the defender's clearance) — flip the label accordingly
    const taker = r.gib.endsWith('_against')
      ? (team === match.home_name ? match.away_name : match.home_name) : team;
    if (r.gib.startsWith('corner'))
      moments.corner.push({ seq, label: `${mm}  ${teamTag(taker)}`, pre: 50 });
    else if (r.gib.startsWith('free_kick')) {
      // ★ marks the free kicks worth a look. The kick itself never
      // registers as a possession — this row is the first touch AFTER it
      // (start_type free_kick_reception / _interception), so its x_start
      // is where the ball ARRIVED, in coordinates normalized to this
      // row's team's direction of play (positive x = the goal they
      // attack; every shot in the feed ends at positive x). Star the
      // kicks whose delivery arrives within ~30 m of the taker's target
      // goal: a teammate's reception deep in their attacking end, or an
      // opponent's interception deep in their own defensive end (same
      // spot, read from the other side). A quick short kick still earns
      // the star when the SECOND ball (the LEAD row) arrives that deep
      // within ~15 s — and a shot straight from the restart always does.
      // Quick free kicks tapped back to the keeper (the common case: GK
      // "free_kick_reception" at x ≈ −40) stay unmarked.
      const DEEP = match.pitch_length / 2 - 30;
      const arrOwn = v => v != null && Number(v) >  DEEP;  // in that team's frame
      const arrOpp = v => v != null && Number(v) < -DEEP;  // in the opponent's
      const hot = r.gib.endsWith('_against')
        ? arrOpp(r.x_start)
        : arrOwn(r.x_start) || r.end_type === 'shot'
          || (r.next_fs != null
              && Number(r.next_fs) - Number(r.frame_start) < 150  // ~15 s at 10 fps
              && (r.next_team === r.team ? arrOwn(r.next_x) : arrOpp(r.next_x)));
      moments.fk.push({ seq, label: `${hot ? '★ ' : ''}${mm}  ${teamTag(taker)}`,
                        pre: 50 });
    }
  }
  return moments;
}

// ---- the running score, and the goals the shot-chain can't see (own goals) ----
// The feed has no own-goal flag, and lead_to_goal tags only the scoring
// team's possession chain, so an own goal carries neither. But every
// possession row carries team_score/opponent_team_score, and any increment
// is a goal whoever scored it. Increments already explained by a flagged
// shot are skipped; the rest get a moment credited to the team whose count
// rose, with a ~ because the clock is the neighbouring possession's, not
// the strike's.
// Returns the running score: [{seq, h, a}], sorted, each entry the score
// from that frame until the next. Adds the recovered goals to moments.goal.
export async function recoverGoalsFromScoreline({ conn, match, teamTag, dlog }, moments) {
  const scoreSteps = [];
  const sr = await conn.query(`
    WITH fr AS (SELECT DISTINCT frame_id, seq FROM 'frames.parquet'),
         ev AS (
           SELECT frame_start, minute_start, second_start,
                  team_shortname AS team,
                  CAST(team_score AS INT) AS ts, CAST(opponent_team_score AS INT) AS os,
                  coalesce(game_interruption_after, '') AS gia
           FROM read_csv_auto('events.csv')
           WHERE event_type = 'player_possession' AND team_score IS NOT NULL)
    SELECT e.*, f.seq AS seq FROM ev e
    ASOF JOIN fr f ON f.frame_id >= e.frame_start
    ORDER BY f.seq`);
  // The increment row is the detector, not the anchor — the score often
  // first ticks over on the kickoff row (or later), so jumping there lands
  // at the restart. Events can't anchor these either: a penalty gets no
  // possession row, so the nearest event can be minutes earlier. The ball
  // is the one witness always present: its last visit to a goal line
  // before the post-goal kickoff is the goal.
  let lh = null, la = null;
  const pending = [];   // unexplained increments, anchored after the scan
  for (const r of sr.toArray().map(x => x.toJSON())) {
    const isHome = r.team === match.home_name;
    const h = Number(isHome ? r.ts : r.os), a = Number(isHome ? r.os : r.ts);
    const seq = Number(r.seq);
    // first row seeds the running score (0-0 at kickoff, or mid-match if
    // the events start late); after that only changes are recorded
    if (lh === null || h !== lh || a !== la) scoreSteps.push({ seq, h, a });
    if (lh !== null && (h > lh || a > la)) {
      const scorer = h > lh ? match.home_name : match.away_name;
      // a lead_to_goal shot within the previous minute of timeline
      // already explains this increment
      const known = moments.goal.some(g => seq - g.seq >= -50 && seq - g.seq < 600);
      if (!known) pending.push({ seq, scorer,
        mm: `${r.minute_start}:${String(r.second_start).padStart(2, '0')}` });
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
      + ` — no lead_to_goal chain (penalty, own goal, or unattributed);`
      + ` anchored on the ball's last visit to the goal line`);
  }
  return scoreSteps;
}
