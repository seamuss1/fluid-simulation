// Convection: a Rayleigh-Benard layer (hot floor, cold ceiling) with a brush
// that heats or chills, and small heaters and coolers the player can pin.
//
// The scalar in the dye texture is theta = T - 1/2, so the floor is +1/2, the
// ceiling -1/2, and the mixed fluid 0. Storing it centred matters: half-float
// targets round toward zero on some GPUs, and with T itself that bias slowly
// drained the whole layer to cold.

import { FlowSolver, flowGridFor } from "../flow-solver.js";
import { clamp, runOpening } from "../gl.js";

// g * beta * delta T for a layer of unit height. It sets the pace only; the
// Rayleigh number (g beta dT / nu kappa) decides the flow regime.
const BUOYANCY = 2.5;
// Friction from the front and back panes of a thin tank, as a decay time in
// seconds. Without it a 2D layer locks into one giant roll, or (with periodic
// sides) a sideways wind that shuts the plumes off.
const PANE_DRAG_TIME = 4;
const MAX_PINS = 8;
const MAX_STROKES = 8;
const MAX_SOURCES = MAX_PINS + MAX_STROKES;
const MAX_PLUMES = 16;
const PIN_RADIUS = 0.034;
// A lone pin runs well past the plates. A crowd runs milder, near the plate
// temperature, or the fluid between them would saturate the colours.
const PIN_THETA = 0.8;
const PIN_CROWD_THETA = 0.6;
const PIN_FEW = 2;
const TORCH_THETA = 0.95;
const TAP_TRAVEL = 0.03;
const TAP_TICKS = 20;
const REFILL_TICKS = 18;
// How far an overturn replaces the old temperatures; the rest shows through.
const REFILL_SHARE = 0.62;
// Pins and brush add net heat, which on its own settles the tank at one flat
// colour. A uniform sink (or source) holds the mean at 1/2: a proportional part
// for quick drift, and a slow integral that learns what the pins put in.
const SINK_GAIN = 0.35;
const SINK_LEARN = 0.05;
const SINK_LIMIT = 0.6;

const HEADER = `#version 300 es
precision highp float;
precision highp sampler2D;
in vec2 vUv;
out vec4 fragColor;
uniform vec2 uTexel;
uniform vec2 uDomain;
`;

// Heat sources are capsules (a stroke segment, or a point for a pin) with a
// Gaussian edge.
const SOURCES = `
uniform vec4 uSegment[${MAX_SOURCES}];
uniform vec4 uSource[${MAX_SOURCES}];
uniform int uCount;
float reach(int i) {
  vec2 a = uSegment[i].xy;
  vec2 ab = (uSegment[i].zw - a) * uDomain;
  vec2 d = (vUv - a) * uDomain;
  float t = clamp(dot(d, ab) / max(dot(ab, ab), 1e-9), 0.0, 1.0);
  d -= ab * t;
  float r = uSource[i].y;
  return exp(-dot(d, d) / (r * r));
}
`;

// The seam an overturn starts from: three waves, fixed in layer heights.
const SEAM = `
const vec3 SEAM_HEIGHT = vec3(0.030, 0.022, 0.012);
vec3 seamWaves() { return max(round(uDomain.x * vec3(3.0, 7.0, 13.0)), 1.0) * 6.2831853; }
vec3 seamPhase(float x) { return seamWaves() * x + vec3(0.4, 2.1, 4.0); }
`;

// One explicit diffusion pass, the isothermal plates, and all heat sources.
// Doing this here rather than in the solver keeps the plates at +-1/2.
const HEAT = `${HEADER}
uniform sampler2D uTheta;
uniform float uAlpha;
uniform float uRefill;
uniform float uSink;
${SOURCES}
${SEAM}
void main() {
  float c = texture(uTheta, vUv).r;
  float sum = texture(uTheta, vUv - vec2(uTexel.x, 0.0)).r + texture(uTheta, vUv + vec2(uTexel.x, 0.0)).r
    + texture(uTheta, vUv - vec2(0.0, uTexel.y)).r + texture(uTheta, vUv + vec2(0.0, uTexel.y)).r;
  float theta = c + uAlpha * (sum - 4.0 * c);
  // Fades out toward the plate temperature it is heading for, so it can never
  // make fluid colder than the ceiling or hotter than the floor.
  theta -= uSink * clamp((0.5 + theta * sign(uSink)) * 3.0, 0.0, 1.0);
  for (int i = 0; i < uCount; i++) {
    theta = mix(theta, uSource[i].x, 1.0 - exp(-uSource[i].z * reach(i)));
  }
  if (uRefill > 0.0) {
    // Hot fluid below cold: an unstable stack whose seam is rippled enough to
    // roll up at once.
    float seam = 0.5 + dot(SEAM_HEIGHT, sin(seamPhase(vUv.x)));
    float x = seamPhase(vUv.x).x;
    float stack = 0.52 + 0.035 * sin(x + 7.0 * vUv.y) * sin(17.0 * vUv.y + 2.0 * sin(x * 0.5));
    theta = mix(theta, stack * (1.0 - 2.0 * smoothstep(-0.010, 0.010, vUv.y - seam)), uRefill);
  }
  if (vUv.y < uTexel.y) theta = 0.5;
  else if (vUv.y > 1.0 - uTexel.y) theta = -0.5;
  fragColor = vec4(theta, 0.0, 0.0, 1.0);
}`;

