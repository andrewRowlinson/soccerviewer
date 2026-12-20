-- SkillCorner dynamic events -> events_t, soccerviewer's common events table.
-- Run verbatim by convert.js, statement by statement, on a connection where
-- events.csv is the provider's dynamic events file and players_t is the
-- roster the parser made (player_id, team_id 1 = home / 2 = away).
--
-- One row per player possession (kind 'possession') and per challenge
-- (kind 'challenge', the feed's on_ball_engagement); passing options and
-- off-ball runs are not kept. event_no numbers the kept rows in the file's
-- order, a stable tie-break for rows on the same frame.
--
-- Coordinates come out in the pitch frame (metres from the centre spot, x
-- along the length, y along the width). The feed gives them normalised to
-- the team's attacking direction (+x = the goal they attack), so a
-- right-to-left attack is rotated back through 180 degrees: both axes flip.
-- attack_dir keeps the direction (+1 attacks +x), so attack_dir * x recovers
-- the attacking frame where a rule needs it. The feed's 'True'/'False'
-- strings (or 'true'/'false', re-saved) become real booleans here, once.
-- The scores are NULL for a player the roster lacks: his team is unknown,
-- and guessing it swapped the running score.
CREATE TABLE events_t AS
WITH raw AS (
  SELECT row_number() OVER () AS event_no, *
  FROM read_csv('events.csv', header = true, all_varchar = true)
  WHERE event_type IN ('player_possession', 'on_ball_engagement')
),
ev AS (
  SELECT event_no,
         CASE event_type WHEN 'player_possession' THEN 'possession' ELSE 'challenge' END AS kind,
         CAST(frame_start AS INT) AS frame_start,
         CAST(frame_end AS INT) AS frame_end,
         CAST(minute_start AS INT) * 60 + CAST(second_start AS INT) AS clock_s,
         CAST(period AS TINYINT) AS period,
         CAST(player_id AS INT) AS player_id,
         CAST(NULLIF(player_in_possession_id, '') AS INT) AS opponent_id,
         CASE WHEN ends_with(start_type, 'interception') THEN 'interception'
              WHEN ends_with(start_type, 'reception')    THEN 'reception'
              WHEN start_type = 'recovery'               THEN 'recovery'
              WHEN start_type = 'keep_possession'        THEN 'keep'
         END AS start_type,
         CASE end_type
              -- a possession ends with
              WHEN 'pass'            THEN 'pass'
              WHEN 'shot'            THEN 'shot'
              WHEN 'clearance'       THEN 'clearance'
              WHEN 'possession_loss' THEN 'loss'
              WHEN 'foul_suffered'   THEN 'fouled'
              -- a challenge ends with
              WHEN 'direct_regain'       THEN 'regain'
              WHEN 'direct_disruption'   THEN 'disruption'
              WHEN 'foul_committed'      THEN 'foul'
              WHEN 'indirect_regain'     THEN 'indirect_regain'
              WHEN 'indirect_disruption' THEN 'indirect_disruption'
         END AS end_type,
         regexp_replace(NULLIF(game_interruption_before, ''), '_(for|against)$', '') AS restart_before,
         coalesce(ends_with(game_interruption_before, '_against'), FALSE) AS restart_before_against,
         regexp_replace(NULLIF(game_interruption_after, ''), '_(for|against)$', '') AS restart_after,
         coalesce(ends_with(game_interruption_after, '_against'), FALSE) AS restart_after_against,
         coalesce(lower(is_header) = 'true', FALSE)    AS header,
         coalesce(lower(high_pass) = 'true', FALSE)    AS high,
         coalesce(lower(one_touch) = 'true', FALSE)    AS one_touch,
         coalesce(lower(hand_pass) = 'true', FALSE)    AS hand,
         coalesce(lower(carry) = 'true', FALSE)        AS carry,
         coalesce(lower(lead_to_goal) = 'true', FALSE) AS goal,
         CAST(CASE WHEN attacking_side = 'right_to_left' THEN -1 ELSE 1 END AS TINYINT) AS attack_dir,
         CAST(NULLIF(x_start, '') AS DOUBLE) AS xs,
         CAST(NULLIF(y_start, '') AS DOUBLE) AS ys,
         CAST(NULLIF(x_end, '') AS DOUBLE)   AS xe,
         CAST(NULLIF(y_end, '') AS DOUBLE)   AS ye,
         CAST(NULLIF(angle_of_engagement, '') AS DOUBLE) AS angle,
         CAST(NULLIF(team_score, '') AS INT)          AS team_score,
         CAST(NULLIF(opponent_team_score, '') AS INT) AS opponent_score
  FROM raw
)
SELECT CAST(e.event_no AS INT) AS event_no,
       e.kind, e.frame_start, e.frame_end, e.clock_s, e.period,
       p.team_id, e.player_id, e.opponent_id,
       e.start_type, e.end_type,
       e.restart_before, e.restart_before_against,
       e.restart_after, e.restart_after_against,
       e.header, e.high, e.one_touch, e.hand, e.carry, e.goal,
       e.attack_dir * e.xs AS x_start, e.attack_dir * e.ys AS y_start,
       e.attack_dir * e.xe AS x_end,   e.attack_dir * e.ye AS y_end,
       e.attack_dir, e.angle,
       CAST(CASE WHEN p.team_id IS NULL THEN NULL WHEN p.team_id = 1 THEN e.team_score ELSE e.opponent_score END AS TINYINT) AS home_score,
       CAST(CASE WHEN p.team_id IS NULL THEN NULL WHEN p.team_id = 1 THEN e.opponent_score ELSE e.team_score END AS TINYINT) AS away_score
FROM ev e LEFT JOIN players_t p ON p.player_id = e.player_id
ORDER BY e.event_no;
