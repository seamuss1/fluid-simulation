// Gas Piston: molecules in a tube, simulated one by one, and what their
// crowding adds up to. The stage shows three things on one common axis: the
// tube, the density along it right now, and below that the same density over
// the last seconds, one line per moment. A small gas is moved by the CPU, a
// large one by the GPU; see ../gas-solvers.js.

import { collisionsAtRest, discDiameter, fitPulse, meanFreePath, pushFront } from "../gas-core.js";
import { GasTubeGpu } from "../gas-gpu.js";
import { CpuGas, FRAME, GpuGas, gpuOf, prepareGpu } from "../gas-solvers.js";
import { clamp } from "../gl.js";
import { forTier } from "../quality.js";

// Lengths along the tube, and times a wave needs, are those of the usual tube.
// In a longer one they are multiplied by its `stretch`: on the stage it is as
// long as before but thinner, and everything along it stays where it was.
const LENGTH = 3.95; // of the tube, in tube heights
const REST = 0.25; // where the piston waits
const PULLED = 0.1; // as far out as it goes
const PUSHED = 1.95; // and as far in
const PLATE = 0.062; // thickness of the piston
const REACH = 4.25; // stretch of the axis that is recorded
const ROWS = 1200; // recorded moments: 20 seconds, with one per tick
const BLUR = 0.05; // width of the average behind the density curve
const CALM = 0.07; // chance crowding that this curve may show, else it averages wider
const KEEP = 0.72; // of it carried from tick to tick, which averages over time too

const THERMAL = 0.22; // speed of the molecules along one axis, in tube heights per second
const STROKE = 0.33; // one push: 9 % of the tube ...
const STROKE_SPEED = 0.47; // ... in 0.7 s
const SWING_BACK = 0.45; // speed of the piston between pushes in quick succession
const QUEUE = 3; // pushes that may wait in line
const HAND_SPEED = 2.2;
const PAUSE = 1; // seconds before the piston glides back
const GLIDE = 4.5; // seconds it takes, from wherever it is
const REPEAT = 20; // seconds between pushes when nobody plays: then the gas lies evenly again
const FIRST = 0.4; // seconds to the first of them
const TONE_SPEED = 0.2; // of the piston at mid-swing
const COOLING = 1 / 6; // per second
const GRIP = 0.2; // how close to the piston a finger catches it
const BALL = 0.075;
const BALLS = 8; // round pushers at once, claps included
const CLAP = 0.24;
const WIDEST = 0.35; // no round pusher grows larger, or it would fill a thin tube
const TAP_SECONDS = 0.25;
const TAP_TRAVEL = 0.06;
// Until somebody touches it, the scene shows both sides of its story: a push in
// a gas too thin for sound, then some in the crowded one, and round again.
const FEW = 250;
const ROUND = 4; // pushes, the first of them in the thin gas
const CHANGE = 5; // seconds after a push at which the gas is thinned or filled ...
const SETTLE = 2.2; // ... and from then to the next push
const OPENING = 90; // ticks run before the first picture, all in the thin gas
// Theory of a push: where the front should be, at so many moments.
const GUIDES = 4;
const FRONTS = 32;
const FRONT_EVERY = 0.4; // seconds
const THIN_GAS = 0.12; // mean free path above which that theory is not shown
const EVEN = 0.05; // mean unevenness of the density up to which the gas counts as at rest, chance aside
// What counts as a wave in the measurement: its front is this many times higher
// than chance crowding. Below the second number chance alone could have made it.
const CLEAR = 3.6;
const FAINT = 2.2;
// Milliseconds per tick at which the CPU sheds work, and that it may take afterwards.
const TOO_SLOW = 9;
const FITS = 7;
// A gas in which more molecules than this meet per tick is moved by the GPU, so
// 15,000 of the usual size or 6,000 of the largest are the CPU's share ...
const BUSY = 2000;
const MOST_ON_CPU = 20000; // ... and this is, where no GPU can help
// A gas whose slices of a tick take the GPU longer than this, in milliseconds, is
// not changed while it runs, but started anew: its molecules would come and go
// over many ticks, each of them slow.
const SLUGGISH = 3;
const DECIDED = 200; // milliseconds a slider has to rest before the GPU rebuilds its gas

// Tiers change the resolution of the pictures and how finely time is cut for
// the collisions, never the gas itself. The GPU finds several collisions in one
// piece of time, so it gets along with a coarser cut.
const DETAIL = {
  low: { bins: 176, cell: 0.05, tolerance: 0.3, gpuTolerance: 0.45 },
  medium: { bins: 224, cell: 0.04, tolerance: 0.22, gpuTolerance: 0.4 },
  high: { bins: 288, cell: 0.04, tolerance: 0.16, gpuTolerance: 0.3 },
  ultra: { bins: 352, cell: 0.032, tolerance: 0.11, gpuTolerance: 0.3 },
  extreme: { bins: 416, cell: 0.032, tolerance: 0.08, gpuTolerance: 0.2 },
  studio: { bins: 512, cell: 0.032, tolerance: 0.06, gpuTolerance: 0.15 },
  cinema: { bins: 640, cell: 0.032, tolerance: 0.05, gpuTolerance: 0.1 },
};

// Everything is placed in tube coordinates: `along` the tube and `down` from
// its upper wall, both in tube heights. On a tall stage the whole picture is
// turned a quarter, so that the tube can use the long side.
const LABEL_VERTEX = `#version 300 es
precision highp float;
uniform vec4 uRect;  // corner and size in pixels
uniform vec2 uCanvas;
out vec2 vUv;
void main() {
  vec2 corner = vec2(gl_VertexID & 1, gl_VertexID >> 1);
  vUv = vec2(corner.x, 1.0 - corner.y);
  gl_Position = vec4((uRect.xy + corner * uRect.zw) * 2.0 / uCanvas - 1.0, 0.0, 1.0);
}`;

const LABEL_FRAGMENT = `#version 300 es
precision highp float;
in vec2 vUv;
out vec4 fragColor;
uniform sampler2D uText;
void main() {
  float cover = texture(uText, vUv).a;
  fragColor = vec4(vec3(0.60, 0.66, 0.76) * cover, cover);
}`;

const LAYER_FRAGMENT = `#version 300 es
precision highp float;
out vec4 fragColor;
uniform sampler2D uLayer;
void main() { fragColor = texelFetch(uLayer, ivec2(gl_FragCoord.xy), 0); }`;

