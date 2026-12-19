// Pose-driven players: SkillCorner body-pose joints (29 per detected player,
// 25 fps, pitch metres) retargeted onto the 14-bone player.
//
// Every bone gets an anatomical frame built from two joint vectors: the limb
// direction and a hinge normal or lateral axis. The same frame built from the
// model's natural standing pose (assets/natural_pose.json, measured in
// Blender) is the reference, so a bone's world rotation is
//     W = (F_target · F_naturalᵀ) · W_natural,   W_natural = R_restToNatural · W_rest
// and the model keeps its own limb lengths, taking only directions from the
// data. Local quaternions follow parents first; the clips never know.
//
// Frame rate: pose frame = 2.5 × tracking frame_id. Poses are interpolated
// between the two neighbouring pose frames and smoothed with a short EMA.
// The body is grounded on the MODEL (SkillCorner's z is a soft estimate: its
// feet sit under the turf in a sixth of the frames, a hand's width under in
// one frame in fifty): whichever point that can meet the turf is lowest —
// soles, knees, seat, hands, shoulders, head — is lifted onto it at once,
// and settles back onto it through a slow EMA, so a jump still lifts.
//
// Placement: the pose is anchored on the tracked position (mid-hip over the
// track), because the pose detections sit 0.3 m (median) to 2 m from the
// extrapolated tracking the rest of the viewer is built on; ?poseabs places
// it at the pose data's own coordinates instead. Joints come and go (about
// three quarters of the player-frames of a phase carry them), so a pose
// blends in over 0.15 s and, when it drops out, the last one is held and
// blends back to the clip over 0.4 s, the root going back where the clip
// keeps it (the clips never move a bone's position, so nothing else would).
//
// Throw-ins: the ball tracker names the release late (its first flight
// sample comes a tenth to a third of a second after the thrower's hands have
// opened, in most clean throws), so once the data is open each posed
// thrower's hold is read off it and the throw's release is moved to the
// frame his hands open (refineThrows); the viewer's throw glue flies the
// ball from there.
//
// Sources: a file at a URL is loaded whole (the 12 s sample, ?pose=<url>);
// a match's converted pose cache in OPFS (pose-store.js, written by the
// landing page) is read by window around the playhead, so a full match of
// 45 million joint observations costs a few MB of memory.
import * as THREE from 'three';
import NAT from './assets/natural_pose.json';
import { JOINTS, NJ, POSE_PER_TRACKING, openPoseStore } from './pose-store.js';
export { JOINTS };
const JI = Object.fromEntries(JOINTS.map((n, i) => [n, i]));
// the page's CSP allows same-origin fetches only, so a pose file must be
// served beside the app: for the prototype, dropped into dist/pose/ after
// the build (never public/, which ships). The sample is
// data/bodypose/sample_1925299_phase406.jsonl.gz in SkillCorner/opendata
export const SAMPLE_URL = new URL('../pose/sample_1925299_phase406.jsonl.gz', location.href).href;

const SMOOTH_TAU = 0.05;        // s, joint EMA
const GROUND_TAU = 0.5;         // s, the body settles onto the turf this fast; it is lifted out of it at once
const ANKLE_TO_SOLE = 0.088;    // m, the model's ankle joint above its boot sole (idle: ankle 0.092, sole 0.004)
// what can meet the turf: [bone, the flesh under its joint]; the hands are
// the forearms' far ends (FOREARM along local -z, as the viewer's wristOf)
const CONTACTS = [['left_ankle', ANKLE_TO_SOLE], ['right_ankle', ANKLE_TO_SOLE], ['left_knee', 0.05], ['right_knee', 0.05],
                  ['left_thigh', 0.10], ['right_thigh', 0.10], ['left_shoulder', 0.08], ['right_shoulder', 0.08],
                  ['head', 0.10]];
const FOREARM = 0.27, WRIST_PAD = 0.03;
const RAMP_IN = 0.15;           // s, clip -> pose blend
const RAMP_OUT = 0.4;           // s, the held last pose -> clip blend after the joints drop out
const RESET_AFTER = RAMP_OUT;   // s without pose: restart the EMAs

