// The ground around the pitch: advertising boards, a bowl of seats with its
// crowd, a roof, and the corner flags. createStadium({ scene, pitch, sunDir,
// fog, names }) builds it once; setKits(kits) dyes the home and away
// supporters, the boards and the flags whenever the kits change.
//
// The stadium is solid from outside too, wall and roof, but it never blocks a
// view of the pitch: each pixel of it is dropped when the line of sight goes
// on through it into the air over the pitch (CUT below), so a camera behind a
// stand sees that stand cut away along its own sightline. The bowl is one profile swept round
// a rounded rectangle; the crowd is one upright strip per row, whose shader
// picks a figure and its colours for each seat (assets/crowd.png, rendered by
// scripts/blender/render_crowd.py). About 6,000 triangles in five draws.
//
// The players must stay the brightest things in the picture, whatever they
// wear: the seats are slate, the crowd's colours are muted and the boards are
// dark, with the clubs' colours only as an edge.
//
// It is scenery, not data: no feed says who sat where, or what the real
// ground looked like. ?stadium=0 leaves it out.
import * as THREE from 'three';
import { mergeGeometries } from 'three/addons/utils/BufferGeometryUtils.js';
import crowdUrl from './assets/crowd.png?url';

const ROWS = 22, TREAD = 0.80, RISE = 0.44;   // the rake stays under the tv camera's line to the near touchline
const FRONT = 1.6, FRONT_H = 1.2;             // the first row behind and above the boards
const BACK = FRONT + ROWS * TREAD, BACK_H = FRONT_H + ROWS * RISE;
const BOARD_H = 0.9, SEAT_W = 0.62, FIG_H = 2.2;

// ---------- the sweep ----------
// Stations round a rounded rectangle, anticlockwise from the middle of the
// far side: a point, the outward normal, and whether it is on a corner arc.
function stations(a, b, r) {
  const out = [];
  const line = (x0, z0, x1, z1, nx, nz) => {
    const n = Math.ceil(Math.hypot(x1 - x0, z1 - z0) / 8);
    for (let i = 0; i < n; i++) out.push({ x: x0 + (x1 - x0) * i / n, z: z0 + (z1 - z0) * i / n, nx, nz });
  };
  const arc = (cx, cz, a0) => {
    for (let i = 0; i < 12; i++) {
      const t = a0 + i / 12 * Math.PI / 2, nx = Math.cos(t), nz = Math.sin(t);
      out.push({ x: cx + nx * r, z: cz + nz * r, nx, nz });
    }
  };
  line(0, -b, a - r, -b, 0, -1);
  arc(a - r, -b + r, -Math.PI / 2);
  line(a, -b + r, a, b - r, 1, 0);
  arc(a - r, b - r, 0);
  line(a - r, b, -a + r, b, 0, 1);
  arc(-a + r, b - r, Math.PI / 2);
  line(-a, b - r, -a, -b + r, -1, 0);
  arc(-a + r, -b + r, Math.PI);
  line(-a + r, -b, 0, -b, 0, -1);
  out.push({ ...out[0] });
  return out;
}
// A band between two profile points (offset outward, height), front towards
// the pitch. uv = (metres round the ring at this offset, v), normal = the
// horizontal direction the band faces. out: the front is the outside.
function band(st, [d0, y0], [d1, y1], v0 = 0, v1 = 1, out = false) {
  const pos = [], uv = [], nrm = [], idx = [];
  let s0 = 0, s1 = 0;
  st.forEach((p, i) => {
    const at = d => [p.x + p.nx * d, p.z + p.nz * d];
    const [x0, z0] = at(d0), [x1, z1] = at(d1);
    if (i) {
      const q = st[i - 1];
      s0 += Math.hypot(x0 - q.x - q.nx * d0, z0 - q.z - q.nz * d0);
      s1 += Math.hypot(x1 - q.x - q.nx * d1, z1 - q.z - q.nz * d1);
    }
    pos.push(x0, y0, z0, x1, y1, z1);
    uv.push(s0, v0, s1, v1);
    const f = out ? 1 : -1;
    nrm.push(f * p.nx, 0, f * p.nz, f * p.nx, 0, f * p.nz);
    if (i) {
      const k = i * 2;
      if (out) idx.push(k - 2, k - 1, k, k, k - 1, k + 1);
      else idx.push(k - 2, k, k - 1, k, k + 1, k - 1);
    }
  });
  const g = new THREE.BufferGeometry();
  g.setAttribute('position', new THREE.Float32BufferAttribute(pos, 3));
  g.setAttribute('normal', new THREE.Float32BufferAttribute(nrm, 3));
  g.setAttribute('uv', new THREE.Float32BufferAttribute(uv, 2));
  g.setIndex(idx);
  g.userData.length = s0;
  return g;
}

