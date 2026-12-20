// The animation clips: which GRF clip plays for each movement and action,
// where in each action clip the foot (or hand, or head) meets the ball, and
// the repairs the clips need before they loop (root motion stripped, half
// strides doubled). loadClips picks them out of clips.glb; timeActions and
// throwTiming turn the contact fractions into timeline frames either side of
// each event, so the contact lands on the event frame.
import * as THREE from 'three';

export const CLIPS = {
  idle:   { name: 'movement/idle/000_idlelevel1', speed: 0 },
  // mined from the body-pose data (mined.js): the walk and the backpedal,
  // which GRF never had, each at the median pace of the strides it averages
  // (speed filled in at load). The throw-in stays GRF: the data's wrists
  // top out about 1.6 m on a throw (a hand's reach short of a real one,
  // wrists being its noisiest joints), so an averaged throw keeps the hands
  // at head height
  walk:   { mined: 'walk' },
  back:   { mined: 'back' },
  side_l: { mined: 'side_l' },       // sidestep to the player's left (travel +x in the rig)
  side_r: { mined: 'side_r' },
  // the run and the sprint, mined too (the GRF cycles when the asset lacks
  // them): each at the median pace of the strides it averages. The GRF jog
  // is a with-ball cycle; it stays as carryjog for a carrier at jog pace
  jog:    { mined: 'run',    name: 'ballcontrol/walk/000',           speed: 5.04 },
  sprint: { mined: 'sprint', name: 'movement/sprint/000_idlelevel1', speed: 7.0 },
  carryjog: { name: 'ballcontrol/walk/000',         speed: 5.04 },
  throw:  { name: 'highpass/idle/special/000_throw', speed: 0 },
  hold:   { name: 'movement_special/idle/special/000_holdball', speed: 0 },
  carry:  { name: 'movement_special/dribble/special/000_holdball', speed: 3.50 },
  // with-ball sprint for carry spans (speed measured off the .anim root
  // track). No with-ball idle: the ballcontrol idle stances crouch over the
  // ball, and tracked drift makes a crouch glide. Standing carriers keep the
  // plain idle; the possession ring marks the ball.
  dribble:  { name: 'ballcontrol/sprint/000', speed: 7.0 },
};
// Without the mined backpedal (GRF has no backpedal cycle; the 180 family
// turns the body) backpedal is the jog cycle played in reverse.
export const RUNGS = new Set(['idle', 'walk', 'back', 'side_l', 'side_r', 'jog', 'sprint', 'throw']);
// the walk, the sidesteps and the backpedal are one pace tier, told apart
// by where the body travels against where it faces (animate.js)
export const SLOW = new Set(['walk', 'back', 'side_l', 'side_r']);
// GRF ships no slow-walk cycle (steady-state cycles are idle, walk 5.04 m/s
// and sprint 7.0): with the mined walk, the ladder is idle / walk / jog /
// sprint; without it anything between standing and a jog is the jog clip
// played slowly. A planted idle under tracked drift reads as a glide, so
// the walk starts early (0.7 m/s) with a stride floor of 1.0 m/s.
export const IDLE_OUT = 0.7;        // idle -> jog, without the mined walk
export const WALK_START = 0.45;     // idle -> walk: a glide in the idle stance reads worse than a slow shuffle
export const IDLE_IN = 0.3;         // walk (or jog) -> idle
export const WALK_OUT = 2.6;        // walk -> jog: the data's walkers top out about 2.3 m/s
export const WALK_IN = 2.0;         // jog -> walk
export const JOG_MIN_RATE = 0.2;    // x the jog clip's speed: about 1 m/s of stride

