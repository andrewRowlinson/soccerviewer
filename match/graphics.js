// Procedural graphics for the match viewer: an open-air sky with clouds, a
// grass pitch whose markings are drawn analytically in the shader, goals with
// nets, and the shader hooks that dress the one player body (kit trims, hair,
// face). Everything is generated at load time; the only model files are the
// player body, its animation clips and the ball. three.js r169.
import * as THREE from 'three';
import { mergeGeometries } from 'three/addons/utils/BufferGeometryUtils.js';

// ---------- helpers ----------
function mulberry32(a) {
  return () => {
    a |= 0; a = a + 0x6D2B79F5 | 0;
    let t = Math.imul(a ^ a >>> 15, 1 | a);
    t = t + Math.imul(t ^ t >>> 7, 61 | t) ^ t;
    return ((t ^ t >>> 14) >>> 0) / 4294967296;
  };
}
const smooth = t => t * t * (3 - 2 * t);

// Tileable value noise baked once: R = 5-octave fbm, G = medium band,
// B = fine band. Shared by the clouds, the grass variation and the hairline.
export function noiseTexture(size = 256, seed = 1) {
  const rnd = mulberry32(seed);
  const octaves = [];
  for (let o = 0; o < 5; o++) {
    const n = 4 << o, g = new Float32Array(n * n);
    for (let i = 0; i < n * n; i++) g[i] = rnd();
    octaves.push({ n, g });
  }
  const sample = ({ n, g }, x, y) => {
    const fx = x * n, fy = y * n;
    const x0 = Math.floor(fx) % n, y0 = Math.floor(fy) % n;
    const tx = smooth(fx - Math.floor(fx)), ty = smooth(fy - Math.floor(fy));
    const x1 = (x0 + 1) % n, y1 = (y0 + 1) % n;
    const a = g[y0 * n + x0], b = g[y0 * n + x1], c = g[y1 * n + x0], d = g[y1 * n + x1];
    return (a + (b - a) * tx) * (1 - ty) + (c + (d - c) * tx) * ty;
  };
  const data = new Uint8Array(size * size * 4);
  for (let y = 0; y < size; y++) for (let x = 0; x < size; x++) {
    const u = x / size, v = y / size;
    let s = 0, amp = 0.5, tot = 0;
    for (const oct of octaves) { s += sample(oct, u, v) * amp; tot += amp; amp *= 0.5; }
    const i = (y * size + x) * 4;
    data[i] = s / tot * 255;
    data[i + 1] = sample(octaves[1], u, v) * 255;
    data[i + 2] = sample(octaves[4], u, v) * 255;
    data[i + 3] = 255;
  }
  const tex = new THREE.DataTexture(data, size, size);
  tex.wrapS = tex.wrapT = THREE.RepeatWrapping;
  tex.minFilter = THREE.LinearMipmapLinearFilter;
  tex.magFilter = THREE.LinearFilter;
  tex.generateMipmaps = true;
  tex.needsUpdate = true;
  return tex;
}

// ---------- grass ----------
// A tileable turf tile (2 m): thousands of short blade strokes in varied
// greens over soft clumps, plus a normal map derived from its luminance so
// the sun catches blade tips. Colour comes mostly from the shader tint; the
// tile carries the texture.
export function grassTextures(renderer, size = 512, seed = 3) {
  const rnd = mulberry32(seed);
  const c = document.createElement('canvas');
  c.width = c.height = size;
  const g = c.getContext('2d');
  g.fillStyle = 'hsl(104, 36%, 30%)';
  g.fillRect(0, 0, size, size);
  // draw a shape at every wrap offset that touches the tile, for seamless tiling
  const wrap = (x, y, r, fn) => {
    for (const ox of [0, -size, size]) for (const oy of [0, -size, size]) {
      if (x + ox > -r && x + ox < size + r && y + oy > -r && y + oy < size + r) fn(ox, oy);
    }
  };
  for (let i = 0; i < 48; i++) {
    const x = rnd() * size, y = rnd() * size, r = 30 + rnd() * 80, dark = rnd() < 0.5;
    wrap(x, y, r, (ox, oy) => {
      const gr = g.createRadialGradient(x + ox, y + oy, 0, x + ox, y + oy, r);
      gr.addColorStop(0, dark ? 'rgba(18,48,14,0.20)' : 'rgba(160,205,95,0.14)');
      gr.addColorStop(1, 'rgba(0,0,0,0)');
      g.fillStyle = gr;
      g.fillRect(x + ox - r, y + oy - r, 2 * r, 2 * r);
    });
  }
  g.lineCap = 'round';
  for (let i = 0; i < 18000; i++) {
    const x = rnd() * size, y = rnd() * size, len = 4 + rnd() * 11, a = rnd() * Math.PI * 2;
    const h = 90 + rnd() * 32, s = 30 + rnd() * 32, l = 19 + rnd() * 28;
    g.strokeStyle = `hsl(${h}, ${s}%, ${l}%)`;
    g.lineWidth = 0.9 + rnd() * 1.4;
    const dx = Math.cos(a) * len, dy = Math.sin(a) * len;
    wrap(x, y, len, (ox, oy) => {
      g.beginPath(); g.moveTo(x + ox, y + oy); g.lineTo(x + ox + dx, y + oy + dy); g.stroke();
    });
  }
  const aniso = Math.min(8, renderer.capabilities.getMaxAnisotropy());
  const map = new THREE.CanvasTexture(c);
  map.colorSpace = THREE.SRGBColorSpace;
  map.wrapS = map.wrapT = THREE.RepeatWrapping;
  map.anisotropy = aniso;

  const img = g.getImageData(0, 0, size, size).data;
  const H = new Float32Array(size * size);
  for (let i = 0; i < size * size; i++)
    H[i] = (img[i * 4] * 0.3 + img[i * 4 + 1] * 0.59 + img[i * 4 + 2] * 0.11) / 255;
  const nc = document.createElement('canvas');
  nc.width = nc.height = size;
  const ng = nc.getContext('2d');
  const nd = ng.createImageData(size, size);
  const k = 2.4;
  for (let y = 0; y < size; y++) for (let x = 0; x < size; x++) {
    const xl = H[y * size + (x - 1 + size) % size], xr = H[y * size + (x + 1) % size];
    const yu = H[((y - 1 + size) % size) * size + x], yd = H[((y + 1) % size) * size + x];
    let nx = (xl - xr) * k, ny = (yd - yu) * k, nz = 1;
    const inv = 1 / Math.hypot(nx, ny, nz);
    nx *= inv; ny *= inv; nz *= inv;
    const i = (y * size + x) * 4;
    nd.data[i] = 128 + nx * 127; nd.data[i + 1] = 128 + ny * 127;
    nd.data[i + 2] = 128 + nz * 127; nd.data[i + 3] = 255;
  }
  ng.putImageData(nd, 0, 0);
  const normalMap = new THREE.CanvasTexture(nc);
  normalMap.colorSpace = THREE.NoColorSpace;
  normalMap.wrapS = normalMap.wrapT = THREE.RepeatWrapping;
  normalMap.anisotropy = aniso;
  return { map, normalMap };
}

