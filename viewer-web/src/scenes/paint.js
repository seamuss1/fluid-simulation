// Flow Paint: three inks of different density in a tank of clear water.
//
// The solver's dye channels hold the concentration of each ink, not a colour.
// Colour is applied at display time, so inks keep their identity as they fold
// together, and each one can have its own weight: the first two are denser
// than water and sink, the third is lighter and rises.

import { FlowSolver, flowGridFor } from "../flow-solver.js";
import { clamp, mix } from "../gl.js";

const MAX_MARKS = 16;
const MAX_TWISTS = 24;

const HEADER = `#version 300 es
precision highp float;
precision highp sampler2D;
in vec2 vUv;
out vec4 fragColor;
uniform sampler2D uSource;
uniform vec2 uDomain;
uniform vec2 uTexel;
uniform vec4 uSegment[${MAX_MARKS}];
uniform vec4 uValue[${MAX_MARKS}];
uniform vec4 uShape[${MAX_MARKS}];
uniform int uCount;
uniform vec4 uTwist[${MAX_TWISTS}];
uniform int uTwistCount;
float segmentDistance(vec2 p, vec4 s) {
  vec2 along = s.zw - s.xy;
  float t = clamp(dot(p - s.xy, along) / max(dot(along, along), 1e-9), 0.0, 1.0);
  return length(p - s.xy - along * t);
}
`;

// Lays ink down along up to 16 strokes. Each stroke mixes the water towards
// full-strength ink instead of adding to it, so no source can pile up past a
// concentration of one. Ink strokes with zero ink are clear water.
//
// Twists only matter for the opening picture: each is a rotation that dies off
// with distance, which is an exact incompressible stirring motion, so warping
// the strokes through them gives ink that looks (and is) properly stirred.
const INK = `${HEADER}
uniform vec4 uFade;
uniform vec4 uGather;
vec3 deposit(vec3 c, vec2 p) {
  for (int i = uTwistCount - 1; i >= 0; i--) {
    vec2 d = p - uTwist[i].xy;
    float angle = -uTwist[i].w * exp(-dot(d, d) / (uTwist[i].z * uTwist[i].z));
    float s = sin(angle), k = cos(angle);
    p = uTwist[i].xy + vec2(k * d.x - s * d.y, s * d.x + k * d.y);
  }
  for (int i = 0; i < uCount; i++) {
    float q = segmentDistance(p, uSegment[i]) / uShape[i].x;
    q *= q;
    c = mix(c, uValue[i].rgb, uValue[i].a * exp(-q * q * q));
  }
  return c;
}
void main() {
  vec3 c = max(texture(uSource, vUv).rgb, 0.0);
  vec2 p = vUv * uDomain;
  if (uTwistCount > 0) {
    // Stirring winds threads finer than a coarse grid: average nine samples.
    vec3 sum = vec3(0.0);
    for (int k = 0; k < 9; k++) {
      sum += deposit(c, p + (vec2(k % 3, k / 3) - 1.0) / 3.0 * uTexel * uDomain);
    }
    c = sum / 9.0;
  } else {
    c = deposit(c, p);
  }
  if (uFade.x > 0.0) {
    // Rinse: thin haze clears much faster than solid ink, which keeps clear
    // water between the folds. Ink that has reached its resting place (floor
    // or surface) drains away there, and so does the film that clings to the
    // still water at the side walls.
    float wall = min(p.x, uDomain.x - p.x);
    float total = c.r + c.g + c.b;
    float haze = 1.0 - smoothstep(0.0, 0.42, total);
    vec3 rate = vec3(uFade.y + uFade.z * haze + uFade.w * (1.0 - smoothstep(0.0, 0.03, wall)));
    rate.rg += uFade.w * (1.0 - smoothstep(0.0, 0.16, vUv.y));
    rate.b += uFade.w * smoothstep(0.84, 1.0, vUv.y);
    c *= exp(-uFade.x * rate);
    // Gather: where inks blend, the stronger one wins, so folds keep their
    // colour instead of going grey (the sum is unchanged). Ink the tank is
    // short of thickens where it is still solid, except along those walls.
    total = c.r + c.g + c.b;
    vec3 share = c / (total + 1e-4);
    c += uFade.x * uGather.w * c * (share - dot(share, share));
    float solid = clamp((total - 0.12) * (1.0 - total) * 4.0, 0.0, 1.0);
    solid *= smoothstep(0.0, 0.05, wall);
    c *= 1.0 + uFade.x * uGather.rgb * solid;
  }
  fragColor = vec4(c, 1.0);
}`;

