// Wind Tunnel: lattice-Boltzmann flow past a body the player can grab, carry,
// and spin, with drag, lift, and shedding frequency measured from the flow.
//
// The scene has its own D2Q9 step rather than the shared solver because it
// needs moving walls. A solid cell on the body carries the body's velocity, so
// populations that bounce off it gain or lose momentum (Ladd's rule) and a
// carried or spinning body really pushes the air.

import { createAdvection, COLORMAPS } from "../advect.js";
import { clamp, runOpening } from "../gl.js";

const WIND = 0.12; // lattice units; Mach 0.21, inside the low-Mach range
const STEPS_PER_CELL = 0.03; // lattice steps per tick and per cell of grid: fixes the on-screen wind speed
const WALL_SPEED_LIMIT = 0.15; // fastest wall velocity handed to the lattice
const CARRY_SPEED = 3 * WIND; // fastest a dragged body follows the pointer
const CARRY_PUSH = 0.12; // its largest change of speed per tick, as a share of that
const TURN_SPEED = 0.9; // fastest tip speed while turning to a new angle, in wind speeds
const TURN_PUSH = 0.07; // largest change of tip speed per tick, in wind speeds
const MORPH_TICKS = 40; // one body changes into another over this time
const SWAY_TICKS = 180; // the empty tunnel's wind takes this long to start meandering
const TUMBLE_LIMIT = 0.75; // fastest tip speed of any body that is not round, in wind speeds
const HOME = [0.25, 0.5];
const STAMP = 224; // texels across the body's distance field
const STAMP_SPAN = 0.6; // width it covers, in body units
const VORTICES = 9;
const CALM_TICKS = 90; // span of the running density average
const SHAKE_TICKS = 288;
const SHAKE_PERIOD = 96;
const SWAY_RATE = 0.045; // the empty tunnel's meander, radians per tick

// Lengths below are in body units: one unit is `scale` lattice cells, so
// bodies are the same size on every quality tier.

const smooth = (t) => {
  const x = clamp(t, 0, 1);
  return x * x * (3 - 2 * x);
};

const box = (hx, hy) => [[-hx, -hy], [hx, -hy], [hx, hy], [-hx, hy]];

// NACA 0014 outline, nose to the left.
function airfoil(chord) {
  const half = (x) => 0.7 * chord * (0.2969 * Math.sqrt(x) - 0.126 * x - 0.3516 * x * x + 0.2843 * x ** 3 - 0.1036 * x ** 4);
  const stations = Array.from({ length: 19 }, (_, k) => (k / 18) ** 2);
  const upper = stations.map((x) => [(x - 0.4) * chord, half(x)]);
  const lower = stations.slice(1, -1).reverse().map((x) => [(x - 0.4) * chord, -half(x)]);
  return [...upper, ...lower];
}

const PIN = 0.017;
const pins = [];
for (let column = -1; column <= 1; column += 1) {
  const count = column === 0 ? 3 : 4;
  for (let k = 0; k < count; k += 1) pins.push([column * 0.085, (k - (count - 1) / 2) * 0.085, PIN]);
}

// `wake` sets the strength of the vortex street seeded behind the body. Forces
// and the Reynolds number use the frontal height, except where `chord` or
// `length` names another reference: a wing is measured by its chord.
const SHAPES = {
  cylinder: { label: "Cylinder", angle: 0, wake: 1, circles: [[0, 0, 0.05]] },
  airfoil: { label: "Airfoil", angle: 14, wake: 0.6, chord: 0.36, polygon: airfoil(0.36) },
  plate: { label: "Flat plate", angle: 0, wake: 1, polygon: box(0.011, 0.06) },
  square: { label: "Square", angle: 0, wake: 1, polygon: box(0.045, 0.045) },
  tandem: { label: "Two cylinders", angle: 0, wake: 1, circles: [[-0.12, 0, 0.042], [0.12, 0, 0.042]] },
  pins: { label: "Pin grid", angle: 0, wake: 0.35, length: 2 * PIN, circles: pins },
  car: {
    label: "Car", angle: 0, wake: 0.7, circles: [[-0.1, -0.036, 0.024], [0.1, -0.036, 0.024]],
    polygon: [[-0.17, -0.036], [-0.172, -0.008], [-0.15, 0.008], [-0.08, 0.018], [-0.035, 0.054], [0.045, 0.057], [0.105, 0.026], [0.165, 0.02], [0.17, -0.036]],
  },
  none: { label: "Empty: draw your own", angle: 0, wake: 0.8 },
};

// Signed distance to a body's outline, negative inside.
function bodyDistance(shape, x, y) {
  let distance = 1;
  for (const [cx, cy, r] of shape.circles || []) distance = Math.min(distance, Math.hypot(x - cx, y - cy) - r);
  const polygon = shape.polygon;
  if (polygon) {
    let nearest = Infinity;
    let inside = false;
    for (let i = 0, j = polygon.length - 1; i < polygon.length; j = i, i += 1) {
      const [ax, ay] = polygon[i];
      const [bx, by] = polygon[j];
      const ex = bx - ax;
      const ey = by - ay;
      const t = clamp(((x - ax) * ex + (y - ay) * ey) / (ex * ex + ey * ey), 0, 1);
      nearest = Math.min(nearest, (x - ax - t * ex) ** 2 + (y - ay - t * ey) ** 2);
      if ((ay > y) !== (by > y) && x < ax + ((y - ay) / ey) * ex) inside = !inside;
    }
    distance = Math.min(distance, Math.sqrt(nearest) * (inside ? -1 : 1));
  }
  return distance;
}

// Height of the body's shadow along the wind, with gaps left out.
function frontalHeight(shape, theta) {
  const sine = Math.sin(theta);
  const cosine = Math.cos(theta);
  const spans = (shape.circles || []).map(([x, y, r]) => [x * sine + y * cosine - r, x * sine + y * cosine + r]);
  if (shape.polygon) {
    const heights = shape.polygon.map(([x, y]) => x * sine + y * cosine);
    spans.push([Math.min(...heights), Math.max(...heights)]);
  }
  spans.sort((a, b) => a[0] - b[0]);
  let total = 0;
  let top = -Infinity;
  for (const [low, high] of spans) {
    total += Math.max(0, high - Math.max(low, top));
    top = Math.max(top, high);
  }
  return total;
}

function outerRadius(shape) {
  const reach = (shape.circles || []).map(([x, y, r]) => Math.hypot(x, y) + r);
  for (const [x, y] of shape.polygon || []) reach.push(Math.hypot(x, y));
  return Math.max(0.01, ...reach);
}

// ------------------------------------------------------------------ shaders

const HEAD = `#version 300 es
precision highp float;
precision highp sampler2D;
in vec2 vUv;
`;

// Populations are stored as deviations from the lattice weights:
//   A = (f0, f1, f2, f3)   B = (f4, f5, f6, f7)   C = (f8, rho, ux, uy)
const LATTICE = `
const vec2 E[9] = vec2[9](vec2(0, 0), vec2(1, 0), vec2(0, 1), vec2(-1, 0), vec2(0, -1),
  vec2(1, 1), vec2(-1, 1), vec2(-1, -1), vec2(1, -1));
const float W[9] = float[9](4.0 / 9.0, 1.0 / 9.0, 1.0 / 9.0, 1.0 / 9.0, 1.0 / 9.0,
  1.0 / 36.0, 1.0 / 36.0, 1.0 / 36.0, 1.0 / 36.0);
float equilibrium(int i, float rho, vec2 u) {
  float eu = dot(E[i], u);
  return W[i] * ((rho - 1.0) + rho * (3.0 * eu + 4.5 * eu * eu - 1.5 * dot(u, u)));
}
`;

const OUTPUTS = `
layout(location = 0) out vec4 oA;
layout(location = 1) out vec4 oB;
layout(location = 2) out vec4 oC;
void writeEquilibrium(float rho, vec2 u) {
  oA = vec4(equilibrium(0, rho, u), equilibrium(1, rho, u), equilibrium(2, rho, u), equilibrium(3, rho, u));
  oB = vec4(equilibrium(4, rho, u), equilibrium(5, rho, u), equilibrium(6, rho, u), equilibrium(7, rho, u));
  oC = vec4(equilibrium(8, rho, u), rho, u);
}
`;

