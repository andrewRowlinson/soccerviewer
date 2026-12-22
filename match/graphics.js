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
  // seen from the players the ground is sunlit turf, far brighter than the
  // dome's own lower half: without its bounce, thighs, chins and the
  // undersides of arms go nearly black
  const ground = skyMesh.material.uniforms.uGround.value, own = ground.clone();
  ground.setRGB(0.30, 0.34, 0.17);
  const rt = pmrem.fromScene(envScene, 0.02, 1, 5000);
  ground.copy(own);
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
    // the mower's edges wander a few cm and blur where the bent blades mix
    float across = (P.x + uHalfL) / uStripeW + (mottle2 - 0.5) * 0.05;
    float tri = abs(fract(across * 0.5 + 0.25) - 0.5) * 4.0 - 1.0;      // -1..1, zero on the edges
    float parity = clamp(tri * uStripeW / 0.35, -1.0, 1.0);
    // and it crosses the pitch as well, more faintly
    float cross_ = clamp((abs(fract(P.y / (2.0 * uStripeW)) - 0.5) * 4.0 - 1.0) * uStripeW / 0.35, -1.0, 1.0);
    vec3 V = normalize(cameraPosition - vWorldPos3);
    float lean = parity * clamp(V.z * 1.6, -1.0, 1.0);
    float stripe = 1.0 + inPitch * (0.068 * parity + 0.110 * lean + 0.022 * cross_);
    vec3 grass = uTint * stripe * (1.0 + (mottle - 0.5) * 0.22 + (mottle2 - 0.5) * 0.10);
    // no lawn is one green: drier and lusher drifts metres across, and fine flecks
    float drift = texture2D(uNoise, P * 0.021 + 0.11).g * 0.6 + texture2D(uNoise, P.yx * 0.11 + 0.5).r * 0.4;
    grass *= mix(vec3(0.90, 0.97, 0.92), vec3(1.13, 1.04, 0.94), smoothstep(0.25, 0.75, drift));
    grass *= 0.94 + 0.12 * texture2D(uNoise, P * 0.9).b;
    grass = mix(grass * vec3(1.06, 1.0, 0.82), grass, inPitch);
    // worn turf: goalmouths and the centre
    float wear = exp(-(pow(max(ax - uHalfL + 4.5, 0.0), 2.0) * 0.08 + P.y * P.y * 0.012))
               + 0.35 * exp(-dot(P, P) * 0.012);
    grass = mix(grass, grass * vec3(1.18, 1.02, 0.70), clamp(wear, 0.0, 1.0) * (0.35 + 0.4 * mottle2));
    diffuseColor.rgb *= grass;
    // paving round the outside of the stands, when there are stands
    // (stadium.js sets uPaved: half length, half width, corner radius, the
    // outer wall's offset)
    if (uPaved.w > 0.0) {
      float d = sdBox(P, uPaved.xy - uPaved.z) - uPaved.z - uPaved.w;
      float paved = smoothstep(-1.0, 0.0, d) * (1.0 - smoothstep(17.6, 18.0, d));
      vec2 g = abs(fract(P / 3.0) - 0.5), gw = fwidth(P / 3.0);
      float joint = max(smoothstep(0.49 - gw.x, 0.49, g.x), smoothstep(0.49 - gw.y, 0.49, g.y))
                  * clamp(1.0 - max(gw.x, gw.y) * 6.0, 0.0, 1.0);
      // the wall grounds itself with a soft shadow at its foot
      vec3 slab = vec3(0.30, 0.295, 0.28) * (0.9 + 0.3 * mottle2) * (1.0 - 0.3 * joint) * (1.0 - 0.45 * exp(-max(d, 0.0) * 0.6));
      diffuseColor.rgb = mix(diffuseColor.rgb, slab, paved);
    }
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
    diffuseColor.rgb = mix(diffuseColor.rgb, uLine * (0.88 + 0.6 * lum), line * 0.96);
    // the sky the ball hides from this spot: all of it where it rests, and
    // less with the square of its height as it rises
    vec3 toBall = uBall.xyz - vec3(vWorldPos3.x, 0.0, vWorldPos3.z);
    float far = max(length(toBall), 1e-3);
    diffuseColor.rgb *= 1.0 - 0.62 * min(1.0, uBall.w * uBall.w * toBall.y / (far * far * far));
  }