// ---------- net ----------
// Square-mesh netting as an alpha mask: white everywhere, alpha only on the
// twine, so mipmaps average to translucent white (not grey) at distance.
// One tile = 0.5 m = 4 meshes of 12.5 cm.
export function netTexture() {
  const S = 128, cell = 32, hw = 1.35;
  const data = new Uint8Array(S * S * 4);
  const dist = v => { const m = v % cell; return Math.min(m, cell - m); };
  for (let y = 0; y < S; y++) for (let x = 0; x < S; x++) {
    const px = x + 0.5, py = y + 0.5;
    let a = Math.min(1, Math.max(0, hw + 0.5 - Math.min(dist(px), dist(py))));
    const knot = Math.hypot(dist(px), dist(py));
    a = Math.max(a, Math.min(1, Math.max(0, 2.6 - knot)));
    const i = (y * S + x) * 4;
    data[i] = data[i + 1] = data[i + 2] = 255;
    data[i + 3] = a * 255;
  }
  const tex = new THREE.DataTexture(data, S, S);
  tex.colorSpace = THREE.SRGBColorSpace;
  tex.wrapS = tex.wrapT = THREE.RepeatWrapping;
  tex.minFilter = THREE.LinearMipmapLinearFilter;
  tex.magFilter = THREE.LinearFilter;
  tex.generateMipmaps = true;
  tex.anisotropy = 4;
  tex.needsUpdate = true;
  return tex;
}

// ---------- sky ----------
// A dome: blue gradient, sun disc and glow, and two-octave noise clouds
// projected from a flat layer so they foreshorten toward the horizon. Below
// the horizon it is the ground-bounce colour, which matters for the
// environment map more than for the view (the ground plane covers it).
const SKY_VERT = /* glsl */`
varying vec3 vDir;
void main() {
  vDir = position;
  vec4 p = projectionMatrix * modelViewMatrix * vec4(position, 1.0);
  gl_Position = vec4(p.xy, p.w * 0.999999, p.w);   // pinned to the far plane
}`;
const SKY_FRAG = /* glsl */`
uniform vec3 uSunDir, uZenith, uHorizon, uGround;
uniform sampler2D uNoise;
uniform float uTime, uCloud;
varying vec3 vDir;
float cloudNoise(vec2 p) {
  return texture2D(uNoise, p).r * 0.66
       + texture2D(uNoise, p * 3.1 + 0.37).r * 0.26
       + texture2D(uNoise, p * 11.0 + 0.11).b * 0.08;
}
void main() {
  vec3 d = normalize(vDir);
  float y = d.y;
  float t = pow(1.0 - clamp(y, 0.0, 1.0), 2.6);
  vec3 sky = mix(uZenith, uHorizon, t);
  float cosA = dot(d, uSunDir);
  float glow = pow(max(cosA, 0.0), 24.0) * 0.30 + pow(max(cosA, 0.0), 260.0) * 1.6;
  sky += vec3(1.0, 0.92, 0.80) * glow;
  sky += vec3(18.0, 16.0, 13.0) * smoothstep(0.99994, 0.99998, cosA);
  // distant hills and a treeline just above the horizon, hazed; periodic
  // in azimuth (whole tiles around)
  float az = atan(d.x, d.z) * 0.477465;
  float hn = texture2D(uNoise, vec2(az, 0.31)).r;
  float hillH = 0.004 + 0.040 * hn * hn;
  float treeH = 0.0035 + 0.0075 * texture2D(uNoise, vec2(az * 9.0, 0.62)).g;
  vec3 hillCol = mix(uHorizon, vec3(0.24, 0.32, 0.38), 0.55);
  vec3 treeCol = mix(uHorizon, vec3(0.07, 0.12, 0.05), 0.78);
  float hill = 1.0 - smoothstep(hillH - 0.0015, hillH + 0.0015, y);
  float tree = 1.0 - smoothstep(treeH - 0.0008, treeH + 0.0008, y);
  sky = mix(sky, hillCol, hill * step(-0.02, y));
  sky = mix(sky, treeCol, tree * step(-0.02, y));
  // clouds: a flat layer; q = 1 is 45 degrees up
  if (y > 0.004) {
    vec2 q = d.xz / (y + 0.03);
    vec2 p = q * 0.30 + uTime * vec2(0.0025, 0.0009);
    float n = cloudNoise(p);
    float cover = smoothstep(uCloud, uCloud + 0.12, n);
    float thick = smoothstep(uCloud, uCloud + 0.30, n);
    vec2 toSun = normalize(uSunDir.xz + vec2(1e-4)) * 0.03;
    float lit = clamp((n - cloudNoise(p + toSun)) * 10.0 + 0.5, 0.0, 1.0);
    // bright thin edges, grey-blue undersides where thick, lit rims sunward
    vec3 cloudCol = mix(vec3(1.06, 1.03, 1.0), vec3(0.55, 0.60, 0.68), thick * 0.85);
    cloudCol += 0.30 * lit * (1.0 - thick);
    float fade = smoothstep(0.0, 0.10, y);
    sky = mix(sky, cloudCol, cover * fade * 0.97);
  }
  sky = mix(sky, uGround, smoothstep(-0.02, -0.12, y));
  gl_FragColor = vec4(sky, 1.0);
  #include <tonemapping_fragment>
  #include <colorspace_fragment>
}`;
export function makeSky(sunDir, noise, radius = 1900) {
  const uniforms = {
    uSunDir: { value: sunDir.clone().normalize() },
    uNoise: { value: noise },
    uTime: { value: 0 },
    uCloud: { value: 0.53 },           // coverage threshold: higher = fewer clouds
    uZenith: { value: new THREE.Color(0.075, 0.22, 0.66) },
    uHorizon: { value: new THREE.Color(0.60, 0.72, 0.90) },
    uGround: { value: new THREE.Color(0.09, 0.12, 0.06) },
  };
  const material = new THREE.ShaderMaterial({
    uniforms, vertexShader: SKY_VERT, fragmentShader: SKY_FRAG,
    side: THREE.BackSide, depthWrite: false, fog: false });
  const mesh = new THREE.Mesh(new THREE.SphereGeometry(radius, 48, 24), material);
  mesh.frustumCulled = false;
  mesh.renderOrder = -1;
  return { mesh, uniforms, update(dt) { uniforms.uTime.value += dt; } };
}
// Prefiltered environment from the sky: image-based light for every
// standard material (sky blue in the shade, a sun hot spot on the ball).
export function makeEnvironment(renderer, skyMesh) {
  const pmrem = new THREE.PMREMGenerator(renderer);
  const envScene = new THREE.Scene();
  envScene.add(skyMesh.clone());
  const rt = pmrem.fromScene(envScene, 0.02, 1, 5000);
  pmrem.dispose();
  return rt.texture;
}

