// Storm Bands: a strip of gas-giant atmosphere. Alternating east/west jets are
// held up by a relaxation term, so the shear between them keeps rolling up into
// billows and vortices. Clouds remember the latitude they came from, and the
// palette is looked up from that, so mixing never averages colours to grey.

import { FlowSolver, flowGridFor, VELOCITY_GLSL } from "../flow-solver.js";
import { clamp, mix } from "../gl.js";

const STORM_SLOTS = 8;
const STIR_SLOTS = 4;
const SEED_VORTICES = 32;
const PALETTE_SIZE = 512;
const MAX_RADIUS = 0.12;
const TAP_RADIUS = 0.075;
const HOLD_DELAY = 0.18;
const RING_SECONDS = 0.5;

const HEADER = `#version 300 es
precision highp float;
precision highp sampler2D;
in vec2 vUv;
out vec4 fragColor;
// Storms are wider than tall, with the area of a circle of their radius.
const vec2 OVAL = vec2(1.17, 0.8547);
`;

// Zonal wind U(y): one eastward jet on the equator, alternating outwards and
// weaker towards the poles. jetProfile() below is the same curve in JS.
const JETS = `
uniform float uWind;
uniform float uJets;
float jet(float y) {
  float c = cos(3.14159265 * uJets * (y - 0.5));
  return uWind * tanh(1.1 * c) * 1.25 * mix(1.0, 0.65, abs(2.0 * y - 1.0));
}
`;

// Storm state, one texel each: centre (uv), signed radius (+ = anticlockwise),
// age in seconds. A zero radius is an empty slot.
const STORMS = `
uniform sampler2D uStorms;
uniform int uStormCount;
// Set by the page: wind that carries a held storm, 1 if held, 1 if red.
uniform vec4 uStormTraits[${STORM_SLOTS}];
vec4 storm(int i) { return texelFetch(uStorms, ivec2(i, 0), 0); }
vec2 offsetFrom(vec2 p, vec2 centre, vec2 domain) {
  vec2 d = p - centre;
  d.x -= round(d.x);
  return d * domain;
}
float lifetime(float radius) { return 45.0 + 600.0 * radius; }
`;

// Longitude average of the eastward wind, one texel per latitude.
const ZONAL = `${HEADER}
uniform sampler2D uVelocity;
void main() {
  float sum = 0.0;
  for (int i = 0; i < 96; i++) sum += texture(uVelocity, vec2((float(i) + 0.5) / 96.0, vUv.y)).r;
  fragColor = vec4(sum / 96.0, 0.0, 0.0, 1.0);
}`;

// Every body force in one pass; it replaces the solver's own force pass.
const ATMOSPHERE = `${HEADER}
uniform sampler2D uVelocity;
uniform sampler2D uZonal;
uniform sampler2D uNoise;
uniform sampler2D uSolid;
uniform vec2 uTexel;
uniform vec2 uDomain;
uniform float uDt;
uniform float uTime;
uniform float uJetRate;
uniform float uEddyDrag;
uniform float uBeta;
uniform float uTurbulence;
uniform float uNoiseScale;
uniform float uSwirl;
uniform vec4 uStirPath[${STIR_SLOTS}];
uniform vec4 uStirWind[${STIR_SLOTS}];
uniform int uStirCount;
${JETS}${STORMS}
vec2 windAt(vec2 p) {
  return vec2(texture(uVelocity, p + vec2(0.5 * uTexel.x, 0.0)).r, texture(uVelocity, p + vec2(0.0, 0.5 * uTexel.y)).g);
}
// The nearest shear zone that turns the same way as this storm.
float homeLatitude(float y, float spin) {
  float odd = spin > 0.0 ? 0.5 : 1.5;
  float k = 2.0 * round(0.5 * (uJets * (y - 0.5) - odd)) + odd;
  if (abs(k) > 0.42 * uJets) k -= 2.0 * sign(k);
  return 0.5 + k / uJets;
}
// Two copies of a smooth divergence-free field sliding past each other, so the
// gusts keep changing without ever jumping.
vec2 gusts(vec2 p) {
  vec2 q = p * vec2(uNoiseScale, 1.0);
  vec2 g = texture(uNoise, q + vec2(0.013, 0.021) * uTime).rb + texture(uNoise, q + vec2(0.37, 0.61) - vec2(0.017, 0.011) * uTime).rb;
  return g * vec2(1.0, uNoiseScale / uDomain.x);
}
void main() {
  vec2 p = vUv;
  vec2 dx = vec2(uTexel.x, 0.0);
  vec2 dy = vec2(0.0, uTexel.y);
  vec2 own = texture(uVelocity, p).rg;
  vec2 mid = windAt(p);
  float mean = texture(uZonal, vec2(0.5, p.y)).r;

  // Coriolis force on a beta plane, as a rotation so it adds no energy. On
  // the mean wind it is a pure pressure gradient, so only eddies are turned.
  float vAtU = 0.5 * (mid.y + windAt(p - dx).y);
  float uAtV = 0.5 * (mid.x + windAt(p - dy).x) - mean;
  own.x -= mean;
  float turn = uBeta * (p.y - 0.5) * uDt;
  vec2 w = vec2(mean + cos(turn) * own.x + sin(turn) * vAtU, cos(turn) * own.y - sin(turn) * uAtV);

  // Storms: pull the wind towards an oval vortex that drifts with its centre.
  // Both components count, or the shear outside kneads the oval into a wedge.
  vec2 push = vec2(0.0);
  float open = 1.0;
  for (int i = 0; i < uStormCount; i++) {
    vec4 s = storm(i);
    float radius = abs(s.z);
    if (radius < 1e-3) continue;
    vec2 d = offsetFrom(p, s.xy, uDomain) / (OVAL * radius);
    float r2 = dot(d, d);
    if (r2 > 4.0) continue;
    vec4 trait = uStormTraits[i];
    // Without the pull home a big storm crosses the bands and ends at a pole.
    vec2 drift = trait.z > 0.5 ? trait.xy
      : vec2(windAt(s.xy).x, clamp(2.5 * (homeLatitude(s.y, s.z) - s.y), -0.14, 0.14));
    float spin = sign(s.z) * uSwirl * sqrt(radius / 0.1) * exp(0.5 * (1.0 - r2));
    float rate = (3.2 + 5.0 * exp(-1.6 * s.w) + 30.0 * trait.z) * exp(-0.6 * r2 * sqrt(r2));
    rate *= 1.0 - smoothstep(0.75, 1.0, s.w / lifetime(radius));
    push += (drift + spin * vec2(-d.y, d.x) * OVAL - mid) * rate;
    open *= smoothstep(0.7, 1.5, r2);
  }

  // The rest is smooth on the grid scale, so one push serves both faces. The
  // jets and the drag let go inside a storm.
  push += open * (vec2((jet(p.y) - mean) * uJetRate, 0.0) - (mid - vec2(mean, 0.0)) * uEddyDrag);
  w += (push + uTurbulence * gusts(p)) * uDt;

  // Pointers carry the air under them along.
  for (int i = 0; i < uStirCount; i++) {
    vec2 a = offsetFrom(p, uStirPath[i].xy, uDomain);
    vec2 ab = (uStirPath[i].zw - uStirPath[i].xy) * uDomain;
    vec2 d = a - ab * clamp(dot(a, ab) / max(dot(ab, ab), 1e-9), 0.0, 1.0);
    w = mix(w, uStirWind[i].xy, exp(-dot(d, d) / 0.0014) * min(26.0 * uDt, 1.0));
  }

  float here = step(0.5, texture(uSolid, vUv).r);
  if (here + step(0.5, texture(uSolid, vUv - dx).r) > 0.5) w.x = 0.0;
  if (here + step(0.5, texture(uSolid, vUv - dy).r) > 0.5) w.y = 0.0;
  fragColor = vec4(w, 0.0, 1.0);
}`;