// uSolid: r = any solid, g = the body (as opposed to a drawn wall), b = some
// neighbour is solid, so open cells can skip the neighbour lookups.
const WALLS = `
uniform sampler2D uSolid;
uniform ivec2 uSize;
uniform vec2 uCenter;
uniform vec2 uBodyVelocity;
uniform float uSpin;
vec2 wallVelocity(vec2 cell) {
  vec2 r = cell - uCenter;
  return uBodyVelocity + uSpin * vec2(-r.y, r.x);
}
ivec2 keep(ivec2 p) {
#ifdef PERIODIC
  p.x = (p.x + uSize.x) % uSize.x;
#endif
  return clamp(p, ivec2(0), uSize - 1);
}
`;

// HEAD goes in front of this one and FORCE when they are compiled, so that the
// accuracy checks can define PERIODIC: it joins the two ends and leaves out the
// inlet, the outlet, and the sound absorbers, which have no exact solution.
const STEP = `${LATTICE}${OUTPUTS}${WALLS}
uniform sampler2D uA;
uniform sampler2D uB;
uniform sampler2D uC;
uniform float uTau;
uniform float uSmagorinsky;
uniform vec2 uInlet;
uniform float uSway;
uniform float uAbsorb;
uniform sampler2D uCalm;

// A population leaving a solid link: the cell's own opposite one, reflected,
// plus the momentum of the wall it hit.
bool blocked(ivec2 q, int i, float rho, out float gain) {
  vec4 s = texelFetch(uSolid, q, 0);
  gain = s.g > 0.5 ? 6.0 * W[i] * rho * dot(E[i], wallVelocity(vec2(q) + 0.5)) : 0.0;
  return s.r > 0.5;
}

void main() {
  ivec2 p = ivec2(gl_FragCoord.xy);
  vec4 solid = texelFetch(uSolid, p, 0);
  if (solid.r > 0.5) {
    // Solid cells hold air moving with the wall, a sane state to uncover.
    writeEquilibrium(1.0, solid.g > 0.5 ? wallVelocity(gl_FragCoord.xy) : vec2(0.0));
    return;
  }
#ifndef PERIODIC
  if (p.x == 0) {
    // The wind speed is fixed, but the air may already be turning aside for a
    // body downstream. That and the stress in it are copied from the next cell:
    // left out, each change would shed a false sheet of eddies here, and those
    // ride down the tunnel as a crease that deepens in every smoke line.
    ivec2 q = p + ivec2(1, 0);
    vec4 a = texelFetch(uA, q, 0), b = texelFetch(uB, q, 0), next = texelFetch(uC, q, 0);
    writeEquilibrium(next.g, next.ba);
    a -= oA;
    b -= oB;
    float c = next.r - oC.r;
    float aside = mix(clamp(next.a, -0.05, 0.05), uInlet.y * sin(3.14159265 * vUv.y), uSway);
    writeEquilibrium(mix(1.0, next.g, 0.8), vec2(uInlet.x, aside));
    oA += a;
    oB += b;
    oC.r += c;
    return;
  }
  if (p.x == uSize.x - 1) {
    ivec2 q = p - ivec2(1, 0);
    oA = texelFetch(uA, q, 0); oB = texelFetch(uB, q, 0); oC = texelFetch(uC, q, 0);
    return;
  }
#endif

  ivec2 q1 = keep(p - ivec2(1, 0)), q2 = keep(p - ivec2(0, 1)), q3 = keep(p + ivec2(1, 0)), q4 = keep(p + ivec2(0, 1));
  ivec2 q5 = keep(p - ivec2(1, 1)), q6 = keep(p + ivec2(1, -1)), q7 = keep(p + ivec2(1, 1)), q8 = keep(p + ivec2(-1, 1));
  float f[9];
  vec4 a = texelFetch(uA, p, 0);
  f[0] = a.x;
  f[1] = texelFetch(uA, q1, 0).y;
  f[2] = texelFetch(uA, q2, 0).z;
  f[3] = texelFetch(uA, q3, 0).w;
  f[4] = texelFetch(uB, q4, 0).x;
  f[5] = texelFetch(uB, q5, 0).y;
  f[6] = texelFetch(uB, q6, 0).z;
  f[7] = texelFetch(uB, q7, 0).w;
  f[8] = texelFetch(uC, q8, 0).x;
  // The floor and ceiling are frictionless: they mirror what reaches them.
  if (p.y == 0) {
    f[2] = texelFetch(uB, p, 0).x;
    f[5] = texelFetch(uC, q1, 0).x;
    f[6] = texelFetch(uB, q3, 0).w;
  } else if (p.y == uSize.y - 1) {
    f[4] = a.z;
    f[7] = texelFetch(uB, q3, 0).z;
    f[8] = texelFetch(uB, q1, 0).y;
  }
  if (solid.b > 0.5) {
    vec4 b = texelFetch(uB, p, 0);
    vec4 c = texelFetch(uC, p, 0);
    float gain;
    if (blocked(q1, 1, c.g, gain)) f[1] = a.w + gain;
    if (blocked(q2, 2, c.g, gain)) f[2] = b.x + gain;
    if (blocked(q3, 3, c.g, gain)) f[3] = a.y + gain;
    if (blocked(q4, 4, c.g, gain)) f[4] = a.z + gain;
    if (blocked(q5, 5, c.g, gain)) f[5] = b.w + gain;
    if (blocked(q6, 6, c.g, gain)) f[6] = c.r + gain;
    if (blocked(q7, 7, c.g, gain)) f[7] = b.y + gain;
    if (blocked(q8, 8, c.g, gain)) f[8] = b.z + gain;
  }

  float rho = 1.0;
  vec2 momentum = vec2(0.0);
  for (int i = 0; i < 9; i++) {
    rho += f[i];
    momentum += f[i] * E[i];
  }
  vec2 u = momentum / rho;
  if (!(rho > 0.4 && rho < 2.0 && dot(u, u) < 0.16)) {
    // Diverged cell (NaN, runaway density or speed): reseed from the free stream.
    writeEquilibrium(1.0, uInlet);
    return;
  }

  // Recursive regularised collision (Malaspinas 2015): only the stress part
  // of the non-equilibrium survives, rebuilt with its higher moments, which
  // stays stable at far lower viscosity than plain BGK. The trace is dropped,
  // a high bulk viscosity that damps sound and leaves shear viscosity alone.
  vec3 stress = vec3(-(rho - 1.0) / 3.0 - rho * u.x * u.x, -(rho - 1.0) / 3.0 - rho * u.y * u.y, -rho * u.x * u.y);
  for (int i = 1; i < 9; i++) stress += f[i] * vec3(E[i].x * E[i].x, E[i].y * E[i].y, E[i].x * E[i].y);
  float normal = 0.5 * (stress.x - stress.y);
  float shear = stress.z;
  float tau = uTau;
  if (uSmagorinsky > 0.0) {
    float magnitude = sqrt(2.0 * (normal * normal + shear * shear));
    tau = 0.5 * (uTau + sqrt(uTau * uTau + 18.0 * 1.41421356 * uSmagorinsky * uSmagorinsky * magnitude / rho));
  }
#ifndef PERIODIC
  tau += 0.2 * smoothstep(0.94, 1.0, vUv.x);
#endif
  float rest = 1.0 - 1.0 / tau;
  normal *= rest;
  shear *= rest;
#ifndef PERIODIC
  // Both ends ease density back to 1 so pressure waves leave instead of
  // echoing between the inlet and the outlet.
  rho = mix(rho, 1.0, 0.04 * (smoothstep(0.88, 1.0, vUv.x) + 1.0 - smoothstep(0.0, 0.06, vUv.x)));
  // A carried body also sends sound to the floor and ceiling, and its echoes
  // would crease the smoke lines for seconds. Near every wall but the outlet,
  // density is eased toward its own recent average: that swallows sound and
  // leaves the steady pressure, so floor and ceiling stay airtight.
  float inlet = max(0.0, 1.0 - vUv.x / 0.14);
  float side = max(0.0, 1.0 - min(vUv.y, 1.0 - vUv.y) / 0.16);
  float absorb = uAbsorb * max(0.06 * inlet * inlet, 0.03 * side * side);
  if (absorb > 0.0) rho = mix(rho, 1.0 + texelFetch(uCalm, p, 0).r, absorb);
#endif
  float xxy = rho * u.x * u.x * u.y + u.y * normal + 2.0 * u.x * shear;
  float xyy = rho * u.x * u.y * u.y - u.x * normal + 2.0 * u.y * shear;
  float xxyy = rho * u.x * u.x * u.y * u.y + (u.y * u.y - u.x * u.x) * normal + 4.0 * u.x * u.y * shear;
  for (int i = 0; i < 9; i++) {
    vec2 e = E[i];
    vec2 h = e * e - 1.0 / 3.0;
    f[i] = equilibrium(i, rho, u) + W[i] * (4.5 * ((h.x - h.y) * normal + 2.0 * e.x * e.y * shear)
      + 13.5 * (h.x * e.y * xxy + h.y * e.x * xyy) + 20.25 * h.x * h.y * xxyy);
  }
  oA = vec4(f[0], f[1], f[2], f[3]);
  oB = vec4(f[4], f[5], f[6], f[7]);
  oC = vec4(f[8], rho, u);
}`;

