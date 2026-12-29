// Candle: a flame in a closed room, seen once as smoke and once as the wind
// that carries it.
//
// Two scalars ride on one Navier-Stokes solve. Temperature lives on the
// solver's own grid, where it drives the flow. Smoke does nothing but show it,
// so it gets a single-channel texture several times finer: that is where the
// crisp filaments come from.
//
// The flames are simulated on the GPU as well. A small state texture holds, for
// each candle, how strongly it burns, how it leans and how long it has been
// out, all from the air sampled around the wick. Nothing has to be read back to
// decide whether a draught blows a candle out.

import { FlowSolver, flowGridFor } from "../flow-solver.js";
import { clamp, createRandom, runOpening } from "../gl.js";

const MAX_CANDLES = 5;
const MAX_TOUCHES = 4;
const MAX_STROKES = MAX_TOUCHES + MAX_CANDLES;

const TICK = 1 / 60;

// Lengths are in room heights, times in seconds. Those of the candle shrink in
// a room narrower than this, or one flame would fill it.
const FULL_SIZE_WIDTH = 1.05;
const FLAME_HEIGHT = 0.18;
const FLAME_HALF_WIDTH = 0.034;
const WAX_HEIGHT = 0.1;
const WAX_HALF_WIDTH = 0.0155;
// g * beta * T for the hottest gas. It sets the pace of the whole scene.
const BUOYANCY = 1.2;
const FLAME_THETA = 2.2;
// Rate at which gas at theta = 1 radiates its heat away.
const RADIATION = 1.5;
// The room loses heat, or a hot layer would build up under the ceiling and
// stop the plume; and friction from the front and back walls keeps the air
// from settling into one ever faster roll. A narrow room needs more of it.
const COOLING_TIME = 4;
const PANE_DRAG_TIME = 3;
const RELIGHT_AFTER = 4.5;
// Wind that starts to put a full-size flame out.
const BLOW_OUT_SPEED = 1.3;
const UPDRAUGHT = 1.2;

// How unevenly the two sides of a flame burn. Without it a lone plume in a
// symmetric room takes much longer to start swaying.
const FLICKER = 3.5;

const STROKE_SPEED = 3.2;
const PUFF_TICKS = 14;
const CARRY_SPEED = 2.6;
const FOLLOW_TIME = 0.05;
const TAP_TRAVEL = 0.025;
const TAP_TICKS = 24;
// The shell runs at most this many ticks between two pointer events.
const MAX_SPREAD = 3;
// A hand this fast on a candle swipes at it, or lets go of it in full swing.
const FLICK_SPEED = 1.2;
const WARM_UP_TICKS = 40;

// Orders from the player to a flame, read by the state pass, and how long the
// measurements may take to show the effect.
const ORDER_TICKS = 30;
const SNUFF = 1;
const TOGGLE = 2;
const LIGHT = 3;
const LIGHT_NEW = 4;

// Measurement strip: one column per tick.
const RING = 512;
const CHART_TICKS = 240;
// Frequencies tried for the sway, in Hz. Slower than these, the plume drifts.
const RHYTHMS = Array.from({ length: 87 }, (_, index) => 0.7 + 0.05 * index);
const RING_ROWS = 3;
const READ_EVERY = 10;
const PROBE_ABOVE_TIP = 0.06;
// Right under the ceiling the air has to stop, so a candle held high is
// measured beside its tip.
const PROBE_TOP = 0.9;

// Automatic view, in seconds. The first change comes as soon as the plume has
// spread under the ceiling, and none while a hand is at work.
const AUTO_FIRST = 6;
const AUTO_HOLD = 1;
const AUTO_SMOKE = 11;
const AUTO_ARROWS = 6;
const AUTO_FADE = 1.1;

const BACKGROUND = [0.043, 0.055, 0.09];

const HEADER = `#version 300 es
precision highp float;
precision highp sampler2D;
in vec2 vUv;
out vec4 fragColor;
uniform vec2 uTexel;
uniform vec2 uDomain;
`;

// Air velocity in room heights per second, from the staggered grid.
const AIR = `
uniform sampler2D uVelocity;
vec2 air(vec2 uv) {
  return vec2(texture(uVelocity, uv + vec2(0.5 * uTexel.x, 0.0)).r, texture(uVelocity, uv + vec2(0.0, 0.5 * uTexel.y)).g);
}
`;

// uCandle: wick position in uv, and the candle's own velocity.
// uState, row 0: burn 0..1, seconds since it went out (0 = lit), exposure to
// wind, length factor. Row 1: tilt from the vertical, lower and upper half.
//
// A flame is a teardrop bent along a quadratic Bezier from foot to tip.
const FLAMES = `
uniform sampler2D uState;
uniform sampler2D uBefore;
uniform vec4 uCandle[${MAX_CANDLES}];
uniform float uDt;
uniform float uScale;
// dark: seconds since it went out.
struct Flame { vec2 foot; vec2 knee; vec2 tip; float height; float width; float burn; float dark; };
vec2 heading(float tilt) { return vec2(sin(tilt), cos(tilt)); }
// The flame during this tick, from t = 0 (as it was) to 1 (as it is now).
Flame flameAt(int i, float t) {
  vec4 a = mix(texelFetch(uBefore, ivec2(i, 0), 0), texelFetch(uState, ivec2(i, 0), 0), t);
  vec4 b = mix(texelFetch(uBefore, ivec2(i, 1), 0), texelFetch(uState, ivec2(i, 1), 0), t);
  // A growing or dying flame shrinks toward the wick; a stretched one thins.
  float size = sqrt(a.x);
  float height = ${FLAME_HEIGHT.toFixed(3)} * uScale * size * a.w;
  vec2 foot = uCandle[i].xy * uDomain - (1.0 - t) * uDt * uCandle[i].zw;
  vec2 knee = foot + 0.5 * height * heading(b.x);
  return Flame(foot, knee, knee + 0.5 * height * heading(b.y), height, ${FLAME_HALF_WIDTH.toFixed(3)} * uScale * size / sqrt(a.w), a.x, a.y);
}
vec2 along(Flame f, float s) { return mix(mix(f.foot, f.knee, s), mix(f.knee, f.tip, s), s); }
// Position in the flame's own frame: signed distance from the centreline, and
// s = 0 (foot) .. 1 (tip), found by Newton steps from the chord.
vec2 local(Flame f, vec2 p) {
  vec2 chord = f.tip - f.foot;
  float s = clamp(dot(p - f.foot, chord) / max(dot(chord, chord), 1e-9), 0.0, 1.0);
  vec2 bend = f.tip - 2.0 * f.knee + f.foot;
  vec2 tangent = chord;
  for (int k = 0; k < 3; k++) {
    tangent = 2.0 * (f.knee - f.foot + s * bend);
    vec2 d = along(f, s) - p;
    s = clamp(s - dot(d, tangent) / max(dot(tangent, tangent) + 2.0 * dot(d, bend), 1e-6), 0.0, 1.0);
  }
  vec2 d = p - along(f, s);
  return vec2(length(d) * sign(d.x * tangent.y - d.y * tangent.x), s);
}
// Approximate signed distance: round foot, widest at 0.4 of the height,
// pointed tip.
float teardrop(Flame f, vec2 q) {
  float s = q.y;
  if (s <= 0.0 || s >= 1.0) return abs(q.x);
  float k = 1.0 - s * sqrt(s);
  float w2 = f.width * f.width / 0.2233;
  float edge = w2 * s * k * k;
  vec2 grad = vec2(2.0 * q.x, w2 * k * (k - 3.0 * s * sqrt(s)) / f.height);
  // Right close to the outline only: the gradient vanishes on the centreline,
  // and the glow reaches further out.
  float near = max((q.x * q.x - edge) / max(length(grad), 1e-5), -f.width);
  return mix(near, abs(q.x) - sqrt(edge), smoothstep(0.002, 0.01, near));
}
// Smoke from a wick that has just gone out.
float wisp(float dark) { return smoothstep(0.05, 0.35, dark) * (1.0 - smoothstep(2.2, 4.4, dark)); }
`;

