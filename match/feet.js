// Boots kept on top of the turf. The tracked pose and the mined clips are each
// set down on the ground by themselves, but the mix of two bodies that both
// stand on it need not: while a player goes from one to the other his toes
// dipped up to 11 cm under. So once a player's body is final, whatever put it
// there, the lowest point of his boots is found and, if it is under the turf,
// the whole body is lifted by that much. Never pushed down: a jump is a jump.
// Raw mode leaves it out.
import * as THREE from 'three';
import { HULLS, makeRetarget } from './pose.js';

// createFootClearance(players, restBones) -> { restore(), clear() }
//   restore(): before the clips move the bones, takes last frame's lift back
//   clear(): after clips and pose, before anything reads the bones
export function createFootClearance(players, restBones) {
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