// Momentum exchange over every link that ends on the measured solid.
const FORCE = `${LATTICE}${WALLS}
uniform sampler2D uA;
uniform sampler2D uB;
uniform sampler2D uC;
uniform int uBodyOnly;
out vec4 fragColor;
void main() {
  ivec2 p = ivec2(gl_FragCoord.xy);
  vec4 here = texelFetch(uSolid, p, 0);
  vec2 force = vec2(0.0);
  if (here.r < 0.5 && here.b > 0.5) {
    vec4 a = texelFetch(uA, p, 0);
    vec4 b = texelFetch(uB, p, 0);
    vec4 c = texelFetch(uC, p, 0);
    float f[9] = float[9](a.x, a.y, a.z, a.w, b.x, b.y, b.z, b.w, c.r);
    for (int i = 1; i < 9; i++) {
      ivec2 q = keep(p + ivec2(E[i]));
      vec4 s = texelFetch(uSolid, q, 0);
      if ((uBodyOnly == 1 ? s.g : s.r) < 0.5) continue;
      float moving = s.g > 0.5 ? 6.0 * W[i] * c.g * dot(E[i], wallVelocity(vec2(q) + 0.5)) : 0.0;
      force += (2.0 * (f[i] + W[i]) - moving) * E[i];
    }
  }
  fragColor = vec4(force, 0.0, 1.0);
}`;

// Looks up the body's distance field at a point given in body units from its
// centre; the result is in body units too.
const BODY = `
uniform sampler2D uStamp;
uniform vec2 uTurn;         // cos, sin of the body's angle
vec2 toBody(vec2 r) { return vec2(uTurn.x * r.x + uTurn.y * r.y, uTurn.x * r.y - uTurn.y * r.x); }
float bodyDistance(vec2 r) {
  vec2 local = toBody(r);
  vec2 inside = clamp(local, vec2(${-STAMP_SPAN / 2}), vec2(${STAMP_SPAN / 2}));
  return texture(uStamp, inside / ${STAMP_SPAN.toFixed(3)} + 0.5).r + length(local - inside);
}
`;

const COMPOSE = `${HEAD}${BODY}
uniform sampler2D uWalls;
uniform vec2 uCenter;
uniform vec2 uCells;
uniform float uScale;
out vec4 fragColor;
void main() {
  ivec2 p = ivec2(gl_FragCoord.xy);
  ivec2 size = ivec2(uCells);
  // Keep the inlet and outlet columns open.
  if (p.x < 2 || p.x > size.x - 3) { fragColor = vec4(0.0); return; }
  float distance = bodyDistance((gl_FragCoord.xy - uCenter) / uScale) * uScale;
  float body = clamp(0.5 - distance, 0.0, 1.0);
  float wall = texelFetch(uWalls, p, 0).r;
  float near = distance < 3.0 ? 1.0 : 0.0;
  for (int j = -1; j <= 1; j++) for (int i = -1; i <= 1; i++) {
    near = max(near, step(0.4, texelFetch(uWalls, clamp(p + ivec2(i, j), ivec2(0), size - 1), 0).r));
  }
  fragColor = vec4(max(body, wall), body, near, 1.0);
}`;

// The opening picture: a vortex street already in progress. Eddies ride
// downstream at uDrift and only exist once they are past the body.
const STREET = `
uniform vec4 uVortices[${VORTICES}]; // x, y, circulation, core radius (body units, wind = 1)
uniform vec2 uBody;
uniform float uDrift;
uniform float uSway;
uniform float uWave; // radians per body length, as the inlet will go on to make
uniform float uHeight;
uniform float uRadius;
vec2 streetVelocity(vec2 p, float age) {
  vec2 u = vec2(1.0, -uSway * sin((p.x + age) * uWave) * sin(3.14159265 * p.y / uHeight));
  // Air parting around the body, as in ideal flow past a cylinder.
  vec2 b = p - uBody;
  float bb = max(dot(b, b), uRadius * uRadius) + 1e-6;
  u -= uRadius * uRadius / (bb * bb) * vec2(b.x * b.x - b.y * b.y, 2.0 * b.x * b.y);
  for (int i = 0; i < ${VORTICES}; i++) {
    vec4 v = uVortices[i];
    float x = v.x - uDrift * age;
    vec2 r = p - vec2(x, v.y);
    float rr = dot(r, r) + 1e-6;
    float grown = smoothstep(uBody.x, uBody.x + 0.16, x);
    // Each eddy fades out within reach of its neighbours, so the picture is
    // calm at the inlet, floor, and ceiling.
    u += grown * exp(-rr * 14.0) * v.z / (6.2831853 * rr) * (1.0 - exp(-rr / (v.w * v.w))) * vec2(-r.y, r.x);
  }
  return u;
}
`;

const START_FLOW = `${HEAD}${LATTICE}${OUTPUTS}${STREET}
uniform vec2 uExtent;
uniform float uWind;
void main() {
  vec2 u = uWind * streetVelocity(vUv * uExtent, 0.0);
  writeEquilibrium(1.0, u * min(1.0, 2.0 * uWind / max(length(u), 1e-6)));
}`;

// Carries a running flow over to a lattice of another size: density and
// velocity are interpolated and the populations rebuilt from them. When the
// window changes shape the picture stretches, and scaling the vertical speed
// by the same stretch keeps the flow free of divergence.
const REFIT_FLOW = `${HEAD}${LATTICE}${OUTPUTS}
uniform sampler2D uC;
uniform float uStretch;
vec4 cell(ivec2 p) { return texelFetch(uC, clamp(p, ivec2(0), textureSize(uC, 0) - 1), 0); }
void main() {
  // By hand, because float textures cannot be filtered on every GPU.
  vec2 at = vUv * vec2(textureSize(uC, 0)) - 0.5;
  ivec2 p = ivec2(floor(at));
  vec2 t = fract(at);
  vec4 c = mix(mix(cell(p), cell(p + ivec2(1, 0)), t.x), mix(cell(p + ivec2(0, 1)), cell(p + ivec2(1, 1)), t.x), t.y);
  writeEquilibrium(c.g, vec2(c.b, c.a * uStretch));
}`;

const COPY = `${HEAD}
uniform sampler2D uSource;
out vec4 fragColor;
void main() { fragColor = texture(uSource, vUv); }`;

// Smoke is released across the whole inlet in fine lines. The colour runs
// with height, warm below the centre and cool above, so it shows where each
// strand started; the supply pulses, so straight strands still show motion.
const RAKE = `
uniform float uLines;
vec3 rake(float y, float time) {
  float index = floor(y * uLines);
  float stripe = abs(fract(y * uLines) - 0.5);
  float line = 0.10 + 0.90 * (1.0 - smoothstep(0.14, 0.38, stripe));
  float pulse = sin(time * 11.0 + index * 2.4);
  line *= 0.72 + 0.38 * smoothstep(-0.6, 0.9, pulse);
  vec3 warm = mix(vec3(0.80, 0.10, 0.36), vec3(1.0, 0.34, 0.16), smoothstep(0.0, 0.25, y));
  warm = mix(warm, vec3(1.0, 0.74, 0.22), smoothstep(0.22, 0.48, y));
  vec3 cool = mix(vec3(0.16, 0.86, 0.84), vec3(0.12, 0.48, 1.0), smoothstep(0.52, 0.78, y));
  cool = mix(cool, vec3(0.44, 0.22, 0.92), smoothstep(0.75, 1.0, y));
  return mix(warm, cool, smoothstep(0.49, 0.51, y)) * line;
}
`;