// The brush drags fluid toward the pointer's own velocity.
const PUSH = `${HEADER}
uniform sampler2D uVelocity;
uniform vec4 uPush[${MAX_SOURCES}];
${SOURCES}
void main() {
  vec2 velocity = texture(uVelocity, vUv).rg;
  for (int i = 0; i < uCount; i++) {
    velocity = mix(velocity, uPush[i].xy, uPush[i].z * reach(i));
  }
  fragColor = vec4(velocity, 0.0, 1.0);
}`;

// During an overturn the old motion gives way to the one the seam grows by
// itself (rising at its crests, sinking at its troughs, fading with distance),
// only about three times stronger, so it rolls up within half a second.
const TURN = `${HEADER}
uniform sampler2D uVelocity;
uniform float uShare;
${SEAM}
vec2 growth(vec2 uv) {
  vec3 k = seamWaves() / uDomain.x;
  vec3 speed = 2.6 * SEAM_HEIGHT * sqrt(k) * exp(-k * abs(uv.y - 0.5));
  vec3 phase = seamPhase(uv.x);
  return vec2(-sign(uv.y - 0.5) * dot(speed, cos(phase)), dot(speed, sin(phase)));
}
void main() {
  vec2 target = vec2(growth(vUv - vec2(0.5 * uTexel.x, 0.0)).x, growth(vUv - vec2(0.0, 0.5 * uTexel.y)).y);
  fragColor = vec4(mix(texture(uVelocity, vUv).rg, target, uShare), 0.0, 1.0);
}`;

// Opening state: a well-mixed interior, thin thermal boundary layers, and
// plumes already on their way. uPlume holds x, tip distance from the plate it
// left, sign (+1 rises from the floor), and a phase.
const PLUMES = `
uniform vec4 uPlume[${MAX_PLUMES}];
uniform int uCount;
vec2 plumeFrame(int i, vec2 uv) {
  vec4 p = uPlume[i];
  float y = p.z > 0.0 ? uv.y : 1.0 - uv.y;
  return vec2((uv.x - p.x) * uDomain.x - 0.03 * sin(y * 7.0 + p.w) * y, y);
}
`;

const SEED_THETA = `${HEADER}
${PLUMES}
void main() {
  float x = vUv.x * 6.2831853;
  vec3 k = max(round(uDomain.x * vec3(2.0, 5.0, 9.0)), 1.0);
  float ripple = 1.0 + 0.35 * sin(k.x * x + 1.0) + 0.3 * sin(k.y * x) + 0.2 * sin(k.z * x + 2.0);
  float theta = 0.5 * exp(-vUv.y / (0.016 * ripple)) - 0.5 * exp(-(1.0 - vUv.y) / (0.016 * (2.0 - ripple)));
  theta += 0.035 * sin(k.x * x + 5.0 * vUv.y) * sin(9.0 * vUv.y + k.y * 0.5 * sin(x));
  for (int i = 0; i < uCount; i++) {
    vec2 q = plumeFrame(i, vUv);
    float h = uPlume[i].y;
    float below = smoothstep(h + 0.01, h - 0.02, q.y);
    float width = 0.011 + 0.03 * exp(-q.y / 0.03);
    float stem = below * exp(-q.x * q.x / (width * width));
    // Cap: a crescent, i.e. a disc with the underside carried away.
    vec2 c = q - vec2(0.0, h);
    float size = 0.03 + 0.055 * h;
    float disc = smoothstep(1.15, 0.75, length(c / vec2(size * 1.25, size)));
    float hollow = smoothstep(1.1, 0.7, length((c + vec2(0.0, size * 0.75)) / vec2(size * 1.1, size * 0.8)));
    float shape = max(stem, disc * (1.0 - 0.9 * hollow));
    theta += uPlume[i].z * 0.46 * shape * (1.0 - 0.35 * h);
  }
  fragColor = vec4(clamp(theta, -0.5, 0.5), 0.0, 0.0, 1.0);
}`;