// ---------- ground + pitch markings ----------
// One big plane: grass everywhere, mown stripes inside the pitch, and the
// IFAB markings as signed-distance functions in world metres, so the lines
// are crisp at any zoom and anti-aliased by their screen-space width.
const GROUND_FRAG = /* glsl */`
  {
    vec2 P = vWorldPos3.xz;
    float ax = abs(P.x), az = abs(P.y);
    // grass: tint, low-frequency mottling, mown stripes with a
    // view-dependent sheen (blades lean away from the mower; those leaning
    // from the viewer show their lit faces)
    float mottle = texture2D(uNoise, P * 0.009 + 0.3).r;
    float mottle2 = texture2D(uNoise, P * 0.06 + 0.7).g;
    float inPitch = step(ax, uHalfL + 2.5) * step(az, uHalfW + 2.5);
    float band = floor((P.x + uHalfL) / uStripeW);
    float parity = mod(band, 2.0) * 2.0 - 1.0;
    vec3 V = normalize(cameraPosition - vWorldPos3);
    float lean = parity * clamp(V.z * 1.6, -1.0, 1.0);
    float stripe = 1.0 + inPitch * (0.045 * parity + 0.075 * lean);
    vec3 grass = uTint * stripe * (1.0 + (mottle - 0.5) * 0.22 + (mottle2 - 0.5) * 0.10);
    grass = mix(grass * vec3(1.06, 1.0, 0.82), grass, inPitch);
    // worn turf: goalmouths and the centre
    float wear = exp(-(pow(max(ax - uHalfL + 4.5, 0.0), 2.0) * 0.08 + P.y * P.y * 0.012))
               + 0.35 * exp(-dot(P, P) * 0.012);
    grass = mix(grass, grass * vec3(1.18, 1.02, 0.70), clamp(wear, 0.0, 1.0) * (0.35 + 0.4 * mottle2));
    diffuseColor.rgb *= grass;
    // markings
    float lw = 0.12;
    vec2 Q = vec2(uHalfL - ax, P.y);   // from the nearer goal line inward
    float sd = abs(sdBox(P, vec2(uHalfL, uHalfW)));
    sd = min(sd, max(ax, az - uHalfW));
    sd = min(sd, abs(length(P) - 9.15));
    sd = min(sd, length(P) - 0.11);
    sd = min(sd, abs(sdBox(Q - vec2(8.25, 0.0), vec2(8.25, 20.16))));
    sd = min(sd, abs(sdBox(Q - vec2(2.75, 0.0), vec2(2.75, 9.16))));
    sd = min(sd, length(Q - vec2(11.0, 0.0)) - 0.11);
    sd = min(sd, max(abs(length(Q - vec2(11.0, 0.0)) - 9.15), 16.5 - Q.x));
    sd = min(sd, abs(length(vec2(Q.x, uHalfW - az)) - 1.0));
    sd = max(sd, max(ax - uHalfL, az - uHalfW) - lw * 0.5);
    float fw = fwidth(sd) * 0.8 + 1e-4;
    float line = 1.0 - smoothstep(lw * 0.5 - fw, lw * 0.5 + fw, sd);
    float lum = dot(sampledDiffuseColor.rgb, vec3(0.33));
    diffuseColor.rgb = mix(diffuseColor.rgb, uLine * (0.72 + 0.6 * lum), line * 0.94);
  }
`;
export function makeGround({ halfL, halfW, grass, noise, size = 4000 }) {
  const geo = new THREE.PlaneGeometry(size, size, 1, 1);
  geo.rotateX(-Math.PI / 2);
  const uv = geo.attributes.uv, pos = geo.attributes.position;
  for (let i = 0; i < uv.count; i++) uv.setXY(i, pos.getX(i), pos.getZ(i));   // metres
  const tile = 2.0;
  grass.map.repeat.set(1 / tile, 1 / tile);
  grass.normalMap.repeat.set(1 / tile, 1 / tile);
  const mat = new THREE.MeshStandardMaterial({
    map: grass.map, normalMap: grass.normalMap, normalScale: new THREE.Vector2(0.55, 0.55),
    roughness: 0.92, metalness: 0 });
  const uniforms = {
    uHalfL: { value: halfL }, uHalfW: { value: halfW },
    uStripeW: { value: 2 * halfL / 18 },
    uNoise: { value: noise },
    uTint: { value: new THREE.Color(1.0, 1.0, 1.0) },
    uLine: { value: new THREE.Color(0.95, 0.95, 0.93) },
  };
  mat.onBeforeCompile = shader => {
    Object.assign(shader.uniforms, uniforms);
    shader.vertexShader = 'varying vec3 vWorldPos3;\n' + shader.vertexShader.replace(
      '#include <fog_vertex>',
      '#include <fog_vertex>\n  vWorldPos3 = (modelMatrix * vec4(transformed, 1.0)).xyz;');
    shader.fragmentShader = `
uniform float uHalfL, uHalfW, uStripeW;
uniform sampler2D uNoise;
uniform vec3 uTint, uLine;
varying vec3 vWorldPos3;
float sdBox(vec2 p, vec2 b) {
  vec2 q = abs(p) - b;
  return length(max(q, 0.0)) + min(max(q.x, q.y), 0.0);
}
` + shader.fragmentShader.replace('#include <map_fragment>', '#include <map_fragment>\n' + GROUND_FRAG);
  };
  mat.customProgramCacheKey = () => 'sv-ground';
  const mesh = new THREE.Mesh(geo, mat);
  mesh.receiveShadow = true;
  mesh.frustumCulled = false;
  mesh.userData.uniforms = uniforms;
  return mesh;
}