// Finds the opening smoke by following each pixel upstream to the inlet
// through the seeded street, so the first frame shows rolled-up streaklines.
const START_SMOKE = `${HEAD}${STREET}${RAKE}
uniform vec2 uExtent;
out vec4 fragColor;
void main() {
  vec2 p = vUv * uExtent;
  float dt = uExtent.x * 1.25 / 44.0;
  float closest = 1.0;
  float age = 0.0;
  for (int k = 0; k < 44; k++) {
    vec2 mid = p - 0.5 * dt * streetVelocity(p, age);
    vec2 u = streetVelocity(mid, age + 0.5 * dt);
    p -= dt * u;
    age += dt;
    if (p.x < 0.0) {
      // Stop exactly at the inlet.
      float over = -p.x / max(u.x, 0.2);
      p += over * u;
      age -= over;
      break;
    }
    closest = min(closest, length(p - uBody));
  }
  float skin = uRadius > 0.0 ? 1.0 - smoothstep(0.7 * uRadius, 1.5 * uRadius, closest) : 0.0;
  // Release time: when the strand left the inlet, before the first frame.
  fragColor = vec4(rake(p.y / uExtent.y, -age), 0.7 * skin);
}`;

// Velocity (uv per tick), scaled vorticity, and pressure coefficient, packed
// small so the smoke and display passes stay cheap. The second output is a
// running average of density, which the sound absorbers need.
const FIELD = `${HEAD}
uniform sampler2D uC;
uniform sampler2D uCalm;
uniform float uFresh;
uniform vec2 uCells;
uniform float uSteps;
uniform float uScale;
uniform float uWind;
layout(location = 0) out vec4 fragColor;
layout(location = 1) out vec4 oCalm;
void main() {
  ivec2 p = ivec2(gl_FragCoord.xy);
  ivec2 size = ivec2(uCells);
  vec4 c = texelFetch(uC, p, 0);
  float up = texelFetch(uC, ivec2(p.x, min(p.y + 1, size.y - 1)), 0).b;
  float down = texelFetch(uC, ivec2(p.x, max(p.y - 1, 0)), 0).b;
  float right = texelFetch(uC, ivec2(min(p.x + 1, size.x - 1), p.y), 0).a;
  float left = texelFetch(uC, ivec2(max(p.x - 1, 0), p.y), 0).a;
  float vorticity = 0.5 * (right - left - up + down);
  fragColor = vec4(c.ba * uSteps / uCells, vorticity * 0.1 * uScale / uWind, (c.g - 1.0) / (1.5 * uWind * uWind));
  oCalm = vec4(mix(texture(uCalm, vUv).r, c.g - 1.0, uFresh), 0.0, 0.0, 1.0);
}`;

const SMOKE_VELOCITY = `
uniform sampler2D uField;
vec2 velocityAt(vec2 uv) { return texture(uField, uv).rg; }
`;

const INJECT = `${HEAD}${BODY}${RAKE}${SMOKE_VELOCITY}
uniform sampler2D uDye;
uniform sampler2D uSolid;
uniform vec2 uCells;
uniform vec2 uCenter;
uniform float uScale;
uniform float uGlow;
uniform float uTime;
out vec4 fragColor;
void main() {
  vec4 dye = texture(uDye, vUv);
  if (vUv.x * uCells.x < 3.0) {
    // Fresh smoke lies along the wind that brought it in from the inlet.
    vec2 wind = velocityAt(vUv);
    float slope = clamp(wind.y / max(wind.x, 1e-4), -1.0, 1.0);
    dye = vec4(rake(vUv.y - slope * vUv.x, uTime - vUv.x * uCells.x / uScale), 0.0);
  }
  // The alpha channel is white smoke seeping from every solid surface; it
  // marks the thin layer of air that peels off and rolls into eddies.
  dye.a *= 0.9965;
  float distance = bodyDistance((vUv * uCells - uCenter) / uScale) * uScale;
  float skin = 1.0 - smoothstep(0.5, 2.0, distance);
  float wall = smoothstep(0.02, 0.4, texture(uSolid, vUv).r);
  dye.a = max(dye.a, max(skin * uGlow, wall * 0.6));
  fragColor = dye;
}`;

const DISPLAY = `${HEAD}${BODY}
uniform sampler2D uField;
uniform sampler2D uSolid;
uniform sampler2D uDye;
uniform vec2 uCells;
uniform vec2 uCenter;
uniform float uScale;
uniform float uPixel;       // one screen pixel in body units
uniform float uSteps;
uniform float uWind;
uniform float uHeld;
uniform float uDot;
uniform int uView;
out vec4 fragColor;
${COLORMAPS}
void main() {
  vec4 field = texture(uField, vUv);
  vec4 dye = texture(uDye, vUv);
  // The measured views keep a trace of the smoke, so the flow still reads.
  float strands = max(dye.r, max(dye.g, dye.b));
  vec3 color;
  if (uView == 1) {
    color = signedMap(field.b * 0.2) + vec3(0.10, 0.12, 0.15) * strands;
  } else if (uView == 2) {
    color = speedMap(length(field.rg * uCells) / (uSteps * uWind * 1.9)) * (0.82 + 0.22 * strands);
  } else if (uView == 3) {
    color = signedMap(field.a * 0.55) * (0.75 + 0.3 * strands) + 0.05 * strands;
  } else {
    vec3 light = dye.rgb * 0.95 + dye.a * vec3(1.0, 0.95, 0.88) * 0.6;
    light += (signedMap(field.b * 0.16) - signedMap(0.0)) * 0.6;
    color = vec3(0.012, 0.016, 0.026) + 1.0 - exp(-1.25 * light);
  }

  float wall = smoothstep(0.35, 0.65, texture(uSolid, vUv).r);
  color = mix(color, vec3(0.30, 0.33, 0.38), wall);

  vec2 r = (vUv * uCells - uCenter) / uScale;
  float d = bodyDistance(r);
  if (d < 0.03) {
    float e = 0.004;
    vec2 normal = vec2(bodyDistance(r + vec2(e, 0.0)) - d, bodyDistance(r + vec2(0.0, e)) - d) / e;
    float bevel = 1.0 - smoothstep(0.0, 0.016, -d);
    vec3 metal = vec3(0.10, 0.115, 0.14) + vec3(0.62, 0.68, 0.76) * bevel * clamp(0.35 + 0.65 * dot(normal, vec2(-0.5, 0.86)), 0.0, 1.0);
    // A painted dot, so a round body can be seen turning.
    float spot = 1.0 - smoothstep(0.0055, 0.0055 + 1.5 * uPixel, length(toBody(r) + vec2(0.031, 0.0)));
    metal += uDot * spot * vec3(0.7, 0.76, 0.82);
    color = mix(color, metal, 1.0 - smoothstep(-0.5 * uPixel, 0.5 * uPixel, d));
    float halo = exp(-abs(d) / 0.006);
    color += uHeld * halo * vec3(0.35, 0.65, 0.9);
  }
  fragColor = vec4(color, 1.0);
}`;

// ------------------------------------------------------------------ checks

// The scene's own step and force shaders on a small periodic channel, for the
// accuracy checks. `walls` holds 1 where a cell is a fixed wall and 2 where it
// belongs to a body moving at `velocity`.
export class TunnelBench {
  constructor(glx, { nx, ny, viscosity, walls = null, velocity = [0, 0] }) {
    this.glx = glx;
    this.nx = nx;
    this.ny = ny;
    this.programs = [STEP, FORCE, REFIT_FLOW].map((source, index) => glx.program(index < 2 ? `${HEAD}#define PERIODIC\n${source}` : source));
    this.state = glx.double(nx, ny, { format: "rgba32f", filter: "nearest", attachments: 3 });
    this.forceTarget = glx.target(nx, ny, { format: "rg32f", filter: "nearest" });
    const data = new Uint8Array(nx * ny * 4);
    const at = (x, y) => (walls ? walls[clamp(y, 0, ny - 1) * nx + ((x + nx) % nx)] : 0);
    for (let y = 0; y < ny; y += 1) {
      for (let x = 0; x < nx; x += 1) {
        let near = 0;
        for (let j = -1; j <= 1; j += 1) for (let i = -1; i <= 1; i += 1) near = Math.max(near, at(x + i, y + j));
        data.set([at(x, y) ? 255 : 0, at(x, y) === 2 ? 255 : 0, near ? 255 : 0, 255], (y * nx + x) * 4);
      }
    }
    this.solid = glx.texture(nx, ny, { format: "rgba8", filter: "nearest", data });
    this.uniforms = {
      uSolid: this.solid, uSize: [nx, ny], uCenter: [0, 0], uBodyVelocity: velocity, uSpin: 0,
      uTau: 3 * viscosity + 0.5, uSmagorinsky: 0, uInlet: [0, 0], uSway: 0, uBodyOnly: 1,
    };
  }

