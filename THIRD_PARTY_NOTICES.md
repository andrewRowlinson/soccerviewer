# Third-party notices

soccerviewer's own source code is MIT licensed — see [LICENSE](LICENSE).

This file lists the third-party components that are distributed with this
repository and with the deployed site, together with their full license texts.

Contents:

1. [3D assets (`match/assets/*.glb`, `mined_clips.json`)](#1-3d-assets) — public domain (the Unlicense and CC0 1.0); MIT for the mined clips
2. [three.js](#2-threejs) — MIT
3. [DuckDB and DuckDB-Wasm](#3-duckdb-and-duckdb-wasm) — MIT
4. [SkillCorner tracking data](#4-skillcorner-tracking-data) — not distributed

---

## 1. 3D assets

### Skeleton and animations (`clips.glb`)

The player skeleton, its animation clips and the generated body inside
`clips.glb` (including the textures embedded in that file) derive from the
game assets of
[GameplayFootball](https://github.com/BazkieBumpercar/GameplayFootball) by
Bastiaan Konings Schuiling, as distributed in
[Google Research Football](https://github.com/google-research/football)
(`third_party/gfootball_engine`). Both sources release those assets into the
public domain under the Unlicense (text below); the conversion to glTF made
for soccerviewer is covered by this repository's MIT license. The pitch,
goals and sky are generated procedurally by `match/graphics.js` and are not
derived from those assets.

### Player model (`player.glb`)

The player's body, face, eyes, hair, eyebrows and eyelashes, with the skin,
eye, hair, eyebrow and eyelash textures embedded in `player.glb`, derive from
the [MakeHuman](http://www.makehumancommunity.org) system assets
(`makehuman_system_assets_cc0`: the MakeHuman base mesh, the skin
"Young caucasian male 2", the "High-poly" brown eyes, the hair "short02",
"eyebrow001" and "eyelashes01"). The MakeHuman community releases those
assets under the
[Creative Commons CC0 1.0 Universal](https://creativecommons.org/publicdomain/zero/1.0/)
public domain dedication:

```
To the extent possible under law, the MakeHuman team has waived all copyright
and related or neighboring rights to the MakeHuman system assets. This work is
published from: Sweden.
https://creativecommons.org/publicdomain/zero/1.0/
```

The spectators in `crowd.png` are renders of this same body, and
`kit_folds.webp` is a cloth simulation over its kit; both were made for
soccerviewer by the scripts in `scripts/blender/`.

The football boot model in `player.glb` is original work for soccerviewer.
The modifications made for soccerviewer (fitting the MakeHuman body to the
GameplayFootball skeleton, the kit shells, the baked ambient occlusion and
the glTF export) are covered by this repository's MIT license. The assets
were assembled with the GPL-licensed Blender add-on
[MPFB](https://static.makehumancommunity.org/mpfb.html), which is a tool only:
no MPFB code is distributed with this repository or the site.

### Mined motion clips (`mined_clips.json`)

The walk, run, sprint, backpedal, sidestep, standing-turn and turn-with-the-ball clips in `match/assets/mined_clips.json`
are averaged joint trajectories computed by `scripts/mine_clips.mjs` from the
body-pose data that SkillCorner publishes for its open matches
([SkillCorner/opendata-bodypose](https://huggingface.co/datasets/SkillCorner/opendata-bodypose),
matches 1925299 and 1996435). SkillCorner releases its open data under the MIT License:

```
The MIT License

Copyright (c) 2020 SkillCorner. https://skillcorner.com

Permission is hereby granted, free of charge, to any person obtaining a copy
of this software and associated documentation files (the "Software"), to deal
in the Software without restriction, including without limitation the rights
to use, copy, modify, merge, publish, distribute, sublicense, and/or sell
copies of the Software, and to permit persons to whom the Software is
furnished to do so, subject to the following conditions:

The above copyright notice and this permission notice shall be included in
all copies or substantial portions of the Software.

THE SOFTWARE IS PROVIDED "AS IS", WITHOUT WARRANTY OF ANY KIND, EXPRESS OR
IMPLIED, INCLUDING BUT NOT LIMITED TO THE WARRANTIES OF MERCHANTABILITY,
FITNESS FOR A PARTICULAR PURPOSE AND NONINFRINGEMENT. IN NO EVENT SHALL THE
AUTHORS OR COPYRIGHT HOLDERS BE LIABLE FOR ANY CLAIM, DAMAGES OR OTHER
LIABILITY, WHETHER IN AN ACTION OF CONTRACT, TORT OR OTHERWISE, ARISING FROM,
OUT OF OR IN CONNECTION WITH THE SOFTWARE OR THE USE OR OTHER DEALINGS IN
THE SOFTWARE.
```

No frame of the pose data itself is distributed: the file holds only the
averaged motion of tens to thousands of strides and turns, with no player
identifiable in it.

### The Unlicense (GameplayFootball assets)

```
This is free and unencumbered software released into the public domain.

Anyone is free to copy, modify, publish, use, compile, sell, or
distribute this software, either in source code form or as a compiled
binary, for any purpose, commercial or non-commercial, and by any
means.

In jurisdictions that recognize copyright laws, the author or authors
of this software dedicate any and all copyright interest in the
software to the public domain. We make this dedication for the benefit
of the public at large and to the detriment of our heirs and
successors. We intend this dedication to be an overt act of
relinquishment in perpetuity of all present and future rights to this
software under copyright law.

THE SOFTWARE IS PROVIDED "AS IS", WITHOUT WARRANTY OF ANY KIND,
EXPRESS OR IMPLIED, INCLUDING BUT NOT LIMITED TO THE WARRANTIES OF
MERCHANTABILITY, FITNESS FOR A PARTICULAR PURPOSE AND NONINFRINGEMENT.
IN NO EVENT SHALL THE AUTHORS BE LIABLE FOR ANY CLAIM, DAMAGES OR
OTHER LIABILITY, WHETHER IN AN ACTION OF CONTRACT, TORT OR OTHERWISE,
ARISING FROM, OUT OF OR IN CONNECTION WITH THE SOFTWARE OR THE USE OR
OTHER DEALINGS IN THE SOFTWARE.

For more information, please refer to <https://unlicense.org>
```

## 2. three.js

[three.js](https://threejs.org) is bundled into the built site.

```
The MIT License

Copyright © 2010-2026 three.js authors

Permission is hereby granted, free of charge, to any person obtaining a copy
of this software and associated documentation files (the "Software"), to deal
in the Software without restriction, including without limitation the rights
to use, copy, modify, merge, publish, distribute, sublicense, and/or sell
copies of the Software, and to permit persons to whom the Software is
furnished to do so, subject to the following conditions:

The above copyright notice and this permission notice shall be included in
all copies or substantial portions of the Software.

THE SOFTWARE IS PROVIDED "AS IS", WITHOUT WARRANTY OF ANY KIND, EXPRESS OR
IMPLIED, INCLUDING BUT NOT LIMITED TO THE WARRANTIES OF MERCHANTABILITY,
FITNESS FOR A PARTICULAR PURPOSE AND NONINFRINGEMENT. IN NO EVENT SHALL THE
AUTHORS OR COPYRIGHT HOLDERS BE LIABLE FOR ANY CLAIM, DAMAGES OR OTHER
LIABILITY, WHETHER IN AN ACTION OF CONTRACT, TORT OR OTHERWISE, ARISING FROM,
OUT OF OR IN CONNECTION WITH THE SOFTWARE OR THE USE OR OTHER DEALINGS IN
THE SOFTWARE.
```

## 3. DuckDB and DuckDB-Wasm

[DuckDB-Wasm](https://github.com/duckdb/duckdb-wasm) is bundled into the built
site, and the [DuckDB](https://duckdb.org) `json` and `parquet` extensions are
vendored as WebAssembly binaries in `public/duckdb-ext/` and served with the
deployed site. Both are MIT licensed:

```
Copyright 2018-2026 Stichting DuckDB Foundation

Permission is hereby granted, free of charge, to any person obtaining a copy of
this software and associated documentation files (the "Software"), to deal in
the Software without restriction, including without limitation the rights to use,
copy, modify, merge, publish, distribute, sublicense, and/or sell copies of the
Software, and to permit persons to whom the Software is furnished to do so,
subject to the following conditions:

The above copyright notice and this permission notice shall be included in all
copies or substantial portions of the Software.

THE SOFTWARE IS PROVIDED "AS IS", WITHOUT WARRANTY OF ANY KIND, EXPRESS OR
IMPLIED, INCLUDING BUT NOT LIMITED TO THE WARRANTIES OF MERCHANTABILITY,
FITNESS FOR A PARTICULAR PURPOSE AND NONINFRINGEMENT. IN NO EVENT SHALL
THE AUTHORS OR COPYRIGHT HOLDERS BE LIABLE FOR ANY CLAIM, DAMAGES OR OTHER
LIABILITY, WHETHER IN AN ACTION OF CONTRACT, TORT OR OTHERWISE, ARISING
FROM, OUT OF OR IN CONNECTION WITH THE SOFTWARE OR THE USE OR OTHER
DEALINGS IN THE SOFTWARE.
```

## 4. SkillCorner tracking data

No tracking data is distributed with this repository or the deployed site;
users supply their own SkillCorner files, which stay in their browser. Open
sample data is available from
[SkillCorner opendata](https://github.com/SkillCorner/opendata) under its own
terms — check that repository before redistributing any of its data.