// event-driven action clips. GRF names describe engine intent, not motion,
// so each was verified visually against the source animation.
// contact = fraction of the clip where foot/hand meets ball; the scheduler
// aligns that instant with the event's release/reception frame.
export const ACTION_CLIPS = {
  pass:     { name: 'pass/idle/000',                     contact: 0.60, slow: 1.0 },
  shot:     { name: 'shot/idle/020',                     contact: 0.50, slow: 1.2 },
  highpass: { name: 'highpass/idle/000_long',            contact: 0.50, slow: 1.0 },
  header:   { name: 'pass/idle/nonbase/000_header',      contact: 0.50, slow: 1.0 },
  header_jump: { name: 'pass/idle/nonbase/000_header_jump_forwards', contact: 0.50, slow: 1.0 },
  gkthrow:  { name: 'pass/idle/special/000_throw',       contact: 0.45, slow: 1.0 },
  trap:     { name: 'trap/idle/000_IB000',               contact: 0.50, slow: 1.0 },
  pass_walk:     { name: 'pass/walk/000',      contact: 0.54, slow: 1.0, moving: true, speed: 3.76 },
  pass_sprint:   { name: 'pass/sprint/000',    contact: 0.53, slow: 1.0, moving: true, speed: 5.53 },
  shot_walk:     { name: 'shot/walk/010_short', contact: 0.32, slow: 1.0, moving: true, speed: 4.16 },
  shot_sprint:   { name: 'shot/sprint/030',    contact: 0.33, slow: 1.0, moving: true, speed: 4.79 },
  // no straight-ahead highpass sprint clip ships (highpass/sprint/* is the
  // 090 pair), so a sprinting clearance uses the walk swing, stretched faster
  highpass_walk:   { name: 'highpass/walk/000', contact: 0.32, slow: 1.0, moving: true, speed: 4.13 },
  highpass_sprint: { name: 'highpass/walk/000', contact: 0.32, slow: 1.0, moving: true, speed: 4.13 },
  trap_walk:   { name: 'trap/walk/000_D000_IB090',        contact: 0.62, slow: 1.0, moving: true, speed: 4.19 },
  trap_sprint: { name: 'trap/sprint/000_D000_IB090_decel', contact: 0.62, slow: 1.0, moving: true, speed: 5.83 },
  // half-turn receptions: face the arriving ball, trap, turn out and go.
  trap_l:   { name: 'trap/idle/135_IB000_accel_left_shallowangle', contact: 0.35, slow: 1.0, travel: 0.74, exitDeg: 143.5 },
  trap_r:   { name: 'trap/idle/135_IB000_accel_right',   contact: 0.35, slow: 1.0, travel: 0.73, exitDeg: -148.5 },
  trap_r90: { name: 'trap/idle/090_IB000_accel_optional', contact: 0.35, slow: 1.0, travel: 0.71, exitDeg: -89.4 },
  // standing-carrier turns: the ballcontrol/idle family turns WITH the ball
  // at the feet. GRF clips carry no baked rotation (verified against the
  // GLB rotation tracks) — the engine rotates the rig through the angle
  // while the footwork sells it, exactly like the trap-and-turns. The
  // name's number is the intended magnitude; the SIGN comes per instance
  // from act.turn (each angle ships in one handedness only, so half the
  // turns play mirrored footwork — invisible at pitch zoom).
  // movement/idle _accel: the UPRIGHT turn family (no-ball posture). Every
  // on-ball clip in the library is authored crouched over the ball, so
  // between upright idle bookends they read as crouch-down / turn /
  // stand-up (ballcontrol/idle and movement/dribble _decel both tried and
  // rejected for exactly that). The ball still swings round via the
  // contact magnet; the baked step-off reads as stepping toward the pass.
  bturn_45:  { name: 'movement/idle/045_accel', contact: 0.15, slow: 1.0, travel: 0.1, exitDeg: 45 },
  bturn_90:  { name: 'movement/idle/090_accel', contact: 0.15, slow: 1.0, travel: 0.1, exitDeg: 90 },
  bturn_135: { name: 'movement/idle/135_accel', contact: 0.15, slow: 1.0, travel: 0.1, exitDeg: 135 },
  bturn_180: { name: 'movement/idle/180_accel', contact: 0.15, slow: 1.0, travel: 0.05, exitDeg: 180 },
  // the same turns mined from the pose data (a receiver turning with the
  // ball at his feet), a left and a mirrored right of each; events.js asks
  // for these and names the GRF turn as the fallback
  ballturn_45_l:  { mined: true, contact: 0.15, slow: 1.0, travel: 0.1, exitDeg: 45 },
  ballturn_45_r:  { mined: true, contact: 0.15, slow: 1.0, travel: 0.1, exitDeg: -45 },
  ballturn_90_l:  { mined: true, contact: 0.15, slow: 1.0, travel: 0.1, exitDeg: 90 },
  ballturn_90_r:  { mined: true, contact: 0.15, slow: 1.0, travel: 0.1, exitDeg: -90 },
  ballturn_135_l: { mined: true, contact: 0.15, slow: 1.0, travel: 0.1, exitDeg: 135 },
  ballturn_135_r: { mined: true, contact: 0.15, slow: 1.0, travel: 0.1, exitDeg: -135 },
  ballturn_180_l: { mined: true, contact: 0.15, slow: 1.0, travel: 0.05, exitDeg: 180 },
  ballturn_180_r: { mined: true, contact: 0.15, slow: 1.0, travel: 0.05, exitDeg: -180 },
  // the one-clip version for the full about-face: turn AND pass in a
  // single motion — no chain seam. Body starts facing the OLD way (fx is
  // set to the arrival direction, not the outgoing ball); the travel
  // machinery rotates through act.turn during the swing and the fold
  // lands him facing his pass.
  pass_turn180: { name: 'pass/dribble/180_turn', contact: 0.55, slow: 1.0, travel: 0.3, exitDeg: 180 },
  shot_turn180: { name: 'shot/walk/180_turn', contact: 0.55, slow: 1.0, travel: 0.3, exitDeg: 180 },
  highpass_turn180: { name: 'highpass/walk/180_turn', contact: 0.55, slow: 1.0, travel: 0.3, exitDeg: 180 },
  // lofted shot (chip/lob, or a skied drive): no dedicated high-shot clip
  // ships, but the lofted SWING is the highpass motion — lean back, scoop.
  // Keeps shot identity (baseKey strips _loft → red pulse + trail).
  shot_loft:        { name: 'highpass/idle/000_long', contact: 0.50, slow: 1.0 },
  shot_loft_walk:   { name: 'highpass/walk/000', contact: 0.32, slow: 1.0, moving: true, speed: 4.13 },
  shot_loft_sprint: { name: 'highpass/walk/000', contact: 0.32, slow: 1.0, moving: true, speed: 4.13 },
  chest:    { name: 'trap/idle/highballs/000_chest',     contact: 0.55, slow: 1.0 },
  gk_ground:{ name: 'deflect/idle/000_ground_holdball',  contact: 0.60, slow: 1.0 },
  // diving save attempts (ball passes to the side): per GRF root motion,
  // 090_ground dives left and 090_midheight dives right. The side matches the spill
  gk_dive_l:{ name: 'deflect/idle/090_ground_deflect_far',    contact: 0.45, slow: 1.0 },
  gk_dive_r:{ name: 'deflect/idle/090_midheight_deflect_far', contact: 0.45, slow: 1.0 },
  gk_knee:  { name: 'deflect/idle/000_kneeheight_holdball', contact: 0.60, slow: 1.0 },
  gk_trunk: { name: 'deflect/idle/000_trunk_holdball',   contact: 0.60, slow: 1.0 },
  gk_high:  { name: 'deflect/idle/000_high_holdball',    contact: 0.60, slow: 1.0 },

  // The feed does not say HOW the tackle was made: there is no
  // slide/standing/block field and `interplayer_direction` is null on every
  // row, and tacklers' tracking shows them keep running. So `sliding/*`
  // stays unwired and a tackle is one of these standing challenges.
  tackle_front:   { name: 'interfere/idle/000_front',   contact: 0.40, slow: 1.0, moving: true },
  tackle_side:    { name: 'interfere/idle/000_side',    contact: 0.40, slow: 1.0, moving: true },
  tackle_stretch: { name: 'interfere/walk/000_stretch', contact: 0.40, slow: 1.0, moving: true },
  tackle_reach:   { name: 'interfere/sprint/000_reach', contact: 0.55, slow: 1.0, moving: true },
  tackle_behind:  { name: 'interfere/walk/000_decel_side_behind', contact: 0.45, slow: 1.0, moving: true },
  // The victim. Contact sits early: the clip after the contact instant is
  // the fall. `hold` keeps the player on the ground afterwards instead of
  // popping upright (same mechanism as the keeper's dive). trip_t3 is a
  // full horizontal tumble; t1 is a stumble for a player knocked off the
  // ball.
  trip_hard_run:  { name: 'trip/trip_t3/sprint/000',    contact: 0.15, slow: 1.0, moving: true, hold: 22 },
  trip_hard_walk: { name: 'trip/trip_t3/walk/000_000',  contact: 0.15, slow: 1.0, moving: true, hold: 22 },
  trip_hard_idle: { name: 'trip/trip_t2/idle/000_000',  contact: 0.15, slow: 1.0, moving: true, hold: 18 },
  trip_soft_run:  { name: 'trip/trip_t1/sprint/000_sidebump',   contact: 0.20, slow: 1.0, moving: true },
  trip_soft_walk: { name: 'trip/trip_t1/walk/000_protectfront', contact: 0.20, slow: 1.0, moving: true },
  trip_soft_idle: { name: 'trip/trip_t1/idle/000_protectfront', contact: 0.20, slow: 1.0, moving: true },
  // continuation, never scheduled from an event: a fouled player lies prone
  // until the tracked position leaves the fall spot, then this picks him up
  // (trip_t3 finishes face-down, hence the from_front clip)
  getup: { name: 'movement_special/idle/special/000_stand_up_from_front', contact: 0.0, slow: 1.0 },
  // The slide tackle, the fall and the get-ups were also mined from the
  // pose data and tried here (mine_clips.mjs --what slide,fall,getup still
  // builds them): a few dozen samples each, and the median of a few dozen
  // tumbles made at different moments contorts the trunk however they are
  // clustered. They are not shipped; the GRF trips and stand-up play.
};
// stand-up plays stretched: 0.76 s at 1x reads as a spring
export const GETUP_SLOW = 1.3;
// challenge magnet target: rig-origin gap at which a tackle's outstretched
// leg lands on the victim's legs (the interfere clips reach ~0.8-1.0 m)
export const TACKLE_REACH = 0.9;