  // fn(x, y) -> [rho, ux, uy], x and y measured to the centre of the cell.
  start(fn) {
    const { glx, nx, ny } = this;
    const macro = new Float32Array(nx * ny * 4);
    for (let y = 0; y < ny; y += 1) for (let x = 0; x < nx; x += 1) macro.set([0, ...fn(x + 0.5, y + 0.5)], (y * nx + x) * 4);
    const source = glx.texture(nx, ny, { format: "rgba32f", filter: "nearest", data: macro });
    glx.draw(this.programs[2], { uC: source, uStretch: 1 }, this.state.read);
    glx.dispose(source);
  }

  get populations() {
    const [uA, uB, uC] = this.state.read.textures;
    return { uA, uB, uC };
  }

  step(count) {
    for (let k = 0; k < count; k += 1) {
      this.glx.draw(this.programs[0], { ...this.uniforms, ...this.populations }, this.state.write);
      this.state.swap();
    }
  }

  // [f8, rho, ux, uy] of every cell.
  read() {
    return this.glx.readPixels(this.state.read, 2);
  }

  bodyForce() {
    this.glx.draw(this.programs[1], { ...this.uniforms, ...this.populations }, this.forceTarget);
    return this.glx.reduce(this.forceTarget.texture, this.nx, this.ny, "sum").slice(0, 2);
  }

  dispose() {
    this.glx.dispose(this.state, this.forceTarget, this.solid, ...this.programs);
  }
}

// ----------------------------------------------------------------- instance

// The tier's budget of cell updates is spent on fewer cells and more steps
// than the tier names suggest: that is what makes the wind brisk. The short
// side snaps to 16 cells so small viewport changes (a mobile address bar
// sliding away) do not rebuild the lattice and restart the flow.
function latticeSize(env) {
  const { latticeGrid, latticeSteps } = env.tier;
  const snap = (value) => Math.max(96, Math.round(value / 16) * 16);
  const grid = snap(Math.cbrt((latticeGrid * latticeGrid * latticeSteps) / STEPS_PER_CELL));
  const steps = Math.round(grid * STEPS_PER_CELL);
  return env.aspect >= 1
    ? { nx: grid, ny: snap(grid / env.aspect), steps }
    : { nx: snap(grid * env.aspect), ny: grid, steps };
}

const limit = (x, y, max) => {
  const length = Math.hypot(x, y);
  return length > max ? [(x * max) / length, (y * max) / length] : [x, y];
};

class TunnelInstance {
  constructor(env) {
    this.glx = env.glx;
    const glx = env.glx;
    this.programs = {
      step: glx.program(HEAD + STEP),
      force: glx.program(HEAD + FORCE),
      compose: glx.program(COMPOSE),
      startFlow: glx.program(START_FLOW),
      startSmoke: glx.program(START_SMOKE),
      field: glx.program(FIELD),
      inject: glx.program(INJECT),
      display: glx.program(DISPLAY),
      refitFlow: glx.program(REFIT_FLOW),
      copy: glx.program(COPY),
    };
    this.advection = createAdvection(glx, SMOKE_VELOCITY);
    this.stamp = glx.texture(STAMP, STAMP, { format: "r16f", data: new Float32Array(STAMP * STAMP).fill(1) });
    this.strokes = new Map();
    this.drawn = [];
    this.history = [];
    this.allocate(env);
    this.loadShape();
    this.reset();
  }

  // Everything whose size follows the lattice.
  allocate(env) {
    const { glx } = this;
    const { nx, ny, steps } = latticeSize(env);
    this.env = env;
    this.nx = nx;
    this.ny = ny;
    this.steps = steps;
    this.scale = Math.sqrt(nx * ny);
    this.solidDirty = true;
    this.state = glx.double(nx, ny, { format: "rgba32f", filter: "nearest", attachments: 3 });
    this.forceTarget = glx.target(nx, ny, { format: "rg32f", filter: "nearest" });
    this.solid = glx.target(nx, ny, { format: "rgba8" });
    this.field = glx.double(nx, ny, { format: "rgba16f", attachments: 2 });
    this.walls = new Uint8Array(nx * ny);
    this.wallTexture = glx.texture(nx, ny, { format: "r8", filter: "nearest", data: this.walls });
    // Smoke is finer than the lattice: the eye follows its strands.
    const fine = env.tier.dyeScale === 1 ? 1.5 : clamp(1080 / Math.max(nx, ny), 1, 2);
    const smoke = [Math.round(nx * fine), Math.round(ny * fine)];
    const options = { format: "rgba16f" };
    this.dye = glx.double(...smoke, options);
    this.dyeScratchA = glx.target(...smoke, options);
    this.dyeScratchB = glx.target(...smoke, options);
  }

  get gridResources() {
    return [this.state, this.forceTarget, this.solid, this.field, this.wallTexture, this.dye, this.dyeScratchA, this.dyeScratchB];
  }

  get params() {
    return this.env.params;
  }

  get shape() {
    return SHAPES[this.params.shape];
  }

  get empty() {
    return this.params.shape === "none";
  }

  loadShape() {
    const shape = this.shape;
    const data = new Float32Array(STAMP * STAMP);
    for (let y = 0; y < STAMP; y += 1) {
      for (let x = 0; x < STAMP; x += 1) {
        data[y * STAMP + x] = bodyDistance(shape, ((x + 0.5) / STAMP - 0.5) * STAMP_SPAN, ((y + 0.5) / STAMP - 0.5) * STAMP_SPAN);
      }
    }
    // Swapping bodies in one tick would jolt the air and crease every smoke
    // line, so the outline flows from the old one to the new. To or from an
    // empty tunnel, the body swells out of its own middle or shrinks into it.
    const depth = (field) => -field.reduce((least, value) => Math.min(least, value), 0);
    const shrunk = (field) => {
      const gap = depth(field) + 0.004;
      return field.map((value) => value + gap);
    };
    let from = this.outline || data;
    let to = data;
    if (this.empty) to = shrunk(from);
    else if (depth(from) === 0) from = shrunk(data);
    this.morph = { from, to, last: data, age: 0 };
    // A cylinder has no angle to turn from, and nor has an empty tunnel.
    if ([undefined, SHAPES.none, SHAPES.cylinder].includes(this.loaded)) this.theta = this.restAngle;
    this.loaded = shape;
    this.radius = outerRadius(shape);
    this.measureBody();
  }

  // One tick of the change of outline, or all that is left of it.
  reshape(ticks = 1) {
    const { from, to, last } = this.morph;
    this.morph.age += ticks;
    const share = smooth(this.morph.age / MORPH_TICKS);
    this.outline = last;
    if (share < 1) {
      this.outline = new Float32Array(last.length);
      for (let k = 0; k < last.length; k += 1) this.outline[k] = from[k] + (to[k] - from[k]) * share;
    }
    this.glx.upload(this.stamp, STAMP, STAMP, "r16f", this.outline);
    this.solidDirty = true;
    this.forgetForces();
    if (share === 1) this.morph = null;
  }

  // Positive angles lift the nose, which points into the wind (left).
  get restAngle() {
    return (-this.params.angle * Math.PI) / 180;
  }

  // Length scales in cells: `reference` normalises the forces, `length` sets
  // the Reynolds number (they differ only for the pin grid and drawn walls).
  measureBody() {
    if (this.empty) {
      const { nx, ny, walls } = this;
      let rows = 0;
      for (let y = 0; y < ny; y += 1) {
        for (let x = 0; x < nx; x += 1) {
          if (walls[y * nx + x] > 127) {
            rows += 1;
            break;
          }
        }
      }
      this.reference = rows;
      this.length = 0.1 * this.scale;
    } else {
      this.reference = (this.shape.chord || frontalHeight(this.shape, this.restAngle)) * this.scale;
      this.length = this.shape.length ? this.shape.length * this.scale : this.reference;
    }
    this.applyViscosity();
    this.forgetForces();
  }