// ---------- goals ----------
// Regulation 7.32 x 2.44 m, 12 cm round posts, classic elbow net supports:
// the top net runs back 0.9 m level with the bar, then the back net slopes
// down to a ground bar 2 m behind the line.
function tube(r, a, b, segs = 12) {
  const from = new THREE.Vector3(...a), to = new THREE.Vector3(...b);
  const len = from.distanceTo(to);
  const geo = new THREE.CylinderGeometry(r, r, len, segs, 1, false);
  const dir = to.clone().sub(from).normalize();
  const q = new THREE.Quaternion().setFromUnitVectors(new THREE.Vector3(0, 1, 0), dir);
  geo.applyQuaternion(q);
  geo.translate((from.x + to.x) / 2, (from.y + to.y) / 2, (from.z + to.z) / 2);
  return geo;
}
// grid patch: point(u, v) -> [x, y, z], uv(u, v) -> [s, t] in metres
function patch(nu, nv, point, uvOf) {
  const g = new THREE.PlaneGeometry(1, 1, nu, nv);
  const pos = g.attributes.position, uv = g.attributes.uv;
  for (let i = 0; i < pos.count; i++) {
    const u = uv.getX(i), v = uv.getY(i);
    const p = point(u, v), t = uvOf(u, v);
    pos.setXYZ(i, p[0], p[1], p[2]);
    uv.setXY(i, t[0], t[1]);
  }
  g.computeVertexNormals();
  return g;
}
function buildGoal(postMat, netMat) {
  const W = 7.32, H = 2.44, R = 0.06, DT = 0.9, DB = 2.0;
  const hz = W / 2 + R;            // post centrelines
  const frame = [
    tube(R, [0, -0.05, -hz], [0, H + R, -hz], 16),
    tube(R, [0, -0.05, hz], [0, H + R, hz], 16),
    tube(R, [0, H + R, -hz - R], [0, H + R, hz + R], 16),
  ];
  for (const s of [-1, 1]) {
    frame.push(tube(0.032, [0.02, H + R, s * hz], [DT, H + R, s * hz]));
    frame.push(tube(0.032, [DT, H + R, s * hz], [DB, 0.04, s * hz]));
  }
  frame.push(tube(0.025, [DB, 0.04, -hz], [DB, 0.04, hz]));
  const frameMesh = new THREE.Mesh(mergeGeometries(frame), postMat);
  frameMesh.castShadow = true;
  const sag = (u, v) => Math.sin(Math.PI * u) * (0.25 + 0.75 * v);
  const nets = [
    // top: from the bar (v=0) back to the rear edge (v=1), sagging
    patch(24, 6, (u, v) => [R + v * (DT - R), H + 0.03 - 0.09 * sag(u, v), -W / 2 + u * W],
                 (u, v) => [u * W, v * DT]),
    // back: rear top edge down to the ground bar, bellying outward
    patch(24, 10, (u, v) => [DT + v * (DB - DT) + 0.10 * Math.sin(Math.PI * u) * Math.sin(Math.PI * v),
                             (H + 0.03) * (1 - v), -W / 2 + u * W],
                  (u, v) => [u * W, v * Math.hypot(DB - DT, H)]),
  ];
  for (const s of [-1, 1]) {
    nets.push(patch(10, 8, (u, v) => [(1 - v) * u * DB + v * u * DT, v * (H + 0.03), s * (W / 2 + 0.02)],
                           (u, v) => [u * DB, v * H]));
  }
  const netMesh = new THREE.Mesh(mergeGeometries(nets), netMat);
  const g = new THREE.Group();
  g.add(frameMesh, netMesh);
  return g;
}
export function buildGoals(halfL, netTex) {
  const postMat = new THREE.MeshStandardMaterial({ color: 0xf4f4f1, roughness: 0.3, metalness: 0.05 });
  netTex.repeat.set(2, 2);                       // uv in metres, tile 0.5 m
  const netMat = new THREE.MeshStandardMaterial({
    map: netTex, color: 0xeeeeee, transparent: true, side: THREE.DoubleSide,
    depthWrite: false, roughness: 0.9, metalness: 0, alphaTest: 0.03 });
  const group = new THREE.Group();
  for (const sign of [-1, 1]) {
    const goal = buildGoal(postMat, netMat);
    goal.position.x = sign * halfL;
    goal.rotation.y = sign > 0 ? 0 : Math.PI;
    group.add(goal);
  }
  return group;
}