// Follows each storm: carried by the wind at its centre and pulled to the
// centroid of the vorticity around it. Storms of one spin that touch merge.
const TRACK = `${HEADER}
uniform sampler2D uVelocity;
uniform vec2 uTexel;
uniform vec2 uDomain;
uniform float uDt;
uniform float uSwirl;
${STORMS}
vec2 windAt(vec2 p) {
  return vec2(texture(uVelocity, p + vec2(0.5 * uTexel.x, 0.0)).r, texture(uVelocity, p + vec2(0.0, 0.5 * uTexel.y)).g);
}
void main() {
  int me = int(gl_FragCoord.x);
  vec4 s = storm(me);
  float radius = abs(s.z);
  s.w += uDt;
  if (radius < 1e-3 || s.w > lifetime(radius)) { fragColor = vec4(0.0); return; }
  // A held storm goes where the finger goes and swallows nothing on the way.
  if (uStormTraits[me].z > 0.5) { fragColor = s; return; }
  vec2 sum = vec2(0.0);
  float total = 1e-3;
  vec2 e = 1.5 * uTexel;
  for (int j = -4; j <= 4; j++) for (int i = -4; i <= 4; i++) {
    vec2 o = vec2(float(i), float(j)) * 0.4;
    vec2 p = s.xy + o * radius / uDomain;
    float curl = (windAt(p + vec2(e.x, 0.0)).y - windAt(p - vec2(e.x, 0.0)).y) / (2.0 * e.x * uDomain.x)
      - (windAt(p + vec2(0.0, e.y)).x - windAt(p - vec2(0.0, e.y)).x) / (2.0 * e.y);
    // Only the core counts; the shear around it has vorticity of its own.
    float w = max(curl * sign(s.z) - uSwirl / radius, 0.0) * exp(-dot(o, o));
    sum += w * o * radius;
    total += w;
  }
  s.xy += (windAt(s.xy) * uDt + sum / total * min(1.0, 5.0 * uDt) * smoothstep(0.2, 1.2, s.w)) / uDomain;

  s.x = fract(s.x);
  s.y = clamp(s.y, radius, 1.0 - radius);
  // The larger storm survives, but a red one always does.
  float rank = radius + uStormTraits[me].w;
  for (int j = 0; j < uStormCount; j++) {
    vec4 o = storm(j);
    float other = abs(o.z);
    if (j == me || other < 1e-3 || o.z * s.z < 0.0 || uStormTraits[j].z > 0.5) continue;
    if (length(offsetFrom(s.xy, o.xy, uDomain)) > 0.75 * max(radius, other)) continue;
    float otherRank = other + uStormTraits[j].w;
    if (otherRank > rank || (otherRank == rank && j < me)) { fragColor = vec4(0.0); return; }
    s.z = sign(s.z) * min(sqrt(radius * radius + 0.6 * other * other), ${MAX_RADIUS});
    s.w *= 0.5;
  }
  fragColor = s;
}`;

// Cloud texture: r = latitude the parcel came from, g = fine cloud structure,
// b = storm tint, a = fresh white cloud.
const CLOUDS = `${HEADER}
uniform sampler2D uClouds;
uniform sampler2D uNoise;
uniform vec2 uDomain;
uniform float uDt;
uniform float uTime;
uniform float uNoiseScale;
uniform float uDetail;
uniform float uBandRate;
uniform float uSpinPhase;
uniform vec4 uStirPath[${STIR_SLOTS}];
uniform int uStirCount;
uniform vec4 uPuff[${STIR_SLOTS}];
uniform int uPuffCount;
${STORMS}
void main() {
  // Sharp advection leaves zipper marks one texel wide on slanted filaments;
  // a trace of diffusion removes them. Rate is per second, in texel units.
  vec2 texel = 1.0 / vec2(textureSize(uClouds, 0));
  vec4 near = texture(uClouds, vUv + vec2(texel.x, 0.0)) + texture(uClouds, vUv - vec2(texel.x, 0.0))
    + texture(uClouds, vUv + vec2(0.0, texel.y)) + texture(uClouds, vUv - vec2(0.0, texel.y));
  vec4 c = texture(uClouds, vUv);
  vec4 rough = 0.25 * near - c;
  c += rough * mix(min(8.0 * uDt, 0.5), 0.6, smoothstep(0.012, 0.05, abs(rough.r) + 0.03 * abs(rough.g)));
  c.r += (vUv.y - c.r) * uBandRate * uDt;
  vec2 q = vUv * vec2(uNoiseScale, uDetail) + vec2(0.021, 0.013) * uTime;
  c.g += (texture(uNoise, q).g - c.g) * 0.12 * uDt;
  c.a *= exp(-uDt / 4.0);
  float shelter = 0.0;
  for (int i = 0; i < uStormCount; i++) {
    vec4 s = storm(i);
    float radius = abs(s.z);
    if (radius < 1e-3) continue;
    vec2 d = offsetFrom(vUv, s.xy, uDomain) / (OVAL * radius);
    float r = length(d);
    if (r > 1.4) continue;
    float cover = (1.0 - smoothstep(0.7, 1.08, r)) * (1.0 - smoothstep(0.8, 1.0, s.w / lifetime(radius)));
    float red = uStormTraits[i].w;
    float rate = min((2.5 + 10.0 * max(exp(-3.0 * s.w), uStormTraits[i].z)) * uDt, 1.0);
    shelter = max(shelter, cover);
    c.b += (red - c.b) * cover * rate;
    c.a += (1.0 - red - c.a) * cover * rate;
    // Fresh cloud wells up along two ragged spiral arms that turn with the
    // storm. The middle turns faster than the edge and winds them tighter.
    float angle = uSpinPhase - 12.0 * r + 1.4 * texture(uNoise, q).g;
    vec2 arms = vec2(d.x * d.x - d.y * d.y, 2.0 * d.x * d.y) / (r * r + 0.03);
    c.g += (dot(arms, vec2(cos(angle), sign(s.z) * sin(angle))) - 0.4 - c.g) * cover * 0.9 * uDt;
  }
  // Red pulled out of its storm fades fast, so the oval keeps its outline.
  c.b *= mix(exp(-uDt / 0.6), 1.0, shelter);
  // White cloud under a finger that has just come down.
  for (int i = 0; i < uPuffCount; i++) {
    float r = length(offsetFrom(vUv, uPuff[i].xy, uDomain) / OVAL) / uPuff[i].z;
    c.a += (1.0 - c.a) * (1.0 - smoothstep(0.6, 1.0, r)) * min(30.0 * uDt, 1.0);
  }
  for (int i = 0; i < uStirCount; i++) {
    vec2 a = offsetFrom(vUv, uStirPath[i].xy, uDomain);
    vec2 ab = (uStirPath[i].zw - uStirPath[i].xy) * uDomain;
    vec2 d = a - ab * clamp(dot(a, ab) / max(dot(ab, ab), 1e-9), 0.0, 1.0);
    c.a += (0.9 - c.a) * exp(-dot(d, d) / 0.0003) * min(14.0 * uDt, 1.0);
  }
  fragColor = c;
}`;

