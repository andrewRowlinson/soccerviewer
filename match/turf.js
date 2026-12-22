// Standing grass near the camera. From the stands the turf is a texture; from
// the touchline a texture is a picture of grass lying down. Here blades grow
// in a square that follows the point the camera looks at, finer in the middle
// and coarser round it, and shrink into the texture at its edge. They run the
// ground's own shader at their roots (graphics.js), so the mown stripes, the
// white lines and the shadows carry on up them.
import * as THREE from 'three';
import { patchGround } from './graphics.js';

const HIGH = 7;                       // m: a camera above this sees no blades
const PATCHES = [                     // side of the square m, tufts, blade height and width m
  { size: 9, count: 52000, tall: 0.030, wide: 0.0042 },
  { size: 30, count: 60000, tall: 0.034, wide: 0.0085 },
];

// a tuft: five blades of one bent strip each, leaning out from its middle.
// position.x is across the blade (-1..1), y up it (0..1), z the blade's number
function tuft(count, size) {
  const g = new THREE.InstancedBufferGeometry(), v = [], idx = [];
  for (let b = 0; b < 5; b++) {
    const o = v.length / 3;
    v.push(-1, 0, b, 1, 0, b, -0.75, 0.55, b, 0.75, 0.55, b, 0, 1, b);
    idx.push(o, o + 1, o + 2, o + 2, o + 1, o + 3, o + 2, o + 3, o + 4);
  }
  g.setAttribute('position', new THREE.Float32BufferAttribute(v, 3));
  g.setAttribute('normal', new THREE.Float32BufferAttribute(v.map((_, i) => (i % 3 === 1 ? 1 : 0)), 3));
  g.setAttribute('uv', new THREE.Float32BufferAttribute(new Float32Array(v.length / 3 * 2), 2));
  g.setIndex(idx);
  const at = new Float32Array(count * 4);
  for (let i = 0; i < count * 4; i++) at[i] = Math.random();
  for (let i = 0; i < count; i++) { at[i * 4] *= size; at[i * 4 + 1] *= size; }
  g.setAttribute('aAt', new THREE.InstancedBufferAttribute(at, 4));   // place in the square, two seeds
  g.instanceCount = count;
  return g;
}

const HEAD = /* glsl */`
attribute vec4 aAt;
uniform vec2 uCentre, uBlade;
uniform vec4 uInner;           // the finer square's centre and half side: this one stands back there
uniform float uSize;
uniform vec2 uBounds;
varying float vUp;
varying vec2 vRoot;
float hash1(float n) { return fract(sin(n) * 43758.5453); }
`;
const PLACE = /* glsl */`
  float up = position.y, bn = position.z;
  float s1 = hash1(aAt.z * 91.7 + bn * 7.31), s2 = hash1(aAt.w * 57.3 + bn * 3.17), s3 = hash1(aAt.z * 13.1 + aAt.w * 71.9 + bn);
  vec2 cell = mod(aAt.xy - uCentre, uSize) - 0.5 * uSize;      // wraps, so each tuft stays put as the square moves
  float turnB = 6.2831853 * s1;
  vec2 outw = vec2(cos(turnB), sin(turnB));
  vRoot = uCentre + cell + outw * uSize / 420.0 * (0.4 + s2);
  float edge = max(abs(cell.x), abs(cell.y)) / (0.5 * uSize);
  float grow = 1.0 - smoothstep(0.62, 1.0, edge + 0.25 * (s3 - 0.5));
  vec2 fromIn = abs(vRoot - uInner.xy);
  grow *= uInner.z > 0.0 ? smoothstep(0.55, 0.8, max(fromIn.x, fromIn.y) / uInner.z) : 1.0;
  grow *= step(abs(vRoot.x), uBounds.x) * step(abs(vRoot.y), uBounds.y);
  float away = distance(cameraPosition, vec3(vRoot.x, 0.0, vRoot.y));
  float tall = uBlade.x * (0.6 + 0.8 * s2) * grow;
  float wide = max(uBlade.y * (0.7 + 0.6 * s3), away * 0.0007) * step(0.001, grow);
  float bend = up * up * tall * (0.35 + 0.9 * s3);
  vec2 across = vec2(-outw.y, outw.x);
  vec2 xz = vRoot + outw * bend + across * position.x * wide * 0.5 * (1.0 - 0.35 * up);
  vec3 transformed = vec3(xz.x, tall * up * (1.0 - 0.25 * s3 * up), xz.y);
  vUp = up;
`;

