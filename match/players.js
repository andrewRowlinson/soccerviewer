// The players: the one body prepared from the two model files, then the
// roster cloned from it and dressed. adoptBody runs once the GLBs are
// loaded; createPlayers builds a rig per player (mixer, the bones the ball
// magnet anchors on, the status icons above the head) and gives the render
// loop the few calls it makes on them: showPlayer / hidePlayer as tracking
// finds and loses them, setClip / setClipInstant to change the animation,
// applyKits when the kits in use change.
import * as THREE from 'three';
import { viewNow } from './time.js';
import * as SkeletonUtils from 'three/addons/utils/SkeletonUtils.js';
import { prepareBody, patchKitMaterial, patchSkinMaterial } from './graphics.js';
import { inkOn, numberInk, kitTexture, stripOf } from './kits.js';
import foldsUrl from './assets/kit_folds.webp?url';
import { ICON_TRACKED, ICON_POSITION, ICON_POSED, trackedTex, posedTex, guessTex,
         makeIcon, makeClipSprite, drawClipSprite, makeNameSprite } from './markers.js';

// ---------- the one body ----------
// the MakeHuman body (player.glb: skin, kit, eyes, hair, brows, lashes,
// boots and keeper gloves) replaces the generated clips.glb body. Both files
// carry the 13-bone GRF skeleton with the same bone orientations (the body
// adds a head bone, grafted below), but
// player.glb's rest pose has the joints where the MakeHuman body has them
// (shoulders at the shoulders, not the trapezius; natural torso and leg
// lengths), so the body's rest skeleton is adopted here: bone offsets and
// inverse bind matrices come from player.glb, every clip's rotations then
// turn the limbs about the body's own joints. The two files also bake
// different node transforms, so vertices and bind matrices are mapped
// body-bind-space -> clips-bind-space, and skinIndex values are remapped by
// bone name
// adoptBody(clipsGlb, sculptGlb, dlog) -> { restBones, bodyMeasure }
//   restBones: the rest pose per bone (rotation and position in rig space),
//   the reference pose.js retargets from; bodyMeasure: the bind-pose
//   measurements the kit shader paints the trims from
export function adoptBody(clipsGlb, sculptGlb, dlog) {
  sculptGlb.scene.updateMatrixWorld(true);
  clipsGlb.scene.updateMatrixWorld(true);
  const bodies = {};
  clipsGlb.scene.traverse(o => {
    if (o.isSkinnedMesh && o.material) bodies[o.material.name] = o;
  });
  const anyBody = Object.values(bodies)[0];
  const skeleton = anyBody.skeleton;
  const boneIndex = new Map(skeleton.bones.map((b, i) => [b.name, i]));
  let sculptSkel = null;
  sculptGlb.scene.traverse(o => { if (!sculptSkel && o.isSkinnedMesh) sculptSkel = o.skeleton; });
  const sculptIndex = new Map(sculptSkel.bones.map((b, i) => [b.name, i]));
  // each skin binds in its own frame: clips.glb in Blender's z-up world,
  // player.glb in the y-up scene. bone.matrixWorld * boneInverse is the
  // same matrix for every bone of a skin at rest, bind space -> scene, so
  // the root gives it. Vertices go sculpt-bind -> clips-bind
  const bindToScene = skel => new THREE.Matrix4()
    .multiplyMatrices(skel.bones[0].matrixWorld, skel.boneInverses[0]);
  const clipsBindToScene = bindToScene(skeleton);
  const sculptBindToScene = bindToScene(sculptSkel);
  const toClips = new THREE.Matrix4().copy(clipsBindToScene).invert().multiply(sculptBindToScene);
  const nrmMat = new THREE.Matrix3().getNormalMatrix(toClips);

  // adopt the body's rest skeleton: every clips bone takes the body bone's
  // rest matrix (from its inverse bind matrix, so a posed export would not
  // matter), parents first out of traverse() so each child is placed
  // relative to its parent's new matrix. The clips' inverse bind matrices
  // are rebuilt in their own bind frame
  const skeletons = new Set();
  clipsGlb.scene.traverse(o => { if (o.isSkinnedMesh) skeletons.add(o.skeleton); });
  const restScene = new THREE.Matrix4(), local = new THREE.Matrix4();
  clipsGlb.scene.traverse(o => {
    if (!o.isBone || !sculptIndex.has(o.name)) return;
    restScene.copy(sculptSkel.boneInverses[sculptIndex.get(o.name)]).invert().premultiply(sculptBindToScene);
    local.copy(o.parent.matrixWorld).invert().multiply(restScene);
    local.decompose(o.position, o.quaternion, o.scale);
    o.updateMatrixWorld(true);
    const inverse = new THREE.Matrix4().copy(restScene).invert().multiply(clipsBindToScene);
    for (const s of skeletons) {
      const i = s.bones.indexOf(o);
      if (i >= 0) s.boneInverses[i] = inverse;
    }
  });

  // bones the body has and the clips lack (the head, a child of the neck):
  // graft each onto the clips skeleton at the body's rest matrix, parents
  // first. No clip carries a track for it, so it keeps that rest and every
  // clip plays as before; pose data or a look-at can turn it later
  for (const [si, sb] of sculptSkel.bones.entries()) {
    if (boneIndex.has(sb.name)) continue;
    const parent = sb.parent && boneIndex.has(sb.parent.name) && skeleton.bones[boneIndex.get(sb.parent.name)];
    if (!parent) { console.warn(`player.glb bone ${sb.name}: parent not in clips.glb, skipped`); continue; }
    const bone = new THREE.Bone(); bone.name = sb.name;
    restScene.copy(sculptSkel.boneInverses[si]).invert().premultiply(sculptBindToScene);
    local.copy(parent.matrixWorld).invert().multiply(restScene);
    local.decompose(bone.position, bone.quaternion, bone.scale);
    parent.add(bone); bone.updateMatrixWorld(true);
    const inverse = new THREE.Matrix4().copy(restScene).invert().multiply(clipsBindToScene);
    for (const s of skeletons) { s.bones.push(bone); s.boneInverses.push(inverse); s.init(); }
    boneIndex.set(sb.name, skeleton.bones.length - 1);
  }
  // the rest pose per bone (rotation and position in rig space): the
  // reference pose.js retargets from
  const restBones = {};
  clipsGlb.scene.traverse(o => {
    if (!o.isBone) return;
    const pos = new THREE.Vector3(), quat = new THREE.Quaternion(), scl = new THREE.Vector3();
    o.matrixWorld.decompose(pos, quat, scl);
    restBones[o.name] = { quat, pos, parent: o.parent.isBone ? o.parent.name : null };
  });

  const v = new THREE.Vector3();
  const replaced = new Set();
  sculptGlb.scene.traverse(o => {
    if (!o.isSkinnedMesh || !o.material) return;
    const dst = bodies[o.material.name];
    const geo = o.geometry;
    const pos = geo.attributes.position, nrm = geo.attributes.normal;
    for (let i = 0; i < pos.count; i++) {
      v.fromBufferAttribute(pos, i).applyMatrix4(toClips);
      pos.setXYZ(i, v.x, v.y, v.z);
      v.fromBufferAttribute(nrm, i).applyMatrix3(nrmMat).normalize();
      nrm.setXYZ(i, v.x, v.y, v.z);
    }
    const map = o.skeleton.bones.map(b => boneIndex.get(b.name) ?? 0);
    const idx = geo.attributes.skinIndex;
    for (let i = 0; i < idx.array.length; i++) idx.array[i] = map[idx.array[i]];
    geo.computeBoundingSphere();
    if (o.material.name === 'skin') {
      // the bake counts skin under a sock or a sleeve as pitch dark (0.15),
      // and the vertices at the edge carry that onto bare knees; it also
      // multiplies the sunlight, not just the sky's. Lifted, it still grounds
      // the chin and the collar without staining the limbs
      const ao = geo.attributes.color;
      for (let i = 0; i < ao.count; i++) {
        const a = 0.72 + 0.28 * ao.getX(i);
        ao.setXYZ(i, a, a, a);
      }
    }
    if (dst) {
      dst.geometry = geo;
      dst.material = o.material;      // the body's textures travel with it
      replaced.add(dst);
    } else {
      // body-only primitive (eyes, hair, boots, gloves...): no mesh in
      // clips.glb has this material, so add a sibling bound to the same
      // skeleton
      const mesh = new THREE.SkinnedMesh(geo, o.material);
      mesh.position.copy(anyBody.position);
      mesh.quaternion.copy(anyBody.quaternion);
      mesh.scale.copy(anyBody.scale);
      mesh.frustumCulled = false;   // tiny static bound would mis-cull mid-clip
      anyBody.parent.add(mesh);
      mesh.bind(skeleton, anyBody.bindMatrix);
    }
  });
  // clips.glb primitives the body does not replace (the GRF shoes) go
  for (const mesh of Object.values(bodies)) if (!replaced.has(mesh)) mesh.parent.remove(mesh);

  // Hair removed: the GRF hair cap is a 90-vertex shell with holes. It is a
  // rigid child of the neck bone (not skinned), so the swap above never
  // touches it — remove it before SkeletonUtils.clone copies it per player.
  const hairMeshes = [];
  clipsGlb.scene.traverse(o => {
    if (o.isMesh && !o.isSkinnedMesh && o.material
        && o.material.name === 'hair') hairMeshes.push(o);
  });
  hairMeshes.forEach(o => o.parent.remove(o));

  // measure the bind pose once: collar and cuff loops, shorts and sock
  // extents. The kit shader paints the trims from these, so one body
  // serves every player.
  const bodyMeasure = prepareBody(bodies.kit.geometry);
  dlog('[body]', bodyMeasure);
  clipsGlb.scene.traverse(o => {
    if (!o.isSkinnedMesh) return;
    // eyeballs, brows and lashes: too small to shadow, and a lid shadow
    // would blacken the eyes
    const tiny = /^(eye|brows|lashes)$/.test(o.material.name);
    o.castShadow = !tiny; o.receiveShadow = !tiny;
  });
  return { restBones, bodyMeasure };
}