// ---------- shaders ----------
// Lit simply: sky fill plus the sun by the way each stand faces, with the
// back rows in the roof's shade. Haze matches the scene's fog.
const VERT = /* glsl */`
uniform vec3 uSunDir;
varying vec2 vUv2;
varying float vSun, vDist;
varying vec3 vPos;
void main() {
  vUv2 = uv;
  vPos = position;
  vSun = max(dot(normal, uSunDir), 0.0);
  vec4 mv = modelViewMatrix * vec4(position, 1.0);
  vDist = -mv.z;
  gl_Position = projectionMatrix * mv;
}`;
const HEAD = /* glsl */`
uniform vec3 uFog; uniform float uFogDensity;
varying vec2 vUv2;
varying float vSun, vDist;
varying vec3 vPos;
uniform vec2 uClear;
// does the line of sight, past this point, enter the box of air over the
// pitch? (a ray and box test; t = 1 is this point)
bool hidesPitch() {
  vec3 d = vPos - cameraPosition;
  d += vec3(lessThan(abs(d), vec3(1e-4))) * 1e-4;
  vec3 hi = vec3(uClear.x, 80.0, uClear.y), lo = vec3(-uClear.x, 0.0, -uClear.y);
  vec3 a = (lo - cameraPosition) / d, b = (hi - cameraPosition) / d;
  vec3 near = min(a, b), far = max(a, b);
  float t0 = max(max(near.x, near.y), near.z), t1 = min(min(far.x, far.y), far.z);
  return t1 > max(t0, 1.0);
}
#define CUT if (hidesPitch()) discard;
float hash(vec2 p) {
  vec3 q = fract(vec3(p.xyx) * vec3(0.1031, 0.1030, 0.0973));
  q += dot(q, q.yzx + 33.33);
  return fract((q.x + q.y) * q.z);
}
// an aisle of steps every 15 m
float aisle(float s) { return step(abs(mod(s, 15.0) - 7.5), 0.65); }
float roofShade(float row) { return 1.0 - 0.5 * smoothstep(${(ROWS * 0.45).toFixed(1)}, ${ROWS.toFixed(1)}, row); }
`;
const TAIL = /* glsl */`
  #include <tonemapping_fragment>
  #include <colorspace_fragment>
  float haze = 1.0 - exp(-uFogDensity * uFogDensity * vDist * vDist);
  gl_FragColor.rgb = mix(gl_FragColor.rgb, uFog, haze);
`;
const SEATS = HEAD + /* glsl */`
uniform vec3 uSeat;
void main() {
  CUT
  float s = vUv2.x, row = vUv2.y;
  float r = fract(row), c = fract(s / ${SEAT_W});
  float fine = clamp(1.0 - max(fwidth(row) * 1.6, fwidth(s) * 2.2), 0.0, 1.0);
  float seat = smoothstep(0.30, 0.36, r) * (1.0 - smoothstep(0.88, 0.94, r))
             * smoothstep(0.06, 0.12, c) * (1.0 - smoothstep(0.88, 0.94, c));
  seat = mix(0.48, seat, fine);
  float a = aisle(s);
  vec3 concrete = vec3(0.22) * mix(1.0, 0.65 + 0.5 * step(0.3, r), fine);
  vec3 col = mix(concrete, uSeat * (0.8 + 0.3 * r), seat * (1.0 - a));
  col = mix(col, concrete * 1.5, a);
  gl_FragColor = vec4(col * (0.50 + 0.75 * vSun) * roofShade(row), 1.0);
${TAIL}}`;
const CROWD = HEAD + /* glsl */`
uniform sampler2D uAtlas;
uniform vec3 uHome, uAway;
uniform float uRing;
vec3 clothes(float h) {
  h *= 8.0;
  if (h < 1.0) return vec3(0.02, 0.025, 0.04);
  if (h < 2.0) return vec3(0.55, 0.55, 0.53);
  if (h < 3.0) return vec3(0.05, 0.09, 0.20);
  if (h < 4.0) return vec3(0.16, 0.17, 0.19);
  if (h < 5.0) return vec3(0.30, 0.05, 0.05);
  if (h < 6.0) return vec3(0.10, 0.20, 0.32);
  if (h < 7.0) return vec3(0.33, 0.28, 0.20);
  return vec3(0.06, 0.12, 0.08);
}
void main() {
  CUT
  float row = floor(vUv2.y), s = vUv2.x;
  float cell = floor(s / ${SEAT_W});
  vec2 f = vec2(fract(s / ${SEAT_W}), fract(vUv2.y));
  vec2 id = vec2(cell, row);
  float h1 = hash(id), h2 = hash(id + 71.3), h3 = hash(id + 193.7), h4 = hash(id + 311.1);
  // full by the halfway line and low down, thinner at the back and in the corners
  float busy = 0.84 - 0.20 * row / ${ROWS.toFixed(1)} - 0.18 * hash(vec2(floor(s / 15.0), 5.0));
  if (h1 > busy || aisle((cell + 0.5) * ${SEAT_W}) > 0.5) discard;
  // three in four sit; the others are the last four figures of the atlas
  float fig = h2 < 0.88 ? floor(h2 / 0.88 * 12.0) : 12.0 + floor((h2 - 0.88) / 0.12 * 4.0);
  if (h3 > 0.5) f.x = 1.0 - f.x;
  vec2 grid = vec2(1.0 / 8.0, 0.5);
  vec2 at = (vec2(mod(fig, 8.0), 1.0 - floor(fig / 8.0)) + clamp(f, 0.015, 0.985)) * grid;
  // the derivatives of the unbroken coordinate, or every seat edge drops a mip
  vec2 flow = vec2(s / ${SEAT_W}, vUv2.y) * grid;
  vec4 t = texture2DGradEXT(uAtlas, at, dFdx(flow), dFdy(flow));
  if (t.a < 0.3) discard;
  // the away end is one block of the bowl; home colours thin out elsewhere
  float along = s / uRing;
  float away = step(abs(along - 0.17), 0.045);
  vec3 shirt = clothes(h3 * 0.999);
  if (away > 0.5) { if (h4 < 0.72) shirt = uAway; }
  else if (h4 < 0.26) shirt = uHome;
  vec3 skin = mix(vec3(0.62, 0.38, 0.26), vec3(0.12, 0.055, 0.03), h2 * h2);
  vec3 dark = mix(vec3(0.02, 0.018, 0.02), vec3(0.08, 0.09, 0.13), h4);
  vec3 col = shirt * t.g + skin * t.b + dark * clamp(1.0 - t.g - t.b, 0.0, 1.0);
  col *= t.r * (0.85 + 1.1 * vSun) * roofShade(row) * (0.85 + 0.3 * h1);
  col = mix(vec3(dot(col, vec3(0.2126, 0.7152, 0.0722))), col, 0.68) * 0.66;
  gl_FragColor = vec4(col, clamp((t.a - 0.5) / max(fwidth(t.a), 0.05) + 0.5, 0.0, 1.0));
${TAIL}}`;
const PLAIN = HEAD + /* glsl */`
uniform vec3 uHome;
void main() {
  CUT
  // v: 0 the front wall, 1 the back wall, 2 the roof's underside, 3 its
  // edge, 4 the outer wall (4.0 at the foot to 4.9), 5 the roof's top
  vec3 col = vUv2.y < 0.5 ? vec3(0.10, 0.11, 0.12) : vUv2.y < 1.5 ? vec3(0.13, 0.145, 0.165)
           : vUv2.y < 2.5 ? vec3(0.20, 0.215, 0.235) : vec3(0.50, 0.52, 0.54);
  // the roof's ribs, every 5 m
  if (vUv2.y > 1.5 && vUv2.y < 2.5) {
    float w = fwidth(vUv2.x), e = abs(mod(vUv2.x, 5.0) - 2.5);
    col *= 1.0 - 0.45 * (1.0 - smoothstep(0.12, 0.12 + w, e)) * clamp(1.4 - w * 2.0, 0.0, 1.0);
  }
  float light = 0.7 + 0.7 * vSun;
  if (vUv2.y > 3.5) {
    float w = fwidth(vUv2.x), fine = clamp(1.4 - w * 2.0, 0.0, 1.0);
    float wall = step(vUv2.y, 4.95), y = (vUv2.y - 4.0) / 0.9;
    // cladding with a fin every 2.5 m over a dark arcade, the home colour
    // along the top; the roof is pale sheet with a seam every 2.5 m
    float fin = 1.0 - smoothstep(0.10, 0.10 + w, abs(mod(vUv2.x, 2.5) - 1.25));
    vec3 clad = vec3(0.34, 0.36, 0.385) * (1.0 + 0.35 * fin * fine);
    float door = step(abs(mod(vUv2.x, 5.0) - 2.5), 1.7);
    clad = mix(clad, vec3(0.05, 0.06, 0.075), door * step(y, 0.20));
    clad = mix(clad, vec3(0.16, 0.20, 0.25), step(0.42, y) * step(y, 0.66) * (1.0 - fin * fine));
    clad = mix(clad, uHome * 0.7, step(0.90, y));
    col = mix(vec3(0.40, 0.42, 0.44) * (1.0 - 0.25 * fin * fine), clad, wall);
    light = mix(1.15, light, wall);
  }
  gl_FragColor = vec4(col * light, 1.0);
${TAIL}}`;
const BOARDS = HEAD + /* glsl */`
uniform sampler2D uAtlas;
void main() {
  vec3 col = texture2D(uAtlas, vUv2).rgb;
  gl_FragColor = vec4(col * (0.62 + 0.5 * vSun), 1.0);
${TAIL}}`;

