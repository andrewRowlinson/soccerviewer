// Rings, trails and shading drawn on the pitch: the kick pulse rings, the
// ball's flight trail after a shot or long ball, the yellow arc shown when
// the ball jumps across a cut, the possession ring under the player on the
// ball, and the broadcast camera footprint that dims what the TV camera
// could not see. createEffects({scene, pitch}) builds them; the render
// loop calls the tick methods once a frame.
import * as THREE from 'three';

export function createEffects({ scene, pitch }) {
  const { HALF_W, toWorld } = pitch;

  // ---------- broadcast camera footprint ----------
  // The feed projects the four corners of the TV frame onto the pitch plane
  // (image_corners_projection): the region the camera could see. Everything
  // outside it is extrapolated rather than observed, so that part is dimmed.
  // Corners are present on ~89% of playable frames.
  //
  // With no camera solve the whole pitch is shaded: frames without corners
  // have ~0.6% of tracked players marked as seen, against ~65% with them, so
  // nothing in those frames is observed.
  //
  // Done per pixel rather than by cutting geometry: the projected quad is
  // convex, so "inside" is four half-plane tests. Nothing is built from the
  // corner coordinates, so their divergence as the frame's top edge nears the
  // horizon (x beyond 180 m) does not matter.
  const pitchBox = new THREE.Box3(new THREE.Vector3(-60, 0, -HALF_W - 6),
                                  new THREE.Vector3(60, 0, HALF_W + 6));
  const camGeo = new THREE.PlaneGeometry(
    Math.max(pitchBox.max.x - pitchBox.min.x, 1) * 1.02,
    Math.max(pitchBox.max.z - pitchBox.min.z, 1) * 1.02);
  camGeo.rotateX(-Math.PI / 2);
  const camMat = new THREE.ShaderMaterial({
    transparent: true, depthWrite: false,
    uniforms: {
      uPoly: { value: [new THREE.Vector2(), new THREE.Vector2(),
                       new THREE.Vector2(), new THREE.Vector2()] },
      uDim: { value: 0.30 },
      uBlind: { value: 0 },    // 1 = no camera solve this frame: shade everything
    },
    vertexShader: `
      varying vec2 vXZ;
      void main() {
        vec4 wp = modelMatrix * vec4(position, 1.0);
        vXZ = wp.xz;
        gl_Position = projectionMatrix * viewMatrix * wp;
      }`,
    fragmentShader: `
      uniform vec2 uPoly[4];
      uniform float uDim;
      uniform float uBlind;
      varying vec2 vXZ;
      void main() {
        if (uBlind > 0.5) { gl_FragColor = vec4(0.0, 0.0, 0.0, uDim); return; }
        // convex test: every edge cross-product shares a sign. Winding of the
        // projected quad flips with the camera side, so accept either.
        float pos = 0.0, neg = 0.0;
        for (int i = 0; i < 4; i++) {
          vec2 a = uPoly[i], b = uPoly[i == 3 ? 0 : i + 1];
          float c = (b.x - a.x) * (vXZ.y - a.y) - (b.y - a.y) * (vXZ.x - a.x);
          if (c > 0.0) pos = 1.0; else if (c < 0.0) neg = 1.0;
        }
        if (pos * neg == 0.0) discard;          // inside: pitch, untouched
        gl_FragColor = vec4(0.0, 0.0, 0.0, uDim);
      }`,
  });
  const camMesh = new THREE.Mesh(camGeo, camMat);
  camMesh.position.set((pitchBox.max.x + pitchBox.min.x) / 2, 0.02,
                       (pitchBox.max.z + pitchBox.min.z) / 2);
  camMesh.frustumCulled = false;
  camMesh.visible = false;
  scene.add(camMesh);
  // Corners interpolate per frame like everything else, or the shadow edge
  // judders at the feed's 10 Hz. No corners means the broadcast was not on
  // the pitch, so the whole pitch shades. `on` false hides the footprint.
  function updateFootprint(on, win, i0, i1, k) {
    if (on) {
      const blind = !win.cam || isNaN(win.cam[i0 * 8]);
      camMat.uniforms.uBlind.value = blind ? 1 : 0;
      if (!blind) {
        const c0 = i0 * 8, c1 = i1 * 8;
        for (let c = 0; c < 8; c += 2) {
          const ax = win.cam[c0 + c], ay = win.cam[c0 + c + 1];
          const bx = win.cam[c1 + c], by = win.cam[c1 + c + 1];
          const w = toWorld(ax + ((isNaN(bx) ? ax : bx) - ax) * k,
                            ay + ((isNaN(by) ? ay : by) - ay) * k);
          camMat.uniforms.uPoly.value[c / 2].set(w.x, w.z);
        }
      }
      camMesh.visible = true;
    } else camMesh.visible = false;
  }

  // ---------- cut arc ----------
  // yellow arc shown briefly when the ball jumps across a cut
  const tracePts = new Float32Array(17 * 3);
  const traceGeo = new THREE.BufferGeometry();
  traceGeo.setAttribute('position', new THREE.BufferAttribute(tracePts, 3));
  const traceLine = new THREE.Line(traceGeo,
    new THREE.LineBasicMaterial({ color: 0xffd54a, transparent: true, opacity: 0, toneMapped: false }));
  traceLine.frustumCulled = false;
  scene.add(traceLine);
  let traceUntil = 0;
  function showTrace(from, to) {
    const dist = from.distanceTo(to);
    if (dist < 8) return;
    for (let i = 0; i <= 16; i++) {
      const t = i / 16;
      tracePts[i * 3] = from.x + (to.x - from.x) * t;
      tracePts[i * 3 + 1] = from.y + (to.y - from.y) * t + Math.sin(t * Math.PI) * dist * 0.12;
      tracePts[i * 3 + 2] = from.z + (to.z - from.z) * t;
    }
    traceGeo.attributes.position.needsUpdate = true;
    traceUntil = performance.now() + 2400;
  }
  function tickTrace() {
    traceLine.material.opacity = Math.max(0, (traceUntil - performance.now()) / 2400) * 0.85;
    traceLine.visible = traceLine.material.opacity > 0.01;
  }

  // ---- event effects: kick pulse rings, ball flight trail, possession ring ----
  const PULSE_COLORS = { pass: 0xffffff, header: 0x7fd4ff, shot: 0xff5050,
                         highpass: 0xffc94a, gkthrow: 0x9fffb0 };
  const pulsePool = [];
  const pulseGeo = new THREE.RingGeometry(0.42, 0.55, 32);
  for (let i = 0; i < 6; i++) {
    const m = new THREE.Mesh(pulseGeo,
      new THREE.MeshBasicMaterial({ color: 0xffffff, transparent: true, toneMapped: false,
                                    opacity: 0, side: THREE.DoubleSide }));
    m.rotation.x = -Math.PI / 2; m.position.y = 0.03; m.visible = false;
    scene.add(m); pulsePool.push({ mesh: m, t0: 0 });
  }
  let pulseIdx = 0;
  function spawnPulse(x, z, color) {
    const p = pulsePool[pulseIdx++ % pulsePool.length];
    p.mesh.material.color.set(color);
    p.mesh.position.set(x, 0.03, z);
    p.mesh.scale.setScalar(1);
    p.t0 = performance.now(); p.mesh.visible = true;
  }
  function updatePulses() {
    const now = performance.now();
    for (const p of pulsePool) {
      if (!p.mesh.visible) continue;
      const t = (now - p.t0) / 600;
      if (t >= 1) { p.mesh.visible = false; continue; }
      p.mesh.scale.setScalar(1 + t * 3.2);
      p.mesh.material.opacity = 0.85 * (1 - t);
    }
  }
  // flight trail: ring buffer of the ball's recent path, shown briefly after
  // a shot / clearance / long ball
  const TRAIL_N = 26;
  const trailPos = new Float32Array(TRAIL_N * 3);
  const trailGeo = new THREE.BufferGeometry();
  trailGeo.setAttribute('position', new THREE.BufferAttribute(trailPos, 3));
  const trailMat = new THREE.LineBasicMaterial({ color: 0xff5050, transparent: true, opacity: 0, toneMapped: false });
  const trailLine = new THREE.Line(trailGeo, trailMat);
  trailLine.frustumCulled = false;
  scene.add(trailLine);
  let trailUntil = 0;
  function trailResetTo(p) {
    for (let i = 0; i < TRAIL_N; i++) {
      trailPos[i * 3] = p.x; trailPos[i * 3 + 1] = p.y; trailPos[i * 3 + 2] = p.z;
    }
  }
  // show the trail in this colour for the next 1.4 s
  function startTrail(color) {
    trailMat.color.set(color);
    trailUntil = performance.now() + 1400;
  }
  // trail follows the final (post-glue) ball position; a cut restarts it so
  // the line never spans a teleport
  function tickTrail(ballPos, cutNow) {
    if (cutNow) trailResetTo(ballPos);
    else {
      trailPos.copyWithin(0, 3);
      trailPos[(TRAIL_N - 1) * 3] = ballPos.x;
      trailPos[(TRAIL_N - 1) * 3 + 1] = ballPos.y;
      trailPos[(TRAIL_N - 1) * 3 + 2] = ballPos.z;
    }
    trailGeo.attributes.position.needsUpdate = true;
    trailMat.opacity = Math.max(0, (trailUntil - performance.now()) / 1400) * 0.8;
    trailLine.visible = trailMat.opacity > 0.02;
  }
  // possession marker under the player on the ball
  const posRing = new THREE.Mesh(new THREE.RingGeometry(0.55, 0.7, 40),
    new THREE.MeshBasicMaterial({ color: 0xffffff, transparent: true, toneMapped: false,
                                  opacity: 0.3, side: THREE.DoubleSide }));
  posRing.rotation.x = -Math.PI / 2; posRing.position.y = 0.025; posRing.visible = false;
  scene.add(posRing);
  function showRing(x, z) {
    posRing.visible = true;
    posRing.position.set(x, 0.025, z);
  }
  function hideRing() { posRing.visible = false; }

  return { PULSE_COLORS, spawnPulse, updatePulses, showTrace, tickTrace,
           startTrail, tickTrail, showRing, hideRing, updateFootprint };
}