// Curl of a stream function, so the opening flow is divergence-free: each
// plume head is a vortex pair.
const SEED_VELOCITY = `${HEADER}
${PLUMES}
float stream(vec2 uv) {
  float psi = 0.0;
  for (int i = 0; i < uCount; i++) {
    vec2 q = plumeFrame(i, uv);
    float h = uPlume[i].y;
    vec2 c = (q - vec2(0.0, h * 0.8)) / vec2(0.09, 0.05 + 0.4 * h);
    psi -= uPlume[i].z * 0.55 * q.x * exp(-dot(c, c));
  }
  vec2 wall = min(uv, 1.0 - uv) * uDomain;
  return psi * smoothstep(0.0, 0.06, wall.x) * smoothstep(0.0, 0.06, wall.y);
}
void main() {
  vec2 corner = vUv - 0.5 * uTexel;
  float here = stream(corner);
  float u = (stream(corner + vec2(0.0, uTexel.y)) - here) / uTexel.y;
  float v = -(stream(corner + vec2(uTexel.x, 0.0)) - here) / (uTexel.x * uDomain.x);
  fragColor = vec4(u, v, 0.0, 1.0);
}`;

// v * theta on horizontal faces, for the Nusselt number; theta for the mean.
const FLUX = `${HEADER}
uniform sampler2D uVelocity;
uniform sampler2D uTheta;
void main() {
  float theta = texture(uTheta, vUv).r;
  float below = texture(uTheta, vUv - vec2(0.0, uTexel.y)).r;
  fragColor = vec4(texture(uVelocity, vUv).g * 0.5 * (theta + below), theta, 0.0, 1.0);
}`;

// Small blurred copies of the hot and cold parts, for the light they shed.
const GLOW = `${HEADER}
uniform sampler2D uTheta;
uniform vec2 uStep;
uniform int uExtract;
void main() {
  vec2 sum = vec2(0.0);
  if (uExtract == 1) {
    for (int j = 0; j < 2; j++) for (int i = 0; i < 2; i++) {
      float theta = texture(uTheta, vUv + (vec2(i, j) - 0.5) * 0.5 * uTexel).r;
      sum += 0.25 * max(vec2(theta, -theta) - 0.10, 0.0);
    }
  } else {
    float total = 0.0;
    for (int i = -4; i <= 4; i++) {
      float w = exp(-float(i * i) / 6.2);
      sum += w * texture(uTheta, vUv + float(i) * uStep).rg;
      total += w;
    }
    sum /= total;
  }
  fragColor = vec4(sum, 0.0, 1.0);
}`;