// The matching push: water under the brush is drawn towards the brush's own
// speed. Components sit on cell faces, half a cell from the texel centre.
const PUSH = `${HEADER}
vec2 pushed(vec2 uv, vec2 v) {
  vec2 p = uv * uDomain;
  for (int i = 0; i < uTwistCount; i++) {
    vec2 d = p - uTwist[i].xy;
    v += 0.3 * uTwist[i].w * exp(-dot(d, d) / (uTwist[i].z * uTwist[i].z)) * vec2(-d.y, d.x);
  }
  for (int i = 0; i < uCount; i++) {
    float q = segmentDistance(p, uSegment[i]) / uShape[i].y;
    v = mix(v, uShape[i].zw, uValue[i].w * exp(-q * q));
  }
  return v;
}
void main() {
  vec2 v = texture(uSource, vUv).rg;
  fragColor = vec4(pushed(vUv - vec2(0.5 * uTexel.x, 0.0), v).x, pushed(vUv - vec2(0.0, 0.5 * uTexel.y), v).y, 0.0, 1.0);
}`;

const DISPLAY = `#version 300 es
precision highp float;
precision highp sampler2D;
in vec2 vUv;
out vec4 fragColor;
uniform sampler2D uDye;
uniform vec2 uDomain;
uniform vec2 uInset;
uniform vec3 uInkA;
uniform vec3 uInkB;
uniform vec3 uInkC;
uniform vec3 uWaterTop;
uniform vec3 uWaterBottom;
uniform float uPaper;
uniform float uBoost;
// Thickness of the ink sheet, used only for the surface lighting.
float sheet(vec2 uv) {
  vec3 c = texture(uDye, uv).rgb;
  return 1.0 - exp(-1.7 * (c.r + c.g + c.b));
}
vec2 slope(vec2 uv, float reach) {
  vec2 o = reach / uDomain;
  return vec2(sheet(uv + vec2(o.x, 0.0)) - sheet(uv - vec2(o.x, 0.0)),
    sheet(uv + vec2(0.0, o.y)) - sheet(uv - vec2(0.0, o.y)));
}
void main() {
  // Hide the one-cell wall around the tank.
  vec2 uv = mix(uInset, 1.0 - uInset, vUv);
  vec3 c = max(texture(uDye, uv).rgb, 0.0);
  float total = c.r + c.g + c.b;
  // Fast, thin water shreds ink into fine threads: show those a bit stronger,
  // but neither the haze around them nor solid ink.
  float boost = 1.0 + uBoost * smoothstep(0.03, 0.2, total) * (1.0 - smoothstep(0.3, 0.9, total));
  c *= boost;
  total *= boost;
  vec2 fine = slope(uv, 0.0035);
  vec2 broad = slope(uv, 0.013);
  vec3 normal = normalize(vec3(-(fine * 1.1 + broad * 0.9), 0.9));
  const vec3 sun = normalize(vec3(-0.45, 0.65, 0.62));
  float lit = dot(normal, sun) / sun.z;
  float gleam = pow(max(dot(normal, normalize(sun + vec3(0.0, 0.0, 1.0))), 0.0), 40.0);
  vec2 fromCentre = (vUv - 0.5) * vec2(0.9, 1.0);
  vec3 water = mix(uWaterBottom, uWaterTop, smoothstep(0.0, 1.0, vUv.y));
  vec3 color;
  if (uPaper > 0.5) {
    // Ink in clear water over white: Beer-Lambert absorption, per channel.
    water *= 1.0 - 0.10 * dot(fromCentre, fromCentre);
    vec3 absorbed = c.r * -log(uInkA) + c.g * -log(uInkB) + c.b * -log(uInkC);
    color = water * exp(-1.25 * absorbed);
    float body = 1.0 - exp(-3.0 * total);
    color *= mix(1.0, clamp(lit, 0.6, 1.35), 0.42 * body);
    color += 0.10 * gleam * body * smoothstep(0.02, 0.2, length(fine));
  } else {
    // Opaque pigment over a dark ground. The strongest ink dominates the
    // colour, so neighbouring folds stay distinct instead of greying out.
    water *= 1.0 - 1.1 * dot(fromCentre, fromCentre);
    vec3 w = c * c + 1e-6;
    vec3 tint = (w.r * uInkA + w.g * uInkB + w.b * uInkC) / (w.r + w.g + w.b);
    float cover = 1.0 - exp(-3.4 * total * (0.4 + total));
    tint = pow(tint, vec3(1.0 + 0.45 * smoothstep(0.3, 1.2, total)));
    color = mix(water, tint * clamp(0.12 + 0.88 * lit, 0.25, 1.6), cover);
    color += 0.22 * gleam * cover * smoothstep(0.02, 0.25, length(fine)) * mix(vec3(1.0), tint, 0.5);
  }
  color = pow(clamp(color, 0.0, 1.0), vec3(1.0 / 2.2));
  // One 8-bit step of dither stops the water gradient from banding.
  float grain = fract(52.9829189 * fract(dot(gl_FragCoord.xy, vec2(0.06711056, 0.00583715))));
  fragColor = vec4(color + (grain - 0.5) / 255.0, 1.0);
}`;