// ---- loading -------------------------------------------------------------------------------
// provider x -> scene x, provider y -> -scene z (both scaled onto the 105 m pitch), z up -> y
export async function loadPoseFile(url, scale = 1, onStatus = () => {}) {
  onStatus('fetching pose data');
  const res = await fetch(url);
  if (!res.ok) throw new Error(`pose fetch ${res.status} for ${url}`);
  const [peek, body] = res.body.tee();
  const rd = peek.getReader(); const { value } = await rd.read(); rd.cancel();
  const gz = value && value[0] === 0x1f && value[1] === 0x8b;
  const text = await new Response(gz ? body.pipeThrough(new DecompressionStream('gzip')) : body).text();
  onStatus('parsing pose data');
  const frames = new Map();                 // pose frame id -> Map(player_id -> Float32Array(29*3))
  let nObs = 0;
  for (const line of text.split('\n')) {
    if (!line.trim()) continue;
    const f = JSON.parse(line);
    const perPlayer = new Map();
    for (const p of f.player_data || []) {
      if (!p.joints) continue;
      const a = new Float32Array(NJ * 3).fill(NaN);
      for (const [name, j] of Object.entries(p.joints)) {
        const i = JI[name];
        if (i === undefined || !j || !j.xyz) continue;
        a[i * 3] = j.xyz[0] * scale; a[i * 3 + 1] = j.xyz[2]; a[i * 3 + 2] = -j.xyz[1] * scale;
        nObs++;
      }
      perPlayer.set(p.player_id, a);
    }
    frames.set(f.frame, perPlayer);
  }
  const ids = [...frames.keys()].sort((a, b) => a - b);
  onStatus(`pose: ${ids.length} frames, ${nObs} joints`);
  return { frames, first: ids[0], last: ids[ids.length - 1], players: new Set([...frames.values()].flatMap(m => [...m.keys()])) };
}

// ---- sources: where the frames come from ---------------------------------------------------
// frame(p) gives Map(player_id -> joints) for pose frame p, or undefined;
// ensure(p) hears the playhead every frame
// a whole file in memory: the sample, or ?pose=<url>
class MemorySource {
  constructor(data) {
    this.frames = data.frames; this.first = data.first; this.last = data.last; this.players = data.players;
    this.kind = 'file';
  }
  frame(p) { return this.frames.get(p); }
  window() { return this.frames; }           // it is all here
  ensure() {}
}
// the match's cache in OPFS (pose-store.js), read by window: BLOCK frames
// from a quarter-block behind the playhead, read again once it comes within
// MARGIN of the window's end or leaves the window (a seek). One read at a
// time; until it lands the frames are simply not there, and the poses blend
// in when they arrive.
const BLOCK = 1000, MARGIN = 250;          // pose frames: 40 s and 10 s
class StoreSource {
  constructor(store) {
    this.store = store; this.first = store.meta.first; this.last = store.meta.last;
    this.players = new Set(store.meta.players);
    this.kind = 'cache';
    this.cache = new Map(); this.lo = Infinity; this.hi = -Infinity;    // frames in [lo, hi] are loaded
    this.pending = null; this.reads = 0;
  }
  frame(p) { return this.cache.get(p); }
  window(from, to) {                         // a read of its own, apart from the playhead's
    from = Math.max(this.first, from); to = Math.min(this.last, to);
    return to < from ? new Map() : this.store.read(from, to);
  }
  ensure(p) {
    if (this.pending || !Number.isFinite(p)) return;
    if (p >= this.lo && p <= this.hi - MARGIN) return;
    const from = Math.max(this.first, Math.floor(p) - (BLOCK >> 2));
    const to = Math.min(this.last, from + BLOCK);
    this.pending = this.store.read(from, to).then(m => {
      this.cache = m; this.reads++;
      this.lo = from <= this.first ? -Infinity : from;   // nothing lies before the file's first frame
      this.hi = to >= this.last ? Infinity : to;         // or after its last
    }, e => console.warn('[pose] cache read failed', e)).finally(() => { this.pending = null; });
  }
}

// ---- anatomical frames -------------------------------------------------------------------
const tmpA = new THREE.Vector3(), tmpB = new THREE.Vector3(), tmpC = new THREE.Vector3();
const tmpQ = new THREE.Quaternion();
const sub = (a, b) => new THREE.Vector3().subVectors(a, b);
const mid = (a, b) => new THREE.Vector3().addVectors(a, b).multiplyScalar(0.5);