  applyViscosity() {
    this.viscosity = (WIND * this.length) / 10 ** this.params.reynolds;
    this.tau = 3 * this.viscosity + 0.5;
    // Close to tau = 1/2 the grid cannot resolve the smallest eddies; the
    // subgrid model supplies their dissipation.
    this.smagorinsky = this.tau < 0.54 ? 0.12 : 0;
  }

  // Forces are only comparable once the flow has adjusted to a change.
  forgetForces() {
    this.settle = 90;
    this.history.length = 0;
    this.coefficients = null;
    this.strouhal = null;
  }

  reset() {
    this.position = [...HOME];
    this.target = [...HOME];
    this.velocity = [0, 0];
    this.push = [0, 0];
    this.theta = this.restAngle;
    this.omega = 0;
    this.shake = 0;
    this.sway = this.empty ? 1 : 0;
    this.glow = 0.7;
    this.held = 0;
    this.stepCount = 0;
    this.strokes.clear();
    this.clearWalls();
    if (this.morph) this.reshape(MORPH_TICKS);
    this.measureBody();
    this.seedStreet();
    // Let the air close up around the body before the first frame.
    const warmup = this.steps > 24 ? 14 : 28;
    this.ticks = 0;
    this.smokeTime = 0;
    runOpening(this.env, warmup, (tick) => {
      this.step();
      if (tick === warmup - 1) this.forgetForces();
    });
  }

  seedStreet() {
    const extent = [this.nx / this.scale, this.ny / this.scale];
    this.lines = this.idealLines;
    const size = this.empty ? 0.09 : clamp(frontalHeight(this.shape, this.restAngle), 0.06, 0.13);
    const body = [HOME[0] * extent[0], HOME[1] * extent[1]];
    const spacing = 2.1 * size;
    const vortices = new Float32Array(VORTICES * 4);
    for (let k = 0; k < VORTICES; k += 1) {
      const side = k % 2 ? 1 : -1;
      vortices.set([body[0] + size * 1.3 + k * spacing, body[1] + side * 0.55 * size, side * -2.6 * size * this.shape.wake, 0.42 * size], k * 4);
    }
    const uniforms = {
      uVortices: vortices, uBody: body, uDrift: 0.86, uExtent: extent, uHeight: extent[1],
      uSway: this.empty ? 0.25 : 0, uWave: (SWAY_RATE * this.scale) / (this.steps * WIND),
      uWind: WIND, uLines: this.lines, uRadius: this.empty ? 0 : 0.5 * size,
    };
    this.glx.draw(this.programs.startFlow, uniforms, this.state.read);
    this.glx.draw(this.programs.startSmoke, uniforms, this.dye.read);
  }

  // Line spacing follows the body, so tall and wide windows match.
  get idealLines() {
    return Math.round((34 * this.ny) / this.scale);
  }

  // ---------------------------------------------------------------- motion

  // Moves the body toward its target. A sudden change of speed is a thump
  // that jolts smoke across the whole tunnel, so the push on the body is
  // limited and builds up over a few ticks, and it brakes in time to stop on
  // the spot. Speeds are in cells per tick here; the lattice needs cells per step.
  moveBody() {
    const { nx, ny, steps, scale } = this;
    const fastest = CARRY_SPEED * steps;
    let [tx, ty] = this.target;
    if (this.shake > 0) {
      const age = SHAKE_TICKS - this.shake;
      const envelope = smooth(age / 40) * smooth(this.shake / 80);
      ty += (0.1 * scale / ny) * Math.sin((age / SHAKE_PERIOD) * Math.PI * 2) * envelope;
      this.shake -= 1;
    }
    const away = [(tx - this.position[0]) * nx, (ty - this.position[1]) * ny];
    const hardest = fastest * CARRY_PUSH;
    const distance = Math.max(1e-6, Math.hypot(...away));
    const speed = Math.min(fastest, 0.25 * distance, Math.sqrt(1.2 * hardest * distance));
    const push = limit(((away[0] * speed) / distance - this.velocity[0]) * 0.7, ((away[1] * speed) / distance - this.velocity[1]) * 0.7, hardest);
    for (const axis of [0, 1]) {
      this.push[axis] += (push[axis] - this.push[axis]) * 0.5;
      this.velocity[axis] += this.push[axis];
    }
    const moving = !this.empty && Math.hypot(...this.velocity) > 0.004;
    if (moving) {
      this.position[0] += this.velocity[0] / nx;
      this.position[1] += this.velocity[1] / ny;
      this.solidDirty = true;
    } else {
      this.velocity = [0, 0];
      this.push = [0, 0];
    }

    // The slider sets the surface speed of the body's widest point. Turning,
    // like carrying, starts and stops gently.
    const windTurn = (WIND * steps) / (this.radius * scale);
    const hardestTurn = TURN_PUSH * windTurn;
    let turn = this.surfaceSpeed * windTurn;
    if (this.params.spin === 0) {
      const error = Math.atan2(Math.sin(this.restAngle - this.theta), Math.cos(this.restAngle - this.theta));
      const size = Math.abs(error);
      turn = size < 1e-4 ? 0 : Math.sign(error) * Math.min(TURN_SPEED * windTurn, 0.25 * size, Math.sqrt(1.2 * hardestTurn * size));
    }
    this.omega += clamp((turn - this.omega) * 0.5, -hardestTurn, hardestTurn);
    if (Math.abs(this.omega) < 1e-6) this.omega = 0;
    if (this.omega) {
      this.theta += this.omega;
      this.solidDirty = true;
    }
    if (moving || Math.abs(turn - this.omega) > 1e-3 || (this.omega && this.params.spin === 0)) this.forgetForces();
    else if (this.settle > 0) this.settle -= 1;

    const busy = moving || this.isHeld;
    this.held += ((this.isHeld ? 1 : 0) - this.held) * 0.25;
    this.glow += ((busy ? 1 : 0.7) - this.glow) * 0.1;
  }

  // A long body sweeps its tips broadside through the air, which then speeds
  // up far more than around a smooth rim. The limit keeps that no faster than
  // the air past the same body held still at a steep angle.
  get surfaceSpeed() {
    const { spin } = this.params;
    return this.params.shape === "cylinder" ? spin : clamp(spin, -TUMBLE_LIMIT, TUMBLE_LIMIT);
  }

  get isHeld() {
    for (const stroke of this.strokes.values()) if (stroke.mode === "carry") return true;
    return false;
  }

  get bodyUniforms() {
    // A hard flick outruns what a low-Mach lattice can carry, so the speed the
    // walls impart is capped even though the outline keeps up.
    const push = limit(this.velocity[0] / this.steps, this.velocity[1] / this.steps, WALL_SPEED_LIMIT);
    return {
      uSolid: this.solid,
      uSize: [this.nx, this.ny],
      uCells: [this.nx, this.ny],
      uCenter: [this.position[0] * this.nx, this.position[1] * this.ny],
      uBodyVelocity: push,
      uSpin: this.omega / this.steps,
      uStamp: this.stamp,
      uTurn: [Math.cos(this.theta), Math.sin(this.theta)],
      uScale: this.scale,
      uWind: WIND,
      uSteps: this.steps,
    };
  }

  // The empty tunnel has nothing to shed eddies, so its wind meanders. A
  // shake there swings the wind instead.
  inlet() {
    if (this.sway === 0) return [WIND, 0];
    const envelope = Math.min(1, this.shake / 30, (SHAKE_TICKS - this.shake) / 30);
    const swing = 0.25 + 0.35 * Math.max(0, envelope);
    return [WIND, WIND * swing * Math.sin(this.ticks * SWAY_RATE)];
  }

  // ------------------------------------------------------------------ step

  updateField(calm = this.field.read.textures[1]) {
    const { field } = this;
    const uFresh = this.ticks === 0 ? 1 : 1 / CALM_TICKS;
    this.glx.draw(this.programs.field, { ...this.bodyUniforms, ...this.populations, uCalm: calm, uFresh }, field.write);
    field.swap();
  }

  updateSolid() {
    const { glx } = this;
    if (this.wallsDirty) {
      glx.upload(this.wallTexture, this.nx, this.ny, "r8", this.walls);
      this.wallsDirty = false;
      this.solidDirty = true;
    }
    if (this.solidDirty) {
      glx.draw(this.programs.compose, { ...this.bodyUniforms, uWalls: this.wallTexture }, this.solid);
      this.solidDirty = false;
    }
  }

