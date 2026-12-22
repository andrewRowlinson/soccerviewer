// The text and controls over the picture, and the playhead they drive: the
// team pills with the score (and the kit swatches on them), play/pause,
// speed, the scrub bar, the ‹ › steps, the moments menu, the raw / names /
// camera switches and the C overlay, the name chip of the man on the ball,
// the clock, the ⏩ cut badge, the help overlay and the hover tooltip.
//
// Each frame the render loop asks where the playhead is (advance) and tells
// the HUD what to show (chip, clock, showScore, cut). The kits in use live
// here because the swatches change them; everything that dresses a player
// reads ui.kits.
import { Vector3 } from 'three';
import { viewNow } from './time.js';
import { normHex, inkOn, ringOf, numberInk, computeKits } from './kits.js';

// createUI({ match, roster, N, FPS, params, teamTag, dlog }) -> ui
//   params: the page's URL options; teamTag: team name -> the tag shown
export function createUI({ match, roster, N, FPS, params, teamTag, dlog }) {
  // ---- the kits in use ----
  // { 1: { shirt, gk }, 2: { shirt, gk } } by team id (kits.js picks the
  // keeper strips); ?home= / ?away= and the HUD swatches override
  let kits = computeKits(
    normHex(params.get('home')) || normHex(match.home_kit) || '#204080',
    normHex(params.get('away')) || normHex(match.away_kit) || '#ffffff');

  // ---- team pills + score ----
  // Painted immediately from the feed's colours to avoid a flash of plain
  // text during boot; bindPlayers() re-paints from `kits` with the swatches.
  const teamsEl = document.getElementById('teams');
  let scoreEl = null, pills = [];
  function paintTeams(homeShirt, homeInk, awayShirt, awayInk, onPick) {
    const pill = (name, bg, ink, team) => {
      const el = document.createElement('span');
      el.className = 'tm';
      el.style.background = bg; el.style.color = ink;
      el.style.setProperty('--ring', ringOf(ink));
      el.textContent = name;
      if (onPick) {
        const inp = document.createElement('input');
        inp.type = 'color'; inp.value = bg;
        inp.title = `recolour the ${team === 1 ? 'home' : 'away'} kit`;
        inp.oninput = () => onPick(team, inp.value);
        el.append(inp);
      }
      return el;
    };
    pills = [{ tag: teamTag(match.home_name), shirt: homeShirt, ink: homeInk },
             { tag: teamTag(match.away_name), shirt: awayShirt, ink: awayInk }];
    scoreEl = document.createElement('span');
    scoreEl.className = 'sc';
    const tail = document.createElement('span');
    tail.className = 'k';
    tail.textContent = ` \u00b7 ${match.provider}`;
    teamsEl.replaceChildren(
      pill(teamTag(match.home_name), homeShirt, homeInk, 1), scoreEl,
      pill(teamTag(match.away_name), awayShirt, awayInk, 2), tail);
  }
  // normHex, not the raw feed value: these land in style.background, which
  // accepts url(), so an unvalidated jersey_color from an untrusted
  // match.json would be an outbound request as soon as the HUD paints.
  paintTeams(normHex(match.home_kit) || '#204080', normHex(match.home_number) || '#ffffff',
             normHex(match.away_kit) || '#ffffff', normHex(match.away_number) || '#000000');

  // The score as it stood at `seq`, not the final result, which would give
  // away every goal before it happens. scoreSteps ([{seq, h, a}], from
  // moments.js) arrives once the events are read; 0-0 until then.
  let scoreSteps = [];
  let lastScoreSeq = -1;
  function showScore(seq, force) {
    if (!scoreEl) return;
    if (seq === lastScoreSeq && !force) return;
    lastScoreSeq = seq;
    // 0-0 until the events are parsed, never the final score
    let h = 0, a = 0;
    for (const st of scoreSteps) { if (st.seq > seq) break; h = st.h; a = st.a; }
    scoreEl.textContent = `${h}\u2013${a}`;
  }
  showScore(-1, true);

  // ---- the switches ----
  // raw mode (checkbox, or ?raw=1): tracked data verbatim. Clips still play,
  // but all reconstruction position edits are off (ball leash / strike pull /
  // throw glue, feet pinning, thrower snap-to-spot). Untracked throwers are
  // still reconstructed — raw has no data there.
  let raw = params.has('raw');
  let cam = false;
  const camBox = document.getElementById('cam');
  camBox.onchange = () => { cam = camBox.checked; };
  const rawBox = document.getElementById('raw');
  rawBox.checked = raw;
  rawBox.onchange = () => {
    raw = rawBox.checked;
    dlog('[raw]', raw ? 'reconstruction position edits disabled' : 'reconstruction back on');
  };
  let names = false;
  const namesBox = document.getElementById('names');
  namesBox.onchange = () => { names = namesBox.checked; };
  // the icons over the heads saying what the data gives for each player
  // (markers.js): on unless ?markers=0
  const markersBox = document.getElementById('markers');
  let markers = params.get('markers') !== '0';
  markersBox.checked = markers;
  markersBox.onchange = () => { markers = markersBox.checked; };
  // 'clips' debug overlay (press C): live clip key + playback rate + smoothed
  // pace above every head — naming WHICH animation is acting up beats guessing
  // from the pose. Sprite canvases redraw only when their text changes.
  let clips = false;
  // A control the pointer clicked keeps keyboard focus (a view button, a
  // checkbox, the scrub slider), and the browser would hand it the next key:
  // space pressed the 🚁 button again and swapped ends instead of playing.
  // So the single keys go to the viewer unless a menu or a text field has
  // focus, where they type; anything else is dropped from focus first.
  const typing = el => !!el && (el.tagName === 'SELECT' || el.tagName === 'TEXTAREA'
    || (el.tagName === 'INPUT' && !/^(checkbox|radio|range|button|submit)$/.test(el.type)));
  addEventListener('keydown', e => {
    if (e.key.toLowerCase() === 'c' && !e.metaKey && !e.ctrlKey && !e.altKey && !typing(e.target))
      clips = !clips;
  });

  // ---- the playhead ----
  let frame = 0, playing = false, speed = 1;
  let justSought = false;   // frame was set by scrub/jump, not playback
  const playBtn = document.getElementById('play');
  const scrub = document.getElementById('scrub');
  scrub.max = N - 1;
  const togglePlay = () => { playing = !playing; playBtn.textContent = playing ? '❚❚' : '▶'; };
  const setPlaying = on => { if (on !== playing) togglePlay(); };
  playBtn.onclick = togglePlay;
  // spacebar = play/pause, unless a menu or a text field has focus
  window.addEventListener('keydown', e => {
    if (e.code !== 'Space' || typing(e.target)) return;
    e.preventDefault();
    if (e.target !== document.body) e.target.blur?.();   // not the focused button's press
    togglePlay();
  });
  document.getElementById('speed').onchange = e => speed = parseFloat(e.target.value);
  scrub.oninput = e => { frame = parseInt(e.target.value); justSought = true; };
  // ← → and the ‹ › buttons drive the timeline: a tap steps to the previous /
  // next whole frame, a hold (past a tap's length) runs it backwards or
  // forwards at the playback speed and stops on release. Play is paused first,
  // so the two never fight; the moments and speed menus keep their own arrows.
  const TAP_MS = 200;
  let held = null;                    // { dir, at, ran } while an arrow or button is down
  const stepTo = f => {
    frame = Math.min(Math.max(f, 0), N - 1);
    scrub.value = Math.floor(frame);
  };
  const press = dir => {
    if (playing) togglePlay();
    held = { dir, at: performance.now(), ran: false };
  };
  const release = () => {
    if (!held) return;
    if (!held.ran) {                  // a tap: one whole frame, snapped like a seek
      stepTo(held.dir > 0 ? Math.floor(frame) + 1 : Math.ceil(frame) - 1);
      justSought = true;
    }
    held = null;
  };
  window.addEventListener('keydown', e => {
    const dir = e.key === 'ArrowRight' ? 1 : e.key === 'ArrowLeft' ? -1 : 0;
    if (!dir || e.repeat || e.metaKey || e.ctrlKey || e.altKey) return;
    if (e.target?.tagName === 'SELECT') return;
    e.preventDefault();
    press(dir);
  });
  window.addEventListener('keyup', e => {
    if (e.key === 'ArrowLeft' || e.key === 'ArrowRight') release();
  });
  addEventListener('blur', () => { held = null; });   // released outside the window
  // the buttons: pointerdown is prevented so they never take focus (the
  // spacebar stays play/pause) and the pointer is captured so a release off
  // the button still counts
  for (const [id, dir] of [['back', -1], ['fwd', 1]]) {
    const b = document.getElementById(id);
    b.addEventListener('pointerdown', e => {
      e.preventDefault();
      try { b.setPointerCapture(e.pointerId); } catch {}
      press(dir);
    });
    b.addEventListener('pointerup', release);
    b.addEventListener('pointercancel', () => { held = null; });
  }

  // ---- the moments menu ----
  const jumpSel = document.getElementById('jump');
  let pendingCenter = null;   // frame at which to glide the camera onto the play
  // to a moment: ~2.5 s of build-up by default; set pieces carry a longer
  // pre-roll (pre) so the setup is visible. A jump implies play
  function goTo({ seq, pre }, { play = true } = {}) {
    frame = Math.max(0, seq - (pre || 25));
    scrub.value = Math.floor(frame);
    justSought = true;
    pendingCenter = Math.floor(frame);
    setPlaying(play);
  }
  jumpSel.onchange = () => {
    const s = parseInt(jumpSel.value);
    if (!isNaN(s)) {
      goTo({ seq: s, pre: parseInt(jumpSel.selectedOptions[0]?.dataset.pre) });
    }
    jumpSel.value = '';                     // so the same moment can be re-picked
    jumpSel.blur();                         // give spacebar back to play/pause
  };
  // the entries, from moments.js: { goal, shot, corner, fk }, each [{seq, label, pre?}]
  function fillMoments(moments) {
    for (const [key, title] of [['goal', 'Goals'], ['shot', 'Shots'],
                                ['corner', 'Corners'],
                                ['fk', 'Free kicks \u00b7 \u2605 delivered deep']]) {
      if (!moments[key].length) continue;
      const og = document.createElement('optgroup');
      og.label = title;
      for (const m of moments[key]) {
        const o = document.createElement('option');
        o.value = m.seq; o.textContent = m.label;
        if (m.pre) o.dataset.pre = m.pre;
        og.appendChild(o);
      }
      jumpSel.appendChild(og);
    }
    jumpSel.hidden = jumpSel.children.length <= 1;
  }

  // ---- chip, clock, cut badge ----
  const chipEl = document.getElementById('chip');
  let chipSlot = 0;
  const clockEl = document.getElementById('clock');
  const cutEl = document.getElementById('cut');
  let cutBadgeUntil = 0;

  // ---- home and help ----
  // the app root, not the origin root: on a project Pages site '/' is the
  // user's github.io root, not this app
  document.getElementById('homeBtn').onclick = () =>
    location.href = new URL('..', location.href).href;
  const helpEl = document.getElementById('help');
  document.getElementById('helpBtn').onclick = () => helpEl.classList.add('on');
  helpEl.onclick = e => { if (e.target === helpEl) helpEl.classList.remove('on'); };
  addEventListener('keydown', e => {
    if (e.key === 'Escape') helpEl.classList.remove('on');
    if (e.key === '?') helpEl.classList.toggle('on');
  });

  return {
    get kits() { return kits; },
    get raw() { return raw; },
    get cam() { return cam; },
    get names() { return names; },
    get markers() { return markers; },
    get clips() { return clips; },
    get frame() { return frame; },
    get playing() { return playing; },
    get speed() { return speed; },
    // what the HUD says now, for the text drawn into a recorded clip
    get hud() {
      return { teams: pills, score: scoreEl.textContent, clock: clockEl.textContent.split(' ')[0],
               chip: chipSlot ? { text: chipEl.textContent, colour: chipEl.style.borderLeftColor } : null };
    },
    setPlaying, goTo,
    // where the playhead will be dt from now, if it plays on
    peek(dt) { return playing ? Math.min(frame + dt * FPS * speed, N - 1) : frame; },
    set scoreSteps(steps) { scoreSteps = steps; },
    showScore,
    fillMoments,

    // once per rendered frame, before anything reads the playhead: play
    // moves it at the chosen speed, a held arrow runs it the arrow's way.
    // Returns the frame this picture shows and tlRate, the rate the looping
    // clips run at: forwards in play, backwards under a held rewind (a
    // negative step runs a cycle back), still when it is still. The
    // one-shots are set from the timeline and need no rate.
    advance(dt) {
      if (playing) {
        frame = Math.min(frame + dt * FPS * speed, N - 1);
        scrub.value = Math.floor(frame);
      } else if (held && performance.now() - held.at > TAP_MS) {
        held.ran = true;                // a hold: run the timeline the arrow's way
        stepTo(frame + held.dir * dt * FPS * speed);
      }
      const tlRate = playing ? speed : held?.ran ? held.dir * speed : 0;
      return { frame, tlRate };
    },
    // was the frame set by a scrub, a step or a moments jump since the last
    // picture? Read once per picture: it clears on reading.
    sought() { const s = justSought; justSought = false; return s; },
    // a moments jump recenters the camera once the jump frame renders:
    // true on that picture, once
    centerDue(f0) {
      if (pendingCenter !== null && f0 >= pendingCenter) { pendingCenter = null; return true; }
      return false;
    },

    // the name chip: the possession span whose player is on screen, or null
    // (keyed to the span rather than the frame so the 10 fps possession flap
    // cannot strobe the CSS fade)
    chip(span) {
      if (span) {
        if (chipSlot !== span.slot) {
          chipSlot = span.slot;
          const rp = roster[span.slot - 1];
          chipEl.textContent =
            `${rp.number != null ? '#' + rp.number + '  ' : ''}${rp.name ?? ''}`;
          chipEl.style.borderLeftColor = kits[rp.team_id]?.[rp.gk ? 'gk' : 'shirt'] ?? '#fff';
          chipEl.classList.add('on');
        }
      } else if (chipSlot) { chipSlot = 0; chipEl.classList.remove('on'); }
    },
    // The feed clock is per-period anchored: P1 stoppage runs past 45:00, then
    // P2 restarts at exactly 45:00; extra time anchors at 90:00 / 105:00. Show
    // overruns broadcast-style (45+5:23), and re-anchor defensively in case a
    // feed restarts periods at zero.
    clock(per, clockS) {
      const P_START = [0, 0, 2700, 5400, 6300], P_END = [0, 2700, 5400, 6300, 7200];
      let s = clockS;
      if (s < (P_START[per] ?? 0)) s += P_START[per];
      const over = s - (P_END[per] ?? Infinity);
      clockEl.textContent = (over >= 0
        ? `${P_END[per] / 60}+${Math.floor(over / 60)}:${String(Math.floor(over % 60)).padStart(2, '0')}`
        : `${String(Math.floor(s / 60)).padStart(2, '0')}:${String(Math.floor(s % 60)).padStart(2, '0')}`)
        + `  (P${per})`;
    },
    // the ⏩ badge: lit for 1.2 s from a cut (a seek crosses frames too, but
    // nothing was skipped, so it passes false)
    cut(justCut) {
      if (justCut) cutBadgeUntil = viewNow() + 1200;
      cutEl.style.opacity = viewNow() < cutBadgeUntil ? 1 : 0;
    },

    // once the players exist: the kit swatches (clicking a team name opens
    // the colour input sitting invisibly on top of it; each side is set
    // independently, applyKits re-dresses the players from ui.kits) and the
    // hover tooltip
    bindPlayers({ players, camera, canvas, applyKits }) {
      const renderTeams = () => paintTeams(
        kits[1].shirt, numberInk(match, 1, kits[1].shirt),
        kits[2].shirt, numberInk(match, 2, kits[2].shirt),
        (team, value) => {
          kits = computeKits(team === 1 ? value : kits[1].shirt,
                             team === 2 ? value : kits[2].shirt);
          applyKits();
          renderTeams();
          showScore(lastScoreSeq, true);   // the fresh score span needs filling
        });
      renderTeams();

      // hover tooltip: nearest projected rig within ~22 px. Cheaper than
      // raycasting skinned meshes, and works at pitch zoom where a player is
      // smaller than the pointer.
      const tip = document.getElementById('tip');
      const v = new Vector3();
      canvas.addEventListener('pointermove', e => {
        let best = null, bestD = 22 ** 2;
        const r = canvas.getBoundingClientRect();      // the window, but for a clip being recorded
        for (const pl of players) {
          if (!pl.rig.visible) continue;
          v.copy(pl.rig.position); v.y += 1.0;      // chest height
          v.project(camera);
          if (v.z > 1) continue;                     // behind the camera
          const sx = (v.x * 0.5 + 0.5) * r.width + r.left;
          const sy = (-v.y * 0.5 + 0.5) * r.height + r.top;
          const d = (sx - e.clientX) ** 2 + (sy - e.clientY) ** 2;
          if (d < bestD) { bestD = d; best = pl; }
        }
        if (best) {
          // tooltip takes the kit colour so the team is visible at a glance
          const shirt = best.gk ? kits[best.teamId].gk : kits[best.teamId].shirt;
          tip.style.display = 'block';
          tip.style.left = (e.clientX + 14) + 'px';
          tip.style.top = (e.clientY + 10) + 'px';
          tip.style.background = shirt;
          tip.style.color = best.gk ? inkOn(shirt) : numberInk(match, best.teamId, shirt);
          tip.textContent =
            `${best.number != null ? '#' + best.number + ' ' : ''}${best.name ?? ''}`;
        } else tip.style.display = 'none';
      });
      canvas.addEventListener('pointerleave', () => tip.style.display = 'none');
    },
  };
}
