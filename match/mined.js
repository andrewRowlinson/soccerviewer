// Clips mined from the body-pose data (assets/mined_clips.json, written by
// scripts/mine_clips.mjs): the real walk, backpedal, sidestep, standing
// turns, kept as averaged joint trajectories and turned into animation
// clips for this skeleton here, at load, the way the pose driver turns the
// live joints into bones (pose.js makeRetarget). So a refit of the body
// changes nothing in the asset, and the clips take only directions from
// the data, like the posed players.
//
// Each joint row is the 29 SkillCorner joints in a canonical frame: mid-hip
// over the origin, facing +z as the natural pose does, millimetres. A loop
// clip's rows span one period (the first row is appended again at the end,
// so the seam is exact); a one-shot's span its duration. Every frame is
// grounded: the body's lowest contact (soles, knees, seat, hands, shoulders,
// head; pose.js CONTACTS) is put on the turf through the `player` node's
// height, the track the GRF clips carry their bounce in, so the body bone
// stays where the pose driver expects it.
//
// buildMinedClips(clipsGlb, restBones, dlog) -> { clips, meta }
//   clips[key]: THREE.AnimationClip; meta[key]: { kind, duration, speed,
//   release, exitDeg, n } as the asset gives them. Turns come as left
//   turns and the sidestep; each gets a mirrored right-hand twin, key + '_r'
//   (and the left key + '_l' as an alias).
import * as THREE from 'three';
import MINED from './assets/mined_clips.json';
import { makeRetarget, derive, ORDER, boneParent, CONTACTS, HULLS, FOREARM, WRIST_PAD, HAND_END, HAND_PAD } from './pose.js';

const JI = Object.fromEntries(MINED.joints.map((n, i) => [n, i]));
const MIRROR = MINED.joints.map(n => JI[n.startsWith('l') ? 'r' + n.slice(1) : n.startsWith('r') ? 'l' + n.slice(1) : n]);

// a joint row -> landmarks (metres), mirrored across the sagittal plane if asked
function landmarks(row, mirrored) {
  const L = {};
  for (let j = 0; j < MINED.joints.length; j++) {
    const s = mirrored ? MIRROR[j] : j;
    const x = row[s * 3], y = row[s * 3 + 1], z = row[s * 3 + 2];
    L[MINED.joints[j]] = x === null ? new THREE.Vector3(NaN, NaN, NaN)
      : new THREE.Vector3((mirrored ? -x : x) / 1000, y / 1000, z / 1000);
  }
  return derive(L);
}

