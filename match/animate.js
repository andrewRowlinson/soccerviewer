// What each player's body does this frame: the clip it plays, where the
// rig stands and which way it faces. Decided from the tracked position and
// the schedule events.js built, in this order of precedence: an untracked
// thrower stands at his spot; a thrower settles onto it, carries the ball
// to it, throws; a scheduled action one-shot (pass, shot, touch, catch,
// challenge, fall) plays off the timeline with its feet pinned; otherwise
// the locomotion ladder (idle / jog / sprint, keepers backpedalling) runs
// at the tracked pace, facing the ball when still and the way he moves
// when not. Ghost touches move the man to where the events put his touch
// and back; the catch-up offset walks off any pin afterwards.
//
// pullScorer runs the scorer's late run onto the strike spot of a glued
// goal, before the pose anchors on him.
import { MathUtils } from 'three';
import { CLIPS, ACTION_CLIPS, RUNGS, IDLE_OUT, IDLE_IN, JOG_MIN_RATE, GETUP_SLOW,
         TACKLE_REACH, baseKey } from './clips.js';

// createAnimator(deps) -> { animatePlayer(pl, ctx), pullScorer(gg, ctx) }
//   ctx, built once per rendered frame: { dt, tlRate, frame, f0, i0, i1, k,
//   win, at, RAW, poseNow } (see the render loop)
export function createAnimator({ players, showPlayer, hidePlayer, setClip, setClipInstant,
                                 clipOf, FPS, NSLOTS, toWorld,
                                 throwsBySlot, actionsBySlot, ghostBySlot, carryBySlot, spansBySlot,
                                 MAX_PRE, THROW_SLOW, THROW_PRE, THROW_POST, THROW_SETUP, THROW_CARRY,
                                 effects, ball }) {
  function animatePlayer(pl, ctx) {
    const { dt, tlRate, frame, f0, i0, i1, k, win, at, RAW, poseNow } = ctx;
    const slot = pl.slot;
    const p0 = at(i0, slot), p1 = at(i1, slot);

    // throw participation first: the thrower must stay on screen even while
    // tracking loses him on the walk to the spot
    const ts = throwsBySlot.get(slot);
    let ev = null;
    if (ts) for (const t of ts) {
      if (f0 >= t.seq - THROW_CARRY && f0 <= t.seq + THROW_POST) { ev = t; break; }
    }
    const inThrow = ev && f0 >= ev.seq - THROW_PRE;

    if (isNaN(p0.x) || isNaN(p1.x)) {
      if (!ev) { hidePlayer(pl); return; }
      // untracked thrower: stand him at the spot (ball attached via glue),
      // flagged as a guess since the camera lost him
      showPlayer(pl, 0, dt);
      pl.rig.position.set(ev.x, 0, ev.z);
      if (inThrow) {
        setClipInstant(pl, 'throw');
        pl.action.time = MathUtils.clamp(
          (frame - (ev.seq - THROW_PRE)) / FPS / THROW_SLOW, 0, clipOf.throw.duration - 1e-3);
        pl.mixer.update(0);
      } else {
        setClip(pl, 'hold', 1);         // ball-in-hands idle (animated)
        pl.mixer.update(dt * tlRate);
      }
      const target = ev.yaw;
      let d = target - pl.yaw;
      while (d > Math.PI) d -= 2 * Math.PI;
      while (d < -Math.PI) d += 2 * Math.PI;
      pl.yaw += d * Math.min(dt * 8, 1);
      pl.rig.rotation.y = pl.yaw;
      return;
    }

    showPlayer(pl, win.det[i0 * NSLOTS + slot], dt);
    const w0 = toWorld(p0.x, p0.y), w1 = toWorld(p1.x, p1.y);
    let x = w0.x + (w1.x - w0.x) * k, z = w0.z + (w1.z - w0.z) * k;
    // ghost touch: the events feed puts this player's touch where his track
    // never goes. Blend him out to the stored ball-side spot over the run-in
    // leg, hold him there through the possession, blend back over the
    // run-back leg. Mutating x/z here means every downstream consumer —
    // action pins, offsets, the ball leash — sees the moved man; the eased
    // weight is a pure function of the timeline, so scrubbing replays it.
    const gts = ghostBySlot.get(slot);
    let gAt = null, gw = 0, gvx = 0, gvz = 0;
    if (gts && !RAW) {
      for (const g of gts) {
        if (g.a - g.pre > f0) break;
        if (f0 <= g.b + g.post) { gAt = g; break; }
      }
      if (gAt) {
        // trapezoidal legs: brief accel (~0.8 s), constant cruise, brief
        // brake. A run reads as a run only at settled pace — the smoothstep
        // this replaced swelled to ~1.5× mid-leg and never held a speed,
        // which read subtly wrong even when you couldn't name it.
        const legS = (t, r) => {
          const c = Math.min(Math.max(t, 0), 1);
          const area = c < r ? c * c / (2 * r)
                     : c <= 1 - r ? c - r / 2
                     : 1 - r - (1 - c) * (1 - c) / (2 * r);
          return area / (1 - r);
        };
        const ease = f => {
          if (f < gAt.a)  return legS((f - (gAt.a - gAt.pre)) / gAt.pre,
                                      Math.min(8, gAt.pre / 4) / gAt.pre);
          if (f <= gAt.b) return 1;
          return 1 - legS((f - gAt.b) / gAt.post,
                          Math.min(8, gAt.post / 4) / gAt.post);
        };
        gw = ease(frame);
        if (gw > 0) {
          // synthetic pace: the run legs must read as running, so the
          // locomotion ladder below is fed the blend's own velocity
          const dg = gw - ease(frame - 1);
          gvx = (gAt.x - x) * dg * FPS;
          gvz = (gAt.z - z) * dg * FPS;
          x += (gAt.x - x) * gw;
          z += (gAt.z - z) * gw;
        } else gAt = null;
      }
    }
    // post-action catch-up: an action one-shot pins the feet while the
    // tracked position walks on; afterwards close the gap at a jog rate in
    // the run cycle instead of sliding the pose or teleporting
    const om = Math.hypot(pl.ox, pl.oz);
    if (om > 1e-3) {
      const step = Math.min(om, 2.5 * dt);
      pl.ox -= (pl.ox / om) * step;
      pl.oz -= (pl.oz / om) * step;
    }
    pl.rig.position.set(x + pl.ox, 0, z + pl.oz);

    // EMA the velocity vector, not just speed: raw 10 fps deltas flick the
    // heading every frame, which reads as jitter on stationary players
    const vw = toWorld(p0.vx, p0.vy);
    // a ghost touch runs on its own legs: the tracked velocity belongs to
    // the spot he is NOT at, so the blend's velocity replaces it (zero
    // during the hold — he stands over the ball and plays it)
    if (gAt) { vw.x = gvx; vw.z = gvz; }
    pl.vx += (vw.x - pl.vx) * 0.15;
    pl.vz += (vw.z - pl.vz) * 0.15;
    const sp = Math.hypot(pl.vx, pl.vz);
    pl.ema += (sp - pl.ema) * 0.2;

    // settle phase: glide the thrower onto the spot before the wind-up;
    // without it the whole throw is 3 timeline frames
    if (ev && !inThrow && f0 >= ev.seq - THROW_SETUP) {
      const a = MathUtils.clamp(
        (frame - (ev.seq - THROW_SETUP)) / (THROW_SETUP - THROW_PRE), 0, 1);
      const g = a * a * (3 - 2 * a);
      if (!RAW) pl.rig.position.set(x * (1 - g) + ev.x * g, 0, z * (1 - g) + ev.z * g);
      setClip(pl, 'hold', 1);           // ball-in-hands idle (animated)
      pl.mixer.update(dt * tlRate);
      const target = ev.yaw;
      let d = target - pl.yaw;
      while (d > Math.PI) d -= 2 * Math.PI;
      while (d < -Math.PI) d += 2 * Math.PI;
      pl.yaw += d * Math.min(dt * 6, 1);
      pl.rig.rotation.y = pl.yaw;
      return;
    }

    // carry phase: walk the ball over in hand (hold-ball clips), not with
    // the empty-handed jog
    if (ev && !inThrow) {
      const moving = pl.ema > 0.8;
      setClip(pl, moving ? 'carry' : 'hold', moving
        ? MathUtils.clamp(pl.ema / CLIPS.carry.speed, 0.4, 1.2) : 1);
      const vl2 = Math.hypot(pl.vx, pl.vz) || 1;
      const target = moving ? Math.atan2(pl.vx / vl2, pl.vz / vl2)
                            : ev.yaw;
      let d = target - pl.yaw;
      while (d > Math.PI) d -= 2 * Math.PI;
      while (d < -Math.PI) d += 2 * Math.PI;
      pl.yaw += d * Math.min(dt * 8, 1);
      pl.rig.rotation.y = pl.yaw;
      pl.mixer.update(dt * tlRate);
      return;
    }

    // throw-in: snap the thrower to the touchline spot, drive the clip from
    // the timeline so the release coincides with the ball's first tracked
    // flight frame, then blend back to the tracked position
    if (inThrow) {
      setClipInstant(pl, 'throw');
      pl.action.time = MathUtils.clamp(
        (frame - (ev.seq - THROW_PRE)) / FPS / THROW_SLOW, 0, clipOf.throw.duration - 1e-3);
      pl.mixer.update(0);                     // deterministic — survives scrubbing
      const post = MathUtils.clamp((frame - ev.seq) / THROW_POST, 0, 1);
      const px = ev.x * (1 - post) + x * post;
      const pz = ev.z * (1 - post) + z * post;
      if (!RAW) pl.rig.position.set(px, 0, pz);
      const target = ev.yaw;                 // face the throw
      let d = target - pl.yaw;
      while (d > Math.PI) d -= 2 * Math.PI;
      while (d < -Math.PI) d += 2 * Math.PI;
      pl.yaw += d * Math.min(dt * 8, 1);
      pl.rig.rotation.y = pl.yaw;
      return;
    }

    // event action (pass / shot / clearance / header / first touch / keeper
    // catch): clip driven by the timeline like the throw, so it is
    // scrub-safe and the contact instant lands on the event frame
    const acts = actionsBySlot.get(slot);
    if (acts) {
      let act = null;
      for (const a of acts) {
        if (a.seq - MAX_PRE > f0) break;        // sorted, so this is the cutoff
        if (f0 < a.seq - a.pre || f0 > a.seq + a.post) continue;
        // last match wins (release beats touch), except a challenge outranks
        // whatever it collides with: the tackler's first touch lands in the
        // same window
        if (!act || (a.prio || 0) >= (act.prio || 0)) act = a;
      }
      // a standing clip on a moving player plants the feet while the track
      // keeps translating (frozen-pose glide). Actions at pace should have a
      // walk/sprint variant from event mapping; those without one (headers,
      // chest control, trap-and-turns) keep the run cycle instead. The
      // contact magnet still puts the ball on the boot at the event frame.
      // Keepers always play their clip: a dropped catch or dive is worse
      // than a little slide.
      const gatedPrev = pl.gatedAct;          // last frame's verdict, for the pin's anchor below
      pl.gatedAct = null;
      if (act && !ACTION_CLIPS[act.key].moving
          && !act.key.startsWith('gk') && pl.ema > 2.5) { pl.gatedAct = act; act = null; }
      // the EMA gate above lags: a receiver taking the touch in stride sits
      // under 2.5 m/s smoothed while his track streams on, and the standing
      // trap — one leg planted, one raised, its whole ~1 s — glides with
      // him (verbatim in raw; pin-and-walk-off in normal mode). Distance is
      // the honest gate: once the track has left the window-start spot by
      // more than a stride, a planted-foot touch clip yields to the run
      // cycle. Releases keep their pin — cutting a kick's follow-through
      // mid-swing reads worse than the drift it hides — and travel clips
      // (trap-and-turns) carry their own baked motion.
      if (act && !act.release && !ACTION_CLIPS[act.key].moving
          && !ACTION_CLIPS[act.key].travel && !act.key.startsWith('gk')) {
        const af = act.seq - act.pre - win.start;
        if (af >= 0 && af <= win.end - win.start) {
          const ap = at(af, slot);
          if (!isNaN(ap.x)) {
            const aw = toWorld(ap.x, ap.y);
            if (Math.hypot(x - aw.x, z - aw.z) > 1.2) act = null;
          }
        }
      }
      // a turn clip just finished: fold its rotation into the rig yaw as
      // the pose crossfades back, else the body visibly un-turns and
      // re-turns. Folded also when a NON-turn act follows immediately (a
      // carrier turn flowing straight into the pass) — waiting for an
      // act-free frame would let the pass clip start at the pre-turn yaw.
      if (pl.pendingTurn && (!act || !ACTION_CLIPS[act.key].travel)) {
        pl.yaw += pl.pendingTurn * Math.PI / 180;
        pl.rig.rotation.y = pl.yaw;
        pl.pendingTurn = 0;
      }
      if (act) {
        const spec = ACTION_CLIPS[act.key];
        // a standing clip pins the rig at its window-start position for the
        // whole one-shot: tracked drift under planted feet reads as sliding,
        // even when blended back during the follow-through. The gap to the
        // track is kept as an offset and walked off after the clip, in the
        // run cycle. Anchor falls back to the live position when the anchor
        // frame isn't resident.
        // Walk/sprint variants are a stride, so they ride the live tracked
        // position with no pin or offset; pinning one would freeze a running
        // player mid-kick.
        // Decided once per act, so a pose coming or going mid-clip cannot
        // snap the rig: a posed body shows the data's own feet, not the
        // clip's planted ones, so it rides the track with no pin and no
        // offset. And when the speed gate held the clip off, the pin anchors
        // where the player is as it lets go, not back at the window start
        // the track has long left (half a second of jog: a metre snapped back).
        if (pl.pinAct !== act) {
          pl.pinAct = act;
          pl.pinSkip = !!poseNow && (poseNow.state.get(slot)?.w ?? 0) >= 0.5;
          pl.pinAf = gatedPrev === act ? i0 : act.seq - act.pre - win.start;
        }
        if (!RAW && !spec.moving && !pl.pinSkip) {
          const af = pl.pinAf;
          let ax = x, az = z;
          // ghost touch: the tracked anchor is the spot he is NOT at — pin
          // to the blended position instead (ox/oz then stays 0, so the
          // run-back leg, not the generic walk-off, brings him home)
          if (!gAt && af >= 0 && af <= win.end - win.start) {
            const ap = at(af, slot);
            if (!isNaN(ap.x)) { const aw = toWorld(ap.x, ap.y); ax = aw.x; az = aw.z; }
          }
          // turn clips: after the touch, blend the rig onto the live tracked
          // position so the window ends with no offset to walk off. Synthetic
          // travel along the clip's exit heading overshot the track and the
          // catch-up then walked the player backwards.
          if (spec.travel) {
            const u = MathUtils.clamp((frame - act.seq) / act.post, 0, 1);
            const s = u * u * (3 - 2 * u);
            ax += (x - ax) * s;
            az += (z - az) * s;
            pl.pendingTurn = act.turn ?? spec.exitDeg;   // signed per instance
          }
          pl.rig.position.set(ax, 0, az);
          pl.ox = ax - x; pl.oz = az - z;
        }
        // a downed player is pinned where the tumble landed until the
        // stand-up finishes. Trip clips are `moving` (the fall carries its
        // own travel), but once prone the tracked drift dragged the pose
        // across the turf. Same anchor/offset mechanism as standing clips.
        if (act.standAt && !RAW && frame >= act.seq + act.clipEndF) {
          const af = act.seq + act.clipEndF - win.start;
          let ax = x, az = z;
          if (af >= 0 && af <= win.end - win.start) {
            const ap = at(af, slot);
            if (!isNaN(ap.x)) { const aw = toWorld(ap.x, ap.y); ax = aw.x; az = aw.z; }
          }
          pl.rig.position.set(ax, 0, az);
          pl.ox = ax - x; pl.oz = az - z;
        }
        if (act.standAt && frame >= act.standAt) {
          // stand-up is timeline-driven like every other one-shot, so
          // scrubbing replays it
          setClipInstant(pl, 'getup');
          pl.action.time = MathUtils.clamp(
            (frame - act.standAt) / FPS / GETUP_SLOW, 0,
            clipOf.getup.duration - 1e-3);
        } else {
          setClipInstant(pl, act.key);
          pl.action.time = MathUtils.clamp(
            (frame - (act.seq - act.pre)) / FPS / act.slow, 0, act.dur - 1e-3);
        }
        pl.mixer.update(0);
        // challenge magnet: tackler and victim are independent optical solves
        // that can disagree by metres, so the lunge would land on air. Around
        // the contact frame, pull the tackler along the line to the victim
        // until the gap is TACKLE_REACH — never push apart, never pull across
        // more than 4 m (that is a real gap, not solver disagreement). The
        // offset is stored in ox/oz and walked off afterwards like other pins.
        let atkFX = 0, atkFZ = 0;
        if (act.vSlot !== undefined && !RAW) {
          const vp = players[act.vSlot - 1];
          if (vp && vp.rig.visible) {
            const gx = vp.rig.position.x - pl.rig.position.x;
            const gz = vp.rig.position.z - pl.rig.position.z;
            const g = Math.hypot(gx, gz);
            const adt = Math.abs(frame - act.seq);
            if (g > 1e-3 && g < 4 && adt < 6) { atkFX = gx; atkFZ = gz; }
            const t = 1 - Math.min(adt / 4, 1);
            const w = t * t * (3 - 2 * t);
            if (w > 0 && g > TACKLE_REACH && g < 4) {
              const pull = Math.min((g - TACKLE_REACH) * w, 2.5);
              pl.rig.position.x += (gx / g) * pull;
              pl.rig.position.z += (gz / g) * pull;
              pl.ox = pl.rig.position.x - x;
              pl.oz = pl.rig.position.z - z;
            }
          }
        }
        // A stationary first touch faces where the ball came from. A running
        // reception faces the tracked velocity (the running trap clips are
        // built that way; turning back to the ball then swinging round again
        // reads as a stumble). Half-turn traps are not `moving` — turning out
        // is the clip. Releases always face the outgoing ball direction.
        let fx = act.fx, fz = act.fz;
        // a prone body keeps the yaw it fell with rather than tracking its
        // departing tracked dot
        if (spec.moving && !act.release && Math.hypot(pl.vx, pl.vz) > 0.5
            && !(act.standAt && frame >= act.seq + act.clipEndF)) {
          fx = pl.vx; fz = pl.vz;
        }
        // a tackler faces the man he is challenging, not his own velocity
        if (atkFX || atkFZ) { fx = atkFX; fz = atkFZ; }
        if (fx || fz) {
          const target = Math.atan2(fx, fz);
          let d = target - pl.yaw;
          while (d > Math.PI) d -= 2 * Math.PI;
          while (d < -Math.PI) d += 2 * Math.PI;
          pl.yaw += d * Math.min(dt * 10, 1);
        }
        pl.rig.rotation.y = pl.yaw;
        if (act.release && Math.abs(frame - act.seq) <= 0.8 &&
            performance.now() - (act.pulsedAt || 0) > 900) {
          act.pulsedAt = performance.now();
          const base = baseKey(act.key);      // a sprinting shot is still a shot
          effects.spawnPulse(ball.position.x, ball.position.z,
                             effects.PULSE_COLORS[base] ?? 0xffffff);
          if (base === 'shot' || base === 'highpass')
            effects.startTrail(effects.PULSE_COLORS[base]);
        }
        return;
      }
    }

    const bx = ball.position.x - x, bz = ball.position.z - z;
    const bl = Math.hypot(bx, bz) || 1, vl = Math.hypot(pl.vx, pl.vz) || 1;

    // inside a carry span, locomotion comes from the with-ball clip set
    const cs = carryBySlot.get(slot);
    let carrying = false;
    if (cs) for (const c of cs) {
      if (c.a > f0) break;
      if (f0 <= c.b) { carrying = true; break; }
    }

    // clip tier. Keepers always face the ball and backpedal when movement
    // opposes facing. The with-ball sprint folds back to its ladder tier.
    //
    // The ladder's hysteresis lives in the clip the player is already in, but
    // only locomotion clips are rungs. A just-finished one-shot leaves
    // pl.clipKey holding an action key ('pass_walk', 'chest', 'hold'); the
    // `else` arm below would then hold that frozen pose while he stays above
    // 5.3 m/s. Anything that is not a rung re-enters at the rung for its pace.
    let tier = pl.clipKey === 'dribble' ? 'sprint'
             : RUNGS.has(pl.clipKey) ? pl.clipKey
             : pl.ema > 6.3 ? 'sprint' : pl.ema > 0.9 ? 'jog' : 'idle';
    let tx, tz;
    if (pl.gk) {
      const along = (pl.vx * (bx / bl) + pl.vz * (bz / bl)) / vl;  // +1 toward ball
      // both states carry hysteresis — a single threshold makes keepers
      // pirouette
      pl.retreat = pl.ema >= 0.4 && (pl.retreat ? along < -0.15 : along < -0.35);
      pl.turned = pl.retreat && (pl.turned ? pl.ema > 2.8 : pl.ema > 4.2);
      if (pl.turned) {
        // nobody backpedals at sprint pace — turn, run, face up again later
        tx = pl.vx / vl; tz = pl.vz / vl;
        tier = 'sprint';
      } else {
        tx = bx / bl; tz = bz / bl;                     // eyes on the ball
        tier = pl.ema < 0.4 ? 'idle'
             : pl.retreat ? 'back'
             : (pl.ema > 6.3 ? 'sprint' : 'jog');
      }
    } else {
      // ladder with hysteresis: a tier change needs a real pace change
      if (tier === 'idle')      { if (pl.ema > IDLE_OUT) tier = 'jog'; }
      else if (tier === 'jog')  { if (pl.ema < IDLE_IN) tier = 'idle';
                                  else if (pl.ema > 6.3) tier = 'sprint'; }
      else if (tier === 'throw') { tier = pl.ema > IDLE_OUT ? 'jog' : 'idle'; }
      else                      { if (pl.ema < 5.3) tier = 'jog'; }
      // Facing: continuous blend from ball-facing (stationary) to
      // velocity-facing (moving) — a binary switch visibly snaps players.
      // The blend must finish BEFORE the walk cycle starts (0.9 m/s), or a
      // drifting player watches the ball while sliding sideways under an
      // idle pose. Only a genuinely stationary player watches the ball.
      const mix = MathUtils.clamp((pl.ema - 0.25) / 0.4, 0, 1);
      tx = (bx / bl) * (1 - mix) + (pl.vx / vl) * mix;
      tz = (bz / bl) * (1 - mix) + (pl.vz / vl) * mix;
      // The man ON the ball is the exception: the ball sits at his feet,
      // so "face the ball" degenerates into chasing leash jitter, and his
      // near-zero velocity is noise too — the yaw hunts, which reads as a
      // shuffled half-turn around every touch. A near-stationary carrier
      // simply HOLDS his facing between touches: the touch one-shots steer
      // the body at the touches, where a turn is visually motivated.
      // (Steering him toward the upcoming pass early was tried and read as
      // theatrical — a full square-up, then a full swing back out: two
      // half-turns totalling ~360°.)
      if (pl.ema < 1.5) {
        const mySpans = spansBySlot.get(slot);
        if (mySpans) for (const sp2 of mySpans) {
          if (sp2.a > f0) break;
          if (f0 <= sp2.b + 4) { tx = 0; tz = 0; break; }   // hold facing
        }
      }
    }
    // 'back' is the jog clip at negative rate, so jog<->back flips are a
    // sign change, never a crossfade
    let key = tier === 'back' ? 'jog' : tier;
    // carriers at sprint pace get the dribble-touch cycle (jog is already
    // the with-ball run)
    if (carrying && !pl.gk && key === 'sprint') key = 'dribble';
    const now = performance.now();
    const finalKey = (key !== pl.clipKey && now - pl.switchedAt < 500) ? pl.clipKey : key;
    if (finalKey !== pl.clipKey) pl.switchedAt = now;
    const rate = (tier === 'back' && finalKey === 'jog')
        ? -MathUtils.clamp(pl.ema / CLIPS.jog.speed, 0.3, 0.75)
      : finalKey === 'idle' ? 1
      : finalKey === 'jog' ? MathUtils.clamp(pl.ema / CLIPS.jog.speed, JOG_MIN_RATE, 1.25)
      : MathUtils.clamp(pl.ema / CLIPS.sprint.speed, 0.8, 1.4);
    // exiting a moving one-shot (a sprinting kick's follow-through): fade
    // out fast — the outgoing pose is mid-action, and lingering in the
    // blend reads as the kick being held
    setClip(pl, finalKey, rate,
            ACTION_CLIPS[pl.clipKey]?.moving ? 0.1 : 0.18);
    if (tx || tz) {   // (0,0) = hold facing — a carrier with no known target
      const target = Math.atan2(tx, tz);
      let d = target - pl.yaw;
      while (d > Math.PI) d -= 2 * Math.PI;
      while (d < -Math.PI) d += 2 * Math.PI;
      pl.yaw += d * Math.min(dt * 8, 1);
    }
    pl.rig.rotation.y = pl.yaw;

    pl.mixer.update(dt * tlRate);
  }

  function pullScorer(gg, ctx) {
    const { frame, i0, at } = ctx;
    // Scorer pull: broadcast zoom during a delivery loses outfield players
    // to extrapolation, so the scorer's track can stand 18 m from his own
    // header (67' in 1953632) and the clip plays in empty space. Pull him
    // onto the strike spot around the kick with the same magnet-and-debt
    // mechanism as the tackle pull; being there re-engages the contact
    // magnet, which puts the ball on the forehead/boot at the strike.
    // Timeline-driven late run: he stays on his tracked spot until a
    // 5.5 m/s run is just enough to arrive in time, then runs in — the
    // synthetic velocity feeds the locomotion ladder so the legs run,
    // arriving a boot's reach short at the kick; the ox/oz debt jogs off
    // afterwards. Capped at ~22 m: a scorer stranded farther than any real
    // run could recover stays where his track says.
    if (gg && gg.slot !== undefined && frame <= gg.kick + 8) {
      const sp = players[gg.slot - 1];
      const tp = at(i0, gg.slot);
      if (sp && sp.rig.visible && !isNaN(tp.x)) {
        const tw = toWorld(tp.x, tp.y);
        const gx = gg.x0 - tw.x, gz = gg.z0 - tw.z;
        const gp = Math.hypot(gx, gz);
        if (gp > 0.55 && gp <= 22) {
          const tLeft = Math.max((gg.kick - frame) / FPS, 0);
          const closeTo = Math.min(gp, Math.max(tLeft * 5.5, 0.45));
          sp.rig.position.x = gg.x0 - (gx / gp) * closeTo;
          sp.rig.position.z = gg.z0 - (gz / gp) * closeTo;
          sp.ox = sp.rig.position.x - tw.x;
          sp.oz = sp.rig.position.z - tw.z;
          if (closeTo < gp - 0.05 && frame < gg.kick) {
            sp.vx = (gx / gp) * 5.5; sp.vz = (gz / gp) * 5.5;
            sp.ema = 5.5;              // ladder picks the run cycle, facing follows
          }
        }
      }
    }
  }

  return { animatePlayer, pullScorer };
}
