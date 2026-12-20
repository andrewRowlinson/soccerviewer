# soccerviewer

Watch football tracking data in your browser as a 3D match replay. Add SkillCorner's body-pose data and the players' bodies follow the data too.

You can try it yourself on my **[GitHub Pages site](https://andrewrowlinson.github.io/soccerviewer/)**. If you add your own SkillCorner data, it is converted and cached locally in your browser and not uploaded anywhere.

From Andrew Rowlinson, the creator of [mplsoccer](https://github.com/andrewRowlinson/mplsoccer).

## What you need

You need three files from a SkillCorner match, and can add a fourth:

| file | what it is |
| --- | --- |
| `*_match.json` | teams, players, kit colors, pitch size |
| `*_tracking_extrapolated.jsonl` | the positions, 10 per second |
| `*_dynamic_events.csv` | passes, shots, possessions, restarts |
| `*.jsonl.zip` or `*.jsonl.gz`, optional | body pose: 29 joints per player, 25 per second |

The filenames don't matter; the files are identified by their contents. Drop them together on the landing page, or drop a body-pose file on its own once its match is on the device. A full match's body-pose file is about 600 MB; it is converted once, in the browser, into a cache beside the match. The landing page lists the matches on the device, where you can download the converted Parquet or remove them.

If you don't have any SkillCorner tracking data, you can download some from their [open data](https://github.com/SkillCorner/opendata/tree/master/data); body pose for two of those matches is on [Hugging Face](https://huggingface.co/datasets/SkillCorner/opendata-bodypose).

## Run it yourself

```bash
git clone https://github.com/andrewRowlinson/soccerviewer.git
cd soccerviewer
npm ci             # also fetches the DuckDB extensions the app serves itself
npm start          # open @ http://localhost:8323
```

`npm` comes with Node.js, install Node from [nodejs.org/en/download](https://nodejs.org/en/download).

While editing, `npm run dev` serves the source at http://localhost:8322 and reloads the page as files change.

## Publish the site

The live site is the `gh-pages` branch, built from whatever commit is checked out. Commit your changes on `main` (and push them), then:

```bash
scripts/deploy-pages.sh
```

The script builds the committed HEAD, commits the result to `gh-pages` and pushes it; there is nothing to run afterwards. It refuses to run with uncommitted changes (set `ALLOW_DIRTY=1` to publish HEAD and ignore them), and it needs `node_modules` and the DuckDB extensions from `npm ci`.

## Controls

| key or button | what it does |
| --- | --- |
| `space` | play / pause |
| `drag`, `scroll`, `right-drag` | orbit, zoom, pan |
| `W A S D` | glide across the pitch (`Shift` for double pace) |
| `←` `→` or `‹ ›` | tap: a frame back / on · hold: rewind / run at the play speed |
| 🚁 and **tv** | overhead plan that follows the play (click again to swap ends), and the broadcast angle |
| **moments** | jump to goals, shots and set pieces |
| **names** | label every player; hovering a player names them too |
| **raw**, **camera**, **pose** | see below |

## What you are looking at

SkillCorner tracking is derived from the broadcast feed at 10 frames per
second. Coordinates can be wrong or inconsistent. soccerviewer corrects some of this, for example by snapping the ball to the feet or head of whoever is
in possession.

With body-pose data loaded, each body follows the joints SkillCorner resolved, so a keeper's dive and a thrower's arms over the head come from the data; the model keeps its own limb lengths and takes only the directions. The double green marker above a player means the body is pose data; a single yellow marker means only the position is. The **pose** button shows the joints themselves. Where the joints drop out, the body blends back to the animation clips.

The **raw** button turns the corrections off, so players and the ball follow the tracked positions as recorded: no ball snapping, so kicks may miss. Body pose stays on, being tracked data itself, which is why in raw mode the ball can hang beside a thrower whose hands are already up.

The **camera** button shades the part of the pitch the broadcast could not see.
The position of anyone standing in the shade is an extrapolated guess, which is also what the ✕ mark above a player means.

Some edits remain even in raw mode:

- Where the broadcast cut away, there is no data at all. The timeline skips
  those gaps, so it covers tracked play only.
- Throw-in takers are placed on the touchline when they are not tracked.
- The ball motion is lightly smoothed. The ball never sinks below the turf, and frames with no recorded height are treated as ground level.
- Without body-pose data, poses, animations and the direction players face derive from x/y positions. The walk, the run, the sprint, the sidestep, the backpedal and the standing turns (with and without the ball) are real ones all the same: averaged from tens to thousands of strides and turns in SkillCorner's open body-pose data (`scripts/mine_clips.mjs`), and retargeted onto the player at load; the rest of the animations are game clips.
- Positions are interpolated between frames for smooth playback.

## The common format

The match page never reads a provider's files. The landing page converts them once, in the browser, into four Parquet tables cached beside each match in the browser's own storage, and the viewer reads only those. Another provider means another converter that writes the same tables; the viewer does not change.

| table | one row per | columns |
| --- | --- | --- |
| `matches.parquet` | match | `match_id`, `provider`, `fps`, `n_frames`, `pitch_length`, `pitch_width`, then for each team `home_` or `away_` + `name`, `acr` (the three-letter code), `kit` and `number` (shirt and number colours), `score`; `schema_version` |
| `players.parquet` | player | `player_id`, `team_id`, `number`, `name`, `gk` |
| `frames.parquet` | player per tracked frame; the ball is `player_id` 0 | `seq`, `frame_id`, `period`, `time_s`, `player_id`, `team_id`, `x`, `y`, `z`, `detected`, `has_ball`, the broadcast footprint corners `cam_tlx` … `cam_bly`, `source`, `schema_version` |
| `events.parquet` | possession or challenge | `event_no`, `kind`, `frame_start`, `frame_end`, `clock_s`, `period`, `team_id`, `player_id`, `opponent_id`, `start_type`, `end_type`, `restart_before` and `restart_after` (each with an `_against` flag), `header`, `high`, `one_touch`, `hand`, `carry`, `goal`, `x_start`, `y_start`, `x_end`, `y_end`, `attack_dir`, `angle`, `home_score`, `away_score` |

The conventions every table keeps:

- Coordinates are pitch metres with the origin at the centre spot: `x` along the length, `y` along the width, `z` up. `matches.parquet` carries the pitch size, and `match/pitch.js` is the one place that maps these onto the 3D world: a standard 105 × 68 m model that other sizes are scaled onto by their length. Event coordinates are in the same frame, not relative to the attacking direction; `attack_dir` (+1 or −1 along `x`) says which way the team was attacking.
- Team ids: 1 is the home team, 2 the away team, 0 the ball.
- `frame_id` is the provider's frame number and `seq` counts the tracked frames. The timeline runs over `seq`; a jump in `frame_id` between neighbouring frames is a stoppage the broadcast cut away from.
- `time_s` is the feed clock, per period: the first half runs on past 45:00 in stoppage time and the second half restarts at exactly 45:00, extra time at 90:00 and 105:00. `clock_s` in the events is that clock at the event's start.
- `kind` is `possession` or `challenge`. A possession starts with a `reception`, `interception`, `recovery` or `keep`, and ends with a `pass`, `shot`, `clearance`, `loss` or `fouled`; a challenge ends with a `regain`, `disruption`, `foul`, `indirect_regain` or `indirect_disruption`; either is null where the provider did not say. Restarts are `throw_in`, `free_kick`, `goal_kick`, `corner` or `goal`, with the `_against` flag set when the restart went to the other side. The flags are real booleans.

Body pose is cached separately as `pose.json`, `pose.idx` and `pose.bin` (see `match/pose-store.js`): 29 joints per player at 25 frames per second, still in SkillCorner's layout.

The SkillCorner converter is `match/skillcorner-parser.sql` (the tracking, the roster and the match row) and `match/skillcorner-events.sql` (the events). `match/convert.js` runs them as they stand, and builds `events.parquet` for a match that was cached before it existed. The body-pose converter is `match/pose-worker.js`.

## Where the code lives

| file | what it is |
| --- | --- |
| `index.html` | the landing page: drop the files, convert them, list, download or remove the cached matches |
| `match/index.html` | the match page: the start-up steps in order, then the render loop; each step is a call into one of the modules below |
| `match/convert.js` | DuckDB in the browser, the converter and the cache |
| `match/skillcorner-parser.sql`, `match/skillcorner-events.sql` | SkillCorner's files into the common tables |
| `match/pitch.js` | pitch metres onto the 3D world |
| `match/ui.js` | the text and controls over the picture: team pills, score, clock, the bar with the playhead, the moments menu, help |
| `match/events.js` | what each player does at each event: throw-ins, the action clips and their frames, who is on the ball, ghost touches, keeper fumbles, challenges, goals to carry into the net |
| `match/moments.js` | the moments menu and the running score |
| `match/tracking.js` | the tracked positions, read in windows ahead of the playhead |
| `match/scene.js`, `match/graphics.js` | the stadium: scene, camera, renderer, controls; the sky, the grass, the goals and the kit shader |
| `match/clips.js` | the animation clips, and the timing that lands each clip's contact on the event frame |
| `match/kits.js`, `match/markers.js` | shirt colours and textures; the markers and labels above the head |
| `match/players.js` | the one body from the two model files, then the 22 players |
| `match/animate.js` | what each player's body does this frame: the clip, where he stands, which way he faces |
| `match/ball.js` | the ball: along its track, at the feet, in the thrower's hands, into the net |
| `match/effects.js` | rings, trails and shading on the pitch |
| `match/camera.js` | how the viewing camera moves: W A S D, 🚁, tv, the glide after a moments jump |
| `match/pose.js`, `match/pose-store.js`, `match/pose-worker.js` | body pose from the data: the driver that lays the joints over the bodies, the cache, the converter |
| `match/mined.js`, `scripts/mine_clips.mjs` | the clips mined from the body-pose data: the miner that averages them into `match/assets/mined_clips.json`, and the loader that retargets them onto the skeleton |
| `viewer/index.html` | the clip viewer: one player on the centre spot playing any clip the match page can play |
| `match/assets/` | the model files: the body, the clips, the ball, and the mined clips |

## Credits & licenses

soccerviewer is [MIT licensed](LICENSE). Full license texts for the
third-party components below are in
[THIRD_PARTY_NOTICES.md](THIRD_PARTY_NOTICES.md).

- The player's body, face, hair and eyes derive from the
  [MakeHuman](http://www.makehumancommunity.org) system assets, released
  under [CC0 1.0](https://creativecommons.org/publicdomain/zero/1.0/).
- The player skeleton and animations derive from the game assets of
  [GameplayFootball](https://github.com/BazkieBumpercar/GameplayFootball),
  as seen in [Google Research Football](https://github.com/google-research/football). Both projects released those assets into the public domain under [the Unlicense](https://unlicense.org).
- [DuckDB](https://duckdb.org) (MIT) [three.js](https://threejs.org) (MIT).
- Open tracking data is available from [SkillCorner opendata](https://github.com/SkillCorner/opendata), and body-pose data for two of its matches from [SkillCorner opendata-bodypose](https://huggingface.co/datasets/SkillCorner/opendata-bodypose) (MIT). The walk, run, sprint, sidestep, backpedal, turn and turn-with-the-ball clips are averaged from that body-pose data.
- Built with [Claude Code](https://claude.com/claude-code), supported by
  Anthropic's open-source [maintainer program](https://claude.com/contact-sales/claude-for-oss).