export function buildMinedClips(clipsGlb, restBones, dlog = () => {}, src = MINED) {   // src: another mined set, for tuning in the page
  const clips = {}, meta = {};
  if (!src.clips || !restBones?.body) return { clips, meta };
  const rt = makeRetarget(restBones);
  // the player node (the bones' parent) in rig space: the root bone's local
  // rotation is relative to it, and its height track grounds the body
  let bodyBone = null;
  clipsGlb.scene.traverse(o => { if (!bodyBone && o.isBone && o.name === 'body') bodyBone = o; });
  const playerNode = bodyBone.parent;
  const parentQ = playerNode.getWorldQuaternion(new THREE.Quaternion());
  const parentQi = parentQ.clone().invert();
  const restQi = {};                                           // world rotation at rest, inverted
  for (const name of ORDER) if (restBones[name]) restQi[name] = restBones[name].quat.clone().invert();

  const tmp = new THREE.Vector3(), tq = new THREE.Quaternion();
  // one frame: local quaternions per bone
  function frame(L, W) {
    rt.world(L, W);                                            // bones the row does not give keep the last W
    const local = {};
    for (const name of ORDER) {
      if (!W[name]) continue;
      const pq = boneParent(name) ? W[boneParent(name)] : parentQ;
      local[name] = pq.clone().invert().multiply(W[name]);
    }
    return local;
  }
  // the grounding height for one set of local quaternions (what the mixer
  // plays, so this can be asked between keyframes too: see build)
  function lift(local) {
    const W = {};
    for (const name of ORDER) {
      if (!local[name]) continue;
      W[name] = (boneParent(name) ? W[boneParent(name)] : parentQ).clone().multiply(local[name]);
    }
    // forward kinematics in rig space with the root at rest: each bone's
    // offset from its parent turned by the parent's rotation from rest
    const pos = { body: restBones.body.pos.clone() };
    for (const name of ORDER) {
      const p = boneParent(name);
      if (!p || !restBones[name]) continue;
      tq.copy(W[p] ?? restBones[p].quat).multiply(restQi[p]);
      pos[name] = new THREE.Vector3().subVectors(restBones[name].pos, restBones[p].pos).applyQuaternion(tq).add(pos[p]);
    }
    let low = Infinity;
    for (const [name, pad] of CONTACTS) {
      if (!pos[name]) continue;
      const hull = HULLS[name];
      if (hull) {
        // the part's hull (pose.js HULLS: the boot, the pelvis, the trunk,
        // a thigh, the head, an upper arm), not a pad under the joint,
        // which is right for one lie only; a foot pointing down (the
        // push-off, a step) would sink by the toe, one rolled onto its edge
        // (a slide) by that edge, a man on his back by his shoulder blades.
        // Turned by the bone's rotation since the natural pose
        for (const o of hull) {
          tmp.copy(o).applyQuaternion(tq.copy(W[name] ?? restBones[name].quat).multiply(rt.natW[name].clone().invert())).add(pos[name]);
          low = Math.min(low, tmp.y);
        }
      } else low = Math.min(low, pos[name].y - pad);
    }
    for (const name of ['left_elbow', 'right_elbow']) {           // the wrist and the fingertips
      if (!pos[name] || !W[name]) continue;
      tmp.set(0, 0, -1).applyQuaternion(W[name]);
      low = Math.min(low, pos[name].y + tmp.y * FOREARM - WRIST_PAD, pos[name].y + tmp.y * HAND_END - HAND_PAD);
    }
    return low < Infinity ? -low : 0;
  }

  function build(key, spec, mirrored) {
    const rows = spec.joints, T = rows.length, loop = spec.kind === 'loop';
    const n = loop ? T + 1 : T;
    const times = new Float32Array(n);
    for (let i = 0; i < n; i++) times[i] = loop ? spec.duration * i / T : spec.duration * i / (T - 1);
    const q = {}; for (const name of ORDER) q[name] = new Float32Array(n * 4);
    const W = {};
    for (let i = 0; i < n; i++) {
      const local = frame(landmarks(rows[i % T], mirrored), W);
      for (const name of ORDER) {
        const v = local[name] ?? (i ? new THREE.Quaternion().fromArray(q[name], (i - 1) * 4)
          : (boneParent(name) ? restBones[boneParent(name)].quat.clone() : parentQ.clone()).invert().multiply(restBones[name].quat));
        v.toArray(q[name], i * 4);
      }
    }
    // quaternion continuity: keep each key in the hemisphere of the last
    for (const name of ORDER) for (let i = 1; i < n; i++) {
      let d = 0; for (let c = 0; c < 4; c++) d += q[name][i * 4 + c] * q[name][(i - 1) * 4 + c];
      if (d < 0) for (let c = 0; c < 4; c++) q[name][i * 4 + c] = -q[name][i * 4 + c];
    }
    const tracks = [];
    for (const name of ORDER) if (restBones[name]) tracks.push(new THREE.QuaternionKeyframeTrack(`${name}.quaternion`, times, q[name]));
    // the height: the player node sits under the z-up -> y-up node, so its
    // local z is the scene's up (as the GRF player.translation tracks).
    // Keyed SUB times finer than the bones, from the bone rotations slerped
    // as the mixer slerps them: between two keyframes a fast foot (the
    // trailing foot of a slide) passes through poses neither key holds, and
    // a height interpolated between the keys alone let it sink 6 cm
    const SUB = 4, m = (n - 1) * SUB + 1;
    const ptimes = new Float32Array(m), pv = new Float32Array(m * 3);
    const qa = new THREE.Quaternion(), qb = new THREE.Quaternion();
    const lifts = new Float32Array(n);
    for (let k = 0; k < m; k++) {
      const i = Math.min(Math.floor(k / SUB), n - 2), f = (k - i * SUB) / SUB;
      const local = {};
      for (const name of ORDER) {
        if (!restBones[name]) continue;
        qa.fromArray(q[name], i * 4); qb.fromArray(q[name], (i + 1) * 4);
        local[name] = qa.slerp(qb, f).clone();
      }
      const dy = lift(local);
      if (f === 0) lifts[i] = dy;
      ptimes[k] = times[i] + (times[i + 1] - times[i]) * f;
      pv[k * 3] = playerNode.position.x; pv[k * 3 + 1] = playerNode.position.y; pv[k * 3 + 2] = playerNode.position.z + dy;
    }
    lifts[n - 1] = pv[(m - 1) * 3 + 2] - playerNode.position.z;
    tracks.push(new THREE.VectorKeyframeTrack(`${playerNode.name}.position`, ptimes, pv));
    const clip = new THREE.AnimationClip(`mined/${key}`, spec.duration, tracks);
    clips[key] = clip;
    meta[key] = { kind: spec.kind, duration: spec.duration, speed: spec.speed, release: spec.release, exitDeg: spec.exitDeg, n: spec.n };
    return lifts;
  }

  const notes = [];
  for (const [key, spec] of Object.entries(src.clips)) {
    if (!Array.isArray(spec.joints) || !spec.joints.length) continue;
    const lift = build(key, spec, false);
    let lo = Infinity, hi = -Infinity; for (const v of lift) { lo = Math.min(lo, v); hi = Math.max(hi, v); }
    notes.push(`${key} ${spec.n}x ${spec.duration}s${spec.speed ? ` ${spec.speed}m/s` : ''} lift ${lo.toFixed(3)}..${hi.toFixed(3)}`);
    if (key.startsWith('turn_') || key.startsWith('ballturn_') || key === 'side') {   // left turn / leftward sidestep mined; the right is its mirror
      build(key + '_r', spec, true);
      clips[key + '_l'] = clips[key]; meta[key + '_l'] = meta[key];
    }
  }
  dlog(`[mined] ${notes.join('; ')}`);
  return { clips, meta };
}