// One texel column per candle; see FLAMES for the layout.
const STATE = `${HEADER}
${AIR}
${FLAMES}
uniform vec4 uOrder[${MAX_CANDLES}];
void main() {
  int i = int(gl_FragCoord.x);
  bool first = gl_FragCoord.y < 1.0;
  vec4 a = texelFetch(uState, ivec2(i, 0), 0);
  vec4 b = texelFetch(uState, ivec2(i, 1), 0);
  float order = uOrder[i].x;
  if (order > 3.5) { a = vec4(0.0, 0.0, 0.0, 1.0); b = vec4(0.0); }
  if (uCandle[i].x < 0.0) { fragColor = vec4(0.0, 1e3, 0.0, 1.0); return; }

  Flame f = flameAt(i, 1.0);
  float reach = ${FLAME_HEIGHT.toFixed(3)} * uScale * max(a.w, 0.7);
  // The flame follows the gas, so it tilts by sideways over upward speed.
  float speed = 0.0;
  for (int k = 0; k < 2; k++) {
    float s = 0.45 + 0.6 * float(k);
    vec2 wind = air((f.foot + reach * s * heading(b.x)) / uDomain) - uCandle[i].zw;
    speed = length(wind);
    b[k] += (clamp(atan(wind.x, 0.42 + 0.8 * max(wind.y, 0.0)), -1.3, 1.3) - b[k]) * (1.0 - exp(-uDt / (0.05 + 0.03 * float(k))));
  }

  // The hand that carries a candle shields it, so only the air's own speed
  // counts, sampled on both sides of the flame from wick to tip. Flames below
  // or beside this one can make it rise at up to ${UPDRAUGHT.toFixed(1)}, which does no harm.
  float gust = 0.0;
  for (int k = 0; k < 4; k++) {
    vec2 side = uScale * vec2(0.03, 0.02 + 0.05 * float(k));
    vec2 wind = 0.5 * (air((f.foot + vec2(-side.x, side.y)) / uDomain) + air((f.foot + side) / uDomain));
    gust = max(gust, length(vec2(wind.x, max(-wind.y, wind.y - ${UPDRAUGHT.toFixed(1)}))));
  }
  bool lit = a.y <= 0.0;
  // Below zero, the hand that lit it still shields it.
  if (a.z < 0.0) a.z = min(0.0, a.z + 6.0 * uDt);
  else a.z = max(0.0, a.z + uDt * (gust > ${BLOW_OUT_SPEED.toFixed(1)} * sqrt(uScale) ? 25.0 * gust : -5.0));
  if (lit && a.z > 1.0) lit = false;
  if (order > 0.5) {
    lit = order > 1.5 && (order > 2.5 || !lit);
    if (lit) a.z = -2.0;
    // Being put out again starts the wait anew, so that all relight together.
    else a.y = 0.0;
  }
  if (lit) {
    a.y = 0.0;
  } else {
    a.y += uDt;
    // Relights by itself in calm air, or from a flame held to the wick.
    bool touched = false;
    for (int j = 0; j < ${MAX_CANDLES}; j++) {
      if (j == i || uCandle[j].x < 0.0) continue;
      Flame other = flameAt(j, 1.0);
      if (other.burn > 0.3 && teardrop(other, local(other, f.foot + vec2(0.0, 0.01))) < 0.03 * uScale) touched = true;
    }
    if ((a.y > ${RELIGHT_AFTER.toFixed(1)} && gust < 0.7) || (a.y > 0.8 && touched)) { a.y = 0.0; a.z = 0.0; }
  }
  a.z = min(a.z, 1.2);
  a.x += ((lit ? 1.0 : 0.0) - a.x) * (1.0 - exp(-uDt / (lit ? 0.16 : 0.05)));
  float stretch = clamp(0.36 + 0.95 * speed + 0.05 * uOrder[i].y, 0.7, 1.35);
  a.w += (stretch - a.w) * (1.0 - exp(-uDt / 0.07));
  fragColor = first ? a : b;
}`;

// Heat released by the flames. The gas relaxes toward the flame temperature,
// which stays bounded however long it lingers.
const HEAT = `${HEADER}
#define RADIATION ${RADIATION.toFixed(2)}
${FLAMES}
uniform sampler2D uTheta;
uniform float uHeat;
uniform vec4 uOrder[${MAX_CANDLES}];
// Signed distance to the hot gas around the upper half of the flame: a larger
// teardrop, open below.
float mantle(Flame f, vec2 p) {
  f.width *= 1.1;
  f.height *= 1.25;
  f.tip += 0.25 * f.height * normalize(f.tip - f.knee);
  vec2 q = local(f, p);
  return teardrop(f, q) + (f.width + 0.015) * smoothstep(0.62, 0.36, q.y);
}
void main() {
  float theta = texture(uTheta, vUv).r;
  vec2 p = vUv * uDomain;
  for (int i = 0; i < ${MAX_CANDLES}; i++) {
    if (distance(p, uCandle[i].xy * uDomain) > 0.36 * uScale) continue;
    Flame f = flameAt(i, 1.0);
    if (distance(p, f.knee) > 0.04 + f.width + 0.85 * f.height) continue;
    if (f.burn > 0.01) {
      float inside = smoothstep(0.008, -0.012, min(teardrop(f, local(f, p)), mantle(f, p)));
      // The two sides never burn quite alike, which is what starts the sway.
      float side = 1.0 + uOrder[i].y * clamp((p.x - along(f, 0.6).x) / f.width, -1.0, 1.0);
      theta = mix(theta, max(theta, ${FLAME_THETA.toFixed(1)} * uHeat * f.burn), 1.0 - exp(-uDt * 9.0 * uHeat * side * inside));
    }
    vec2 d = (p - f.foot - vec2(0.0, 0.012)) / 0.012;
    theta = mix(theta, max(theta, 0.3), 1.0 - exp(-uDt * 12.0 * wisp(f.dark) * exp(-dot(d, d))));
  }
  // Hot gas also loses heat by radiation, which grows steeply with temperature.
  float hot = theta * theta * theta;
  theta /= pow(1.0 + 3.0 * RADIATION * uDt * hot, 1.0 / 3.0);
  fragColor = vec4(theta, 0.0, 0.0, 1.0);
}`;