// Opening wind: the jets plus a row of vortices in every shear zone.
const SEED_WIND = `${HEADER}
uniform vec2 uTexel;
uniform vec2 uDomain;
uniform vec4 uVortex[${SEED_VORTICES}];
uniform int uCount;
${JETS}
vec2 wind(vec2 p) {
  vec2 w = vec2(jet(p.y), 0.0);
  for (int i = 0; i < uCount; i++) {
    vec4 s = uVortex[i];
    for (int k = -1; k <= 1; k++) {
      vec2 d = (p - s.xy - vec2(float(k), 0.0)) * uDomain;
      float r2 = dot(d, d) / (s.z * s.z);
      w += s.w * vec2(-d.y, d.x) / s.z * exp(0.5 * (1.0 - r2));
    }
  }
  w.y *= smoothstep(0.0, 0.05, p.y) * smoothstep(1.0, 0.95, p.y);
  return w;
}
void main() {
  fragColor = vec4(wind(vUv - vec2(0.5 * uTexel.x, 0.0)).x, wind(vUv - vec2(0.0, 0.5 * uTexel.y)).y, 0.0, 1.0);
}`;

// Opening clouds: trace every point back through the frozen opening wind, so
// the first frame already shows bands wound into the vortices.
const SEED_CLOUDS = `${HEADER}
${VELOCITY_GLSL}
uniform sampler2D uNoise;
uniform float uNoiseScale;
uniform float uDetail;
${STORMS}
void main() {
  // The trace winds filaments thinner than a texel, so average four of them.
  vec4 c = vec4(0.0);
  vec2 p;
  for (int k = 0; k < 4; k++) {
    p = vUv + (vec2(k & 1, k >> 1) - 0.5) * vec2(dFdx(vUv.x), dFdy(vUv.y)) * 0.5;
    for (int i = 0; i < 32; i++) {
      vec2 m = p - 0.05 * velocityAt(p);
      p -= 0.1 * velocityAt(m);
    }
    p.y = clamp(p.y, 0.0, 1.0);
    c.rg += 0.25 * vec2(p.y, texture(uNoise, p * vec2(uNoiseScale, uDetail)).g);
  }
  for (int i = 0; i < uStormCount; i++) {
    vec4 s = storm(i);
    float radius = abs(s.z);
    if (radius < 1e-3) continue;
    // Mostly the settled oval, plus the streamers wound off its edge.
    float r = min(length(offsetFrom(vUv, s.xy, uDomain) / OVAL), 1.25 * length(offsetFrom(p, s.xy, uDomain) / OVAL)) / radius;
    float cover = 1.0 - smoothstep(0.55, 1.05, r);
    float red = uStormTraits[i].w;
    c.b = max(c.b, cover * red);
    c.a = max(c.a, cover * (1.0 - red));
  }
  fragColor = c;
}`;

