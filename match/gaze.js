// What a player can see, read off the body-pose data. The nose and the ears
// give the head's direction; a human visual field hung on it says what he
// has in clear sight, what he has only at the edge of his vision, and what
// he cannot see at all. Two pictures of it, once a player is picked in the
// bar's menu (offered when the match has body pose):
//
// - From above (any camera): his view painted on the turf — clear in the
//   cone he can resolve, a light shade to the edge of vision, dark beyond
//   it; the broadcast footprint's shade stands down meanwhile — his gaze
//   line, and over every other player how long since this one last had him
//   in view, with a glyph for where he stands in it right now.
// - Through his eyes (the 🧍 button): the scene rendered all round the eye
//   point into a cube map, then laid out as the visual field itself — 200°
//   across, 60° up, 75° down, stereographic so a ball stays round — sharp
//   over the middle, a little soft toward the edge of vision, in colour to
//   the limit, black beyond it. A perspective camera cannot draw a
//   field this wide: past 90° from its axis there is no picture plane.
//
// The model (README "Through a player's eyes" gives the sources):
//   gaze axis   the head's straight-ahead: the natural pose's forward
//               carried by the head's rotation, which is the nose-to-ear
//               line turned up ~10° onto the level of the eyes. Where the
//               eyes point within the head is not in the data; in natural
//               behaviour they stay inside the head's eye-only range, about
//               ±15–20°, beyond which the head turns (Stahl 1999, 2001).
//   SEEN 30°    within this of the axis a player can be fixated without a
//               head turn, or lies in the parafovea of such a fixation:
//               identity, number and detail are available. "Clear sight".
//               The axis this cone (and PERI) hangs on is the head's line
//               with its pitch held within EYE_PITCH of level: the eyes
//               glance up and down within the head as freely as sideways,
//               so a player looking down at the ball at his feet still
//               reads the pitch ahead of him, and the nose keypoint's pitch
//               is the least trustworthy part of the head frame (it swings
//               10–20° between neighbouring samples). A sighting counts
//               once the cone has held a player FIX_F frames: a fixation,
//               not a one-sample flicker of the head.
//   PERI 90°    out to here a player is "in view": shape, motion and, over
//               a kit-sized patch, colour are perceived but no detail
//               (letter acuity falls as 1 + E/E2 with E2 ≈ 1°, Strasburger,
//               Rentschler & Jüttner 2011, so a number is gone by 10°;
//               colour holds to ~50° for large stimuli, Hansen, Pracejus &
//               Gegenfurtner 2009). The retina's own band ends near 60°;
//               the extra 30° is the head turn on the shoulders that this
//               pose data does not register: over a match the keypoint head
//               stays within 60° of the shoulder line 99.7% of the time,
//               so the scans players make over a shoulder several times a
//               minute are not in the data, and a player 60–90° off the
//               measured line is one such turn away. The match's passes
//               are the check (scanPasses, below): with the passer's head in
//               the data, the receiver had been within 60° in the five
//               seconds before the kick for 61% of passes, within 90° for
//               83%, and the rest are mostly back-passes to the keeper,
//               which no visual band should be asked to cover.
//   the field   ~100° to either side, 60° up (the brow), 75° down (the
//               cheek), the oval through those limits: the shape of the
//               eye-view picture, black beyond it. It is not a zone of its
//               own: beyond PERI a player is out of view, on the turf and
//               in the counters alike (the strip between PERI and the
//               field's edge, where only motion registers, was too thin to
//               read once PERI reached 90°).
//   occlusion   a nearer player on the line of sight hides the target: a
//               clear sight is downgraded to the edge of vision.
//   no pose     when the picked player's joints are missing for more than
//               HOLD the gaze is unknown: the field goes dark all over (as
//               the footprint does with no camera solve), the eye view dims
//               and greys, the counters carry a "?"; the body's facing
//               stands in for the direction so the picture does not freeze.
//   the counters the number is the time since the player was last in view:
//               at least in the edge of vision, within PERI of the held
//               axis, where a runner in a kit is plenty to pass to. The
//               glyph says where they stand this moment (● clear sight,
//               ◐ the edge of vision, a bare time out of view); the colour follows
//               the number, white within 3 s, amber to 8 s, red beyond.
//               The time since the last clear sight is kept too (last),
//               for whatever wants to ask after detail.
//   picking     the menu, or a click on a player (not through the eyes)
//   history     the counters count tracked match time since the last
//               sighting. A seek or a cut throws them away and reads the last
//               LOOK_S back from the data (the tracking table and the pose
//               cache), stopping at a cut: what a player saw while the
//               broadcast was away is not known. A held rewind runs the
//               playhead back without a seek: the sightings now ahead of it
//               are dropped and the history read back once it stops.
import { timeHeld } from './time.js';
import * as THREE from 'three';
import { basis, JOINTS } from './pose.js';
import { POSE_PER_TRACKING } from './pose-store.js';
import { makeTextSprite, drawTextSprite } from './markers.js';

export const SEEN_DEG = 30, PERI_DEG = 90, TEMP_DEG = 100, UP_DEG = 60, DOWN_DEG = 75;
const HOLD = 0.5;            // s, the last head direction is kept this long after the joints drop out
const EYE_PITCH = 15;        // deg, how far the eyes glance up or down within the head: the cones' axis is held within this of level
export const FIX_F = 1;      // timeline frames (0.1 s) a zone must hold a player before a sighting counts (the lookback reads pairs of samples)
const LOOK_S = 30;           // s, how far back the sightings are read on a seek
const TARGET_H = 1.2;        // m, where a player is looked at: his chest
const OCCLUDE_R = 0.35;      // m, a player's half-width on a line of sight
const EYE_K = 2;             // the eye view's projection, r = K tan(θ/K): 2 is stereographic, large K equidistant
const EYE_FOV = 105;         // deg, the perspective fov that matches the picture's scale at its centre (for the ball's size)
const JI = Object.fromEntries(JOINTS.map((n, i) => [n, i]));
const DEG = 180 / Math.PI;

// the field's edge, in degrees from the gaze axis, in direction phi around
// it (0 = the player's right, +90° = up): the oval through the four limits
export function fieldLimit(phi) {
  const sn = Math.sin(phi);
  const c = Math.cos(phi) / TEMP_DEG, s = sn / (sn >= 0 ? UP_DEG : DOWN_DEG);
  return 1 / Math.hypot(c, s);
}

// ---- the head frame -------------------------------------------------------------------------
// headFrame(L, out): the gaze axis (fwd), the head's up and left, and the
// eye point, from a landmark set as pose.js lays them on the body (nose,
// lEar, rEar; lEye and rEye when given). The ears give the head's lateral
// axis and the nose its pitch and yaw. Which way is level is the question:
// the keypoints' ear is not the ear canal, so the anatomy of the Frankfort
// plane cannot be read straight off them. In this data the ear-to-nose
// line and the ear-to-eye line are 15° apart with almost no spread (14.1°
// to 15.5° over 46 000 heads), the eyes 2 cm below the ears at the median,
// so the ear-to-eye line is taken as level: a level head has its nose line
// NOSE_DOWN below the gaze. Across a match that puts the median head 11°
// below level, as players watching the ball and the ground ahead should be;
// the true figure may differ by ~5°. The reference head (ears along x, the
// nose pitched NOSE_DOWN below +z) and the rotation taking it onto this one
// carry +z, the level gaze, along. null when a landmark is missing.
const NOSE_DOWN = 15;                                            // deg
const refNose = new THREE.Vector3(0, -Math.sin(NOSE_DOWN / DEG), Math.cos(NOSE_DOWN / DEG));
const refLat = new THREE.Vector3(1, 0, 0);
const refHeadT = basis(new THREE.Vector3().crossVectors(refNose, refLat), refLat).transpose();
const EYE_FWD = 0.09;                                            // m, the eyes ahead of the ears, when the eyes are missing
const tA = new THREE.Vector3(), tB = new THREE.Vector3(), tC = new THREE.Vector3(), tM = new THREE.Matrix4();
export const newFrame = () => ({ eye: new THREE.Vector3(), fwd: new THREE.Vector3(0, 0, 1),
                                 up: new THREE.Vector3(0, 1, 0), left: new THREE.Vector3(1, 0, 0) });
