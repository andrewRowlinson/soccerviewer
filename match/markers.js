// Sprites above a player's head, all camera-facing: the status icon (▼
// camera-detected, × extrapolated, double chevron body-posed), the name
// pill the "names" toggle shows, and the clip label the C key shows.
import * as THREE from 'three';
import { ringOf } from './kits.js';

// Status icons above the head (camera-facing sprites): turquoise ▼ =
// camera-detected, red-orange × = extrapolated. Colour-blind safe: the hues
// differ under deutan simulation, the shapes differ, and the dark outlines
// carry the edge against grass (no saturated hue clears 3:1 on mid-green).
// With a pose file driving the players the marker says what the data gives:
// a green double chevron while the body pose is driven from it, a yellow ▼
// while only the position is; the × is unchanged. Shape and hue both
// change, so the three states hold up without colour.
export const ICON_TRACKED = '#00F5D4';
export const ICON_POSITION = new THREE.Color('#FFD54F');
export const ICON_POSED = new THREE.Color('#00E676');
function iconTexture(draw) {
  const c = document.createElement('canvas');
  c.width = c.height = 64;
  draw(c.getContext('2d'));
  const t = new THREE.CanvasTexture(c);
  t.colorSpace = THREE.SRGBColorSpace;
  return t;
}
export const trackedTex = iconTexture(g => {   // white: the sprite's material colour tints it
  g.fillStyle = '#FFFFFF';
  g.strokeStyle = 'rgba(0,0,0,0.55)'; g.lineWidth = 6; g.lineJoin = 'round';
  g.beginPath(); g.moveTo(10, 14); g.lineTo(54, 14); g.lineTo(32, 52); g.closePath();
  g.stroke(); g.fill();
});
export const posedTex = iconTexture(g => {     // double chevron, white like trackedTex
  g.fillStyle = '#FFFFFF';
  g.strokeStyle = 'rgba(0,0,0,0.55)'; g.lineWidth = 6; g.lineJoin = 'round';
  for (const y of [4, 34]) {
    g.beginPath(); g.moveTo(10, y); g.lineTo(54, y); g.lineTo(32, y + 26); g.closePath();
    g.stroke(); g.fill();
  }
});
export const guessTex = iconTexture(g => {
  // bold × — a '?' glyph is too thin at pitch zoom
  const arms = () => {
    g.beginPath();
    g.moveTo(15, 15); g.lineTo(49, 49);
    g.moveTo(49, 15); g.lineTo(15, 49);
    g.stroke();
  };
  g.lineCap = 'round';
  g.strokeStyle = 'rgba(0,0,0,0.55)'; g.lineWidth = 22; arms();
  g.strokeStyle = '#FF7043'; g.lineWidth = 15; arms();
});
export function makeIcon(tex, color = '#FFFFFF') {
  const s = new THREE.Sprite(new THREE.SpriteMaterial({
    map: tex, color, transparent: true, opacity: 0, depthWrite: false, toneMapped: false }));
  s.scale.set(0.36, 0.36, 1);
  // anchor at the head, then offset in screen space (center < 0 hangs the
  // anchor below the quad). A world-space y offset projects onto the body
  // when the camera looks straight down; screen space clears it at any angle.
  s.center.set(0.5, -0.85);
  s.position.y = 1.9;
  s.visible = false;
  return s;
}

