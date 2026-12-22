// What a body may not pass through: its arms the trunk and thighs, its boots
// the turf. Both corrections run each frame once the clip and the tracked
// pose are on the player, whichever put him there, and raw mode leaves both
// out.
import * as THREE from 'three';
import { HULLS, makeRetarget } from './pose.js';

// ---------- arms against the body ----------
// A clip was animated on a slimmer figure, two clips blend halfway through
// each other, and the tracked wrists are the noisiest joints there are, so a
// hand can end up inside the shirt. Each forearm and hand is tested against
// the trunk and the thighs, and the arm is turned by the least that brings it
// out.
//
// Both shapes are measured once from the model in its bind pose:
//   a body part   how far the kit reaches from the bone's axis, by height
//                 along the bone and direction round it (a polar map)
//   the forearm   points on its skin, elbow to fingertips

const SECTORS = 24, SLAB = 0.03;            // the polar maps: 15 degrees by 3 cm
const MARGIN = 0.008;                       // m of air between skin and cloth
const PASSES = 6;                           // deepest point first, until none is left
const MAX_TURN = 0.6;                       // rad a pass
const LET_GO = 0.15;                        // s, a turn no longer needed relaxes this fast
const EASE = 0.05;                          // s, and a new one comes on this fast (the pose's own smoothing)
const PARTS = [                             // bone, the bones whose cloth is its own, the stretch along it
  { bone: 'middle', own: ['body', 'middle'], z0: -0.03, z1: 0.30 },
  { bone: 'body', own: ['body', 'middle', 'left_thigh', 'right_thigh'], z0: -0.10, z1: 0.12 },
  { bone: 'left_thigh', own: ['left_thigh', 'left_knee'], z0: -0.36, z1: -0.06 },
  { bone: 'right_thigh', own: ['right_thigh', 'right_knee'], z0: -0.36, z1: -0.06 },
];
const TAU = 2 * Math.PI;

// each vertex of a skinned mesh, with its summed weight on some bones, in
// the frame of one of them
function eachVertex(mesh, bone, own, fn) {
  const { bones, boneInverses } = mesh.skeleton, g = mesh.geometry.attributes;
  const at = n => bones.findIndex(b => b.name === n), ids = new Set(own.map(at));
  const m = new THREE.Matrix4().multiplyMatrices(boneInverses[at(bone)], mesh.bindMatrix);
  const v = new THREE.Vector3();
  for (let i = 0; i < g.position.count; i++) {
    let w = 0;
    for (let k = 0; k < 4; k++) if (ids.has(g.skinIndex.getComponent(i, k))) w += g.skinWeight.getComponent(i, k);
    fn(v.fromBufferAttribute(g.position, i).applyMatrix4(m), w);
  }
}

function measurePart(kit, { bone, own, z0, z1 }) {
  const pts = [];
  eachVertex(kit, bone, own, (v, w) => { if (w > 0.6 && v.z > z0 - SLAB && v.z < z1 + SLAB) pts.push(v.clone()); });
  const box = new THREE.Box3().setFromPoints(pts), cx = (box.min.x + box.max.x) / 2, cy = (box.min.y + box.max.y) / 2;
  const rows = Math.round((z1 - z0) / SLAB) + 1, R = new Float32Array(rows * SECTORS);
  for (let r = 0; r < rows; r++) for (let s = 0; s < SECTORS; s++) {
    // the mean of the cloth near this height and direction, nearest first
    let sum = 0, tw = 0;
    for (const p of pts) {
      const dz = (p.z - (z0 + r * SLAB)) / 0.02;
      if (Math.abs(dz) > 3) continue;
      let da = Math.abs(Math.atan2(p.y - cy, p.x - cx) - s / SECTORS * TAU) % TAU;
      da = Math.min(da, TAU - da) / 0.17;
      const w = Math.exp(-0.5 * (dz * dz + da * da));
      sum += w * Math.hypot(p.x - cx, p.y - cy); tw += w;
    }
    R[r * SECTORS + s] = tw > 1e-6 ? sum / tw : 0;
  }
  return { bone, z0, z1, cx, cy, rows, R, reach: Math.max(...R) };
}

// how far the part reaches at a height and a direction round its axis
function reachAt(part, z, ang) {
  const r = Math.min(part.rows - 1.001, Math.max(0, (z - part.z0) / SLAB)), r0 = r | 0, fr = r - r0;
  const s = ((ang / TAU + 1) % 1) * SECTORS, s0 = (s | 0) % SECTORS, s1 = (s0 + 1) % SECTORS, fs = s - (s | 0);
  const row = k => part.R[k * SECTORS + s0] * (1 - fs) + part.R[k * SECTORS + s1] * fs;
  return row(r0) * (1 - fr) + row(r0 + 1) * fr;
}