// ---------- the player body ----------
// Measurements taken once from the bind pose (clips space: x lateral, z up,
// front = -y) and stored as vertex attributes, so the kit and skin shaders
// can place trims, hair and a face without any texture painting:
//   aBind  bind-pose position
//   aTrim  (distance to the collar opening, distance to the nearest cuff)
function weldIds(geo) {
  const pos = geo.attributes.position, ids = new Int32Array(pos.count), seen = new Map();
  for (let i = 0; i < pos.count; i++) {
    const k = `${Math.round(pos.getX(i) * 2e4)},${Math.round(pos.getY(i) * 2e4)},${Math.round(pos.getZ(i) * 2e4)}`;
    let w = seen.get(k);
    if (w === undefined) { w = seen.size; seen.set(k, w); }
    ids[i] = w;
  }
  return { ids, count: seen.size };
}
function boundaryLoops(geo) {
  const { ids, count } = weldIds(geo);
  const pos = geo.attributes.position;
  const index = geo.index ? geo.index.array : Uint32Array.from({ length: pos.count }, (_, i) => i);
  const edges = new Map();
  const key = (a, b) => a < b ? a * count + b : b * count + a;
  for (let t = 0; t < index.length; t += 3) {
    const a = ids[index[t]], b = ids[index[t + 1]], c = ids[index[t + 2]];
    for (const [p, q] of [[a, b], [b, c], [c, a]]) {
      if (p === q) continue;
      const k = key(p, q);
      edges.set(k, (edges.get(k) || 0) + 1);
    }
  }
  const parent = new Map();
  const find = x => { while (parent.get(x) !== x) { parent.set(x, parent.get(parent.get(x))); x = parent.get(x); } return x; };
  const verts = new Set();
  for (const [k, n] of edges) {
    if (n !== 1) continue;
    const a = Math.floor(k / count), b = k % count;
    for (const v of [a, b]) if (!parent.has(v)) parent.set(v, v);
    const ra = find(a), rb = find(b);
    if (ra !== rb) parent.set(ra, rb);
    verts.add(a); verts.add(b);
  }
  const wpos = new Float32Array(count * 3);
  for (let i = 0; i < pos.count; i++) {
    const w = ids[i];
    wpos[w * 3] = pos.getX(i); wpos[w * 3 + 1] = pos.getY(i); wpos[w * 3 + 2] = pos.getZ(i);
  }
  const loops = new Map();
  for (const v of verts) {
    const r = find(v);
    if (!loops.has(r)) loops.set(r, []);
    loops.get(r).push(v);
  }
  return [...loops.values()].map(vs => {
    const c = [0, 0, 0];
    for (const v of vs) { c[0] += wpos[v * 3]; c[1] += wpos[v * 3 + 1]; c[2] += wpos[v * 3 + 2]; }
    return { vs, c: c.map(x => x / vs.length), wpos };
  });
}
// atlas bands (fractions of v), matching kitTexture() in the viewer
const BAND = { shirt: [0, 0.397], shorts: [0.397, 0.567], sock: [0.567, 0.760] };

export function prepareBody(kitGeo, skinGeo, eyeGeo = null) {
  const pos = kitGeo.attributes.position, uv = kitGeo.attributes.uv;
  const loops = boundaryLoops(kitGeo).filter(l => l.vs.length >= 6);
  const byTop = [...loops].sort((a, b) => b.c[2] - a.c[2]);
  const collar = byTop[0];
  const cuffs = loops.filter(l => l !== collar)
    .sort((a, b) => Math.abs(b.c[0]) - Math.abs(a.c[0])).slice(0, 2);
  const distTo = (x, y, z, loop) => {
    let best = Infinity;
    const w = loop.wpos;
    for (const v of loop.vs) {
      const dx = w[v * 3] - x, dy = w[v * 3 + 1] - y, dz = w[v * 3 + 2] - z;
      const d = dx * dx + dy * dy + dz * dz;
      if (d < best) best = d;
    }
    return Math.sqrt(best);
  };
  const trim = new Float32Array(pos.count * 2);
  let shortsMin = Infinity, shortsMax = -Infinity, sockTop = -Infinity, legY = 0, nLeg = 0, legX = 0;
  for (let i = 0; i < pos.count; i++) {
    const x = pos.getX(i), y = pos.getY(i), z = pos.getZ(i), v = uv.getY(i);
    trim[i * 2] = distTo(x, y, z, collar);
    trim[i * 2 + 1] = Math.min(...cuffs.map(c => distTo(x, y, z, c)));
    if (v > BAND.shorts[0] && v < BAND.shorts[1]) {
      shortsMin = Math.min(shortsMin, z); shortsMax = Math.max(shortsMax, z);
      legY += y; legX += Math.abs(x); nLeg++;
    }
    if (v > BAND.sock[0] && v < BAND.sock[1]) sockTop = Math.max(sockTop, z);
  }
  kitGeo.setAttribute('aTrim', new THREE.BufferAttribute(trim, 2));
  kitGeo.setAttribute('aBind', new THREE.BufferAttribute(pos.array.slice(), 3));

  // head: the skin's top 22 cm, measured over triangle areas so that the
  // result does not depend on how finely the face is tessellated
  const sp = skinGeo.attributes.position, sidx = skinGeo.index;
  let zMax = -Infinity;
  for (let i = 0; i < sp.count; i++) zMax = Math.max(zMax, sp.getZ(i));
  const zCut = zMax - 0.22;
  const nTri = sidx ? sidx.count / 3 : sp.count / 3;
  const vid = (t, k) => sidx ? sidx.getX(t * 3 + k) : t * 3 + k;
  const A = new THREE.Vector3(), B = new THREE.Vector3(), D = new THREE.Vector3();
  const tris = [];   // [cx, cy, cz, area] of every head triangle
  for (let t = 0; t < nTri; t++) {
    A.fromBufferAttribute(sp, vid(t, 0)); B.fromBufferAttribute(sp, vid(t, 1)); D.fromBufferAttribute(sp, vid(t, 2));
    if (A.z < zCut || B.z < zCut || D.z < zCut) continue;
    const cx = (A.x + B.x + D.x) / 3, cy = (A.y + B.y + D.y) / 3, cz = (A.z + B.z + D.z) / 3;
    B.sub(A); D.sub(A);
    tris.push([cx, cy, cz, B.cross(D).length() * 0.5]);
  }
  const c = [0, 0, 0]; let area = 0;
  for (const [x, y, z, a] of tris) { c[0] += a * x; c[1] += a * y; c[2] += a * z; area += a; }
  c[0] /= area; c[1] /= area; c[2] /= area;
  let r = 0, ey = 0, earArea = 0;
  for (const [x, y, z, a] of tris) {
    r += a * Math.hypot(x - c[0], y - c[1], z - c[2]);
    // ears: head skin more than 7 cm off the midline; their front/back
    // position places the lift in the hairline above them
    if (Math.abs(x - c[0]) > 0.07) { ey += a * y; earArea += a; }
  }
  r /= area;
  const earFr = earArea ? -(ey / earArea - c[1]) / r : -0.1;
  let nose = null, noseD = -Infinity, back = -Infinity, earTop = -Infinity;
  for (let i = 0; i < sp.count; i++) {
    if (sp.getZ(i) < zCut) continue;
    const dy = sp.getY(i) - c[1];
    if (-dy > noseD) { noseD = -dy; nose = [sp.getX(i), sp.getY(i), sp.getZ(i)]; }
    back = Math.max(back, dy);
    if (Math.abs(sp.getX(i) - c[0]) > 0.07) earTop = Math.max(earTop, sp.getZ(i));
  }
  skinGeo.setAttribute('aBind', new THREE.BufferAttribute(sp.array.slice(), 3));
  // eyeballs, when the asset has them: lateral offset from the midline,
  // depth and height of the right eye's centre, and the midline itself
  let eye = null;
  if (eyeGeo) {
    const ep = eyeGeo.attributes.position;
    const a = [0, 0, 0]; let na = 0;
    for (let i = 0; i < ep.count; i++) {
      if (ep.getX(i) < c[0]) continue;
      a[0] += ep.getX(i); a[1] += ep.getY(i); a[2] += ep.getZ(i); na++;
    }
    eye = [a[0] / na - c[0], a[1] / na, a[2] / na, c[0]];
  }
  return {
    kit: { legX: legX / nLeg, legY: legY / nLeg, shortsZ: [shortsMin, shortsMax], sockTop,
           collar: collar.c, cuffs: cuffs.map(c => c.c), loops: loops.length },
    head: { centre: c, radius: r, nose, frontExtent: noseD, backExtent: back, earFr, earTop, eye },
  };
}