const STAGE_FRAGMENT = `#version 300 es
precision highp float;
precision highp sampler2D;
out vec4 fragColor;
uniform sampler2D uHistory;  // density and marked density, a row for every moment
uniform sampler2D uTrace;    // per row: piston, far end, mean of the marked; contrast, reference
uniform sampler2D uMap;      // density over the tube's area, for the glow
uniform float uHead;         // newest row
uniform float uFilled;
uniform vec2 uRows;          // ticks per row, and how far the newest is ahead of the present
uniform float uSpan;         // seconds shown
uniform vec4 uPanels;        // curve from, to; history from, to
uniform float uQuiet;        // density that chance alone hardly exceeds
uniform float uSoft;         // width of the extra average in the curve
uniform float uPiston;
uniform float uHeld;
uniform float uWish;         // where somebody wants the piston that is not there yet
uniform vec2 uEnd;           // position and kind of the far end
uniform float uGlow;
uniform float uPixel;        // one CSS pixel in tube heights
uniform vec4 uBalls[${BALLS}];     // centre, radius; 1 if it is only announced
uniform vec4 uGuides[${GUIDES}];     // seconds since a push, 1 if there was one, seconds since its gas is gone
uniform vec4 uFronts[${(GUIDES * FRONTS) / 4}];    // for each, where theory has its front
uniform float uStretch;      // length of the tube, over the usual
${FRAME}
const float LENGTH = ${LENGTH.toFixed(3)};
const float REACH = ${REACH.toFixed(3)};
const float PLATE = ${PLATE.toFixed(3)};
const vec3 PAGE = vec3(0.027, 0.035, 0.055);
const vec3 INSIDE = vec3(0.040, 0.055, 0.088);
const vec3 WALL = vec3(0.643, 0.662, 0.741);
const vec3 PALE = vec3(0.788, 0.812, 0.878);
const vec3 AMBER = vec3(1.0, 0.66, 0.20);

float px;  // one device pixel in tube heights
float band(float x, float from, float to) {
  return clamp((x - from) / px + 0.5, 0.0, 1.0) * clamp((to - x) / px + 0.5, 0.0, 1.0);
}
float line(float distance, float width) {
  return clamp((width - abs(distance)) / px + 0.5, 0.0, 1.0);
}
vec2 past(float along, float age) {
  float row = uHead - clamp(age, 0.0, ${(ROWS - 2).toFixed(1)});
  return texture(uHistory, vec2(along / (REACH * uStretch), (row + 0.5) / ${ROWS.toFixed(1)})).rg;
}
vec4 trace(float age) {
  float row = uHead - clamp(age, 0.0, ${(ROWS - 2).toFixed(1)}) + ${ROWS.toFixed(1)};
  int below = int(floor(row));
  vec4 a = texelFetch(uTrace, ivec2(0, below % ${ROWS}), 0);
  vec4 b = texelFetch(uTrace, ivec2(0, (below + 1) % ${ROWS}), 0);
  vec4 value = mix(a, b, fract(row));
  // No marked molecules on one side: do not draw a line to nowhere.
  if (a.z < 0.0 || b.z < 0.0) value.z = -1.0;
  return value;
}
vec2 scaleAt(float age) {
  int row = int(uHead - clamp(age, 0.0, ${(ROWS - 2).toFixed(1)}) + ${ROWS.toFixed(1)});
  return texelFetch(uTrace, ivec2(1, row % ${ROWS}), 0).xy;
}
float front(int guide, float age) {
  float at = min(age / (${FRONT_EVERY.toFixed(2)} * uStretch), ${(FRONTS - 1.001).toFixed(3)});
  int n = guide * ${FRONTS} + int(at);
  return mix(uFronts[n / 4][n % 4], uFronts[(n + 1) / 4][(n + 1) % 4], fract(at));
}
// Cubic B-spline from four bilinear taps; the map is coarse.
float smoothMap(vec2 uv) {
  vec2 size = vec2(textureSize(uMap, 0));
  vec2 p = uv * size - 0.5;
  vec2 f = fract(p);
  p = floor(p) + 0.5;
  vec2 f2 = f * f;
  vec2 f3 = f2 * f;
  vec2 w0 = (1.0 - f) * (1.0 - f) * (1.0 - f) / 6.0;
  vec2 w1 = (4.0 - 6.0 * f2 + 3.0 * f3) / 6.0;
  vec2 w3 = f3 / 6.0;
  vec2 g0 = w0 + w1;
  vec2 g1 = 1.0 - g0;
  vec2 a = (p - 1.0 + w1 / g0) / size;
  vec2 b = (p + 1.0 + w3 / g1) / size;
  return g0.y * (g0.x * texture(uMap, a).r + g1.x * texture(uMap, vec2(b.x, a.y)).r)
    + g1.y * (g0.x * texture(uMap, vec2(a.x, b.y)).r + g1.x * texture(uMap, b).r);
}
// Normal density is a deep blue; crowds light up, thin gas goes dark. The top of
// the scale is squeezed, so that even a crushed gas shows its echoes.
vec3 crowd(float density, float gain) {
  float m = (density - 1.0) * gain;
  vec3 base = vec3(0.047, 0.098, 0.180);
  if (m < 0.0) {
    m = min(-m * 2.4, 2.0);
    return m < 1.0 ? mix(base, vec3(0.040, 0.026, 0.075), m) : mix(vec3(0.040, 0.026, 0.075), vec3(0.150, 0.045, 0.190), m - 1.0);
  }
  m = 3.0 - 3.0 * exp(-1.6 * m);
  if (m < 1.0) return mix(base, vec3(0.09, 0.33, 0.60), m);
  if (m < 2.0) return mix(vec3(0.09, 0.33, 0.60), vec3(0.36, 0.74, 0.95), m - 1.0);
  return mix(vec3(0.36, 0.74, 0.95), vec3(0.95, 0.99, 1.0), m - 2.0);
}

vec3 tube(vec3 color, vec2 q) {
  float thick = max(0.011, 2.0 * uPixel);
  float open = float(uEnd.y == 1.0);
  float loose = float(uEnd.y == 2.0);
  float reach = REACH * uStretch;
  float width = PLATE * uStretch;
  float far = loose > 0.0 ? reach : uEnd.x;
  float inside = band(q.y, 0.0, 1.0);
  float fade = 1.0 - open * smoothstep(LENGTH * uStretch, uEnd.x, q.x);
  float gas = inside * band(q.x, uPiston, uEnd.x);
  color = mix(color, INSIDE * 0.72, inside * band(q.x, -uStretch, far) * fade);
  if (gas > 0.0) {
    // The glow follows the density along the tube, which makes a clean band, but
    // not where the map says clearly otherwise: claps and bow waves have shapes.
    float chance = 1.5 * (uQuiet - 1.0);
    float spot = smoothMap(vec2(q.x / reach, 1.0 - q.y));
    float density = clamp(past(q.x, 0.0).r, spot - chance, spot + chance);
    float dense = max(density - uQuiet, 0.0);
    float thin = clamp(2.0 - uQuiet - density, 0.0, 1.0);
    color = mix(color, INSIDE * (1.0 - thin * uGlow) + uGlow * vec3(0.06, 0.21, 0.40) * dense / (0.5 + dense), gas * fade);
  }
  // Rod and plate, with a grip to show that they can be pulled.
  color = mix(color, vec3(0.365, 0.385, 0.470), band(q.x, -uStretch, uPiston - width) * band(q.y, 0.455, 0.545));
  float plate = band(q.x, uPiston - width, uPiston) * inside;
  color = mix(color, mix(PALE, vec3(1.0), 0.55 * uHeld), plate);
  float ridges = line(abs(abs(q.y - 0.5) - 0.02) - 0.02, 0.6 * uPixel) * band(q.x, uPiston - 0.8 * width, uPiston - 0.2 * width);
  color = mix(color, vec3(0.42, 0.45, 0.55), ridges);
  float wish = max(line(q.x - uWish, uPixel), line(q.x - uWish + width, uPixel)) * band(q.x, uWish - 1.1 * width, uWish + 0.1 * width) * inside;
  color = mix(color, PALE, 0.5 * wish * float(uWish > 0.0));
  if (loose > 0.0) {
    float back = uEnd.x + width;
    color = mix(color, PALE, band(q.x, uEnd.x, back) * inside);
    // Two coil springs between the plate and the end of the tube.
    float room = reach - back;
    float turn = (q.x - back) / room * 6.0;
    float coil = 0.055 * (abs(fract(turn) * 2.0 - 1.0) * 2.0 - 1.0);
    float lane = abs(q.y - 0.5) - 0.24;
    float slope = 0.055 * 24.0 / room;
    color = mix(color, vec3(0.50, 0.53, 0.63), line((lane - coil) / sqrt(1.0 + slope * slope), uPixel) * band(q.x, back, reach));
  }
  float rails = max(band(q.y, -thick, 0.0), band(q.y, 1.0, 1.0 + thick)) * band(q.x, -uStretch, far + thick * (1.0 - open));
  color = mix(color, WALL, rails * fade);
  color = mix(color, WALL, (1.0 - open) * band(q.x, far, far + thick) * band(q.y, -thick, 1.0 + thick));
  for (int i = 0; i < ${BALLS}; i++) {
    float r = uBalls[i].z;
    if (r <= 0.0) break;
    float d = length(q - vec2(uBalls[i].x, 1.0 - uBalls[i].y)) - r;
    color = mix(color, vec3(0.10, 0.12, 0.17), clamp(0.5 - d / px, 0.0, 1.0) * inside * (1.0 - uBalls[i].w));
    color = mix(color, PALE, line(d + uPixel, uPixel) * inside * (1.0 - 0.5 * uBalls[i].w));
  }
  return color;
}

// Density of this moment, for all molecules and for the marked ones. Few of them
// are averaged over a longer stretch, or chance would draw mountains.
vec2 present(float along, vec2 ends) {
  vec2 sum = past(along, 0.0);
  float weight = 1.0;
  for (int n = 1; n <= 12 && uSoft > 0.0; n++) {
    float k = exp(-0.0139 * float(n * n));
    float away = float(n) * uSoft / 6.0;
    sum += k * (past(max(along - away, ends.x + 0.02 * uStretch), 0.0) + past(min(along + away, ends.y - 0.02 * uStretch), 0.0));
    weight += 2.0 * k;
  }
  return sum / (weight * scaleAt(0.0).y);
}
// Height of the curve: from half the usual density upward, bending over at the top.
float rise(float density) {
  float level = (density - 0.5) / 1.6;
  return level < 0.75 ? max(level, 0.02) : 1.0 - 0.25 * exp(3.0 - 4.0 * level);
}

vec3 curve(vec3 color, vec2 q) {
  float height = uPanels.y - uPanels.x;
  // Where the gas was when it was counted; the GPU tells a little later.
  vec2 ends = trace(0.0).xy;
  float across = band(q.x, ends.x, ends.y);
  float gas = across * band(q.y, 1.0, uPanels.y);
  vec2 here = present(q.x, ends);
  float top = rise(here.r);
  float aside = 0.01 * uStretch;
  float slope = (rise(present(q.x + aside, ends).r) - top) * height / aside;
  float level = (uPanels.y - q.y) / height;
  float above = (level - top) * height;
  vec3 fill = mix(vec3(0.10, 0.25, 0.43), vec3(0.34, 0.72, 0.96), clamp((here.r - 0.95) * 1.6, 0.0, 1.0));
  color = mix(color, fill, clamp(0.5 - above / px, 0.0, 1.0) * gas * (0.30 + 0.45 * level / top));
  float marked = 0.45 * (1.0 - exp(-1.4 * here.g));
  color = mix(color, AMBER, clamp((marked - level) * height / px, 0.0, 1.0) * gas * 0.62);
  float normal = rise(1.0 / scaleAt(0.0).y);
  color = mix(color, vec3(0.42, 0.50, 0.62), line((level - normal) * height, 0.5 * uPixel) * gas * 0.45);
  color = mix(color, vec3(0.66, 0.88, 1.0), line(above / sqrt(1.0 + slope * slope), 0.9 * uPixel) * gas);
  return mix(color, WALL * 0.45, line(q.y - uPanels.y, 0.5 * uPixel) * across);
}

vec3 history(vec3 color, vec2 q) {
  float perTick = (uPanels.w - uPanels.z) / (uSpan * 60.0);
  float perRow = perTick * uRows.x;
  float age = (q.y - uPanels.z) / perRow + uRows.y;
  vec4 edge = trace(age);
  vec4 older = trace(age + 3.0);
  float gas = band(q.x, edge.x, edge.y);
  // Several rows share a pixel on small stages.
  float across = px / perRow;
  vec2 value = 0.25 * (past(q.x, age - 0.375 * across) + past(q.x, age - 0.125 * across)
    + past(q.x, age + 0.125 * across) + past(q.x, age + 0.375 * across));
  vec2 scale = scaleAt(age);
  vec3 picture = crowd(value.r / scale.y, scale.x);
  picture = mix(picture, AMBER, clamp(value.g * 0.85, 0.0, 0.72));
  // Before the start there is nothing to show but a gas at rest, dimmed.
  color = mix(color, picture, gas * (age < uFilled ? 1.0 : 0.45));
  for (int i = 0; i < ${GUIDES}; i++) {
    float ago = (age - uRows.y) * uRows.x / 60.0;
    float flown = uGuides[i].x - ago;
    if (uGuides[i].y == 0.0 || flown < 0.0 || ago < uGuides[i].z) continue;
    float at = front(i, flown);
    float tilt = (front(i, flown + 0.1) - at) / (6.0 * perTick);
    float dots = smoothstep(0.38, 0.50, abs(fract(q.x / (9.0 * uPixel)) - 0.5) + 0.22);
    color = mix(color, vec3(0.93, 0.95, 1.0), line((q.x - at) / sqrt(1.0 + tilt * tilt), 0.6 * uPixel) * dots * gas * 0.8);
  }
  if (edge.z >= 0.0 && older.z >= 0.0) {
    float tilt = (older.z - edge.z) / (3.0 * perRow);
    color = mix(color, vec3(1.0, 0.80, 0.42), line((q.x - edge.z) / sqrt(1.0 + tilt * tilt), 0.9 * uPixel) * gas);
  }
  float tilt = (older.x - edge.x) / (3.0 * perRow);
  // Between its two ends only: where a new gas begins, the piston has jumped.
  float drawn = band(q.x, min(edge.x, older.x) - 2.0 * uPixel, max(edge.x, older.x) + 2.0 * uPixel);
  color = mix(color, PALE, line((q.x - edge.x) / sqrt(1.0 + tilt * tilt), 0.9 * uPixel) * drawn);
  tilt = (older.y - edge.y) / (3.0 * perRow);
  color = mix(color, WALL * 0.8, line((q.x - edge.y) / sqrt(1.0 + tilt * tilt), 0.8 * uPixel) * (uEnd.y == 1.0 ? 0.3 : 1.0));
  return color;
}

void main() {
  px = 1.0 / uScale;
  vec2 p = gl_FragCoord.xy - uOrigin;
  vec2 q = vec2(dot(p, uAlong), dot(p, vec2(uAlong.y, -uAlong.x))) / uScale;
  vec3 color = PAGE;
  if (q.y < 1.0 + 0.05 * uStretch) color = tube(color, q);
  else if (q.y < uPanels.y + 0.02 * uStretch) color = curve(color, q);
  else if (q.y > uPanels.z && q.y < uPanels.w) color = history(color, q);
  fragColor = vec4(color, 1.0);
}`;