// points on the forearm and hand: the outermost skin each way, every few cm
function measureForearm(skin, bone) {
  const pts = [], out = new Set();
  eachVertex(skin, bone, [bone], (v, w) => { if (w > 0.8 && v.z < 0.02) pts.push(v.clone()); });
  const end = Math.min(...pts.map(p => p.z)), n = 9;
  for (let i = 0; i < n; i++) {
    const z = end * (i + 0.5) / n, near = pts.filter(p => Math.abs(p.z - z) < -end / n / 2);
    for (let a = 0; a < 6 && near.length; a++) {
      const x = Math.cos(a / 6 * TAU), y = Math.sin(a / 6 * TAU);
      out.add(near.reduce((b, p) => (p.x * x + p.y * y > b.x * x + b.y * y ? p : b)));
    }
  }
  return { pts: [...out], length: -end };
}

// createArmCollisions(players) -> { restore(), clear(on, dt), parts, reachAt }
//   restore: before the mixers run, the arms go back to what the clip and
//   the pose gave them (the mixer writes a bone only when its value changes,
//   so a turn left in would be taken for the clip's own)
//   clear: after the pose, before anything reads the hands. dt is the time
//   since the last frame: each arm starts from the turn it had then, or a hand
//   deep inside would come out in front one frame and behind the next. No dt
//   (a seek, a cut) solves the frame on its own
export function createArmCollisions(players) {
  const meshes = {};
  players[0].rig.traverse(o => { if (o.isSkinnedMesh) meshes[o.material.name] = o; });
  const parts = PARTS.map(p => measurePart(meshes.kit, p));
  const arms = ['left', 'right'].map(s => ({ upper: `${s}_shoulder`, fore: `${s}_elbow`, ...measureForearm(meshes.skin, `${s}_elbow`) }));

  const rigs = players.map(pl => {
    const bones = {};
    pl.rig.traverse(o => { if (o.isBone) bones[o.name] = o; });
    const kept = arms.flatMap(a => [bones[a.upper], bones[a.fore]]).map(bone => ({ bone, q: new THREE.Quaternion(), turn: new THREE.Quaternion() }));   // q: as the pose gave it; turn: ours, on top
    return { pl, bones, kept, turned: false };
  });

  const p = new THREE.Vector3(), l = new THREE.Vector3(), push = new THREE.Vector3(), best = new THREE.Vector3();
  const pivot = new THREE.Vector3(), a = new THREE.Vector3(), b = new THREE.Vector3(), mid = new THREE.Vector3();
  const q = new THREE.Quaternion(), qp = new THREE.Quaternion();
  const frames = parts.map(() => ({ inv: new THREE.Matrix4(), near: false }));

  // the deepest point of a forearm: its place in p, the way out in push
  function deepest(arm, fore, bones) {
    let worst = 0, at = null;
    mid.set(0, 0, -arm.length / 2).applyMatrix4(fore.matrixWorld);
    parts.forEach((part, i) => {
      l.copy(mid).applyMatrix4(frames[i].inv);
      const r = arm.length / 2 + 0.06;
      frames[i].near = l.z > part.z0 - r && l.z < part.z1 + r && Math.hypot(l.x - part.cx, l.y - part.cy) < part.reach + r;
    });
    if (!frames.some(f => f.near)) return null;
    for (const pt of arm.pts) {
      p.copy(pt).applyMatrix4(fore.matrixWorld);
      parts.forEach((part, i) => {
        if (!frames[i].near) return;
        l.copy(p).applyMatrix4(frames[i].inv);
        if (l.z < part.z0 || l.z > part.z1) return;
        const x = l.x - part.cx, y = l.y - part.cy, d = Math.hypot(x, y);
        // the ends of a part fade out, so an arm sliding past one is let go gently
        const edge = Math.min(1, (l.z - part.z0) / 0.03, (part.z1 - l.z) / 0.03);
        const deep = (reachAt(part, l.z, Math.atan2(y, x)) + MARGIN - d) * edge;
        if (deep <= worst) return;
        worst = deep; at = pt;
        best.copy(p);
        push.set(x, y, 0).multiplyScalar(deep / Math.max(d, 1e-4)).transformDirection(bones[part.bone].matrixWorld).multiplyScalar(deep);
      });
    }
    return worst > 5e-4 ? at : null;
  }

  // turn a bone about its joint so that best moves by push
  function turn(bone) {
    pivot.setFromMatrixPosition(bone.matrixWorld);
    a.copy(best).sub(pivot); b.copy(a).add(push);
    q.setFromUnitVectors(a.normalize(), b.normalize());
    const ang = 2 * Math.acos(Math.min(1, Math.abs(q.w)));
    if (ang > MAX_TURN) q.slerp(qp.identity(), 1 - MAX_TURN / ang);
    // world turn -> the bone's own rotation under its parent
    bone.parent.getWorldQuaternion(qp);
    bone.quaternion.premultiply(q.multiply(qp)).premultiply(qp.invert());
    bone.updateMatrixWorld(true);
  }

  function restore() {
    for (const r of rigs) {
      if (!r.turned) continue;
      for (const k of r.kept) k.bone.quaternion.copy(k.q);
      r.turned = false;
    }
  }

  function clear(on = true, dt = 0) {
    if (!on) { for (const r of rigs) for (const k of r.kept) k.turn.identity(); return; }
    const relax = dt ? 1 - Math.exp(-dt / LET_GO) : 1, ease = dt ? 1 - Math.exp(-dt / EASE) : 1;
    for (const r of rigs) {
      if (!r.pl.rig.visible) { r.live = false; continue; }
      const fresh = !dt || !r.live;             // just appeared: nothing to carry over
      r.live = true;
      for (const k of r.kept) {
        k.q.copy(k.bone.quaternion);
        if (fresh) k.turn.identity();
        k.bone.quaternion.premultiply(q.copy(k.turn).slerp(qp.identity(), relax));
      }
      r.pl.rig.updateMatrixWorld(true);
      r.turned = true;
      parts.forEach((part, i) => frames[i].inv.copy(r.bones[part.bone].matrixWorld).invert());
      for (const arm of arms) {
        const upper = r.bones[arm.upper], fore = r.bones[arm.fore];
        for (let n = 0; n < PASSES; n++) {
          const pt = deepest(arm, fore, r.bones);
          if (!pt) break;
          // near the elbow the whole arm lifts away, further out the forearm swings
          turn(-pt.z < arm.length * 0.3 ? upper : fore);
        }
      }
      for (const k of r.kept) {                 // what this frame wants, eased from what the last one had
        q.copy(k.bone.quaternion).multiply(qp.copy(k.q).invert());
        k.turn.slerp(q, fresh ? 1 : ease);
        k.bone.quaternion.copy(k.q).premultiply(k.turn);
      }
    }
  }
  return { restore, clear, parts, reachAt };
}

