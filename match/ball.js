// The ball: a size 5 drawn a little larger than life at pitch zoom, eased
// along its tracked path, and placed by the reenactment where the track
// cannot be trusted: leashed to the feet of the man on it, pulled onto the
// boot, head, chest or gloves at the instant of a scheduled touch, carried
// in a thrower's hands from the walk-up to the release, and flown from the
// boot into the net on a goal whose track never crossed the line. It spins
// from its own displacement and shades the grass under it.
//
// Four calls a frame, in the render loop's order: resizeBall() before the
// tracking window is checked; trackBall(ctx) once it is; goalGlueWindow(ctx)
// after the players move (its scorer pull must move the man before the pose
// anchors on him); placeBall(ctx, span) after the pose, since it reads the
// bones where the pose put them.
import * as THREE from 'three';
import { patchBall } from './graphics.js';
import { ACTION_CLIPS, CONTACT_POINT } from './clips.js';

// createBall({ ballGlb, scene, camera, players, effects, toWorld, NSLOTS,
//              allThrows, allActions, goalGlues, THROW_CARRY, THROW_PRE, groundShade })
//   -> { ball, resizeBall, trackBall, goalGlueWindow, placeBall }
// groundShade: the ground's uBall, the ball's place and radius for the shade under it;
// allThrows / allActions: the schedule's throw-ins and actions, seq-sorted;
// ctx is the render loop's per-frame context (dt, frame, f0, i0, i1, k,
// win, at, RAW, poseNow, sought, cutNow).
export function createBall({ ballGlb, scene, camera, picture, players, effects, toWorld, NSLOTS,
                             allThrows, allHolds = [], allActions, goalGlues, THROW_CARRY, THROW_PRE, groundShade }) {
  const ball = ballGlb.scene;
  // a size 5 (22 cm, centre-pivot GLB) is a few pixels at pitch zoom, so the
  // ball is drawn larger — by the frame loop, only as far as its picture
  // needs (BALL_MIN_PX across), and at true size up close. The cap depends on
  // how steeply the camera looks down on it: BALL_MAX from above (from a hover
  // 145 m up that is what the 7 px take; a 1.6× ball was 2 px there, lost
  // among the players), BALL_MAX_LOW from a low angle, where a far ball stands
  // beside players and goals and a 5× one is a metre wide. Through a player's
  // eyes the loop holds it at 1.6× too: a ball 50 m off is small. Its
  // visual radius follows: the leash, the glue, the clearances, the spin and
  // the shadow all read BALL_R
  const BALL_MIN_PX = 7;               // CSS px the ball's diameter should span
  const BALL_MAX = 5, BALL_MAX_LOW = 1.6;
  const LOW_SIN = Math.sin(35 * Math.PI / 180), HIGH_SIN = Math.sin(60 * Math.PI / 180);   // the cap eases between these camera elevations
  let ballScale = 1.6, BALL_R = 0.11 * ballScale;
  ball.scale.setScalar(ballScale);
  // a held ball keeps clear of these body spheres: [bone, lift along it, radius]
  const HOLD_CLEAR = [['middle', 0.10, 0.17], ['neck', 0.16, 0.11], ['body', 0.04, 0.16]];
  const FOREARM = 0.27;                // elbow to wrist, m (the body's; no hand bone to read)
  const glueA = new THREE.Vector3(), glueB = new THREE.Vector3();
  // the wrist: the forearm bone's far end. Arm bones point up the limb (local
  // +z runs from the elbow toward the shoulder), so the hand is at -z
  function wristOf(bone, out) {
    bone.getWorldPosition(out);
    bone.getWorldQuaternion(contactQ);
    return out.addScaledVector(contactUp.set(0, 0, -1).applyQuaternion(contactQ), FOREARM);
  }
  ball.traverse(o => {
    if (!o.isMesh) return;
    o.castShadow = o.receiveShadow = true; o.material.roughness = 0.42; patchBall(o.material);
    // the model's faces are wound inside out: what was drawn was the far wall
    // seen from within, its reflections upside down
    const ix = o.geometry.index;
    for (let i = 0; i < ix.count; i += 3) { const b = ix.getX(i + 1); ix.setX(i + 1, ix.getX(i + 2)); ix.setX(i + 2, b); }
  });
  scene.add(ball);
  const ballTarget = new THREE.Vector3();

  const ballAxis = new THREE.Vector3(), ballSpin = new THREE.Quaternion();
  const ballPrev = new THREE.Vector3();
  let leashD = Infinity;   // contact-magnet capture radius (shrinks to the touch radius)
  const contactV = new THREE.Vector3(), contactUp = new THREE.Vector3();
  const contactQ = new THREE.Quaternion();   // scratch for bone-anchored contacts
  let throwGlue = null;   // {x, z} while a thrower winds up — ball sits in their hands
  let goalGlueOn = null;  // goal-glue window active last frame (entry/exit = arc + snap)
  let glueEv = null;       // this frame's throw-in, while the ball rides in the thrower's hands
  let gg = null;           // this frame's goal-line glue window

  // the ball's size for this frame, from how big a real one would look
  function resizeBall(maxScale = BALL_MAX) {
    // the ball's size for this frame, from how big a real one would look
    // (last frame's camera and ball): true size once 22 cm span BALL_MIN_PX,
    // enlarged to reach them when they do not, never past maxScale nor the
    // cap for the camera's angle
    {
      const focal = picture.height / (2 * Math.tan(camera.fov * Math.PI / 360));
      const dist = Math.max(1, camera.position.distanceTo(ball.position));
      const px = 0.22 * focal / dist;
      const above = THREE.MathUtils.smoothstep((camera.position.y - ball.position.y) / dist, LOW_SIN, HIGH_SIN);
      const cap = Math.min(maxScale, THREE.MathUtils.lerp(BALL_MAX_LOW, BALL_MAX, above));
      ballScale = THREE.MathUtils.clamp(BALL_MIN_PX / px, 1, cap);
      ball.scale.setScalar(ballScale);
      BALL_R = 0.11 * ballScale;
    }
  }

  // the tracked ball, eased toward its position this frame (snapped across
  // a cut) — unless a thrower holds it, when the tracked-ball updater must
  // stand down: easing toward a stale position under the glue made the
  // carried ball spin on the spot
  function trackBall(ctx) {
    const { dt, f0, i0, i1, k, win, at, RAW, sought, cutNow } = ctx;
    // ball in a thrower's hands this frame? Then the tracked-ball updater must
    // stand down: easing toward a stale position under the glue made the
    // carried ball spin on the spot
    glueEv = null;
    if (!RAW) for (const t of allThrows) {
      if (f0 < t.seq - THROW_CARRY) break;      // sorted: nothing later can match
      if (f0 > t.seq) continue;
      glueEv = t; break;
    }
    // or in a keeper's gloves (events.js holdBySlot, catch to release): the
    // same glue, the hands' midpoint, no release chord (the throw one-shot
    // and the tracked flight take over at the span's end)
    if (!RAW && !glueEv) for (const h of allHolds) {
      if (h.a > f0) break;
      if (f0 <= h.b) { glueEv = { slot: h.slot, seq: h.b }; break; }
    }

    const b0 = at(i0, 0), b1 = at(i1, 0);
    if (!glueEv && !isNaN(b0.x)) {
      const w0 = toWorld(b0.x, b0.y), w1 = toWorld(isNaN(b1.x) ? b0.x : b1.x, isNaN(b1.x) ? b0.y : b1.y);
      // a height of exactly 0 is the parser's filler for one that was not
      // recorded (z is the ball's centre): on the turf, in raw too
      const hAt = i => RAW ? win.ballZ[i] || BALL_R : Math.max(win.ballZ[i], 0);
      const h0 = hAt(i0), h1 = hAt(i1);
      // ease toward the tracked position: raw 10 fps noise makes a resting
      // ball visibly hop. Tracked z is the centre height; never let the
      // (enlarged) ball sink into the turf. Raw does neither
      ballTarget.set(w0.x + (w1.x - w0.x) * k,
                     RAW ? h0 + (h1 - h0) * k : Math.max(h0 + (h1 - h0) * k, BALL_R),
                     w0.z + (w1.z - w0.z) * k);
      if (cutNow) {
        // the arc shows where the ball went across a stoppage cut — but not
        // out of a goal glue (net -> kickoff; the arc would land at the
        // kickoff-taker's boots and read as a touch), and not after a seek
        if (!goalGlueOn && !sought) effects.showTrace(ball.position.clone(), ballTarget.clone());
        ball.position.copy(ballTarget);                 // no swoosh across a cut
      } else if (RAW) ball.position.copy(ballTarget);
      else ball.position.lerp(ballTarget, Math.min(dt * 10, 1));
    }
  }

  // the goal-line glue's window this frame, or null
  function goalGlueWindow(ctx) {
    const { f0, i0, win, RAW } = ctx;
    // the goal-line glue's window is found here, before the pose, because its
    // scorer pull must move the man BEFORE the pose anchors on him (the ball
    // part of the glue follows the throw glue below): pulled after the pose,
    // his body ran in up to half a metre off his own joints
    gg = null;
    if (!RAW && goalGlues.length) {
      const ballDet = !!win.det[i0 * NSLOTS];   // slot 0 = the ball
      for (const g of goalGlues) {
        if (g.from > f0) break;
        // the window stretches while the tracked ball is still undetected —
        // handing off to an extrapolated ball parks it behind the goal; hold
        // the net rest until the camera has the ball again
        if (f0 <= g.to || (f0 <= g.to + 200 && !ballDet)) { gg = g; break; }
      }
    }
    return gg;
  }

  // the ball where the reenactment puts it, after the pose: leashed to the
  // feet (span: the possession span this frame, or null), pulled onto the
  // striking part at a touch, in the thrower's hands, flown into the net;
  // then its spin. Returns leashSlot, whose feet it is leashed to (-1: nobody).
  function placeBall(ctx, span) {
    const { dt, frame, f0, i0, i1, k, win, at, RAW, poseNow, sought, cutNow } = ctx;
    // ---- who is on the ball ----
    // The span is inferred from the events feed. The tracking feed ships its
    // own per-frame carrier (frames_t.has_ball); where it names someone the
    // leash takes him and the distance test below is skipped. Safe to trust
    // unconditionally: the named carrier is never far from the ball (p99.9
    // under 5 m) and the ball is on the deck, so the leash eases in over ~0.3s.
    //
    // Null does not mean nobody has it — the feed is silent on ~80% of frames —
    // so the span and geometric guards decide there.
    //
    // No guard is needed for a ball struck away: the feed drops the player as
    // it leaves, and those frames sit inside the contact magnet's window.
    const trkSlot = win.carrier ? win.carrier[i0] : -1;   // -1 = feed named nobody
    const spanSlot = span ? span.slot : -1;
    const feedCarrier = trkSlot > 0;
    const leashSlot = feedCarrier ? trkSlot : spanSlot;

    // While someone is on the ball the visual ball is leashed to their feet:
    // tracked motion survives inside a touch radius (wider at pace), the
    // excess is pulled out. Around an action's contact frame the pull tightens
    // onto the striking body part instead (boot / head / chest / gloves).
    let leashHeld = false;
    if (!glueEv && !RAW) {
      // nearest action contact within ±4 timeline frames (binary search on the
      // seq-sorted list — runs at render rate)
      let act = null;
      let lo = 0, hi = allActions.length;
      while (lo < hi) {
        const mid = (lo + hi) >> 1;
        if (allActions[mid].seq < frame - 16) lo = mid + 1; else hi = mid;
      }
      for (let j = lo; j < allActions.length && allActions[j].seq < frame + 4; j++) {
        const a = allActions[j];
        // turn clips keep their pull through the whole window; everything
        // else releases after 4 frames
        const back = ACTION_CLIPS[a.key].travel ? a.post : 4;
        if (frame - a.seq > back) continue;
        if (!act || Math.abs(a.seq - frame) < Math.abs(act.seq - frame)) act = a;
      }
      const pl = act ? players[act.slot - 1]
               : leashSlot > 0 ? players[leashSlot - 1] : null;
      if (pl && pl.rig.visible) {
        const px = pl.rig.position.x, pz = pl.rig.position.z;
        const dx = ball.position.x - px, dz = ball.position.z - pz;
        const d = Math.hypot(dx, dz);
        if (act && d < 5 && CONTACT_POINT[act.key]) {
                              // wide gate: aerial track error peaks in fast flight.
                              // no CONTACT_POINT = no-touch action (dive): no pull
          // strike-point pull: ease the ball onto the striking body part, full
          // strength at the event frame. Timeline-driven, so scrubbing replays
          // it. Asymmetric for releases: the ramp-out is near-instant, or the
          // decaying pull would drag a struck ball back toward the boot
          const spec = CONTACT_POINT[act.key];
          const dtF = frame - act.seq;
          const half = dtF >= 0 && act.release ? 1.2 : 4;
          const t = 1 - Math.min(Math.abs(dtF) / half, 1);
          let w = t * t * (3 - 2 * t);
          // turn clips drag the ball round with the body: the contact point
          // rotates through the clip's exit angle so the ball finishes in front
          // of the new facing and the post-turn ease has nothing to correct
          let yawC = pl.yaw;
          const acl = ACTION_CLIPS[act.key];
          if (acl.travel && dtF >= 0) {
            const u2 = Math.min(dtF / Math.max(act.post, 1), 1);
            const s2 = u2 * u2 * (3 - 2 * u2);
            yawC = pl.yaw + (act.turn ?? acl.exitDeg) * Math.PI / 180 * s2;
            w = 1;
          }
          let cx, cy, cz;
          const lf = spec.hands && pl.bones.left_elbow, rf = spec.hands && pl.bones.right_elbow;
          if (lf && rf) {
            // the gloves: the ball sits between the two wrists, half a ball
            // ahead of them, wherever the clip (or the pose) puts the hands
            wristOf(lf, glueA); wristOf(rf, glueB);
            glueA.add(glueB).multiplyScalar(0.5);
            cx = glueA.x + Math.sin(pl.yaw) * BALL_R * 0.5;
            cz = glueA.z + Math.cos(pl.yaw) * BALL_R * 0.5;
            cy = Math.max(glueA.y, BALL_R);
          } else if (spec.bone) {
            // sphere centre rides the bone's animated tilt (local z = up the
            // limb): a leaning header puts the head well forward of the bone
            const b = pl.bones[spec.bone];
            b.getWorldPosition(contactV);
            b.getWorldQuaternion(contactQ);
            contactUp.set(0, 0, 1).applyQuaternion(contactQ);
            contactV.addScaledVector(contactUp, spec.lift);
            const sep = spec.bodyR + BALL_R;   // surfaces kiss, never overlap
            cx = contactV.x + Math.sin(pl.yaw) * sep;
            cz = contactV.z + Math.cos(pl.yaw) * sep;
            cy = contactV.y;
          } else {
            cx = px + Math.sin(yawC) * spec.reach;
            cz = pz + Math.cos(yawC) * spec.reach;
            cy = spec.y === null ? BALL_R : spec.y;
          }
          ball.position.x += (cx - ball.position.x) * w;
          ball.position.z += (cz - ball.position.z) * w;
          ball.position.y += (cy - ball.position.y) * w;
          if (spec.bone && !(lf && rf)) {
            // hard no-clip: the ball may touch the body-part sphere but never
            // sit inside it
            const sep = spec.bodyR + BALL_R;
            const sd = ball.position.distanceTo(contactV);
            if (sd > 1e-6 && sd < sep)
              ball.position.sub(contactV).multiplyScalar(sep / sd).add(contactV);
          }
        } else if (!act && ball.position.y < 2.2
                   // the feed named him — no distance test
                   && (feedCarrier
                   // otherwise treat track disagreement as optical error, but
                   // only inside the p90 error band: a tracked ball running
                   // further has genuinely left the player (e.g. a parry onto
                   // the post and back within one possession span). Hysteresis
                   // via leashD: holding tolerates 2.8 m, a fresh capture 2.2 m
                       || (d < 4.5
                           && Math.hypot(ballTarget.x - pl.rig.position.x,
                                         ballTarget.z - pl.rig.position.z)
                              < (leashD === Infinity ? 2.2 : 2.8)))) {
          // possession leash: touch radius scales with pace. Capture-then-
          // hold: the allowed radius shrinks smoothly from the capture distance
          // down to R, then clamps hard — a soft lerp loses the tug-of-war
          // against the tracked-position ease and the ball drifts metres out
          const R = pl.ema > 5.3 ? 1.1 : pl.ema > 0.9 ? 0.55 : 0.38;
          leashHeld = true;
          leashD = Math.max(R, Math.min(leashD, d) - (2 + (leashD - R) * 3) * dt);
          if (d > leashD) {
            ball.position.x = px + (dx / d) * leashD;
            ball.position.z = pz + (dz / d) * leashD;
          }
          // a dribbled ball is pinned to the turf once held (track z is noise
          // here); keepers exempt, they carry in hand
          if (!pl.gk) {
            const cap = Math.min((leashD - R) / 1.5, 1);
            ball.position.y = ball.position.y * cap + BALL_R * (1 - cap);
          }
        }
      }
    }
    if (!leashHeld) leashD = Infinity;   // next capture starts fresh from wherever the ball is

    // ball-in-hands: from carry through wind-up to release the ball rides with
    // the throw-taker — the tracked ball is missing or stale through this.
    // It sits where his hands are: the far ends of the forearm bones (the
    // clip skeleton has no hand bones), half a ball ahead of them since the
    // palms cradle it from behind, and never inside the chest or the head.
    // Read off the pose, so the carry, the hold and the whole wind-up place
    // it for any body — a fixed offset tuned on one body put the ball in the
    // next body's stomach
    throwGlue = null;
    if (glueEv) {
      const t = glueEv;
      const pl = players[t.slot - 1];
      if (pl.rig.visible) {
        const lf = pl.bones.left_elbow, rf = pl.bones.right_elbow;
        if (lf && rf) {
          wristOf(lf, glueA); wristOf(rf, glueB);
          glueA.add(glueB).multiplyScalar(0.5);
          glueA.x += Math.sin(pl.yaw) * BALL_R * 0.5;
          glueA.z += Math.cos(pl.yaw) * BALL_R * 0.5;
          // no-clip against the chest, the head and the pelvis: resolved along
          // the facing, forward in front of the body and back behind the head
          // (the wind-up), never up, so the ball stays at the hands' height
          const fx = Math.sin(pl.yaw), fz = Math.cos(pl.yaw);
          for (const [name, lift, bodyR] of HOLD_CLEAR) {
            const b = pl.bones[name];
            b.getWorldPosition(glueB); b.getWorldQuaternion(contactQ);
            glueB.addScaledVector(contactUp.set(0, 0, 1).applyQuaternion(contactQ), lift);
            const sep = bodyR + BALL_R;
            glueB.subVectors(glueA, glueB);                     // sphere centre -> ball
            if (glueB.lengthSq() >= sep * sep) continue;
            const along = glueB.x * fx + glueB.z * fz;
            const perp2 = glueB.lengthSq() - along * along;
            if (perp2 >= sep * sep) continue;
            const want = Math.sqrt(sep * sep - perp2) * (along < 0 ? -1 : 1);
            glueA.x += (want - along) * fx; glueA.z += (want - along) * fz;
          }
          throwGlue = { x: glueA.x, y: Math.max(glueA.y, BALL_R), z: glueA.z };
          // the thrower's own release: the pose driver read where this body's
          // hands opened (t.seqR, in most clean throws a tenth to a third of a
          // second before the tracker first sees the ball fly, at t.seq + 1)
          // and their midpoint then (t.hand, about the hips). From there the
          // ball is on its way: it rides the chord to that first flight sample,
          // a pure function of the timeline, so scrubbing replays it. With the
          // sample beyond the window's end the hands keep it, as before
          if (t.hand && frame > t.seqR) {
            const j = t.seq + 1 - win.start, b = j <= win.end - win.start ? at(j, 0) : { x: NaN };
            if (!isNaN(b.x)) {
              const w = toWorld(b.x, b.y), hy = t.hand.y + (poseNow?.state.get(t.slot)?.ground ?? 0);
              const hx = pl.rig.position.x + t.hand.x + fx * BALL_R * 0.5;
              const hz = pl.rig.position.z + t.hand.z + fz * BALL_R * 0.5;
              const u = Math.min((frame - t.seqR) / (t.seq + 1 - t.seqR), 1);
              throwGlue = { x: hx + (w.x - hx) * u, y: Math.max(hy + (Math.max(win.ballZ[j], 0) - hy) * u, BALL_R),
                            z: hz + (w.z - hz) * u };
            }
          }
        } else {
          // no forearm bones (another skeleton): the old fixed path, carried in
          // front of the chest and rising with the wind-up
          const wu = THREE.MathUtils.clamp(
            (frame - (t.seq - THROW_PRE)) / THROW_PRE, 0, 1);
          const lift = wu * wu * (3 - 2 * wu);
          const fwd = 0.32 * (1 - lift * 0.6);
          throwGlue = { x: pl.rig.position.x + Math.sin(pl.yaw) * fwd,
                        z: pl.rig.position.z + Math.cos(pl.yaw) * fwd,
                        y: 1.15 + lift * 0.95 };
        }
      }
    }
    if (throwGlue) {
      ball.position.set(throwGlue.x, throwGlue.y, throwGlue.z);
    }

    // goal-line glue: the scored ball flies from the boot into the net and
    // rests there — timeline-driven, so scrubbing replays it
    if (!RAW && !throwGlue && goalGlues.length) {
      if (gg) {
        if (goalGlueOn !== gg) {
          // entering the window: on an event-anchored goal the tracked ball
          // can be 25 m from the true strike spot — arrive with the same arc
          // every data cut uses. Tracked-anchor goals keep the live ball
          // through the pre-kick runway, so no arc. Not after a seek: the
          // pre-jump ball position means nothing.
          goalGlueOn = gg;
          if (!sought && gg.evAnchored)
            effects.showTrace(ball.position.clone(), new THREE.Vector3(gg.x0, gg.y0, gg.z0));
        }
        if (!gg.evAnchored && frame <= gg.kick + 0.5) {
          // through the strike the tracked pipeline + contact magnet own the
          // ball (this puts a header on the head rather than a metre off).
          // Record where contact rendered so the flight leaves from the boot
          // or forehead, not the raw track. Event-anchored goals skip this:
          // their tracked ball is far off, so the annotated strike spot is used.
          gg.liveX = ball.position.x; gg.liveY = ball.position.y; gg.liveZ = ball.position.z;
        } else {
          const sx = gg.liveX ?? gg.x0, sy = gg.liveY ?? gg.y0, sz = gg.liveZ ?? gg.z0;
          // hold at the boot until the strike, then a linear terminal flight
          // (a shot doesn't ease), settling low; after `mid` the ball rests
          // in the net until the glue window ends
          const u = frame <= gg.kick ? 0
            : THREE.MathUtils.clamp((frame - gg.kick) / Math.max(gg.mid - gg.kick, 1), 0, 1);
          ball.position.set(sx + (gg.rx - sx) * u,
                            Math.max(sy + (0.22 - sy) * u, BALL_R),
                            sz + (gg.rz - sz) * u);
        }
      } else if (goalGlueOn) {
        // window over: hand back to the track with a silent snap — an arc
        // would read as a touch by whoever stands near the resumed ball, and
        // an ease would swoosh across the pitch
        goalGlueOn = null;
        ball.position.copy(ballTarget);
      }
    }

    // ball roll from the final rendered displacement (after contact magnet and
    // throw glue) — spinning off the intermediate tracked ease made a
    // leash-held ball spin on the spot, since the ease steps toward the noisy
    // track each frame and the clamp yanks it back
    if (dt > 0 && !cutNow && !throwGlue) {
      const bvx = (ball.position.x - ballPrev.x) / dt,
            bvz = (ball.position.z - ballPrev.z) / dt;
      const bsp = Math.hypot(bvx, bvz);
      if (bsp > 0.6) {
        ballAxis.set(bvz, 0, -bvx).normalize();
        ballSpin.setFromAxisAngle(ballAxis, (bsp / BALL_R) * dt);
        ball.quaternion.premultiply(ballSpin);
      }
    }
    ballPrev.copy(ball.position);
    // the ground and its blades darken under it: contact shade a shadow map
    // this coarse cannot resolve (graphics.js)
    groundShade.set(ball.position.x, ball.position.y, ball.position.z, BALL_R);
    return leashSlot;
  }

  return { ball, resizeBall, trackBall, goalGlueWindow, placeBall };
}
