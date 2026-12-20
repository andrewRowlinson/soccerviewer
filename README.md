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
| `W A S D` | glide across the pitch |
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
- Without body-pose data, poses, animations and the direction players face derive from x/y positions.
- Positions are interpolated between frames for smooth playback.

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
- Open tracking data is available from [SkillCorner opendata](https://github.com/SkillCorner/opendata), and body-pose data for two of its matches from [SkillCorner opendata-bodypose](https://huggingface.co/datasets/SkillCorner/opendata-bodypose).
- Built with [Claude Code](https://claude.com/claude-code), supported by
  Anthropic's open-source [maintainer program](https://claude.com/contact-sales/claude-for-oss).