// ---------- the boards' artwork ----------
// home, the site, away: 8 m each, repeated round the ring
function paintBoards(canvas, panels) {
  const g = canvas.getContext('2d'), w = canvas.width / panels.length, h = canvas.height;
  g.fillStyle = '#0e1319'; g.fillRect(0, 0, canvas.width, h);
  panels.forEach(({ text, edge }, i) => {
    g.fillStyle = edge; g.fillRect(i * w, h * 0.88, w, h * 0.12);
    g.fillStyle = '#c9d0d8';
    g.font = `800 ${Math.round(h * 0.56)}px system-ui`;
    g.textAlign = 'center'; g.textBaseline = 'middle';
    g.fillText(text, (i + 0.5) * w, h * 0.46, w * 0.88);
  });
}

// ---------- corner flags ----------
function cornerFlags(halfL, halfW) {
  const group = new THREE.Group();
  const pole = new THREE.CylinderGeometry(0.016, 0.016, 1.55, 8);
  pole.translate(0, 0.775, 0);
  const poleMat = new THREE.MeshStandardMaterial({ color: 0xf2f2ee, roughness: 0.4 });
  const cloth = new THREE.PlaneGeometry(0.46, 0.34, 10, 3);
  cloth.translate(0.23, 1.36, 0);
  const rest = cloth.attributes.position.array.slice();
  const clothMat = new THREE.MeshStandardMaterial({ roughness: 0.8, side: THREE.DoubleSide });
  for (const sx of [-1, 1]) for (const sz of [-1, 1]) {
    const f = new THREE.Group();
    const p = new THREE.Mesh(pole, poleMat), c = new THREE.Mesh(cloth, clothMat);
    p.castShadow = c.castShadow = true;
    f.add(p, c);
    f.position.set(sx * halfL, 0, sz * halfW);
    f.rotation.y = -0.45;                     // one wind for all four
    group.add(f);
  }
  let t = 0;
  const update = dt => {
    t += dt;
    const p = cloth.attributes.position;
    for (let i = 0; i < p.count; i++) {
      const x = rest[i * 3], y = rest[i * 3 + 1], k = x / 0.46;
      p.setXYZ(i, x * (1 - 0.06 * k), y - 0.07 * k * k, 0.055 * k * Math.sin(x * 15 - t * 7 + y * 3));
    }
    p.needsUpdate = true;
    cloth.computeVertexNormals();
  };
  update(0);
  return { group, clothMat, update };
}