// Two digits, the rest zeros.
const tidy = (count, round = Math.round) => {
  const unit = 10 ** Math.floor(Math.log10(count) - 1);
  return round(count / unit) * unit;
};
const roundCount = (value) => tidy(10 ** value);

// Three digits, and "million" or "billion" for the rest.
function inWords(number) {
  const [unit, name] = number >= 1e9 ? [1e9, " billion"] : number >= 1e6 ? [1e6, " million"] : [1, ""];
  return Number((number / unit).toPrecision(3)).toLocaleString("en-US") + name;
}

class GasInstance {
  constructor(env) {
    this.env = env;
    const { glx, params, offline } = env;
    this.stage = glx.program(STAGE_FRAGMENT);
    this.label = glx.program(LABEL_FRAGMENT, LABEL_VERTEX);
    this.layer = glx.program(LAYER_FRAGMENT);
    this.labels = [];
    this.trace = new Float32Array(ROWS * 8);
    this.traceTexture = glx.texture(2, ROWS, { format: "rgba32f", filter: "nearest", data: this.trace });
    // What this computer has turned out to manage: see shed() and refill().
    this.coarseness = 1;
    this.limit = Infinity;
    // A film shows the gas as it was set, without the performance. So does a
    // scene that somebody comes back to who has been far beyond that.
    this.touched = Boolean(offline) || this.strains(roundCount(params.molecules));
    this.reset();
  }

  get params() {
    return this.env.params;
  }

  get detail() {
    return forTier(DETAIL, this.env.tier);
  }

  get tube() {
    return this.gas.tube;
  }

  // ------------------------------------------------------------------ setup

  // Buffers whose size depends on tier and tube. A running recording is kept.
  allocate() {
    const { glx } = this.env;
    const { stretch } = this;
    const { bins, cell } = this.detail;
    const old = this.history;
    const oldBins = this.bins;
    this.bins = bins;
    this.binWidth = (REACH * stretch) / bins;
    this.history = new Float32Array(ROWS * bins * 2);
    if (old) {
      for (let row = 0; row < ROWS; row += 1) {
        for (let bin = 0; bin < bins; bin += 1) {
          const at = clamp(((bin + 0.5) * oldBins) / bins - 0.5, 0, oldBins - 1.001);
          const left = Math.floor(at);
          for (let channel = 0; channel < 2; channel += 1) {
            const a = old[(row * oldBins + left) * 2 + channel];
            const b = old[(row * oldBins + left + 1) * 2 + channel];
            this.history[(row * bins + bin) * 2 + channel] = a + (b - a) * (at - left);
          }
        }
      }
    }
    this.counts = new Float64Array(bins);
    this.marked = new Float64Array(bins);
    const blur = BLUR * stretch;
    this.kernel = [];
    for (let n = 0; n * this.binWidth < blur * 3; n += 1) this.kernel.push(Math.exp(-((n * this.binWidth) ** 2) / (2 * blur * blur)));

    this.mapWidth = Math.round(REACH / cell);
    this.mapHeight = Math.max(4, Math.round(1 / (cell * stretch)));
    const cells = this.mapWidth * this.mapHeight;
    this.map = new Float32Array(cells).fill(1);
    this.mapCounts = new Float32Array(cells);
    this.mapScratch = new Float32Array(cells);

    glx.dispose(this.historyTexture, this.mapTexture);
    this.historyTexture = glx.texture(bins, ROWS, { format: "rg16f", wrapT: "repeat", data: this.history });
    this.mapTexture = glx.texture(this.mapWidth, this.mapHeight, { format: "r16f", data: this.map });
  }

  // Fits tube, curve and recording to the canvas.
  arrange() {
    const { canvas, offline } = this.env;
    const { stretch } = this;
    // A film has no size on the screen yet, but dots and words have to be seen
    // at any: they are drawn as for one of 720 lines.
    const ratio = offline
      ? Math.max(1, Math.min(canvas.width, canvas.height) / 720)
      : canvas.width / Math.max(1, canvas.clientWidth || canvas.width);
    this.ratio = ratio;
    const w = canvas.width / ratio;
    const h = canvas.height / ratio;
    const upright = h > w * 1.35;
    this.upright = upright;
    // Room for the title above and the status line below, which a film has not.
    const top = offline ? 28 : w < 560 ? 78 : 62;
    const bottom = offline ? 28 : upright ? 58 : 46;
    const side = clamp(w * 0.022, 12, 28);
    const { end } = this.tube;
    const view = (end === "wall" ? LENGTH + 0.03 : end === "open" ? LENGTH + 0.12 : REACH + (upright ? 0.09 : 0.03)) * stretch;
    const long = upright ? h - top - bottom : w - side * 2;
    const wide = upright ? w - side * 2 : h - top - bottom;
    // Never so high that the two pictures under it get no space.
    const scale = Math.min(long / view, wide / 2.1);
    const gap = 14 / scale;
    const strip = clamp(0.36 * stretch, 44 / scale, 0.5 * stretch);
    const left = (long - view * scale) / 2;
    const panels = [1 + gap, 1 + gap + strip, 1 + gap * 1.7 + strip, wide / scale];
    this.layout = {
      uCanvas: [canvas.width, canvas.height],
      uAlong: upright ? [0, 1] : [1, 0],
      uOrigin: upright ? [side * ratio, (bottom + left) * ratio] : [(side + left) * ratio, (h - top) * ratio],
      uScale: scale * ratio,
      uStretch: stretch,
      uPanels: panels,
      // Longer in a long tube, where waves need more time, but not as much as that,
      // or most of it would stay empty.
      uSpan: clamp(((panels[3] - panels[2]) * scale) / 24, 8, ROWS / 60 - 0.5) * Math.sqrt(stretch),
      uPixel: 1 / scale,
    };
  }