// Smoke leaves the upper part of a flame, or the bare wick once it is out.
//
// Wind can carry the smoke of one tick several flame widths away, so stamping
// the source once per tick would leave a row of separate flames. The smoke is
// released in steps instead, each already carried by the air for the rest of
// the tick, while the flame itself moves and dies down in between.
const SMOKE = `${HEADER}
${AIR}
${FLAMES}
#define STEPS 8
uniform sampler2D uSmoke;
uniform float uAmount;
uniform float uLasting;
void main() {
  vec2 p = vUv * uDomain;
  vec2 drift = uDt * air(vUv);
  float released = 0.0;
  float burning = 0.0;
  for (int i = 0; i < ${MAX_CANDLES}; i++) {
    burning += texelFetch(uState, ivec2(i, 0), 0).x;
    if (distance(p, uCandle[i].xy * uDomain) > 0.36 * uScale) continue;
    Flame was = flameAt(i, 0.0);
    Flame now = flameAt(i, 1.0);
    // Skips the air that no smoke from here can have reached in this tick.
    float range = 0.02 + 0.5 * distance(now.knee, now.tip) + now.width + length(drift) + distance(was.tip, now.tip);
    if (min(distance(p, 0.5 * (now.knee + now.tip)), distance(p, now.foot)) > range) continue;
    // A flame makes smoke at a steady rate, so a carried one leaves a thinner
    // trail, from its tip.
    float carried = length(uCandle[i].zw);
    float widths = (0.35 + 0.61 * uAmount) / (1.0 + 1.3 * carried);
    float from = 0.63 + 0.16 * min(carried, 1.0);
    float edge = 0.002 + distance(now.tip - was.tip, drift) / float(STEPS);
    for (int k = 0; k < STEPS; k++) {
      float t = (float(k) + 0.5) / float(STEPS);
      vec2 q = p - (1.0 - t) * drift;
      Flame f = Flame(mix(was.foot, now.foot, t), mix(was.knee, now.knee, t), mix(was.tip, now.tip, t),
        mix(was.height, now.height, t), widths * mix(was.width, now.width, t), mix(was.burn, now.burn, t), now.dark);
      if (f.burn > 0.01) {
        vec2 at = local(f, q);
        released += 200.0 * f.burn * smoothstep(edge, -edge, teardrop(f, at)) * smoothstep(from - 0.15, from + 0.15, at.y);
      }
      vec2 d = (q - f.foot - vec2(0.0, 0.014)) / 0.005;
      released += 60.0 * wisp(f.dark) * exp(-dot(d, d));
    }
  }
  // Several candles share the room, so their smoke has to clear sooner.
  float smoke = texture(uSmoke, vUv).r * exp(-uDt / uLasting * pow(max(burning, 1.0), 0.7));
  fragColor = vec4(mix(smoke, max(smoke, uAmount), 1.0 - exp(-uDt / float(STEPS) * released)), 0.0, 0.0, 1.0);
}`;

// A stroke drags the air along its path toward the pointer's own velocity.
const PUSH = `${HEADER}
uniform sampler2D uVelocity;
uniform vec4 uSegment[${MAX_STROKES}];
uniform vec4 uPush[${MAX_STROKES}];
uniform int uCount;
void main() {
  vec2 velocity = texture(uVelocity, vUv).rg;
  for (int i = 0; i < uCount; i++) {
    vec2 a = uSegment[i].xy;
    vec2 ab = (uSegment[i].zw - a) * uDomain;
    vec2 d = (vUv - a) * uDomain;
    d -= ab * clamp(dot(d, ab) / max(dot(ab, ab), 1e-9), 0.0, 1.0);
    d /= uPush[i].w;
    velocity = mix(velocity, uPush[i].xy, uPush[i].z * exp(-dot(d, d)));
  }
  fragColor = vec4(velocity, 0.0, 1.0);
}`;

// One column of the measurement strip: the air above the first flame, and
// how strongly each candle burns.
const RECORD = `${HEADER}
${AIR}
${FLAMES}
uniform int uFirst;
void main() {
  int row = int(gl_FragCoord.y);
  if (row == 0) {
    // The plume may lean, so take the fastest rise within reach of the flame.
    vec2 p = uCandle[uFirst].xy * uDomain;
    p.y = min(p.y + ${(FLAME_HEIGHT + PROBE_ABOVE_TIP).toFixed(3)} * uScale, ${PROBE_TOP.toFixed(2)});
    vec2 fastest = vec2(0.0, -1e3);
    for (int k = -12; k <= 12; k++) {
      vec2 wind = air((p + vec2(0.0125 * uScale * float(k), 0.0)) / uDomain);
      if (wind.y > fastest.y) fastest = wind;
    }
    fragColor = vec4(fastest, 0.0, 1.0);
    return;
  }
  vec4 burn = vec4(0.0);
  for (int k = 0; k < 4; k++) {
    int i = (row - 1) * 4 + k;
    if (i < ${MAX_CANDLES}) burn[k] = texelFetch(uState, ivec2(i, 0), 0).x;
  }
  fragColor = burn;
}`;