// 'clips' debug overlay (press C): live clip key + playback rate + smoothed
// pace above every head — naming WHICH animation is acting up beats guessing
// from the pose. Sprite canvases redraw only when their text changes.
export function makeClipSprite() {
  const c = document.createElement('canvas');
  c.width = 512; c.height = 80;
  const t = new THREE.CanvasTexture(c);
  t.colorSpace = THREE.SRGBColorSpace;
  const s = new THREE.Sprite(new THREE.SpriteMaterial({
    map: t, transparent: true, opacity: 0.95, depthWrite: false, toneMapped: false }));
  s.center.set(0.5, -4.6);   // stacked clear above the icons and name pill
  s.position.y = 1.9;
  s.scale.set(1.5, 0.25, 1);
  return s;
}
export function drawClipSprite(s, label) {
  const c = s.material.map.image;
  const g = c.getContext('2d');
  g.clearRect(0, 0, c.width, c.height);
  g.font = '700 44px ui-monospace, Menlo, monospace';
  g.textAlign = 'center'; g.textBaseline = 'middle';
  const w = Math.min(500, g.measureText(label).width + 30);
  g.fillStyle = 'rgba(10,14,20,0.85)';
  g.beginPath(); g.roundRect(256 - w / 2, 8, w, 64, 12); g.fill();
  g.fillStyle = '#9ef7d0';
  g.fillText(label, 256, 40, w - 20);
  s.material.map.needsUpdate = true;
}

// "names" toggle: player name sprites above the head, using the same
// camera-facing sprite setup as the status icons, stacked above the ▼/×.
// Same pill as the HUD team name, in kit colour, so the label shows which
// side without being read — plain outlined text left that to the shirt,
// which is hardest to see at pitch zoom. `shirt` and `ink` are the player's
// kit colour and the ink that reads on it (kits.js decides them).
export function makeNameSprite(pl, shirt, ink) {
  const c = document.createElement('canvas');
  c.width = 512; c.height = 128;
  const g = c.getContext('2d');
  const label = pl.number != null ? `${pl.number}  ${pl.name ?? ''}` : (pl.name ?? '?');
  g.font = '700 54px system-ui';
  g.textAlign = 'center'; g.textBaseline = 'middle';
  const w = Math.min(490, g.measureText(label).width + 44);
  const x = 256 - w / 2, h = 92, y = 64 - h / 2, r = 18;
  g.beginPath(); g.roundRect(x, y, w, h, r);
  g.fillStyle = ringOf(ink);             // hairline, as on the HUD pill
  g.fill();
  g.beginPath(); g.roundRect(x + 3, y + 3, w - 6, h - 6, r - 3);
  g.fillStyle = shirt; g.fill();
  g.fillStyle = ink;
  g.fillText(label, 256, 64, w - 30);   // maxWidth condenses long names
  const t = new THREE.CanvasTexture(c);
  t.colorSpace = THREE.SRGBColorSpace;
  const s = new THREE.Sprite(new THREE.SpriteMaterial({
    map: t, transparent: true, opacity: 0, depthWrite: false, toneMapped: false }));
  s.center.set(0.5, -3.0);
  s.position.y = 1.9;
  s.scale.set(1.15, 0.29, 1);
  return s;
}

// a short text over the head, redrawn when its text changes: the sighting
// counters (gaze.js) and anything else that wants a word or two up there.
// Same stack as the name pill: center.y places it (the caller sets it)
export function makeTextSprite() {
  const c = document.createElement('canvas');
  c.width = 512; c.height = 96;
  const t = new THREE.CanvasTexture(c);
  t.colorSpace = THREE.SRGBColorSpace;
  const s = new THREE.Sprite(new THREE.SpriteMaterial({
    map: t, transparent: true, opacity: 0.95, depthWrite: false, toneMapped: false }));
  s.center.set(0.5, -3.0);
  s.position.y = 1.9;
  s.scale.set(1.05, 0.26, 1);
  return s;
}
export function drawTextSprite(s, text, fg = '#ffffff', bg = 'rgba(10,14,20,0.85)') {
  const c = s.material.map.image;
  const g = c.getContext('2d');
  g.clearRect(0, 0, c.width, c.height);
  g.font = '700 54px system-ui';
  g.textAlign = 'center'; g.textBaseline = 'middle';
  const w = Math.min(500, g.measureText(text).width + 44);
  g.fillStyle = bg;
  g.beginPath(); g.roundRect(256 - w / 2, 6, w, 84, 16); g.fill();
  g.fillStyle = fg;
  g.fillText(text, 256, 48, w - 24);
  s.material.map.needsUpdate = true;
}