// ---------- the 22 players ----------
// createPlayers({ roster, clipsGlb, clipOf, bodyMeasure, scene, camera, match, ui, actionsBySlot })
//   -> { players, applyKits, showPlayer, hidePlayer, setClip, setClipInstant }
// players is in roster order (slot = index + 1, slot 0 being the ball).
// ui gives the kits in use and the names / clips switches; actionsBySlot
// feeds the C overlay's one-shot readout.
export function createPlayers({ roster, clipsGlb, clipOf, bodyMeasure, scene, camera, match, ui, actionsBySlot }) {
  // keepers wear a monochrome strip of their own colour; outfielders the team's.
  // hands band: white gloves for keepers, skin tone (#927265, matching the
  // body's skin texture) for everyone else
  function applyKits() {
    for (const pl of players) {
      // the name pill bakes the kit colour into its texture; drop it so the
      // render loop rebuilds it
      if (pl.nameSprite) {
        pl.rig.remove(pl.nameSprite);
        pl.nameSprite.material.map?.dispose();
        pl.nameSprite.material.dispose();
        pl.nameSprite = null;
      }
      const k = ui.kits[pl.teamId];
      const shirt = pl.gk ? k.gk : k.shirt;
      // keepers wear their own strip, so only outfielders use the feed's
      // number colour
      const strip = pl.gk ? null : stripOf(match, pl.teamId, shirt);   // a club's own, or null
      const ink = strip ? strip.ink : pl.gk ? null : numberInk(match, pl.teamId, shirt);
      const tex = kitTexture(strip?.shirt ?? shirt, strip?.shorts ?? shirt, strip?.sock ?? shirt,
                             pl.gk ? '#e9edf0' : '#927265', pl.number, ink, strip?.shorts);
      for (const m of pl.kitMats) {
        // the body's kit material ships without a texture: the first map
        // changes the shader program
        if (!m.map) m.needsUpdate = true;
        m.map = tex;
      }
      // collar, cuffs and sock tops in the number colour (the shorts trims
      // are in the atlas)
      pl.kitUniforms.uTrim.value.set(strip?.collar ?? ink ?? inkOn(shirt));
      pl.kitUniforms.uStripeOn.value = strip ? 1 : 0;
      pl.kitUniforms.uShirt.value.set(strip?.shirt ?? shirt);
      if (strip) pl.kitUniforms.uStripe.value.set(strip.stripe);
    }
  }

  // the kit's cloth folds: a normal map on the kit atlas, simulated and baked
  // by scripts/blender/bake_kit_folds.py, one texture for every shirt
  const folds = new THREE.TextureLoader().load(foldsUrl);
  folds.flipY = false;                       // glTF UV convention
  folds.colorSpace = THREE.NoColorSpace;
  folds.anisotropy = 4;

  const players = roster.map((p, pIdx) => {
    // a plain clone would leave the skinned mesh bound to the original bones
    const model = SkeletonUtils.clone(clipsGlb.scene);
    const mats = [], kitMats = [];
    // per player so a swatch recolours one team's trims only
    const kitUniforms = {
      uTrim: { value: new THREE.Color('#ffffff') }, uTrimOn: { value: 1 },
      uSockTop: { value: bodyMeasure.kit.sockTop },
      uShirt: { value: new THREE.Color() }, uStripe: { value: new THREE.Color() }, uStripeOn: { value: 0 },
    };
    model.traverse(o => {
      if (!o.material) return;
      o.material = o.material.clone();
      o.material.vertexColors = true;         // baked ambient occlusion (COLOR_0)
      const name = o.material.name;
      if (name === 'kit') {
        // the GLB's material colour multiplies the atlas: keep it white
        // whatever the export's base colour was
        o.material.color.set('#ffffff');
        kitMats.push(o.material);   // texture assigned by applyKits() below
        o.material.roughness = 0.78;
        o.material.normalMap = folds;
        o.material.normalScale.set(1.5, 1.5);
        patchKitMaterial(o.material, kitUniforms);
      } else if (name === 'skin') {
        o.material.roughness = 0.55;
        patchSkinMaterial(o.material, kitUniforms);   // under the shirt it is the shirt's colour
      } else if (name === 'eye') {
        o.material.roughness = 0.08; o.material.metalness = 0;
        o.material.envMapIntensity = 1.4;      // the sky's catchlight
      } else if (name === 'hair' || name === 'brows' || name === 'lashes') {
        // alpha-cut cards: no blending, so no sorting between strands; the
        // MSAA coverage softens the cut edges of the strands and the hairline
        // brows and lashes are small cards whose faint fringe reads as a
        // heavy black bar, so they cut higher than the hair
        o.material.alphaTest = name === 'hair' ? 0.25 : 0.45;
        o.material.alphaToCoverage = true;
        o.material.transparent = false;
        o.material.depthWrite = true; o.material.side = THREE.DoubleSide;
        o.material.roughness = 0.7; o.material.metalness = 0;
      } else if (name === 'boot') o.material.roughness = 0.45;
      else if (name === 'glove') {
        o.material.roughness = 0.85;
        o.visible = !!p.gk;              // keepers only; outfield hands stay bare
      }
      mats.push(o.material);
    });
    const rig = new THREE.Group();
    rig.add(model); rig.visible = false;
    scene.add(rig);
    const mixer = new THREE.AnimationMixer(model);
    const action = mixer.clipAction(clipOf.idle);
    action.play();
    const bones = {};   // contact-magnet anchors (see CONTACT_POINT) and the head
    model.traverse(o => {
      if (o.isBone && (o.name === 'neck' || o.name === 'middle' || o.name === 'head' || o.name === 'body'
                       || o.name === 'left_elbow' || o.name === 'right_elbow')) bones[o.name] = o;
    });
    const icoTracked = makeIcon(trackedTex, ICON_TRACKED), icoGuess = makeIcon(guessTex),
          icoPosed = makeIcon(posedTex, ICON_POSED);
    rig.add(icoTracked, icoGuess, icoPosed);
    return { rig, mixer, action, bones, icoTracked, icoGuess, icoPosed, clipKey: 'idle',
             slot: pIdx + 1,
             yaw: 0, ema: 0, pace: 0, cvx: 0, cvz: 0, vx: 0, vz: 0, ox: 0, oz: 0, pendingTurn: 0, switchedAt: -Infinity, slowTs: 0, blendTs: 0,
             gk: p.gk, retreat: false, turned: false,
             mats, kitMats, kitUniforms, teamId: p.team_id, number: p.number, name: p.name, role: p.role ?? null,
             nameSprite: null, wasVisible: false, appearAt: 0, det: 1 };
  });
  applyKits();

  // players fade in over 0.4 s when tracking (re)acquires them; popping reads
  // as a glitch. Status icon above the head: ▼ = camera-detected, yellow ? =
  // extrapolated. Bodies stay solid — dimming half the pitch read badly.
  function showPlayer(pl, det, dt) {
    pl.rig.visible = true;
    if (!pl.wasVisible) {
      pl.wasVisible = true; pl.appearAt = viewNow(); pl.det = det ? 1 : 0;
      pl.ox = pl.oz = 0;   // stale action offset must not survive a reappearance
    }
    // smoothed: the 10 fps detected flag flaps at coverage edges, so the two
    // icons crossfade instead of popping
    pl.det += ((det ? 1 : 0) - pl.det) * Math.min(dt * 5, 1);
    // with a pose file driving the players: the green double chevron while
    // this body's pose comes from the data, the ▼ (yellow then) while only
    // its position does; crossfaded like det, since joints come and go from
    // frame to frame (read a frame late: the driver runs after the clip logic)
    const poseDrv = window.__viewer.pose;
    let posed = 0;
    if (poseDrv) {
      if (!pl.poseTint) { pl.poseTint = true; pl.icoTracked.material.color.copy(ICON_POSITION); }
      posed = pl.posed = (pl.posed ?? 0) + ((poseDrv.posedNow.has(pl.slot) ? 1 : 0) - (pl.posed ?? 0)) * Math.min(dt * 5, 1);
    }
    const a = Math.min(1, (viewNow() - pl.appearAt) / 400);
    for (const m of pl.mats) { m.transparent = a < 1; m.opacity = a; }
    const seen = a * Math.max(0, (pl.det - 0.4) / 0.6);
    pl.icoTracked.material.opacity = seen * (1 - posed) * 0.85;
    pl.icoPosed.material.opacity = seen * posed * 0.9;
    pl.icoGuess.material.opacity = a * Math.max(0, (0.6 - pl.det) / 0.6) * 0.9;
    pl.icoTracked.visible = ui.markers && pl.icoTracked.material.opacity > 0.03;
    pl.icoPosed.visible = ui.markers && pl.icoPosed.material.opacity > 0.03;
    pl.icoGuess.visible = ui.markers && pl.icoGuess.material.opacity > 0.03;
    // past 50 m the icons grow with distance to stay readable at pitch zoom
    const dist = camera.position.distanceTo(pl.rig.position);
    const is = 0.36 * Math.max(1, dist / 50);
    pl.icoTracked.scale.set(is, is, 1);
    pl.icoPosed.scale.set(is, is, 1);
    pl.icoGuess.scale.set(is, is, 1);
    if (ui.names) {
      if (!pl.nameSprite) {
        const shirt = pl.gk ? ui.kits[pl.teamId].gk : ui.kits[pl.teamId].shirt;
        pl.nameSprite = makeNameSprite(pl, shirt, pl.gk ? inkOn(shirt) : numberInk(match, pl.teamId, shirt));
        pl.rig.add(pl.nameSprite);
      }
      pl.nameSprite.visible = true;
      pl.nameSprite.material.opacity = a * 0.95;
      const ns = Math.max(1, dist / 50);
      pl.nameSprite.scale.set(1.15 * ns, 0.29 * ns, 1);
    } else if (pl.nameSprite) pl.nameSprite.visible = false;
    if (ui.clips) {
      const frame = ui.frame;
      // one-shot window readout: k = the act's anchor frame, d = frames since
      // contact, w = its pre/post window. Successive acts show a changing k;
      // a single act cannot outlive d > +post.
      // list EVERY covering window: overlapping acts are exactly the
      // interesting case (the render plays the later one — last match wins)
      let os = '';
      const oacts = actionsBySlot.get(pl.slot);
      if (oacts) for (const a2 of oacts) {
        if (a2.seq - a2.pre > frame) break;
        if (frame <= a2.seq + a2.post)
          os += ` ${a2.key}·k${a2.seq} d${Math.round(frame - a2.seq)} w-${a2.pre}/+${a2.post}`;
      }
      const label = `${pl.clipKey ?? '—'} ×${(pl.action?.timeScale ?? 0).toFixed(2)}`
                  + ` v${pl.ema.toFixed(1)}${os}`;
      if (!pl.clipSprite) { pl.clipSprite = makeClipSprite(); pl.rig.add(pl.clipSprite); }
      if (label !== pl.clipLabel) { pl.clipLabel = label; drawClipSprite(pl.clipSprite, label); }
      pl.clipSprite.visible = true;
      const cs = Math.max(1, dist / 50);
      pl.clipSprite.scale.set(1.5 * cs, 0.25 * cs, 1);
    } else if (pl.clipSprite) pl.clipSprite.visible = false;
  }
  function hidePlayer(pl) {
    pl.rig.visible = false;
    pl.wasVisible = false;
  }

  function setClipInstant(pl, key) {
    if (pl.clipKey === key) return;
    pl.mixer.stopAllAction();
    pl.blend = null;   // stopped with the rest: a stale reference would be promoted to main, stopped, by setClip's swap
    pl.action = pl.mixer.clipAction(clipOf[key]);
    pl.action.setLoop(THREE.LoopOnce);
    pl.action.clampWhenFinished = true;
    pl.action.reset().setEffectiveWeight(1).play();   // (reset() keeps a weight setBlend left on it)
    pl.clipKey = key;
  }

  function setClip(pl, key, rate, fade = 0.18) {
    if (pl.clipKey !== key) {
      const b = pl.blend;
      if (b && b.key === key) {
        pl.blend = null;   // promoted either way (the crossfade below would otherwise fade the new main out as a stale neighbour)
        if (pl.mixer._isActiveAction(b.action) && b.ramp >= 1) {
          // the blended neighbour becomes the main and the main the
          // neighbour: at a sector boundary the two already share the result
          // equally, so the swap is exact and needs no fade (setBlend)
          const main = b.action;
          pl.action.stopFading();
          pl.blend = { key: pl.clipKey, action: pl.action, ramp: 1, last: pl.mixer.time };
          main.stopFading().setEffectiveWeight(1);
          pl.action = main; pl.clipKey = key;
          pl.action.timeScale = rate;
          return;
        }
      }
      const next = pl.mixer.clipAction(clipOf[key]);
      if (key === 'throw' || key.startsWith('turn_')) {   // one throw or turn, hold the final pose
        next.setLoop(THREE.LoopOnce);
        next.clampWhenFinished = true;
      }
      // the mixer caches one action per clip, and reset() keeps its weight:
      // a clip last used as a blended neighbour (setBlend, a few per cent)
      // would fade in to that and leave the body in the bind pose
      next.reset().setEffectiveWeight(1).play();
      // a gait-clocked main (timeScale 0, animate.js) fades out walking,
      // at the rate the clock gave it, not frozen mid-stride
      if (pl.action.timeScale === 0 && pl.slowTs) pl.action.timeScale = pl.slowTs;
      pl.action.crossFadeTo(next, fade, false);
      pl.action = next; pl.clipKey = key;
    }
    pl.action.timeScale = rate;
  }

  // a second locomotion clip blended under the main one (animate.js: the
  // walk, a sidestep and the backpedal by travel direction). share is its
  // fraction of the result, 0..0.5; the mixer weights the main at 1, so
  // the neighbour's weight is share / (1 - share). Its time is the
  // caller's (timeScale 0), locked to the main's cycle. A new neighbour
  // ramps in over the crossfade's 0.18 s of match time: started at its
  // share it took half the result on the first frame of a fade into the
  // walk, and the body popped to the ladder's facing mid-fade (the end of
  // a turn clip read as a swing past the turn and back).
  const BLEND_IN = 0.18;
  function setBlend(pl, key, share) {
    const b = pl.blend;
    // the neighbour fades out at the clock's rate for it (animate.js sets
    // blendTs), not frozen
    const release = () => { if (b.action.timeScale === 0 && pl.blendTs) b.action.timeScale = pl.blendTs; b.action.fadeOut(0.18); };
    if (!key || share < 0.005 || key === pl.clipKey) {
      if (b) { release(); pl.blend = null; }
      return;
    }
    // (isRunning() is false at timeScale 0: ask the mixer instead)
    if (!b || b.key !== key || !pl.mixer._isActiveAction(b.action)) {
      if (b) release();
      const action = pl.mixer.clipAction(clipOf[key]);
      action.reset().play();
      action.timeScale = 0;
      pl.blend = { key, action, ramp: 0, last: pl.mixer.time };
    }
    const nb = pl.blend;
    if (nb.ramp < 1) {   // (mixer.time runs in match time, back under a rewind)
      nb.ramp = Math.min(1, nb.ramp + Math.abs(pl.mixer.time - nb.last) / BLEND_IN);
      nb.last = pl.mixer.time;
    }
    nb.action.setEffectiveWeight(nb.ramp * share / (1 - share));
  }

  return { players, applyKits, showPlayer, hidePlayer, setClip, setClipInstant, setBlend };
}