  step() {
    const { glx, programs } = this;
    this.moveBody();
    if (this.morph) this.reshape();
    this.sway = clamp(this.sway + (this.empty ? 1 : -1) / SWAY_TICKS, 0, 1);
    this.updateSolid();
    const body = this.bodyUniforms;
    const flow = {
      ...body, uTau: this.tau, uSmagorinsky: this.smagorinsky, uInlet: this.inlet(), uSway: smooth(this.sway),
      uAbsorb: 400 / this.scale, // finer lattices cross the absorbers in more steps
      uCalm: this.field.read.textures[1],
    };
    for (let k = 0; k < this.steps; k += 1) {
      glx.draw(programs.step, { ...flow, ...this.populations }, this.state.write);
      this.state.swap();
    }
    this.stepCount += this.steps;

    this.updateField();
    this.advection.advect(this.dye, this.dyeScratchA, this.dyeScratchB, { uField: this.field }, 1, 1, true);
    glx.draw(programs.inject, { ...body, uDye: this.dye, uField: this.field, uLines: this.lines, uTime: this.smokeTime, uGlow: this.empty ? 0 : this.glow }, this.dye.write);
    this.dye.swap();

    this.ticks += 1;
    // Time in units of body lengths blown past, as in the opening picture.
    this.smokeTime += (this.steps * WIND) / this.scale;
    // Reading the force back stalls the GPU, so it is sampled sparingly.
    if (this.ticks % 4 === 0 && this.settle === 0 && this.reference > 0) this.sampleForces();
  }

  get populations() {
    const [uA, uB, uC] = this.state.read.textures;
    return { uA, uB, uC };
  }

  // -------------------------------------------------------------- measuring

  sampleForces() {
    this.glx.draw(this.programs.force, { ...this.bodyUniforms, ...this.populations, uBodyOnly: this.empty ? 0 : 1 }, this.forceTarget);
    const [fx, fy] = this.glx.reduce(this.forceTarget.texture, this.nx, this.ny, "sum");
    const dynamic = 0.5 * WIND * WIND * this.reference;
    const history = this.history;
    history.push({ step: this.stepCount, drag: fx / dynamic, lift: fy / dynamic });
    if (history.length > 450) history.shift();
    // The force on a tumbling body swings with its angle: average a whole turn.
    const tumbling = this.omega !== 0 && this.params.shape !== "cylinder";
    const span = tumbling ? clamp(Math.round((2 * Math.PI) / Math.abs(this.omega) / 4), 60, 450) : 60;
    const recent = history.slice(-span);
    this.coefficients = tumbling && recent.length < span ? null : {
      drag: recent.reduce((total, item) => total + item.drag, 0) / recent.length,
      lift: recent.reduce((total, item) => total + item.lift, 0) / recent.length,
    };
    if (history.length % 10 === 0 || history.length === 450) this.strouhal = this.estimateStrouhal();
  }

  // Shedding frequency from upward zero crossings of the smoothed lift
  // signal. Reported only when the oscillation is regular; an irregular wake
  // has no single Strouhal number.
  estimateStrouhal() {
    const history = this.history;
    if (history.length < 80) return null;
    const lift = new Float64Array(history.length);
    let mean = 0;
    for (let index = 0; index < history.length; index += 1) {
      let total = 0;
      let count = 0;
      for (let k = Math.max(0, index - 2); k <= Math.min(history.length - 1, index + 2); k += 1) {
        total += history[k].lift;
        count += 1;
      }
      lift[index] = total / count;
      mean += lift[index];
    }
    mean /= lift.length;
    let variance = 0;
    for (const value of lift) variance += (value - mean) ** 2;
    if (Math.sqrt(variance / lift.length) < 0.01) return null;
    const crossings = [];
    for (let index = 1; index < lift.length; index += 1) {
      const before = lift[index - 1] - mean;
      const after = lift[index] - mean;
      if (before < 0 && after >= 0) {
        const t = before / (before - after);
        crossings.push(history[index - 1].step + t * (history[index].step - history[index - 1].step));
      }
    }
    if (crossings.length < 4) return null;
    const period = (crossings[crossings.length - 1] - crossings[0]) / (crossings.length - 1);
    let spread = 0;
    for (let index = 1; index < crossings.length; index += 1) spread += (crossings[index] - crossings[index - 1] - period) ** 2;
    if (Math.sqrt(spread / (crossings.length - 1)) > 0.15 * period) return null;
    return this.length / (WIND * period);
  }

  render() {
    this.glx.draw(this.programs.display, {
      ...this.bodyUniforms,
      uField: this.field,
      uDye: this.dye,
      uView: { smoke: 0, vorticity: 1, speed: 2, pressure: 3 }[this.params.view] ?? 0,
      uPixel: this.nx / this.scale / this.env.canvas.width,
      uHeld: this.held,
      uDot: this.params.shape === "cylinder" ? 1 : 0,
    }, null);
  }

  // ----------------------------------------------------------------- input

  // Distance from the pointer to the body's outline, in body units.
  distanceToBody(p) {
    if (this.empty) return Infinity;
    const x = ((p.x - this.position[0]) * this.nx) / this.scale;
    const y = ((p.y - this.position[1]) * this.ny) / this.scale;
    const cosine = Math.cos(this.theta);
    const sine = Math.sin(this.theta);
    return bodyDistance(this.shape, cosine * x + sine * y, cosine * y - sine * x);
  }

  wallAt(p) {
    const x = clamp(Math.floor(p.x * this.nx), 0, this.nx - 1);
    const y = clamp(Math.floor(p.y * this.ny), 0, this.ny - 1);
    return this.walls[y * this.nx + x] > 127;
  }

  pointerDown(p) {
    if (this.distanceToBody(p) < 0.03) {
      // Remember where it was gripped so it does not jump to the pointer.
      this.shake = 0;
      this.strokes.set(p.id, { mode: "carry", grip: [this.position[0] - p.x, this.position[1] - p.y] });
      this.target = [...this.position];
      this.glow = 1;
      return;
    }
    const mode = this.wallAt(p) ? "erase" : "draw";
    this.strokes.set(p.id, { mode, x: p.x, y: p.y });
    this.paint(p, p.x, p.y, mode, mode === "erase" ? 0.03 : 0.017);
  }

  pointerMove(p) {
    const stroke = this.strokes.get(p.id);
    if (!stroke) return;
    if (stroke.mode === "carry") {
      this.target = [clamp(p.x + stroke.grip[0], 0.08, 0.86), clamp(p.y + stroke.grip[1], 0.05, 0.95)];
      return;
    }
    this.paint(p, stroke.x, stroke.y, stroke.mode, stroke.mode === "erase" ? 0.03 : 0.011);
    stroke.x = p.x;
    stroke.y = p.y;
  }

  pointerUp(p) {
    this.strokes.delete(p.id);
  }

  // Adds or removes a round-ended stroke with soft edges, so walls are smooth
  // to look at; the lattice treats cells more than half covered as solid.
  // Strokes are kept so that a new lattice can be drawn on afresh, sharp.
  paint(p, fromX, fromY, mode, size) {
    if (!this.rasterize(fromX, fromY, p.x, p.y, mode, size)) return;
    this.drawn.push([fromX, fromY, p.x, p.y, mode, size]);
    this.wallsChanged();
  }

  // Returns whether any cell changed.
  rasterize(fromX, fromY, toX, toY, mode, size) {
    const { nx, ny, walls } = this;
    const radius = Math.max(1.6, size * this.scale);
    const [x0, y0, x1, y1] = [fromX * nx, fromY * ny, toX * nx, toY * ny];
    let changed = false;
    const ex = x1 - x0;
    const ey = y1 - y0;
    const along = Math.max(1e-6, ex * ex + ey * ey);
    const reach = radius + 1;
    for (let y = Math.max(0, Math.floor(Math.min(y0, y1) - reach)); y <= Math.min(ny - 1, Math.max(y0, y1) + reach); y += 1) {
      for (let x = Math.max(0, Math.floor(Math.min(x0, x1) - reach)); x <= Math.min(nx - 1, Math.max(x0, x1) + reach); x += 1) {
        const dx = x + 0.5 - x0;
        const dy = y + 0.5 - y0;
        const t = clamp((dx * ex + dy * ey) / along, 0, 1);
        const cover = 255 * clamp(radius + 0.5 - Math.hypot(dx - t * ex, dy - t * ey), 0, 1);
        const index = y * nx + x;
        const before = walls[index];
        walls[index] = mode === "erase" ? Math.min(before, 255 - cover) : Math.max(before, cover);
        changed ||= walls[index] !== before;
      }
    }
    this.wallsDirty ||= changed;
    return changed;
  }

