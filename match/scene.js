// The stadium: the three.js scene, the viewing camera, the renderer with
// its resolution governor, the orbit controls, and the open air around the
// pitch (sun, sky dome, haze, one shadow map, the grass to the horizon,
// the goals). createScene({dpr, pitch}) builds it once; the pitch's size
// comes from pitch.js so the lines sit where the data says. The picture
// fills the window, or takes a video's size while a clip is recorded.
import * as THREE from 'three';
import { OrbitControls } from 'three/addons/controls/OrbitControls.js';
import { noiseTexture, grassTextures, netTexture, makeSky, makeEnvironment, makeGround,
         buildGoals, fitShadow, ResolutionGovernor } from './graphics.js';

export function createScene({ dpr, pitch }) {
  const { HALF_L, HALF_W } = pitch;
  // ---------- three.js scene ----------
  const scene = new THREE.Scene();
  scene.background = new THREE.Color(0x9fb8d4);     // until the sky dome is up
  const camera = new THREE.PerspectiveCamera(45, 2, 0.1, 3000);
  camera.position.set(0, 32, 48);
  const renderer = new THREE.WebGLRenderer({ antialias: true, powerPreference: 'high-performance' });
  // Neutral tone mapping rather than ACES: ACES deepens contrast and turns
  // navy kits near-black; Neutral leaves colours below ~0.8 alone and only
  // rolls off the sunlit whites and the sky.
  renderer.toneMapping = THREE.NeutralToneMapping;
  renderer.toneMappingExposure = 1.0;
  renderer.shadowMap.enabled = true;
  renderer.shadowMap.type = THREE.PCFSoftShadowMap;
  // render at device resolution, stepping down while the frame rate sags;
  // ?dpr= pins it (for measuring)
  const governor = new ResolutionGovernor(renderer, {
    max: dpr ? +dpr : Math.min(devicePixelRatio || 1, 2),
    min: dpr ? +dpr : 1,
    onChange: (dpr, fps) => console.warn(`[gfx] ${fps.toFixed(0)} fps: pixel ratio down to ${dpr}`) });
  document.body.appendChild(renderer.domElement);
  const controls = new OrbitControls(camera, renderer.domElement);
  controls.maxPolarAngle = Math.PI / 2 - 0.04;   // never orbit below the pitch
  controls.minDistance = 2;
  controls.maxDistance = 260;
  // The picture on the page: its size there in CSS pixels, and the shape
  // { w, h } it is held to while a clip is recorded (record.js), drawn at
  // exactly those pixels and shown as large as fits clear of the bar and the
  // view buttons.
  const picture = { width: 2, height: 2, shape: null,
    setShape(shape) {
      this.shape = shape;
      renderer.setPixelRatio(shape ? 1 : governor.dpr);
      dispatchEvent(new Event('resize'));   // fit, and whatever else measures the window
    } };
  function fit() {
    const { shape } = picture, el = renderer.domElement;
    const w = Math.max(innerWidth, 2), h = Math.max(innerHeight, 2);
    if (shape) {
      const top = 8, side = w > 700 ? 56 : 8;
      const roomW = Math.max(w - 2 * side, 2), roomH = Math.max(h - top - 8 - (document.getElementById('bar')?.offsetHeight ?? 0), 2);
      const s = Math.min(roomW / shape.w, roomH / shape.h);
      picture.width = shape.w * s; picture.height = shape.h * s;
      renderer.setSize(shape.w, shape.h, false);
      const css = document.documentElement.style;
      css.setProperty('--rec-w', picture.width + 'px'); css.setProperty('--rec-h', picture.height + 'px');
      css.setProperty('--rec-x', (w - picture.width) / 2 + 'px'); css.setProperty('--rec-y', top + (roomH - picture.height) / 2 + 'px');
      el.style.width = picture.width + 'px'; el.style.height = picture.height + 'px';
    } else {
      picture.width = w; picture.height = h;
      renderer.setSize(w, h);
    }
    el.classList.toggle('shaped', !!shape);
    camera.aspect = picture.width / picture.height; camera.updateProjectionMatrix();
  }
  fit(); addEventListener('resize', fit);

  // ---------- open air: sun, sky dome, image-based fill ----------
  // Afternoon sun from over the broadcast camera's left shoulder (the TV
  // camera stands on the +z touchline), so faces turned to the TV angle are
  // lit and shadows fall away up the pitch. The sky dome also becomes the
  // environment map: shade is lit sky-blue, the ball and posts pick up a
  // sun highlight.
  const SUN_DIR = new THREE.Vector3(-0.50, 0.92, 0.56).normalize();
  const noiseTex = noiseTexture(256, 11);
  const sky = makeSky(SUN_DIR, noiseTex);
  scene.add(sky.mesh);
  scene.background = null;
  scene.environment = makeEnvironment(renderer, sky.mesh);
  scene.environmentIntensity = 0.55;
  // aerial perspective: a few percent of haze across the pitch, the far
  // ground fading into the dome's horizon colour
  scene.fog = new THREE.FogExp2(sky.uniforms.uHorizon.value.clone(), 0.0011);
  const sun = new THREE.DirectionalLight(0xfff1da, 3.0);
  sun.position.copy(SUN_DIR).multiplyScalar(160);
  sun.castShadow = true;
  sun.shadow.mapSize.set(4096, 4096);
  sun.shadow.bias = -0.0002;
  sun.shadow.normalBias = 0.025;
  scene.add(sun, sun.target);
  // one shadow map over the pitch plus a margin: ~3 cm per texel
  fitShadow(sun, new THREE.Box3(new THREE.Vector3(-HALF_L - 8, 0, -HALF_W - 8),
                                new THREE.Vector3(HALF_L + 8, 3, HALF_W + 8)));
  // grass to the horizon; markings and mown stripes are drawn in the shader
  // from the data's pitch size, so the lines sit exactly where the data says
  const ground = makeGround({ halfL: HALF_L, halfW: HALF_W,
                              grass: grassTextures(renderer), noise: noiseTex });
  scene.add(ground);
  scene.add(buildGoals(HALF_L, netTexture()));

  return { scene, camera, renderer, governor, picture, controls, sky, sun, ground, sunDir: SUN_DIR };
}