// snaps the ball to the kicking player's foot (or head)
// at the moment of a kick, so the kick doesn't look like it misses.
export const CONTACT_POINT = {
  pass:     { reach: 0.42, y: null },
  shot:     { reach: 0.45, y: null },
  highpass: { reach: 0.42, y: null },
  trap:     { reach: 0.35, y: null },
  trap_l:   { reach: 0.35, y: null },
  trap_r:   { reach: 0.35, y: null },
  bturn_45:  { reach: 0.35, y: null },   // ball swings round with the turn
  bturn_90:  { reach: 0.35, y: null },
  bturn_135: { reach: 0.35, y: null },
  bturn_180: { reach: 0.35, y: null },
  ballturn_45_l: { reach: 0.35, y: null }, ballturn_45_r: { reach: 0.35, y: null },
  ballturn_90_l: { reach: 0.35, y: null }, ballturn_90_r: { reach: 0.35, y: null },
  ballturn_135_l: { reach: 0.35, y: null }, ballturn_135_r: { reach: 0.35, y: null },
  ballturn_180_l: { reach: 0.35, y: null }, ballturn_180_r: { reach: 0.35, y: null },
  pass_turn180: { reach: 0.42, y: null },
  trap_r90: { reach: 0.35, y: null },
  // keeper catches: the ball goes to the gloves, where the clip's hands
  // close (ball.js reads the two wrists), not to a point on the body — the
  // hands close 20..30 cm from any such point, on nothing. The body
  // fallbacks are for a skeleton without forearm bones.
  gk_ground:{ hands: true, reach: 0.45, y: 0.25 },
  gk_knee:  { hands: true, reach: 0.40, y: 0.55 },
  header:      { bone: 'neck',   lift: 0.16, bodyR: 0.16 },
  header_jump: { bone: 'neck',   lift: 0.16, bodyR: 0.16 },
  chest:       { bone: 'middle', lift: 0.10, bodyR: 0.17 },
  gkthrow:     { bone: 'neck',   lift: 0.10, bodyR: 0.15 },
  gk_trunk:    { hands: true, bone: 'middle', lift: 0.00, bodyR: 0.17 },
  gk_high:     { hands: true, bone: 'neck',   lift: 0.24, bodyR: 0.13 },
};