  // The few words on the stage, as small textures.
  write() {
    const { glx } = this.env;
    const { ratio, stretch, upright } = this;
    this.written = this.census();
    const { uPanels, uSpan, uScale, uCanvas } = this.layout;
    glx.dispose(...this.labels.map((label) => label.texture));
    const length = LENGTH * stretch;
    // Clear of the piston's trace, however far it is pulled out.
    const edge = (PULLED - 0.01) * stretch;
    // Upright the number has the line above the tube to itself, or it would run
    // into the next word: that and the one on theory go below what they name.
    const above = (this.tube.end === "plate" ? REACH : LENGTH) * stretch + 0.02 * stretch;
    const below = edge - (18 * ratio) / uScale;
    const items = [
      ["density", upright ? below : length, uPanels[upright ? 1 : 0], 1, upright ? 1 : 0.6],
      [this.written, upright ? above : REST * stretch, upright ? 0 : uPanels[0], 0, upright ? 0 : 0.6],
      ["now", edge, uPanels[2], 1, 0.5],
    ];
    if (this.smooth) items.push(["dashed: theory", upright ? below : length, uPanels[3], 1, upright ? 1 : 0]);
    const apart = [5, 10, 15].find((seconds) => seconds >= uSpan / 5) || 20;
    for (let seconds = apart; seconds < uSpan - 1; seconds += apart) {
      items.push([`${seconds} s`, edge, uPanels[2] + ((uPanels[3] - uPanels[2]) * seconds) / uSpan, 1, 0.5]);
    }
    const canvas = document.createElement("canvas");
    const context = canvas.getContext("2d", { willReadFrequently: true });
    const font = `500 ${11 * ratio}px Inter, system-ui, "Segoe UI", sans-serif`;
    this.labels = items.map(([text, along, down, anchorAlong, anchorDown]) => {
      context.font = font;
      const width = Math.ceil(context.measureText(text).width + 8 * ratio);
      const height = Math.ceil(18 * ratio);
      canvas.width = width;
      canvas.height = height;
      context.font = font;
      context.textBaseline = "middle";
      context.fillStyle = "#fff";
      context.fillText(text, 4 * ratio, height / 2);
      const pixels = new Uint8Array(context.getImageData(0, 0, width, height).data.buffer);
      const texture = glx.texture(width, height, { format: "rgba8", data: pixels });
      const [x, y] = this.toPixel(along, down);
      // Anchors are given in tube directions; the text itself stays level.
      const right = upright ? anchorDown : anchorAlong;
      const up = upright ? anchorAlong : 1 - anchorDown;
      const inside = (at, size, room) => clamp(Math.round(at), 0, room - size);
      return { texture, rect: [inside(x - right * width, width, uCanvas[0]), inside(y - up * height, height, uCanvas[1]), width, height] };
    });
  }

  toPixel(along, down) {
    const { uOrigin, uAlong, uScale } = this.layout;
    return [
      uOrigin[0] + uScale * (uAlong[0] * along + uAlong[1] * down),
      uOrigin[1] + uScale * (uAlong[1] * along - uAlong[0] * down),
    ];
  }

  toTube(u, v) {
    const { uCanvas, uOrigin, uAlong, uScale } = this.layout;
    const x = (u * uCanvas[0] - uOrigin[0]) / uScale;
    const y = (v * uCanvas[1] - uOrigin[1]) / uScale;
    return [uAlong[0] * x + uAlong[1] * y, uAlong[1] * x - uAlong[0] * y];
  }

  reset() {
    this.stretch = this.params.length;
    this.room = Infinity; // there may be more memory by now
    // A long tube is recorded in larger steps, or a wave would not have time to cross.
    this.every = Math.ceil(this.stretch);
    this.thin = !this.touched;
    this.time = 0; // of the ticks begun ...
    this.shown = 0; // ... and of those that have been counted
    this.begun = 0;
    this.recorded = 0;
    this.owed = 0;
    this.head = 0;
    this.filled = 0;
    this.stepMs = 0;
    this.strokes = [];
    this.glide = 0;
    this.phase = 0;
    this.stillFor = 0;
    this.pushes = 0;
    this.pointers = new Map();
    this.claps = [];
    this.shove = null;
    this.pulses = [];
    this.lastPulse = null;
    this.gapInTrace = 0;
    this.farEnd = [];
    this.allocate();
    for (let n = 0; n < this.history.length; n += 2) this.history.set([1, 0], n);
    for (let row = 0; row < ROWS; row += 1) this.trace.set([REST * this.stretch, LENGTH * this.stretch, -1, 0, 1, 1, 0, 0], row * 8);
    this.staleRows = ROWS;
    this.gas?.dispose();
    this.gas = null;
    this.adapt();
    if (!this.gas.onGpu) this.updateMap(1);
    if (this.thin) for (let tick = 0; tick < OPENING; tick += 1) this.step(1 / 60);
  }

  // ------------------------------------------------------- filling the tube

  // How many molecules somebody asks for ...
  wanted() {
    return this.thin ? FEW : roundCount(this.params.molecules);
  }

  // ... and how many there can be, moved by the CPU or the GPU. The CPU keeps
  // fewer than it should only where there is no GPU to take over.
  goal() {
    const { params, room } = this;
    const { glx } = this.env;
    const { ready, obstacle } = gpuOf(glx);
    const wanted = this.wanted();
    if (this.strains(wanted) && ready && room > MOST_ON_CPU) {
      const length = LENGTH * params.length;
      const most = GasTubeGpu.limit(glx, { length, pistonX: REST * params.length, size: params.size, open: params.end === "open" });
      return { gpu: true, molecules: Math.min(wanted, tidy(most, Math.floor), room) };
    }
    return { gpu: false, molecules: Math.min(wanted, MOST_ON_CPU, obstacle ? this.limit : Infinity) };
  }

  // Whether so many are too much for the CPU. The settings alone decide, so that
  // a film repeats, unless a live gas has turned out to be too slow.
  strains(count) {
    const { params, limit } = this;
    const density = count / ((LENGTH - REST) * params.length);
    return count > Math.min(limit, MOST_ON_CPU) || collisionsAtRest(count, density, discDiameter(density, params.size), THERMAL) / 60 > BUSY;
  }

  // The CPU follows the controls at once. The GPU needs a moment to rebuild its
  // gas, so there a slider has to come to rest first, if a hand moves it.
  applyParams() {
    if (!this.env.offline && (this.gas.onGpu || this.goal().gpu)) this.due = performance.now() + DECIDED;
    else this.adapt();
  }

  // Asked all the time, also while the scene is paused.
  settle() {
    if (performance.now() < this.due) return;
    // In the middle of a tick only another gas can be started.
    if (this.running && this.params.length === this.stretch && this.keeps(this.goal())) return;
    this.adapt();
  }

  adapt() {
    const { glx } = this.env;
    const gpu = gpuOf(glx);
    this.due = Infinity;
    this.sinceShift = 0;
    // Compiled when it is first needed. Until then the CPU does what it can.
    if (this.strains(this.wanted()) && !gpu.ready && !gpu.obstacle) {
      prepareGpu(glx).then(() => { if (!this.disposed) this.applyParams(); });
    }
    if (this.gas && this.params.length !== this.stretch) {
      this.reset();
      return;
    }
    this.refill();
    this.arrange();
    this.write();
    this.stale = true;
  }

  // Whether the gas in the tube can become the one asked for.
  keeps({ gpu, molecules }) {
    if (this.gas?.onGpu !== gpu) return false;
    const { target } = this.tube;
    return !gpu || target === molecules || this.nimble(Math.max(target, molecules));
  }

  nimble(molecules) {
    return gpuOf(this.env.glx).cost * molecules < SLUGGISH;
  }

  // Brings number, size and the rest of the gas in line with the controls, on
  // the solver that this takes. If the graphics card has no room, fewer have to do.
  refill() {
    const { params, detail } = this;
    const pistonX = this.gas ? this.tube.pistonX : REST * this.stretch;
    for (let crowded = false; ; crowded = true) {
      const goal = this.goal();
      const anew = crowded || !this.keeps(goal);
      try {
        if (anew) this.replace(goal, pistonX);
        const { gas, tube } = this;
        tube.setTarget(goal.molecules);
        tube.setSize(params.size);
        gas.tolerance = goal.gpu ? detail.gpuTolerance : detail.tolerance * this.coarseness;
        tube.setColliding(params.collide);
        tube.setEnd(params.end);
        return;
      } catch (error) {
        if (!goal.gpu || this.env.offline) throw error;
        // Without the old gas beside it the new one may fit after all.
        if (anew) this.room = Math.round(goal.molecules / 2);
      }
    }
  }

  // Another solver or another tube. The recording stays; what the GPU still had
  // to tell is missing in it. The GPU can go on with the gas of the CPU, as long
  // as it does not have to grow too much. Otherwise there is a new gas at rest.
  replace({ gpu, molecules }, pistonX) {
    const { params, stretch, gas } = this;
    const { glx, offline } = this.env;
    const from = gas && !gas.onGpu && gpu && this.nimble(molecules) ? gas.tube : null;
    if (gas) {
      this.collect();
      while (this.recorded < this.begun) this.record(gas.moment);
      gas.dispose();
      this.gas = null;
    }
    if (!from) {
      this.born = this.time;
      this.forget();
      for (const pulse of this.pulses) pulse.gone ??= this.shown;
      this.sincePush = REPEAT * stretch - FIRST;
      // A large gas may run so slowly that the way back and the wait would take
      // minutes. So it begins with a push, from where one should begin.
      if (gpu && !offline && !this.held) {
        pistonX = REST * stretch;
        this.strokes = [];
        this.sincePush = REPEAT * stretch;
      }
    }
    const Gas = gpu ? GpuGas : CpuGas;
    this.gas = new Gas(glx, {
      length: LENGTH * stretch, restX: REST * stretch, pistonX, molecules, size: params.size,
      thermal: THERMAL, cooling: COOLING / stretch, seed: 5, hurry: !offline, from,
    });
    if (!from) this.recordRest();
    this.running = false;
    this.stale = true;
    this.slowed = false;
    this.pace = { speed: NaN, wall: 0, last: performance.now(), since: this.begun };
  }

  // What the stage says about the gas on it. New molecules are counted once all
  // of them have come, so not before a paused scene goes on.
  census() {
    const { tube } = this;
    if (tube.settled || tube.count === tube.target) this.counted = tube.target;
    return `${this.counted.toLocaleString("en-US")} molecules${this.slowed ? ` · slow motion${this.pace.speed > 0 ? `, ${this.speed}` : ""}` : ""}`;
  }

  // The first touch ends the performance and hands over the gas as set.
  touch() {
    if (this.touched) return;
    this.touched = true;
    this.thin = false;
    this.applyParams();
    this.forget();
  }