const KIT_FRAG = /* glsl */`
  {
    float band = vKitUv.y;
    float isShirt = step(band, ${BAND.shirt[1]});
    float isShorts = step(${BAND.shorts[0]}, band) * step(band, ${BAND.shorts[1]});
    float isSock = step(${BAND.sock[0]}, band) * step(band, ${BAND.sock[1]});
    vec3 p = vBind;
    float fwC = fwidth(vTrim.x) + 2e-4, fwF = fwidth(vTrim.y) + 2e-4;
    float collar = (1.0 - smoothstep(0.021 - fwC, 0.021 + fwC, vTrim.x)) * isShirt;
    float cuff = (1.0 - smoothstep(0.030 - fwF, 0.030 + fwF, vTrim.y)) * isShirt;
    // shorts: a stripe down the outer seam and a hem band
    float ang = atan(p.y - uLegY, abs(p.x) - uLegX);
    float seam = (1.0 - smoothstep(0.10, 0.19, abs(ang))) * step(0.03, abs(p.x) - uLegX) * isShorts;
    float hem = (1.0 - smoothstep(uShortsZ.x + 0.014, uShortsZ.x + 0.026, p.z)) * isShorts;
    // socks: turnover at the top
    float sockBand = smoothstep(uSockTop - 0.070, uSockTop - 0.058, p.z) * isSock;
    float trim = max(max(collar, cuff), max(max(seam, hem), sockBand));
    diffuseColor.rgb = mix(diffuseColor.rgb, uTrim, trim * uTrimOn);
  }
`;
export function patchKitMaterial(mat, uniforms) {
  mat.onBeforeCompile = shader => {
    Object.assign(shader.uniforms, uniforms);
    shader.vertexShader = 'attribute vec3 aBind; attribute vec2 aTrim;\nvarying vec3 vBind; varying vec2 vTrim; varying vec2 vKitUv;\n'
      + shader.vertexShader.replace('#include <uv_vertex>',
        '#include <uv_vertex>\n  vBind = aBind; vTrim = aTrim; vKitUv = uv;');
    shader.fragmentShader = 'uniform vec3 uTrim; uniform float uLegX, uLegY, uSockTop, uTrimOn; uniform vec2 uShortsZ;\nvarying vec3 vBind; varying vec2 vTrim; varying vec2 vKitUv;\n'
      + shader.fragmentShader.replace('#include <map_fragment>', '#include <map_fragment>\n' + KIT_FRAG);
  };
  mat.customProgramCacheKey = () => 'sv-kit';
}

// Hair cap with a natural hairline (high on the forehead, over the ears,
// down to the nape), eyes, brows, a mouth and the shadow under the nose,
// all placed from the measured head centre and nose tip.
const HAIR_FN = /* glsl */`
float hairThr(float fr) {
  // hairline height (as a fraction of the head radius) around the head:
  // high on the forehead, down to the nape at the back, lifted over the ears
  float thr = mix(-0.40, 0.56, smoothstep(-1.0, 1.0, fr));
  return max(thr, 0.27 * (1.0 - smoothstep(0.12, 0.34, abs(fr - uEarFr))));
}
`;