// pass_walk / pass_sprint use the same contact point as pass
export const baseKey = k => k.replace(/_(walk|sprint)$/, '').replace(/_(turn180|loft)$/, '');
for (const k in ACTION_CLIPS)
  if (!CONTACT_POINT[k] && CONTACT_POINT[baseKey(k)])
    CONTACT_POINT[k] = CONTACT_POINT[baseKey(k)];

// ---------- root motion ----------
// Strip horizontal root motion: GRF cycles translate the skeleton root each
// loop, but pitch position comes from tracking, so leaving it in makes
// players surge ahead and snap back every loop. Vertical stays: it carries
// jumps and stride bounce. Track values are GRF Z-up (Y-up fix is a parent
// rotation node), so x,y are horizontal and z is height.
function stripRootMotion(animations) {
  for (const c of animations)
    for (const t of c.tracks) {
      if (t.name !== 'player.position') continue;
      for (let i = 0; i < t.values.length; i += 3) {
        t.values[i] = 0; t.values[i + 1] = 0;
      }
    }
}

// ---------- half-stride repair ----------
// Every GRF locomotion clip is a single step, not a full stride: it ends with
// the legs mirrored relative to its start. The engine mirrored the skeleton
// on alternate cycles; THREE.LoopRepeat replays the same keys, so the same
// leg leads every time and the player hops. Fix: splice a mirrored copy onto
// the end so one loop is a full stride ending in the start pose.
//
// The mirror is a reflection across the sagittal plane (normal = GRF x): swap
// left_*/right_* tracks and negate (qy, qz), keeping (qx, qw). In the source
// .anim, left_thigh frame 0 equals mirror(right_thigh last frame) on every
// locomotion clip. Ground speed is unchanged (2x travel over 2x time), so
// CLIPS.speed and the timeScale ladder still hold.
const mirrorBone = n => n.startsWith('left_')  ? 'right_' + n.slice(5)
                      : n.startsWith('right_') ? 'left_'  + n.slice(6) : n;