// ---------- boots against the turf ----------
// The tracked pose and the mined clips are each set down on the ground by
// themselves, but the mix of two bodies that both stand on it need not: while
// a player goes from one to the other his toes dipped up to 11 cm under. So
// the lowest point of his boots is found and, if it is under the turf, the
// whole body is lifted by that much. Never pushed down: a jump is a jump.

// createFootCollisions(players, restBones) -> { restore(), clear() }
//   restore(): before the clips move the bones, takes last frame's lift back
//   clear(): after clips and pose, before anything reads the bones
export function createFootCollisions(players, restBones) {
  const { natW } = makeRetarget(restBones);
  const p = new THREE.Vector3(), o = new THREE.Vector3(), q = new THREE.Quaternion(), s = new THREE.Vector3();
  // the boot's hull (pose.js), from the natural pose's frame into the bone's own
  const FEET = ['left_ankle', 'right_ankle'].map(name => {
    const back = natW[name].clone().invert();
    return [name, HULLS[name].map(v => v.clone().applyQuaternion(back))];
  });
  const state = new Map();                                       // player -> { feet, body, was, up }
  function bonesOf(pl) {
    let st = state.get(pl);
    if (!st) {
      const b = {};
      pl.rig.traverse(n => { if (n.isBone) b[n.name] = n; });
      st = { feet: FEET.filter(([n]) => b[n]).map(([n, pts]) => [b[n], pts]), body: b.body, was: new THREE.Vector3(), up: false };
      state.set(pl, st);
    }
    return st;
  }
  function restore() {
    for (const st of state.values()) if (st.up) { st.body.position.copy(st.was); st.up = false; }
  }
  function clear() {
    for (const pl of players) {
      if (!pl.rig.visible) continue;
      const st = bonesOf(pl);
      let low = 0;
      for (const [bone, pts] of st.feet) {
        bone.updateWorldMatrix(true, false);
        bone.matrixWorld.decompose(p, q, s);
        for (const v of pts) low = Math.min(low, o.copy(v).applyQuaternion(q).y + p.y);
      }
      if (low > -5e-4) continue;
      st.was.copy(st.body.position); st.up = true;
      st.body.getWorldPosition(p); p.y -= low;
      st.body.position.copy(st.body.parent.worldToLocal(p));
      pl.rig.updateMatrixWorld(true);
    }
  }
  return { restore, clear };
}