  // What was measured belongs to another gas.
  forget() {
    this.lastPulse = null;
    this.shove = null;
    this.pulses = this.params.collide ? this.pulses.filter((pulse) => pulse.drawn) : [];
    for (const pulse of this.pulses) pulse.done = true;
  }

  // --------------------------------------------------------------- stepping

  // Called for every sixtieth of a second that passes. The CPU then does a tick.
  // The GPU gets as much of one as it can do meanwhile, so that the page goes on
  // reacting: a gas too large for this computer runs in slow motion.
  step(dt) {
    if (this.env.offline) return this.stepWhole(dt);
    const started = performance.now();
    this.owed = Math.min(2, this.owed + 1);
    this.gas.earn();
    this.collect();
    while (this.advance(dt));
    this.keepPace(started);
    if (!this.gas.onGpu) this.shed(performance.now() - started);
    return undefined;
  }

  // One tick of a film, however long it takes.
  async stepWhole(dt) {
    this.begin(dt);
    await this.gas.finish();
    this.end(dt);
  }

  // Goes on with the tick in progress or begins one. True if that finished it.
  advance(dt) {
    if (!this.running) {
      this.settle();
      const { gas } = this;
      // Slices that take longer than a frame and the picture take turns.
      if (this.owed < 1 || !gas.ready || (gas.heavy && this.stale)) return false;
      this.owed -= 1;
      this.running = true;
      this.begin(dt);
    }
    if (!this.gas.work()) return false;
    this.running = false;
    this.end(dt);
    return true;
  }

  begin(dt) {
    this.time += dt;
    this.begun += 1;
    this.drivePiston(dt);
    this.driveBalls(dt);
    // A steady tone would mark everybody in the end, so there marks wear off.
    this.gas.start(dt, this.params.piston === "tone" ? 1 / 4 : 0);
  }

  end(dt) {
    this.watchShoves(dt);
    this.collect();
    this.stale = true;
    if (this.census() !== this.written) this.write();
  }

  // Takes in what has been counted; the GPU tells a few ticks later.
  collect() {
    const moments = this.gas.takeMoments();
    if (moments.length === 0) return;
    for (const moment of moments) this.record(moment);
    if (!this.gas.onGpu) this.updateMap(0.3);
    this.followPulses();
  }

  // How fast the gas runs, over a second or longer.
  keepPace(now) {
    const { pace } = this;
    const done = this.running ? this.begun - 1 : this.begun;
    const passed = now - pace.last;
    pace.last = now;
    // Longer than any frame takes: there was a pause, or a film.
    if (passed < 400) pace.wall += passed;
    if (pace.wall < 1000) return;
    if (done > pace.since) {
      Object.assign(pace, { speed: ((done - pace.since) * 1000) / 60 / pace.wall, wall: 0, since: done });
      this.slowed = this.gas.onGpu && pace.speed < (this.slowed ? 0.98 : 0.93);
    } else this.slowed = this.gas.onGpu; // a tick takes longer than a second
    if (this.census() !== this.written) this.write();
  }

  get speed() {
    const { speed } = this.pace;
    return `${Number(speed.toPrecision(speed < 0.1 ? 1 : 2))} × real time`;
  }

  // The hand on the piston, if there is one.
  get held() {
    return [...this.pointers.values()].find((pointer) => pointer.grip !== undefined);
  }

  drivePiston(dt) {
    const { tube, params, stretch } = this;
    const rest = REST * stretch;
    const offset = tube.pistonX - rest;
    let speed = 0;
    const { held } = this;
    this.sincePush += dt;
    if (held || this.strokes.length > 0) {
      this.stillFor = 0;
      this.glide = 0;
    }
    if (held) {
      this.strokes.length = 0;
      speed = clamp(((held.along + held.grip - tube.pistonX) / dt) * 0.6, -HAND_SPEED, HAND_SPEED);
    } else if (this.strokes.length > 0) {
      const [stroke] = this.strokes;
      const left = stroke.to - tube.pistonX;
      speed = clamp(left / dt, -stroke.speed, stroke.speed);
      if (Math.abs(left) <= stroke.speed * dt) this.strokes.shift();
    } else if (params.piston === "tone") {
      // Aims at a swing around the middle; an off-centre start is eased out.
      const rate = this.toneRate();
      const swing = Math.floor(this.phase / (Math.PI * 2));
      this.phase += rate * dt;
      if (Math.floor(this.phase / (Math.PI * 2)) > swing) this.guideSwing(rate);
      const centre = rest + 0.03 * stretch + TONE_SPEED / rate;
      const wanted = centre - (TONE_SPEED / rate) * Math.cos(this.phase);
      speed = clamp((wanted - tube.pistonX) / dt, -TONE_SPEED * 1.2, TONE_SPEED * 1.2);
    } else if (Math.abs(offset) > 1e-4) {
      this.stillFor += dt;
      if (this.stillFor > PAUSE * stretch) {
        this.glide = this.glide || Math.max(0.05, Math.abs(offset) / (GLIDE * stretch));
        speed = -Math.sign(offset) * Math.min(this.glide, Math.abs(offset) / dt);
      }
    } else if (this.pointers.size === 0) {
      this.perform();
    }
    const next = clamp(tube.pistonX + speed * dt, PULLED * stretch, PUSHED * stretch);
    tube.pistonSpeed = (next - tube.pistonX) / dt;
  }

  // Pushes by itself while nobody plays, before the first touch in turns with a
  // gas that is too thin.
  perform() {
    const { stretch } = this;
    const thin = !this.touched && this.pushes % ROUND === 0;
    if (this.thin !== thin && this.sincePush > CHANGE * stretch) {
      this.thin = thin;
      this.sincePush = (REPEAT - SETTLE) * stretch;
      this.applyParams();
      this.forget();
    }
    if (this.sincePush < REPEAT * stretch) return;
    this.pushes += 1;
    this.freshMarks();
    this.push();
  }

  // In the closed tube a whole number of half waves resonates.
  toneRate() {
    return (this.params.pitch * Math.PI * this.tube.theorySpeed) / ((LENGTH - REST) * this.stretch);
  }

  // Pushes in quick succession line up, each a stroke of its own after a swing
  // back, so that they make a train of waves and not one long shove.
  push() {
    const { stretch } = this;
    this.sincePush = 0;
    if (this.strokes.length >= 2 * QUEUE - 1) return;
    let from = this.strokes.length > 0 ? this.strokes[this.strokes.length - 1].to : this.tube.pistonX;
    if (from > (REST + 0.02) * stretch) {
      from = Math.max(REST * stretch, from - STROKE * stretch);
      this.strokes.push({ to: from, speed: SWING_BACK });
    }
    this.strokes.push({ to: from + STROKE * stretch, speed: STROKE_SPEED });
  }

  // Fingers in the gas are round pushers that swell up under the pointer.
  driveBalls(dt) {
    const { tube, stretch } = this;
    tube.balls.length = 0;
    for (const { ball, along, down } of this.pointers.values()) {
      if (!ball) continue;
      const dx = (clamp(along, tube.pistonX, tube.endX) - ball.x) / dt;
      const dy = (clamp(1 - down, 0, 1) - ball.y) / dt;
      const fast = Math.max(1, (Math.hypot(dx, dy) * 0.5) / HAND_SPEED);
      ball.vx = (dx * 0.5) / fast;
      ball.vy = (dy * 0.5) / fast;
      ball.growth = clamp((Math.min(BALL * stretch, WIDEST) - ball.radius) / dt, 0, 1);
      tube.balls.push(ball);
    }
    this.claps = this.claps.filter((clap) => clap.radius < Math.min(CLAP * stretch, WIDEST));
    tube.balls.push(...this.claps);
    // No more than can be drawn, or an unseen hand would stir the gas.
    tube.balls.length = Math.min(tube.balls.length, BALLS);
  }

  freshMarks() {
    this.gapInTrace = 4;
    this.gas.retireMarks();
  }

  // Whether the gas is at rest, as theory wants it before a push. Echoes of the
  // last one would make the next up to a third slower, or a tenth faster.
  get even() {
    const { bins, binWidth, history, head, stretch } = this;
    if (this.time < this.born + 2 * FIRST) return true; // its record is still that of another gas
    const from = Math.ceil((this.tube.pistonX + 0.1 * stretch) / binWidth);
    const to = Math.floor(((LENGTH - 0.1) * stretch) / binWidth);
    const mean = this.meanDensity();
    let off = 0;
    for (let bin = from; bin < to; bin += 1) off += Math.abs(history[(head * bins + bin) * 2] / mean - 1);
    return off / (to - from) < EVEN + 0.7 * this.noise();
  }

  // Every quick forward move of the piston, by hand or not, launches a pulse.
  watchShoves(dt) {
    const { tube, shove, stretch } = this;
    if (this.params.piston === "tone" || !tube.colliding) this.shove = null;
    else if (tube.pistonSpeed > 0.12) {
      if (!shove) {
        const place = tube.pistonX - tube.pistonSpeed * dt;
        this.shove = { ...this.state(), time: this.time - dt, place, calm: this.even, moves: [0] };
      }
      this.shove.moves.push(tube.pistonX - this.shove.place);
    } else if (shove) {
      this.shove = null;
      const { moves } = shove;
      const way = moves[moves.length - 1];
      if (!shove.calm || way < 0.04 * stretch) return;
      const piston = (time) => {
        const tick = Math.min(time / dt, moves.length - 1.001);
        const before = Math.floor(tick);
        return moves[before] + (moves[before + 1] - moves[before]) * (tick - before);
      };
      const speed = Math.max(...moves.map((move, tick) => move - (moves[tick - 1] ?? 0))) / dt;
      this.guide({ ...shove, way, front: this.expect(shove, piston, speed), done: false });
    }
  }