const linear = (hex) => [1, 3, 5].map((at) => (parseInt(hex.slice(at, at + 2), 16) / 255) ** 2.2);

// Two sinking inks, then the rising one.
const PALETTES = {
  dusk: { inks: ["#5b5cff", "#ff5d52", "#ffc65a"], top: "#141a38", bottom: "#080a18" },
  paper: { paper: true, inks: ["#2b3fae", "#f0503c", "#f7b52c"], top: "#fbf9f4", bottom: "#f1ede4" },
  lagoon: { inks: ["#12c9b8", "#f4f1e6", "#ff7aa8"], top: "#0d3140", bottom: "#061620" },
  orchid: { paper: true, inks: ["#7a2f9e", "#18a59a", "#ff8f6b"], top: "#fdf7f3", bottom: "#f3e9ea" },
  neon: { inks: ["#ff2e88", "#1fd1ff", "#d8ff3e"], top: "#17131f", bottom: "#0a080e" },
  sumi: { inks: ["#e9e4da", "#e23b2e", "#8f97a3"], top: "#26262a", bottom: "#121214" },
};
for (const palette of Object.values(PALETTES)) {
  palette.inkLinear = palette.inks.map(linear);
  palette.topLinear = linear(palette.top);
  palette.bottomLinear = linear(palette.bottom);
}

const smoothstep = (from, to, x) => {
  const t = clamp((x - from) / (to - from), 0, 1);
  return t * t * (3 - 2 * t);
};

const INKS = [[1, 0, 0], [0, 1, 0], [0, 0, 1]];
const CLEAR = [0, 0, 0];
const FADE_EVERY = 3;
const IDLE_SECONDS = 4;
const HOLD = 0.16;