// hinge normal of a two-segment limb (upper: root->joint, lower: joint->end).
// When the limb is straight the normal is undefined, so it blends into the
// anatomical default (bend toward `bendDir`), and a measured normal pointing
// against that default is flipped (the joint does not bend backwards).
function hingeNormal(root, joint, end, bendDir) {
  const u = sub(root, joint), l = sub(end, joint);
  const ref = new THREE.Vector3().crossVectors(u, bendDir).normalize();
  const n = new THREE.Vector3().crossVectors(u, l);
  const bend = Math.PI - u.angleTo(l);                       // 0 = straight
  if (n.lengthSq() < 1e-10) return ref;
  n.normalize();
  if (n.dot(ref) < 0) n.negate();
  const w = THREE.MathUtils.smoothstep(bend, 0.14, 0.35);     // 8..20 deg
  return n.multiplyScalar(w).addScaledVector(ref, 1 - w).normalize();
}

// derived points and axes from the 29 joints (or the natural-pose stand-ins)
function derive(L) {
  L.earMid = mid(L.lEar, L.rEar);
  L.lateral = sub(L.lHip, L.rHip).normalize();                              // to the player's left
  L.up = sub(L.neck, L.midHip).normalize();
  L.fwd = new THREE.Vector3().crossVectors(L.lateral, L.up).normalize();   // faces +z in the natural pose
  L.back = L.fwd.clone().negate();
  L.headFwd = sub(L.nose, L.earMid);
  L.headLat = sub(L.lEar, L.rEar);
  L.headUp = new THREE.Vector3().crossVectors(L.headFwd, L.headLat).normalize();
  for (const s of ['l', 'r']) {
    L[s + 'ElbowN'] = hingeNormal(L[s + 'Shoulder'], L[s + 'Elbow'], L[s + 'Wrist'], L.fwd);
    L[s + 'KneeN'] = hingeNormal(L[s + 'Hip'], L[s + 'Knee'], L[s + 'Ankle'], L.back);
    L[s + 'ToeMid'] = mid(L[s + 'BigToe'], L[s + 'SmallToe']);
  }
  return L;
}

// bone -> [primary axis, secondary axis] in the pose's frame
const SPEC = {
  body:   L => [sub(L.neck, L.midHip), L.lateral],
  middle: L => [sub(L.neck, L.midHip), sub(L.lShoulder, L.rShoulder)],
  neck:   L => [sub(L.earMid, L.neck), sub(L.lShoulder, L.rShoulder)],
  head:   L => [L.headUp, L.headLat],
};
for (const [s, S] of [['l', 'left'], ['r', 'right']]) {
  SPEC[S + '_shoulder'] = L => [sub(L[s + 'Elbow'], L[s + 'Shoulder']), L[s + 'ElbowN']];
  SPEC[S + '_elbow']    = L => [sub(L[s + 'Wrist'], L[s + 'Elbow']), L[s + 'ElbowN']];
  SPEC[S + '_thigh']    = L => [sub(L[s + 'Knee'], L[s + 'Hip']), L[s + 'KneeN']];
  SPEC[S + '_knee']     = L => [sub(L[s + 'Ankle'], L[s + 'Knee']), L[s + 'KneeN']];
  SPEC[S + '_ankle']    = L => [sub(L[s + 'ToeMid'], L[s + 'Heel']), sub(L[s + 'SmallToe'], L[s + 'BigToe'])];
}
const ORDER = ['body', 'middle', 'neck', 'head', 'left_shoulder', 'left_elbow', 'right_shoulder', 'right_elbow',
               'left_thigh', 'left_knee', 'left_ankle', 'right_thigh', 'right_knee', 'right_ankle'];

function basis(a1, a2) {
  const e1 = a1.clone().normalize();
  const e3 = new THREE.Vector3().crossVectors(e1, a2).normalize();
  const e2 = new THREE.Vector3().crossVectors(e3, e1);
  return new THREE.Matrix4().makeBasis(e1, e2, e3);
}

