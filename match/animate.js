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
import { viewNow } from './time.js';
import { CLIPS, ACTION_CLIPS, RUNGS, SLOW, IDLE_OUT, IDLE_IN, WALK_START, WALK_OUT, WALK_IN, JOG_MIN_RATE, GETUP_SLOW,
         TACKLE_REACH, baseKey } from './clips.js';

const TURN_MIN = 35;      // deg of facing error that starts a standing turn
const TURN_FOLD = 0.18;   // s, the crossfade out of a turn clip, over which its yaw folds into the rig

// createAnimator(deps) -> { animatePlayer(pl, ctx), pullScorer(gg, ctx) }
//   ctx, built once per rendered frame: { dt, tlRate, frame, f0, i0, i1, k,
//   win, at, RAW, poseNow } (see the render loop)
export function createAnimator({ players, showPlayer, hidePlayer, setClip, setClipInstant, setBlend,
                                 clipOf, FPS, NSLOTS, toWorld,
                                 throwsBySlot, actionsBySlot, ghostBySlot, carryBySlot, holdBySlot, spansBySlot,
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
      if (!ev || RAW) { hidePlayer(pl); return; }   // raw: no data, no man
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
        setBlend(pl, null, 0);          // (no walk neighbour frozen under the hold)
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
    // In match time (dt x tlRate), like the track and the gait: the gap
    // closes at 2.5 m/s of match whatever the playback speed, and holds
    // while paused. (cvx, cvz) is the catch-up's own velocity, for the pace
    const om = Math.hypot(pl.ox, pl.oz);
    const mdt = dt * Math.abs(tlRate);
    pl.cvx = 0; pl.cvz = 0;
    if (RAW) pl.ox = pl.oz = 0;                 // raw: no debt left over from the reenactment
    else if (om > 1e-3 && mdt > 1e-4) {
      const step = Math.min(om, 2.5 * mdt);
      pl.ox -= (pl.ox / om) * step;
      pl.oz -= (pl.oz / om) * step;
      pl.cvx = -(pl.ox / om) * step / mdt; pl.cvz = -(pl.oz / om) * step / mdt;
    }
    pl.rig.position.set(x + pl.ox, 0, z + pl.oz);

    // EMA the velocity vector, not just speed: raw 10 fps deltas flick the
    // heading every frame, which reads as jitter on stationary players
    const vw = toWorld(p0.vx, p0.vy);
    // a ghost touch runs on its own legs: the tracked velocity belongs to
    // the spot he is NOT at, so the blend's velocity replaces it (zero
    // during the hold — he stands over the ball and plays it)
    if (gAt) { vw.x = gvx; vw.z = gvz; }
    // a tracked jump (a cut in the timeline, a re-identification) is not a
    // sprint: nobody moves at 12 m/s, so heading and pace hold through the
    // spike instead of swinging him round and flashing the sprint cycle
    const spRaw = Math.hypot(vw.x, vw.z);
    const spike = spRaw > 12;
    if (!spike) {
      pl.vx += (vw.x - pl.vx) * 0.15;
      pl.vz += (vw.z - pl.vz) * 0.15;
    }
    // the pace from the speed itself, not the smoothed vector's length: a
    // turn's opposing velocities cancel in the vector, and the walk cycle
    // then stopped dead mid-turn while the track went on
    pl.ema += ((spike ? pl.ema : spRaw) - pl.ema) * 0.2;
    // the body's actual pace: the track's velocity plus the walk-off of a
    // one-shot's pin (the catch-up above), as vectors, so a catch-up
    // against the track's heading slows the feet as it slows the body.
    // The ladder and the gait both follow it, so a man closing a pinned
    // kick's gap jogs it closed instead of sliding on walking feet
    const bodyRaw = Math.hypot(vw.x + pl.cvx, vw.z + pl.cvz);
    pl.pace += ((spike ? pl.pace : bodyRaw) - pl.pace) * 0.2;
    const pace = pl.pace;

    // settle phase: glide the thrower onto the spot before the wind-up;
    // without it the whole throw is 3 timeline frames
    if (ev && !inThrow && f0 >= ev.seq - THROW_SETUP) {
      const a = MathUtils.clamp(
        (frame - (ev.seq - THROW_SETUP)) / (THROW_SETUP - THROW_PRE), 0, 1);
      const g = a * a * (3 - 2 * a);
      if (!RAW) pl.rig.position.set(x * (1 - g) + ev.x * g, 0, z * (1 - g) + ev.z * g);
      setBlend(pl, null, 0);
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
      setBlend(pl, null, 0);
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
      // Into the ladder the fold is gradual, over the crossfade (foldLeft,
      // as the idle turns): the mined ball turns carry the rotation in the
      // clip, and a one-frame fold under the clamped end pose swung the
      // body past the turn by its whole angle and back during the fade.
      if (pl.pendingTurn && (!act || !ACTION_CLIPS[act.key].travel)) {
        const fold = pl.pendingTurn * Math.PI / 180;
        if (act) { pl.yaw += fold; pl.rig.rotation.y = pl.yaw; }
        else { pl.foldLeft = fold; pl.foldRate = fold / TURN_FOLD; }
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
          setClipInstant(pl, act.getupKey);
          pl.action.time = MathUtils.clamp(
            (frame - act.standAt) / FPS / act.getupSlow, 0,
            clipOf[act.getupKey].duration - 1e-3);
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
            viewNow() - (act.pulsedAt || 0) > 900) {
          act.pulsedAt = viewNow();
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

    // a keeper with the ball in his hands (events.js holdBySlot: from the
    // catch to the release): the hold-ball idle, or the hold-ball carry
    // when he moves, facing the way he goes — never the empty-handed
    // ladder. The catch and release one-shots run before this and win.
    const hs = pl.gk && holdBySlot.get(slot);
    if (hs) for (const h of hs) {
      if (h.a > f0) break;
      if (f0 > h.b) continue;
      const moving = pl.ema > 0.8;
      setBlend(pl, null, 0);
      setClip(pl, moving ? 'carry' : 'hold', moving
        ? MathUtils.clamp(pl.ema / CLIPS.carry.speed, 0.4, 1.2) : 1);
      setBlend(pl, null, 0);
      if (moving) {
        const vl2 = Math.hypot(pl.vx, pl.vz) || 1;
        let d = Math.atan2(pl.vx / vl2, pl.vz / vl2) - pl.yaw;
        while (d > Math.PI) d -= 2 * Math.PI;
        while (d < -Math.PI) d += 2 * Math.PI;
        pl.yaw += d * Math.min(dt * 6, 1);
        pl.rig.rotation.y = pl.yaw;
      }
      pl.mixer.update(dt * tlRate);
      return;
    }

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
    // the slow rung: the mined walk when the asset has it, else the jog
    // clip played slowly (clips.js)
    const hasWalk = !!clipOf.walk;
    const slow = hasWalk ? 'walk' : 'jog';
    const idleOut = hasWalk ? WALK_START : IDLE_OUT;
    let tier = pl.clipKey === 'dribble' ? 'sprint'
             : pl.clipKey === 'carryjog' ? 'jog'
             : pl.clipKey?.startsWith('side_') ? slow
             : RUNGS.has(pl.clipKey) ? pl.clipKey
             : pace > 6.3 ? 'sprint' : pace > WALK_OUT ? 'jog' : pace > 0.9 ? slow : 'idle';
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
        tier = pace < 0.4 ? 'idle'
             : pl.retreat ? 'back'
             : (pace > 6.3 ? 'sprint' : pace > WALK_OUT ? 'jog' : slow);
      }
    } else {
      // ladder with hysteresis: a tier change needs a real pace change
      if (tier === 'idle')      { if (pace > idleOut) tier = slow; }
      else if (tier === 'walk') { if (pace < IDLE_IN) tier = 'idle';
                                  else if (pace > WALK_OUT) tier = 'jog'; }
      else if (tier === 'jog')  { if (pace < IDLE_IN) tier = 'idle';
                                  else if (hasWalk && pace < WALK_IN) tier = 'walk';
                                  else if (pace > 6.3) tier = 'sprint'; }
      // (off the backpedal the jog is reachable too: a retreat that speeds
      // up turns and jogs, instead of backpedalling at 5 m/s on 2 m/s feet)
      else if (tier === 'throw' || tier === 'back') { tier = pace > WALK_OUT ? 'jog' : pace > idleOut ? slow : 'idle'; }
      else                      { if (pace < 5.3) tier = 'jog'; }
      // Facing: continuous blend from ball-facing (stationary) to
      // velocity-facing (moving) — a binary switch visibly snaps players.
      // The blend must finish BEFORE the walk cycle starts, or a drifting
      // player watches the ball while sliding sideways under an idle pose.
      // A stationary player watches the ball, and so does a man retreating
      // from it at a walk: he backs off facing the ball, and the sector
      // blend below makes that the backpedal or a sidestep (SkillCorner's
      // poses, 1996435's first five minutes: of players at 0.5-2.6 m/s
      // heading straight away from the ball about half backpedal and a
      // quarter sidestep, whatever the distance; heading toward it, nine in
      // ten face their heading). Hysteresis on the heading, and only below
      // the jog: at a jog he turns and runs.
      const along = (pl.vx * bx + pl.vz * bz) / (vl * bl);   // +1 toward the ball
      pl.retreat = hasWalk && !!clipOf.back && tier !== 'jog' && tier !== 'sprint' && pl.ema >= 0.4
        && (pl.retreat ? along < -0.2 : along < -0.5);
      const mix = pl.retreat ? 0
                : hasWalk ? MathUtils.clamp((pace - 0.2) / 0.3, 0, 1)
                          : MathUtils.clamp((pace - 0.25) / 0.4, 0, 1);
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
    // 'back' is the mined backpedal when the asset has it; else the jog
    // clip at negative rate, so jog<->back flips are a sign change, never a
    // crossfade
    let key = tier === 'back' && !clipOf.back ? 'jog' : tier;
    // the slow tier by travel direction: where the body goes against where
    // it faces picks the walk, a sidestep or the backpedal (all mined, so
    // only with the asset). The sectors carry hysteresis, 10 deg each way
    // of 60 and 120, so a heading wobbling on a boundary does not flicker.
    // Outfielders face their heading above 0.5 m/s unless retreating from
    // the ball, so this catches a retreat, the lag of a turn and the man
    // on the ball holding his facing; keepers
    // face the ball throughout, so it is their whole slow tier (their
    // retreat picks 'back' above; a retreat that is really across goes
    // to a sidestep here).
    let blendKey = null, blendShare = 0;
    if ((key === 'walk' || key === 'back') && clipOf.side_l) {
      let d = Math.atan2(pl.vx, pl.vz) - pl.yaw;
      while (d > Math.PI) d -= 2 * Math.PI;
      while (d < -Math.PI) d += 2 * Math.PI;
      const a = Math.abs(d) * 180 / Math.PI, was = pl.dir;
      const lo = was === 'side' ? 50 : 70, hi = was === 'back' ? 110 : 130;
      pl.dir = a < lo ? 'walk' : a < hi || !clipOf.back ? 'side' : 'back';
      const sideKey = d > 0 ? 'side_l' : 'side_r';
      key = pl.dir === 'side' ? sideKey : pl.dir;
      // and the neighbour blended under the main, its share of the result
      // growing with the angle: a walk 20..60 deg off takes a sidestep
      // share up to a half at the boundary, a sidestep 60..100 off keeps a
      // fading walk share, and the same around 120 between the sidestep
      // and the backpedal. The feet agree because both clips run off the
      // one gait clock (below). Angled travel then reads as a step that
      // is partly across, not a walk sliding sideways.
      const fSide = MathUtils.clamp((a - 20) / 80, 0, 1);      // 0 at 20, 1/2 at 60, 1 at 100
      const fBack = MathUtils.clamp((a - 100) / 40, 0, 1);     // 0 at 100, 1/2 at 120, 1 at 140
      if (pl.dir === 'walk') { blendKey = sideKey; blendShare = Math.min(fSide, 0.5); }
      else if (pl.dir === 'side') {
        if (a < 100) { blendKey = 'walk'; blendShare = Math.min(1 - fSide, 0.5); }
        else if (clipOf.back) { blendKey = 'back'; blendShare = Math.min(fBack, 0.5); }
      } else { blendKey = sideKey; blendShare = Math.min(1 - fBack, 0.5); }
    } else pl.dir = null;
    // carriers at sprint pace get the dribble-touch cycle
    if (carrying && !pl.gk && key === 'sprint') key = 'dribble';
    // (and the GRF with-ball jog when the plain jog is the mined run)
    else if (carrying && !pl.gk && key === 'jog' && clipOf.jog.mined && clipOf.carryjog) key = 'carryjog';
    // standing turns, from the data (mined.js turn_<deg>_<l|r>): a
    // stationary outfielder whose facing is more than a step off turns
    // with a real turn's footwork, the yaw baked into the clip, the rig
    // held. When the clip ends, or something else takes the body, the yaw
    // it turned through is folded into the rig over the crossfade (linear,
    // as the fade is), so the body never snaps. Without the mined turns the
    // idle stance pivots, as before.
    let turning = false;
    if (!pl.gk && clipOf.turn_45_l) {
      const it = pl.idleTurn;
      if (it) {
        const playing = pl.clipKey === it.key;
        if (playing) it.started = true;
        const u = playing ? MathUtils.clamp(pl.action.time / it.dur, 0, 1) : 0;
        if (key !== 'idle' || (it.started && !playing) || u >= 0.995) {
          const fold = it.deg * (it.started && !playing ? 0 : u) * Math.PI / 180;
          pl.foldLeft = fold; pl.foldRate = fold / TURN_FOLD;
          pl.idleTurn = null;
          pl.switchedAt = -Infinity;   // a turn cut short: the lock must not hold its clip over the fold
        } else { key = it.key; turning = true; }
      } else if (key === 'idle' && pl.clipKey === 'idle' && !pl.foldLeft && (tx || tz)) {
        let d = Math.atan2(tx, tz) - pl.yaw;
        while (d > Math.PI) d -= 2 * Math.PI;
        while (d < -Math.PI) d += 2 * Math.PI;
        const deg = Math.abs(d) * 180 / Math.PI;
        if (deg > TURN_MIN) {
          const bin = deg < 67.5 ? 45 : deg < 112.5 ? 90 : deg < 157.5 ? 135 : 180;
          const k = `turn_${bin}_${d > 0 ? 'l' : 'r'}`;     // left = yaw increasing
          if (clipOf[k]) {
            pl.idleTurn = { key: k, dur: clipOf[k].duration, deg: d > 0 ? bin : -bin, started: false };
            key = k; turning = true;
          }
        }
      }
    }
    // the switch lock: a rung holds half a second of MATCH time after a
    // change, so the ladder cannot flap. In timeline frames, not wall
    // clock: at 4x a wall-clock lock held idle for two seconds of match
    // while the track ran off at 4 m/s (the 1886347 sweep)
    const finalKey = (key !== pl.clipKey && Math.abs(frame - pl.switchedAt) < 5) ? pl.clipKey : key;
    if (finalKey !== pl.clipKey) pl.switchedAt = frame;
    const rate = (tier === 'back' && finalKey === 'jog')
        ? -MathUtils.clamp(pace / CLIPS.jog.speed, 0.3, 0.75)
      : finalKey === 'idle' || finalKey.startsWith('turn_') ? 1
      : SLOW.has(finalKey) ? MathUtils.clamp(pace / CLIPS[finalKey].speed, 0.35, Math.max(1.65, WALK_OUT / CLIPS[finalKey].speed))   // the stride reaches the jog threshold on every slow clip
      : finalKey === 'jog' || finalKey === 'carryjog' ? MathUtils.clamp(pace / CLIPS[finalKey].speed, JOG_MIN_RATE, 1.5)
      : MathUtils.clamp(pace / (CLIPS[finalKey]?.speed || CLIPS.sprint.speed), 0.8, 1.4);
    // exiting a moving one-shot (a sprinting kick's follow-through): fade
    // out fast — the outgoing pose is mid-action, and lingering in the
    // blend reads as the kick being held
    setClip(pl, finalKey, rate,
            ACTION_CLIPS[pl.clipKey]?.moving ? 0.1 : 0.18);
    // the slow tier's gait clock, in walk cycles: the main clip and the
    // blended neighbour both take their time from it, so their feet agree.
    // A sidestep cycle (step out, close) is one walking step, so it runs
    // twice per walk cycle, its closed stance on the walk's feet passing;
    // the backpedal is a two-step cycle like the walk. The clock advances
    // at the main clip's rate in its own cycles.
    if (SLOW.has(finalKey) && clipOf.side_l) {
      const main = clipOf[finalKey];
      const cps = finalKey.startsWith('side_') ? rate / (2 * main.duration) : rate / main.duration;
      pl.gait = ((((pl.gait || 0) + dt * tlRate * cps) % 1) + 1) % 1;   // (a rewind runs the clock back)
      const phase = k => k.startsWith('side_') ? (2 * pl.gait + 0.5) % 1 : pl.gait;
      pl.action.timeScale = 0;
      pl.action.time = phase(finalKey) * main.duration;
      pl.slowTs = rate;   // the clock's rate for the main, for its fade-out (players.js setClip)
      // the switch lock may hold the main a moment behind the sector
      // pick: the neighbour is then the pick itself
      if (blendKey === finalKey) blendKey = key !== finalKey ? key : null;
      setBlend(pl, blendKey, blendShare);
      if (pl.blend) {
        const bd = clipOf[pl.blend.key].duration;
        pl.blend.action.time = phase(pl.blend.key) * bd;
        pl.blendTs = (pl.blend.key.startsWith('side_') ? 2 : 1) * cps * bd;
      }
    } else setBlend(pl, null, 0);
    if (pl.foldLeft) {
      // the turn clip's yaw into the rig, at the fade's pace
      const step = Math.sign(pl.foldLeft) * Math.min(Math.abs(pl.foldLeft), Math.abs(pl.foldRate) * dt * Math.abs(tlRate));
      pl.yaw += step; pl.foldLeft -= step;
      if (Math.abs(pl.foldLeft) < 1e-4) pl.foldLeft = 0;
    } else if ((tx || tz) && !turning) {   // (0,0) = hold facing — a carrier with no known target
      const target = Math.atan2(tx, tz);
      let d = target - pl.yaw;
      while (d > Math.PI) d -= 2 * Math.PI;
      while (d < -Math.PI) d += 2 * Math.PI;
      // a standing outfielder with the turn clips eases only lazily, so a
      // facing error can build to a turn's worth and the feet turn him;
      // the quick ease is for the pivot-in-place the clips do not cover
      const lazy = finalKey === 'idle' && !pl.gk && clipOf.turn_45_l;
      pl.yaw += d * Math.min(dt * (lazy ? 1.5 : 8), 1);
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
            sp.ema = 5.5; sp.pace = 5.5;   // ladder picks the run cycle, facing follows
          }
        }
      }
    }
  }

  return { animatePlayer, pullScorer };
}