// Small deterministic generator so scripted input is repeatable per reset.
function createRandom(seed) {
  let state = seed >>> 0;
  return () => {
    state = (state + 0x6d2b79f5) >>> 0;
    let t = Math.imul(state ^ (state >>> 15), 1 | state);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

class PaintInstance {
  constructor(env) {
    this.env = env;
    this.glx = env.glx;
    this.ink = env.glx.program(INK);
    this.push = env.glx.program(PUSH);
    this.display = env.glx.program(DISPLAY);
    this.pointers = new Map();
    this.build(env, null);
    this.applyParams();
    this.seed();
  }

  get params() {
    return this.env.params;
  }

  get width() {
    return this.solver.nx / this.solver.ny;
  }

  // Shapes shrink on narrow screens so a phone still has room between plumes.
  get scale() {
    return clamp(this.width / 1.05, 0.62, 1.1);
  }

  build(env, previous) {
    const { nx, ny } = flowGridFor(env.tier.flowGrid, env.aspect);
    this.solver = new FlowSolver(env.glx, {
      nx,
      ny,
      dyeScale: env.tier.dyeScale,
      pressureCycles: env.tier.pressureCycles,
      highOrder: true,
    });
    if (previous) {
      this.solver.copyFrom(previous);
      previous.dispose();
    }
  }

  resize(env) {
    this.env = env;
    const { nx, ny } = flowGridFor(env.tier.flowGrid, env.aspect);
    const solver = this.solver;
    if (nx !== solver.nx || ny !== solver.ny || env.tier.dyeScale !== solver.dyeScale || env.tier.pressureCycles !== solver.pressureCycles) {
      this.build(env, solver);
      this.applyParams();
    }
    return true;
  }

  applyParams() {
    const s = this.solver.params;
    const thickness = this.params.thickness / 100;
    s.buoyancy = -1.1 * (this.params.weight / 50) ** 1.5;
    s.buoyancyWeights = [1, 0.8, -1.05];
    // Zero at the default settings, full where either slider thins the ink most.
    this.boost = 0.7 * clamp((this.params.weight - 50) / 50 + (40 - this.params.thickness) / 40, 0, 1);
    s.viscosity = 2.5e-3 * thickness * thickness;
    s.confinement = 0;
    s.velocityDamping = 0.997;
    s.dyeDissipation = 1; // the rinse in the ink pass does the fading
  }

  // --------------------------------------------------------------- opening

  seed() {
    this.random = createRandom(11);
    this.time = 0;
    this.steps = 0;
    this.nextAuto = 1.2;
    this.autoInk = 0;
    this.lastTouch = -IDLE_SECONDS;
    this.strokeInk = 0;
    this.formation = 0;
    this.residual = null;
    this.empty();
    this.compose();
    this.measure();
  }

  // Still, clear water.
  empty() {
    this.solver.clear();
    this.marks = [];
    this.emitters = [];
    this.coverage = 0;
    this.amount = [0, 0, 0];
    this.keep = [0, 0, 0];
    this.poured = false;
  }

  // Plumes caught mid-fall, drawn analytically and set moving in the sense
  // they are curled, so the first frame is already a developed picture.
  compose() {
    const width = this.width;
    const s = this.scale;
    const twists = [];
    const strokes = [];
    const plume = (at, from, to, size, ink, lean, curl = 1) => {
      const x = at * width;
      const down = to < from ? 1 : -1;
      const r = size * s;
      let previous = [x - lean * s, from];
      for (let k = 1; k <= 16; k += 1) {
        const t = k / 16;
        const next = [x - lean * s * (1 - t) ** 2 + 0.03 * s * Math.sin(t * 6 + at * 9) * (1 - t), mix(from, to, t)];
        strokes.push([...previous, ...next, r * mix(0.34, 0.2, t), ink]);
        previous = next;
      }
      // The cap: a flat blob whose two shoulders have curled up and under.
      strokes.push([x - r * 0.5, to, x + r * 0.5, to, r * 0.55, ink]);
      const turn = 5 * down * curl;
      twists.push([x - r * 0.95, to + down * r * 0.45, r * 0.8, -turn], [x + r * 0.95, to + down * r * 0.45, r * 0.8, turn]);
    };
    plume(0.2, 1.05, 0.46, 0.15, 0, 0.07);
    plume(0.47, 1.05, 0.72, 0.1, 1, -0.05);
    plume(0.8, 1.05, 0.5, 0.16, 1, 0.06, 0.9);
    plume(0.53, -0.05, 0.4, 0.15, 2, -0.08);
    plume(0.1, -0.05, 0.19, 0.08, 2, 0.02);
    plume(0.86, -0.05, 0.22, 0.09, 2, 0.05);
    plume(0.64, 1.05, 0.2, 0.07, 0, 0.03, 0.8);
    twists.push([0.36 * width, 0.62, 0.15 * s, 1.3], [0.68 * width, 0.36, 0.15 * s, -1.2]);
    for (const [x0, y0, x1, y1, r, ink] of strokes) {
      this.marks.push({ x0: x0 / width, y0, x1: x1 / width, y1, r, reach: r, ink: INKS[ink], amount: 1, vx: 0, vy: 0 });
    }
    const flat = new Float32Array(MAX_TWISTS * 4);
    twists.forEach((twist, index) => flat.set(twist, index * 4));
    this.flush(false, { flat, count: twists.length });
  }

  // ---------------------------------------------------------------- marks

  // Runs every queued stroke through the ink and push passes. The opening
  // also hands over its twists, whose spin seeds the velocity field.
  flush(fade, twist = null) {
    const { glx, solver, marks } = this;
    const count = marks.length;
    if (count === 0 && !fade) return;
    for (let start = 0; start === 0 || start < count; start += MAX_MARKS) {
      const batch = marks.slice(start, start + MAX_MARKS);
      const segment = new Float32Array(MAX_MARKS * 4);
      const value = new Float32Array(MAX_MARKS * 4);
      const shape = new Float32Array(MAX_MARKS * 4);
      const width = this.width;
      batch.forEach((m, k) => {
        segment.set([m.x0 * width, m.y0, m.x1 * width, m.y1], k * 4);
        value.set([m.ink[0], m.ink[1], m.ink[2], m.amount], k * 4);
        shape.set([m.r, m.reach, m.vx, m.vy], k * 4);
      });
      const shared = {
        uDomain: [width, 1],
        uTexel: [1 / solver.nx, 1 / solver.ny],
        uSegment: segment,
        uShape: shape,
        uCount: batch.length,
        uTwist: twist?.flat || new Float32Array(MAX_TWISTS * 4),
        uTwistCount: twist?.count || 0,
      };
      glx.draw(this.ink, {
        ...shared,
        uTexel: [1 / solver.dyeWidth, 1 / solver.dyeHeight],
        uSource: solver.dye,
        uValue: value,
        uFade: fade && start === 0 ? this.rinse() : [0, 0, 0, 0],
        uGather: this.gather(),
      }, solver.dye.write);
      solver.dye.swap();
      if (batch.length === 0) continue;
      batch.forEach((m, k) => { value[k * 4 + 3] = twist ? 0 : m.pull ?? 0.5; });
      glx.draw(this.push, { ...shared, uTwistCount: start === 0 ? shared.uTwistCount : 0, uSource: solver.velocity, uValue: value }, solver.velocity.write);
      solver.velocity.swap();
    }
    this.poured ||= count > 0;
    marks.length = 0;
  }

  // Strength of the rinse: seconds since the last one, then the rate on all
  // ink, the extra on thin haze, and the extra where ink has settled. It eases
  // off as the tank empties and bites harder when it is overfilled.
  rinse() {
    const full = smoothstep(0.05, 0.2, this.coverage);
    const over = Math.max(0, this.coverage - 0.3);
    return [FADE_EVERY / 60, 0.05 * full + 1.6 * over, 0.5 * mix(0.3, 1, full) + 2 * over, 0.9 * mix(0.7, 1, full)];
  }

  // How fast each ink is given back what the haze took, then how fast blended
  // inks separate. The ink is only measured every 1.5 s: a stronger answer to
  // each reading overshoots before the next and makes the picture pulse.
  gather() {
    const back = this.keep.map((keep, k) => (keep > 0 ? 1.5 * clamp(1 - this.amount[k] / keep, 0, 1) : 0));
    return [...back, 2];
  }

  // A small nozzle that pours for `life` seconds. Short lives make drops.
  emit(x, y, ink, { r = 0.03, vx = 0, vy = 0, life = 0.12, delay = 0, auto = false, reach = 1.25, tail = false } = {}) {
    this.emitters.push({ x, y, ink, r: r * this.scale, vx, vy, life, age: -delay, auto, reach, tail });
    if (this.emitters.length > 80) this.emitters.shift();
  }

  runEmitters(dt) {
    const hush = this.time - this.lastTouch < IDLE_SECONDS;
    for (const e of this.emitters) {
      e.age += dt;
      if (e.age <= 0) continue;
      // The tank's own pours close quickly once the player starts drawing.
      if (e.auto && hush) e.life = Math.min(e.life, e.age + 0.25);
      let open = clamp(Math.min(0.5 + e.age * 6, (e.life - e.age) * 5 + 0.4), 0.2, 1);
      // A drop thins to a thread as it lets go, which becomes the stem.
      if (e.tail) open *= mix(1, 0.3, clamp((e.age - 0.16) / 0.14, 0, 1));
      const x = e.x + (e.life > 0.5 ? 0.012 * Math.sin(e.age * 5 + e.x * 20) : 0);
      this.marks.push({ x0: x, y0: e.y, x1: x, y1: e.y, r: e.r * open, reach: e.r * e.reach, ink: e.ink, amount: 0.5, vx: e.vx, vy: e.vy, pull: 0.45 });
    }
    this.emitters = this.emitters.filter((e) => e.age < e.life);
  }

  autoPour() {
    if (!this.params.auto || this.time < this.nextAuto) return;
    // Wait for the player to stop, and for the water to have room.
    if (this.time - this.lastTouch < IDLE_SECONDS || this.coverage > 0.34) return;
    const random = this.random;
    const which = this.autoInk % 3;
    this.autoInk += 1;
    const ink = INKS[which];
    // Successive pours land far apart (golden-ratio spacing). Every fourth is
    // let go near the middle, which the slow turnover otherwise sweeps empty.
    const middle = this.autoInk % 4 === 0;
    const x = middle ? 0.4 + 0.2 * random() : 0.1 + 0.8 * ((this.autoInk * 0.618 + random() * 0.12) % 1);
    const depth = middle ? 0.2 : 0.03;
    const y = which === 2 ? depth : 1 - depth;
    this.emit(x, y, ink, { r: 0.03 + random() * 0.022, vx: (random() - 0.5) * 0.12, vy: which === 2 ? 0.22 : -0.22, life: 1.4 + random() * 2, auto: true });
    this.nextAuto = this.time + 1.1 + random() * 0.7;
  }

  // -------------------------------------------------------------- stepping

  step(dt) {
    this.time += dt;
    this.steps += 1;
    this.autoPour();
    this.runEmitters(dt);
    this.runPointers(dt);
    this.flush(this.steps % FADE_EVERY === 0);
    this.solver.step(dt);
    // Both diagnostics stall for a readback, so they take turns.
    if (this.steps % 90 === 0) this.residual = this.solver.divergenceResidual();
    else if (this.steps % 45 === 0) this.measure();
  }

  measure() {
    const { dye, dyeWidth, dyeHeight } = this.solver;
    const sum = this.glx.reduce(dye.read.texture, dyeWidth, dyeHeight, "sum");
    this.amount = INKS.map((ink, k) => sum[k] / (dyeWidth * dyeHeight));
    this.coverage = this.amount[0] + this.amount[1] + this.amount[2];
    if (!this.poured) return;
    // Fresh ink sets what the tank holds on to, up to a comfortable HOLD.
    this.poured = false;
    const share = Math.min(1, HOLD / Math.max(this.coverage, 1e-6));
    this.keep = this.amount.map((v) => v * share);
  }

  render() {
    const { solver } = this;
    const palette = PALETTES[this.params.palette] || PALETTES.paper;
    this.glx.draw(this.display, {
      uDye: solver.dye,
      uDomain: [this.width, 1],
      uInset: [1.5 / solver.nx, 1.5 / solver.ny],
      uInkA: palette.inkLinear[0],
      uInkB: palette.inkLinear[1],
      uInkC: palette.inkLinear[2],
      uWaterTop: palette.topLinear,
      uWaterBottom: palette.bottomLinear,
      uPaper: palette.paper ? 1 : 0,
      uBoost: this.boost,
    }, null);
  }

  // --------------------------------------------------------------- pointers

  nextInk() {
    const tool = this.params.tool;
    if (tool === "water") return CLEAR;
    if (tool === "light") return INKS[2];
    this.strokeInk += 1;
    return INKS[(this.strokeInk - 1) % (tool === "heavy" ? 2 : 3)];
  }

  get brush() {
    return 0.03 * (this.params.size / 50) ** 0.8;
  }

  pointerDown(p) {
    this.lastTouch = this.time;
    const ink = this.nextInk();
    this.pointers.set(p.id, { x: p.x, y: p.y, fromX: p.x, fromY: p.y, vx: 0, vy: 0, ink, still: 0 });
    // A tap lets go one round drop, which falls (or rises) into a mushroom.
    this.emit(p.x, p.y, ink, { r: this.brush * 1.6, vy: ink === INKS[2] ? 0.3 : -0.3, life: 0.7, reach: 1.7, tail: true });
  }

  pointerMove(p) {
    const held = this.pointers.get(p.id);
    if (!held) return;
    held.x = p.x;
    held.y = p.y;
  }

  pointerUp(p) {
    const held = this.pointers.get(p.id);
    if (!held) return;
    // The last move usually lands in the same frame; draw it before letting go.
    if (held.x !== held.fromX || held.y !== held.fromY) this.stroke(held, 1 / 60);
    this.pointers.delete(p.id);
  }

  runPointers(dt) {
    for (const held of this.pointers.values()) {
      this.lastTouch = this.time;
      this.stroke(held, dt);
    }
  }

  stroke(held, dt) {
    const width = this.width;
    const dx = (held.x - held.fromX) * width;
    const dy = held.y - held.fromY;
    // Smoothed over a few ticks: pointer events rarely line up with ticks.
    held.vx = mix(held.vx, dx / dt, 0.45);
    held.vy = mix(held.vy, dy / dt, 0.45);
    const speed = Math.hypot(held.vx, held.vy);
    // The water picks up part of the brush's speed; all of it would strip
    // the ink off the line as fast as it is laid.
    const limit = 0.55 * Math.min(1, 2.4 / Math.max(speed, 1e-6));
    const clear = held.ink === CLEAR;
    const r = this.brush * this.scale;
    held.still = speed < 0.05 ? held.still + dt : 0;
    const stroke = { x0: held.fromX, y0: held.fromY, x1: held.x, y1: held.y, ink: held.ink };
    if (speed >= 0.05) {
      // Fast strokes draw a thinner line, like a loaded brush.
      const thin = mix(1.15, 0.8, clamp(speed / 2.5, 0, 1));
      this.marks.push({ ...stroke, r: r * thin * (clear ? 1.3 : 1), reach: r * (clear ? 2.2 : 1.5), amount: 0.8, vx: held.vx * limit, vy: held.vy * limit, pull: 0.6 });
    } else if (held.still > 0.12) {
      // Holding still keeps pouring, with a slow pulse that sheds puffs.
      const pulse = 0.85 + 0.25 * Math.sin(this.time * 7);
      const vy = held.ink === INKS[2] ? 0.45 : -0.45;
      this.marks.push({ ...stroke, r: r * pulse, reach: r * 1.3, amount: 0.5, vx: 0.08 * Math.sin(this.time * 3), vy: vy * pulse, pull: 0.45 });
    }
    held.fromX = held.x;
    held.fromY = held.y;
  }

  // ---------------------------------------------------------------- actions

  setParam() {
    this.applyParams();
  }

  action(id) {
    if (id === "burst") this.burst();
    if (id === "clear") {
      this.empty();
      // Auto pour leaves a blank sheet alone for twice the usual pause.
      this.lastTouch = this.time + IDLE_SECONDS;
    }
  }

  // Three formations in turn.
  burst() {
    const random = this.random;
    this.lastTouch = this.time;
    const kind = this.formation % 3;
    this.formation += 1;
    const width = this.width;
    if (kind === 1) {
      // Crown: a ring of jets aimed inwards, which collide and fan out.
      const radius = Math.min(0.36, width * 0.42);
      for (let k = 0; k < 12; k += 1) {
        const angle = (k / 12) * Math.PI * 2 + Math.PI / 12;
        const cx = Math.cos(angle);
        const cy = Math.sin(angle);
        this.emit(0.5 + (cx * radius) / width, 0.52 + cy * radius, INKS[k % 3], { r: 0.038, vx: -cx * 0.7 - cy * 0.2, vy: -cy * 0.7 + cx * 0.2, life: 0.34, reach: 1.5 });
      }
      return;
    }
    // Curtain: drops along the surface let go from the middle outwards, while
    // rising ink is released from the floor to meet them. The third formation
    // sweeps from side to side instead.
    const drops = Math.max(5, Math.round(9 * Math.min(1, width)));
    for (let k = 0; k < drops; k += 1) {
      const t = (k + 0.5) / drops;
      const delay = kind === 0 ? Math.abs(t - 0.5) * 0.9 : t * 1.1;
      const lean = kind === 0 ? 0 : 0.25;
      this.emit(0.05 + 0.9 * t, 0.9 + 0.03 * random(), INKS[k % 2], { r: 0.042 + random() * 0.01, vx: lean, vy: -0.5, life: 0.6, delay, reach: 1.4, tail: true });
      if (k < drops - 1) {
        this.emit(0.05 + 0.9 * (kind === 0 ? t + 0.5 / drops : 1 - t - 0.5 / drops), 0.08, INKS[2], { r: 0.034, vx: -lean, vy: 0.5, life: 0.6, delay: delay + 0.1, reach: 1.4, tail: true });
      }
    }
  }

  reset() {
    this.pointers.clear();
    this.seed();
  }

  readouts() {
    const solver = this.solver;
    const rows = [
      ["Ink in the water", `${(this.coverage * 100).toFixed(0)} %`],
      ["Velocity grid", `${solver.nx} × ${solver.ny}`],
    ];
    if (solver.dyeScale > 1) rows.push(["Ink grid", `${solver.dyeWidth} × ${solver.dyeHeight}`]);
    rows.push(["Pressure solve", `multigrid, ${solver.pressureCycles * 2} V-cycles/step`]);
    if (this.residual) rows.push(["Divergence left", `${(this.residual.relative * 100).toFixed(2)} % of speed`]);
    return rows;
  }

  dispose() {
    this.solver.dispose();
    this.glx.dispose(this.ink, this.push, this.display);
  }
}

export const paintScene = {
  id: "paint",
  title: "Flow Paint",
  method: "Navier–Stokes · projection method",
  accent: "#ff8a6b",
  summary: "Heavy inks sink, light ink rises, and they fold together in clear water.",
  hint: "Drag to draw, hold to pour",
  busier: 5.5, // it opens on almost clear water
  about: {
    what: "Three inks in a tank of clear water. Two are denser than water and sink; the third is lighter and rises. Each drop drags water with it and rolls up into a mushroom-shaped cap, the flat cousin of a smoke ring. Each new stroke picks up the next ink, so you can learn which colours fall and which float.",
    how: "An incompressible Navier–Stokes solver on a staggered grid carries the concentration of each ink with a second-order MacCormack scheme, and each ink pushes back on the water through its own buoyancy. Some of it is staged. A slow rinse clears thin haze and drains ink that settles, and works harder the fuller the tank is. Where inks blend, the stronger one is helped to win, so folds keep their colour instead of going grey. If the tank runs low, ink lost to the rinse is given back to the threads that are left, so a picture keeps moving for minutes with nothing poured in. In very thick water the finer live qualities also cut the spreading of motion short, which a rendered film does not, so its threads look softer. The silky shading treats ink as a lit surface. On the paper palettes colour comes from Beer–Lambert absorption, as in real ink.",
    where: "The same buoyant-plume physics shapes chimney smoke, sewage outfalls, volcanic ash clouds and river plumes in the sea, and projection solvers like this one drive smoke and ink effects in film.",
  },
  controls: [
    { id: "burst", type: "action", label: "Release drops", primary: true },
    { id: "clear", type: "action", label: "Clear" },
    { id: "tool", type: "select", label: "Brush", value: "all", options: [["all", "All inks, in turn"], ["heavy", "Sinking inks"], ["light", "Rising ink"], ["water", "Clear water"]] },
    { id: "palette", type: "select", label: "Colours", value: "paper", options: [["paper", "Ink on paper"], ["dusk", "Dusk"], ["lagoon", "Lagoon"], ["orchid", "Orchid on paper"], ["neon", "Neon"], ["sumi", "Sumi"]] },
    { id: "size", type: "range", label: "Brush size", min: 15, max: 100, value: 50, format: (v) => `${v}%` },
    { id: "weight", type: "range", label: "Ink weight", min: 0, max: 100, value: 50, format: (v) => (v === 0 ? "weightless" : `${v}%`) },
    { id: "thickness", type: "range", label: "Water thickness", min: 0, max: 100, value: 40, format: (v) => `${v}%` },
    { id: "auto", type: "toggle", label: "Auto pour", value: true },
  ],
  create: (env) => new PaintInstance(env),
};