// the natural standing pose as a landmark set, named like the joints
function naturalLandmarks() {
  const v = a => new THREE.Vector3().fromArray(a);
  const J = NAT.joints, M = NAT.landmarks;
  const L = {
    nose: v(M.nose), lEye: v(M.left_eye), rEye: v(M.right_eye), lEar: v(M.left_ear), rEar: v(M.right_ear),
    lShoulder: v(J.left_shoulder), rShoulder: v(J.right_shoulder), lElbow: v(J.left_elbow), rElbow: v(J.right_elbow),
    lWrist: v(M.left_wrist), rWrist: v(M.right_wrist),
    lHip: v(J.left_thigh), rHip: v(J.right_thigh), lKnee: v(J.left_knee), rKnee: v(J.right_knee),
    lAnkle: v(J.left_ankle), rAnkle: v(J.right_ankle),
    lHeel: v(M.left_heel), rHeel: v(M.right_heel), lBigToe: v(M.left_bigToe), rBigToe: v(M.right_bigToe),
    lSmallToe: v(M.left_smallToe), rSmallToe: v(M.right_smallToe),
  };
  L.midHip = mid(L.lHip, L.rHip);
  L.neck = mid(L.lShoulder, L.rShoulder).add(new THREE.Vector3(0, 0.034, 0));   // SkillCorner's neck: 3 cm above the shoulder line
  return derive(L);
}

// ---- the driver ------------------------------------------------------------------------------
export class PoseDriver {
  constructor(viewer, src, { dots = false, test = false, anchor = true } = {}) {
    this.v = viewer; this.src = src; this.test = test;
    this.anchor = anchor || test;                               // a transplanted pose can only live on its player's spot
    this.natL = naturalLandmarks();
    this.natF = {}; this.natW = {};
    const rest = viewer.restBones;
    for (const name of ORDER) {
      const [a1, a2] = SPEC[name](this.natL);
      this.natF[name] = basis(a1, a2);
      const qD = new THREE.Quaternion().fromArray(NAT.bones[name].restToNatural);
      this.natW[name] = qD.clone().multiply(rest[name].quat);     // world rotation of the bone in the natural pose
    }
    this.state = new Map();                                     // slot -> { sm, lastT, ground, w, bones, ... }
    this.posedNow = new Set();
    this.dots = null; this.dotsMesh = null;                      // joint spheres, behind the bar's "pose" switch
    if (dots) this.setDots(true);
    this.clock = 0;
    this.hold = null;                                           // a pose frame to freeze on (debugging)
    this.stats = { frames: 0, posed: 0 };
  }

  bonesOf(pl) {
    const m = {};
    pl.rig.traverse(o => { if (o.isBone) m[o.name] = o; });
    return m;
  }

  // joints for player pid at pose frame p (float): interpolate the neighbours
  sample(pid, p) {
    const p0 = Math.floor(p), t = p - p0;
    const a = this.src.frame(p0)?.get(pid), b = this.src.frame(p0 + 1)?.get(pid);
    if (a && b) { const o = new Float32Array(NJ * 3); for (let i = 0; i < o.length; i++) o[i] = a[i] + (b[i] - a[i]) * t; return o; }
    return a || b || null;
  }

  // the joint spheres (hands, feet, pelvis...) that drive the bones: built on
  // first use, hidden when switched off, so apply() can keep testing this.dots
  setDots(on) {
    if (on) {
      this.dotsMesh ??= new PoseDots(this.v.scene, 32);
      this.dotsMesh.mesh.visible = true;
      this.dots = this.dotsMesh;
    } else if (this.dots) {
      this.dots.mesh.visible = false;
      this.dots = null;
    }
  }

  apply(ctx) {
    const { dt, frameId, players, slotByPid } = ctx;
    this.clock += dt;
    const p = this.hold ?? (this.test ? this.src.first + (this.clock * 25) % (this.src.last - this.src.first)
                                      : frameId * POSE_PER_TRACKING);
    this.src.ensure(p);
    this.posedNow.clear();
    this.lastFrameId = frameId; this.lastPoseFrame = p;
    this.stats.frames++;
    if (this.dots) this.dots.begin();
    const F0 = this.src.frame(Math.floor(p)), F1 = this.src.frame(Math.floor(p) + 1);
    const pids = new Set([...(F0?.keys() || []), ...(F1?.keys() || [])]);
    let testIdx = 0;
    for (const pid of pids) {
      let pl;
      if (this.test) {            // transplant: the i-th posed player onto the i-th visible player of this match
        const vis = players.filter(q => q.rig.visible);
        pl = vis[testIdx++ % vis.length];
      } else {
        const slot = slotByPid.get(pid);
        pl = slot ? players[slot - 1] : null;
      }
      if (!pl || !pl.rig.visible) continue;
      const raw = this.sample(pid, p);
      if (!raw) continue;
      this.drive(pl, raw, dt, pid, false);
    }
    // joints gone: hold the last pose on the track while the clip blends back
    for (const [slot, st] of this.state) {
      if (this.posedNow.has(slot) || st.w <= 0 || !st.sm) continue;
      const pl = players[slot - 1];
      if (!pl || !pl.rig.visible) { st.w = 0; st.bones.body.position.copy(st.restPos); continue; }
      this.drive(pl, null, dt, st.pid, true);
    }
    if (this.dots) this.dots.end();
  }