const DISPLAY = `${HEADER}
${FLAMES}
uniform sampler2D uSmoke;
uniform vec2 uMix;
uniform float uPixel;
float box(vec2 p, vec2 b, float r) {
  vec2 q = abs(p) - b + r;
  return length(max(q, 0.0)) + min(max(q.x, q.y), 0.0) - r;
}
void main() {
  // Leaves out the ring of wall cells.
  vec2 uv = uTexel + vUv * (1.0 - 2.0 * uTexel);
  vec2 p = uv * uDomain;
  vec3 color = vec3(${BACKGROUND.join(", ")});
  float smoke = texture(uSmoke, uv).r;
  color = mix(color, vec3(0.845, 0.855, 0.89), uMix.x * smoothstep(0.08, 0.95, smoke));
  float aa = 0.75 * uPixel;
  for (int i = 0; i < ${MAX_CANDLES}; i++) {
    if (uCandle[i].x < 0.0) continue;
    Flame f = flameAt(i, 1.0);
    vec2 q = p - f.foot;
    if (dot(q, q) > 0.15 * uScale * uScale) continue;
    // Wax and wick.
    vec2 stick = vec2(${WAX_HALF_WIDTH.toFixed(4)}, ${(WAX_HEIGHT * 0.5).toFixed(4)}) * uScale;
    float wax = box(q + vec2(0.0, stick.y + 0.004), stick, 0.004);
    color = mix(color, vec3(0.20, 0.23, 0.32), smoothstep(aa, -aa, wax));
    float wick = box(q - vec2(0.0, 0.003), vec2(0.0016, 0.009), 0.0015);
    float ember = exp(-1.1 * f.dark);
    color = mix(color, mix(vec3(0.42, 0.44, 0.52), vec3(1.0, 0.46, 0.32), ember), smoothstep(aa, -aa, wick));
    if (f.burn < 0.01) continue;
    float d = teardrop(f, local(f, p));
    vec2 g = (p - along(f, 0.4)) / (uScale * vec2(0.075, 0.12));
    color += vec3(0.94, 0.42, 0.34) * f.burn * (0.10 * exp(-dot(g, g)) + 0.16 * exp(-max(d, 0.0) / 0.006));
    vec3 coral = mix(vec3(0.937, 0.459, 0.408), vec3(0.85, 0.39, 0.345), uMix.y * (1.0 - uMix.x));
    color = mix(color, coral, smoothstep(aa, -aa, d));
  }
  fragColor = vec4(color, 1.0);
}`;

// The arrows: one quad per lattice point, which looks up its own velocity.
const ARROW_VERTEX = `#version 300 es
precision highp float;
precision highp sampler2D;
uniform vec2 uTexel;
uniform vec2 uDomain;
uniform vec2 uCanvas;
uniform ivec2 uLattice;
uniform float uUnit;
uniform float uWeight;
uniform vec4 uTouch[${MAX_TOUCHES}];
${AIR}
out vec2 vPoint;
flat out float vLength;
flat out float vAlpha;
void main() {
  ivec2 cell = ivec2(gl_InstanceID % uLattice.x, gl_InstanceID / uLattice.x);
  vec2 at = (vec2(cell) + 0.5) / vec2(uLattice);
  vec2 uv = uTexel + at * (1.0 - 2.0 * uTexel);
  vec2 wind = air(uv);
  float speed = length(wind);
  vec2 along = speed > 1e-5 ? wind / speed : vec2(0.0, 1.0);
  float pitch = uCanvas.y / float(uLattice.y);
  // Length grows with speed and levels off at under three lattice cells.
  vLength = 2.8 * pitch * tanh(speed / 1.05);
  float shown = uWeight;
  for (int i = 0; i < ${MAX_TOUCHES}; i++) {
    vec2 d = (uv - uTouch[i].xy) * uDomain / 0.17;
    shown = max(shown, uTouch[i].z * exp(-dot(d, d)));
  }
  vAlpha = shown * mix(0.20, 1.0, smoothstep(0.0, 0.20, speed));
  vec2 corner = vec2(float(gl_VertexID % 2), float(gl_VertexID / 2)) * 2.0 - 1.0;
  vec2 reach = vec2(0.5 * vLength + 3.0 * uUnit, 4.0 * uUnit);
  vPoint = corner * reach;
  vec2 offset = vPoint.x * along + vPoint.y * vec2(-along.y, along.x);
  gl_Position = vec4((at + offset / uCanvas) * 2.0 - 1.0, 0.0, 1.0);
}`;

const ARROW = `#version 300 es
precision highp float;
in vec2 vPoint;
flat in float vLength;
flat in float vAlpha;
uniform float uUnit;
out vec4 fragColor;
void main() {
  // A dot in still air, a dart when slow, a shaft with a head when fast.
  float head = min(3.6 * uUnit, 0.7 * vLength);
  float tip = 0.5 * vLength;
  float barb = mix(0.65, 1.7, smoothstep(0.0, 4.0 * uUnit, vLength)) * uUnit;
  float shaft = length(vec2(max(abs(vPoint.x) - max(tip - 0.6 * uUnit, 0.0), 0.0), vPoint.y)) - 0.62 * uUnit;
  float t = clamp((tip + 0.5 * uUnit - vPoint.x) / max(head, 1e-3), 0.0, 1.0);
  float inside = vPoint.x > tip - head ? abs(vPoint.y) - barb * t : 1e3;
  float d = min(shaft, max(inside, vPoint.x - tip - 0.5 * uUnit));
  fragColor = vec4(vec3(0.93, 0.94, 0.97) * vAlpha * smoothstep(0.5, -0.5, d), 1.0);
}`;

// Small deterministic generator, so every reset opens the same way.
class CandleInstance {
  constructor(env) {
    this.env = env;
    this.glx = env.glx;
    const { glx } = this;
    this.programs = {
      state: glx.program(STATE),
      heat: glx.program(HEAT),
      smoke: glx.program(SMOKE),
      push: glx.program(PUSH),
      record: glx.program(RECORD),
      display: glx.program(DISPLAY),
      arrow: glx.program(ARROW, ARROW_VERTEX),
    };
    this.state = glx.double(MAX_CANDLES, 2, { format: "rgba32f", filter: "nearest" });
    this.strip = glx.target(RING, RING_ROWS, { format: "rgba32f", filter: "nearest" });
    this.readback = { buffer: env.gl.createBuffer(), data: new Float32Array(RING * RING_ROWS * 4), fence: null, ticks: 0 };
    this.pointers = new Map();
    this.shown = null;
    this.build(env, null);
    this.reset();
  }

  build(env, previous) {
    const { glx } = this;
    const { nx, ny } = flowGridFor(env.tier.flowGrid, env.aspect);
    // One channel each: temperature and smoke need no more.
    const format = glx.floatLinear ? "r32f" : "r16f";
    this.solver = new FlowSolver(glx, {
      nx, ny, dyeScale: 1, pressureCycles: env.tier.pressureCycles, highOrder: true, dyeFormat: format,
    });
    // Several smoke texels per air cell, about the same number of them for
    // every shape of room.
    const { flowGrid } = env.tier;
    const scale = clamp(Math.round(Math.sqrt((9.5 * flowGrid * flowGrid) / (nx * ny))), 2, clamp(Math.floor(2048 / flowGrid), 2, 4));
    const smoke = {
      field: glx.double(nx * scale, ny * scale, { format }),
      scratchA: glx.target(nx * scale, ny * scale, { format }),
      scratchB: glx.target(nx * scale, ny * scale, { format }),
    };
    if (previous) {
      this.solver.copyFrom(previous);
      glx.draw(this.solver.programs.copy, { uSource: this.smoke.field }, smoke.field.read);
      previous.dispose();
      glx.dispose(...Object.values(this.smoke));
    }
    this.smoke = smoke;
    this.applyParams();
  }