// q and −q are the same rotation, so compare both signs
const poseErr = (a, b) => {
  let dm = 0, dp = 0;
  for (let i = 0; i < a.length; i++) {
    dm = Math.max(dm, Math.abs(a[i] - b[i]));
    dp = Math.max(dp, Math.abs(a[i] + b[i]));
  }
  return Math.min(dm, dp);
};
const lastKey = t => Array.from(t.values.slice(t.values.length - t.getValueSize()));
const firstKey = t => Array.from(t.values.slice(0, t.getValueSize()));

// true when the end pose matches mirror(start) better than start itself.
// Idle/hold stances loop cleanly (self-err 0) and are left alone.
function isHalfStride(clip) {
  const byName = new Map(clip.tracks.map(t => [t.name, t]));
  let self = 0, mirror = 0;
  for (const t of clip.tracks) {
    const [node, prop] = t.name.split('.');
    if (prop !== 'quaternion') continue;
    const end = lastKey(t);
    self = Math.max(self, poseErr(end, firstKey(t)));
    const src = byName.get(`${mirrorBone(node)}.${prop}`);
    if (!src) return false;                       // asymmetric track set: bail
    const m = firstKey(src); m[1] = -m[1]; m[2] = -m[2];
    mirror = Math.max(mirror, poseErr(end, m));
  }
  return self > 0.05 && mirror < self;
}