  clearWalls() {
    this.walls.fill(0);
    this.drawn.length = 0;
    this.wallsDirty = true;
  }

  wallsChanged() {
    if (this.empty) this.measureBody();
    else this.forgetForces();
  }

  // -------------------------------------------------------------- controls

  setParam(id) {
    if (id === "shape" || this.shape !== this.loaded) {
      // The new body appears in the running flow, wherever the old one was.
      this.loadShape();
    } else if (id === "angle" || id === "reynolds") {
      this.measureBody();
    } else if (id === "spin") {
      this.forgetForces();
    }
  }

  // Choices that carry others with them. Selecting a body selects its default
  // angle, and the air stays the same: a Reynolds number per chord is larger
  // than one per frontal height. Turning a cylinder (or nothing) would show
  // nothing, so the angle slider brings in the airfoil; it also stops a spin.
  paramDefaults(id, value) {
    if (id === "shape") {
      const units = (shape) => (shape.chord ? Math.log10(shape.chord / frontalHeight(shape, (shape.angle * Math.PI) / 180)) : 0);
      const reynolds = this.params.reynolds + units(SHAPES[value]) - units(this.shape);
      return { angle: SHAPES[value].angle, reynolds: clamp(Math.round(reynolds * 20) / 20, 1.3, 4.3) };
    }
    if (id === "angle") {
      const swap = this.empty || this.params.shape === "cylinder";
      return { spin: 0, ...(swap ? { shape: "airfoil", reynolds: this.paramDefaults("shape", "airfoil").reynolds } : {}) };
    }
    return null;
  }

  action(id) {
    if (id === "shake") {
      this.shake = SHAKE_TICKS;
    } else if (id === "clear") {
      this.clearWalls();
      this.wallsChanged();
    }
  }

  burst() {
    this.action("shake");
  }

  // A new quality tier or window shape changes the lattice under a running
  // scene. The flow, the smoke, the walls, and the body all carry over; a
  // window of another shape stretches the flow, but body and walls stay true.
  resize(env) {
    const { nx, ny, steps } = latticeSize(env);
    if (nx === this.nx && ny === this.ny && steps === this.steps && env.tier.dyeScale === this.env.tier.dyeScale) {
      this.env = env;
      return true;
    }
    const { glx, programs, state, dye, field, gridResources: old } = this;
    const [wider, taller] = [nx / this.nx, ny / this.ny];
    this.allocate(env);
    glx.draw(programs.refitFlow, { uC: state.read.textures[2], uStretch: taller / wider }, this.state.read);
    glx.draw(programs.copy, { uSource: dye }, this.dye.read);
    // Speeds are kept in cells per tick.
    for (const motion of [this.velocity, this.push]) {
      motion[0] *= wider;
      motion[1] *= taller;
    }
    for (const [fromX, fromY, x, y, mode, size] of this.drawn) this.rasterize(fromX, fromY, x, y, mode, size);
    // A changed line count breaks every strand, so a small change waits.
    if (Math.abs(this.idealLines / this.lines - 1) > 0.25) this.lines = this.idealLines;
    this.measureBody();
    this.updateSolid();
    this.updateField(field.read.textures[1]);
    glx.dispose(...old);
    return true;
  }

  readouts() {
    const reynolds = 10 ** this.params.reynolds;
    const waiting = this.empty && this.reference === 0 ? "— (no walls yet)" : "— (flow settling)";
    const limited = Math.abs(this.surfaceSpeed) < Math.abs(this.params.spin);
    const shown = (name) => (this.coefficients ? this.coefficients[name].toFixed(2) : waiting);
    return [
      ["Lattice", `${this.nx} × ${this.ny} (D2Q9)`],
      ["Steps per frame", String(this.steps)],
      [this.shape.length ? "Reynolds (per pin)" : "Reynolds number", reynolds >= 1000 ? `${(reynolds / 1000).toFixed(1)}k` : reynolds.toFixed(0)],
      ["Relaxation time τ", `${this.tau.toFixed(4)}${this.smagorinsky > 0 ? " + LES" : ""}`],
      ["Drag coefficient", shown("drag")],
      ["Lift coefficient", shown("lift")],
      ["Reference length", this.reference > 0 ? `${this.shape.chord ? "chord" : "height"}, ${this.reference.toFixed(0)} cells` : "—"],
      ...(limited ? [["Spin limited to", `${TUMBLE_LIMIT}× wind for this body`]] : []),
      ["Strouhal number", this.strouhal ? this.strouhal.toFixed(3) : this.history.length < 80 ? "— (measuring)" : "— (no regular shedding)"],
    ];
  }

  series() {
    return { label: "Lift coefficient over time", values: this.history.map((item) => item.lift) };
  }

  // Lattice updates per simulation tick, for the throughput readout.
  workPerTick() {
    return this.nx * this.ny * this.steps;
  }

  dispose() {
    this.advection.dispose();
    this.glx.dispose(...this.gridResources, this.stamp, ...Object.values(this.programs));
  }
}

export const tunnelScene = {
  id: "tunnel",
  title: "Wind Tunnel",
  method: "Lattice Boltzmann · D2Q9",
  accent: "#6fd3ff",
  summary: "Carry a body through coloured smoke and watch its wake roll up.",
  hint: "Grab the body, or draw walls",
  about: {
    what: "Lines of smoke blow past a solid body. Behind it the wake is unstable and sheds eddies from alternate sides: a von Kármán vortex street. Drag the body and the air has to follow. Spin it and the wake bends to one side while the body is pushed to the other (the Magnus effect); long bodies turn more slowly, because fast tips would outrun the method. A cylinder is the same at every angle, so moving Angle swaps it for the airfoil. Drag through open air to build walls, tap to place a peg, and start a drag on a wall to rub it out. The panel reports drag, lift, and the Strouhal number (shedding frequency) once the flow has settled, measured against the body's height across the wind or, for the airfoil, its chord.",
    how: "The lattice-Boltzmann method tracks populations of air moving along nine lattice directions. Each step they stream to neighbouring cells and relax toward equilibrium; Navier–Stokes behaviour emerges from that. Air that hits the body bounces back carrying the surface's own velocity, and the same exchange gives the force on it. At high Reynolds numbers a Smagorinsky subgrid model (LES) stands in for eddies smaller than a cell. The flow is two-dimensional, between a frictionless floor and ceiling close enough that the readings come out somewhat higher than in open air. A body moved by hand also makes sound, which layers along the inlet, floor, and ceiling absorb so that its echoes do not shake the smoke. Some of the picture is chosen for looks: the smoke colours, the glow that marks rotation, the way one body melts into the next, and an opening vortex street that is painted in so the wake need not grow from still air. A body flung faster than the solver can follow pushes the air less than it should.",
    where: "This is the method behind production aerodynamics codes such as FluidX3D, PowerFLOW, and OpenLB, used for vehicle and aircraft external flow, wind loads on buildings, and flow through porous rock.",
  },
  controls: [
    { id: "shake", type: "action", label: "Shake it", primary: true },
    { id: "clear", type: "action", label: "Clear walls" },
    { id: "shape", type: "select", label: "Body", value: "cylinder", options: Object.entries(SHAPES).map(([value, shape]) => [value, shape.label]) },
    { id: "view", type: "select", label: "View", value: "smoke", options: [["smoke", "Coloured smoke"], ["vorticity", "Vorticity"], ["speed", "Speed"], ["pressure", "Pressure"]] },
    { id: "reynolds", type: "range", label: "Reynolds number", min: 1.3, max: 4.3, step: 0.05, value: 2.8, format: (v) => { const re = 10 ** v; return re >= 1000 ? `${(re / 1000).toFixed(1)}k` : re.toFixed(0); } },
    { id: "spin", type: "range", label: "Spin (surface speed ÷ wind)", min: -2, max: 2, step: 0.1, value: 0, format: (v) => `${v.toFixed(1)}×` },
    { id: "angle", type: "range", label: "Angle to the wind", min: -45, max: 45, step: 1, value: 0, format: (v) => `${v}°` },
  ],
  create: (env) => new TunnelInstance(env),
};