  resize(env) {
    this.env = env;
    const { nx, ny } = flowGridFor(env.tier.flowGrid, env.aspect);
    if (nx !== this.solver.nx || ny !== this.solver.ny || env.tier.pressureCycles !== this.solver.pressureCycles) {
      const { floor } = this;
      this.build(env, this.solver);
      // Candles change size with the room. Each keeps its place between floor
      // and ceiling, so one that stood on the floor still does.
      const settle = ({ x, y }) => this.confine({ x, y: 1 - ((1 - y) * (1 - this.floor)) / (1 - floor) });
      for (const candle of this.candles) if (candle) Object.assign(candle, settle(candle), { goal: settle(candle.goal) });
    }
    return true;
  }

  get width() {
    return this.solver.nx / this.solver.ny;
  }

  get scale() {
    return clamp(this.width / FULL_SIZE_WIDTH, 0.7, 1);
  }

  // Height of the wick of a candle that stands on the floor.
  get floor() {
    return WAX_HEIGHT * this.scale + 0.01;
  }

  applyParams() {
    const s = this.solver.params;
    this.viscosity = 10 ** this.env.params.thickness;
    s.buoyancy = BUOYANCY;
    s.buoyancyWeights = [1, 0, 0];
    s.velocityDamping = Math.exp(-TICK / (PANE_DRAG_TIME * this.scale));
    s.dyeDissipation = Math.exp(-TICK / COOLING_TIME);
  }

  reset() {
    const { solver, smoke } = this;
    this.random = createRandom(7);
    this.ticks = 0;
    this.looseHands = [];
    this.touches = [];
    this.puff = null;
    this.side = -1;
    this.history = null;
    this.spectrum = RHYTHMS.map(() => 0);
    this.spectra = 0;
    this.dropReadback();
    // Slots, not a list: a candle's index is its column in the state texture.
    this.candles = new Array(MAX_CANDLES).fill(null);
    this.place(0, 0.5, 0);
    this.expect(true);
    solver.clear();
    solver.clearTargets(smoke.field.read, this.state.read, this.strip);
    runOpening(this.env, WARM_UP_TICKS, (tick) => {
      this.step(TICK);
      if (tick === WARM_UP_TICKS - 1) this.startView();
    });
  }

  startView() {
    this.viewTicks = 60 * (AUTO_SMOKE - AUTO_FIRST);
    this.holdTicks = 0;
  }

  // Viscosity and heat conduction. In thick air on the finest grids the
  // solver's own would switch to an iteration that falls short, so the scene
  // calls for as many rounds of its exact passes as it takes.
  diffuse(field, scratchKey, dt) {
    const { solver } = this;
    const alpha = this.viscosity * dt * solver.ny ** 2;
    const rounds = Math.ceil(alpha / 5);
    for (let round = 0; round < rounds; round += 1) solver.diffuse(field, scratchKey, alpha / rounds, solver.common.uTexel);
  }

  // --------------------------------------------------------------- candles

  place(slot, x, y) {
    const at = this.confine({ x, y });
    this.candles[slot] = { ...at, goal: at, vx: 0, vy: 0, order: LIGHT_NEW, noise: 0, born: this.ticks, carrier: null };
  }

  // Keeps the wax and the flame inside the room.
  confine({ x, y }) {
    const side = (0.05 * this.scale) / this.width;
    return { x: clamp(x, side, 1 - side), y: clamp(y, this.floor, 0.78) };
  }

  candleAt(x, y) {
    let best = null;
    let nearest = 1;
    const { scale } = this;
    for (const candle of this.candles) {
      if (!candle) continue;
      // Generous: a finger covers the whole flame.
      const reach = Math.hypot(((x - candle.x) * this.width) / (0.03 + 0.03 * scale), (y - candle.y - 0.045 * scale) / (0.15 * scale));
      if (reach < nearest) {
        best = candle;
        nearest = reach;
      }
    }
    return best;
  }

  addCandle(x, y) {
    const slot = this.candles.indexOf(null);
    if (slot >= 0) {
      this.place(slot, x, y);
      return;
    }
    // All are in use: the one that has stood longest comes over.
    const oldest = this.candles.filter((candle) => !candle.carrier).sort((a, b) => a.born - b.born)[0];
    if (oldest) Object.assign(oldest, { goal: this.confine({ x, y }), born: this.ticks, order: LIGHT });
  }

  // The candle to measure: the first that burns, or the first there is.
  get first() {
    const burning = this.candles.findIndex((candle, i) => candle && this.lit[i]);
    return burning >= 0 ? burning : this.candles.findIndex(Boolean);
  }

  release(candle) {
    if (candle.carrier) candle.carrier.candle = null;
    candle.carrier = null;
  }

  moveCandles(dt) {
    for (const candle of this.candles) {
      if (!candle) continue;
      const hand = candle.carrier;
      if (hand) candle.goal = this.confine({ x: hand.atX + hand.gripX, y: hand.atY + hand.gripY });
      // Follows the hand with a little weight, never so fast that the flame
      // skips over the air in between.
      const vx = ((candle.goal.x - candle.x) * this.width) / FOLLOW_TIME;
      const vy = (candle.goal.y - candle.y) / FOLLOW_TIME;
      const limit = Math.min(1, CARRY_SPEED / Math.max(Math.hypot(vx, vy), 1e-6));
      candle.vx = vx * limit;
      candle.vy = vy * limit;
      candle.x += (candle.vx * dt) / this.width;
      candle.y += candle.vy * dt;
      candle.noise += (2 * this.random() - 1 - candle.noise) * (1 - Math.exp(-dt / 0.16));
    }
  }

  // ------------------------------------------------------------ simulation

  // Pointer events come once per displayed frame, which can be several ticks.
  // The hand follows one tick behind and covers the distance evenly until the
  // next event is due, so it pushes equally hard at every frame rate.
  moveHands(dt) {
    const hands = [...this.looseHands, ...this.pointers.values()];
    for (const hand of hands) {
      hand.fromX = hand.atX;
      hand.fromY = hand.atY;
      hand.atX += (hand.x - hand.atX) / hand.spread;
      hand.atY += (hand.y - hand.atY) / hand.spread;
      hand.spread = Math.max(1, hand.spread - 1);
      hand.ticks += 1;
      hand.quiet += 1;
      hand.vx = ((hand.atX - hand.fromX) * this.width) / dt;
      hand.vy = (hand.atY - hand.fromY) / dt;
    }
    this.looseHands = this.looseHands.filter((hand) => hand.atX !== hand.x || hand.atY !== hand.y);
    return hands.filter((hand) => !hand.candle && Math.hypot(hand.vx, hand.vy) > 0);
  }