function doubleStride(clip) {
  const T = clip.duration;
  const byName = new Map(clip.tracks.map(t => [t.name, t]));
  const tracks = clip.tracks.map(t => {
    const [node, prop] = t.name.split('.');
    const src = byName.get(`${mirrorBone(node)}.${prop}`) || t;
    const size = t.getValueSize();
    const times = Array.from(t.times);
    const values = Array.from(t.values);
    const seam = times[times.length - 1];
    for (let i = 0; i < src.times.length; i++) {
      const time = src.times[i] + T;
      if (time <= seam + 1e-6) continue;          // the seam key is already there
      const v = Array.from(src.values.slice(i * size, i * size + size));
      if (prop === 'quaternion') { v[1] = -v[1]; v[2] = -v[2]; }
      else v[0] = -v[0];    // root: flip the lateral axis (horizontal is stripped above)
      times.push(time);
      values.push(...v);
    }
    return new t.constructor(t.name, times, values);
  });
  return new THREE.AnimationClip(`${clip.name}#stride`, 2 * T, tracks);
}

// ---------- the clip table ----------
// clipOf[key] is the THREE.AnimationClip to play for a CLIPS or ACTION_CLIPS
// key: root motion stripped, locomotion cycles doubled to a full stride.
// mined ({ clips, meta }, mined.js) supplies the keys whose spec names a
// mined clip, when the asset has it; its speed goes on the spec.
export function loadClips(animations, dlog, mined = { clips: {}, meta: {} }) {
  stripRootMotion(animations);
  const clipOf = {};
  for (const k in CLIPS) {
    const m = CLIPS[k].mined && mined.clips[CLIPS[k].mined];
    if (m) {
      clipOf[k] = m;
      if (mined.meta[CLIPS[k].mined].speed) CLIPS[k].speed = mined.meta[CLIPS[k].mined].speed;
      clipOf[k].mined = mined.meta[CLIPS[k].mined];
      continue;
    }
    if (!CLIPS[k].name) continue;                 // mined only, and the asset lacks it: no such rung
    const c = animations.find(a => a.name === CLIPS[k].name);
    if (!c) { console.warn('clip missing from clips.glb:', CLIPS[k].name); continue; }
    if (isHalfStride(c)) {
      clipOf[k] = doubleStride(c);
      // sanity check: a doubled clip should end in its start pose
      const t0 = clipOf[k].tracks.find(t => t.name === 'left_thigh.quaternion');
      dlog(`[stride] ${k} (${c.name}) doubled ${c.duration.toFixed(2)}s ->`
        + ` ${clipOf[k].duration.toFixed(2)}s, loop seam err `
        + (t0 ? poseErr(lastKey(t0), firstKey(t0)).toFixed(4) : 'n/a'));
    } else clipOf[k] = c;
  }
  for (const k in ACTION_CLIPS) {
    if (ACTION_CLIPS[k].mined) {                  // from the pose data; absent when the asset lacks it
      if (mined.clips[k]) { clipOf[k] = mined.clips[k]; clipOf[k].mined = mined.meta[k]; }
      continue;
    }
    const c = animations.find(a => a.name === ACTION_CLIPS[k].name);
    if (c) clipOf[k] = c;
    else console.warn('action clip missing from clips.glb:', ACTION_CLIPS[k].name);
  }
  // the mined standing turns, turn_<45|90|135|180>_<l|r>: the ladder's
  // standing turn (animate.js) plays them by facing error and side
  for (const k in mined.clips) if (k.startsWith('turn_')) { clipOf[k] = mined.clips[k]; clipOf[k].mined = mined.meta[k]; }
  return clipOf;
}