const DISPLAY = `${HEADER}
uniform sampler2D uTheta;
uniform sampler2D uGlow;
uniform int uView;
uniform float uTime;
uniform float uPixel;
uniform vec4 uPin[${MAX_PINS}];
uniform int uPinCount;

// Cubic B-spline from four bilinear taps; the grid is coarser than the canvas.
float smoothTheta(vec2 uv) {
  vec2 p = uv / uTexel - 0.5;
  vec2 f = fract(p);
  p = floor(p) + 0.5;
  vec2 f2 = f * f;
  vec2 f3 = f2 * f;
  vec2 w0 = (1.0 - f) * (1.0 - f) * (1.0 - f) / 6.0;
  vec2 w1 = (4.0 - 6.0 * f2 + 3.0 * f3) / 6.0;
  vec2 w3 = f3 / 6.0;
  vec2 g0 = w0 + w1;
  vec2 g1 = 1.0 - g0;
  vec2 a = (p - 1.0 + w1 / g0) * uTexel;
  vec2 b = (p + 1.0 + w3 / g1) * uTexel;
  return g0.y * (g0.x * texture(uTheta, a).r + g1.x * texture(uTheta, vec2(b.x, a.y)).r)
    + g1.y * (g0.x * texture(uTheta, vec2(a.x, b.y)).r + g1.x * texture(uTheta, b).r);
}
vec3 ramp(float m, vec3 a, vec3 b, vec3 c, vec3 d) {
  m *= 3.0;
  if (m < 1.0) return mix(a, b, m);
  if (m < 2.0) return mix(b, c, m - 1.0);
  return mix(c, d, min(m - 2.0, 1.0));
}
// Diverging map: dark where the fluid is mixed, fire above, ice below. The
// power spreads out the small differences found in the interior.
vec3 thermal(float theta) {
  float m = pow(clamp(abs(theta) * 1.7, 0.0, 1.0), 0.66);
  vec3 neutral = vec3(0.045, 0.030, 0.075);
  return theta > 0.0
    ? ramp(m, neutral, vec3(0.50, 0.07, 0.10), vec3(0.98, 0.40, 0.07), vec3(1.0, 0.90, 0.58))
    : ramp(m, neutral, vec3(0.04, 0.17, 0.46), vec3(0.08, 0.56, 0.86), vec3(0.80, 0.97, 1.0));
}
void main() {
  float theta = smoothTheta(vUv);
  // Gradient per layer height, so shading does not depend on the grid.
  vec2 grad = 0.5 / (uTexel * uDomain) * vec2(
    texture(uTheta, vUv + vec2(uTexel.x, 0.0)).r - texture(uTheta, vUv - vec2(uTexel.x, 0.0)).r,
    texture(uTheta, vUv + vec2(0.0, uTexel.y)).r - texture(uTheta, vUv - vec2(0.0, uTexel.y)).r);
  float steep = length(grad);
  vec2 light = texture(uGlow, vUv).rg;
  vec3 color;
  if (uView == 1) {
    // Knife-edge schlieren: grey level follows the horizontal gradient.
    float knife = grad.x / (6.0 + abs(grad.x));
    color = vec3(0.40, 0.43, 0.47) * (1.0 + 1.25 * knife) + 0.05 * vec3(1.0, 0.5, 0.2) * sign(theta) * min(abs(theta) * 2.0, 1.0);
  } else {
    color = thermal(theta);
    // Rims glow in the plume's own colour; a soft side light gives relief.
    float rim = steep / (steep + 9.0);
    vec3 tint = theta > 0.0 ? vec3(1.0, 0.36, 0.10) : vec3(0.14, 0.56, 1.0);
    float strength = smoothstep(0.0, 0.12, abs(theta));
    color += tint * rim * rim * 0.6 * strength;
    color *= 1.0 + 0.32 * dot(grad, normalize(vec2(-0.6, 0.8))) / (steep + 5.0) * sign(theta);
    color += light.r * vec3(1.0, 0.30, 0.07) * 0.95 + light.g * vec3(0.07, 0.42, 1.0) * 0.95;
  }
  for (int i = 0; i < uPinCount; i++) {
    vec2 d = (vUv - uPin[i].xy) * uDomain;
    float r = length(d) / ${PIN_RADIUS.toFixed(3)};
    if (r > 1.6) continue;
    float aa = uPixel / ${PIN_RADIUS.toFixed(3)};
    float a = atan(d.y, d.x);
    if (uPin[i].z > 0.0) {
      // Heater: a coil of glowing wire.
      float coil = abs(fract(r * 2.0 - a / 6.2831853 + 0.25) - 0.5);
      float wire = smoothstep(0.17 + aa * 2.0, 0.17, coil) * smoothstep(1.0 + aa, 1.0, r) * smoothstep(0.12, 0.2, r);
      float pulse = 0.92 + 0.08 * sin(uTime * 5.0 + float(i));
      color = mix(color, vec3(0.20, 0.03, 0.02), 0.62 * smoothstep(1.12 + aa, 1.12, r));
      color = mix(color, vec3(1.0, 0.80, 0.42) * pulse, wire);
    } else {
      // Cooler: a hexagonal ice crystal.
      float sector = mod(a + 0.5235988, 1.0471976) - 0.5235988;
      float hex = r * cos(sector) / 0.95;
      float edge = smoothstep(0.10 + aa, 0.10, abs(hex - 0.93));
      float spoke = smoothstep(0.055 + aa, 0.055, abs(r * sin(sector))) * step(hex, 0.93);
      float inner = smoothstep(0.06 + aa, 0.06, abs(hex - 0.5)) * 0.7;
      color = mix(color, vec3(0.03, 0.14, 0.32), 0.62 * smoothstep(1.0 + aa, 1.0, hex));
      color = mix(color, vec3(0.86, 0.98, 1.0), max(max(edge, spoke), inner));
    }
  }
  fragColor = vec4(clamp(color, 0.0, 1.0), 1.0);
}`;

