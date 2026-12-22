// The clock the picture's fades run on: trails, kick pulses, players fading
// in. Real time while the match plays; while a clip is recorded (record.js)
// it moves by exactly one video frame per picture, so a slow machine draws
// the same video as a fast one, only later.
let held = null, offset = 0;

export const viewNow = () => held ?? performance.now() + offset;
export const timeHeld = () => held !== null;
export function holdTime() { held = viewNow(); }
export function stepTime(ms) { if (held !== null) held += ms; }
// real time again, carrying on from where the held clock stood
export function releaseTime() {
  if (held === null) return;
  offset = held - performance.now();
  held = null;
}