  // Air pushed this tick: by hands, and by a puff at the flames.
  collectStrokes(hands) {
    const active = hands.slice(-MAX_TOUCHES).map((hand) => {
      const speed = Math.hypot(hand.vx, hand.vy);
      const limit = Math.min(1, STROKE_SPEED / speed);
      return {
        ax: hand.fromX, ay: hand.fromY, bx: hand.atX, by: hand.atY, vx: hand.vx * limit, vy: hand.vy * limit, radius: 0.06,
        // A fast stroke is gone after a tick or two, so it has to grip harder.
        strength: clamp(speed * 1.6, 0, 0.6) + clamp((speed - 2) * 0.2, 0, 0.3),
      };
    });
    if (this.puff) {
      const { side, ticks } = this.puff;
      for (const candle of this.candles) {
        if (!candle) continue;
        const x = candle.x + (side * (0.034 * ticks - 0.2)) / this.width;
        // Beside a wall the air can hardly move sideways, so the button does not
        // rely on the wind alone.
        if (ticks === PUFF_TICKS - 4) candle.order = SNUFF;
        active.push({ ax: x, ay: candle.y + 0.03, bx: x, by: candle.y + 0.05, vx: side * 2.3, vy: 0.25, strength: 0.55, radius: 0.055 });
      }
      this.puff.ticks += 1;
      if (this.puff.ticks > PUFF_TICKS) this.puff = null;
    }
    return active;
  }

  flames() {
    const candle = new Float32Array(MAX_CANDLES * 4).fill(-10);
    this.candles.forEach((c, i) => c && candle.set([c.x, c.y, c.vx, c.vy], i * 4));
    return { ...this.solver.common, uState: this.state.read, uBefore: this.state.write, uCandle: candle, uDt: TICK, uScale: this.scale };
  }

  step(dt) {
    const { glx, solver, programs, smoke } = this;
    const { params } = this.env;

    const hands = this.moveHands(dt);
    this.moveCandles(dt);
    const orders = new Float32Array(MAX_CANDLES * 4);
    this.candles.forEach((candle, i) => {
      if (!candle) return;
      orders.set([candle.order, clamp(FLICKER * candle.noise, -0.9, 0.9)], i * 4);
      candle.order = 0;
    });
    glx.draw(programs.state, {
      ...this.flames(), uBefore: this.state.read, uVelocity: solver.velocity, uOrder: orders,
    }, this.state.write);
    this.state.swap();
    const flames = this.flames();

    const strokes = this.collectStrokes(hands);
    if (strokes.length > 0) {
      const segment = new Float32Array(MAX_STROKES * 4);
      const push = new Float32Array(MAX_STROKES * 4);
      strokes.forEach((stroke, i) => {
        segment.set([stroke.ax, stroke.ay, stroke.bx, stroke.by], i * 4);
        push.set([stroke.vx, stroke.vy, stroke.strength, stroke.radius], i * 4);
      });
      glx.draw(programs.push, {
        ...solver.common, uVelocity: solver.velocity, uSegment: segment, uPush: push, uCount: strokes.length,
      }, solver.velocity.write);
      solver.velocity.swap();
    }
    this.fadeTouches(dt);

    glx.draw(programs.heat, {
      ...flames, uTheta: solver.dye, uHeat: params.heat / 100, uOrder: orders,
    }, solver.dye.write);
    solver.dye.swap();
    this.diffuse(solver.dye, "dyeScratchA", dt);
    this.diffuse(solver.velocity, "velocityScratch", dt);
    solver.step(dt);

    solver.advection.advect(
      smoke.field, smoke.scratchA, smoke.scratchB, { ...solver.common, uVelocity: solver.velocity },
      dt, 1, true,
    );
    glx.draw(programs.smoke, {
      ...flames, uVelocity: solver.velocity, uSmoke: smoke.field, uAmount: (params.smoke / 100) ** 0.6, uLasting: params.lasting,
    }, smoke.field.write);
    smoke.field.swap();

    this.record(flames);
    this.ticks += 1;
    if (this.pointers.size > 0) this.holdTicks = 60 * AUTO_HOLD;
    else if (this.holdTicks > 0) this.holdTicks -= 1;
    else this.viewTicks += 1;
  }

  // ---------------------------------------------------------- measurements

  // Adds this tick to the strip, and fetches the strip a few times per second
  // through a buffer, so that the CPU never waits for the GPU.
  record(flames) {
    const { glx, readback } = this;
    const { gl } = glx;
    glx.use(this.programs.record, { ...flames, uVelocity: this.solver.velocity, uFirst: this.first });
    gl.bindFramebuffer(gl.FRAMEBUFFER, this.strip.fbo);
    gl.viewport(this.ticks % RING, 0, 1, RING_ROWS);
    gl.drawArrays(gl.TRIANGLES, 0, 3);

    if (readback.fence && gl.clientWaitSync(readback.fence, 0, 0) !== gl.TIMEOUT_EXPIRED) {
      this.dropReadback();
      gl.bindBuffer(gl.PIXEL_PACK_BUFFER, readback.buffer);
      gl.getBufferSubData(gl.PIXEL_PACK_BUFFER, 0, readback.data);
      gl.bindBuffer(gl.PIXEL_PACK_BUFFER, null);
      this.measure();
    }
    if (!readback.fence && this.ticks % READ_EVERY === 0) {
      gl.bindBuffer(gl.PIXEL_PACK_BUFFER, readback.buffer);
      gl.bufferData(gl.PIXEL_PACK_BUFFER, readback.data.byteLength, gl.STREAM_READ);
      gl.readPixels(0, 0, RING, RING_ROWS, gl.RGBA, gl.FLOAT, 0);
      gl.bindBuffer(gl.PIXEL_PACK_BUFFER, null);
      readback.fence = gl.fenceSync(gl.SYNC_GPU_COMMANDS_COMPLETE, 0);
      readback.ticks = this.ticks;
    }
  }

  dropReadback() {
    if (this.readback.fence) this.glx.gl.deleteSync(this.readback.fence);
    this.readback.fence = null;
  }

  measure() {
    const { data, ticks } = this.readback;
    const texel = (row, column) => (row * RING + column) * 4;
    const now = ticks % RING;
    if (ticks >= this.trustFrom) {
      this.lit = this.candles.map((candle, i) => Boolean(candle) && data[texel(1 + (i >> 2), now) + (i % 4)] > 0.3);
    }
    const count = Math.min(ticks + 1, RING);
    const sideways = [];
    let rise = 0;
    for (let age = count - 1; age >= 0; age -= 1) {
      const at = texel(0, (now - age + RING) % RING);
      sideways.push(data[at]);
      if (age < 60) rise += data[at + 1] / Math.min(count, 60);
    }
    this.history = { sideways, rise, sway: this.swayFrequency(sideways) };
  }

