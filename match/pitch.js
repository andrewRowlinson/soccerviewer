// The pitch dimensions: the one place that maps the common format's pitch
// coordinates onto the 3D world.
//
// Common-format coordinates are pitch metres with the origin at the centre
// spot: x along the length, y along the width, z up (the converter promises
// this for every table it writes; see README "The common format"). The 3D
// world is a standard 105 x 68 m pitch, Y up, with world z = -y, so the goal
// lines always sit at x = ±52.5 whatever the real pitch measures: other
// sizes are scaled onto the model by their length.
export function createPitch({ length, width }) {
  const SCALE = 105 / length;                    // pitch metres -> world metres
  const HALF_L = 52.5;                           // goal line, world metres
  const HALF_W = width * SCALE / 2;              // touchline, world metres
  const toWorld = (x, y) => ({ x: x * SCALE, z: -y * SCALE });
  return { length, width, SCALE, HALF_L, HALF_W, toWorld };
}