  // The gas as theory needs to know it.
  state() {
    const { tube } = this;
    return { temperature: tube.temperature, sound: tube.theorySpeed, eta: tube.packing * this.meanDensity() };
  }

  // Where the front of a push should be, every so many seconds.
  expect({ place, temperature, eta }, piston, speed) {
    const { stretch } = this;
    return pushFront({
      piston, speed, temperature, eta, room: LENGTH * stretch - place, every: FRONT_EVERY * stretch, cooling: COOLING / stretch,
    }).map((way) => place + way);
  }

  // Each forward swing of a tone is a push of its own.
  guideSwing(rate) {
    if (!this.tube.colliding) return;
    const swing = { ...this.state(), time: this.time, place: this.tube.pistonX };
    const piston = (time) => (TONE_SPEED / rate) * (1 - Math.cos(Math.min(Math.PI, rate * time)));
    this.guide({ ...swing, front: this.expect(swing, piston, TONE_SPEED), done: true });
  }

  // The equations of a smooth gas need molecules that meet all the time, many
  // times within the length of a wave.
  get smooth() {
    return this.tube.colliding && meanFreePath(this.tube.density, this.tube.diameter) < THIN_GAS * this.stretch;
  }

  // Past its last known place a front goes on as it went before.
  guide(pulse) {
    const { front } = pulse;
    // Its echo from the far end can hide it at the last moment.
    while (front.length > 1 && front[front.length - 1] === front[front.length - 2]) front.pop();
    if (front.length < 2) return;
    while (front.length < FRONTS) front.push(2 * front[front.length - 1] - front[front.length - 2]);
    this.pulses.push({ ...pulse, drawn: this.smooth });
    if (this.pulses.length > GUIDES) this.pulses.shift();
  }

  // Molecules per length of tube in a gas at rest. While molecules are being
  // added or taken away it follows their number.
  restDensity(moment = this.gas.moment) {
    const { tube } = this;
    if (tube.end !== "open") return moment.count / ((LENGTH - REST) * this.stretch);
    return tube.settled ? tube.density : moment.count / (moment.endX - moment.pistonX);
  }

  // Of all the gas in the tube as it stands, relative to rest.
  meanDensity(moment = this.gas.moment) {
    return moment.count / ((moment.endX - moment.pistonX) * this.restDensity(moment));
  }

  // Adds a moment to the record: smoothed counts along the tube, relative to
  // the gas at rest. Slices half covered by the piston count as such.
  record(moment) {
    const { gas, tube, bins, binWidth, counts, marked, kernel, history, stretch, every } = this;
    const { count, pistonX, endX } = moment;
    gas.countAlong(counts, marked, binWidth, moment);
    const rest = this.restDensity(moment) * binWidth;
    const share = (bin) => clamp((Math.min((bin + 1) * binWidth, endX) - Math.max(bin * binWidth, pistonX)) / binWidth, 0, 1);
    // The newest row follows the present until it is time for the next.
    const before = this.head * bins * 2;
    const next = this.recorded % every === 0;
    if (next) {
      this.head = (this.head + 1) % ROWS;
      this.filled = Math.min(ROWS, this.filled + 1);
    }
    this.recorded += 1;
    this.shown += 1 / 60;
    this.staleRows = Math.max(1, this.staleRows + (next ? 1 : 0));
    const row = this.head * bins * 2;
    const keep = KEEP ** (1 / stretch);
    for (let bin = 0; bin < bins; bin += 1) {
      let sum = 0;
      let sumMarked = 0;
      let weight = 0;
      for (let n = 1 - kernel.length; n < kernel.length; n += 1) {
        const at = bin + n;
        if (at < 0 || at >= bins) continue;
        const k = kernel[Math.abs(n)];
        sum += k * counts[at];
        sumMarked += k * marked[at];
        weight += k * share(at);
      }
      const scale = weight > 0.02 ? 1 / (weight * rest) : 0;
      const density = scale ? sum * scale : 1;
      history[row + bin * 2] = density + (history[before + bin * 2] - density) * keep;
      history[row + bin * 2 + 1] = sumMarked * scale + (history[before + bin * 2 + 1] - sumMarked * scale) * keep;
    }
    // A new group of marked molecules starts a new line, after a small gap.
    const mean = this.gapInTrace === 0 ? gas.meanMark(moment) : -1;
    if (next) this.gapInTrace = Math.max(0, this.gapInTrace - 1);
    // Chance alone makes a sparse gas so uneven that it would burn out.
    const contrast = 1 / (1 + 8 * Math.max(0, this.noise(moment) - 0.06));
    // Colours follow the mean halfway: squeezed gas is brighter, but its waves
    // still stand out from it.
    const reference = this.meanDensity(moment) ** 0.6;
    this.trace.set([pistonX, Math.min(endX, (tube.end === "open" ? LENGTH : REACH) * stretch), mean, 0, contrast, reference], this.head * 8);
    if (!next) return;
    this.farEnd.push(this.densityAt(Math.min(endX, LENGTH * stretch) - 0.12 * stretch, this.shown) - 1);
    if (this.farEnd.length > 600) this.farEnd.shift();
  }

  // A gas that begins anew is even. What it does is told only some ticks later,
  // so until then the newest row says so, or it would show the gas before.
  recordRest() {
    const { bins, history, head, tube, stretch } = this;
    for (let bin = 0; bin < bins; bin += 1) history.set([1, 0], (head * bins + bin) * 2);
    const end = Math.min(tube.endX, (tube.end === "open" ? LENGTH : REACH) * stretch);
    this.trace.set([tube.pistonX, end, -1, 0, 1 / (1 + 8 * Math.max(0, this.noise() - 0.06)), 1], head * 8);
    this.staleRows = Math.max(1, this.staleRows);
  }

  // How far the newest row, once it is finished, will be ahead of what it shows.
  get ahead() {
    return ((this.every - (this.recorded % this.every)) % this.every) / this.every;
  }

  // The same density over the area of the tube, for the glow behind the dots.
  // `share` is how much of the new picture replaces the old one. The GPU does
  // without: it knows the density better and lights the gas itself.
  updateMap(share) {
    const { tube, map, mapCounts, mapScratch, mapWidth, mapHeight } = this;
    const { x, y, count } = tube;
    const perX = mapWidth / (REACH * this.stretch);
    mapCounts.fill(0);
    for (let p = 0; p < count; p += 1) {
      mapCounts[Math.min(mapHeight - 1, (y[p] * mapHeight) | 0) * mapWidth + Math.min(mapWidth - 1, (x[p] * perX) | 0)] += 1;
    }
    const full = (this.restDensity() * REACH * this.stretch) / (mapWidth * mapHeight);
    // Cells beyond the piston and the far end hold the normal density.
    for (let i = 0; i < mapWidth; i += 1) {
      const covered = clamp(1 - (Math.min((i + 1) / perX, tube.endX) - Math.max(i / perX, tube.pistonX)) * perX, 0, 1);
      for (let j = 0; j < mapHeight; j += 1) mapCounts[j * mapWidth + i] = mapCounts[j * mapWidth + i] / full + covered;
    }
    for (let pass = 0; pass < 4; pass += 1) {
      for (let j = 0; j < mapHeight; j += 1) {
        const row = j * mapWidth;
        for (let i = 0; i < mapWidth; i += 1) {
          mapScratch[row + i] = (mapCounts[row + Math.max(0, i - 1)] + 2 * mapCounts[row + i] + mapCounts[row + Math.min(mapWidth - 1, i + 1)]) / 4;
        }
      }
      for (let j = 0; j < mapHeight; j += 1) {
        const row = j * mapWidth;
        const below = Math.max(0, j - 1) * mapWidth;
        const above = Math.min(mapHeight - 1, j + 1) * mapWidth;
        for (let i = 0; i < mapWidth; i += 1) mapCounts[row + i] = (mapScratch[below + i] + 2 * mapScratch[row + i] + mapScratch[above + i]) / 4;
      }
    }
    for (let n = 0; n < map.length; n += 1) map[n] += (mapCounts[n] - map[n]) * share;
  }

  densityAt(x, time) {
    const age = Math.round(((this.shown - time) * 60) / this.every + this.ahead);
    if (age < 0 || age >= this.filled) return 1;
    const at = clamp(x / this.binWidth - 0.5, 0, this.bins - 1.001);
    const left = Math.floor(at);
    const row = ((this.head - age + ROWS) % ROWS) * this.bins;
    const a = this.history[(row + left) * 2];
    return a + (this.history[(row + left + 1) * 2] - a) * (at - left);
  }

  // Chance crowding that is left in the averaged density of a gas at rest.
  noise(moment) {
    return 1 / Math.sqrt(this.restDensity(moment) * BLUR * this.stretch * 2 * Math.sqrt(Math.PI));
  }