const DEFAULT_PINS = [
  { x: 0.28, y: 0.27, sign: 1 },
  { x: 0.73, y: 0.74, sign: -1 },
];

const smooth = (t) => t * t * (3 - 2 * t);

// Small deterministic generator, so every reset opens the same way.
function createRandom(seed) {
  let state = seed >>> 0;
  return () => {
    state = (state + 0x6d2b79f5) >>> 0;
    let t = Math.imul(state ^ (state >>> 15), 1 | state);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

class ConvectionInstance {
  constructor(env) {
    this.env = env;
    this.glx = env.glx;
    this.programs = {
      heat: this.glx.program(HEAT),
      push: this.glx.program(PUSH),
      turn: this.glx.program(TURN),
      seedTheta: this.glx.program(SEED_THETA),
      seedVelocity: this.glx.program(SEED_VELOCITY),
      flux: this.glx.program(FLUX),
      glow: this.glx.program(GLOW),
      display: this.glx.program(DISPLAY),
    };
    this.brushes = new Map();
    this.strokes = [];
    this.build(env, null);
    this.reset();
  }

  build(env, previous) {
    const { nx, ny } = flowGridFor(env.tier.flowGrid, env.aspect);
    this.solver = new FlowSolver(this.glx, {
      nx,
      ny,
      // Temperature drives the flow, so it stays on the velocity grid.
      dyeScale: 1,
      pressureCycles: env.tier.pressureCycles,
      highOrder: true,
      dyeFormat: "rgba32f",
    });
    if (previous) {
      this.solver.copyFrom(previous);
      previous.dispose();
      this.glx.dispose(this.flux, this.glowA, this.glowB);
    }
    this.flux = this.glx.target(nx, ny, { format: "rgba32f", filter: "nearest" });
    // Fixed size in layer heights, so the glow looks the same on every tier.
    const glowHeight = 64;
    const glowWidth = Math.max(16, Math.round((glowHeight * nx) / ny));
    this.glowA = this.glx.target(glowWidth, glowHeight);
    this.glowB = this.glx.target(glowWidth, glowHeight);
    this.applyParams();
  }

  resize(env) {
    this.env = env;
    const { nx, ny } = flowGridFor(env.tier.flowGrid, env.aspect);
    if (nx !== this.solver.nx || ny !== this.solver.ny || env.tier.pressureCycles !== this.solver.pressureCycles) {
      this.build(env, this.solver);
    }
    return true;
  }

  get width() {
    return this.solver.nx / this.solver.ny;
  }

  applyParams() {
    const s = this.solver.params;
    // Unit height and temperature difference, Pr = 1: nu = kappa.
    this.kappa = Math.sqrt(BUOYANCY / 10 ** this.env.params.rayleigh);
    s.viscosity = this.kappa;
    s.buoyancy = BUOYANCY;
    s.buoyancyWeights = [1, 0, 0];
    s.buoyancyReference = 0;
  }

  common() {
    return { uTexel: [1 / this.solver.nx, 1 / this.solver.ny], uDomain: [this.width, 1] };
  }

  reset() {
    const { glx, solver, programs } = this;
    this.steps = 0;
    this.refill = 0;
    this.sink = 0;
    this.learnedSink = 0;
    this.nusselt = null;
    this.mean = 0.5;
    this.strokes.length = 0;
    this.pins = DEFAULT_PINS.map((pin) => ({ ...pin }));

    // Plumes are spaced in layer heights: a narrow layer gets fewer of them.
    const random = createRandom(11);
    const perPlate = clamp(Math.round(this.width / 0.27), 2, MAX_PLUMES / 2);
    const plumes = new Float32Array(MAX_PLUMES * 4);
    for (let index = 0; index < perPlate * 2; index += 1) {
      const slot = (index + 0.5 + 0.55 * (random() - 0.5)) / (perPlate * 2);
      const tall = (index >> 1) % 2 === 0;
      plumes.set([slot, (tall ? 0.42 : 0.16) + 0.24 * random(), index % 2 ? -1 : 1, random() * 6.28], index * 4);
    }
    solver.clear();
    const seed = { ...this.common(), uPlume: plumes, uCount: perPlate * 2 };
    glx.draw(programs.seedTheta, seed, solver.dye.read);
    glx.draw(programs.seedVelocity, seed, solver.velocity.read);
    // Lets the drawn plume heads roll up before the first frame.
    runOpening(this.env, 24, () => this.advance(1 / 60));
  }

  // Everything that adds or removes heat this step.
  collectSources(dt) {
    const pins = this.pins;
    const size = this.env.params.brush / 1000;
    const strokes = this.strokes.splice(0);
    for (const brush of this.brushes.values()) {
      // Half the way per tick. A slow screen reports the pointer once in several
      // ticks, which would otherwise make one hard shove of an even movement.
      const x = (brush.fromX + brush.x) / 2;
      const y = (brush.fromY + brush.y) / 2;
      strokes.push({ ax: brush.fromX, ay: brush.fromY, bx: x, by: y, sign: brush.sign });
      brush.fromX = x;
      brush.fromY = y;
      brush.ticks += 1;
    }
    const active = strokes.slice(-MAX_STROKES);
    const count = active.length + pins.length;
    const segment = new Float32Array(MAX_SOURCES * 4);
    const source = new Float32Array(MAX_SOURCES * 4);
    const push = new Float32Array(MAX_SOURCES * 4);
    active.forEach((stroke, index) => {
      segment.set([stroke.ax, stroke.ay, stroke.bx, stroke.by], index * 4);
      source.set([TORCH_THETA * stroke.sign, size, 30 * dt, 0], index * 4);
      let vx = ((stroke.bx - stroke.ax) * this.width) / dt;
      let vy = (stroke.by - stroke.ay) / dt;
      const speed = Math.hypot(vx, vy);
      const scale = speed > 2.4 ? 2.4 / speed : 1;
      vx *= scale;
      vy *= scale;
      // A resting brush only heats; buoyancy does the rest.
      push.set([vx, vy, clamp(speed * 1.5, 0, 0.6), 0], index * 4);
    });
    const crowd = clamp((pins.length - PIN_FEW) / (MAX_PINS - PIN_FEW), 0, 1);
    const pinTheta = PIN_THETA + (PIN_CROWD_THETA - PIN_THETA) * crowd;
    pins.forEach((pin, index) => {
      const slot = (active.length + index) * 4;
      segment.set([pin.x, pin.y, pin.x, pin.y], slot);
      source.set([pinTheta * pin.sign, PIN_RADIUS * 0.85, 9 * dt, 0], slot);
    });
    return { segment, source, push, count, moving: active.length };
  }

  step(dt) {
    this.advance(dt);
    this.steps += 1;
    if (this.steps % 60 === 0) {
      this.measure();
      this.balance();
    }
  }

  advance(dt) {
    const { glx, solver, programs } = this;
    const common = this.common();
    const sources = this.collectSources(dt);

    if (sources.moving > 0) {
      glx.draw(programs.push, {
        ...common, uVelocity: solver.velocity, uSegment: sources.segment, uSource: sources.source,
        uPush: sources.push, uCount: sources.moving,
      }, solver.velocity.write);
      solver.velocity.swap();
    }

    // An overturn cross-fades to the new stack, and eases off toward the end so
    // the seam is already rolling up when it is done.
    let refill = 0;
    if (this.refill > 0) {
      const left = (ticks) => 1 - REFILL_SHARE * smooth(1 - ticks / REFILL_TICKS);
      refill = 1 - left(this.refill - 1) / left(this.refill);
      this.refill -= 1;
      glx.draw(programs.turn, { ...common, uVelocity: solver.velocity, uShare: 0.16 }, solver.velocity.write);
      solver.velocity.swap();
    }
    solver.params.velocityDamping = Math.exp(-dt / PANE_DRAG_TIME);
    solver.step(dt);

    const alpha = this.kappa * dt * solver.ny * solver.ny;
    const passes = Math.max(1, Math.ceil(alpha / 0.23));
    const rates = sources.source;
    for (let index = 0; index < sources.count; index += 1) rates[index * 4 + 2] /= passes;
    for (let pass = 0; pass < passes; pass += 1) {
      glx.draw(programs.heat, {
        ...common, uTheta: solver.dye, uAlpha: alpha / passes, uSegment: sources.segment, uSource: rates,
        uCount: sources.count, uRefill: pass === 0 ? refill : 0, uSink: (this.sink * dt) / passes,
      }, solver.dye.write);
      solver.dye.swap();
    }
  }

  // Volume-averaged vertical heat flux over the purely conductive flux.
  measure() {
    const { glx, solver } = this;
    glx.draw(this.programs.flux, { ...this.common(), uVelocity: solver.velocity, uTheta: solver.dye }, this.flux);
    const [flux, theta] = glx.reduce(this.flux.texture, solver.nx, solver.ny, "sum");
    const cells = solver.nx * solver.ny;
    const sample = 1 + flux / cells / this.kappa;
    this.nusselt = this.nusselt === null ? sample : this.nusselt + (sample - this.nusselt) * 0.15;
    this.mean = 0.5 + theta / cells;
  }

  // Sets the sink, in tank temperatures per second, from the measured mean.
  balance() {
    const excess = this.mean - 0.5;
    this.learnedSink = clamp(this.learnedSink + SINK_LEARN * excess, -SINK_LIMIT, SINK_LIMIT);
    this.sink = clamp(this.learnedSink + SINK_GAIN * excess, -SINK_LIMIT, SINK_LIMIT);
  }

  render(time) {
    const { glx, solver, programs } = this;
    const common = this.common();
    const glowTexel = [1 / this.glowA.width, 1 / this.glowA.height];
    glx.draw(programs.glow, { uTexel: glowTexel, uTheta: solver.dye, uExtract: 1 }, this.glowA);
    glx.draw(programs.glow, { uTexel: glowTexel, uTheta: this.glowA, uStep: [glowTexel[0], 0], uExtract: 0 }, this.glowB);
    glx.draw(programs.glow, { uTexel: glowTexel, uTheta: this.glowB, uStep: [0, glowTexel[1]], uExtract: 0 }, this.glowA);
    const pins = new Float32Array(MAX_PINS * 4);
    this.pins.forEach((pin, index) => pins.set([pin.x, pin.y, pin.sign, 0], index * 4));
    glx.draw(programs.display, {
      ...common,
      uTheta: solver.dye,
      uGlow: this.glowA,
      uView: this.env.params.view === "schlieren" ? 1 : 0,
      uTime: time,
      uPixel: 1.5 / glx.gl.drawingBufferHeight,
      uPin: pins,
      uPinCount: this.pins.length,
    }, null);
  }

  pinAt(x, y) {
    let best = null;
    let bestDistance = PIN_RADIUS * 1.6;
    for (const pin of this.pins) {
      const distance = Math.hypot((x - pin.x) * this.width, y - pin.y);
      if (distance < bestDistance) {
        best = pin;
        bestDistance = distance;
      }
    }
    return best;
  }

  pointerDown(p) {
    const sign = this.env.params.tool === "chill" ? -1 : 1;
    this.brushes.set(p.id, {
      x: p.x, y: p.y, fromX: p.x, fromY: p.y, downX: p.x, downY: p.y, sign, travel: 0, ticks: 0,
    });
  }

  pointerMove(p) {
    const brush = this.brushes.get(p.id);
    if (!brush) return;
    // Distance from the press, not path length, so finger jitter stays a tap.
    brush.travel = Math.max(brush.travel, Math.hypot((p.x - brush.downX) * this.width, p.y - brush.downY));
    brush.x = p.x;
    brush.y = p.y;
  }

  pointerUp(p) {
    const brush = this.brushes.get(p.id);
    if (!brush) return;
    this.brushes.delete(p.id);
    if (brush.travel < TAP_TRAVEL && brush.ticks < TAP_TICKS) {
      this.togglePin(brush);
    } else if (brush.x !== brush.fromX || brush.y !== brush.fromY) {
      // Movement since the last step still counts.
      this.strokes.push({ ax: brush.fromX, ay: brush.fromY, bx: brush.x, by: brush.y, sign: brush.sign });
      if (this.strokes.length > MAX_STROKES) this.strokes.shift();
    }
  }

  // Tap empty fluid to pin a heater or cooler, tap one to take it out.
  togglePin(brush) {
    const pin = this.pinAt(brush.x, brush.y);
    if (pin) {
      this.setPins(this.pins.filter((other) => other !== pin));
      return;
    }
    const kept = this.pins.slice(-(MAX_PINS - 1));
    this.setPins([...kept, { x: brush.x, y: clamp(brush.y, 0.05, 0.95), sign: brush.sign }]);
  }

  // When the surplus of heaters (or coolers) shrinks, the sink shrinks with it;
  // left to unlearn it slowly, the tank would swing to the other colour.
  setPins(pins) {
    const surplus = (list) => list.reduce((sum, pin) => sum + pin.sign, 0);
    const before = surplus(this.pins);
    let share = before === 0 ? 1 : clamp(surplus(pins) / before, 0, 1);
    if (pins.length === 0) share = 0;
    this.sink *= share;
    this.learnedSink *= share;
    this.pins = pins;
  }

  setParam() {
    this.applyParams();
  }

  action(id) {
    if (id === "burst") this.burst();
    if (id === "clear") this.setPins([]);
  }

  burst() {
    this.refill = REFILL_TICKS;
  }

  readouts() {
    const { solver } = this;
    const ratio = this.nusselt === null ? "measuring…" : `${Math.max(0, this.nusselt).toFixed(0)} × conduction`;
    // Pins feed in heat of their own, so with them it is not the textbook number.
    const label = this.pins.length > 0 ? "Heat carried, with pins" : "Heat carried (Nusselt)";
    const percent = Math.round(this.sink * 100);
    return [
      [label, ratio],
      ["Mean temperature", this.mean.toFixed(2)],
      [percent < 0 ? "Tank-wide warming" : "Tank-wide cooling", `${Math.abs(percent)}% per s`],
      ["Heaters and coolers", `${this.pins.length} of ${MAX_PINS}`],
      ["Grid", `${solver.nx} × ${solver.ny}`],
    ];
  }

  dispose() {
    this.solver.dispose();
    this.glx.dispose(this.flux, this.glowA, this.glowB, ...Object.values(this.programs));
  }
}

export const convectionScene = {
  id: "convection",
  title: "Convection",
  method: "Navier–Stokes · Boussinesq buoyancy",
  accent: "#ff8a4c",
  summary: "Hot plumes rise, cold plumes sink, and you hold the torch.",
  hint: "Drag to heat, tap to pin",
  about: {
    what: "A thin tank of fluid with a hot floor and a cold ceiling. Warm fluid is lighter and rises, cold fluid is heavier and sinks, so the thin layers at the two plates keep breaking up into plumes. Your brush adds hot or cold fluid and drags it along. A tap pins a heater or a cooler in place, and another tap removes it; place a few to build your own circulation. Overturn restacks the tank with cold fluid on top of hot and lets it collapse.",
    how: "Rayleigh–Bénard convection: temperature is carried by a Navier–Stokes flow, spreads by diffusion, and pushes back as buoyancy (the Boussinesq approximation). The Rayleigh number sets how strongly buoyancy beats viscosity and heat diffusion. The heat carried is the measured upward heat flow, averaged over the tank, divided by what still fluid would conduct between the plates. Without pins that is the Nusselt number; pins and the brush add heat of their own, so with them it is only a comparison. A mild drag stands in for the friction of the front and back glass. The pins are porous, so fluid passes through them. They and the brush go beyond the plate temperatures, the pins less so when there are many. One correction is not part of the standard problem: heaters and coolers rarely cancel out, so the whole tank is gently cooled or warmed to hold its mean temperature midway between the plates (the tank-wide readout gives the rate, in percent of the plate difference). Overturn also gives the seam a push, so it rolls up sooner than it would alone. Colours and glow are artistic; the schlieren view shades sideways temperature gradients, as the optical method does. Near the top of the Rayleigh range the grid is too coarse for the thinnest layers.",
    where: "This is the standard model problem for weather and ocean circulation, mantle convection, stellar interiors, and the cooling of electronics and reactors.",
  },
  controls: [
    { id: "burst", type: "action", label: "Overturn", primary: true },
    { id: "clear", type: "action", label: "Remove pins" },
    { id: "tool", type: "select", label: "Brush", value: "heat", options: [["heat", "Heat"], ["chill", "Chill"]] },
    { id: "brush", type: "range", label: "Brush size", min: 15, max: 80, value: 34, format: (v) => `${(v / 10).toFixed(1)}% of height` },
    { id: "rayleigh", type: "range", label: "Rayleigh number", min: 7, max: 9.5, step: 0.1, value: 8.5, format: (v) => `10^${Number(v).toFixed(1)}` },
    { id: "view", type: "select", label: "View", value: "thermal", options: [["thermal", "Temperature"], ["schlieren", "Schlieren"]] },
  ],
  create: (env) => new ConvectionInstance(env),
};
