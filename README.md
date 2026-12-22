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
| 🚁 and **tv** | overhead plan that follows the play (click again to swap ends; with a player picked it turns so their team attacks up the screen, and holds them in shot with the ball, rising when the two split), and the broadcast angle |
| **moments** | jump to goals, shots and set pieces |
| **names** | label every player; hovering a player names them too |
| **player…** and 🧍 | with body pose: what a player can see, from above and through their eyes (see below) |
| **markers** | the icons above the players on or off (`?markers=0` starts without them); what they mean is below |
| **stadium** | the stands, boards and corner flags on or off |
| **●** or `R` | make a video of what you see (see below) |
| **raw**, **camera**, **pose** | see below |

## What you are looking at

SkillCorner tracking is derived from the broadcast feed at 10 frames per
second. Coordinates can be wrong or inconsistent. soccerviewer corrects some of this, for example by snapping the ball to the feet or head of whoever is
in possession.

With body-pose data loaded, each body follows the joints SkillCorner resolved, so a keeper's dive and a thrower's arms over the head come from the data; the model keeps its own limb lengths and takes only the directions. The double green marker above a player means the body is pose data; a single yellow marker means only the position is. The **pose** button shows the joints themselves. Where the joints drop out, the body blends back to the animation clips.

The **raw** button shows the feed as recorded, to compare with the corrected version. The ball and the players follow the tracked positions with no smoothing, so kicks may miss. Posed bodies stand where the pose data puts them, at its own heights: nothing is set down on the turf, moved onto the tracked position or kept out of the body. The model's legs are longer than most players', so its feet often sink into the grass where the feed's do not. Tick **pose** as well to see the feed's exact joints, and judge the feed by those.

The **camera** button shades the part of the pitch the broadcast could not see.
The position of anyone standing in the shade is an extrapolated guess, which is also what the ✕ mark above a player means.

Some edits remain even in raw mode:

- Where the broadcast cut away, there is no data at all. The timeline skips
  those gaps, so it covers tracked play only.
- A ball with no recorded height is drawn on the turf.
- With body-pose data, the body is our model, not the player's own: it takes the hips' place and the direction of every limb from the feed, and keeps its own limb lengths.
- Without body-pose data, poses, animations and the direction players face derive from x/y positions. The walk, the run, the sprint, the sidestep, the backpedal and the standing turns (with and without the ball) are real ones all the same: averaged from tens to thousands of strides and turns in SkillCorner's open body-pose data (`scripts/mine_clips.mjs`), and retargeted onto the player at load; the rest of the animations are game clips.
- Positions are interpolated between frames for smooth playback.

## Recording a clip

Press the red **●** beside the views, watch, and press it again (it is a **■** meanwhile, with the time under it): the clip plays back and **save video** keeps it as an MP4, ready to post. It records whatever view is on (tv, 🚁, a player's eyes, your own angle), and you can move the camera, change views, jump or pause while it runs. The red frame shows what will be in the video.

The **▾** under it has the options: wide (1920 × 1080), square (1080 × 1080) or tall (1080 × 1920); low, standard or best quality, which mostly decides how sharp the grass is and how big the file; the score, clock and names on or off; a caption; and **record a whole moment**, which goes to a goal, shot or set piece, films it from the run-up to a few seconds after, and stops by itself. For the cleanest picture switch the **markers** off first. In a square or tall video **tv** follows the ball, since the broadcast's full width would leave the players tiny.

It is not a screen capture. The match moves on exactly one video frame (1/30 s) for each picture drawn, once its data is loaded, so a slow computer takes longer but the video is just as smooth. Keep the tab in view: a hidden one pauses the recording. Clips stop at three minutes and have no sound.

The browser's own H.264 encoder does the work (WebCodecs), on your device; nothing is uploaded. Where a browser has none, the button does not appear.

## Through a player's eyes

With body-pose data the bar grows a **player…** menu: both teams, each player with their lineup role (GK, LCB, DM, LW, CF…; a substitute is "sub"), those off the pitch greyed, a ● on those with body pose right now. Pick a player there, or click one on the pitch, and two pictures of what they can see follow.

From above, in any view, the pitch shades by what they can see: clear where they can make out detail, a light shade to the edge of vision, dark out of view, their gaze drawn as a line. Every other player carries a counter: how long since the picked player last had them in view, meaning at least in the edge of vision, within 90° of the head's line, where a runner in a kit is plenty to pass to. **● now** is clear sight this moment and **◐ now** the edge of vision; a bare time says the player is out of view, and how long since they were last in it; **—** not in view in the last 30 s; **?** no head data. The colour ages with the number: white within 3 s, amber to 8 s, red beyond. The **camera** shade stands down while a player is picked, since the two would fight on the turf. The chip at the top names the picked player, and its arrow points the way their team attacks, turned to the screen: up the 🚁 plan, which turns to put their attacking end at the top, left or right on **tv**, and through their eyes a compass, where an arrow pointing down says the goal is behind them. (A team's end is read from where its keeper stands.)