  // Once a pulse has had time to cross, reads its speed from the record.
  followPulses() {
    const { stretch } = this;
    const to = 0.8 * LENGTH * stretch;
    for (const pulse of this.pulses) {
      if (pulse.done) continue;
      // Needs a run behind the piston, and still a good stretch ahead.
      const from = Math.max(0.3 * LENGTH * stretch, pulse.front[0] + pulse.way + 0.35 * stretch);
      const when = (place) => {
        const n = clamp(pulse.front.findIndex((at) => at > place), 1, FRONTS - 1);
        const [before, after] = [pulse.front[n - 1], pulse.front[n]];
        return pulse.time + (n - 1 + (place - before) / (after - before)) * FRONT_EVERY * stretch;
      };
      const theory = (to - from) / (when(to) - when(from));
      const bend = (share) => ((when(from + (to - from) * share) - when(from)) * theory) / (to - from);
      pulse.crossed = pulse.time + (to - pulse.front[0]) / (0.7 * theory);
      if (this.shown < pulse.crossed) continue;
      pulse.done = true;
      if (to - from < 0.9 * stretch) {
        this.lastPulse = { short: true };
        continue;
      }
      // The front is where the density drops most from behind to ahead. The
      // average over time smears a fast one out further.
      const reach = (BLUR + (theory * KEEP) / (1 - KEEP) / 60) * stretch;
      const fit = fitPulse((x, t) => this.densityAt(x - reach, t) - this.densityAt(x + reach, t), {
        origin: pulse.front[0], start: pulse.time, from, to, slow: 0.7 * theory, fast: 1.5 * theory, bend,
      });
      this.lastPulse = { clear: fit.height / this.noise(), mach: fit.speed / pulse.sound, theory: pulse.drawn ? theory / pulse.sound : 0 };
    }
  }

  // Lets the CPU shed work rather than fall behind: cuts time more coarsely as
  // long as that helps, then the GPU takes over. Where there is none it keeps
  // fewer molecules. Takes work on again once it is sure to fit.
  shed(spent) {
    this.stepMs += (spent - this.stepMs) * 0.04;
    this.sinceShift += 1;
    if (this.sinceShift < 90) return;
    const wanted = Math.min(this.wanted(), MOST_ON_CPU);
    const short = this.limit < wanted;
    if (this.stepMs > TOO_SLOW) {
      if (this.tube.substeps > 2 && this.coarseness < 4) this.coarseness *= 1.5;
      else this.limit = this.tube.target * Math.max(0.5, FITS / this.stepMs);
    } else if (short && this.stepMs * 1.1 < FITS) this.limit *= Math.min(1.5, FITS / this.stepMs);
    else if (!short && this.coarseness > 1 && this.stepMs * 1.5 < FITS) this.coarseness = Math.max(1, this.coarseness / 1.5);
    else return;
    this.limit = Math.max(500, Math.round(this.limit / 100) * 100);
    this.applyParams();
  }

  // --------------------------------------------------------------- rendering

  // Sends the rows changed since the last frame, or everything after a reset.
  uploadHistory() {
    const { gl, glx } = this.env;
    const { bins, history, trace } = this;
    if (this.staleRows > 60) {
      glx.upload(this.historyTexture, bins, ROWS, "rg16f", history);
      glx.upload(this.traceTexture, 2, ROWS, "rgba32f", trace);
      this.staleRows = 0;
    }
    for (let n = this.staleRows - 1; n >= 0; n -= 1) {
      const row = (this.head - n + ROWS) % ROWS;
      gl.bindTexture(gl.TEXTURE_2D, this.historyTexture);
      gl.texSubImage2D(gl.TEXTURE_2D, 0, 0, row, bins, 1, gl.RG, gl.FLOAT, history.subarray(row * bins * 2, (row + 1) * bins * 2));
      gl.bindTexture(gl.TEXTURE_2D, this.traceTexture);
      gl.texSubImage2D(gl.TEXTURE_2D, 0, 0, row, 2, 1, gl.RGBA, gl.FLOAT, trace.subarray(row * 8, row * 8 + 8));
    }
    this.staleRows = 0;
  }

  render() {
    this.settle();
    const { gas, layout } = this;
    const { gl, glx, canvas, offline } = this.env;
    if (!gas.onGpu || offline) {
      this.drawStage(this.tube);
      gas.draw(layout, null, this.ratio);
      this.drawLabels();
      return;
    }
    // A picture of so many molecules takes a while, so it is kept until there is
    // something new to see. What is around them answers to the hand at once.
    const { width, height } = canvas;
    if (this.picture?.width !== width || this.picture.height !== height) {
      glx.dispose(this.picture);
      this.picture = glx.target(width, height, { format: "rgba8", filter: "nearest" });
      this.stale = true;
    }
    if (this.stale && !(gas.heavy && gas.queueMs > 0)) {
      const { pistonX, endX, balls } = this.tube;
      this.pictured = { pistonX, endX, balls: balls.map((ball) => ({ ...ball })) };
      gl.bindFramebuffer(gl.FRAMEBUFFER, this.picture.fbo);
      gl.clearBufferfv(gl.COLOR, 0, [0, 0, 0, 0]);
      gas.draw(layout, this.picture, this.ratio);
      this.stale = false;
    }
    this.drawStage(this.pictured);
    this.overlay(() => glx.draw(this.layer, { uLayer: this.picture }, null));
    this.drawLabels();
  }

  // Everything but gas and words, with the piston and the balls where they were
  // in the picture of the gas.
  drawStage({ pistonX, endX, balls }) {
    const { glx } = this.env;
    const { gas, tube, layout, stretch, held } = this;
    this.uploadHistory();
    if (!gas.onGpu) glx.upload(this.mapTexture, this.mapWidth, this.mapHeight, "r16f", this.map);
    const { wish, rings } = this.wishes(pistonX);
    const circles = new Float32Array(4 * BALLS);
    [...balls.map((ball) => [ball.x, ball.y, ball.radius, 0]), ...rings].slice(0, BALLS).forEach((circle, n) => circles.set(circle, n * 4));
    const guides = new Float32Array(4 * GUIDES);
    const fronts = new Float32Array(GUIDES * FRONTS);
    this.pulses.forEach((pulse, n) => {
      guides.set([this.shown - pulse.time, pulse.drawn ? 1 : 0, this.shown - (pulse.gone ?? this.shown)], n * 4);
      fronts.set(pulse.front.slice(0, FRONTS), n * FRONTS);
    });
    // Averages wide enough to calm the curve of a sparse gas.
    const blur = BLUR * stretch;
    const soft = clamp((blur * this.noise() ** 2) / CALM ** 2, blur, 0.4 * stretch);
    glx.draw(this.stage, {
      ...layout,
      uHistory: this.historyTexture,
      uTrace: this.traceTexture,
      uMap: this.mapTexture,
      uHead: this.head,
      uFilled: this.filled,
      uRows: [this.every, this.ahead],
      uPiston: pistonX,
      uHeld: held || wish > 0 ? 1 : 0,
      uWish: wish,
      uEnd: [endX, ["wall", "open", "plate"].indexOf(tube.end)],
      // Lone molecules have no density to speak of.
      uGlow: gas.onGpu ? 0 : clamp((tube.count - 500) / 3000, 0, 1),
      uQuiet: 1 + 2 * this.noise(),
      uSoft: Math.sqrt(soft ** 2 - blur ** 2),
      uBalls: circles,
      uGuides: guides,
      uFronts: fronts,
    }, null);
  }

  // Where ticks take long, what has been asked for is drawn as an outline until
  // the gas gets there: a place for the piston, and rings for hands and claps.
  wishes(pistonX) {
    const { gas, stretch, held, strokes } = this;
    if (!gas.slow || this.env.offline) return { wish: 0, rings: [] };
    const ends = [PULLED * stretch, PUSHED * stretch];
    const wish = held ? clamp(held.along + held.grip, ...ends) : strokes.length > 0 ? strokes[strokes.length - 1].to : pistonX;
    const hands = [...this.pointers.values()].filter(({ ball }) => ball);
    return {
      wish: Math.abs(wish - pistonX) > 0.01 * stretch ? wish : 0,
      rings: [
        ...hands.map(({ along, down }) => [along, clamp(1 - down, 0, 1), Math.min(BALL * stretch, WIDEST), 1]),
        ...this.claps.map(({ x, y }) => [x, y, Math.min(CLAP * stretch, WIDEST), 1]),
      ],
    };
  }

  drawLabels() {
    const { gl, glx } = this.env;
    this.overlay(() => {
      for (const { texture, rect } of this.labels) {
        glx.use(this.label, { uText: texture, uRect: rect, uCanvas: this.layout.uCanvas });
        gl.drawArrays(gl.TRIANGLE_STRIP, 0, 4);
      }
    });
  }

  // Draws over what is there, by the fourth number of each pixel.
  overlay(draw) {
    const { gl } = this.env;
    gl.enable(gl.BLEND);
    gl.blendFunc(gl.ONE, gl.ONE_MINUS_SRC_ALPHA);
    draw();
    gl.disable(gl.BLEND);
    gl.blendFunc(gl.ONE, gl.ZERO);
  }

  // ------------------------------------------------------------- interaction

  // By the clock on the wall, also where the gas runs in slow motion. A film
  // has a clock of its own.
  get clock() {
    return this.env.offline ? this.time * 1000 : performance.now();
  }

  pointerDown(p) {
    const { tube, stretch } = this;
    const [along, down] = this.toTube(p.x, p.y);
    const pointer = { along, down, startAlong: along, startDown: down, since: this.clock, travel: 0 };
    this.touch();
    const inGas = Math.abs(down - 0.5) < 0.5 + 0.05 * stretch && along > tube.pistonX + GRIP * stretch;
    this.freshMarks();
    // Near the piston, and anywhere outside the tube, the hand is on the piston.
    if (inGas) pointer.ball = { x: along, y: clamp(1 - down, 0, 1), vx: 0, vy: 0, radius: 0.01, growth: 0 };
    else pointer.grip = tube.pistonX - along;
    this.pointers.set(p.id, pointer);
    this.sincePush = 0;
  }

  pointerMove(p) {
    const pointer = this.pointers.get(p.id);
    if (!pointer) return;
    [pointer.along, pointer.down] = this.toTube(p.x, p.y);
    pointer.travel = Math.max(pointer.travel, Math.hypot(pointer.along - pointer.startAlong, pointer.down - pointer.startDown));
  }