// ---------- timing ----------
// timing windows: pre/post timeline frames either side of the event so the
// clip's contact instant lands on the release/reception frame. Returns
// MAX_PRE, the widest — the render loop's seq-sorted scan needs a cutoff, and
// a hardcoded one would silently drop longer clips (trips are 3x a pass).
// Actions with no clip are dropped from actionsBySlot.
export function timeActions(actionsBySlot, clipOf, FPS) {
  let MAX_PRE = 1;
  for (const [slot, arr] of actionsBySlot) {
    const ok = [];
    for (const a of arr) {
      if (!clipOf[a.key] && a.alt && clipOf[a.alt]) a.key = a.alt;   // a variant the asset lacks: the pooled clip
      if (!clipOf[a.key]) continue;
      const spec = ACTION_CLIPS[a.key];
      a.dur = clipOf[a.key].duration;
      // stride match: stretch a moving clip so its ground speed matches the
      // player's tracked speed (slow > 1 = play longer). Clamped: beyond about
      // a third either way the stride stops reading as one. Prevents a running
      // kick skating; contact still lands on the event frame since pre/post
      // derive from the same `slow`. Keyed on `speed`, not `moving`: tackles
      // and trips are one-off actions with no stride to match.
      a.slow = spec.speed && a.sp > 0.5
        ? THREE.MathUtils.clamp(spec.speed / a.sp, 0.7, 1.4) : spec.slow;
      a.pre = Math.max(1, Math.round(spec.contact * a.dur * a.slow * FPS));
      a.post = Math.round((1 - spec.contact) * a.dur * a.slow * FPS) + 2;
      // fumbled catch: cut right after contact — hands close on nothing
      if (a.fumble) a.post = Math.min(a.post, 3);
      // moving clips must never outlive their baked frames: the +2 margin
      // below pushes the window past the clip's end, where clampWhenFinished
      // freezes the final pose while the body sprints on — a sub-second
      // frozen "hold" after every sprinting pass (pass_sprint @00:42:
      // content exhausted ~2 frames after contact, window ran to +4). End
      // the window with the content; the crossfade to locomotion takes it
      // from the follow-through. Standing clips keep the margin — they are
      // pinned, so a clamped tail cannot glide.
      if (spec.moving)
        a.post = Math.min(a.post,
          Math.max(1, Math.round(a.dur * a.slow * FPS) - a.pre - 1));
      MAX_PRE = Math.max(MAX_PRE, a.pre);
      // diving save: hold the prone pose until the recovery scoop
      if (a.postHold) a.post = Math.max(a.post, Math.min(a.postHold, 35));
      // felled player: hold the prone pose rather than popping upright
      if (spec.hold) a.post = Math.max(a.post, spec.hold);
      // stand up when the track does: prone until standAt (tracked position
      // leaves the fall spot), then the get-up clip. spec.hold is the fallback
      // when no departure was measured.
      const gk = 'getup';   // the GRF stand-up, stretched
      if (a.standSeq && clipOf[gk]) {
        a.getupKey = gk;
        a.getupSlow = GETUP_SLOW;
        a.clipEndF = Math.round(a.dur * a.slow * FPS) - a.pre; // tumble lands, frames after seq
        a.standAt = THREE.MathUtils.clamp(
          a.standSeq, a.seq + a.clipEndF + 2, a.seq + 150);
        a.post = a.standAt - a.seq
               + Math.round(clipOf[gk].duration * a.getupSlow * FPS) + 2;
      }
      ok.push(a);
    }
    actionsBySlot.set(slot, ok);
  }
  return MAX_PRE;
}

// throw timing: the clip is driven by the timeline so its release pose lands
// on the ball's first tracked flight frame. The GRF throw clip is only 0.5 s,
// so it plays slowed with a settle phase before it; the mined throw is real
// time, its release where the data's hands opened.
export function throwTiming(clipOf, FPS) {
  const mined = clipOf.throw.mined;
  const THROW_RELEASE_AT = mined ? mined.release : 0.45;   // fraction of the throw clip where hands release
  const THROW_SLOW = mined ? 1.0 : 2.0;                    // clip playback stretch
  const THROW_PRE = Math.round(clipOf.throw.duration * THROW_RELEASE_AT * THROW_SLOW * FPS);
  const THROW_POST = Math.round(clipOf.throw.duration * (1 - THROW_RELEASE_AT) * THROW_SLOW * FPS) + 6;
  const THROW_SETUP = 12;          // frames of glide-to-spot + stand before the wind-up
  const THROW_CARRY = 35;          // frames before release the thrower carries the ball —
                                   // dead-time compression jump-cuts into the restart, so
                                   // without this the ball lies frozen metres away
  return { THROW_RELEASE_AT, THROW_SLOW, THROW_PRE, THROW_POST, THROW_SETUP, THROW_CARRY };
}