export function headFrame(L, out = newFrame()) {
  const { nose, lEar, rEar, lEye, rEye } = L;
  if (!nose || !lEar || !rEar || isNaN(nose.x + lEar.x + rEar.x)) return null;
  tC.addVectors(lEar, rEar).multiplyScalar(0.5);                 // between the ears
  tA.subVectors(nose, tC);                                         // the nose line
  tB.subVectors(lEar, rEar);                                       // to the left
  const up = new THREE.Vector3().crossVectors(tA, tB);
  if (up.lengthSq() < 1e-8 || tB.lengthSq() < 1e-8) return null;
  tM.copy(basis(up, tB)).multiply(refHeadT);                      // R = F_head · F_refᵀ
  const e = tM.elements;
  out.left.set(e[0], e[1], e[2]);                                  // R·x̂: the player's left
  out.up.set(e[4], e[5], e[6]);                                    // R·ŷ
  out.fwd.set(e[8], e[9], e[10]);                                  // R·ẑ: the level gaze
  if (lEye && rEye && !isNaN(lEye.x + rEye.x)) out.eye.addVectors(lEye, rEye).multiplyScalar(0.5);
  else out.eye.copy(tC).addScaledVector(out.fwd, EYE_FWD);
  return out;
}

// the axis the acuity cones hang on: the head's line with its pitch held
// within EYE_PITCH of level (see the model above). The brow and the cheek
// that bound the field do not move with the eyes, so the field's limit keeps
// the head's own line
const EYE_PITCH_S = Math.sin(EYE_PITCH / DEG), EYE_PITCH_C = Math.cos(EYE_PITCH / DEG);
export function seenAxis(fwd, out) {
  if (Math.abs(fwd.y) <= EYE_PITCH_S) return out.copy(fwd);
  const h = Math.hypot(fwd.x, fwd.z);
  if (h < 1e-6) return out.copy(fwd);
  return out.set(fwd.x * EYE_PITCH_C / h, Math.sign(fwd.y) * EYE_PITCH_S, fwd.z * EYE_PITCH_C / h);
}
// where a point lies in the view of a head frame: theta, degrees off the
// head's line, and the zone: 2 clear sight, 1 the edge of vision (in view),
// 0 out of view — beyond PERI of the held axis, or beyond the field's own
// limit, which a target on the pitch meets only high above or below
const tAx = new THREE.Vector3();
export function zoneOf(fr, target) {
  tA.subVectors(target, fr.eye);
  const n = tA.length() || 1;
  const z = tA.dot(fr.fwd) / n, x = -tA.dot(fr.left) / n, y = tA.dot(fr.up) / n;
  const theta = Math.acos(THREE.MathUtils.clamp(z, -1, 1)) * DEG;
  if (theta > fieldLimit(Math.atan2(y, x))) return { theta, zone: 0 };
  const thetaC = Math.acos(THREE.MathUtils.clamp(tA.dot(seenAxis(fr.fwd, tAx)) / n, -1, 1)) * DEG;
  return { theta, zone: thetaC > PERI_DEG ? 0 : thetaC > SEEN_DEG ? 1 : 2 };
}
// is the line of sight from eye to target blocked, in plan, by one of the
// others ({x, z}) standing nearer? The target itself and the looker are in
// `others` or not, as the caller likes: neither is nearer than the target
export function occluded(eye, target, others) {
  const tx = target.x - eye.x, tz = target.z - eye.z;
  const dt = Math.hypot(tx, tz) || 1e-6;
  for (const o of others) {
    const ox = o.x - eye.x, oz = o.z - eye.z;
    const d = Math.hypot(ox, oz);
    if (d < 0.5 || d > dt - 0.3) continue;
    const cosA = (ox * tx + oz * tz) / (d * dt);
    if (cosA <= 0) continue;
    if (Math.acos(Math.min(1, cosA)) < Math.atan(OCCLUDE_R / d)) return true;
  }
  return false;
}

// ---- the field on the turf -------------------------------------------------------------------
// A plane over the pitch, shaded per pixel by where a player standing there
// (his chest, TARGET_H up) would lie in the picked player's view: clear in
// the SEEN cone, a light shade to PERI (both on the held axis, uFwdC, as the
// counters measure), the footprint's dark beyond it; a thin white ring on
// the cone's edge. With the gaze unknown the whole plane takes the dark, as
// the footprint does with no camera solve.
const FIELD_VERT = /* glsl */`
  varying vec2 vXZ;
  void main() {
    vec4 wp = modelMatrix * vec4(position, 1.0);
    vXZ = wp.xz;
    gl_Position = projectionMatrix * viewMatrix * wp;
  }`;
const FIELD_FRAG = /* glsl */`
  uniform vec3 uEye, uFwdC;
  uniform float uKnown, uDim, uTargetH, uSeen, uPeri;
  varying vec2 vXZ;
  float ss(float c, float t) { return smoothstep(c - 2.0, c + 2.0, t); }
  void main() {
    vec3 d = normalize(vec3(vXZ.x, uTargetH, vXZ.y) - uEye);
    float thC = degrees(acos(clamp(dot(d, uFwdC), -1.0, 1.0)));
    // clear 0 -> the edge of vision .12 -> out of view .45 (the footprint's dark)
    float a = 0.12 * ss(uSeen, thC) + 0.33 * ss(uPeri, thC);
    float ring = (1.0 - smoothstep(0.0, 0.35, abs(thC - uSeen))) * uKnown;
    gl_FragColor = vec4(vec3(ring), mix(mix(uDim, a, uKnown), 0.35, ring));
  }`;

// ---- through his eyes --------------------------------------------------------------------------
// A full-screen pass over the cube map rendered from the eye point, the
// cube camera turned to the head so that its +z is the gaze, +y the head's
// up and +x the player's left. Each pixel is a direction (the projection
// r = K tan(θ/K) from the gaze axis, fitted so the field's oval fills the
// screen), sharp over the inner third of the field and a little soft toward
// its edge, in full colour out to the limit of the field, black beyond it.
// The retina resolves far less than this off the axis (acuity falls as
// 1 + E/E2, E2 near 1°) and sees little colour past 50°, but a viewer's own
// eye roams the screen, and a picture blurred and greyed as the retina
// resolves read as a bad lens rather than as vision (a referee's head
// camera, sharp and coloured to its corners, looks more like looking); the
// shape of the field alone says where their vision ends. Tone
// mapping and the output colour space are the renderer's own chunks, since
// the cube holds linear light. A faint ring marks the SEEN cone, the cone
// the counters measure, about the held axis (uAxisC, in the cube's frame),
// so it rides up the picture as the head tips down; a guessed direction (no
// pose) dims and greys the whole picture.
const EYE_VERT = /* glsl */`
  varying vec2 vNdc;
  void main() { vNdc = position.xy; gl_Position = vec4(position.xy, 0.0, 1.0); }`;
const EYE_FRAG = /* glsl */`
  uniform samplerCube tCube;
  uniform vec2 uScale;
  uniform vec3 uAxisC;
  uniform float uCy, uK, uKnown, uTexel, uSeen, uPeri, uTemp, uUp, uDown;
  uniform float uBlur, uBlurFrom, uGrey, uGreyFrom, uFade, uFadeFrom;   // the dials (URL parameters, see below)
  varying vec2 vNdc;
  float fieldLimit(float phi) {
    float sn = sin(phi);
    float c = cos(phi) / uTemp, s = sn / (sn >= 0.0 ? uUp : uDown);
    return inversesqrt(c * c + s * s);
  }
  void main() {
    vec2 p = vec2(vNdc.x * uScale.x, vNdc.y * uScale.y + uCy);
    float r = length(p);
    float th = uK * atan(r / uK);
    float thDeg = degrees(th);
    float lim = fieldLimit(atan(p.y, p.x));
    float f = thDeg / lim;                                // 0 on the gaze axis, 1 at the field's edge
    if (f > 1.02) { gl_FragColor = vec4(0.0, 0.0, 0.0, 1.0); return; }
    vec2 u = r > 1e-6 ? p / r : vec2(0.0, 1.0);
    float sn = sin(th);
    vec3 d = vec3(-u.x * sn, u.y * sn, cos(th));          // cube-local: +x the player's left, +y up, +z the gaze
    // The hardware picks the mip level from how fast d changes across the
    // screen (the middle of the picture shows the cube map a little smaller
    // than it is, the edge larger), so the sample never aliases into a
    // sparkle as the head moves; the softening toward the edge is a bias on
    // top: sharp over the inner third, up to 0.6° a texel at the limit.
    float soft = uBlur * smoothstep(uBlurFrom, 1.0, f);  // degrees a texel, from uBlurFrom of the field out to uBlur at the limit
    float bias = clamp(log2(max(soft, 1e-4) / uTexel), 0.0, 7.0);
    vec3 col = textureCube(tCube, d, bias).rgb;           // (three maps it onto texture(); the third argument is the lod bias)
    float lum = dot(col, vec3(0.2126, 0.7152, 0.0722));
    col = mix(col, vec3(lum), uGrey * smoothstep(uGreyFrom, 1.0, f));      // the colour drains toward the limit, if asked
    col *= 1.0 - uFade * pow(smoothstep(uFadeFrom, 1.0, f), 1.5);          // a run-out into black, if asked
    col *= 1.0 - smoothstep(0.985, 1.0, f);               // the limit of the field: a degree of edge, black beyond
    col = mix(mix(vec3(lum), col, 0.3) * 0.35, col, uKnown);
    gl_FragColor = vec4(col, 1.0);
    #include <tonemapping_fragment>
    #include <colorspace_fragment>
    float thC = degrees(acos(clamp(dot(d, uAxisC), -1.0, 1.0)));
    float ring = (1.0 - smoothstep(0.0, 0.6, abs(thC - uSeen))) * uKnown;
    gl_FragColor.rgb = mix(gl_FragColor.rgb, vec3(1.0), ring * 0.12);
  }`;