// createStadium(...) -> { setKits(kits), setVisible(on), update(dt) }
//   names: { home, away } for the boards; ground: the turf (graphics.js), paved
//   round the outside of the stands
export function createStadium({ scene, pitch, sunDir, ground, names }) {
  const { HALF_L, HALF_W } = pitch;
  const st = stations(HALF_L + 7.5, HALF_W + 6.5, 9);
  const outer = BACK + 0.8;
  const paved = ground.userData.uniforms.uPaved.value;
  paved.set(HALF_L + 7.5, HALF_W + 6.5, 9, outer);
  const shared = {
    // the air kept clear: past the goal nets, but its square corners must stay
    // inside the rounded corners of the boards
    uClear: { value: new THREE.Vector2(HALF_L + 4.8, HALF_W + 3.8) },
    uSunDir: { value: sunDir }, uFog: { value: scene.fog.color }, uFogDensity: { value: scene.fog.density },
    uHome: { value: new THREE.Color() }, uAway: { value: new THREE.Color() }, uSeat: { value: new THREE.Color(0.075, 0.095, 0.125) },
  };
  const group = new THREE.Group();
  const add = (geo, fragmentShader, uniforms = {}, more = {}) => {
    const mesh = new THREE.Mesh(geo, new THREE.ShaderMaterial({
      uniforms: { ...shared, ...uniforms }, vertexShader: VERT, fragmentShader, fog: false, ...more }));
    group.add(mesh);
    return mesh;
  };

  // boards
  const boards = band(st, [0, 0], [0, BOARD_H]);
  const reps = Math.round(boards.userData.length / 24), uv = boards.attributes.uv;
  for (let i = 0; i < uv.count; i++) uv.setX(i, uv.getX(i) / boards.userData.length * reps);
  const canvas = document.createElement('canvas');
  canvas.width = 2048; canvas.height = 80;
  const boardTex = new THREE.CanvasTexture(canvas);
  boardTex.colorSpace = THREE.SRGBColorSpace;
  boardTex.wrapS = THREE.RepeatWrapping;
  boardTex.anisotropy = 8;
  add(boards, BOARDS, { uAtlas: { value: boardTex } });

  // walls, the seats' slope and the roof
  const RY = BACK_H + 3.8;
  add(mergeGeometries([
    band(st, [FRONT, 0], [FRONT, FRONT_H], 0, 0),
    band(st, [BACK, BACK_H], [BACK, RY], 1, 1),
    band(st, [BACK, RY], [BACK - 12.5, RY + 1.6], 2, 2),
    band(st, [BACK - 12.5, RY + 1.6], [BACK - 12.5, RY + 2.5], 3, 3),
    band(st, [outer, 0], [outer, RY + 0.4], 4, 4.9, true),
    band(st, [outer, RY + 0.4], [BACK - 12.5, RY + 2.5], 5, 5, true),
  ]), PLAIN);
  const slope = band(st, [FRONT, FRONT_H], [BACK, BACK_H], 0, ROWS);
  add(slope, SEATS);

  // the crowd: a strip per row, v = row + height up the figure
  const strips = [];
  for (let r = 0; r < ROWS; r++) {
    const d = FRONT + (r + 0.55) * TREAD, y = FRONT_H + r * RISE;
    strips.push(band(st, [d, y], [d, y + FIG_H], r + 0.001, r + 0.999));
  }
  const atlas = new THREE.TextureLoader().load(crowdUrl, () => { crowd.visible = true; });
  atlas.colorSpace = THREE.NoColorSpace;
  atlas.anisotropy = 4;
  const crowd = add(mergeGeometries(strips), CROWD,
    { uAtlas: { value: atlas }, uRing: { value: slope.userData.length } }, { alphaToCoverage: true });
  crowd.visible = false;                      // until its picture is here
  scene.add(group);

  const flags = cornerFlags(HALF_L, HALF_W);
  scene.add(flags.group);

  function setKits(kits) {
    const home = kits[1].shirt, away = kits[2].shirt;
    shared.uHome.value.set(home);
    shared.uAway.value.set(away);
    flags.clothMat.color.set(home);
    flags.clothMat.emissive.set(home).multiplyScalar(0.22);   // sun through thin cloth
    paintBoards(canvas, [
      { text: names.home, edge: home },
      { text: 'soccerviewer', edge: '#3a444f' },
      { text: names.away, edge: away },
    ]);
    boardTex.needsUpdate = true;
  }
  function setVisible(on) {
    group.visible = flags.group.visible = on;
    paved.w = on ? outer : 0;                 // 0: grass all the way out
  }
  return { group, setKits, setVisible, update: flags.update };
}