  drive(pl, raw, dt, pid, held) {
    let st = this.state.get(pl.slot);
    if (!st) {
      const bones = this.bonesOf(pl);
      // the root's position as the clip leaves it: the clips never move a
      // bone's position (their root motion rides the player node above), so
      // this is where it goes back when the pose lets go. lowest: the lowest
      // contact point's height after grounding (tests read it)
      st = { sm: null, lastT: -1e9, ground: 0, w: 0, bones, W: {}, clipQ: {},
             restPos: bones.body.position.clone(), lowest: NaN };
      for (const name of ORDER) st.clipQ[name] = new THREE.Quaternion();
      this.state.set(pl.slot, st);
      // the body's bounding sphere was measured in a clip pose around the rig
      // origin; a posed body can leave it (dives, jumps), so never cull it
      pl.rig.traverse(o => { if (o.isSkinnedMesh) o.frustumCulled = false; });
    }
    if (held) {
      st.w = Math.max(0, st.w - dt / RAMP_OUT);
      if (st.w <= 0) { st.bones.body.position.copy(st.restPos); return; }   // the clip has the body back
    } else {
      // EMA the joints; restart after a gap (once the old pose has blended out)
      if (!st.sm || this.clock - st.lastT > RESET_AFTER) { st.sm = Float32Array.from(raw); st.groundInit = false; st.w = 0; }
      else {
        const a = 1 - Math.exp(-dt / SMOOTH_TAU);
        for (let i = 0; i < raw.length; i++) if (!isNaN(raw[i])) st.sm[i] += (raw[i] - st.sm[i]) * a;
      }
      st.lastT = this.clock; st.pid = pid;
      st.w = Math.min(1, st.w + dt / RAMP_IN);
    }
    const L = {};
    for (let i = 0; i < NJ; i++) L[JOINTS[i]] = new THREE.Vector3(st.sm[i * 3], st.sm[i * 3 + 1], st.sm[i * 3 + 2]);
    for (const k of ['midHip', 'neck', 'lHip', 'rHip', 'lShoulder', 'rShoulder', 'lEar', 'rEar', 'nose']) if (isNaN(L[k].x)) return;
    for (const k of JOINTS) L[k].y += st.ground;     // last frame's grounding, refined below
    if (this.anchor) {                                // mid-hip over the tracked position
      const dx = pl.rig.position.x - L.midHip.x, dz = pl.rig.position.z - L.midHip.z;
      for (const k of JOINTS) { L[k].x += dx; L[k].z += dz; }
    }
    derive(L);
    if (this.dots) this.dots.add(L);

    // retarget, parents first; the clip's locals are kept for the blend
    pl.rig.updateMatrixWorld(true);
    const root = st.bones.body;
    const parentQ = root.parent.getWorldQuaternion(new THREE.Quaternion());
    const R = new THREE.Matrix4(), Fn = new THREE.Matrix4();
    for (const name of ORDER) {
      const bone = st.bones[name];
      if (!bone) continue;
      st.clipQ[name].copy(bone.quaternion);
      const [a1, a2] = SPEC[name](L);
      if (a1.lengthSq() < 1e-8 || a2.lengthSq() < 1e-8 || isNaN(a1.x) || isNaN(a2.x)) continue;
      const Ft = basis(a1, a2);
      Fn.copy(this.natF[name]).transpose();
      R.multiplyMatrices(Ft, Fn);
      const W = new THREE.Quaternion().setFromRotationMatrix(R).multiply(this.natW[name]);
      st.W[name] = W;
      const pq = NAT.bones[name].parent ? st.W[NAT.bones[name].parent] : parentQ;
      bone.quaternion.copy(pq).invert().multiply(W);
    }
    // the pelvis sits on the mid-hip, then the whole body is grounded: its
    // lowest point that can meet the turf (CONTACTS, and the hands) goes
    // onto it. Under the turf it is lifted at once — the data's feet dip
    // well below it, a kneeling keeper's knees further — and above it the
    // body settles through the slow EMA, so a jump still lifts and the
    // data's height noise does not shake the body. L carries last frame's
    // offset, so the root moves by this frame's change
    root.position.copy(root.parent.worldToLocal(tmpC.copy(L.midHip)));
    pl.rig.updateMatrixWorld(true);
    let low = Infinity;
    for (const [name, pad] of CONTACTS) {
      const b = st.bones[name];
      if (b) low = Math.min(low, b.getWorldPosition(tmpA).y - pad);
    }
    for (const name of ['left_elbow', 'right_elbow']) {
      const b = st.bones[name];
      if (!b) continue;
      b.getWorldPosition(tmpA).addScaledVector(tmpB.set(0, 0, -1).applyQuaternion(b.getWorldQuaternion(tmpQ)), FOREARM);
      low = Math.min(low, tmpA.y - WRIST_PAD);
    }
    if (low < Infinity) {
      const prev = st.ground, want = prev - low;
      if (!st.groundInit || want > prev) { st.ground = want; st.groundInit = true; }
      else st.ground += (want - prev) * (1 - Math.exp(-dt / GROUND_TAU));
      st.lowest = low + st.ground - prev;
      tmpC.copy(L.midHip); tmpC.y += st.ground - prev;
      root.position.copy(root.parent.worldToLocal(tmpC));
    }
    // blend with the clip pose the mixer left in the bones
    if (st.w < 1) {
      for (const name of ORDER) {
        const bone = st.bones[name];
        if (!bone) continue;
        tmpQ.copy(bone.quaternion);
        bone.quaternion.copy(st.clipQ[name]).slerp(tmpQ, st.w);
      }
      tmpC.copy(root.position);
      root.position.lerpVectors(st.restPos, tmpC, st.w);
    }
    this.posedNow.add(pl.slot);
    this.stats.posed++;
  }
}