// createGaze(deps) -> { select, tick, render, enterEye, exitEye, slot, eyeOn }
//   tick(ctx) once a frame after the ball is placed and the camera has
//   followed; render() draws the eye view and says whether it did, else the
//   loop draws the scene as usual
export function createGaze({ scene, camera, renderer, controls, players, match, pitch, ui, tracking,
                             slotByPid, FPS, NSLOTS, driver, ball, teamTag, params }) {
  const { toWorld, HALF_W } = pitch;
  const pidOfSlot = new Map([...slotByPid].map(([pid, s]) => [s, pid]));
  let slot = 0;                                            // the picked player, 0 = none
  const sel = () => (slot ? players[slot - 1] : null);
  // the lineup role as the feed abbreviates it (GK, RB, LCB, DM, AM, LW,
  // CF…), a substitute's shown as "sub"; matches converted before the
  // parser carried it have none
  const roleOf = q => (q.role == null ? '' : q.role === 'SUB' ? 'sub' : q.role);
  const label = q => `${q.number != null ? q.number + '  ' : ''}${q.name ?? ''}${roleOf(q) ? ' \u00b7 ' + roleOf(q) : ''}`;

  // ---- the menu in the bar: every player by team, those off the pitch greyed ----
  const who = document.getElementById('who');
  const optBySlot = new Map();
  for (const team of [1, 2]) {
    const og = document.createElement('optgroup');
    og.label = teamTag(team === 1 ? match.home_name : match.away_name);
    for (const q of players) {
      if (Number(q.teamId) !== team) continue;
      const o = document.createElement('option');
      o.value = String(q.slot); o.textContent = label(q);
      optBySlot.set(q.slot, o); og.appendChild(o);
    }
    if (og.children.length) who.appendChild(og);
  }
  who.hidden = false;
  who.onchange = () => { select(parseInt(who.value) || 0); who.blur(); };
  let menuAt = 0;
  function refreshMenu(now) {
    if (now - menuAt < 500) return;
    // a rewritten option makes the browser rebuild the open list and lose
    // the place in it, so nothing is touched while the menu has focus (open,
    // or just used: a choice hands the focus back), and nothing unchanged
    if (document.activeElement === who) return;
    menuAt = now;
    for (const [s, o] of optBySlot) {
      const off = !players[s - 1].rig.visible;              // on the pitch now
      if (o.disabled !== off) o.disabled = off;
      const t = label(players[s - 1]) + (driver.posedNow.has(s) ? '  \u25cf' : '');   // ● = body pose right now
      if (o.textContent !== t) o.textContent = t;
    }
  }

  // ---- a click on a player picks them, a second lets go (not through the eyes, where the picture is not the user's camera) ----
  // The hit test is the hover tip's: the nearest projected rig within ~22 px
  // at chest height. A drag orbits (OrbitControls has the pointer), so only
  // a press that ends within 300 ms and 5 px counts as a click.
  const canvas = renderer.domElement;
  const prj = new THREE.Vector3();
  function playerAt(cx, cy) {
    let best = null, bestD = 22 ** 2;
    const r = canvas.getBoundingClientRect();                 // the window, but for a clip being recorded
    for (const q of players) {
      if (!q.rig.visible) continue;
      prj.copy(q.rig.position); prj.y += 1.0;
      prj.project(camera);
      if (prj.z > 1) continue;                                // behind the camera
      const d = ((prj.x * 0.5 + 0.5) * r.width + r.left - cx) ** 2 + ((-prj.y * 0.5 + 0.5) * r.height + r.top - cy) ** 2;
      if (d < bestD) { bestD = d; best = q; }
    }
    return best;
  }
  let press = null;
  canvas.addEventListener('pointerdown', e => {
    press = e.button === 0 && !eyeOn
      ? { x: e.clientX, y: e.clientY, at: performance.now(), q: playerAt(e.clientX, e.clientY) } : null;
  }, true);   // ahead of the orbit controls, whose grab takes the tv zoom off and moves everyone on the screen
  canvas.addEventListener('pointerup', e => {
    const p = press; press = null;
    if (!p || eyeOn || performance.now() - p.at > 300 || Math.hypot(e.clientX - p.x, e.clientY - p.y) > 5) return;
    const { q } = p;                                          // who was there when it went down
    if (!q) return;
    if (q.slot !== slot) { who.value = String(q.slot); select(q.slot); }
    else unpick();                                             // a second click on the picked player lets go
  });
  canvas.addEventListener('pointermove', e => {
    canvas.style.cursor = !eyeOn && playerAt(e.clientX, e.clientY) ? 'pointer' : '';
  });

  // ---- the eye button, the camera switch, the chip ----
  const eyeBtn = document.getElementById('eyeBtn');
  eyeBtn.hidden = false;
  eyeBtn.onclick = () => { eyeBtn.blur(); if (eyeOn) exitEye(); else enterEye(); };
  // 🚁 and tv take the camera back; so does Escape
  document.querySelectorAll('#views button[data-view]').forEach(b => b.addEventListener('click', () => exitEye()));
  // ...and a second Escape (or one outside the eye view) drops the pick,
  // as the menu's top entry does
  const unpick = () => { who.value = ''; select(0); };
  addEventListener('keydown', e => {
    if (e.key !== 'Escape') return;
    if (eyeOn) exitEye(); else if (slot) unpick();
  });
  const camBox = document.getElementById('cam'), camLbl = document.getElementById('camlbl');
  const camTitle = camLbl.title;
  const chipEl = document.getElementById('eyeChip');
  const chipText = document.createElement('span'), chipAtk = document.createElement('span');
  chipAtk.innerHTML = ' \u00b7 attacking <svg width="12" height="12" viewBox="-6 -6 12 12" aria-label="arrow">'
    + '<path d="M0 5V-4M-3.5-0.5 0-4.5 3.5-0.5" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round"/></svg>';
  const chipArrow = chipAtk.querySelector('svg');
  chipEl.append(chipText, chipAtk);

  // ---- which way they attack ----
  // A team's end is read from where its keeper stands; the sign is kept per
  // half for the moments the keeper is not tracked. The chip's arrow points
  // that way on the screen: up the 🚁 plan, since the plan turns for the
  // picked player, left or right on tv, and through the eyes a compass —
  // ahead is up, so an arrow pointing down says the goal is behind them
  const atkMemo = new Map();                                // teamId → { period, sign }
  function attackSign(pl, period) {
    const gk = players.find(p => p.teamId === pl.teamId && p.gk && p.rig.visible);
    const sign = gk ? -Math.sign(gk.rig.position.x) : 0;
    if (sign) atkMemo.set(pl.teamId, { period, sign });
    const m = atkMemo.get(pl.teamId);
    return sign || (m && m.period === period ? m.sign : 0);
  }
  const cR = new THREE.Vector3(), cU = new THREE.Vector3(), cF = new THREE.Vector3();
  let arrowDeg = null;
  function pointAttack(pl, period) {
    const sign = attackSign(pl, period);
    chipAtk.hidden = !sign;
    if (!sign) return;
    // the ground direction up the screen is the camera up's horizontal part
    // plus the forward's: one of the two vanishes looking straight down
    // (the plan) and straight ahead (the eyes), never both. Right is right
    camera.updateMatrixWorld();
    cR.setFromMatrixColumn(camera.matrixWorld, 0);
    cU.setFromMatrixColumn(camera.matrixWorld, 1);
    cF.setFromMatrixColumn(camera.matrixWorld, 2).negate();
    const gx = cU.x + cF.x, gz = cU.z + cF.z, gn = Math.hypot(gx, gz) || 1;
    const deg = Math.round(Math.atan2(sign * cR.x, sign * gx / gn) * DEG);
    if (deg !== arrowDeg) { arrowDeg = deg; chipArrow.style.transform = `rotate(${deg}deg)`; }
  }

  function select(s) {
    if (s === slot) return;
    const was = sel();
    slot = s;
    who.value = s ? String(s) : '';
    resetSight();
    heldOk = false; frSnap = true;
    if (eyeOn) {
      hideBody(was, false);
      if (s) { hideBody(sel(), true); eyeInit = false; } else exitEye();
    }
    if (s) {
      // the footprint's shade and the field's would fight on the turf
      if (camBox.checked) { camBox.checked = false; camBox.onchange(); }
      camBox.disabled = true;
      camLbl.title = 'the broadcast footprint stands down while a player is picked';
    } else {
      camBox.disabled = false; camLbl.title = camTitle;
      chipEl.classList.remove('on');
      fieldMesh.visible = ring.visible = line.visible = false;
      for (const q of players) if (q.seenSprite) q.seenSprite.visible = false;
    }
  }

  // ---- the sightings: the timeline frame each slot was last in clear sight ----
  const last = new Float64Array(NSLOTS).fill(-Infinity);
  // ...and since they were last at least in the edge of vision (SEEN..PERI):
  // a player held in the peripheral band is known about, if not looked at,
  // and the counters colour by this one
  const lastEdge = new Float64Array(NSLOTS).fill(-Infinity);
  // ...and the frame each slot entered clear sight, while it stays there: a
  // sighting counts once the cone has held a player FIX_F frames
  const fixAt = new Float64Array(NSLOTS).fill(NaN), fixAtE = new Float64Array(NSLOTS).fill(NaN);
  let lbGen = 0, lbPending = false, needLook = false, prevFrame = -Infinity;
  function resetSight() { last.fill(-Infinity); lastEdge.fill(-Infinity); fixAt.fill(NaN); fixAtE.fill(NaN); lbGen++; lbPending = false; needLook = true; }
  // a held rewind runs the playhead back without a seek: the sightings now
  // ahead of it are dropped (the rest still stand), a lookback in flight is
  // let go (it was read for a later playhead), and the history is read back
  // once the run stops rather than on every picture of it
  function unsee(frame) {
    for (let q = 1; q < NSLOTS; q++) {
      if (last[q] > frame) last[q] = -Infinity;
      if (lastEdge[q] > frame) lastEdge[q] = -Infinity;
    }
    fixAt.fill(NaN); fixAtE.fill(NaN); lbGen++; lbPending = false; needLook = true;
  }

  // the history, read back from the tables on a seek: the tracked positions
  // of the last LOOK_S and the picked player's poses over them, walked
  // backwards from the playhead to the first cut, each slot's most recent
  // clear sight kept. Merged under what the frames since have found.
  async function lookback(s, f0) {
    const gen = ++lbGen;
    lbPending = true;
    try {
      const a = Math.max(0, f0 - LOOK_S * FPS), b = f0;
      const tbl = await tracking.query(
        `SELECT seq, frame_id, player_id, x, y FROM 'frames.parquet'
         WHERE seq BETWEEN ${a} AND ${b} AND player_id <> 0 ORDER BY seq`);
      if (gen !== lbGen || s !== slot) return;
      const seqC = tbl.getChild('seq').toArray(), fidC = tbl.getChild('frame_id').toArray(),
            pidC = tbl.getChild('player_id').toArray(), xC = tbl.getChild('x').toArray(), yC = tbl.getChild('y').toArray();
      const nf = b - a + 1;
      const pos = new Float32Array(nf * NSLOTS * 2).fill(NaN), fids = new Int32Array(nf).fill(-1);
      let fidMin = Infinity, fidMax = -Infinity;
      for (let i = 0; i < seqC.length; i++) {
        const rel = Number(seqC[i]) - a, sl = slotByPid.get(Number(pidC[i]));
        if (sl === undefined || rel < 0 || rel >= nf) continue;
        const fid = Number(fidC[i]);
        fids[rel] = fid; fidMin = Math.min(fidMin, fid); fidMax = Math.max(fidMax, fid);
        const o = (rel * NSLOTS + sl) * 2;
        pos[o] = Number(xC[i]); pos[o + 1] = Number(yC[i]);
      }
      if (!(fidMax >= fidMin)) return;
      const pw = await driver.src.window(Math.floor(fidMin * POSE_PER_TRACKING) - 1, Math.ceil(fidMax * POSE_PER_TRACKING) + 1);
      if (gen !== lbGen || s !== slot) return;
      const pid = pidOfSlot.get(s);
      const found = new Float64Array(NSLOTS).fill(-Infinity), foundEdge = new Float64Array(NSLOTS).fill(-Infinity);
      // the zone at this sample and at the one after it: a sighting is a
      // fixation, two samples running (FIX_F is one frame), and a sample
      // with no head or no position breaks the run. Kept for clear sight
      // (zone 2) and for in view at all (zone 1)
      const in3 = new Uint8Array(NSLOTS), was3 = new Uint8Array(NSLOTS);
      const in2 = new Uint8Array(NSLOTS), was2 = new Uint8Array(NSLOTS);
      const L = {};
      for (const k of ['nose', 'lEar', 'rEar', 'lEye', 'rEye', 'midHip']) L[k] = new THREE.Vector3();
      const frL = newFrame(), others = [], tgt = new THREE.Vector3();
      for (let i = nf - 1; i >= 0; i--) {
        const fid = fids[i];
        if (fid < 0) { was3.fill(0); was2.fill(0); continue; }
        if (i < nf - 1 && fids[i + 1] >= 0 && fids[i + 1] - fid > 15) break;    // a cut: before it is another time
        const p = fid * POSE_PER_TRACKING;
        const j = pw.get(Math.round(p))?.get(pid) ?? pw.get(Math.floor(p))?.get(pid) ?? pw.get(Math.ceil(p))?.get(pid);
        if (!j) { was3.fill(0); was2.fill(0); continue; }
        for (const k in L) L[k].set(j[JI[k] * 3], j[JI[k] * 3 + 1], j[JI[k] * 3 + 2]);
        if (!headFrame(L, frL)) { was3.fill(0); was2.fill(0); continue; }
        const o = (i * NSLOTS + s) * 2;
        if (isNaN(pos[o])) { was3.fill(0); was2.fill(0); continue; }
        // the eye over the tracked position, as the viewer stands the body
        const w = toWorld(pos[o], pos[o + 1]);
        if (!isNaN(L.midHip.x)) { frL.eye.x += w.x - L.midHip.x; frL.eye.z += w.z - L.midHip.z; }
        others.length = 0;
        for (let q = 1; q < NSLOTS; q++) {
          const oq = (i * NSLOTS + q) * 2;
          if (isNaN(pos[oq])) continue;
          const ww = toWorld(pos[oq], pos[oq + 1]);
          others.push({ x: ww.x, z: ww.z, slot: q });
        }
        in3.fill(0); in2.fill(0);
        for (const ot of others) {
          if (ot.slot === s || (found[ot.slot] > -Infinity && foundEdge[ot.slot] > -Infinity)) continue;
          tgt.set(ot.x, TARGET_H, ot.z);
          const z = zoneOf(frL, tgt).zone;
          if (z >= 1) {
            in2[ot.slot] = 1;
            if (was2[ot.slot] && foundEdge[ot.slot] === -Infinity) foundEdge[ot.slot] = a + i + 1;   // the run's later sample, as the live count lands
          }
          if (z === 2 && !occluded(frL.eye, ot, others)) {
            in3[ot.slot] = 1;
            if (was3[ot.slot] && found[ot.slot] === -Infinity) found[ot.slot] = a + i + 1;
          }
        }
        was3.set(in3); was2.set(in2);
      }
      for (let q = 1; q < NSLOTS; q++) {
        if (found[q] > last[q]) last[q] = found[q];
        if (foundEdge[q] > lastEdge[q]) lastEdge[q] = foundEdge[q];
      }
    } catch (e) {
      console.warn('[gaze] reading the sightings back', e);
    } finally {
      if (gen === lbGen) lbPending = false;
    }
  }

  // ---- the head frame in use: the data's, held HOLD after it stops, else the body's facing ----
  // raw is this picture's frame as found; fr, the one everything reads, eases
  // after it (the joints jitter at 25 Hz, and the eyes' own reflex holds the
  // seen world steady through small head movements), and snaps on a seek.
  const raw = newFrame(), fr = newFrame();
  const fwdC = new THREE.Vector3(0, 0, 1);               // fr's line with its pitch held within EYE_PITCH of level (seenAxis)
  const frM = new THREE.Matrix4(), frQ = new THREE.Quaternion(), frQT = new THREE.Quaternion();
  const FR_TAU = 0.1, EYE_TAU = 0.08;
  let frSnap = true;
  function easeFrame(dt, snap) {
    frM.makeBasis(raw.left, raw.up, raw.fwd);
    frQT.setFromRotationMatrix(frM);
    // a seek lands the body some frames before its head (the tracking
    // window and the joints arrive on their own time), so the eye would
    // ease across the pitch after the cut: any jump of metres is a cut
    if (snap || fr.eye.distanceToSquared(raw.eye) > 4) { frQ.copy(frQT); fr.eye.copy(raw.eye); }
    else { frQ.slerp(frQT, 1 - Math.exp(-dt / FR_TAU)); fr.eye.lerp(raw.eye, 1 - Math.exp(-dt / EYE_TAU)); }
    fr.left.set(1, 0, 0).applyQuaternion(frQ);
    fr.up.set(0, 1, 0).applyQuaternion(frQ);
    fr.fwd.set(0, 0, 1).applyQuaternion(frQ);
  }
  // When the joints stop, the head is not turned to wherever the body faces
  // (a jump of tens of degrees, a swing of the whole cone): the last head pose
  // is kept on the body, turning as the body turns, while the field dims.
  // With no head pose since the pick, the body's facing stands in, level.
  const Y_AXIS = new THREE.Vector3(0, 1, 0);
  const bodyQ = new THREE.Quaternion(), heldQ = new THREE.Quaternion(), heldOff = new THREE.Vector3();
  let heldOk = false;
  function holdFrame(pl) {                                 // from a live raw frame
    bodyQ.setFromAxisAngle(Y_AXIS, pl.yaw);
    frM.makeBasis(raw.left, raw.up, raw.fwd);
    heldQ.setFromRotationMatrix(frM).premultiply(bodyQ.clone().invert());
    heldOff.copy(raw.eye).sub(pl.rig.position).applyQuaternion(bodyQ.clone().invert());
    heldOk = true;
  }
  let known = 0, lastDataT = -Infinity, clock = 0;
  function standIn(pl) {
    const s = Math.sin(pl.yaw), c = Math.cos(pl.yaw);
    if (heldOk) {
      bodyQ.setFromAxisAngle(Y_AXIS, pl.yaw);
      frQT.copy(bodyQ).multiply(heldQ);
      raw.left.set(1, 0, 0).applyQuaternion(frQT);
      raw.up.set(0, 1, 0).applyQuaternion(frQT);
      raw.fwd.set(0, 0, 1).applyQuaternion(frQT);
      raw.eye.copy(heldOff).applyQuaternion(bodyQ).add(pl.rig.position);
      return;
    }
    raw.fwd.set(s, 0, c); raw.up.set(0, 1, 0); raw.left.crossVectors(raw.up, raw.fwd);
    if (pl.bones.head) { pl.bones.head.getWorldPosition(raw.eye); raw.eye.addScaledVector(raw.fwd, 0.09); raw.eye.y += 0.04; }
    else raw.eye.set(pl.rig.position.x, 1.7, pl.rig.position.z);
  }

  // ---- the field on the turf, the gaze line and the ring under the picked player ----
  const fieldGeo = new THREE.PlaneGeometry(120 * 1.02, (2 * HALF_W + 12) * 1.02);
  fieldGeo.rotateX(-Math.PI / 2);
  const fieldMat = new THREE.ShaderMaterial({
    transparent: true, depthWrite: false,
    // a decal 2 cm over the turf, which from a hover 200 m up is about one
    // depth step: the test is biased the decal's way so the turf never wins
    // it on scattered pixels, however far the view is zoomed out
    polygonOffset: true, polygonOffsetFactor: -2, polygonOffsetUnits: -4,
    uniforms: {
      uEye: { value: fr.eye }, uFwdC: { value: fwdC },
      uKnown: { value: 0 }, uDim: { value: 0.45 }, uTargetH: { value: TARGET_H },
      uSeen: { value: SEEN_DEG }, uPeri: { value: PERI_DEG } },
    vertexShader: FIELD_VERT, fragmentShader: FIELD_FRAG });
  const fieldMesh = new THREE.Mesh(fieldGeo, fieldMat);
  fieldMesh.position.y = 0.021;
  fieldMesh.frustumCulled = false; fieldMesh.visible = false;
  fieldMesh.renderOrder = -1;                            // under the rings, lines and pills, whatever the distances
  scene.add(fieldMesh);
  const ring = new THREE.Mesh(new THREE.RingGeometry(0.75, 0.9, 40),
    new THREE.MeshBasicMaterial({ color: 0x4fc3f7, transparent: true, opacity: 0.75, toneMapped: false,
                                  side: THREE.DoubleSide, depthWrite: false }));
  ring.rotation.x = -Math.PI / 2; ring.position.y = 0.03; ring.visible = false;
  scene.add(ring);
  const lineGeo = new THREE.BufferGeometry().setFromPoints([new THREE.Vector3(), new THREE.Vector3()]);
  const line = new THREE.Line(lineGeo,
    new THREE.LineBasicMaterial({ color: 0x4fc3f7, transparent: true, opacity: 0.9, toneMapped: false }));
  line.frustumCulled = false; line.visible = false;
  scene.add(line);

  // ---- the counters over the others' heads ----
  function updateLabels(pl, frame, zones, fresh) {
    // the pill grows with distance so it reads from any height; it sits over
    // the icons, or over the name pill and the clip label when they are shown
    const gap = !ui.names ? 0.95 : !ui.clips ? 1.3 : 1.55;      // m above the anchor, on screen
    for (const q of players) {
      if (q === pl || !q.rig.visible || eyeOn) { if (q.seenSprite) q.seenSprite.visible = false; continue; }
      if (!q.seenSprite) { q.seenSprite = makeTextSprite(); q.rig.add(q.seenSprite); }
      // the number is the time since the player was last in view, at least
      // in the edge of vision; the glyph where they stand this moment. In
      // view now the number is "now", green in clear sight (detail), white
      // at the edge; out of view the colour ages with the number
      const sp = q.seenSprite, z = zones[q.slot], age = (frame - lastEdge[q.slot]) / FPS;
      const reading = lbPending || needLook;                 // the history is still to be read back
      let t, fg = !isFinite(age) || reading ? '#9ab' : age < 3 ? '#ffffff' : age < 8 ? '#FFD54F' : '#FF7043';
      if (!isFinite(age)) t = reading ? '\u2026' : '\u2014';
      else t = (age < 10 ? age.toFixed(1) : String(Math.round(age))) + ' s';
      let text;
      if (!fresh) { text = '? ' + t; fg = '#9ab'; }                       // the gaze is a guess
      else if (z === 2) { text = '\u25cf now'; fg = '#00E676'; }          // clear sight
      else if (z === 1) { text = '\u25d0 now'; fg = '#ffffff'; }          // the edge of vision
      else text = t;                                                       // out of view
      if (sp.userData.text !== text || sp.userData.fg !== fg) {
        sp.userData.text = text; sp.userData.fg = fg;
        drawTextSprite(sp, text, fg);
      }
      const ns = Math.max(1, camera.position.distanceTo(q.rig.position) / 14);
      sp.scale.set(1.05 * ns, 0.26 * ns, 1);
      sp.center.y = -gap / (0.26 * ns);
      sp.visible = true;
    }
  }
  function chip(pl, fresh) {
    const name = `${pl.number != null ? '#' + pl.number + ' ' : ''}${pl.name ?? ''}${roleOf(pl) ? ' \u00b7 ' + roleOf(pl) : ''}`;
    const state = !pl.rig.visible ? 'off the pitch'
                : fresh ? (eyeOn ? 'through their eyes' : 'what they can see')
                : 'no body pose \u2014 facing is the viewer\u2019s guess';
    const t = `\ud83d\udc41 ${name} \u00b7 ${state}`;
    if (chipText.textContent !== t) chipText.textContent = t;
    chipEl.classList.add('on');
    chipEl.classList.toggle('guess', !fresh);
  }

  // ---- the eye view ----
  let eyeOn = false, eyeInit = false, saved = null, hiddenPl = null;
  let size = Math.min(2048, Math.max(256, parseInt(params?.get('eyesize')) || 1024));
  // The dials: how the periphery is drawn is a judgement, not a measurement
  // (a camera-sharp picture shows what is in front of the eyes, a retina-
  // faithful one what a single glance resolves, and neither is how seeing
  // feels, since the viewer's own eye roams the screen), so each layer's
  // strength is a URL parameter. f is the fraction of the way to the limit.
  //   eyeblur      degrees a texel at the limit (0 sharp, 0.6 a little soft, 3 the retina)
  //   eyeblurfrom  where the softening starts, as f (0.3; 0.05 for a fovea)
  //   eyegrey      how much colour drains by the limit, 0..1 (0)
  //   eyegreyfrom  where the draining starts, as f (0.3)
  //   eyefade      how far the picture runs out into black by the limit, 0..1 (0)
  //   eyefadefrom  where the run-out starts, as f (0.5)
  const dial = (k, d) => { const x = parseFloat(params?.get(k)); return Number.isFinite(x) ? x : d; };
  const eyeMat = new THREE.ShaderMaterial({
    depthTest: false, depthWrite: false,
    uniforms: {
      tCube: { value: null }, uScale: { value: new THREE.Vector2(1, 1) }, uCy: { value: 0 }, uK: { value: EYE_K },
      uAxisC: { value: new THREE.Vector3(0, 0, 1) },
      uKnown: { value: 1 }, uTexel: { value: 90 / 1024 }, uSeen: { value: SEEN_DEG }, uPeri: { value: PERI_DEG },
      uBlur: { value: dial('eyeblur', 0.6) }, uBlurFrom: { value: dial('eyeblurfrom', 0.3) },
      uGrey: { value: dial('eyegrey', 0) }, uGreyFrom: { value: dial('eyegreyfrom', 0.3) },
      uFade: { value: dial('eyefade', 0) }, uFadeFrom: { value: dial('eyefadefrom', 0.5) },
      uTemp: { value: TEMP_DEG }, uUp: { value: UP_DEG }, uDown: { value: DOWN_DEG } },
    vertexShader: EYE_VERT, fragmentShader: EYE_FRAG });
  const quadScene = new THREE.Scene(), quadCam = new THREE.OrthographicCamera(-1, 1, 1, -1, 0, 1);
  const quad = new THREE.Mesh(new THREE.PlaneGeometry(2, 2), eyeMat);
  quad.frustumCulled = false;
  quadScene.add(quad);
  let rt = null, cube = null;
  // the cube map: linear light at half float (tone mapping comes in the
  // composite), mipmapped for the blur
  function makeTarget(n) {
    rt?.dispose();
    rt = new THREE.WebGLCubeRenderTarget(n, { type: THREE.HalfFloatType, generateMipmaps: true,
      minFilter: THREE.LinearMipmapLinearFilter, magFilter: THREE.LinearFilter });
    if (!cube) cube = new THREE.CubeCamera(0.12, 3000, rt); else cube.renderTarget = rt;
    eyeMat.uniforms.tCube.value = rt.texture;
    eyeMat.uniforms.uTexel.value = 90 / n;
    size = n;
  }
  makeTarget(size);
  // the projection fitted to the screen: the field's oval (TEMP either
  // side, UP and DOWN) fills the width or the height, the gaze axis a
  // little above the middle since the field reaches further down than up
  const rOf = deg => EYE_K * Math.tan(deg / DEG / EYE_K);
  function fitProjection() {
    const rT = rOf(TEMP_DEG), rU = rOf(UP_DEG), rD = rOf(DOWN_DEG);
    const aspect = camera.aspect, halfH = (rU + rD) / 2;
    let sx, sy;
    if (aspect >= rT / halfH) { sy = halfH; sx = halfH * aspect; } else { sx = rT; sy = rT / aspect; }
    eyeMat.uniforms.uScale.value.set(sx * 1.01, sy * 1.01);
    eyeMat.uniforms.uCy.value = (rU - rD) / 2;
  }
  // nobody picked: the man nearest the ball with body pose, else nearest
  function pickDefault() {
    let best = 0, bd = Infinity;
    for (const q of players) {
      if (!q.rig.visible) continue;
      const d = q.rig.position.distanceToSquared(ball.position) + (driver.posedNow.has(q.slot) ? 0 : 1e6);
      if (d < bd) { bd = d; best = q.slot; }
    }
    return best;
  }
  // the picked player's own body is not drawn while looking out of it (it
  // still casts its shadow: the materials stop writing colour and depth)
  function hideBody(pl, hide) {
    if (!pl) return;
    for (const m of pl.mats) { m.colorWrite = !hide; m.depthWrite = !hide; }
    hiddenPl = hide ? pl : null;
  }
  function enterEye() {
    if (eyeOn) return;
    if (!slot) { const s = pickDefault(); if (!s) return; select(s); }
    eyeOn = true; eyeInit = false;
    // the viewing camera comes back where it was, relative to its target
    saved = { off: camera.position.clone().sub(controls.target), fov: camera.fov };
    controls.enabled = false;
    hideBody(sel(), true);
    document.body.classList.add('eye'); eyeBtn.classList.add('on');
  }
  function exitEye() {
    if (!eyeOn) return;
    eyeOn = false;
    hideBody(hiddenPl, false);
    camera.position.copy(controls.target).add(saved.off);
    camera.fov = saved.fov; camera.updateProjectionMatrix();
    camera.lookAt(controls.target);
    controls.enabled = true; controls.update();
    document.body.classList.remove('eye'); eyeBtn.classList.remove('on');
  }
  const smQ = new THREE.Quaternion(), smEye = new THREE.Vector3(), qT = new THREE.Quaternion();
  const FLIP = new THREE.Quaternion(0, 1, 0, 0);          // a camera looks down its -z; the head frame's gaze is +z
  function tickEye(dt, sought) {
    // the picture is kept level, the head's roll taken out: perception
    // keeps the horizon where it is while the head tilts
    tA.copy(fr.fwd);
    if (Math.abs(tA.y) < 0.95) tB.set(0, 1, 0).addScaledVector(tA, -tA.y).normalize(); else tB.copy(fr.up);
    tC.crossVectors(tB, tA).normalize();                   // up × fwd = left
    tM.makeBasis(tC, tB, tA);
    qT.setFromRotationMatrix(tM);
    eyeMat.uniforms.uAxisC.value.set(fwdC.dot(tC), fwdC.dot(tB), fwdC.dot(tA));   // the held axis in the cube's frame
    // fr is already eased (see easeFrame), so the picture takes it as it is
    smQ.copy(qT); smEye.copy(fr.eye); eyeInit = true;
    cube.position.copy(smEye); cube.quaternion.copy(smQ);
    // the viewing camera parks at the eye: the ball's size, the icons and
    // the name pills take their scale and distance from it
    camera.position.copy(smEye);
    camera.quaternion.copy(smQ).multiply(FLIP);
    if (camera.fov !== EYE_FOV) { camera.fov = EYE_FOV; camera.updateProjectionMatrix(); }
  }
  // five faces (nothing in the field lies more than 100° off the gaze, so
  // the face behind the head is never sampled), the shadow map once for all
  // of them, then the composite. Slow frames step the faces down (1024 ->
  // 768 -> 512), never up again.
  // The bodies are the cost: three never frustum-culls a posed body (the
  // pose can take it anywhere), so each face would draw all of them. Each
  // body is instead shown only to the faces whose 90° it can reach, with a
  // margin for its size; the front face goes first with everyone in, since
  // the shadow pass runs in the frame's first render and every body casts.
  const FACE_ORDER = [4, 0, 1, 2, 3];                      // PZ first, NZ never
  const faceMask = new Uint8Array(NSLOTS), wasVis = new Uint8Array(NSLOTS);
  const invQ = new THREE.Quaternion();
  function cullMasks() {
    invQ.copy(cube.quaternion).invert();
    for (const q of players) {
      wasVis[q.slot] = q.rig.visible ? 1 : 0;
      faceMask[q.slot] = 0x1f;
      if (!q.rig.visible) continue;
      if (q === hiddenPl) { faceMask[q.slot] = 0; continue; }         // his own body: it cast its shadow in the first face
      tA.set(q.rig.position.x, q.rig.position.y + 1.0, q.rig.position.z).sub(smEye);
      const dist = tA.length();
      if (dist < 5) continue;
      tA.applyQuaternion(invQ).multiplyScalar(1 / dist);
      const margin = 0.9553 + Math.asin(Math.min(1, 2.2 / dist));   // the face's corner half-angle (54.7°) + the body
      const within = c => Math.acos(THREE.MathUtils.clamp(c, -1, 1)) < margin;
      faceMask[q.slot] = (within(tA.x) ? 1 : 0) | (within(-tA.x) ? 2 : 0) | (within(tA.y) ? 4 : 0)
                       | (within(-tA.y) ? 8 : 0) | (within(tA.z) ? 16 : 0);
    }
  }
  let lastT = 0, slow = 0;
  function render() {
    if (!eyeOn || !eyeInit) return false;
    fitProjection();
    eyeMat.uniforms.uKnown.value = known;
    if (cube.coordinateSystem !== renderer.coordinateSystem) {
      cube.coordinateSystem = renderer.coordinateSystem;
      cube.updateCoordinateSystem();
    }
    cube.updateMatrixWorld(true);
    const sm = renderer.shadowMap, auto = sm.autoUpdate;
    sm.autoUpdate = false; sm.needsUpdate = true;
    const xr = renderer.xr.enabled;
    renderer.xr.enabled = false;
    const cams = cube.children;                            // PX NX PY NY PZ NZ
    cullMasks();
    for (let k = 0; k < 5; k++) {
      const i = FACE_ORDER[k];
      if (k > 0) for (const q of players) if (wasVis[q.slot]) q.rig.visible = !!(faceMask[q.slot] & (1 << i));
      rt.texture.generateMipmaps = k === 4;                // mips once, with every face in
      renderer.setRenderTarget(rt, i);
      renderer.render(scene, cams[i]);
    }
    for (const q of players) if (wasVis[q.slot]) q.rig.visible = true;
    renderer.setRenderTarget(null);
    renderer.render(quadScene, quadCam);
    renderer.xr.enabled = xr;
    sm.autoUpdate = auto;
    if (timeHeld()) { lastT = 0; return true; }            // a clip is being recorded: slow is fine, soft is not
    const now = performance.now();
    if (lastT && now - lastT < 250) slow = now - lastT > 28 ? slow + (now - lastT) : Math.max(0, slow - (now - lastT));
    lastT = now;
    if (slow > 2500 && size > 512) {
      makeTarget(size > 768 ? 768 : 512); slow = 0;
      console.warn(`[gaze] eye view: faces down to ${size} px`);
    }
    return true;
  }

  // ---- once a frame ----
  const zones = new Int8Array(NSLOTS);
  const others = [];
  function tick(ctx) {
    const { dt, frame, f0, sought, cutNow } = ctx;
    clock += dt;
    refreshMenu(performance.now());
    const pl = sel();
    if (!pl) return;
    // the head frame: the data's while the joints are there, held HOLD
    // after they drop out, then the body's facing with the gaze unknown
    const st = driver.state.get(slot);
    const live = pl.rig.visible && driver.posedNow.has(slot) && !!st?.L && !!headFrame(st.L, raw);
    if (live) { lastDataT = clock; holdFrame(pl); }
    const fresh = live || clock - lastDataT < HOLD;
    if (!fresh) standIn(pl);
    easeFrame(dt, frSnap || sought || cutNow); frSnap = false;
    seenAxis(fr.fwd, fwdC);
    // the field dims over a while and comes back quickly: joints that drop out
    // for a second at the edge of the broadcast picture barely dim it
    known += ((fresh ? 1 : 0) - known) * Math.min(dt / (fresh ? 0.2 : 0.6), 1);
    const sure = known >= 0.5;                            // what the labels and the chip go by
    fieldMat.uniforms.uKnown.value = known;
    // the sightings: a seek or a cut throws the history away and reads it
    // back; a playhead running backwards (a held rewind) drops what now lies
    // ahead of it, and the reading back waits for the run to stop
    const back = frame < prevFrame;
    prevFrame = frame;
    if (sought || cutNow) resetSight();
    else if (back) unsee(frame);
    if (needLook && !lbPending && !back) { needLook = false; lookback(slot, f0); }
    others.length = 0;
    for (const q of players) if (q.rig.visible) others.push(q.rig.position);
    for (const q of players) {
      if (q === pl || !q.rig.visible) { zones[q.slot] = 0; continue; }
      tA.set(q.rig.position.x, q.rig.position.y + TARGET_H, q.rig.position.z);
      let { zone } = zoneOf(fr, tA);
      if (zone === 2 && occluded(fr.eye, q.rig.position, others)) zone = 1;
      zones[q.slot] = zone;
      // a sighting counts while the head data is there, once the zone has
      // held the player FIX_F frames: a fixation rather than a flicker of
      // the head in the data, for the edge of vision as for the cone
      if (fresh && zone === 2) {
        if (!(fixAt[q.slot] <= frame)) fixAt[q.slot] = frame;
        if (frame - fixAt[q.slot] >= FIX_F) last[q.slot] = frame;
      } else fixAt[q.slot] = NaN;
      if (fresh && zone >= 1) {
        if (!(fixAtE[q.slot] <= frame)) fixAtE[q.slot] = frame;
        if (frame - fixAtE[q.slot] >= FIX_F) lastEdge[q.slot] = frame;
      } else fixAtE[q.slot] = NaN;
    }
    updateLabels(pl, frame, zones, sure);
    chip(pl, sure);
    // the turf, the line and the ring from above; out of the eye they are not drawn
    fieldMesh.visible = ring.visible = line.visible = !eyeOn;
    if (!eyeOn) {
      ring.position.set(pl.rig.position.x, 0.03, pl.rig.position.z);
      const lp = lineGeo.attributes.position;
      lp.setXYZ(0, fr.eye.x, fr.eye.y, fr.eye.z);
      lp.setXYZ(1, fr.eye.x + fr.fwd.x * 6, fr.eye.y + fr.fwd.y * 6, fr.eye.z + fr.fwd.z * 6);
      lp.needsUpdate = true;
    } else {
      // no markers through the eyes: nobody sees icons or the clip labels
      // (debugging) over heads; the name pills stay when they are switched
      // on. The picked player's own markers would hang in front of his eyes
      for (const q of players) {
        q.icoTracked.visible = q.icoPosed.visible = q.icoGuess.visible = false;
        if (q.clipSprite) q.clipSprite.visible = false;
      }
      if (pl.nameSprite) pl.nameSprite.visible = false;
      tickEye(dt, sought);
    }
    pointAttack(pl, ctx.win.period[ctx.i0]);              // after the camera is posed for the frame
  }

  return { select, tick, render, enterEye, exitEye,
           // the chip's words, for the text drawn into a recorded clip
           get hud() {
             return chipEl.classList.contains('on')
               ? { text: chipText.textContent, guess: chipEl.classList.contains('guess'), deg: chipAtk.hidden ? null : arrowDeg } : null;
           },
           get slot() { return slot; }, get eyeOn() { return eyeOn; }, get frame() { return fr; }, get last() { return last; },
           get lastEdge() { return lastEdge; },
           get state() { return { known, fresh: clock - lastDataT < HOLD, lastDataT, clock, lbPending, size }; } };
}