const DISPLAY = `${HEADER}
uniform sampler2D uClouds;
uniform sampler2D uPalette;
uniform vec2 uDomain;
uniform float uSpan;
uniform int uTaps;
uniform float uRelief;
uniform vec3 uStormColor;
uniform vec3 uCloudColor;
uniform vec4 uRing[${STIR_SLOTS}];
uniform int uRingCount;
vec3 shade(vec4 c, float level) {
  vec3 color = textureLod(uPalette, vec2(c.r + 0.022 * c.g, 0.5), level).rgb;
  float white = clamp(c.a, 0.0, 1.0);
  float red = clamp(c.b, 0.0, 1.0);
  color = mix(color, uCloudColor, 0.85 * smoothstep(0.05, 0.9, white));
  // A storm fades outwards through a dark rim and a pale collar.
  color = mix(color, uCloudColor, 0.5 * smoothstep(0.03, 0.2, red));
  color = mix(color, uStormColor * mix(0.62, 1.0, smoothstep(0.4, 0.9, red)), 0.94 * smoothstep(0.2, 0.5, red));
  return color * (1.0 + (0.16 + 0.2 * red) * c.g);
}
float height(vec3 color, vec4 c) {
  return dot(color, vec3(0.30, 0.55, 0.15)) + 0.10 * c.g + 0.10 * c.b;
}
vec3 cloudColor(vec2 p) {
  vec2 dx = vec2(uSpan / uDomain.x, 0.0);
  vec2 dy = vec2(0.0, uSpan);
  vec4 c = textureLod(uClouds, p, 0.0);
  vec4 e = textureLod(uClouds, p + dx, 0.0);
  vec4 w = textureLod(uClouds, p - dx, 0.0);
  vec4 n = textureLod(uClouds, p + dy, 0.0);
  vec4 s = textureLod(uClouds, p - dy, 0.0);
  // In a thin filament the latitude jumps whole stripes from texel to texel.
  // Reading the palette as wide as that jump keeps the filament from beading.
  vec4 jump = abs(vec4(e.r, w.r, n.r, s.r) - c.r);
  float width = max(max(jump.x, jump.y), max(jump.z, jump.w));
  float level = log2(max(${PALETTE_SIZE}.0 * width, 1.0));
  vec3 ce = shade(e, level);
  vec3 cw = shade(w, level);
  vec3 cn = shade(n, level);
  vec3 cs = shade(s, level);
  // The neighbours also soften the colour, or steep filaments would bead.
  vec3 color = 0.28 * shade(c, level) + 0.18 * (ce + cw + cn + cs);
  // Lit from the upper left, treating bright cloud as high cloud.
  vec2 slope = vec2(height(ce, e) - height(cw, w), height(cn, n) - height(cs, s)) / (2.0 * uSpan);
  float light = dot(slope, vec2(0.6, -0.8)) * uRelief / (1.0 + 400.0 * width * width);
  return color * (1.0 + 0.6 * light / (1.0 + abs(light)));
}
void main() {
  // A canvas with fewer pixels than the cloud map has texels would skip parts
  // of the filaments and turn them into dots, so average a grid of samples.
  // Most filaments run along the jets, so it can be coarser that way.
  ivec2 taps = ivec2(uTaps / 2 + 1, uTaps);
  vec2 pixel = vec2(dFdx(vUv.x), dFdy(vUv.y));
  vec3 color = vec3(0.0);
  for (int j = 0; j < taps.y; j++) for (int i = 0; i < taps.x; i++) {
    color += cloudColor(vUv + ((vec2(i, j) + 0.5) / vec2(taps) - 0.5) * pixel);
  }
  color /= float(taps.x * taps.y);
  // Limb darkening towards the poles, and a trace of it at the sides.
  float limb = 1.0 - 0.55 * pow(abs(2.0 * vUv.y - 1.0), 3.0) - 0.16 * pow(abs(2.0 * vUv.x - 1.0), 4.0);
  color *= limb;
  // A bright rim answers each touch and fades.
  for (int i = 0; i < uRingCount; i++) {
    vec2 d = vUv - uRing[i].xy;
    d.x -= round(d.x);
    float off = (length(d * uDomain / OVAL) - uRing[i].z) / 0.006;
    color += uRing[i].w * exp(-off * off) * (1.0 - color);
  }
  fragColor = vec4(color, 1.0);
}`;

// Belts are the westward jets, zones the eastward ones. Colours are sRGB.
const PLANETS = {
  jupiter: {
    zones: [[240, 226, 200], [246, 236, 216], [226, 200, 164]],
    belts: [[156, 84, 48], [186, 112, 66], [126, 74, 52]],
    pole: [92, 100, 116], fine: 0.6, storm: [204, 74, 36], cloud: [255, 250, 240],
  },
  saturn: {
    zones: [[246, 226, 170], [238, 210, 146], [250, 236, 194]],
    belts: [[178, 126, 66], [154, 112, 70], [196, 148, 82]],
    pole: [106, 124, 118], fine: 0.5, storm: [142, 84, 44], cloud: [255, 252, 236],
  },
  neptune: {
    zones: [[70, 150, 232], [96, 184, 240], [52, 122, 220]],
    belts: [[24, 60, 164], [32, 82, 190], [20, 44, 132]],
    pole: [16, 32, 92], fine: 0.6, storm: [26, 38, 116], cloud: [236, 248, 255],
  },
  twotone: {
    zones: [[242, 182, 56]], belts: [[14, 92, 134]],
    pole: [12, 60, 96], fine: 0.1, storm: [214, 62, 74], cloud: [252, 246, 228],
  },
};