The 🧍 button looks out of their head: the scene rendered all round the eye point and laid out as the visual field itself, about 200° across, 60° up and 75° down, sharp over the middle and a little soft toward the edge, in full colour out to the limit of the field and black beyond it. The retina resolves far less than this off the axis and sees little colour out there, but a picture blurred and greyed as the retina resolves reads as a bad lens rather than as vision (a referee's head camera, sharp and coloured to its corners, looks more like looking), so the shape of the field alone says where their vision ends. The faint ring marks the 30° cone the counters measure. `Esc`, 🚁 or **tv** leave it; `Esc` again, a second click on the player or the menu's top entry drops the pick. How the periphery should look is a judgement, so each layer is a URL parameter on the match page: `eyeblur` (degrees a texel at the limit, default 0.6; 0 sharp, 3 retina-like), `eyeblurfrom` (where the softening starts, as a fraction of the way to the limit, 0.3; 0.05 for a fovea), `eyegrey` (how much colour drains by the limit, 0–1, default 0) and `eyegreyfrom` (0.3), `eyefade` (how far the picture runs out into black by the limit, 0–1, default 0) and `eyefadefrom` (0.5). A retina-style rendering is `?eyeblur=3&eyeblurfrom=0.05&eyegrey=0.8&eyefade=0.7`. (A perspective camera cannot draw a field this wide: `match/gaze.js` renders five faces of a cube map from the eye and composites them with a stereographic mapping.)

What counts as in view, and why:

- **Where they look.** The nose and the ears give the head's direction. The eyes' own movement within the head is not in the data; in natural looking the eyes stay within about ±15–20° of the head's line before the head turns, so the head's line stands in for the gaze. Which way is level is read off the data itself: in these keypoints the ear-to-eye line and the ear-to-nose line are 15° apart with almost no spread, and the ear-to-eye line is taken as level. That puts the median head in a match 11° below level, as players watching the ball and the ground ahead should be; the true figure may be out by about 5°.
- **Clear sight: within 30° of the head's line, its pitch held within 15° of level.** A player there can be fixated without a head turn, or lies in the parafovea of such a fixation, where identity, number and detail are available. The eyes glance up and down within the head as freely as sideways, so a player looking down at the ball at his feet still reads the pitch ahead of him, and the pitch is the least trustworthy part of the head frame (the nose keypoint swings it 10–20° between neighbouring samples): the clear-sight cone and the edge of vision hang on the head's line with its pitch held within the eyes' range of level, while the field's limit, set by the brow and the cheek, keeps the head's own line. A sighting in either zone has to hold for 0.1 s, a fixation rather than a one-sample flicker of the head; the counters count time since the player was last in view at all, and the time since the last clear, unoccluded sight is kept alongside.
- **The edge of vision, "in view": out to 90°.** Shape, motion and, over a kit-sized patch, colour are perceived but no detail: letter acuity falls as 1 + E/E₂ with E₂ near 1°, so a shirt number is gone by 10°, while colour holds to about 50° for large stimuli, red–green fading first. The retina's own band ends near 60°; the extra 30° stands in for the head turn on the shoulders that this pose data does not register. Over a match the keypoint head stays within 60° of the shoulder line 99.7% of the time, so the scans players make over a shoulder several times a minute are not in the data, and a player 60–90° off the measured line is one such turn away. The match's passes are the check rather than the fit, since a pass proves awareness, not sight: with the passer's head in the data over the five seconds before the kick, the receiver had been within 60° of the line for 61% of passes and within 90° for 83%, and most of the rest are back-passes to the keeper or a centre-back, which no visual band should be asked to cover. `await __viewer.scanPasses()` in the match page's console runs that check on any match (`scanPasses` in `match/gaze.js`), to see whether the band still holds on another match or another pose source.
- **The field: about 100° to either side, 60° up (the brow), 75° down (the cheek).** The oval through those limits is the shape of the eye-view picture, black beyond it. It is not a zone of its own: past 90° a player is out of view, on the turf and in the counters alike. (The strip between 90° and the field's edge, where only motion registers, was too thin to read.)
- **Occlusion.** A nearer player on the line of sight hides the target; a clear sight is downgraded to the edge of vision.
- **No head data.** When the picked player's joints are missing for more than half a second the gaze is unknown: the field dims all over (as the camera shade does with no camera solve), the eye view dims and greys, the counters carry a **?**, and the last head pose rides on the body, turning as it turns, so the picture neither freezes nor swings round to wherever the body faces. The dimming takes a moment and lifts at once, so joints that drop out for a second at the edge of the broadcast picture barely show. Players off the pitch cannot be picked.
- **History.** A seek or a broadcast cut throws the counters away and reads the last 30 s back from the data, stopping at a cut: what a player saw while the broadcast was away is not known. A held rewind drops the sightings that now lie ahead of the playhead and reads the history back once it stops.

What it leaves out: eye movement within the head, head movement on the shoulders beyond what the keypoints show (see the edge of vision), distance (a player 60 m away in clear sight counts as seen), attention (looking is not seeing) and the binocular detail of the nasal field. Scanning studies find a scan takes about 0.4 s and few scans hold a fixation, so a brief clear sight is a glimpse, not a read.

Sources: visual field extents, NCBI Clinical Methods ["Visual Fields"](https://www.ncbi.nlm.nih.gov/books/NBK220/) and [Wikipedia](https://en.wikipedia.org/wiki/Visual_field), with Strasburger's [review](https://pmc.ncbi.nlm.nih.gov/articles/PMC11073400) and its [correction](https://www.ncbi.nlm.nih.gov/pmc/articles/PMC11033599/) on the temporal extent; eye-in-head range, Stahl (1999) ["Amplitude of human head movements associated with horizontal saccades"](https://link.springer.com/doi/10.1007/s002210050715), Exp Brain Res 126:41–54, and Stahl (2001), Exp Brain Res 136:200–210; acuity with eccentricity, Strasburger, Rentschler & Jüttner (2011) "Peripheral vision and pattern recognition: a review", J Vis 11(5):13, and Horton & Hoyt (1991) on cortical magnification; colour in the periphery, Hansen, Pracejus & Gegenfurtner (2009) ["Color perception in the intermediate periphery of the visual field"](https://pmc.ncbi.nlm.nih.gov/articles/PMC2871866), J Vis 9(4):26; scanning in football, Aksum et al. (2021) ["Scanning activity in elite youth football players"](https://journals.plos.org/plosone/article?id=10.1371%2Fjournal.pone.0244118), PLOS ONE 16(1):e0244118, Aksum et al. (2020) ["What do football players look at?"](https://www.frontiersin.org/articles/10.3389/fpsyg.2020.562995/full), Front Psychol 11:562995, McGuckian et al. (2018) ["Don't turn blind!"](https://www.ncbi.nlm.nih.gov/pmc/articles/PMC6295565/), Front Psychol 9:2520, and McGuckian et al. (2020) on the constraints on exploration; attention under pressure, Wilson, Vine & Wood (2009), J Sport Exerc Psychol 31:152–168; natural head position, Moorrees & Kean (1958), Am J Phys Anthropol 16:213–234.

## The common format

The match page never reads a provider's files. The landing page converts them once, in the browser, into four Parquet tables cached beside each match in the browser's own storage, and the viewer reads only those. Another provider means another converter that writes the same tables; the viewer does not change.

| table | one row per | columns |
| --- | --- | --- |
| `matches.parquet` | match | `match_id`, `provider`, `fps`, `n_frames`, `pitch_length`, `pitch_width`, then for each team `home_` or `away_` + `name`, `acr` (the three-letter code), `kit` and `number` (shirt and number colours), `score`; `schema_version` |
| `players.parquet` | player | `player_id`, `team_id`, `number`, `name`, `gk`, `role` (the lineup role as the feed abbreviates it: GK, RB, LCB, DM, AM, LW, CF…, `SUB` for a substitute) |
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
| `match/collisions.js` | what a body may not pass through, once the clip or the tracked pose is on a player: each arm is turned by the least that clears the shirt and shorts, and the body is lifted by however far its lowest boot is under the turf; off in **raw** |
| `match/turf.js` | standing blades of grass near a low camera, carrying the ground's stripes, lines and shadows; none from higher up, or while the **camera** or **player** shading is on the turf |
| `match/stadium.js` | the ground around the pitch: boards, stands, roof and corner flags, cut away wherever they would hide the pitch; scenery, not data. The **stadium** checkbox turns it off, and `?stadium=0` starts without it |
| `match/clips.js` | the animation clips, and the timing that lands each clip's contact on the event frame |
| `match/kits.js`, `match/markers.js` | shirt colours and textures; the markers and labels above the head |
| `match/players.js` | the one body from the two model files, then the 22 players |
| `match/animate.js` | what each player's body does this frame: the clip, where he stands, which way he faces |
| `match/ball.js` | the ball: along its track, at the feet, in the thrower's hands, into the net |
| `match/effects.js` | rings, trails and shading on the pitch |
| `match/camera.js` | how the viewing camera moves: W A S D, 🚁, tv, the glide after a moments jump |
| `match/pose.js`, `match/pose-store.js`, `match/pose-worker.js` | body pose from the data: the driver that lays the joints over the bodies, the cache, the converter |
| `match/gaze.js` | what a player can see, with body pose: the head frame and the visual field, the shade on the turf and the sighting counters, the view through their eyes |
| `match/record.js`, `match/mp4.js`, `match/time.js` | the record button: the options, the encoder and the finished clip; the MP4 file writer; the clock the fades run on, which a recording steps frame by frame |
| `match/mined.js`, `scripts/mine_clips.mjs` | the clips mined from the body-pose data: the miner that averages them into `match/assets/mined_clips.json`, and the loader that retargets them onto the skeleton |
| `viewer/index.html` | the clip viewer: one player on the centre spot playing any clip the match page can play |
| `match/assets/` | the model files: the body, the clips, the ball, and the mined clips; the kit's cloth folds |
| `scripts/blender/` | the Blender scripts that simulate and bake `kit_folds.webp`, from the fitted player scenes (`player_fit.blend` and the dressed copy its kit build saves, not in this repo) |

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