`;
// the ground's colours and markings on a standard material (the turf's
// standing blades, turf.js, run it too)
export function patchGround(shader, uniforms) {
  Object.assign(shader.uniforms, uniforms);
  shader.vertexShader = 'varying vec3 vWorldPos3;\n' + shader.vertexShader.replace(
    '#include <fog_vertex>',
    '#include <fog_vertex>\n  vWorldPos3 = (modelMatrix * vec4(transformed, 1.0)).xyz;');
  shader.fragmentShader = `
uniform float uHalfL, uHalfW, uStripeW;
uniform sampler2D uNoise;
uniform vec3 uTint, uLine;
uniform vec4 uPaved, uBall;
varying vec3 vWorldPos3;
float sdBox(vec2 p, vec2 b) {
  vec2 q = abs(p) - b;
  return length(max(q, 0.0)) + min(max(q.x, q.y), 0.0);
}
` + shader.fragmentShader.replace('#include <map_fragment>', '#include <map_fragment>\n' + GROUND_FRAG);
  // the haze's pale blue is right across the pitch, but at the skyline it
  // drew a white seam under the trees: far ground fades to their colour
  shader.fragmentShader = shader.fragmentShader.replace('#include <fog_fragment>', `
  float haze = 1.0 - exp(-fogDensity * fogDensity * vFogDepth * vFogDepth);
  vec3 hazeCol = mix(fogColor, vec3(0.47, 0.54, 0.52), smoothstep(150.0, 900.0, vFogDepth));
  gl_FragColor.rgb = mix(gl_FragColor.rgb, hazeCol, haze);`);
}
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
    uPaved: { value: new THREE.Vector4(0, 0, 0, 0) },   // (w defaults to 1)
    uBall: { value: new THREE.Vector4(0, 1, 0, 0) },    // the ball's centre and radius (ball.js)
    uTint: { value: new THREE.Color(1.28, 1.16, 1.0) },
    uLine: { value: new THREE.Color(0.95, 0.95, 0.93) },
  };
  mat.onBeforeCompile = shader => patchGround(shader, uniforms);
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
  const wpos = new Float32Array(count * 3), wv = new Float32Array(count);
  const uvA = geo.attributes.uv;
  for (let i = 0; i < pos.count; i++) {
    const w = ids[i];
    wpos[w * 3] = pos.getX(i); wpos[w * 3 + 1] = pos.getY(i); wpos[w * 3 + 2] = pos.getZ(i);
    wv[w] = uvA.getY(i);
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
    let v = 0;
    for (const w of vs) v += wv[w];
    return { vs, c: c.map(x => x / vs.length), wpos, v: v / vs.length };
  });
}
// atlas bands (fractions of v), matching kitTexture() in the viewer
const BAND = { shirt: [0, 0.397], shorts: [0.397, 0.567], sock: [0.567, 0.760] };

export function prepareBody(kitGeo) {
  const pos = kitGeo.attributes.position, uv = kitGeo.attributes.uv;
  const loops = boundaryLoops(kitGeo).filter(l => l.vs.length >= 6);
  // the shirt's openings are the loops in the shirt band: the collar is the
  // highest, the cuffs the two furthest from the midline. The hem, shorts
  // and sock openings sit in other bands or on the midline, so none of
  // them qualifies.
  const shirtLoops = loops.filter(l => l.v < BAND.shirt[1]);
  const collar = [...shirtLoops].sort((a, b) => b.c[2] - a.c[2])[0];
  const cuffs = shirtLoops.filter(l => l !== collar)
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
  let sockTop = -Infinity;
  for (let i = 0; i < pos.count; i++) {
    const x = pos.getX(i), y = pos.getY(i), z = pos.getZ(i), v = uv.getY(i);
    trim[i * 2] = distTo(x, y, z, collar);
    trim[i * 2 + 1] = Math.min(...cuffs.map(c => distTo(x, y, z, c)));
    if (v > BAND.sock[0] && v < BAND.sock[1]) sockTop = Math.max(sockTop, z);
  }
  kitGeo.setAttribute('aTrim', new THREE.BufferAttribute(trim, 2));
  kitGeo.setAttribute('aBind', new THREE.BufferAttribute(pos.array.slice(), 3));
  return {
    kit: { sockTop, collar: collar.c, cuffs: cuffs.map(c => c.c), loops: loops.length },
  };
}

const KIT_FRAG = /* glsl */`
  {
    float band = vKitUv.y;
    float isShirt = step(band, ${BAND.shirt[1]});
    float isSock = step(${BAND.sock[0]}, band) * step(band, ${BAND.sock[1]});
    vec3 p = vBind;
    float fwC = fwidth(vTrim.x) + 2e-4, fwF = fwidth(vTrim.y) + 2e-4;
    float collar = (1.0 - smoothstep(0.021 - fwC, 0.021 + fwC, vTrim.x)) * isShirt;
    float cuff = (1.0 - smoothstep(0.030 - fwF, 0.030 + fwF, vTrim.y)) * isShirt;
    // (the shorts' seam stripe and hem band are painted into the atlas)
    // socks: turnover at the top
    float sockBand = smoothstep(uSockTop - 0.070, uSockTop - 0.058, p.z) * isSock;
    // a striped strip (kits.js): the second colour over the first, so the
    // number stays on top. In the bind pose x runs to the player's left
    float ax = abs(p.x), fwX = fwidth(p.x) + 1e-4;
    // the sleeve is its own piece of the atlas, below the hem; the cap of the
    // shoulder it is sewn to belongs to the body, cut along a slanting seam
    float cap = ax + 0.35 * (p.z - 1.42), fwCap = fwidth(cap) + 1e-4;
    float sleeve = max(step(0.338, band), max(smoothstep(0.192 - fwCap, 0.192 + fwCap, cap), step(0.19, ax)) * step(1.33, p.z));
    // the stripe under the arm narrows to nothing at the armpit
    float flank = mix(0.154, 0.195, smoothstep(1.20, 1.34, p.z));
    float torso = 1.0 - smoothstep(0.058 - fwX, 0.058 + fwX, ax) + smoothstep(flank - fwX, flank + fwX, ax);
    // shirt and shorts pass through each other at the waist, which one colour
    // hides: both are striped above one level line and plain below it
    float fwZ = fwidth(p.z) + 1e-4;
    torso *= step(band, ${BAND.shorts[1]}) * smoothstep(0.985 - fwZ, 0.985 + fwZ, p.z);
    float second = mix(torso, step(p.x, 0.0), sleeve * isShirt) * uStripeOn;
    second *= 1.0 - smoothstep(0.05, 0.25, distance(diffuseColor.rgb, uShirt));
    diffuseColor.rgb = mix(diffuseColor.rgb, uStripe, clamp(second, 0.0, 1.0));
    float trim = max(collar, max(cuff, sockBand) * (1.0 - uStripeOn));
    diffuseColor.rgb = mix(diffuseColor.rgb, uTrim, trim * uTrimOn);
  }