// Small deterministic generator so a reset replays the same opening.
function createRandom(seed) {
  let state = seed >>> 0;
  return () => {
    state = (state + 0x6d2b79f5) >>> 0;
    let t = Math.imul(state ^ (state >>> 15), 1 | state);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

const smooth = (t) => t * t * (3 - 2 * t);

function jetProfile(y, wind, jets) {
  return wind * Math.tanh(1.1 * Math.cos(Math.PI * jets * (y - 0.5))) * 1.25 * mix(1, 0.65, Math.abs(2 * y - 1));
}

// Tiling value noise. r, b: gusts, the curl of one smooth octave. g: several
// octaves, for cloud structure.
function buildNoise(size) {
  const random = createRandom(11);
  const layer = (period) => {
    const lattice = Float32Array.from({ length: period * period }, () => random() * 2 - 1);
    return (i, j) => {
      const x = (i / size) * period;
      const y = (j / size) * period;
      const x0 = Math.floor(x);
      const y0 = Math.floor(y);
      const at = (a, b) => lattice[(b % period) * period + (a % period)];
      const fx = smooth(x - x0);
      return mix(mix(at(x0, y0), at(x0 + 1, y0), fx), mix(at(x0, y0 + 1), at(x0 + 1, y0 + 1), fx), smooth(y - y0));
    };
  };
  const gust = layer(12);
  const octaves = [[layer(8), 0.7], [layer(20), 0.7], [layer(48), 0.55], [layer(96), 0.4]];
  const data = new Float32Array(size * size * 4);
  for (let j = 0; j < size; j += 1) {
    for (let i = 0; i < size; i += 1) {
      const index = (j * size + i) * 4;
      const wrapped = (k) => (k + size) % size;
      data[index] = (gust(i, wrapped(j + 1)) - gust(i, wrapped(j - 1))) * size * 0.5;
      data[index + 2] = (gust(wrapped(i - 1), j) - gust(wrapped(i + 1), j)) * size * 0.5;
      for (const [octave, weight] of octaves) data[index + 1] += octave(i, j) * weight;
    }
  }
  return data;
}

// The flow solver with the atmosphere's forcing in place of its own.
class AtmosphereSolver extends FlowSolver {
  constructor(glx, options, forcing) {
    super(glx, options);
    this.forcing = forcing;
    this.forced = false;
    this.programs.atmosphere = glx.program(ATMOSPHERE);
  }

  // The solver asks for forces in both halves of a step. They vary slowly, so
  // the whole step's worth goes in with the first half and saves a pass.
  applyForces(half) {
    this.forced = !this.forced;
    if (!this.forced) return;
    this.glx.draw(this.programs.atmosphere, {
      ...this.common, ...this.forcing(), uVelocity: this.velocity, uSolid: this.solid, uDt: 2 * half,
    }, this.velocity.write);
    this.velocity.swap();
  }
}

class StormBands {
  constructor(env) {
    this.env = env;
    this.glx = env.glx;
    const { glx } = this;
    this.programs = {
      zonal: glx.program(ZONAL),
      track: glx.program(TRACK),
      clouds: glx.program(CLOUDS),
      seedWind: glx.program(SEED_WIND),
      seedClouds: glx.program(SEED_CLOUDS),
      display: glx.program(DISPLAY),
    };
    this.noise = glx.texture(256, 256, { format: "rgba16f", wrapS: "repeat", wrapT: "repeat", data: buildNoise(256) });
    this.palette = glx.texture(PALETTE_SIZE, 1, { format: "rgba8" });
    const { gl } = glx;
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MIN_FILTER, gl.LINEAR_MIPMAP_LINEAR);
    this.storms = glx.double(STORM_SLOTS, 1, { format: "rgba32f", filter: "nearest" });
    this.pointers = new Map();
    this.build(env, null);
    this.paintPalette();
    this.seed();
  }

  get params() {
    return this.env.params;
  }

  get wind() {
    return this.params.wind / 100;
  }

  // Top wind speed in a storm of radius 0.1.
  get swirl() {
    return 0.14 + 0.75 * this.wind;
  }

  // Slots the shaders need to look at; the rest are known to be empty.
  get stormCount() {
    return this.slots.reduce((count, slot, k) => (slot.radius !== 0 ? k + 1 : count), 0);
  }

  // Vertical repeats of the cloud noise; the coarse grid cannot hold two.
  get detail() {
    return this.solver.dyeHeight < 400 ? 1 : 2;
  }

  get width() {
    return this.solver.nx / this.solver.ny;
  }

  build(env, previous) {
    const { nx, ny } = flowGridFor(env.tier.flowGrid, env.aspect);
    this.solver = new AtmosphereSolver(env.glx, {
      nx,
      ny,
      dyeScale: env.tier.dyeScale,
      wrapX: true,
      pressureCycles: env.tier.pressureCycles,
      // The band relaxation adds steps smaller than a half float can hold.
      dyeFormat: "rgba32f",
    }, () => this.forcing());
    this.glx.dispose(this.zonal);
    this.zonal = this.glx.target(1, ny, { format: this.glx.floatLinear ? "rg32f" : "rg16f" });
    if (previous) {
      this.solver.copyFrom(previous);
      previous.dispose();
    }
  }

  resize(env) {
    const before = this.env.aspect;
    this.env = env;
    const { nx, ny } = flowGridFor(env.tier.flowGrid, env.aspect);
    const { solver } = this;
    if (nx !== solver.nx || ny !== solver.ny || env.tier.dyeScale !== solver.dyeScale || env.tier.pressureCycles !== solver.pressureCycles) {
      this.build(env, solver);
      // A rotated phone would stretch the old picture beyond recognition.
      if (Math.max(before / env.aspect, env.aspect / before) > 1.5) this.seed();
    }
    return true;
  }

  // Uniforms shared by the force and cloud passes.
  forcing() {
    const p = this.params;
    return {
      uZonal: this.zonal,
      uNoise: this.noise,
      uStorms: this.storms,
      uStormCount: this.stormCount,
      uStormTraits: this.stormTraits,
      uTime: this.time,
      uWind: this.wind,
      uJets: p.jets,
      // Briefly firmer after a slider moves, so the change shows at once.
      uJetRate: this.settle > 0 ? 2.5 : 0.7,
      uEddyDrag: 0.4,
      uBeta: p.rotation,
      uTurbulence: 0.004 * (this.wind / 0.22) ** 2 * (p.turbulence / 50) ** 1.3,
      uNoiseScale: Math.max(1, Math.round(this.width * 0.6)),
      uSwirl: this.swirl,
      uStirPath: this.stirPath,
      uStirWind: this.stirWind,
      uStirCount: this.stirCount,
      uPuff: this.puffs,
      uPuffCount: this.puffCount,
    };
  }

  // Latitude of the k-th shear zone counted from the south.
  shearZone(k) {
    const jets = this.params.jets;
    const first = Math.ceil(jets * -0.5 - 0.5 + 1e-6);
    return 0.5 + (first + k + 0.5) / jets;
  }

  shearZones() {
    const zones = [];
    for (let k = 0; k <= this.params.jets; k += 1) {
      const y = this.shearZone(k);
      if (y > 0.1 && y < 0.9) zones.push(y);
    }
    return zones;
  }

  // Zones whose favoured storms are anticyclones. Rotation makes those drift
  // towards the equator, away from the edges of the map (as Jupiter's ovals).
  calmZones() {
    const zones = this.shearZones();
    const calm = zones.filter((y) => this.favouredSpin(y) * (y - 0.5) < 0);
    return calm.length > 0 ? calm : zones;
  }

  // A vortex survives when it turns the same way as the shear around it.
  favouredSpin(y) {
    const { wind } = this;
    const jets = this.params.jets;
    return jetProfile(y + 0.01, wind, jets) > jetProfile(y - 0.01, wind, jets) ? -1 : 1;
  }

  seed() {
    const { glx, solver, programs } = this;
    const random = createRandom(23);
    this.random = random;
    this.time = 0;
    this.steps = 0;
    this.settle = 0;
    this.spinPhase = 0;
    this.cloudTime = 0;
    this.residual = null;
    this.pointers.clear();
    this.rings = [];
    this.clearStir();
    this.slots = Array.from({ length: STORM_SLOTS }, () => ({ radius: 0, born: 0, red: 0 }));
    this.stormTraits = new Float32Array(STORM_SLOTS * 4);
    solver.clear();
    solver.clearTargets(this.storms.read, this.storms.write);

    const zones = this.shearZones();
    const vortices = new Float32Array(SEED_VORTICES * 4);
    let count = 0;
    const addVortex = (x, y, radius, speed) => {
      if (count < SEED_VORTICES) vortices.set([x, y, radius, speed * this.favouredSpin(y)], count++ * 4);
    };
    const { swirl } = this;
    const calm = this.calmZones();
    const great = calm[0];
    const ovals = calm[calm.length - 1];
    const greatRadius = Math.min(0.09, this.width * 0.17);
    this.spawn(0.62, great, greatRadius, { red: 1, age: 6 });
    addVortex(0.62, great, greatRadius, swirl);
    this.spawn(0.28, ovals, 0.045, { age: 6 });
    addVortex(0.28, ovals, 0.045, swirl * 0.67);
    for (const y of zones) {
      const row = Math.max(1, Math.round(this.width * 3 + random()));
      const phase = random();
      for (let i = 0; i < row; i += 1) {
        const x = (phase + (i + 0.35 * (random() - 0.5)) / row) % 1;
        const gap = Math.abs(x - 0.62);
        if (y === great && Math.min(gap, 1 - gap) * this.width < 0.26) continue;
        addVortex(x, y + 0.03 * (random() - 0.5), 0.03 + 0.03 * random(), this.wind * (0.35 + 0.4 * random()));
      }
    }
    glx.draw(programs.seedWind, { ...solver.common, uVortex: vortices, uCount: count, uWind: this.wind, uJets: this.params.jets }, solver.velocity.read);
    solver.project();
    glx.draw(programs.seedClouds, {
      ...solver.common, uVelocity: solver.velocity, uNoise: this.noise, uStorms: this.storms, uStormCount: this.stormCount, uStormTraits: this.stormTraits, uNoiseScale: this.forcing().uNoiseScale, uDetail: this.detail,
    }, solver.dye.read);
    // The cloud pass clears what the averaging left at the texel scale.
    for (let k = 0; k < 8; k += 1) this.renewClouds(1 / 60);
  }

  // Colour against latitude of origin: jet-wide bands plus fine striping.
  paintPalette() {
    const planet = PLANETS[this.params.planet] || PLANETS.jupiter;
    const { jets } = this.params;
    const random = createRandom(5);
    const stripes = [9, 23, 57].map((n) => Float32Array.from({ length: n + 2 }, () => random() * 2 - 1));
    const stripe = (y) => stripes.reduce((sum, values) => {
      const t = y * (values.length - 2);
      const i = Math.floor(t);
      return sum + mix(values[i], values[i + 1], smooth(t - i));
    }, 0) / 1.8;
    const pixels = new Uint8Array(PALETTE_SIZE * 4);
    for (let i = 0; i < PALETTE_SIZE; i += 1) {
      const y = (i + 0.5) / PALETTE_SIZE;
      const phase = jets * (y - 0.5);
      const band = Math.round(phase);
      const zone = 0.5 + 0.5 * Math.tanh(3.2 * Math.cos(Math.PI * phase));
      const pick = (list, k) => list[((k % list.length) + list.length) % list.length];
      const zoneColor = pick(planet.zones, Math.round(phase / 2));
      const beltColor = pick(planet.belts, Math.floor(band / 2));
      const line = clamp(stripe(y) * planet.fine, -0.5, 0.5);
      const mixed = clamp(zone + (zone > 0.5 ? Math.min(line, 0) : Math.max(line, 0)) * 1.3, 0, 1);
      const pole = smooth(clamp((Math.abs(2 * y - 1) - 0.76) / 0.24, 0, 1)) * 0.65;
      for (let c = 0; c < 3; c += 1) {
        const value = mix(mix(beltColor[c], zoneColor[c], mixed), planet.pole[c], pole);
        pixels[i * 4 + c] = clamp(value * (1 + 0.25 * line), 0, 255);
      }
      pixels[i * 4 + 3] = 255;
    }
    this.glx.upload(this.palette, PALETTE_SIZE, 1, "rgba8", pixels);
    this.glx.gl.generateMipmap(this.glx.gl.TEXTURE_2D);
  }

  // --- storms

  writeStorm(slot, x, y, radius, age) {
    const { gl } = this.glx;
    gl.bindTexture(gl.TEXTURE_2D, this.storms.read.texture);
    gl.texSubImage2D(gl.TEXTURE_2D, 0, slot, 0, 1, 1, gl.RGBA, gl.FLOAT, new Float32Array([x - Math.floor(x), y, radius, age]));
  }

  // Takes a free slot, or else the oldest white storm's; that vortex then runs
  // free. A red storm goes only when there is no white one left to take.
  spawn(x, y, radius, { red = 0, age = 0 } = {}) {
    let index = this.slots.findIndex((slot) => slot.radius === 0);
    if (index < 0) {
      const held = new Set([...this.pointers.values()].map((pointer) => pointer.slot));
      const rank = (slot) => (slot.red > 0.5 ? 1e9 : 0) + slot.born;
      this.slots.forEach((slot, k) => {
        if (!held.has(k) && (index < 0 || rank(slot) < rank(this.slots[index]))) index = k;
      });
    }
    if (index < 0) return -1;
    const centre = clamp(y, radius, 1 - radius);
    this.slots[index] = { radius: radius * this.favouredSpin(centre), born: this.time, red };
    this.stormTraits.set([0, 0, 0, red], index * 4);
    this.writeStorm(index, x, centre, this.slots[index].radius, age);
    return index;
  }

  // Reads the storm texels back and frees the slots that have finished.
  syncStorms() {
    const state = this.glx.readPixels(this.storms.read);
    return this.slots.map((slot, k) => {
      const [x, y, signed, age] = state.subarray(k * 4, k * 4 + 4);
      slot.radius = signed;
      return { slot: k, x, y, radius: Math.abs(signed), age };
    });
  }

  // A great red storm in its prime, if there is one. A fading storm no longer
  // counts, so its successor overlaps it.
  greatStorm() {
    return this.syncStorms().find(({ slot, radius, age }) => radius > 0 && this.slots[slot].red > 0.5 && age < 0.75 * (45 + 600 * radius));
  }

  // Now and then, makes sure there is at least one great storm in the sky.
  checkStorms() {
    if (!this.greatStorm() && this.pointers.size === 0) {
      const zones = this.calmZones();
      this.spawn(this.random(), zones[Math.floor(this.random() * zones.length)], Math.min(0.1, this.width * 0.17), { red: 1 });
    }
  }

  // --- pointer

  clearStir() {
    this.stirCount = 0;
    this.stirPath = new Float32Array(STIR_SLOTS * 4);
    this.stirWind = new Float32Array(STIR_SLOTS * 4);
    this.puffCount = 0;
    this.puffs = new Float32Array(STIR_SLOTS * 4);
  }

  get tapRadius() {
    return Math.min(TAP_RADIUS, this.width * 0.16);
  }

  // From a storm's centre to a point, the short way round the planet.
  distance(storm, x, y) {
    const dx = storm.x - x;
    return Math.hypot((dx - Math.round(dx)) * this.width, storm.y - y);
  }

  // The storm whose core is under a point, if no other finger has it.
  stormAt(x, y) {
    const held = new Set([...this.pointers.values()].map((pointer) => pointer.slot));
    let best = null;
    for (const storm of this.syncStorms()) {
      if (storm.radius === 0 || held.has(storm.slot)) continue;
      const distance = this.distance(storm, x, y) / storm.radius;
      if (distance < 1 && distance < (best?.distance ?? 1)) best = { ...storm, distance };
    }
    return best;
  }

  pointerDown(p) {
    const pointer = { x: p.x, y: p.y, fromX: p.x, fromY: p.y, startX: p.x, startY: p.y, held: 0, moved: false, released: false, slot: -1 };
    const storm = this.stormAt(p.x, p.y);
    if (storm) this.grab(pointer, storm.slot, storm);
    this.pointers.set(p.id, pointer);
    this.rings.push({ pointer, x: p.x, y: p.y, radius: storm ? storm.radius : this.tapRadius, age: 0 });
    if (this.rings.length > STIR_SLOTS) this.rings.shift();
  }

  pointerMove(p) {
    const pointer = this.pointers.get(p.id);
    if (!pointer) return;
    pointer.x = p.x;
    pointer.y = p.y;
    if (pointer.slot < 0 && Math.hypot((p.x - pointer.startX) * this.width, p.y - pointer.startY) > 0.012) pointer.moved = true;
  }

  pointerUp(p) {
    const pointer = this.pointers.get(p.id);
    if (!pointer) return;
    if (pointer.slot >= 0) {
      this.stormTraits.fill(0, pointer.slot * 4, pointer.slot * 4 + 3);
      this.slots[pointer.slot].born = this.time;
    } else if (!pointer.moved) this.spawn(pointer.x, pointer.y, this.tapRadius);
    // A quick flick may still hold travel that no tick has seen.
    pointer.released = true;
    if (!pointer.moved) this.pointers.delete(p.id);
  }

  // From here on the storm in `slot` follows this pointer. Handling a storm
  // makes it the newest, so it is the last of its colour to be recycled.
  grab(pointer, slot, { x, y, radius }) {
    this.slots[slot].born = this.time;
    Object.assign(pointer, { slot, stormX: x, stormY: y, radius, spin: Math.sign(this.slots[slot].radius) });
  }

  // Moves a held storm after the finger, and grows it while the finger rests.
  carry(pointer, dt) {
    const slot = this.slots[pointer.slot];
    const toX = pointer.x - pointer.stormX;
    const dx = (toX - Math.round(toX)) * this.width;
    const dy = clamp(pointer.y, pointer.radius, 1 - pointer.radius) - pointer.stormY;
    // A little lag and a speed limit, or the air cannot keep up with it.
    const follow = Math.min(1 - Math.exp(-14 * dt), (1.4 * dt) / Math.max(Math.hypot(dx, dy), 1e-6));
    const speed = (Math.hypot(dx, dy) * follow) / dt;
    pointer.stormX += (dx * follow) / this.width;
    pointer.stormY += dy * follow;
    const largest = Math.min(MAX_RADIUS, this.width * 0.22);
    pointer.radius = Math.max(pointer.radius, Math.min(largest, pointer.radius + (0.04 * dt) / (1 + (speed / 0.1) ** 2)));
    slot.radius = pointer.spin * pointer.radius;
    // White ovals turn red as they reach the size of a great storm.
    slot.red = Math.max(slot.red, clamp((pointer.radius / this.tapRadius - 1.1) / 0.2, 0, 1));
    this.stormTraits.set([(dx * follow) / dt, (dy * follow) / dt, 1, slot.red], pointer.slot * 4);
    this.writeStorm(pointer.slot, pointer.stormX, pointer.stormY, slot.radius, 0.1);
  }

  gatherPointers(dt) {
    this.stirCount = 0;
    this.puffCount = 0;
    this.rings = this.rings.filter((ring) => (ring.age += dt) < RING_SECONDS);
    for (const [id, pointer] of this.pointers) {
      pointer.held += dt;
      // Half the way per tick. A slow screen reports the pointer once in several
      // ticks, which would otherwise make one hard shove of an even movement.
      const share = pointer.released ? 1 : 0.5;
      const x = pointer.fromX + (pointer.x - pointer.fromX) * share;
      const y = pointer.fromY + (pointer.y - pointer.fromY) * share;
      if (!pointer.moved) {
        // Holding still makes a storm; once started it follows the finger.
        if (pointer.slot < 0 && pointer.held > HOLD_DELAY) {
          const slot = this.spawn(pointer.x, pointer.y, this.tapRadius);
          if (slot >= 0) this.grab(pointer, slot, { x: pointer.x, y: pointer.y, radius: this.tapRadius });
        }
        if (pointer.slot >= 0) {
          this.carry(pointer, dt);
        } else if (this.puffCount < STIR_SLOTS) {
          this.puffs.set([pointer.x, pointer.y, this.tapRadius * Math.min(1, 0.4 + pointer.held / 0.08), 0], this.puffCount * 4);
          this.puffCount += 1;
        }
      } else if (this.stirCount < STIR_SLOTS) {
        const dx = (x - pointer.fromX) * this.width;
        const dy = y - pointer.fromY;
        const speed = Math.hypot(dx, dy) / dt;
        if (speed > 0.02) {
          const scale = Math.min(1, 1.8 / speed) / dt;
          this.stirPath.set([pointer.fromX, pointer.fromY, x, y], this.stirCount * 4);
          this.stirWind.set([dx * scale, dy * scale, 0, 0], this.stirCount * 4);
          this.stirCount += 1;
        }
      }
      pointer.fromX = x;
      pointer.fromY = y;
      if (pointer.released) this.pointers.delete(id);
    }
  }

  renewClouds(dt) {
    const { solver } = this;
    this.glx.draw(this.programs.clouds, {
      ...solver.common, ...this.forcing(), uClouds: solver.dye, uDt: dt, uSpinPhase: this.spinPhase, uDetail: this.detail, uBandRate: this.settle > 0 ? 0.4 : 0.12,
    }, solver.dye.write);
    solver.dye.swap();
  }

  // --- scene contract

  step(dt) {
    const { glx, programs, solver } = this;
    this.time += dt;
    this.steps += 1;
    // Twice the angle a middling storm turns through, for its two streaks.
    this.spinPhase = (this.spinPhase + 26 * this.swirl * dt) % (2 * Math.PI);
    this.settle = Math.max(0, this.settle - dt);
    this.gatherPointers(dt);
    glx.draw(programs.zonal, { uVelocity: solver.velocity }, this.zonal);
    solver.step(dt);
    glx.draw(programs.track, { ...solver.common, uVelocity: solver.velocity, uStorms: this.storms, uStormCount: this.stormCount, uStormTraits: this.stormTraits, uDt: dt, uSwirl: this.swirl }, this.storms.write);
    this.storms.swap();
    // Clouds change slowly: every fourth tick is enough unless a finger is busy.
    this.cloudTime += dt;
    const painting = this.stirCount + this.puffCount > 0;
    if (painting || this.steps % (this.pointers.size > 0 ? 2 : 4) === 0) {
      this.renewClouds(this.cloudTime);
      this.cloudTime = 0;
    }
    if (this.steps % 90 === 0) {
      this.checkStorms();
      this.residual = solver.divergenceResidual();
    }
  }

  // Cloud samples up one screen pixel: one, unless the canvas is small and has
  // clearly fewer pixels than the cloud map has texels, as on a phone.
  get cloudTaps() {
    const { solver, env } = this;
    const { height } = env.canvas;
    return height < 0.85 * Math.min(solver.dyeHeight, 800) ? Math.min(1 + Math.round(solver.dyeHeight / height), 4) : 1;
  }

  render() {
    const { solver, cloudTaps } = this;
    const planet = PLANETS[this.params.planet] || PLANETS.jupiter;
    const rings = new Float32Array(STIR_SLOTS * 4);
    this.rings.forEach(({ pointer, x, y, radius, age }, k) => {
      const grabbed = pointer.slot >= 0;
      const life = age / RING_SECONDS;
      // Age 0 means paused: nothing would fade it.
      rings.set([grabbed ? pointer.stormX : x, grabbed ? pointer.stormY : y, radius * (0.8 + 0.45 * life), age > 0 ? 0.9 * (1 - life) ** 1.5 : 0], k * 4);
    });
    this.glx.draw(this.programs.display, {
      uClouds: solver.dye,
      uPalette: this.palette,
      uDomain: solver.common.uDomain,
      // Wide enough to cover a sample's share of a screen pixel.
      uSpan: Math.max(1.1 / Math.min(solver.dyeHeight, 800), 0.6 / (cloudTaps * this.env.canvas.height)),
      uTaps: cloudTaps,
      uRelief: 0.05 * (this.params.relief / 50) ** 2.4,
      uStormColor: planet.storm.map((c) => c / 255),
      uCloudColor: planet.cloud.map((c) => c / 255),
      uRing: rings,
      uRingCount: this.rings.length,
    }, null);
  }

  setParam(id) {
    if (id === "planet" || id === "jets") this.paintPalette();
    if (id === "wind" || id === "jets") this.settle = 2.5;
  }

  action(id) {
    if (id === "burst") this.burst();
  }

  // A string of white ovals, like the "string of pearls" in Jupiter's south,
  // across the equator from the great storm. That one is added if missing.
  burst() {
    const zones = this.calmZones();
    const great = this.greatStorm();
    const start = this.random();
    const home = great ? great.y : zones[Math.floor(this.random() * zones.length)];
    if (!great) this.spawn(start, home, Math.min(0.11, this.width * 0.2), { red: 1 });
    const row = zones.reduce((best, y) => (Math.abs(y - home) > Math.abs(best - home) ? y : best));
    const pearls = clamp(Math.round(this.width * 4.5), 2, 6);
    const reds = this.syncStorms().filter(({ slot, radius }) => radius > 0 && this.slots[slot].red > 0.5);
    for (let i = 0; i < pearls; i += 1) {
      const x = start + (i + 0.5) / pearls;
      // The player may have left a red storm on this side too: go round it.
      if (reds.every((red) => this.distance(red, x, row) > red.radius + 0.06)) this.spawn(x, row, 0.05);
    }
  }

  reset() {
    this.seed();
  }

  readouts() {
    const { solver } = this;
    const rows = [
      ["Wind grid", `${solver.nx} × ${solver.ny}`],
      ["Cloud grid", `${solver.dyeWidth} × ${solver.dyeHeight}`],
      ["Storms tracked", `${this.slots.filter((slot) => slot.radius !== 0).length} of ${STORM_SLOTS}`],
      ["Pressure solve", `multigrid, ${solver.pressureCycles * 2} V-cycles/step`],
    ];
    if (this.residual) rows.push(["Divergence left", `${(this.residual.relative * 100).toFixed(2)} % of speed`]);
    return rows;
  }

  dispose() {
    this.solver.dispose();
    this.glx.dispose(this.noise, this.palette, this.storms, this.zonal, ...Object.values(this.programs));
  }
}

export const shearScene = {
  id: "shear",
  title: "Storm Bands",
  method: "Navier–Stokes · forced zonal jets",
  accent: "#e8a06a",
  summary: "Jet streams on a gas giant shear their clouds into endless storms.",
  hint: "Drag to stir, hold to grow a storm, or grab one",
  about: {
    what: "A strip of cloud tops on a gas giant. Jet streams blow east and west in alternate bands. Where neighbouring jets slide past each other the flow is unstable, so ripples grow, roll up into billows, and merge into larger vortices. The map wraps left to right. Drag to pull clouds along, tap for a white oval, or hold still to grow a red storm. Press on a storm to grab it and carry it off. Each storm spins the way the wind shear around it favours.",
    how: "An incompressible Navier–Stokes solver on a flat map, using Kelvin–Helmholtz instability for the billows and a Coriolis force that varies with latitude (the beta effect) for rotation. A real planet feeds its jets from below; here a relaxation term pulls the average wind at each latitude back to a set profile, and weak random gusts keep disturbing it. Some parts are artistic: clouds slowly return to the colour of their latitude, tracked storms are kept oval, spinning and near their band for one to two minutes, fresh cloud is fed to them in spiral arms, and the relief is drawn from cloud brightness. Speeds and sizes are not to scale.",
    where: "Banded jets and long-lived ovals such as the Great Red Spot are seen on Jupiter and Saturn. The same shear instability makes billow clouds on Earth and mixes layers in the ocean, and similar forced-jet models are used to study planetary atmospheres.",
  },
  controls: [
    { id: "burst", type: "action", label: "Launch storms", primary: true },
    { id: "planet", type: "select", label: "Planet", value: "jupiter", options: [["jupiter", "Jupiter"], ["saturn", "Saturn"], ["neptune", "Neptune"], ["twotone", "Two-tone"]] },
    { id: "wind", type: "range", label: "Wind speed", min: 8, max: 32, value: 22, format: (v) => (v / 100).toFixed(2) },
    { id: "jets", type: "range", label: "Jet streams", min: 3, max: 8, value: 5 },
    { id: "rotation", type: "range", label: "Planet rotation", min: 0, max: 60, value: 25 },
    { id: "turbulence", type: "range", label: "Turbulence", min: 0, max: 100, value: 50, format: (v) => `${v}%` },
    { id: "relief", type: "range", label: "Cloud relief", min: 0, max: 100, value: 50, format: (v) => `${v}%` },
  ],
  create: (env) => new StormBands(env),
};