// ---- the check: the match's passes ---------------------------------------------------------------
// The sight model checked against the match's passes. For every pass to a
// teammate: how long before the kick the passer last had the receiver in
// view (the edge of vision or better) and in clear sight, read from the
// tracking table and the pose cache as the lookback above reads them, with
// the same head frame, zones, occlusion and fixation rule. A
// pass proves awareness, not sight (a back-pass goes on memory and a
// shout), so this is a check on the bands, not a fit: with the passer's
// head in the data over the five seconds before the kick, the share of
// passes whose receiver had been within each angle of the held axis is the
// figure to watch across matches and pose sources. From the match page's
// console, with a player picked or not:
//   await __viewer.scanPasses()                  // the summary, the worst passes, and the rows back
//   await __viewer.scanPasses({ look: 10, worst: 40, pose5: 0.9 })
// Options: look, seconds read back before each kick (15); worst, how many
// of the longest-unseen receivers to table (25); pose5, the share of the
// last five seconds the passer's head must be in the data for a pass to be
// judged (0.8). The kick is the last jump in the ball's speed before the
// possession ends, which lands a second or so before the event's own end
// frame; the receiver is the next possession within five seconds.

export async function scanPasses({ conn, driver, pitch, FPS = 10 }, { look = 15, worst = 25, pose5 = 0.8 } = {}) {
  const { toWorld } = pitch;
  const q = async sql => (await conn.query(sql)).toArray().map(r => {
    const o = r.toJSON(); for (const k in o) if (typeof o[k] === 'bigint') o[k] = Number(o[k]); return o; });
  const passes = await q(`SELECT event_no, frame_end AS fe, period, clock_s, player_id AS pid, team_id
                          FROM 'events.parquet' WHERE kind = 'possession' AND end_type = 'pass' ORDER BY frame_end`);
  const poss = await q(`SELECT frame_start AS fs, player_id AS pid, team_id FROM 'events.parquet'
                        WHERE kind = 'possession' ORDER BY frame_start`);
  const who = Object.fromEntries((await q(`SELECT player_id, number, name, role FROM 'players.parquet'`))
    .map(p => [p.player_id, `#${p.number} ${p.name}${p.role ? ' ' + p.role : ''}`]));
  const L = {};
  for (const k of ['nose', 'lEar', 'rEar', 'lEye', 'rEye', 'midHip']) L[k] = new THREE.Vector3();
  const fr = newFrame(), tgt = new THREE.Vector3(), axis = new THREE.Vector3(), dir = new THREE.Vector3();
  const clock = s => `${Math.floor(s / 60)}:${String(Math.floor(s % 60)).padStart(2, '0')}`;
  const rows = [];
  for (const p of passes) {
    // the receiver: the next possession within five seconds, by someone else
    const nx = poss.find(o => o.fs >= p.fe - 2 && o.fs <= p.fe + 5 * FPS && o.pid !== p.pid);
    if (!nx || nx.team_id !== p.team_id) continue;       // nobody took it, or the other side did
    // the kick: the last jump in the ball's speed before the possession ends
    const ball = await q(`SELECT seq, x, y FROM 'frames.parquet' WHERE player_id = 0
                          AND seq BETWEEN ${p.fe - 15} AND ${p.fe + 3} ORDER BY seq`);
    let kick = null, prev = 0, bestJump = 0, bestAt = p.fe;
    for (let i = 1; i < ball.length; i++) {
      const s = Math.hypot(ball[i].x - ball[i - 1].x, ball[i].y - ball[i - 1].y) * FPS, jump = s - prev;
      if (s >= 4 && jump >= 2.5) kick = ball[i - 1].seq;
      if (s >= 4 && jump > bestJump) { bestJump = jump; bestAt = ball[i - 1].seq; }
      prev = s;
    }
    if (kick === null) kick = bestAt;
    // the window before it, as the lookback reads it
    const a = kick - look * FPS;
    const tbl = await q(`SELECT seq, frame_id, player_id, x, y FROM 'frames.parquet'
                         WHERE seq BETWEEN ${a} AND ${kick} AND player_id <> 0 ORDER BY seq`);
    const by = new Map();
    for (const o of tbl) {
      if (!by.has(o.seq)) by.set(o.seq, { fid: o.frame_id, pos: new Map() });
      const w = toWorld(o.x, o.y);
      by.get(o.seq).pos.set(o.player_id, { x: w.x, z: w.z });
    }
    const seqs = [...by.keys()].sort((x, y) => x - y);
    if (!seqs.length) continue;
    const fids = seqs.map(s => by.get(s).fid);
    const pw = await driver.src.window(Math.floor(Math.min(...fids) * POSE_PER_TRACKING) - 1,
                                       Math.ceil(Math.max(...fids) * POSE_PER_TRACKING) + 1);
    // walked back from the kick to the first cut; a sighting is FIX_F + 1
    // samples running in the zone (pairs, with FIX_F one frame), and a
    // sample with no head or no position breaks the run
    let was2 = 0, was3 = 0, lastView = null, lastClear = null;
    let n5 = 0, posed5 = 0, zoneNow = null, dist = null, nearest = Infinity, span = 0;
    for (let k = seqs.length - 1; k >= 0; k--) {
      const s = seqs[k], o = by.get(s);
      if (k < seqs.length - 1 && by.get(seqs[k + 1]).fid - o.fid > 15) break;    // a cut: before it is another time
      span++;
      const rp = o.pos.get(p.pid), tp = o.pos.get(nx.pid);
      if (!rp || !tp) { was2 = was3 = 0; continue; }
      const in5 = kick - s < 5 * FPS;
      if (in5) n5++;
      const pp = o.fid * POSE_PER_TRACKING;
      const j = pw.get(Math.round(pp))?.get(p.pid) ?? pw.get(Math.floor(pp))?.get(p.pid) ?? pw.get(Math.ceil(pp))?.get(p.pid);
      if (!j) { was2 = was3 = 0; continue; }
      for (const key in L) L[key].set(j[JI[key] * 3], j[JI[key] * 3 + 1], j[JI[key] * 3 + 2]);
      if (!headFrame(L, fr)) { was2 = was3 = 0; continue; }
      if (in5) posed5++;
      if (!isNaN(L.midHip.x)) { fr.eye.x += rp.x - L.midHip.x; fr.eye.z += rp.z - L.midHip.z; }   // the eye over the tracked spot
      tgt.set(tp.x, TARGET_H, tp.z);
      let z = zoneOf(fr, tgt).zone;
      if (z === 2 && occluded(fr.eye, tp, o.pos.values())) z = 1;
      if (zoneNow === null) { zoneNow = z; dist = Math.hypot(tp.x - rp.x, tp.z - rp.z); }
      if (in5) {
        dir.subVectors(tgt, fr.eye).normalize();
        nearest = Math.min(nearest, Math.acos(THREE.MathUtils.clamp(dir.dot(seenAxis(fr.fwd, axis)), -1, 1)) * DEG);
      }
      const in2 = z >= 1 ? 1 : 0, in3 = z === 2 ? 1 : 0;
      if (in2 && was2 && lastView === null) lastView = seqs[k + 1];
      if (in3 && was3 && lastClear === null) lastClear = seqs[k + 1];
      was2 = in2; was3 = in3;
      if (lastView !== null && lastClear !== null) break;
    }
    rows.push({ event: p.event_no, period: p.period, clock: clock(p.clock_s), kick,
                passer: who[p.pid], receiver: who[nx.pid], dist_m: dist == null ? null : +dist.toFixed(1),
                zone_now: zoneNow, nearest_5s: isFinite(nearest) ? Math.round(nearest) : null,
                posed_5s: n5 ? +(posed5 / n5).toFixed(2) : 0, span_s: span / FPS,
                view_s: lastView === null ? null : (kick - lastView) / FPS,
                clear_s: lastClear === null ? null : (kick - lastClear) / FPS });
  }
  // the summary: only the passes with the passer's head in the data are judged
  const judged = rows.filter(r => r.posed_5s >= pose5 && r.span_s >= 5);
  const bucket = r => r.view_s === null ? 'not in ' + look + ' s' : r.view_s <= FIX_F / FPS ? 'now'
    : r.view_s < 1 ? 'under 1 s' : r.view_s < 3 ? '1–3 s' : r.view_s < 8 ? '3–8 s' : '8 s and more';
  const hist = {};
  for (const r of judged) hist[bucket(r)] = (hist[bucket(r)] || 0) + 1;
  const within = lim => judged.filter(r => r.nearest_5s !== null && r.nearest_5s <= lim).length;
  const pct = n => `${n} (${Math.round(100 * n / Math.max(1, judged.length))}%)`;
  console.log(`[scan] ${rows.length} passes to a teammate, ${judged.length} judged (the passer's head in the data for ${pose5 * 100}% of the 5 s before the kick, no cut inside them)`);
  console.log(`[scan] the receiver last in view, within ${PERI_DEG}° of the held axis, before the kick:`, hist);
  console.log('[scan] the receiver within N° of the held axis at some point in the last 5 s:',
    Object.fromEntries([45, 60, 75, 90, 120].map(l => [l + '°', pct(within(l))])));
  console.table(judged.filter(r => r.view_s === null || r.view_s >= 3)
    .sort((x, y) => (y.view_s ?? Infinity) - (x.view_s ?? Infinity)).slice(0, worst));
  return { rows, judged, hist };
}