`;
// Where the sun only grazes a body, its facets shadow each other: diagonal
// steps up the shirt along the edge of the shade. The shadow is looked up
// from a point off the surface, and there it stands further off (2.5 cm in
// full sun, 8 cm where the light turns away)
export function softenTerminator(shader) {
  const from = 'shadowWorldNormal * directionalLightShadows[ i ].shadowNormalBias';
  shader.vertexShader = shader.vertexShader.replace('#include <shadowmap_vertex>',
    THREE.ShaderChunk.shadowmap_vertex.replace(from, from + ` * ( 1.0 + 2.2 * smoothstep( 0.75, 0.15,
      - dot( shadowWorldNormal, normalize( vec3( directionalShadowMatrix[ i ][0][2], directionalShadowMatrix[ i ][1][2], directionalShadowMatrix[ i ][2][2] ) ) ) ) )`));
}
export function patchKitMaterial(mat, uniforms) {
  mat.onBeforeCompile = shader => {
    softenTerminator(shader);
    Object.assign(shader.uniforms, uniforms);
    shader.vertexShader = 'attribute vec3 aBind; attribute vec2 aTrim;\nvarying vec3 vBind; varying vec2 vTrim; varying vec2 vKitUv;\n'
      + shader.vertexShader.replace('#include <uv_vertex>',
        '#include <uv_vertex>\n  vBind = aBind; vTrim = aTrim; vKitUv = uv;');
    shader.fragmentShader = 'uniform vec3 uTrim, uShirt, uStripe; uniform float uSockTop, uTrimOn, uStripeOn;\nvarying vec3 vBind; varying vec2 vTrim; varying vec2 vKitUv;\n'
      + shader.fragmentShader.replace('#include <map_fragment>', '#include <map_fragment>\n' + KIT_FRAG);
  };
  mat.customProgramCacheKey = () => 'sv-kit';
}

// The sleeve and the body of the shirt are separate pieces, and a bent arm
// opens a chink between them at the armpit. The skin that lies under the
// shirt there takes the shirt's colour, so the chink reads as cloth
export function patchSkinMaterial(mat, uniforms) {
  mat.onBeforeCompile = shader => {
    softenTerminator(shader);
    Object.assign(shader.uniforms, uniforms);
    shader.vertexShader = 'varying vec3 vSkinBind;\n' + shader.vertexShader.replace('#include <uv_vertex>',
      '#include <uv_vertex>\n  vSkinBind = position;');
    shader.fragmentShader = 'uniform vec3 uShirt, uStripe; uniform float uStripeOn;\nvarying vec3 vSkinBind;\n'
      + shader.fragmentShader.replace('#include <map_fragment>', `#include <map_fragment>
  if (abs(vSkinBind.x) > 0.10 && abs(vSkinBind.x) < 0.215 && vSkinBind.z > 1.29 && vSkinBind.z < 1.46)
    diffuseColor.rgb = vSkinBind.x < 0.0 && uStripeOn > 0.5 ? uStripe : uShirt;`);
  };
  mat.customProgramCacheKey = () => 'sv-skin';
}

// ---------- the ball ----------
// The model is a plain sphere with a football printed on it. Its pattern is
// the standard one, 12 pentagons and 20 hexagons square to the model's axes,
// so the seams are worked out here from the direction of each point: sharp at
// any zoom, with grooves and puffed panels for the light to catch. From afar,
// where a seam is thinner than a pixel, the print takes over
const BALL_HEAD = /* glsl */`
varying vec3 vBallDir, vBallWorld;
uniform mat3 normalMatrix;
const float GR = 1.6180340;
vec3 best1, best2; float s1, s2;
void panel(vec3 d, vec3 c) {
  float s = dot(d, c);
  if (s > s1) { s2 = s1; best2 = best1; s1 = s; best1 = c; }
  else if (s > s2) { s2 = s; best2 = c; }
}
// a panel's centre over its distance from the ball's middle: the greatest
// dot product is the panel a point lies on, and equal ones are a seam
void panels(vec3 d) {
  s1 = s2 = -9.0; best1 = best2 = vec3(0.0);
  const float P = 0.5257311 / 2.32744, H = 0.3568221 / 2.26728, C = 0.5773503 / 2.26728;
  for (int i = 0; i < 4; i++) {
    float a = (i & 1) == 0 ? 1.0 : -1.0, b = (i & 2) == 0 ? 1.0 : -1.0;
    panel(d, vec3(0.0, a, b * GR) * P); panel(d, vec3(a, b * GR, 0.0) * P); panel(d, vec3(b * GR, 0.0, a) * P);
    vec2 h = vec2(a, b * GR * GR) * H;
    panel(d, vec3(h.x, 0.0, h.y)); panel(d, vec3(0.0, h.y, h.x)); panel(d, vec3(h.y, h.x, 0.0));
    panel(d, vec3(a, b, 1.0) * C); panel(d, vec3(a, b, -1.0) * C);
  }
}
float grain(vec3 p) {
  vec3 i = floor(p), f = fract(p); f = f * f * (3.0 - 2.0 * f);
  #define GH(o) fract(sin(dot(i + o, vec3(127.1, 311.7, 74.7))) * 43758.5453)
  return mix(mix(mix(GH(vec3(0,0,0)), GH(vec3(1,0,0)), f.x), mix(GH(vec3(0,1,0)), GH(vec3(1,1,0)), f.x), f.y),
             mix(mix(GH(vec3(0,0,1)), GH(vec3(1,0,1)), f.x), mix(GH(vec3(0,1,1)), GH(vec3(1,1,1)), f.x), f.y), f.z);
}
`;
export function patchBall(mat) {
  mat.onBeforeCompile = shader => {
    softenTerminator(shader);
    shader.vertexShader = 'varying vec3 vBallDir, vBallWorld;\n' + shader.vertexShader.replace('#include <fog_vertex>',
      '#include <fog_vertex>\n  vBallDir = position; vBallWorld = (modelMatrix * vec4(position, 1.0)).xyz;');
    shader.fragmentShader = BALL_HEAD + shader.fragmentShader
      .replace('#include <map_fragment>', `#include <map_fragment>
  vec3 bd = normalize(vBallDir);
  panels(bd);
  vec3 across = best1 - best2;
  float seam = (s1 - s2) / length(across);                      // to the nearest seam, in ball radii
  float px = length(fwidth(bd)) * 0.7, near = 1.0 - smoothstep(0.03, 0.08, px);
  bool black = dot(best1, best1) < 0.19;
  float line = 1.0 - smoothstep(0.010 - px * 0.5, 0.020 + px * 0.5, seam);
  vec3 skin = (black ? vec3(0.012) : vec3(0.86, 0.86, 0.84)) * (1.0 - 0.22 * exp(-seam / 0.035));
  diffuseColor.rgb = mix(diffuseColor.rgb, mix(skin, vec3(0.035), line), near);
  // the turf under it hides the sky from its underside
  diffuseColor.rgb *= mix(0.5, 1.0, smoothstep(0.0, 0.11, vBallWorld.y));`)
      .replace('#include <normal_fragment_maps>', `#include <normal_fragment_maps>
  {
    vec3 up = normalize(across - bd * dot(across, bd));           // uphill, away from the seam
    float x = seam / 0.024;
    float slope = 0.9 * x * exp(-x * x) + 0.20 * exp(-seam / 0.09);
    const float G = 95.0; const vec2 e = vec2(0.35, 0.0);
    float g0 = grain(bd * G);
    vec3 rough = vec3(grain(bd * G + e.xyy), grain(bd * G + e.yxy), grain(bd * G + e.yyx)) - g0;
    vec3 nb = bd - up * slope * near - rough * 0.16 * (1.0 - smoothstep(0.003, 0.009, px));
    normal = normalize(normalMatrix * nb);
  }`);
  };
  mat.customProgramCacheKey = () => 'sv-ball';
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
// rate stays low; never back up, so it cannot oscillate. shed(), when set, is
// asked first: true if it could switch some extra off instead.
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
    if (fps < 45 && this.shed?.()) return;
    if (fps < 45 && this.dpr > this.min) {
      this.dpr = Math.max(this.min, Math.round((this.dpr - 0.25) * 100) / 100);
      this.renderer.setPixelRatio(this.dpr);
      this.onChange?.(this.dpr, fps);
    }
  }
}