  // The strongest rhythm of the plume in Hz, or 0 when it hardly sways or only
  // drifts. It wanders, so its spectrum is averaged over some seconds.
  swayFrequency(values) {
    if (values.length < CHART_TICKS || Math.max(...values) - Math.min(...values) < 0.015) return 0;
    const fresh = spectrum(values);
    this.spectra += 1;
    const share = Math.max(0.03, 1 / this.spectra);
    this.spectrum = fresh.map((power, i) => this.spectrum[i] + (power - this.spectrum[i]) * share);
    const strongest = this.spectrum.indexOf(Math.max(...this.spectrum));
    return strongest > 0 ? RHYTHMS[strongest] : 0;
  }

  // Measurements arrive late, so until they catch up the last order counts.
  expect(lit) {
    this.lit = this.candles.map((candle) => Boolean(candle) && lit);
    this.trustFrom = this.ticks + ORDER_TICKS;
  }

  // ------------------------------------------------------------- rendering

  // How much of the smoke and of the arrows to show.
  viewMix() {
    const { view } = this.env.params;
    if (view === "arrows") return [0, 1];
    if (view === "both") return [0.42, 1];
    if (view === "smoke") return [1, 0];
    const t = (this.viewTicks / 60) % (AUTO_SMOKE + AUTO_ARROWS);
    const ease = (x) => clamp(x, 0, 1) ** 2 * (3 - 2 * clamp(x, 0, 1));
    const arrows = ease((t - AUTO_SMOKE) / AUTO_FADE) * (1 - ease((t - AUTO_SMOKE - AUTO_ARROWS + AUTO_FADE) / AUTO_FADE));
    return [1 - arrows, arrows];
  }

  render(time) {
    const { glx, programs, solver } = this;
    const { gl } = glx;
    const width = gl.drawingBufferWidth;
    const height = gl.drawingBufferHeight;

    // A view picked by hand fades in too, also while the scene is paused.
    const goal = this.viewMix();
    const share = this.shown ? 1 - Math.exp(-Math.max(0, time - this.shown.time) / 0.16) : 1;
    const from = this.shown ? this.shown.mix : goal;
    const mix = goal.map((value, i) => from[i] + (value - from[i]) * share);
    this.shown = { mix, time };

    glx.draw(programs.display, {
      ...this.flames(), uSmoke: this.smoke.field, uMix: mix, uPixel: 1 / height,
    }, null);

    const touches = new Float32Array(MAX_TOUCHES * 4);
    this.touches.forEach((touch, i) => touches.set([touch.x, touch.y, touch.strength, 0], i * 4));
    if (mix[1] < 0.004 && this.touches.length === 0) return;
    // A film has no size on the screen yet: arrows are drawn as for 720 lines.
    const ratio = this.env.offline ? Math.max(1, Math.min(width, height) / 720) : width / Math.max(1, this.env.canvas.clientWidth);
    const pitch = clamp((0.0195 * height) / ratio, 11, 22) * ratio;
    const lattice = [Math.round(width / pitch), Math.round(height / pitch)];
    glx.use(programs.arrow, {
      ...solver.common, uVelocity: solver.velocity, uCanvas: [width, height], uLattice: lattice,
      uUnit: Math.max(0.8 * ratio, pitch / 17), uWeight: mix[1], uTouch: touches,
    });
    // The brighter of arrow and background, so crossings never pile up.
    gl.enable(gl.BLEND);
    gl.blendEquation(gl.MAX);
    gl.drawArraysInstanced(gl.TRIANGLE_STRIP, 0, 4, lattice[0] * lattice[1]);
    gl.blendEquation(gl.FUNC_ADD);
    gl.disable(gl.BLEND);
  }

  // ----------------------------------------------------------------- input

  // From the stage to the room, whose wall cells are not shown.
  locate(p) {
    const { nx, ny } = this.solver;
    return { x: (1 + p.x * (nx - 2)) / nx, y: (1 + p.y * (ny - 2)) / ny };
  }

  pointerDown(p) {
    const { x, y } = this.locate(p);
    const candle = this.candleAt(x, y);
    // at: how far the simulated hand has come, spread: in how many ticks it
    // catches up with the pointer, quiet: ticks since the last pointer event.
    const hand = {
      x, y, atX: x, atY: y, fromX: x, fromY: y, downX: x, downY: y, vx: 0, vy: 0,
      travel: 0, ticks: 0, quiet: 0, spread: 2, candle, gripX: 0, gripY: 0,
    };
    if (candle) {
      this.release(candle);
      hand.gripX = candle.x - x;
      hand.gripY = candle.y - y;
    }
    this.pointers.set(p.id, hand);
  }

  pointerMove(p) {
    const hand = this.pointers.get(p.id);
    if (!hand) return;
    Object.assign(hand, this.locate(p));
    if (hand.quiet > 0) hand.spread = 1 + Math.min(hand.quiet, MAX_SPREAD);
    hand.quiet = 0;
    // Distance from the press, not path length, so finger jitter stays a tap.
    hand.travel = Math.max(hand.travel, Math.hypot((hand.x - hand.downX) * this.width, hand.y - hand.downY));
    if (!hand.candle || hand.candle.carrier === hand || hand.travel < TAP_TRAVEL) return;
    if (hand.travel / ((hand.ticks + 1) * TICK) > FLICK_SPEED) {
      // Already fast when it touched the candle: a swipe, not a grip.
      hand.candle.order = SNUFF;
      hand.candle = null;
    } else {
      hand.candle.carrier = hand;
    }
  }

  pointerUp(p) {
    const hand = this.pointers.get(p.id);
    if (!hand) return;
    this.pointers.delete(p.id);
    const { candle } = hand;
    if (hand.travel < TAP_TRAVEL) {
      if (hand.ticks > TAP_TICKS) return;
      if (candle) candle.order = TOGGLE;
      else this.addCandle(hand.x, hand.y - 0.06 * this.scale);
    } else if (!candle) {
      // Movement the simulation has yet to catch up with still counts.
      this.looseHands.push(hand);
    } else if (candle.carrier === hand) {
      this.release(candle);
      candle.goal = this.confine({ x: hand.x + hand.gripX, y: hand.y + hand.gripY });
      if (Math.hypot(hand.vx, hand.vy) > FLICK_SPEED) candle.order = SNUFF;
      // Let go at the side of the picture, it is gone, unless it is the last.
      if (Math.abs(p.x - 0.5) > 0.495 && this.candles.filter(Boolean).length > 1) this.candles[this.candles.indexOf(candle)] = null;
    }
  }