  pointerUp(p) {
    const { stretch } = this;
    const pointer = this.pointers.get(p.id);
    if (!pointer) return;
    this.pointers.delete(p.id);
    this.sincePush = 0;
    const tap = this.clock - pointer.since <= TAP_SECONDS * 1000 && pointer.travel <= TAP_TRAVEL * stretch;
    if (pointer.ball) {
      if (tap) this.clap(pointer.ball.x, pointer.ball.y, pointer.ball.radius);
    } else if (tap) this.push();
    // A flick is quicker than the piston, which still goes all the way.
    else this.strokes = [{ to: clamp(pointer.along + pointer.grip, PULLED * stretch, PUSHED * stretch), speed: HAND_SPEED }];
  }

  // A round wall that swells up and is gone: a small bang.
  clap(x, y, radius) {
    this.claps.push({ x, y, vx: 0, vy: 0, radius, growth: 1.3 });
  }

  setParam(id) {
    this.touch();
    this.room = Infinity;
    // The CPU may manage the next gas, though not the last one.
    if (this.gas.onGpu && ["molecules", "size", "length"].includes(id)) this.limit = Infinity;
    this.applyParams();
    if (id === "piston") this.phase = 0;
    if (id !== "pitch") this.forget();
  }

  // Choosing a pitch only makes sense with the tone running.
  paramDefaults(id) {
    return id === "pitch" ? { piston: "tone" } : null;
  }

  action(id) {
    this.touch();
    if (id === "burst") this.burst();
    if (id === "clap") {
      const { tube } = this;
      const x = tube.pistonX + (tube.length - tube.pistonX) * (0.35 + 0.3 * tube.random());
      this.freshMarks();
      this.clap(x, 0.35 + 0.3 * tube.random(), 0.01);
      this.sincePush = 0;
    }
  }

  burst() {
    this.touch();
    this.freshMarks();
    this.push();
  }

  resize(env) {
    const tierChanged = env.tier.id !== this.env.tier.id;
    this.env = env;
    if (tierChanged) {
      this.allocate();
      if (!this.gas.onGpu) this.updateMap(1);
      this.applyParams();
    }
    this.arrange();
    this.write();
    this.stale = true;
    return true;
  }

  // Why there are fewer molecules than somebody asked for.
  shortfall() {
    const { gas, tube } = this;
    const wanted = this.wanted();
    if (this.thin) return ", to compare";
    if (tube.target >= wanted || this.due < Infinity) return "";
    if (gas.onGpu && this.room >= wanted) return ` (the most that fit${this.params.size < 1 ? " at this size" : ""})`;
    if (gas.onGpu) return " (no memory for more)";
    if (gpuOf(this.env.glx).obstacle) return " (all this computer manages)";
    return this.room < wanted ? " (no memory for more)" : " (more in a moment)";
  }

  // How long until the latest push has been measured.
  patience() {
    const pulse = this.pulses.find(({ done, crossed }) => !done && crossed);
    if (!this.slowed || !pulse || !(this.pace.speed > 0)) return "wait for it…";
    const seconds = (pulse.crossed - this.shown) / this.pace.speed;
    return seconds < 90 ? `in about ${Math.ceil(seconds / 10) * 10} s` : `in about ${Math.round(seconds / 60)} min`;
  }

  readouts() {
    const { gas, tube, lastPulse, params } = this;
    const heat = Math.round((tube.temperature / tube.thermal ** 2 - 1) * 100);
    const times = (mach) => `${mach.toFixed(2)} × sound`;
    let pulse = this.patience();
    let theory = "–";
    if (!tube.colliding) pulse = "no wave";
    else if (params.piston === "tone") pulse = "pushes only";
    else if (lastPulse?.short) pulse = "too short a run";
    else if (lastPulse) {
      pulse = lastPulse.clear > CLEAR ? times(lastPulse.mach) : lastPulse.clear > FAINT ? "too faint" : "no wave";
      if (lastPulse.theory > 0) theory = times(lastPulse.theory);
    }
    const path = Number((100 * tube.freePath).toPrecision(2));
    const ms = gas.onGpu ? gas.tickMs : this.stepMs;
    const rows = [
      ["Molecules", tube.count.toLocaleString("en-US") + this.shortfall()],
      ["Collisions", inWords(tube.collisionRate) + (this.slowed ? "/gas s" : " per s")],
      ["Mean free path", Number.isFinite(path) ? `${path}% of height` : "they never meet"],
      ["Sound, theory", tube.colliding ? `${tube.theorySpeed.toFixed(2)} heights/s` : "none"],
      ["Pulse, measured", pulse],
      ["Pulse, theory", theory],
      ["Temperature", `${heat >= 0 ? "+" : "−"}${Math.abs(heat)}% from rest`],
      ["Solver time", `${ms.toFixed(ms < 100 ? 1 : 0)} ms per tick`],
    ];
    if (gas.onGpu) {
      const unknown = Number.isNaN(this.pace.speed);
      rows.push(["Speed", unknown ? "measuring…" : this.slowed ? this.speed : "real time"]);
      rows.push(["At full speed", this.slowed ? "as a film, see below" : unknown ? "measuring…" : "now"]);
    }
    const { obstacle } = gpuOf(this.env.glx);
    if (obstacle && this.wanted() > MOST_ON_CPU) rows.push(["Why not more", obstacle]);
    return rows;
  }

  // For the status line, which looks at single frames: most of those in which
  // the GPU works on a large gas hold a piece of a tick, or nothing.
  get gpuFrameMs() {
    return this.gas.onGpu ? this.gas.load : undefined;
  }

  series() {
    return { label: `Density at the far end, last ${10 * this.every} seconds`, values: this.farEnd };
  }

  dispose() {
    const { glx } = this.env;
    this.disposed = true;
    this.gas.dispose();
    glx.dispose(
      this.stage, this.label, this.layer, this.traceTexture, this.historyTexture, this.mapTexture, this.picture,
      ...this.labels.map((label) => label.texture),
    );
  }
}

export const gasScene = {
  id: "gas",
  title: "Gas Piston",
  method: "Molecular dynamics · hard discs",
  accent: "#ffb347",
  cpuSolver: true, // at first, and the governor could not help the GPU either: only fewer molecules would
  solverNote: "The CPU moves a small gas, the graphics card a large one.",
  lighter: "fewer molecules", // what a film needs that ran out of memory
  summary: "Shove a gas made of molecules, by the hundred or the million, and watch sound appear.",
  hint: "Drag the piston, then add molecules",
  about: {
    what: "A tube full of molecules, each simulated on its own: it flies straight until it hits a wall, the piston or another molecule. Those the piston hits turn amber. In a crowded gas they soon get stuck among the others, but their shove is passed on from collision to collision and runs down the tube as a dense band. That is sound: the wave travels, the molecules stay. In a very thin gas, or with collisions switched off, nobody passes the shove on, and the amber ones fly ahead themselves. Left alone, the scene shows both in turn. Drag the piston, tap the gas for a clap, or pull a round ball through it, which drags a V-shaped wave along when it is faster than sound. The curve shows how crowded the gas is along the tube, and the picture next to it the same for the last seconds: a moving band leaves a slanted streak. If there are too many molecules for your computer, the gas runs in slow motion. A film made with Render, then play, runs at full speed.",
    how: "Molecular dynamics with elastic hard discs. Each tick is cut into steps. In each the program finds the pairs that touch, works out the moment of contact, and swaps momentum and energy exactly. A small gas is moved by the CPU, a large one by the graphics card, which looks at all molecules at once; there a few collisions in a hundred come a moment late, or are missed when it has to hurry. Nothing in it knows about sound. The dashed line does: it comes from the equations for a smooth gas and shows where the front of a push into a gas at rest should be. The model has two dimensions, no real units, and far fewer molecules than air. Pushing heats the gas, as in a bicycle pump, so it is cooled gently. Where more than 5,000 share the shortest tube the discs are made smaller, so that they cover the same share of it. Many are drawn larger than they are, to be seen. The colours are chosen for looks.",
    where: "The same method, with more lifelike molecules, is used to study liquids, melting, new materials and proteins. Gases too thin for their collisions to carry a wave matter around satellites, in vacuum pumps and in the tiny channels of microchips, where ordinary flow equations fail and engineers follow molecules instead.",
  },
  controls: [
    { id: "burst", type: "action", label: "Push", primary: true },
    { id: "clap", type: "action", label: "Clap" },
    { id: "molecules", type: "range", label: "Molecules", min: 2, max: 7.2, step: 0.02, value: 4, format: (v) => roundCount(v).toLocaleString("en-US") },
    { id: "size", type: "range", label: "Molecule size", min: 0.5, max: 2.2, step: 0.1, value: 1, format: (v) => `${Number(v).toFixed(1)}×` },
    { id: "length", type: "range", label: "Tube length", min: 1, max: 4, step: 0.5, value: 1, format: (v) => `${Number(v).toFixed(1)}×` },
    { id: "collide", type: "toggle", label: "Molecules collide", value: true },
    { id: "end", type: "select", label: "Far end", value: "wall", options: [["wall", "Wall that echoes"], ["open", "Open, lets sound out"], ["plate", "Loose plate on springs"]] },
    { id: "piston", type: "select", label: "Piston", value: "push", options: [["push", "Single pushes"], ["tone", "Steady tone"]] },
    { id: "pitch", type: "range", label: "Tone: half waves in the tube", min: 1, max: 4, step: 0.5, value: 2, format: (v) => Number(v).toFixed(1) },
  ],
  prepare: prepareGpu,
  create: (env) => new GasInstance(env),
};