const SKIN_FRAG = /* glsl */`
  {
    vec3 p = vBind;
    vec3 d = (p - uHeadC) / uHeadR;
    float ld = length(d);
    float headness = 1.0 - smoothstep(1.4, 1.7, ld);   // the crown sits ~1.15 radii up
    vec3 nd = d / max(ld, 1e-4);
    float fr = -nd.y;                      // facing front
    float el = nd.z;                       // elevation above the head centre
    // skin: gentle mottling and a hint of shine variation
    float mot = texture2D(uNoise, p.xz * 9.0 + p.y * 3.0).g;
    diffuseColor.rgb *= 0.95 + 0.10 * mot;
    roughnessFactor *= 0.92 + 0.16 * mot;
    // close-cropped hair: a cap that sits higher at the front than the back
    float thr = hairThr(fr);
    thr += (texture2D(uNoise, nd.xy * 2.5 + 0.2).b - 0.5) * 0.08;
    float hair = smoothstep(thr - 0.035, thr + 0.035, el) * headness;
    float dens = 0.82 + 0.18 * texture2D(uNoise, p.xz * 60.0).b;
    diffuseColor.rgb = mix(diffuseColor.rgb, uHair, hair * dens);
    roughnessFactor = mix(roughnessFactor, 0.62, hair);
    // face, in a frame on the nose tip: x lateral, z up
    float front = smoothstep(0.15, 0.45, fr) * headness;
    float fx = p.x - uNose.x, fz = p.z - uNose.z;
    // warmer cheeks and nose tip, slightly shinier T-zone
    float cheek = 0.0;
    for (int s = -1; s <= 1; s += 2) {
      vec2 c = vec2((fx - float(s) * 0.040) / 0.030, (fz + 0.010) / 0.024);
      cheek += 1.0 - smoothstep(0.4, 1.3, dot(c, c));
    }
    float noseTip = 1.0 - smoothstep(0.3, 1.2, length(vec2(fx / 0.014, fz / 0.014)));
    float flush = clamp(cheek * 0.8 + noseTip, 0.0, 1.0) * front;
    diffuseColor.rgb *= mix(vec3(1.0), vec3(1.07, 0.93, 0.90), flush);
    float tzone = (1.0 - smoothstep(0.012, 0.03, abs(fx))) * front;
    roughnessFactor -= 0.10 * tzone;
    for (int s = -1; s <= 1; s += 2) {
      float sx = float(s);
      // eye opening: an almond cut out of the lid shell, the outer corner a
      // touch higher; the eyeball mesh behind it shows through
      float ox = p.x - (uEyeC.w + sx * uEyeC.x), oz = p.z - uEyeC.z + 0.0008;   // lids sit a little low on the iris
      float ca = cos(sx * 0.06), sa = sin(sx * 0.06);
      vec2 o = vec2(ox * ca + oz * sa, -ox * sa + oz * ca);
      vec2 e = vec2(abs(o.x) / 0.0110, abs(o.y) / (o.y > 0.0 ? 0.0052 : 0.0043));
      float se = pow(e.x, 1.8) + pow(e.y, 1.8);
      if (uEyeOn > 0.5 && se < 1.0 && front > 0.5) discard;
      float socket = 1.0 - smoothstep(1.0, 2.4, se);
      diffuseColor.rgb *= 1.0 - 0.18 * socket * front;
      // lid margin and lashes: a dark rim just outside the opening, heavier on top
      float rim = (1.0 - smoothstep(1.0, 1.4, se)) * (o.y > 0.0 ? 1.0 : 0.55);
      diffuseColor.rgb = mix(diffuseColor.rgb, uHair * 1.2, rim * front * 0.8);
      // brow: a short bar, outer end lower
      float bx = fx - sx * 0.034, bz = fz - 0.056;
      float cb = cos(sx * 0.18), sb = sin(sx * 0.18);
      vec2 b = vec2((bx * cb + bz * sb) / 0.022, (-bx * sb + bz * cb) / 0.0038);
      float brow = 1.0 - smoothstep(0.85, 1.3, dot(b, b));
      diffuseColor.rgb = mix(diffuseColor.rgb, uHair * 1.3, brow * front * 0.9);
    }
    // lips: a darker upper lip, a fuller lower lip, the line between them
    vec2 ulip = vec2(fx / 0.020, (fz + 0.0255 + 0.06 * fx * fx / 0.020) / 0.0035);
    float upper = 1.0 - smoothstep(0.8, 1.3, dot(ulip, ulip));
    diffuseColor.rgb = mix(diffuseColor.rgb, diffuseColor.rgb * vec3(0.92, 0.72, 0.70), upper * front * 0.5);
    vec2 m = vec2(fx / 0.0235, (fz + 0.030 + 0.08 * fx * fx / 0.0235) / 0.0023);
    float mouth = 1.0 - smoothstep(0.8, 1.3, dot(m, m));
    vec2 lip = vec2(fx / 0.018, (fz + 0.0365) / 0.0050);
    float lower = 1.0 - smoothstep(0.8, 1.3, dot(lip, lip));
    diffuseColor.rgb = mix(diffuseColor.rgb, diffuseColor.rgb * vec3(1.05, 0.72, 0.68), lower * front * 0.6);
    diffuseColor.rgb = mix(diffuseColor.rgb, vec3(0.16, 0.06, 0.05), mouth * front * 0.85);
    roughnessFactor = mix(roughnessFactor, 0.40, (lower + upper) * front * 0.6);
    vec2 ns = vec2(fx / 0.013, (fz + 0.007) / 0.0032);
    float nostril = 1.0 - smoothstep(0.7, 1.4, dot(ns, ns));
    diffuseColor.rgb *= 1.0 - 0.45 * nostril * front;
  }
`;
export function patchSkinMaterial(mat, uniforms) {
  mat.onBeforeCompile = shader => {
    Object.assign(shader.uniforms, uniforms);
    shader.vertexShader = 'attribute vec3 aBind;\nvarying vec3 vBind;\n'
      + shader.vertexShader.replace('#include <uv_vertex>', '#include <uv_vertex>\n  vBind = aBind;');
    shader.fragmentShader = 'uniform vec3 uHeadC, uNose, uHair; uniform vec4 uEyeC; uniform float uHeadR, uEarFr, uEyeOn; uniform sampler2D uNoise;\nvarying vec3 vBind;\n'
      + HAIR_FN + shader.fragmentShader
        .replace('#include <roughnessmap_fragment>', '#include <roughnessmap_fragment>\n' + SKIN_FRAG);
  };
  mat.customProgramCacheKey = () => 'sv-skin';
}