// ---- debug dots: the smoothed, grounded joints that drive the bones -------------------------
const DOT_COLOR = {};
for (const j of JOINTS) {
  DOT_COLOR[j] = /Eye|Ear|nose/.test(j) ? 0xffd34d : /Shoulder|Elbow|Wrist|Thumb|Pinky/.test(j) ? 0x4dd2ff
               : /Hip|Knee|Ankle|Heel|Toe/.test(j) ? 0xff5ccf : 0xffffff;
}
class PoseDots {
  constructor(scene, maxPlayers) {
    const geo = new THREE.SphereGeometry(0.025, 8, 6);
    const mat = new THREE.MeshBasicMaterial({ depthTest: false, transparent: true, opacity: 0.95 });
    this.mesh = new THREE.InstancedMesh(geo, mat, maxPlayers * NJ);
    this.mesh.renderOrder = 999; this.mesh.frustumCulled = false;
    this.m = new THREE.Matrix4(); this.c = new THREE.Color();
    scene.add(this.mesh);
  }
  begin() { this.n = 0; }
  add(L) {
    for (const j of JOINTS) {
      const p = L[j];
      if (!p || isNaN(p.x) || this.n >= this.mesh.count) continue;
      this.m.makeTranslation(p.x, p.y, p.z);
      this.mesh.setMatrixAt(this.n, this.m);
      this.mesh.setColorAt(this.n, this.c.set(DOT_COLOR[j]));
      this.n++;
    }
  }
  end() {
    this.m.makeScale(0, 0, 0);
    for (let i = this.n; i < this.mesh.count; i++) this.mesh.setMatrixAt(i, this.m);
    this.mesh.instanceMatrix.needsUpdate = true;
    if (this.mesh.instanceColor) this.mesh.instanceColor.needsUpdate = true;
  }
}