  // In the smoke view, still air is invisible. The arrows around a moving hand
  // show what it is doing.
  fadeTouches(dt) {
    for (const touch of this.touches) touch.strength *= Math.exp(-dt / 0.45);
    this.touches = this.touches.filter((touch) => touch.strength > 0.02);
    for (const hand of this.pointers.values()) {
      if (hand.candle || hand.travel < TAP_TRAVEL) continue;
      let touch = this.touches.find((other) => other.hand === hand);
      if (!touch) {
        if (this.touches.length === MAX_TOUCHES) this.touches.shift();
        touch = { hand, strength: 0 };
        this.touches.push(touch);
      }
      touch.x = hand.x;
      touch.y = hand.y;
      touch.strength += (0.85 - touch.strength) * 0.2;
    }
  }

  setParam(id) {
    if (id === "view") this.startView();
    if (id === "heat" || id === "thickness") this.spectra = 0;
    this.applyParams();
  }

  action(id) {
    if (id === "burst") this.burst();
    if (id === "clear") {
      const { first } = this;
      this.candles.forEach((candle, i) => {
        if (!candle || i === first) return;
        this.release(candle);
        this.candles[i] = null;
      });
    }
  }

  // A puff of air at every flame or, with nothing burning, a match.
  burst() {
    if (this.lit.some(Boolean)) {
      this.side = -this.side;
      this.puff = { side: this.side, ticks: 0 };
      this.expect(false);
    } else {
      this.puff = null;
      for (const candle of this.candles) if (candle) candle.order = LIGHT;
      this.expect(true);
    }
  }

  readouts() {
    const { solver, smoke, history } = this;
    const total = this.candles.filter(Boolean).length;
    const burning = this.lit.filter(Boolean).length;
    const lit = this.lit[this.first] && history;
    return [
      ["Candles burning", `${burning} of ${total}`],
      ["Rising air, room heights/s", lit ? Math.max(0, history.rise).toFixed(2) : "—"],
      ["Sway of the plume", lit && history.sway ? `${history.sway.toFixed(1)} Hz` : "—"],
      ["Reynolds number", lit ? `${Math.round((Math.max(0, history.rise) * 2 * FLAME_HALF_WIDTH * this.scale) / this.viscosity)}` : "—"],
      ["Air grid", `${solver.nx} × ${solver.ny}`],
      ["Smoke grid", `${smoke.field.width} × ${smoke.field.height}`],
    ];
  }

  series() {
    if (!this.history) return null;
    return { label: "Sideways wind above the first flame, last 4 seconds", values: this.history.sideways.slice(-CHART_TICKS) };
  }

  dispose() {
    const { gl } = this.glx;
    this.dropReadback();
    gl.deleteBuffer(this.readback.buffer);
    this.solver.dispose();
    this.glx.dispose(this.state, this.strip, ...Object.values(this.smoke), ...Object.values(this.programs));
  }
}

// Share of each rhythm in the record, one Goertzel filter per frequency.
function spectrum(values) {
  const mean = values.reduce((sum, value) => sum + value, 0) / values.length;
  const tapered = values.map((value, index) => (value - mean) * Math.sin((Math.PI * (index + 0.5)) / values.length) ** 2);
  const powers = RHYTHMS.map((frequency) => {
    const turn = 2 * Math.cos(2 * Math.PI * frequency * TICK);
    let a = 0;
    let b = 0;
    for (const value of tapered) [a, b] = [value + turn * a - b, a];
    return a * a + b * b - turn * a * b;
  });
  const total = powers.reduce((sum, power) => sum + power, 0);
  return powers.map((power) => power / total);
}

export const candleScene = {
  id: "candle",
  title: "Candle Smoke",
  method: "Navier–Stokes · buoyant plume",
  accent: "#ef7568",
  busier: 14, // it opens on a dark room with one flame
  summary: "A flame, its curling smoke, and the hidden wind that carries it.",
  hint: "Drag the candle, tap to add another",
  // The usual place of the hint is where the candle stands.
  hintAt: "top",
  about: {
    what: "A candle in a closed room. Its heat drives a narrow stream of air upward. The stream leaves the flame smooth, then sways, rolls up into curls, spreads under the ceiling and comes down along the walls. You can look at the same air in two ways: as the smoke it carries, or as a grid of arrows that show its speed and direction. Drag through the air to make a draught, or drag a candle to carry it and draw with its smoke. A quick swipe, or a tap on the flame, puts it out. The wick smokes for a moment, and the candle lights again by itself, at a tap, or from another flame held to it. Tap in the air to add up to four more candles, and place them close together to see their plumes join. With all five standing, the next tap calls the oldest one over. To take one away, let go of it at the left or right edge of the picture.",
    how: "The air is an incompressible Navier–Stokes flow. Temperature is carried by it and pushes back as buoyancy (the Boussinesq approximation). Smoke is carried too, on a finer grid, but has no effect on the air. Every arrow is the computed air velocity at that point; its length levels off at high speed so that the fastest ones stay readable. The burning itself is not computed. A flame here is a teardrop-shaped region that heats the air and releases smoke. Its lean and height follow the computed air around it, by a rule chosen for looks, and it goes out when the computed wind around it is strong enough. The button's puff, a swipe that starts on the candle, and letting go of it in full swing always put it out. The two sides of a flame are made to burn unevenly at random, which sets off the sway. The sway readout is the strongest rhythm in the sideways wind above the flame, so it partly reflects that. The gas cools quickly while very hot, as by radiation, and then slowly, as heat lost to the room; a drag stands in for walls in front and behind. With several candles burning the smoke is made to fade sooner, or it would fill the room. In a narrow room the candle is drawn and burns smaller, and the drag is stronger; in a tall one the plume breaks up on its way to the ceiling. The candle's wax is only drawn, so air passes through it. The room is two-dimensional, which makes curls larger and longer-lived than in a real one. The Reynolds number uses the measured rise speed, the width of the flame and the viscosity you set.",
    where: "Hot plumes like this decide where smoke detectors are placed, how fire spreads smoke through a building, how a radiator warms a room, and how a chimney draws.",
  },
  controls: [
    { id: "burst", type: "action", label: "Blow out / relight", primary: true },
    { id: "clear", type: "action", label: "Remove extra candles" },
    { id: "view", type: "select", label: "View", value: "auto", options: [["auto", "Alternate smoke and wind"], ["smoke", "Smoke"], ["arrows", "Wind arrows"], ["both", "Both at once"]] },
    { id: "heat", type: "range", label: "Heat", min: 30, max: 200, step: 5, value: 100, format: (v) => `${v}%` },
    { id: "smoke", type: "range", label: "Smoke", min: 0, max: 100, value: 100, format: (v) => `${v}%` },
    { id: "lasting", type: "range", label: "Smoke lasts", min: 1, max: 20, value: 8, format: (v) => `${v} s` },
    { id: "thickness", type: "range", label: "Air thickness", min: -4.7, max: -3.4, step: 0.1, value: -4.1, format: (v) => `${(10 ** (v + 4.1)).toFixed(1)}×` },
  ],
  create: (env) => new CandleInstance(env),
};
