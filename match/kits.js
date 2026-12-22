// Colours and shirt textures: the team kits as the feed gives them (or as
// the swatches / ?home= / ?away= override them), the keeper's strip picked
// away from both kits and the grass, the ink colour that reads on a shirt,
// and the kit texture painted onto the GRF atlas with the shirt number.
import * as THREE from 'three';

// clean the colors string
export const normHex = v => {
  if (!v) return null;
  const h = String(v).trim().replace(/^#?/, '#').toLowerCase();
  return /^#[0-9a-f]{6}$/.test(h) ? h : null;
};

// Ink colour for a shirt — the number on the back and the HUD pill text
// share the answer. The feed ships number_color, used only while the shirt
// is still the feed's shirt: a swatch or ?home=/?away= override can set
// anything, so once the shirt changes, fall back to a luminance pick.
export function numberInk(match, team, shirt) {
  const feedShirt = normHex(team === 1 ? match.home_kit : match.away_kit);
  const feedInk = normHex(team === 1 ? match.home_number : match.away_number);
  if (feedInk && feedShirt && feedShirt === normHex(shirt)) return feedInk;
  return inkOn(shirt);
}
// ink at half strength, for a hairline around a pill
export function ringOf(ink) {
  const n = parseInt(String(ink).slice(1), 16);
  return isFinite(n) ? `rgba(${n >> 16 & 255},${n >> 8 & 255},${n & 255},0.55)`
                     : 'transparent';
}
// white or near-black, whichever reads on this shirt
export function inkOn(hex) {
  const n = parseInt(String(hex).slice(1), 16);
  if (!isFinite(n)) return '#f5f6f8';
  const lum = (0.2126 * (n >> 16 & 255) + 0.7152 * (n >> 8 & 255)
             + 0.0722 * (n & 255)) / 255;
  return lum > 0.45 ? '#101317' : '#f5f6f8';
}

// ---------- kit colours: data-driven, with a contrast guard ----------
// The feed's kit object carries only jersey_color + number_color — no
// shorts, socks or GK kit. Shorts and socks take the jersey colour; GK
// shirts are a palette pick steering away from both team kits, the other
// keeper and the pitch green. ?home= / ?away= (hex, '#' optional) and the
// HUD swatches override the shirts.
// redmean colour distance — cheap, good enough to rank kit clashes
export function colorDist(a, b) {
  const pa = parseInt(a.slice(1), 16), pb = parseInt(b.slice(1), 16);
  const r1 = pa >> 16 & 255, g1 = pa >> 8 & 255, b1 = pa & 255;
  const r2 = pb >> 16 & 255, g2 = pb >> 8 & 255, b2 = pb & 255;
  const rm = (r1 + r2) / 2;
  return Math.sqrt((2 + rm / 256) * (r1 - r2) ** 2 + 4 * (g1 - g2) ** 2
                 + (2 + (255 - rm) / 256) * (b1 - b2) ** 2);
}
const PITCH_GREEN = '#3f6f3a';
const GK_PALETTE = ['#e67e22', '#c0392b', '#f1c40f', '#8e44ad', '#16a085',
                    '#e91e63', '#dfe6ef', '#1d2733'];
// Shirts are used as the feed gives them — never recoloured to resolve a
// clash. Close colours are only logged: kit records are season-stamped and
// may not be what was worn. Override via the swatches or ?home=/?away=.
// Returns { 1: { shirt, gk }, 2: { shirt, gk } } by team id (1 home, 2 away).
export function computeKits(homeShirt, awayShirt) {
  if (colorDist(homeShirt, awayShirt) < 110)
    console.warn(`[kits] home ${homeShirt} and away ${awayShirt} are close`
      + ` — check the feed's kit records, or set them with the swatches`);
  const taken = [homeShirt, awayShirt, PITCH_GREEN];
  const pickGK = () => {   // farthest-from-everything candidate
    let best = GK_PALETTE[0], bestScore = -1;
    for (const c of GK_PALETTE) {
      const score = Math.min(...taken.map(t => colorDist(c, t)));
      if (score > bestScore) { bestScore = score; best = c; }
    }
    taken.push(best);
    return best;
  };
  return { 1: { shirt: homeShirt, gk: pickGK() },
           2: { shirt: awayShirt, gk: pickGK() } };
}

// ---------- club strips ----------
// The feed gives one shirt colour, which cannot say stripes. A club listed
// here wears its own strip at home instead, by the feed's team name, until a
// swatch or ?home= changes the shirt. Away kits stay the feed's.
//   shirt, stripe: the two shirt colours (graphics.js cuts the stripes: one
//   down the middle, one under each arm, and the right sleeve)
const BARCELONA = { shirt: '#17409f', stripe: '#97173a', shorts: '#17409f', sock: '#17409f', ink: '#f5f6f8', collar: '#97173a' };
const STRIPS = { 'Barcelona': BARCELONA, 'FC Barcelona': BARCELONA };
export function stripOf(match, team, shirt) {
  if (team !== 1 || normHex(shirt) !== normHex(match.home_kit)) return null;
  return STRIPS[match.home_name] ?? null;
}

// ---------- the kit texture ----------
// Kit textures are painted onto the GRF kit atlas as horizontal bands
// (fractions must match the atlas layout baked into the glbs). The sculpted
// mesh adds two bands: 0.760–0.98 "hands" (skin tone, or glove colour for
// the keeper), 0.98–1.0 "shadow" (dark interior seen up a sleeve/leg
// opening — kept clear of the sock band's UV edge so filtering cannot bleed
// dark onto sock tops).
const kitTexCache = new Map();
// Shirt numbers use the original GRF atlas UVs: shirt front = u<0.5, back =
// u>0.5. Placement follows the GRF kit_template layout.
export function kitTexture(shirt, shorts, sock, hands, number, ink = null, shortsTrim = null) {
  ink = ink || inkOn(shirt);
  shortsTrim = shortsTrim || ink;
  const key = `${shirt}|${shorts}|${sock}|${hands}|${number ?? ''}|${ink}|${shortsTrim}`;
  if (kitTexCache.has(key)) return kitTexCache.get(key);
  const W = 512, H = 512;
  const c = document.createElement('canvas');
  c.width = W; c.height = H;
  const g = c.getContext('2d');
  g.fillStyle = '#0a0a0a'; g.fillRect(0, 0, W, H);
  g.fillStyle = shirt;  g.fillRect(0, 0, W, Math.round(0.397 * H));
  g.fillStyle = shorts; g.fillRect(0, Math.round(0.397 * H), W,
                                   Math.round((0.567 - 0.397) * H) + 1);
  g.fillStyle = sock;   g.fillRect(0, Math.round(0.567 * H), W,
                                   Math.round((0.760 - 0.567) * H) + 1);
  g.fillStyle = hands;  g.fillRect(0, Math.round(0.760 * H), W,
                                   Math.round((0.98 - 0.760) * H) + 1);
  g.fillStyle = '#14171c';
  g.fillRect(0, Math.round(0.98 * H), W, H - Math.round(0.98 * H));
  // shorts trims (in the ink colour unless given): a stripe down each outer seam (the atlas
  // unwraps each leg about its thigh, outer seams at u 0.625 and 0.375) and
  // a 1.5 cm hem band (v 0.40 at the waist, 0.56 at the hem, 2.5 px per cm)
  g.fillStyle = shortsTrim;
  const sy = Math.round(0.397 * H), sh = Math.round((0.567 - 0.397) * H) + 1;
  for (const u of [0.375, 0.625])
    g.fillRect(Math.round((u - 0.0117) * W), sy, Math.round(0.0234 * W), sh);
  g.fillRect(0, Math.round(0.554 * H), W, sy + sh - Math.round(0.554 * H));
  if (number != null) {
    g.fillStyle = ink;
    g.textAlign = 'center'; g.textBaseline = 'middle';
    // placement follows the kit's atlas: the torso unwraps around the
    // spine at u=0.750 (the back between the sleeves spans u 0.59-0.91),
    // v runs from the collar (0.02) to the hem (0.33), so v=0.12 is between
    // the shoulder blades. A texel there is twice as tall as it is wide
    // (1.0 m per u, 2.05 m per v on the mesh), so the glyphs are drawn
    // twice as wide to keep their proportions on the shirt. Over-wide
    // numbers condense (x-scale only) rather than shrink, so digit height
    // matches on "9" and "23" and neither wraps onto the sleeves.
    const ASPECT = 2.0;
    const draw = (num, cx, cy, size, maxW) => {
      g.font = `900 ${size}px system-ui`;
      const w = g.measureText(num).width * ASPECT;
      const sx = (w > maxW ? maxW / w : 1) * ASPECT;
      g.save(); g.translate(cx, cy); g.scale(sx, 1);
      g.fillText(num, 0, 0); g.restore();
    };
    draw(number, Math.round(0.750 * W), Math.round(0.12 * H),
         Math.round(0.14 * H), Math.round(0.28 * W));                // back
    // no chest number — real kits carry the front number on the shorts,
    // which needs the shorts-band UV orientation measured first
  }
  const tex = new THREE.CanvasTexture(c);
  tex.flipY = false;                     // glTF UV convention
  tex.colorSpace = THREE.SRGBColorSpace;
  kitTexCache.set(key, tex);
  return tex;
}