// ---- entry point -----------------------------------------------------------------------------
// matchId: the match's converted pose cache (the landing page writes it);
// else url, a pose file loaded whole (the bundled sample by default)
// ---- the throw-in release, read off the thrower --------------------------------------------
// The ball tracker names a throw-in's release late: the viewer's release
// frame (a throw's seq) is the ball's first tracked flight sample, and in
// most clean throws the thrower's hands have opened a tenth to a third of a
// second before it (of 10 posed holds in the sample match, 6 were already
// down at that frame). For a posed thrower the release is read off the body
// instead. The hold is the last stretch of HOLD_MIN frames or more with
// both wrists above the nose that ends by HOLD_LATE after the tracked
// flight starts; the release is its last frame. A hold that outlasts the
// tracked flight keeps the tracker's frame, and so does one that ends more
// than HOLD_EARLY before it: the two then disagree about more than a
// detection lag. A refined throw gets seqR, the release on the timeline
// (fractional), and hand, the wrists' midpoint then: about the mid-hip in x
// and z, since the viewer stands the body on its tracked spot, at the pose's
// own height, for the ball to leave from (the viewer's throw glue).
const HOLD_MIN = 5, HOLD_LATE = 12, HOLD_EARLY = 12, HOLD_LOOK = 75;   // pose frames: 0.2 s, 0.5 s, 0.5 s, 3 s
async function refineThrows(viewer, src) {
  const pidOf = new Map([...viewer.slotByPid].map(([pid, slot]) => [slot, pid]));
  const nose = JI.nose * 3, lw = JI.lWrist * 3, rw = JI.rWrist * 3, hip = JI.midHip * 3;
  let n = 0, seen = 0;
  for (const arr of viewer.throwsBySlot.values()) for (const t of arr) {
    const pid = pidOf.get(t.slot);
    if (pid === undefined || !(t.fid >= 0)) continue;
    const fb = Math.round(t.fid * POSE_PER_TRACKING);
    const frames = await src.window(fb - HOLD_LOOK, fb + HOLD_LATE);
    const at = f => frames.get(f)?.get(pid);
    seen++;
    let run = 0, end = -1;
    for (let f = fb - HOLD_LOOK; f <= fb + HOLD_LATE; f++) {
      const a = at(f);
      run = a && a[lw + 1] > a[nose + 1] && a[rw + 1] > a[nose + 1] ? run + 1 : 0;
      if (run >= HOLD_MIN) end = f;
    }
    if (end < 0 || end >= fb || fb - end > HOLD_EARLY) continue;
    const h = { x: 0, y: 0, z: 0 }; let k = 0;
    for (let f = end - 2; f <= end; f++) {          // the wrists are the noisiest joints: 3 frames
      const a = at(f); if (!a) continue;
      const x = (a[lw] + a[rw]) / 2 - a[hip], y = (a[lw + 1] + a[rw + 1]) / 2, z = (a[lw + 2] + a[rw + 2]) / 2 - a[hip + 2];
      if (isNaN(x + y + z)) continue;
      h.x += x; h.y += y; h.z += z; k++;
    }
    if (!k) continue;
    t.seqR = t.seq - (fb - end) / POSE_PER_TRACKING;
    t.hand = { x: h.x / k, y: h.y / k, z: h.z / k };
    n++;
  }
  console.log(`[pose] throw-ins: ${n} of ${seen} releases read off the thrower's hands`);
}

export async function startPose(viewer, { url = null, matchId = null, scale = 1, dots = false, test = false, anchor = true,
                                           onStatus = s => console.log('[pose]', s) } = {}) {
  let src;
  if (matchId) {
    onStatus('opening the cached pose data');
    const store = await openPoseStore(matchId, scale);
    src = new StoreSource(store);
    onStatus(`pose cache: ${store.meta.records} poses over ${store.indexed} frames, ${(store.bytes / 1048576).toFixed(1)} MB`);
  } else src = new MemorySource(await loadPoseFile(url || SAMPLE_URL, scale, onStatus));
  const driver = new PoseDriver(viewer, src, { dots, test, anchor });
  viewer.pose = driver;      // the viewer's loop runs driver.apply(ctx) itself: after the clips, before the ball
  if (anchor && !test) refineThrows(viewer, src).catch(e => console.warn('[pose] throw-in release', e));
  onStatus(`pose driver on (${src.kind}): frames ${src.first}..${src.last} (tracking ${(src.first / POSE_PER_TRACKING).toFixed(0)}..${(src.last / POSE_PER_TRACKING).toFixed(0)}), ${src.players.size} players${test ? ', TEST transplant' : ''}`);
  return driver;
}