// createTurf({ scene, ground, pitch }) -> { update(camera), setVisible(on), shed() }
//   shed: gives the blades up for good on a machine too slow for them; true if
//   they were in the picture
export function createTurf({ scene, ground, pitch }) {
  const own = ground.userData.uniforms, group = new THREE.Group();
  const patches = PATCHES.map((p, i) => {
    const uniforms = {
      uCentre: { value: new THREE.Vector2() }, uSize: { value: p.size }, uBlade: { value: new THREE.Vector2(p.tall, p.wide) },
      uInner: { value: new THREE.Vector4(0, 0, i ? PATCHES[i - 1].size / 2 : 0, 0) },
      uBounds: { value: new THREE.Vector2(pitch.HALF_L + 5, pitch.HALF_W + 4.5) },
    };
    const mat = new THREE.MeshStandardMaterial({ map: ground.material.map, roughness: 0.75, metalness: 0, side: THREE.DoubleSide });
    mat.onBeforeCompile = shader => {
      Object.assign(shader.uniforms, uniforms);
      patchGround(shader, own);
      shader.vertexShader = HEAD + shader.vertexShader
        .replace('#include <begin_vertex>', PLACE + `
  #ifdef USE_MAP
    vMapUv = vRoot * 0.5;
  #endif`)
        // lit as the ground is, but for a little of the blade's own lean
        .replace('#include <beginnormal_vertex>', `
  float lt = 6.2831853 * hash1(aAt.z * 91.7 + position.z * 7.31);
  vec3 objectNormal = normalize(vec3(cos(lt) * 0.35, 1.0, sin(lt) * 0.35));`)
        .replace(/vWorldPos3 = [^;]*;/, 'vWorldPos3 = vec3(vRoot.x, 0.0, vRoot.y);');
      shader.fragmentShader = 'varying float vUp;\n' + shader.fragmentShader
        // the two faces of a blade are lit alike
        .replace('#include <normal_fragment_begin>', 'float faceDirection = 1.0;\n  vec3 normal = normalize(vNormal);\n  vec3 nonPerturbedNormal = normal;')
        // dark at the root, where its neighbours shade it, pale at the tip
        .replace('#include <color_fragment>', '#include <color_fragment>\n  diffuseColor.rgb *= mix(vec3(0.50, 0.54, 0.45), vec3(1.42, 1.34, 1.15), vUp);');
    };
    mat.customProgramCacheKey = () => 'sv-turf';
    const mesh = new THREE.Mesh(tuft(p.count, p.size), mat);
    mesh.frustumCulled = false; mesh.receiveShadow = true;
    group.add(mesh);
    return { uniforms, size: p.size };
  });
  scene.add(group);

  let on = true, tooSlow = false;
  const look = new THREE.Vector3();
  function update(camera) {
    group.visible = on && !tooSlow && camera.position.y < HIGH;
    if (!group.visible) return;
    camera.getWorldDirection(look);
    const flat = Math.hypot(look.x, look.z) || 1;
    // where the view meets the turf, but never so far that the foreground goes bare
    const reach = look.y < -0.02 ? camera.position.y / -look.y * flat : Infinity;
    for (const { uniforms, size } of patches) {
      const d = Math.min(reach, size * 0.27);
      uniforms.uCentre.value.set(camera.position.x + look.x / flat * d, camera.position.z + look.z / flat * d);
    }
    patches[1].uniforms.uInner.value.x = patches[0].uniforms.uCentre.value.x;
    patches[1].uniforms.uInner.value.y = patches[0].uniforms.uCentre.value.y;
  }
  return { update, setVisible(v) { on = v; }, group,
           shed() { if (!group.visible) return false; tooSlow = true; console.warn('[gfx] slow: standing grass off'); return true; } };
}