// ---------- eyeballs ----------
// Each eyeball is a sphere in the asset. Sclera, iris, limbal ring and pupil
// are drawn from the angle between the surface point and the gaze axis (-y
// in bind space), so the eye looks straight ahead in every pose.
const EYE_FRAG = /* glsl */`
  {
    vec3 d = normalize(vEye);
    float ang = acos(clamp(-d.y, -1.0, 1.0));
    float around = atan(d.z, d.x) * 0.159155;
    vec3 sclera = vec3(0.55, 0.51, 0.48) * (1.0 - 0.35 * smoothstep(0.75, 1.5, ang));
    sclera = mix(sclera, vec3(0.50, 0.33, 0.30), 0.3 * smoothstep(0.95, 1.5, ang));
    float fib = texture2D(uNoise, vec2(around * 7.0, ang * 3.0)).g;
    vec3 iris = mix(vec3(0.24, 0.13, 0.06), vec3(0.09, 0.05, 0.03), smoothstep(0.15, 0.49, ang));
    iris *= 0.7 + 0.6 * fib;
    iris = mix(iris, vec3(0.03, 0.02, 0.015), smoothstep(0.43, 0.50, ang));
    iris = mix(iris, vec3(0.004), 1.0 - smoothstep(0.13, 0.17, ang));
    float inIris = 1.0 - smoothstep(0.49, 0.51, ang);
    diffuseColor.rgb = mix(sclera, iris, inIris);
    diffuseColor.rgb *= 1.0 - 0.4 * smoothstep(0.05, 0.7, d.z);   // the upper lid's shadow
    roughnessFactor = mix(0.22, 0.07, inIris);
  }
`;

export function patchEyeMaterial(mat, uniforms) {
  mat.onBeforeCompile = shader => {
    Object.assign(shader.uniforms, uniforms);
    shader.vertexShader = 'uniform vec4 uEyeC;\nvarying vec3 vEye;\n'
      + shader.vertexShader.replace('#include <uv_vertex>', '#include <uv_vertex>\n'
        + '  float sd = position.x > uEyeC.w ? 1.0 : -1.0;\n'
        + '  vEye = position - vec3(uEyeC.w + sd * uEyeC.x, uEyeC.y, uEyeC.z);');
    shader.fragmentShader = 'uniform sampler2D uNoise;\nvarying vec3 vEye;\n'
      + shader.fragmentShader
        .replace('#include <roughnessmap_fragment>', '#include <roughnessmap_fragment>\n' + EYE_FRAG);
  };
  mat.customProgramCacheKey = () => 'sv-eye';
}

// ---------- hair cap ----------
// A thin shell over the scalp in the asset. Its lower edge is cut by the same
// hairline as the painted scalp, a little higher and ragged, so the cap fades
// into the close-cropped paint underneath.
const HAIR_FRAG = /* glsl */`
  {
    vec3 nd = normalize(vBind - uHeadC);
    float fr = -nd.y, el = nd.z;
    float thr = hairThr(fr) + (texture2D(uNoise, nd.xy * 2.5 + 0.2).b - 0.5) * 0.08;
    float edge = el - thr;
    float frizz = texture2D(uNoise, vBind.xz * 160.0 + vBind.yy * 70.0).r;
    if (edge < 0.05 * frizz) discard;
    float strand = texture2D(uNoise, vBind.xz * 220.0 + vBind.yx * 130.0).g;
    diffuseColor.rgb = uHair * (0.75 + 0.6 * strand);
    roughnessFactor = 0.5 + 0.25 * strand;
  }
`;

export function patchHairMaterial(mat, uniforms) {
  mat.onBeforeCompile = shader => {
    Object.assign(shader.uniforms, uniforms);
    shader.vertexShader = 'varying vec3 vBind;\n'
      + shader.vertexShader.replace('#include <uv_vertex>', '#include <uv_vertex>\n  vBind = position;');
    shader.fragmentShader = 'uniform vec3 uHeadC, uHair; uniform float uHeadR, uEarFr; uniform sampler2D uNoise;\nvarying vec3 vBind;\n'
      + HAIR_FN + shader.fragmentShader
        .replace('#include <roughnessmap_fragment>', '#include <roughnessmap_fragment>\n' + HAIR_FRAG);
  };
  mat.customProgramCacheKey = () => 'sv-hair';
}

// ---------- shadows ----------
// Fit the sun's orthographic shadow frustum to a world-space box.
export function fitShadow(light, box, margin = 2) {
  const m = new THREE.Matrix4().lookAt(light.position, light.target.position, new THREE.Vector3(0, 1, 0));
  m.setPosition(light.position);
  const inv = m.invert();
  const min = new THREE.Vector3(Infinity, Infinity, Infinity), max = min.clone().negate();
  const p = new THREE.Vector3();
  for (let i = 0; i < 8; i++) {
    p.set(i & 1 ? box.max.x : box.min.x, i & 2 ? box.max.y : box.min.y, i & 4 ? box.max.z : box.min.z)
      .applyMatrix4(inv);
    min.min(p); max.max(p);
  }
  const cam = light.shadow.camera;
  cam.left = min.x - margin; cam.right = max.x + margin;
  cam.bottom = min.y - margin; cam.top = max.y + margin;
  cam.near = Math.max(0.5, -max.z - margin); cam.far = -min.z + margin;
  cam.updateProjectionMatrix();
}

// ---------- resolution governor ----------
// Start at the device's pixel ratio (capped) and step down while the frame
// rate stays low; never back up, so it cannot oscillate.
export class ResolutionGovernor {
  constructor(renderer, { max = Math.min(devicePixelRatio || 1, 2), min = 1, onChange = null } = {}) {
    this.renderer = renderer; this.dpr = max; this.min = min; this.onChange = onChange;
    this.acc = 0; this.n = 0; this.warm = 6;
    renderer.setPixelRatio(this.dpr);
  }
  tick(dt) {
    if (document.visibilityState !== 'visible' || dt > 0.25) return;
    if (this.warm > 0) { this.warm -= dt; return; }
    this.acc += dt; this.n++;
    if (this.acc < 3) return;
    const fps = this.n / this.acc;
    this.acc = 0; this.n = 0;
    if (fps < 45 && this.dpr > this.min) {
      this.dpr = Math.max(this.min, Math.round((this.dpr - 0.25) * 100) / 100);
      this.renderer.setPixelRatio(this.dpr);
      this.onChange?.(this.dpr, fps);
    }
  }
}
