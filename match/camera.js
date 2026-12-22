// How the viewing camera moves. OrbitControls (scene.js) do the drag, wheel
// and pinch; this adds the keyboard pan, the two view snaps on the #views
// buttons (🚁: an overhead plan that then scrolls to keep the ball in view;
// tv: the broadcast camera's real position, aimed and zoomed at what it was
// framing from the footprint columns) and the glide onto the play after a
// moments jump. A grab or a pan drops any follow mode.
//
// Per frame: applyPan(dt) and tickSnap(dt) before the playhead moves;
// recenterCamera() once the jump frame of a moments jump renders;
// tickFollow(...) after the ball is placed; clampAbovePitch() after
// controls.update(), since screen-space panning can drag the target under
// the turf.
import * as THREE from 'three';

// createCameraMoves({ camera, controls, picture, ball, players, match, pitch })
//   -> { applyPan, tickSnap, clampAbovePitch, recenterCamera, tickFollow, cutCamera }
export function createCameraMoves({ camera, controls, picture, ball, players, match, pitch }) {
  const { SCALE, HALF_L, toWorld } = pitch;
  // W A S D pan camera + target across the pitch (camera-relative). The arrows
  // drive the timeline instead (see the play controls)
  const keys = new Set();
  // A release can go unheard: in another window or pane, or while Cmd is down
  // (macOS sends no keyup then), and with Alt it comes under another name. So
  // losing the page or pressing one of those lets every key go
  const letGo = () => keys.clear();
  addEventListener('blur', letGo);
  document.addEventListener('visibilitychange', letGo);
  addEventListener('keydown', e => {
    if (e.metaKey || e.ctrlKey || e.altKey) { letGo(); return; }
    const k = e.key.toLowerCase();
    if (k === 'shift') keys.add(k);   // held with the keys: double pace
    if (['w','a','s','d'].includes(k)) {
      keys.add(k); e.preventDefault();
      // a pan drops follow modes, like a drag: otherwise the pan and the
      // follow fight over the target
      exitTv();
      heliFollow = false;
      snapA.t = 1;
    }
  });
  addEventListener('keyup', e => keys.delete(e.key.toLowerCase()));
  const panFwd = new THREE.Vector3(), panRight = new THREE.Vector3();
  function applyPan(dt) {
    if (!keys.size) return;
    camera.getWorldDirection(panFwd);
    panFwd.y = 0; panFwd.normalize();
    panRight.set(-panFwd.z, 0, panFwd.x);
    // 1.6 x the camera height a second (faster when zoomed out), at least
    // 13 m/s: a long ball crosses the pitch at 20 m/s and 0.9 x could not
    // catch it from a low view; Shift doubles it
    const step = Math.max(camera.position.y, 8) * 1.6 * (keys.has('shift') ? 2 : 1) * dt;
    const move = new THREE.Vector3();
    if (keys.has('w')) move.add(panFwd);
    if (keys.has('s')) move.sub(panFwd);
    if (keys.has('d')) move.add(panRight);
    if (keys.has('a')) move.sub(panRight);
    move.multiplyScalar(step);
    camera.position.add(move);
    controls.target.add(move);
  }
  // the polar clamp stops orbiting below the horizon, but screen-space panning
  // can drag the target under the turf and the camera follows
  function clampAbovePitch() {
    if (controls.target.y < 0.2) controls.target.y = 0.2;
    if (camera.position.y < 0.4) camera.position.y = 0.4;
  }
  // ---------- view snaps ----------
  // 🚁 glides to an overhead plan; clicking it again while overhead swaps which
  // goal is screen-top. The plan snap puts the camera a hair off vertical
  // along the pitch axis (goals at ±x): with OrbitControls' fixed +y up, that
  // nudge decides which goal lands screen-up.
  const snapA = { t: 1, fromP: new THREE.Vector3(), toP: new THREE.Vector3(),
                  fromT: new THREE.Vector3(), toT: new THREE.Vector3() };
  function snapTo(px, py, pz, tx, ty, tz) {
    snapA.fromP.copy(camera.position); snapA.toP.set(px, py, pz);
    snapA.fromT.copy(controls.target); snapA.toT.set(tx, ty, tz);
    snapA.t = 0;
  }
  function tickSnap(dt) {
    if (snapA.t >= 1) return;
    snapA.t = Math.min(1, snapA.t + dt / 0.45);
    const k = snapA.t * snapA.t * (3 - 2 * snapA.t);   // smoothstep
    camera.position.lerpVectors(snapA.fromP, snapA.toP, k);
    controls.target.lerpVectors(snapA.fromT, snapA.toT, k);
    heliLock.copy(controls.target);   // the snap moved it, not a pan
  }
  controls.addEventListener('start', () => { snapA.t = 1; exitTv(); });  // a grab cancels

  // ---------- tv: stand where the broadcast camera stood ----------
  // The frame's left and right edges, projected to the ground, are images of
  // the camera's own vertical lines and meet directly beneath it: on the
  // halfway line, ~35 m past the touchline, with 95% of frames agreeing
  // inside 5 m. A fixed main camera, so tv sits there and only pans and zooms.
  //
  // The height is a guess. Homography decomposition gives 18.5 m but a
  // position that contradicts the footprint (its 16:9 / centred-principal-
  // point assumptions do not hold), and fitting height with the position
  // pinned finds no interior minimum. 18 m is merely plausible.
  const TV_GROUND = { x: 0.10, y: -68.86 }, TV_HEIGHT = 18;
  const BASE_FOV = camera.fov;
  let tvFollow = false;
  const tvTarget = new THREE.Vector3(0, 0.2, 0);
  let tvFov = null;                                   // eased, null until first frame
  let tvJump = false;                                 // land framed, do not creep

  // Any grab, wheel or pinch drops out of follow and hands the camera back as
  // framed. Follow zooms by field of view (a fixed camera cannot dolly) while
  // OrbitControls zoom by distance, so the fov is converted into the distance
  // that frames the same picture at BASE_FOV; otherwise the view jumps on
  // the first touch.
  function exitTv() {
    if (!tvFollow) return;
    tvFollow = false;
    if (tvFov !== null) {
      const half = x => Math.tan(x * Math.PI / 360);
      const gap = camera.position.clone().sub(controls.target);
      const scale = half(tvFov) / half(BASE_FOV);
      camera.position.copy(controls.target).addScaledVector(gap, scale);
      camera.fov = BASE_FOV;
      camera.updateProjectionMatrix();
    }
    tvFov = null;
  }
  let planSign = 1;                          // which goal (±x) ends up screen-top
  document.querySelectorAll('#views button[data-view]').forEach(b => b.onclick = () => {
    b.blur();                       // the keys stay the viewer's (space = play, not this button again)
    if (b.dataset.view === 'tv') {
      // follow the broadcast: fixed camera, aim and zoom from the footprint
      exitTv();                       // clicking it again re-seats the camera
      heliFollow = false;
      tvFollow = true;
      snapA.t = 1;
      camera.position.set(TV_GROUND.x * SCALE, TV_HEIGHT * SCALE, -TV_GROUND.y * SCALE);
      return;
    }
    exitTv();
    const t = controls.target;
    let d = Math.max(camera.position.distanceTo(t), 25);
    // already hovering: swap which end is up, spinning round the target, and
    // keep the current zoom. Otherwise land at the default altitude (frames
    // 45 m of the 52.5 m goal-line-to-halfway down the pitch axis) centred
    // on the ball, the picked player's team attacking up the screen.
    if (camera.position.y > 0.97 * d) {
      planSign = -planSign;
      startTurn(-planSign * Math.PI / 2);
      heliFollow = true;
      heliLock.copy(t);
      return;
    }
    if (heliPick) { const want = attackSign(heliPick); if (want) { planSign = want; planKey = heliPick.slot + ':' + want; } }
    d = 22.5 / Math.tan(BASE_FOV * Math.PI / 360);
    const c = heliClip(ball.position.x + (heliAtk * HELI_LEAD * (1 - bar) - planSign * bar) * 22.5, ball.position.z, d);
    snapTo(c.x - planSign * d * 0.05, d, c.z, c.x, 0.2, c.z);
    heliFollow = true;
    heliLock.copy(snapA.toT);
  });

  // ---------- the way up: the picked player's team attacks up the screen ----------
  // Set when the pick or the half changes (a team's end is read from where
  // its keeper stands) while the hover is on; the 🚁 re-click still swaps
  // ends by hand, and that holds until the next pick or half. The turn
  // sweeps the camera round the target, so the picture spins the short way
  // rather than flipping as it crosses the pole.
  let heliPick = null, planKey = null, planTurn = null;      // planTurn: { t, az0, dAz }
  function attackSign(pl) {
    const gk = players.find(p => p.teamId === pl.teamId && p.gk && p.rig.visible);
    return gk ? -Math.sign(gk.rig.position.x) || 0 : 0;
  }
  function startTurn(az1) {
    const t = controls.target, az0 = Math.atan2(camera.position.x - t.x, camera.position.z - t.z);
    let dAz = az1 - az0;
    if (dAz > Math.PI) dAz -= 2 * Math.PI; else if (dAz < -Math.PI) dAz += 2 * Math.PI;
    planTurn = { t: 0, az0, dAz };
  }
  function tickPlan(dt, pick) {
    heliPick = pick;
    if (snapA.t < 1) { planTurn = null; return; }           // a glide is driving; it lands by planSign
    if (pick && heliFollow) {
      const want = attackSign(pick), key = pick.slot + ':' + want;
      if (want && key !== planKey) {
        planKey = key;
        if (want !== planSign) { planSign = want; startTurn(-want * Math.PI / 2); }
      }
    }
    if (!planTurn) return;
    planTurn.t = Math.min(planTurn.t + dt / 0.7, 1);
    const u = planTurn.t, s = u < 0.5 ? 2 * u * u : 1 - 2 * (1 - u) * (1 - u);   // ease in and out
    const az = planTurn.az0 + planTurn.dAz * s;
    const t = controls.target, h = Math.hypot(camera.position.x - t.x, camera.position.z - t.z);
    camera.position.x = t.x + Math.sin(az) * h;
    camera.position.z = t.z + Math.cos(az) * h;
    if (u >= 1) planTurn = null;
  }

  // ---------- heli follow: scroll the plan so the ball stays in view ----------
  // Fixed-altitude hover (bar the rise for a picked player, below). The ball is free inside the middle ~60% of the
  // frame; past that band the view slides just enough to bring it back to the
  // band's edge, eased. Zoom and orbit keep following; a pan drops it. The pan
  // is detected rather than hooked: if the target is not where the follow
  // last left it, something else moved it. The scroll is clipped to the pitch
  // plus a few metres of surround.
  let heliFollow = false;
  const heliLock = new THREE.Vector3();
  const HELI_EDGE = 4;                          // metres of surround allowed in frame
  // the control bar lies over the bottom of the picture (not while a clip is
  // recorded: the picture then stands clear of it), and a goal behind it
  // is not in view: bar is its share of the height, and the hover frames the
  // part above it, whose middle sits bar x halfV up the screen
  let bar = 0;
  const barEl = document.getElementById('bar');
  const readBar = () => { bar = barEl && !picture.shape ? Math.min(barEl.offsetHeight / innerHeight, 0.4) : 0; };
  if (barEl) new ResizeObserver(readBar).observe(barEl);
  addEventListener('resize', readBar);
  // up: the pitch axis's share of screen-up, +1 / -1 by which goal is on top
  function heliClip(x, z, dist, up = planSign) {
    const halfV = dist * Math.tan(camera.fov * Math.PI / 360);
    const halfH = halfV * camera.aspect;
    // screen-vertical is the pitch axis (x), screen-horizontal the width (z)
    const edge = HALF_L + HELI_EDGE;
    const lo = halfV * (1 - bar * (1 + up)) - edge, hi = edge - halfV * (1 - bar * (1 - up));
    const limZ = Math.max(0, match.pitch_width * SCALE / 2 + HELI_EDGE - halfH);
    return { x: lo > hi ? (lo + hi) / 2 : THREE.MathUtils.clamp(x, lo, hi), z: THREE.MathUtils.clamp(z, -limZ, limZ) };
  }
  const HELI_BAND = 0.4;                        // free zone, fraction of half-extent
  const HELI_KEEP = 0.75;                       // the ball itself never goes past this
  // The frame leads the play: the crosshair sits ahead of the ball in the
  // direction the team in possession is attacking. "Ahead" comes from where
  // that team's keeper stands, eased so a turnover swings rather than snaps.
  const HELI_LEAD = 0.4;                        // lead, fraction of half-extent
  let heliAtk = 0;                              // -1 / +1 along the pitch axis, eased
  const heliR = new THREE.Vector3(), heliF = new THREE.Vector3(), heliD = new THREE.Vector3();
  // With a player picked (gaze.js) the hover has two subjects, the ball and
  // the player: the bands take the span of the two, and when that span is
  // wider than the keep band at this height the hover rises just enough to
  // hold both, settling back to the height the user chose as they close up.
  // The user's own zoom is told from the follow's as a pan is: a distance
  // that is not where the follow left it is the wheel's.
  let heliDist = null, heliSetDist = null;
  // the move that brings the span [lo, hi] (offsets from the target along a
  // screen axis) inside ±band, or centres it when it does not fit
  const spanEx = (lo, hi, band) =>
    hi - lo > 2 * band ? (lo + hi) / 2 : lo < -band ? lo + band : hi > band ? hi - band : 0;
  function tickHeli(dt, sought, onBall, camMid, extra) {
    if (!heliFollow) return;
    // Prefer the broadcast footprint centre: it sits ahead of the ball in
    // whichever direction play is going, including the recycle back to the
    // keeper that no possession-based guess catches in time.
    if (camMid) {
      const off = camMid.x - ball.position.x;
      const want = THREE.MathUtils.clamp(off / 8, -1, 1);    // ±8 m ahead = full lead
      heliAtk += (want - heliAtk) * (sought ? 1 : Math.min(dt * 4, 1));
    } else if (onBall) {
      const gk = players.find(p => p.teamId === onBall.teamId && p.gk && p.rig.visible);
      if (gk) {
        const want = -Math.sign(gk.rig.position.x) || 0;
        heliAtk += (want - heliAtk) * (sought ? 1 : Math.min(dt * 1.5, 1));
      }
    }
    if (snapA.t < 1) return;                                  // the snap is driving
    if (controls.target.distanceToSquared(heliLock) > 1e-2) { heliFollow = false; return; }
    // ground-plane screen basis: right is the camera's right flattened; screen
    // "up" is the flattened view direction (for a near-vertical camera that is
    // the 0.05 nudge, which decides screen-up)
    camera.getWorldDirection(heliF);
    heliR.set(-heliF.z, 0, heliF.x).normalize();
    heliF.y = 0;
    if (heliF.lengthSq() < 1e-8) heliF.crossVectors(camera.up, heliR);
    heliF.normalize();
    let dist = camera.position.distanceTo(controls.target);
    if (heliSetDist === null || Math.abs(dist - heliSetDist) > 1e-3) heliDist = dist;   // the wheel's (or the snap's) choice
    const tanV = Math.tan(camera.fov * Math.PI / 360);
    // the subjects' offsets from the target along the screen axes: the ball
    // plain (the hard keep) and with its lead (the soft band), and the
    // picked player, who widens both spans
    const bx = ball.position.x - controls.target.x, bz = ball.position.z - controls.target.z;
    const bdx = bx * heliR.x + bz * heliR.z, bdz = bx * heliF.x + bz * heliF.z;
    const lead = heliAtk * HELI_LEAD * dist * tanV * (1 - bar);           // metres ahead along the pitch axis (x)
    const ldx = bdx + lead * heliR.x, ldz = bdz + lead * heliF.x;
    let edx = ldx, edz = ldz, kdx = bdx, kdz = bdz;
    if (extra) {
      const ex = extra.x - controls.target.x, ez = extra.z - controls.target.z;
      edx = kdx = ex * heliR.x + ez * heliR.z; edz = kdz = ex * heliF.x + ez * heliF.z;
      // the height that holds both inside the keep band, with a margin
      const needV = Math.max(Math.abs(bdx - edx) / 2 / (HELI_KEEP * camera.aspect),
                             Math.abs(bdz - edz) / 2 / (HELI_KEEP * (1 - bar))) * 1.08;
      const want = Math.min(Math.max(heliDist, needV / tanV), controls.maxDistance);
      if (Math.abs(want - dist) > 0.01) {
        const nd = sought ? want : dist + (want - dist) * Math.min(dt * (want > dist ? 3 : 1), 1);
        camera.position.sub(controls.target).multiplyScalar(nd / dist).add(controls.target);
        dist = nd;
      }
    }
    heliSetDist = dist;
    const halfH = dist * tanV * camera.aspect;
    const halfV = dist * tanV * (1 - bar), mid = dist * tanV * bar;   // the part above the control bar, and its middle
    const bandH = halfH * HELI_BAND, bandV = halfV * HELI_BAND;
    let exX = spanEx(Math.min(ldx, edx), Math.max(ldx, edx), bandH);
    let exZ = spanEx(Math.min(ldz, edz) - mid, Math.max(ldz, edz) - mid, bandV);
    // hard containment: whatever the lead thinks, neither the ball nor the
    // player gets past ~75% of the way to the frame edge. Covers a stale
    // attack direction by pulling the frame back at once; the lead then
    // catches up.
    const keepH = halfH * HELI_KEEP, keepV = halfV * HELI_KEEP;
    let hard = false;
    const hx = spanEx(Math.min(bdx, kdx), Math.max(bdx, kdx), keepH);
    const hz = spanEx(Math.min(bdz, kdz) - mid, Math.max(bdz, kdz) - mid, keepV);
    if (hx) { exX = hx; hard = true; }
    if (hz) { exZ = hz; hard = true; }
    if (!exX && !exZ) return;
    const k = sought ? 1 : Math.min(dt * (hard ? 8 : 4), 1);
    heliD.set(0, 0, 0).addScaledVector(heliR, exX * k).addScaledVector(heliF, exZ * k);
    const c = heliClip(controls.target.x + heliD.x, controls.target.z + heliD.z, dist, heliF.x);
    heliD.x = c.x - controls.target.x; heliD.z = c.z - controls.target.z;
    camera.position.add(heliD);
    controls.target.add(heliD);
    heliLock.copy(controls.target);
  }

  // a moments jump recenters: once the jump frame renders, glide the camera
  // onto the play keeping its current angle and distance
  function recenterCamera() {
    // in tv mode the glide would drag the broadcast camera off its real
    // position; re-seat it and let the footprint do the framing
    if (tvFollow) {
      camera.position.set(TV_GROUND.x * SCALE, TV_HEIGHT * SCALE, -TV_GROUND.y * SCALE);
      tvJump = true;                   // arrive framed, not creeping into it
    } else {
      const off = camera.position.clone().sub(controls.target);
      snapTo(ball.position.x + off.x, controls.target.y + off.y, ball.position.z + off.z,
             ball.position.x, controls.target.y, ball.position.z);
    }
  }

  // tv follow and 🚁 follow. win: the resident tracking window, i0 / i1 / k
  // the frame pair and blend this picture shows; leashSlot: whose feet the
  // ball is leashed to (-1: nobody), the heli's first guess at the carrier
  const NARROW = 1.3, tvMid = new THREE.Vector3();
  function tickFollow(dt, sought, win, i0, i1, k, leashSlot, pick) {
    // ---- tv follow: aim and zoom the real camera at what it was framing ----
    // Fixed position, so only the look-at and fov move. The fov is fitted to
    // the footprint corners in the camera's basis, whichever of width/height
    // binds. With no camera solve it holds.
    // footprint corners + centre, used by tv follow and as the heli's lead hint
    let cor = null, mid = null;
    if ((tvFollow || heliFollow) && win.cam && !isNaN(win.cam[i0 * 8])) {
      const c0 = i0 * 8, c1 = i1 * 8;
      cor = [];
      for (let c = 0; c < 8; c += 2) {
        const ax = win.cam[c0 + c], ay = win.cam[c0 + c + 1];
        const bx = win.cam[c1 + c], by = win.cam[c1 + c + 1];
        const w = toWorld(ax + ((isNaN(bx) ? ax : bx) - ax) * k,
                          ay + ((isNaN(by) ? ay : by) - ay) * k);
        cor.push(new THREE.Vector3(w.x, 0, w.z));
      }
      mid = new THREE.Vector3();
      cor.forEach(c => mid.add(c));
      mid.multiplyScalar(0.25);
      // a square or upright picture cannot hold the broadcast's whole width
      // without shrinking the play to a strip: it keeps the height and
      // follows the ball along it
      if (camera.aspect < NARROW) {
        const xs = cor.map(c => c.x);
        tvMid.set(THREE.MathUtils.clamp(ball.position.x, Math.min(...xs), Math.max(...xs)), 0, mid.z);
      } else tvMid.copy(mid);
    }
    if (tvFollow && cor) {
      // ease while play runs; after a seek or moments jump snap, or the camera
      // lands on the previous shot and creeps to this one
      if (sought || tvJump) tvTarget.copy(tvMid);
      else tvTarget.lerp(tvMid, Math.min(dt * 3, 1));

      const fwd = tvMid.clone().sub(camera.position).normalize();
      const right = new THREE.Vector3().crossVectors(fwd, camera.up).normalize();
      const up = new THREE.Vector3().crossVectors(right, fwd);
      let tan = 0.02;
      for (const c of cor) {
        const v = c.clone().sub(camera.position);
        const dep = v.dot(fwd);
        if (dep <= 0.01) continue;
        tan = Math.max(tan, Math.abs(v.dot(up)) / dep);
        if (camera.aspect >= NARROW) tan = Math.max(tan, Math.abs(v.dot(right)) / dep / camera.aspect);
      }
      const want = THREE.MathUtils.clamp(
        2 * Math.atan(tan * 1.06) * 180 / Math.PI, 6, 70);   // 6% margin
      tvFov = (tvFov === null || sought || tvJump)
        ? want : tvFov + (want - tvFov) * Math.min(dt * 3, 1);
      tvJump = false;
      camera.fov = tvFov;
      camera.updateProjectionMatrix();
      controls.target.copy(tvTarget);
    }
    // attack direction wants a carrier; when the feed and spans are both
    // silent, the nearest man within 4 m is a good enough guess
    let heliOn = leashSlot > 0 ? players[leashSlot - 1] : null;
    if (!heliOn && heliFollow) {
      let bestD = 16;                                  // 4 m, squared
      for (const pl of players) {
        if (!pl.rig.visible) continue;
        const d = pl.rig.position.distanceToSquared(ball.position);
        if (d < bestD) { bestD = d; heliOn = pl; }
      }
    }
    tickPlan(dt, pick);
    tickHeli(dt, sought, heliOn, mid, pick && pick.rig.visible ? pick.rig.position : null);
  }

  // the picture changed shape: tv frames it anew at once
  const cutCamera = () => { tvJump = true; };

  return { applyPan, tickSnap, clampAbovePitch, recenterCamera, tickFollow, cutCamera };
}
