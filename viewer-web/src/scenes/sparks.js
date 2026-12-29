// Sparks: a large ring buffer of burning particles carried by the
// Navier-Stokes solver. The particles are the picture; the fluid is only seen
// through how it bends them, plus a little smoke lit by their glow.

import { FlowSolver, VELOCITY_GLSL, flowGridFor } from "../flow-solver.js";
import { clamp, createRandom, mix, runOpening } from "../gl.js";
import { forTier } from "../quality.js";

const MAX_EMITTERS = 12;
const GRAVITY = 0.55;
const WARM_UP_TICKS = 40;

// Firework kinds, in the order in which they take turns.
const CRACKLE_STARS = 0;
const RING_SHELL = 1;
const PALM = 2;
const WILLOW = 3;
const PEONY = 4;
const KINDS = 5;

// Emitter shapes.
const SPRAY = 0; // every direction, mixed speeds (a sparkler)
const SHELL = 1; // a sphere seen from the side (a firework)
const RING = 2; // a tilted circle
const CONE = 3; // a jet about one direction
const FILL = 4; // embers already drifting anywhere in the frame
const STARS = 5; // clusters that fly as one star each, then burst
const STRANDS = 6; // thin arms, heavier toward the tip, so that they droop
const BED = 7; // embers lifted off the coals along the floor

// First firework tint in the colour table, after the six ordinary colours.
const TINT = 6;

const HASH = `
uvec3 pcg3(uvec3 v) {
  v = v * 1664525u + 1013904223u;
  v.x += v.y * v.z; v.y += v.z * v.x; v.z += v.x * v.y;
  v ^= v >> 16u;
  v.x += v.y * v.z; v.y += v.z * v.x; v.z += v.x * v.y;
  return v;
}
vec3 random3(int a, int b, int c) {
  return vec3(pcg3(uvec3(a, b, c)) >> 8u) / 16777216.0;
}
// The point in its life (0 to 1) at which a spark crackles; > 1 means never.
float cracklePoint(int index, float chance) {
  vec3 r = random3(index, 71, 5);
  return r.x < chance ? 0.45 + 0.35 * r.y : 2.0;
}
// Sparks of a crackle star carry a chance above 0.8, which encodes the age in
// seconds at which the whole star bursts. Most then also crackle one by one.
float burstAge(float chance) {
  return chance > 0.8 ? 0.4 + 1.6 * (chance - 0.8) : 1e3;
}
`;

// Particle state: texture 0 = position, velocity (domain units);
// texture 1 = age, life, drag-time scale (negative: fades in), and colour
// index + 16 * brightness level + crackle chance packed into one number.
const UPDATE = `#version 300 es
precision highp float;
precision highp int;
precision highp sampler2D;
layout(location = 0) out vec4 outMotion;
layout(location = 1) out vec4 outLife;
uniform sampler2D uMotion;
uniform sampler2D uLife;
uniform int uRow;
uniform int uCount;
uniform int uHead;
uniform int uEmitted;
uniform int uTick;
uniform float uDt;
uniform float uTau;
uniform float uGravity;
uniform vec4 uSegment[${MAX_EMITTERS}];
uniform vec4 uLaunch[${MAX_EMITTERS}];
uniform vec4 uShape[${MAX_EMITTERS}];
uniform vec4 uLook[${MAX_EMITTERS}];
${VELOCITY_GLSL}
${HASH}
void spawn(int index, int offset) {
  int k = 0;
  for (int i = 0; i < ${MAX_EMITTERS - 1}; i++) {
    if (float(offset) >= uLook[i].x) k = i + 1;
  }
  vec4 segment = uSegment[k];
  vec4 launch = uLaunch[k];
  vec4 shape = uShape[k];
  vec4 look = uLook[k];
  vec3 a = random3(index, uTick, 1);
  vec3 b = random3(index, uTick, 2);
  int mode = int(launch.w + 0.5);
  float phi = a.x * 6.2831853;
  vec2 around = vec2(cos(phi), sin(phi));
  vec2 position = mix(segment.xy, segment.zw, a.y);
  vec2 velocity = launch.xy;
  float life = shape.z * (0.55 + 0.45 * b.x);
  float age = uDt * b.y;
  float weight = shape.w * (0.6 + 0.8 * a.y);
  float chance = min(look.z, 0.99);
  if (mode == ${SPRAY}) {
    velocity += around * launch.z * (0.08 + 0.92 * a.z * a.z);
  } else if (mode == ${SHELL}) {
    float z = a.z * 2.0 - 1.0;
    velocity += around * sqrt(1.0 - z * z) * launch.z * (1.0 + shape.y * (b.z - 0.5));
    // Nearly equal drag keeps the sphere a sphere.
    weight = shape.w * (0.9 + 0.2 * a.y);
  } else if (mode == ${RING}) {
    vec2 e = vec2(around.x, around.y * shape.y) * launch.z * (0.97 + 0.06 * b.z);
    velocity += vec2(e.x * cos(shape.x) - e.y * sin(shape.x), e.x * sin(shape.x) + e.y * cos(shape.x));
    // Unlit at first, so that the centre of the ring stays dark.
    weight = -shape.w * (0.96 + 0.08 * a.y);
  } else if (mode == ${CONE}) {
    float angle = shape.x + shape.y * (a.x + b.z - 1.0);
    velocity += vec2(cos(angle), sin(angle)) * launch.z * (0.55 + 0.45 * a.z);
  } else if (mode == ${STARS}) {
    float star = floor(a.x * shape.y);
    vec3 r = random3(int(star), uTick, 31);
    float angle = shape.x + (star + 0.7 * r.x) * 6.2831853 / shape.y;
    velocity += vec2(cos(angle), sin(angle)) * launch.z * (0.45 + 0.55 * sqrt(r.y)) + 0.03 * (vec2(a.y, a.z) - 0.5);
    weight = shape.w;
    chance = 0.81 + 0.18 * r.z;
    // Even at the shortest burn time a star must live to burst.
    life = max(life, burstAge(chance) + 0.17);
  } else if (mode == ${STRANDS}) {
    float strand = floor(a.x * shape.y);
    vec3 r = random3(int(strand), uTick, 32);
    float angle = shape.x + (strand + 0.8 * r.x) * 6.2831853 / shape.y;
    velocity += vec2(cos(angle), sin(angle)) * launch.z * (0.5 + 0.5 * sqrt(r.y)) + 0.02 * (vec2(a.y, a.z) - 0.5);
    weight = shape.w * (0.08 + 0.92 * b.z);
  } else if (mode == ${BED}) {
    position = vec2(a.x * uDomain.x, 0.012 + 0.02 * a.y);
    float draught = min(length(velocityAt(vec2(a.x, 0.05)) * uDomain), 1.4);
    velocity = vec2(0.3 * (a.z - 0.5), launch.z * (0.3 + b.z) * (0.3 + 1.6 * draught));
    age = 0.16 * life;
  } else {
    position = vec2(a.x * uDomain.x, a.y);
    velocity = velocityAt(a.xy) * uDomain;
    // Either already burning at every age, or a cool ember about to fade in.
    age = life * (shape.y > 0.5 ? b.y : 0.17);
  }
  outMotion = vec4(position + velocity * uDt * b.y, velocity);
  outLife = vec4(age, life, weight, look.y + 16.0 * look.w + chance);
  if (mode == ${FILL} && shape.y < 0.5) outLife.z = -outLife.z;
}
void main() {
  ivec2 texel = ivec2(gl_FragCoord.xy);
  int index = texel.y * uRow + texel.x;
  int offset = index - uHead;
  if (offset < 0) offset += uCount;
  if (offset < uEmitted) { spawn(index, offset); return; }

  vec4 motion = texelFetch(uMotion, texel, 0);
  vec4 life = texelFetch(uLife, texel, 0);
  float before = life.x / max(life.y, 1e-4);
  life.x += uDt;
  float q = life.x / max(life.y, 1e-4);
  // Written so that a NaN fails the test and the spark is dropped.
  bool sound = abs(motion.x) < 50.0 && abs(motion.y) < 50.0 && abs(motion.z) < 200.0 && abs(motion.w) < 200.0;
  if (!(q < 1.0) || !sound || motion.y > 1.3 || motion.x < -0.2 || motion.x > uDomain.x + 0.2) {
    outMotion = vec4(0.0);
    outLife = vec4(1.0, 0.0, 1.0, 0.0);
    return;
  }

  vec2 air = velocityAt(motion.xy / uDomain) * uDomain;
  if (!(dot(air, air) < 1e4)) air = vec2(0.0);
  // Stokes drag, integrated exactly. Response time goes with diameter
  // squared, which shrinks linearly as a spark burns away, so sparks start as
  // projectiles and end as tracers of the air.
  float tau = max(uTau * abs(life.z) * (1.0 - 0.85 * q), 0.004);
  float keep = exp(-uDt / tau);
  vec2 settled = air - vec2(0.0, uGravity * tau);
  vec2 slip = motion.zw - settled;
  motion.xy += settled * uDt + slip * tau * (1.0 - keep);
  motion.zw = settled + slip * keep;

  float burst = burstAge(fract(life.w));
  if (life.x - uDt < burst && life.x >= burst) {
    // Scaled by the drag so that a star opens to the same size at any weight.
    vec3 r = random3(index, uTick, 6);
    float z = r.y * 2.0 - 1.0;
    motion.zw += vec2(cos(r.x * 6.2831853), sin(r.x * 6.2831853)) * sqrt(1.0 - z * z) * min(0.085 / tau, 3.0);
  }
  float crackle = cracklePoint(index, fract(life.w));
  if (before < crackle && q >= crackle) {
    vec3 r = random3(index, uTick, 3);
    motion.zw += vec2(cos(r.x * 6.2831853), sin(r.x * 6.2831853)) * (0.4 + 0.9 * r.y);
  }
  if (motion.y < 0.004 && motion.w < 0.0) {
    motion.y = 0.004;
    motion.zw *= vec2(0.75, -0.42);
    // Contact with the floor cools a spark, so they do not pile up glowing.
    life.x += 0.12 * life.y;
  }
  outMotion = motion;
  outLife = life;
}`;

// One quad per spark, stretched along the distance it covers in a tick.
const SPARK_VERTEX = `#version 300 es
precision highp float;
precision highp int;
precision highp sampler2D;
uniform sampler2D uMotion;
uniform sampler2D uLife;
uniform int uRow;
uniform int uCount;
uniform int uFirst;
uniform int uDrawn;
uniform int uTick;
uniform float uShutter;
uniform float uWidth;
uniform float uGain;
uniform vec2 uDomain;
uniform vec4 uBase[${2 * TINT}];
uniform vec4 uTail;
out vec3 vColor;
out vec3 vShape;
${HASH}
void main() {
  int slot = gl_VertexID / 6;
  int corner = gl_VertexID - slot * 6;
  int index = (uFirst + slot) % uCount;
  ivec2 texel = ivec2(index % uRow, index / uRow);
  vec4 life = texelFetch(uLife, texel, 0);
  float q = life.x / max(life.y, 1e-4);
  gl_Position = vec4(3.0, 3.0, 0.0, 1.0);
  vColor = vec3(0.0);
  vShape = vec3(0.0);
  if (!(q < 1.0)) return;

  vec4 motion = texelFetch(uMotion, texel, 0);
  vec2 streak = motion.zw * uShutter;
  float len = length(streak);
  vec2 along = len > 1e-6 ? streak / len : vec2(1.0, 0.0);
  float reach = 2.0 * uWidth;
  // Corners 0 1 2, 2 1 3 of the quad.
  int c = corner < 3 ? corner : (corner == 3 ? 2 : corner == 4 ? 1 : 3);
  float s = float(c & 1);
  float side = float(c >> 1) * 2.0 - 1.0;
  float forward = mix(-len - reach, reach, s);
  vec2 position = motion.xy + along * forward + vec2(-along.y, along.x) * side * reach;
  gl_Position = vec4(position / uDomain * 2.0 - 1.0, 0.0, 1.0);
  vShape = vec3(forward / uWidth, side * 2.0, max(len / uWidth, 0.05));

  float heat = 1.0 - q;
  int look = int(life.w);
  int hue = look & 15;
  // Fireworks are white-hot only for an instant and then keep their own tint;
  // thousands of sparks on one spot would otherwise all burn out to white.
  bool firework = hue >= ${TINT};
  vec3 base = uBase[clamp(hue, 0, ${2 * TINT - 1})].rgb;
  vec3 color = mix(uTail.rgb, base, firework ? smoothstep(0.0, 0.3, heat) : smoothstep(0.05, 0.5, heat));
  color = mix(color, vec3(1.0, 0.92, 0.8), 0.85 * (firework ? 1.0 - smoothstep(0.0, 0.08, life.x) : smoothstep(0.84, 1.0, heat)));
  float light = (0.35 + 0.65 * heat * heat) * smoothstep(0.0, 0.15, heat);
  light *= float(look >> 4);
  if (firework) light *= mix(0.15, 1.0, smoothstep(0.02, 0.22, life.x));
  // Sparks at rest on the floor would otherwise add up to a bright line.
  light *= 0.2 + 0.8 * smoothstep(0.004, 0.03, motion.y);
  if (life.z < 0.0) light *= firework ? smoothstep(0.1, 0.17, life.x) : smoothstep(0.17, 0.4, q);
  // A few sparks far brighter than the rest read as separate grains.
  float grain = random3(index, 13, 4).x;
  grain *= grain;
  grain *= grain;
  light *= 0.22 + 4.2 * grain * grain;
  // Flicker as the surface burns unevenly, strongest late in life.
  float flicker = random3(index, uTick / 3, 9).x;
  light *= mix(1.0, 0.25 + 1.5 * flicker, 0.75 * q);
  float burst = burstAge(fract(life.w));
  if (burst < 100.0) {
    // One star is many sparks on one spot until it bursts.
    float since = life.x - burst;
    light *= since < 0.0 ? 0.2 : 1.0 + 5.0 * exp(-since * 16.0);
    if (since > 0.0) color = mix(color, vec3(1.0, 0.95, 0.88), 0.9 * exp(-since * 14.0));
  }
  float crackle = cracklePoint(index, fract(life.w));
  if (q >= crackle) light += 4.0 * exp(-(q - crackle) * 45.0);
  // The oldest slots are about to be reused; let them fade first.
  float spare = float(uCount - uDrawn + slot) / float(uCount);
  light *= smoothstep(0.0, 0.06, spare);
  // A longer streak spreads the same light over more pixels.
  light /= sqrt(1.0 + 0.35 * len / uWidth);
  // Peak of the smear in the fragment stage, so that slow sparks still show.
  light /= tanh(0.45 * max(len / uWidth, 0.05));
  vColor = clamp(color * light * uGain, 0.0, 200.0);
}`;

const SPARK_FRAGMENT = `#version 300 es
precision highp float;
in vec3 vColor;
in vec3 vShape;
out vec4 fragColor;
void main() {
  // A round spot smeared along its path. Consecutive ticks sum to an even
  // line, where simple rounded ends would overlap into beads.
  float smear = 1.0 / (1.0 + exp(-1.8 * (vShape.x + vShape.z))) - 1.0 / (1.0 + exp(-1.8 * vShape.x));
  fragColor = vec4(vColor * smear * exp(-0.8 * vShape.y * vShape.y), 1.0);
}`;

const CONSTANT = `#version 300 es
precision highp float;
out vec4 fragColor;
void main() { fragColor = vec4(0.0); }`;

// Carries sparks over to a new buffer size or frame shape. Each new slot takes
// the spark at the same relative age rank, so the picture stays equally dense:
// a larger buffer starts with near-copies, a smaller one with a sample.
const TRANSFER = `#version 300 es
precision highp float;
precision highp int;
precision highp sampler2D;
layout(location = 0) out vec4 outMotion;
layout(location = 1) out vec4 outLife;
uniform sampler2D uMotion;
uniform sampler2D uLife;
uniform int uRow;
uniform int uCount;
uniform int uHead;
uniform int uOldRow;
uniform int uOldCount;
uniform float uStretch;
${HASH}
void main() {
  int rank = uCount - 1 - (int(gl_FragCoord.y) * uRow + int(gl_FragCoord.x));
  int index = uHead - 1 - int(float(rank) * float(uOldCount) / float(uCount));
  if (index < 0) index += uOldCount;
  ivec2 texel = ivec2(index % uOldRow, index / uOldRow);
  outMotion = texelFetch(uMotion, texel, 0) * vec4(uStretch, 1.0, 1.0, 1.0);
  if (uCount > uOldCount) outMotion.xy += 0.006 * (random3(rank, uOldCount, 0).xy - 0.5);
  outLife = texelFetch(uLife, texel, 0);
}`;

// Slow forcing toward two counter-rotating cells whose divide sways from side
// to side: the "double gyre" used to demonstrate chaotic stirring. Built from
// a stream function at cell corners, so it is divergence-free on the grid.
const STIR = `#version 300 es
precision highp float;
precision highp sampler2D;
in vec2 vUv;
out vec4 fragColor;
uniform sampler2D uVelocity;
uniform vec2 uTexel;
uniform vec2 uDomain;
uniform float uSway;
uniform float uSpeed;
uniform float uPull;
float stream(vec2 uv) {
  bool wide = uDomain.x >= 1.0;
  float s = 2.0 * (wide ? uv.x : uv.y);
  float across = wide ? uv.y : uv.x;
  float f = uSway * s * s + (1.0 - 2.0 * uSway) * s;
  return uSpeed / 3.14159265 * min(uDomain.x, 1.0) * sin(3.14159265 * f) * sin(3.14159265 * across);
}
void main() {
  vec2 corner = vUv - 0.5 * uTexel;
  float here = stream(corner);
  vec2 aim = vec2(stream(corner + vec2(0.0, uTexel.y)) - here, here - stream(corner + vec2(uTexel.x, 0.0))) / uTexel.y;
  vec2 velocity = texture(uVelocity, vUv).rg;
  fragColor = vec4(mix(velocity, aim, uPull), 0.0, 1.0);
}`;

const COPY = `#version 300 es
precision highp float;
precision highp sampler2D;
in vec2 vUv;
out vec4 fragColor;
uniform sampler2D uSource;
void main() { fragColor = texture(uSource, vUv); }`;

// Bloom pyramid: four bilinear taps cover the 4x4 source block when stepping
// down, and act as a tent filter when stepping back up.
const RESAMPLE = `#version 300 es
precision highp float;
precision highp sampler2D;
in vec2 vUv;
out vec4 fragColor;
uniform sampler2D uSource;
uniform vec2 uOffset;
uniform float uScale;
void main() {
  vec3 sum = texture(uSource, vUv + uOffset).rgb + texture(uSource, vUv - uOffset).rgb
    + texture(uSource, vUv + vec2(uOffset.x, -uOffset.y)).rgb + texture(uSource, vUv + vec2(-uOffset.x, uOffset.y)).rgb;
  fragColor = vec4(sum * 0.25 * uScale, 1.0);
}`;

const DISPLAY = `#version 300 es
precision highp float;
precision highp int;
precision highp sampler2D;
in vec2 vUv;
out vec4 fragColor;
uniform sampler2D uTrails;
uniform sampler2D uNear;
uniform sampler2D uWide;
uniform sampler2D uSmoke;
uniform vec4 uNight;
uniform vec4 uCoalHot;
uniform vec4 uCoalCool;
uniform float uTime;
${VELOCITY_GLSL}
${HASH}
// A bed of coals along the floor. Each one glows brighter where the air just
// above it moves faster, as blown embers do, and pulses slowly on its own.
vec3 coals(vec2 position) {
  float draught = min(length(velocityAt(vec2(vUv.x, 0.05)) * uDomain), 1.4);
  float heat = uCoalHot.a * (0.3 + 2.2 * draught * draught);
  vec3 sum = mix(uCoalCool.rgb, uCoalHot.rgb, 0.35) * heat * 0.16 * exp(-position.y * 22.0);
  // No coal reaches higher than this; above it there is only their glow.
  if (position.y > 0.022) return sum;
  for (int layer = 0; layer < 2; layer++) {
    float size = layer == 0 ? 0.021 : 0.015;
    float x = position.x / size + 0.37 * float(layer);
    vec3 r = random3(int(floor(x)), layer, 77);
    vec2 d = vec2(fract(x) - 0.42 - 0.16 * r.x, position.y / size - 0.1 - 0.5 * r.y) / 0.42;
    float body = max(1.0 - dot(d, d), 0.0);
    float pulse = 0.5 + 0.5 * sin(uTime * (0.6 + 1.1 * r.y) + 40.0 * r.x);
    float glow = heat * (0.3 + 1.7 * r.z * pulse);
    sum += mix(uCoalCool.rgb, uCoalHot.rgb, clamp(glow, 0.0, 1.0)) * glow * body;
  }
  return sum;
}
void main() {
  vec3 sparks = texture(uTrails, vUv).rgb;
  vec3 halo = texture(uNear, vUv).rgb;
  vec3 glow = texture(uWide, vUv).rgb;
  float smoke = max(texture(uSmoke, vUv).r, 0.0);
  smoke = smoke / (1.0 + smoke);
  vec3 color = uNight.rgb * (1.15 - 0.75 * vUv.y);
  // Smoke has no light of its own: it scatters the sparks' blurred glow.
  color += smoke * (glow * 1.6 + uNight.rgb * 1.5);
  color += sparks + halo * 0.32 + glow * 0.10;
  if (vUv.y < 0.25) color += coals(vec2(vUv.x * uDomain.x, vUv.y));
  // Channels saturate one after another, as film does: red, gold, white.
  color = 1.0 - exp(-color);
  // Under one display step of noise hides banding in the dark gradients.
  float grain = fract(52.9829189 * fract(dot(gl_FragCoord.xy, vec2(0.06711056, 0.00583715))));
  fragColor = vec4(pow(color, vec3(0.86)) + (grain - 0.5) / 255.0, 1.0);
}`;

// Six base colours per palette; the firework tints (stars, ring, palm, willow,
// peony outside and inside); the colour a spark dies through; and how much
// faster than the slowest channel each channel of a trail fades.
const PALETTES = {
  ember: {
    base: [[1.0, 0.52, 0.12], [1.0, 0.38, 0.06], [1.0, 0.68, 0.24], [1.0, 0.28, 0.05], [1.0, 0.58, 0.16], [1.0, 0.44, 0.1]],
    tint: [[1.0, 0.3, 0.2], [0.72, 0.84, 1.0], [1.0, 0.3, 0.05], [1.0, 0.64, 0.14], [1.0, 0.1, 0.04], [1.0, 0.74, 0.3]],
    tail: [0.75, 0.09, 0.02], fade: [1, 1.3, 1.7], night: [0.011, 0.008, 0.012],
  },
  salts: {
    base: [[1.0, 0.14, 0.12], [0.16, 0.95, 0.34], [1.0, 0.66, 0.1], [0.14, 0.46, 1.0], [1.0, 0.36, 0.08], [0.68, 0.26, 1.0]],
    tint: [[0.72, 0.24, 1.0], [0.14, 1.0, 0.36], [1.0, 0.36, 0.08], [1.0, 0.66, 0.1], [1.0, 0.1, 0.12], [0.16, 0.46, 1.0]],
    tail: [0.62, 0.1, 0.05], fade: [1, 1, 1], night: [0.008, 0.009, 0.017],
  },
  aurora: {
    base: [[0.12, 1.0, 0.56], [0.08, 0.8, 0.86], [0.42, 1.0, 0.42], [0.36, 0.42, 1.0], [0.1, 0.95, 0.72], [0.66, 0.3, 1.0]],
    tint: [[0.8, 0.3, 1.0], [0.75, 1.0, 0.9], [0.08, 0.8, 0.9], [0.4, 1.0, 0.36], [0.34, 0.36, 1.0], [0.1, 1.0, 0.6]],
    tail: [0.16, 0.12, 0.7], fade: [1.5, 1, 1.05], night: [0.005, 0.011, 0.016],
  },
  voltage: {
    base: [[0.2, 0.56, 1.0], [0.12, 0.34, 1.0], [0.36, 0.78, 1.0], [0.4, 0.28, 1.0], [0.24, 0.66, 1.0], [0.8, 0.3, 1.0]],
    tint: [[1.0, 0.3, 0.9], [0.8, 0.92, 1.0], [0.16, 0.5, 1.0], [0.3, 0.85, 1.0], [0.42, 0.2, 1.0], [0.3, 0.75, 1.0]],
    tail: [0.14, 0.05, 0.8], fade: [1.5, 1.25, 1], night: [0.006, 0.008, 0.019],
  },
};

const SPARKS_BY_TIER = { low: [256, 64], medium: [256, 256], high: [512, 256], ultra: [512, 512], extreme: [1024, 512], studio: [1024, 1024], cinema: [2048, 1024] };
const TRAIL_SIDE_BY_TIER = { low: 720, medium: 960, high: 1440, ultra: 2160, extreme: 2160 };

class SparksInstance {
  constructor(env) {
    this.env = env;
    const { glx } = env;
    this.glx = glx;
    this.programs = {
      update: glx.program(UPDATE),
      spark: glx.program(SPARK_FRAGMENT, SPARK_VERTEX),
      constant: glx.program(CONSTANT),
      transfer: glx.program(TRANSFER),
      stir: glx.program(STIR),
      copy: glx.program(COPY),
      resample: glx.program(RESAMPLE),
      display: glx.program(DISPLAY),
    };
    this.pointers = new Map();
    this.buildFlow(env);
    this.buildSparks(env);
    this.buildTrails(env);
    this.applyParams();
    this.reset();
  }

  // ------------------------------------------------------------- resources

  buildFlow(env) {
    // Sparks blur the flow they ride, so the grid can be coarser than the
    // tier's usual one.
    const { nx, ny } = flowGridFor(Math.max(160, env.tier.flowGrid * 0.65), env.aspect);
    if (this.solver?.nx === nx && this.solver.ny === ny && this.solver.pressureCycles === env.tier.pressureCycles) return;
    const previous = this.solver;
    this.solver = new FlowSolver(this.glx, { nx, ny, dyeScale: 1, pressureCycles: env.tier.pressureCycles, highOrder: true });
    this.width = nx / ny;
    if (previous) {
      this.solver.copyFrom(previous);
      previous.dispose();
    }
  }

  buildSparks(env, oldWidth = 0) {
    const [row, rows] = forTier(SPARKS_BY_TIER, env.tier);
    const count = row * rows;
    if (count === this.count && oldWidth === this.width) return;
    const previous = this.state;
    const oldRow = this.row;
    const oldCount = this.count;
    this.state = this.glx.double(row, rows, { format: "rgba32f", filter: "nearest", attachments: 2 });
    this.row = row;
    this.count = count;
    if (previous) {
      this.glx.draw(this.programs.transfer, {
        uMotion: previous.read.textures[0], uLife: previous.read.textures[1],
        uRow: row, uCount: count, uHead: this.head, uOldRow: oldRow, uOldCount: oldCount, uStretch: this.width / oldWidth,
      }, this.state.read);
      this.glx.dispose(previous);
      this.head = 0;
      const ratio = count / oldCount;
      for (const item of this.queue) item.count = Math.round(item.count * ratio);
    }
  }

  buildTrails(env) {
    const { canvas, tier } = env;
    const shrink = Math.min(1, forTier(TRAIL_SIDE_BY_TIER, tier) / Math.min(canvas.width, canvas.height));
    const width = Math.max(32, Math.round(canvas.width * shrink));
    const height = Math.max(32, Math.round(canvas.height * shrink));
    if (this.trails?.width === width && this.trails.height === height) return;
    const previous = this.trails;
    this.trails = this.glx.target(width, height);
    if (previous) {
      this.glx.draw(this.programs.copy, { uSource: previous }, this.trails);
      this.glx.dispose(previous, ...this.bloom);
    }
    this.bloom = [4, 8, 16, 32].map((factor) => this.glx.target(Math.max(4, Math.round(width / factor)), Math.max(4, Math.round(height / factor))));
  }

  resize(env) {
    this.env = env;
    const oldWidth = this.width;
    this.buildFlow(env);
    this.buildSparks(env, oldWidth);
    this.buildTrails(env);
    for (const rocket of this.rockets) rocket.x *= this.width / oldWidth;
    for (const pointer of this.pointers.values()) {
      pointer.x *= this.width / oldWidth;
      pointer.lastX = pointer.x;
      pointer.anchorX = pointer.x;
    }
    this.applyParams();
    return true;
  }

  // Shells and sprays shrink with a narrow frame so they still fit in it.
  get reach() {
    return clamp(Math.sqrt(this.width / 1.2), 0.62, 1.15);
  }

  // -------------------------------------------------------------- settings

  applyParams() {
    const p = this.env.params;
    const weight = p.weight / 100;
    const swirl = p.swirl / 100;
    this.palette = PALETTES[p.palette] || PALETTES.ember;
    this.base = new Float32Array([...this.palette.base, ...this.palette.tint].flatMap((c) => [...c, 1]));
    // Drag response time of a fresh spark, in seconds.
    this.tau = 0.05 * (0.95 / 0.05) ** weight;
    // Light sparks are launched harder so that a shell still opens.
    this.launch = (0.3 / this.tau) ** 0.62;
    this.burn = p.burn / 100;
    this.swirl = swirl;
    // Fraction of a trail left after one tick, for its slowest channel.
    this.keep = 1 - 0.36 * (0.022 / 0.36) ** (p.trails / 100);
    const s = this.solver.params;
    s.confinement = 9 * swirl;
    s.velocityDamping = mix(0.975, 0.9985, Math.sqrt(swirl));
    s.dyeDissipation = 0.988;
    s.buoyancy = 0.5;
    s.buoyancyWeights = [1, 0, 0];
    s.dyeLimit = 3;
  }

  setParam() {
    this.applyParams();
  }

  // -------------------------------------------------------------- emission

  // Queues sparks. `share` is a fraction of the whole buffer, so the picture
  // is the same on every tier.
  emit(share, x0, y0, x1, y1, { vx = 0, vy = 0, speed = 1, mode = SPRAY, angle = 0, spread = 0, life = 1.6, weight = 1, hue = 0, crackle = 0, bright = 2 }) {
    const count = Math.round(share * this.count);
    if (count < 1 || this.queue.length > 400) return;
    this.queue.push({
      count,
      segment: [x0, y0, x1, y1],
      launch: [vx, vy, speed * (mode === FILL ? 1 : this.launch), mode],
      shape: [angle, spread, life * this.burn, weight],
      hue,
      crackle,
      bright,
    });
  }

  nextHue() {
    this.hue = (this.hue + 1) % 6;
    return this.hue;
  }

  // A firework: sparks, smoke, and an uneven kick to the air. An even outward
  // push would be cancelled by incompressibility; separate jets survive as
  // vortex pairs that then curl the shell.
  shell(x, y, size = 1, kind = (this.shells += 1) % KINDS) {
    const random = this.random;
    const speed = 1.5 * size * this.reach;
    const share = 0.042 * size;
    const at = [x, y, x, y];
    const turn = random() * Math.PI * 2;
    const look = { hue: TINT + kind, bright: 4 };
    let push = 1.5;
    if (kind === CRACKLE_STARS) {
      this.emit(share * 1.1, ...at, { ...look, mode: STARS, speed: speed * 1.05, angle: turn, spread: 26, life: 2.2, weight: 0.8 });
    } else if (kind === RING_SHELL) {
      this.emit(share * 0.75, ...at, { ...look, mode: RING, speed: speed * 1.1, angle: turn, spread: 0.62, life: 2.6 });
      push = 1;
    } else if (kind === PALM) {
      const arms = 7;
      for (let k = 0; k < arms; k += 1) {
        this.emit((share * 1.2) / arms, ...at, { ...look, mode: CONE, speed: speed * 1.15, angle: turn + (k / arms) * Math.PI * 2, spread: 0.09, life: 2.8, weight: 1.2 });
      }
    } else if (kind === WILLOW) {
      this.emit(share * 1.2, ...at, { ...look, mode: STRANDS, speed: speed * 0.52, angle: turn, spread: 36, life: 6.4, weight: 2 });
      push = 0.8;
    } else {
      this.emit(share * 0.9, ...at, { ...look, mode: SHELL, speed, spread: 0.06, life: 2.6 });
      this.emit(share * 0.4, ...at, { ...look, mode: SHELL, speed: speed * 0.45, spread: 0.1, life: 2.2, hue: TINT + KINDS });
    }
    push *= size * this.swirl ** 0.7;
    for (let k = 0; k < 5; k += 1) {
      const a = turn + (k / 5) * Math.PI * 2;
      this.air(x + Math.cos(a) * 0.07, y + Math.sin(a) * 0.07, Math.cos(a) * push, Math.sin(a) * push, 0.32, 0.045 * size);
    }
  }

  rocket(x, targetX, targetY, size = 0.8 + this.random() * 0.4) {
    const time = 0.55 + 0.25 * targetY;
    this.rockets.push({ x, y: 0.01, vx: (targetX - x) / time, vy: targetY / time, fuse: time, size });
  }

  // Pushes the air and leaves smoke; position in domain units.
  air(x, y, vx, vy, smoke, radius) {
    this.solver.splat(x / this.width, y, [vx, vy], [smoke, 0, 0], radius);
  }

  // ------------------------------------------------------------------ show

  finale() {
    const start = this.time;
    const w = this.width;
    const random = this.random;
    this.shell(w * 0.5, 0.56, 1.35, PEONY);
    if (this.cues.length > 30) return;
    this.fountainsUntil = start + 2.6;
    for (let k = 0; k < 11; k += 1) {
      const x = w * (0.12 + 0.76 * ((k * 0.618 + 0.2) % 1));
      this.cues.push({
        time: start + 0.12 + k * 0.2,
        x,
        targetX: clamp(x + (random() - 0.5) * 0.3, 0.1 * w, 0.9 * w),
        targetY: 0.42 + 0.44 * random(),
        size: 0.75 + 0.35 * random(),
      });
    }
    for (let k = 0; k < 3; k += 1) {
      this.cues.push({ time: start + 2.75 + k * 0.1, x: w * (0.25 + 0.25 * k), targetX: w * (0.22 + 0.28 * k), targetY: k === 1 ? 0.76 : 0.66, size: 1.25 });
    }
  }

  runShow(dt) {
    const w = this.width;
    const random = this.random;
    for (const cue of this.cues) if (cue.time <= this.time) this.rocket(cue.x, cue.targetX, cue.targetY, cue.size);
    this.cues = this.cues.filter((cue) => cue.time > this.time);

    if (this.time < this.fountainsUntil) {
      for (const [x, lean] of [[0.12, -0.18], [0.88, 0.18]]) {
        this.emit(0.0028, w * x, 0.005, w * x, 0.005, { mode: CONE, speed: 2.1, angle: Math.PI / 2 + lean, spread: 0.26, life: 1.9, hue: 2, bright: 1 });
        this.air(w * x, 0.05, lean * 0.2, 0.3 * this.swirl, 0.02, 0.04);
      }
    }

    // Without the show the bed of coals is all there is to see between
    // strokes: it glows up, sheds more embers, and spits when left alone.
    const quiet = this.env.params.auto ? 0 : 0.5 + 0.5 * clamp((this.time - this.lastTouch - 1) / 2, 0, 1);
    this.quiet += (quiet - this.quiet) * 0.03;
    this.coals = 0.45 + 0.55 * this.quiet;
    // Light embers everywhere show how the air moves, show or no show.
    const hue = (Math.floor(this.time / 7) + 1) % 6;
    this.emit(0.0007 / this.burn, 0, 0, 0, 0, { mode: FILL, life: 5, weight: 0.3, hue, bright: this.quiet > 0.4 ? 2 : 1 });
    this.emit((0.00015 + 0.0004 * this.quiet) / this.burn, 0, 0, 0, 0, { mode: BED, speed: 0.55, life: 3.4, weight: 0.45, hue: 0, crackle: 0.15 });
    if (this.quiet > 0.8 && this.time >= this.nextSpit) {
      this.nextSpit = this.time + 0.5 + 1.6 * random();
      const x = w * (0.08 + 0.84 * random());
      const size = 0.5 + 0.5 * random();
      this.emit(0.004 * size, x, 0.02, x, 0.02, { mode: CONE, speed: 1.9 * size * this.reach, angle: Math.PI / 2 + (random() - 0.5) * 0.7, spread: 0.3, life: 2, hue: 2, crackle: 0.3 });
      this.air(x, 0.05, 0, 0.5 * size * this.swirl, 0.05, 0.035);
    }

    if (this.env.params.auto) {
      // The scripted show steps back while someone is playing.
      const calm = 0.3 + 0.7 * clamp((this.time - this.lastTouch - 1.5) / 2, 0, 1);
      this.wander(calm, dt);
      if (this.time >= this.nextRocket) {
        this.nextRocket = this.time + 2.4 + random() * 2.2;
        if (calm > 0.9 && this.cues.length === 0) {
          const x = w * (0.2 + 0.6 * random());
          this.rocket(x, clamp(x + (random() - 0.5) * 0.4, 0.18 * w, 0.82 * w), 0.5 + 0.32 * random());
        }
      }
    }

    for (const rocket of this.rockets) {
      const x = rocket.x;
      const y = rocket.y;
      rocket.fuse -= dt;
      rocket.x += rocket.vx * dt;
      rocket.y += rocket.vy * dt;
      this.emit(0.0009, x, y, rocket.x, rocket.y, { mode: SPRAY, vx: rocket.vx * 0.12, vy: -0.25, speed: 0.2, life: 0.75, hue: 2 });
      this.air(rocket.x, rocket.y, rocket.vx * 0.12 * this.swirl, rocket.vy * 0.14 * this.swirl, 0.03, 0.022);
      if (rocket.fuse <= 0) this.shell(rocket.x, rocket.y, rocket.size);
    }
    this.rockets = this.rockets.filter((rocket) => rocket.fuse > 0);
  }

  // Two sparklers circling with the two cells of the background flow.
  wander(level, dt) {
    const w = this.width;
    const wide = w >= 1;
    for (let k = 0; k < 2; k += 1) {
      const spin = k === 0 ? 1 : -1;
      const at = (time) => {
        const angle = spin * time * 1.05 + (k === 0 ? 0.4 : 2.6);
        const swell = 0.72 + 0.28 * Math.sin(time * 0.37 + k * 1.9);
        const cx = wide ? w * (0.26 + 0.48 * k) : w * 0.5;
        const cy = wide ? 0.5 : 0.27 + 0.46 * k;
        const rx = (wide ? 0.2 : 0.36) * w;
        const ry = wide ? 0.36 : 0.2;
        return [cx + Math.cos(angle) * rx * swell, cy + Math.sin(angle) * ry * swell];
      };
      const [x0, y0] = at(this.time - dt);
      const [x1, y1] = at(this.time);
      const vx = (x1 - x0) / dt;
      const vy = (y1 - y0) / dt;
      const hue = (Math.floor(this.time / 7) + k * 3) % 6;
      this.emit((0.0009 * level) / this.burn, x0, y0, x1, y1, { mode: SPRAY, vx: vx * 0.4, vy: vy * 0.4, speed: 0.95 * this.reach, life: 3.8, weight: 0.7, hue, crackle: 0.12 });
      this.air(x1, y1, vx * 0.12 * this.swirl, vy * 0.12 * this.swirl, 0.012, 0.03);
    }
  }

  // ----------------------------------------------------------------- input

  pointerDown(p) {
    const x = p.x * this.width;
    this.pointers.set(p.id, { x, y: p.y, lastX: x, lastY: p.y, started: this.time, anchorX: x, anchorY: p.y, travel: 0, still: 0, hue: this.nextHue() });
    this.lastTouch = this.time;
    this.emit(0.002, x, p.y, x, p.y, { mode: SPRAY, speed: 0.8, life: 0.4, hue: this.hue });
  }

  pointerMove(p) {
    const pointer = this.pointers.get(p.id);
    if (!pointer) return;
    const x = p.x * this.width;
    pointer.travel += Math.hypot(x - pointer.x, p.y - pointer.y);
    pointer.x = x;
    pointer.y = p.y;
  }

  pointerUp(p) {
    const pointer = this.pointers.get(p.id);
    if (!pointer) return;
    this.pointers.delete(p.id);
    if (pointer.travel < 0.025 && this.time - pointer.started < 0.3) {
      // Counted apart from the show, so five taps are always five kinds.
      this.shell(pointer.x, pointer.y, 1, (this.taps += 1) % KINDS);
    } else {
      this.stroke(pointer, 1 / 60, 1);
    }
    this.lastTouch = this.time;
  }

  // One tick of a held pointer: a sparkler while it moves, a fountain while
  // it rests. It goes half the way to the pointer per tick: a slow screen reports
  // that once in several ticks, which would otherwise make one hard shove of an
  // even movement.
  stroke(pointer, dt, share = 0.5) {
    const { lastX, lastY } = pointer;
    const x = lastX + (pointer.x - lastX) * share;
    const y = lastY + (pointer.y - lastY) * share;
    const dx = x - lastX;
    const dy = y - lastY;
    const distance = Math.hypot(dx, dy);
    pointer.lastX = x;
    pointer.lastY = y;
    // A resting finger trembles by a pixel or two; that still counts as rest.
    pointer.still += dt;
    if (Math.hypot(x - pointer.anchorX, y - pointer.anchorY) > 0.014) {
      pointer.still = 0;
      pointer.anchorX = x;
      pointer.anchorY = y;
    }
    this.lastTouch = this.time;
    const shrink = Math.min(1, 5 / Math.max(distance / dt, 1e-3));
    const vx = (dx / dt) * shrink;
    const vy = (dy / dt) * shrink;
    const fountain = clamp((pointer.still - 0.12) / 0.25, 0, 1);

    if (fountain < 1) {
      // A press that has not moved yet is probably a tap: only a glimmer, or
      // it would fill the middle of the firework that follows.
      const base = pointer.travel > 0.006 ? 0.0035 : 0.0004;
      const share = (base + Math.min(0.09 * distance, 0.012)) * (1 - fountain);
      this.emit(share, lastX, lastY, x, y, { mode: SPRAY, vx: vx * 0.3, vy: vy * 0.3, speed: 1.25 * this.reach, life: 2.4, hue: pointer.hue, crackle: 0.18 });
      if (distance > 0) {
        // Impulse proportional to distance covered, so the air ends up near
        // the pointer's speed whatever the event rate.
        const radius = 0.045;
        const pieces = Math.min(6, Math.ceil(distance / radius));
        const push = 0.55 * Math.min(1, distance / pieces / radius) * (0.25 + 0.75 * this.swirl);
        for (let k = 1; k <= pieces; k += 1) {
          this.air(lastX + (dx * k) / pieces, lastY + (dy * k) / pieces, vx * push, vy * push, 0.05, radius);
        }
      }
    }
    if (fountain > 0) {
      const sway = Math.sin(this.time * 2.3) * 0.12;
      this.emit(0.0062 * fountain, x, y, x, y, { mode: CONE, speed: 2.3 * this.reach, angle: Math.PI / 2 + sway, spread: 0.34, life: 2.3, hue: pointer.hue, crackle: 0.1, bright: 1 });
      this.air(x, y + 0.03, sway * 0.2, 0.34 * fountain * (0.2 + 0.8 * this.swirl), 0.03, 0.035);
    }
  }

  // ------------------------------------------------------------ simulation

  step(dt) {
    this.time += dt;
    this.ticks += 1;
    this.runShow(dt);
    for (const pointer of this.pointers.values()) this.stroke(pointer, dt);
    // The air changes slowly next to the sparks, so it takes one double step
    // every other tick; pushes queue up in between.
    if (this.ticks % 2 === 0) {
      this.solver.step(2 * dt);
      this.stir(1 - Math.exp(-0.9 * dt), 0.22 * Math.sin(this.time * 0.7));
    }
    this.updateSparks(dt);
    this.drawSparks(dt);
  }

  stir(pull, sway) {
    const { solver, glx } = this;
    glx.draw(this.programs.stir, {
      ...solver.common,
      uVelocity: solver.velocity,
      uSway: sway,
      uSpeed: 0.95 * this.swirl,
      uPull: pull,
    }, solver.velocity.write);
    solver.velocity.swap();
  }

  updateSparks(dt) {
    const segment = new Float32Array(MAX_EMITTERS * 4);
    const launch = new Float32Array(MAX_EMITTERS * 4);
    const shape = new Float32Array(MAX_EMITTERS * 4);
    const look = new Float32Array(MAX_EMITTERS * 4);
    const batch = this.queue.splice(0, MAX_EMITTERS);
    let total = 0;
    let longest = 0;
    for (let k = 0; k < MAX_EMITTERS; k += 1) {
      const item = batch[k];
      if (item) {
        total = Math.min(this.count, total + item.count);
        longest = Math.max(longest, item.shape[2]);
        segment.set(item.segment, k * 4);
        launch.set(item.launch, k * 4);
        shape.set(item.shape, k * 4);
        look.set([total, item.hue, item.crackle, item.bright], k * 4);
      } else {
        look[k * 4] = 1e9;
      }
    }
    this.glx.draw(this.programs.update, {
      ...this.solver.common,
      uVelocity: this.solver.velocity,
      uMotion: this.state.read.textures[0],
      uLife: this.state.read.textures[1],
      uRow: this.row,
      uCount: this.count,
      uHead: this.head,
      uEmitted: total,
      uTick: this.ticks,
      uDt: dt,
      uTau: this.tau,
      uGravity: GRAVITY,
      uSegment: segment,
      uLaunch: launch,
      uShape: shape,
      uLook: look,
    }, this.state.write);
    this.state.swap();
    this.head = (this.head + total) % this.count;
    // Slots older than every possible lifetime need not be drawn.
    if (total > 0) this.log.push({ share: total / this.count, born: this.time, until: this.time + longest });
    while (this.log.length > 0 && this.log[0].until < this.time) this.log.shift();
  }

  drawSparks(dt) {
    const { glx, trails, palette } = this;
    const { gl } = glx;
    const drawn = Math.min(this.count, Math.ceil(this.log.reduce((sum, entry) => sum + entry.share, 0) * this.count));

    // Fade in place: trail = trail * constant.
    gl.enable(gl.BLEND);
    gl.blendFunc(gl.ZERO, gl.CONSTANT_COLOR);
    gl.blendColor(this.keep ** palette.fade[0], this.keep ** palette.fade[1], this.keep ** palette.fade[2], 1);
    glx.draw(this.programs.constant, {}, trails);

    if (drawn > 0) {
      const pixels = trails.width * trails.height;
      // Beyond what plays live, more sparks are also finer ones, or they would
      // blur into a haze.
      const fine = Math.min(1, Math.sqrt(524288 / this.count));
      const sigma = Math.max(0.8, 0.00095 * Math.min(trails.width * 1.3, trails.height) * fine);
      // Equal light per unit of screen whatever the spark count, resolution,
      // or trail length.
      const density = ((65536 / this.count) * (pixels / 757000) / (sigma / 0.82) ** 2) ** 0.8;
      glx.use(this.programs.spark, {
        uMotion: this.state.read.textures[0],
        uLife: this.state.read.textures[1],
        uRow: this.row,
        uCount: this.count,
        uFirst: (this.head - drawn + this.count) % this.count,
        uDrawn: drawn,
        uTick: this.ticks,
        uShutter: dt,
        uWidth: sigma / trails.height,
        uGain: 0.17 * density * ((1 - this.keep) / 0.1) ** 0.6,
        uDomain: [this.width, 1],
        uBase: this.base,
        uTail: [...palette.tail, 1],
      });
      gl.blendFunc(gl.ONE, gl.ONE);
      gl.drawArrays(gl.TRIANGLES, 0, drawn * 6);
    }
    gl.disable(gl.BLEND);
  }

  // Reads the trail buffer only, so it can run any number of times per tick.
  render() {
    const { glx, programs, bloom, trails, palette } = this;
    const { gl } = glx;
    let source = trails;
    bloom.forEach((target, index) => {
      const spread = index === 0 ? 1 : 0.5;
      glx.draw(programs.resample, { uSource: source, uOffset: [spread / source.width, spread / source.height], uScale: 1 }, target);
      source = target;
    });
    gl.enable(gl.BLEND);
    gl.blendFunc(gl.ONE, gl.ONE);
    for (let index = bloom.length - 1; index > 0; index -= 1) {
      const from = bloom[index];
      glx.draw(programs.resample, { uSource: from, uOffset: [0.75 / from.width, 0.75 / from.height], uScale: 0.8 }, bloom[index - 1]);
    }
    gl.disable(gl.BLEND);
    glx.draw(programs.display, {
      uTrails: trails,
      uNear: bloom[0],
      uWide: bloom[2],
      uSmoke: this.solver.dye,
      ...this.solver.common,
      uVelocity: this.solver.velocity,
      uCoalHot: [...palette.base[0], this.coals],
      uCoalCool: [...palette.tail, 1],
      uTime: this.time,
      uNight: [...palette.night, 1],
    }, null);
  }

  // --------------------------------------------------------------- shell

  action(id) {
    if (id === "burst") this.burst();
  }

  burst() {
    this.finale();
  }

  reset() {
    const { solver } = this;
    this.random = createRandom(11);
    this.time = 0;
    this.ticks = 0;
    this.head = 0;
    this.hue = 5;
    this.shells = -1;
    this.taps = -1;
    this.lastTouch = -10;
    this.nextRocket = 1.1;
    this.fountainsUntil = 0;
    this.nextSpit = 0;
    this.quiet = 0;
    this.coals = 0;
    this.queue = [];
    this.log = [];
    this.cues = [];
    this.rockets = [];
    this.pointers.clear();
    solver.clear();
    solver.clearTargets(this.trails, this.state.read);
    // Open on a developed flow with embers already adrift in it, and two
    // shells caught mid-bloom.
    this.stir(1, 0);
    const w = this.width;
    const wide = w >= 1;
    this.emit(0.12, 0, 0, 0, 0, { mode: FILL, spread: 1, life: 4, hue: 0, weight: 0.4, bright: 1 });
    this.shell(w * (wide ? 0.34 : 0.4), 0.62, 1.15, PEONY);
    runOpening(this.env, WARM_UP_TICKS, (tick) => {
      if (tick === 18) this.shell(w * (wide ? 0.72 : 0.62), wide ? 0.52 : 0.36, 0.95, PALM);
      this.step(1 / 60);
    });
  }

  readouts() {
    // Lifetimes are spread evenly over 55-100 % of the longest, which gives
    // the expected number still burning without reading the GPU back.
    let alive = 0;
    for (const { share, born, until } of this.log) {
      alive += share * clamp((until - this.time) / (0.45 * (until - born)), 0, 1);
    }
    const thousands = (value) => Math.round(value).toLocaleString("en-US");
    return [
      ["Sparks burning", `about ${thousands(Math.min(1, alive) * this.count)}`],
      ["Spark buffer", thousands(this.count)],
      ["Air grid", `${this.solver.nx} × ${this.solver.ny}`],
      ["Drag response", `${Math.round(this.tau * 1000)} ms`],
    ];
  }

  dispose() {
    this.solver.dispose();
    this.glx.dispose(this.state, this.trails, ...this.bloom, ...Object.values(this.programs));
  }
}

export const sparksScene = {
  id: "sparks",
  title: "Sparks",
  method: "Navier–Stokes · inertial particles",
  accent: "#ffa24a",
  summary: "Thousands of burning sparks thrown into swirling air.",
  hint: "Drag, tap, or hold",
  about: {
    what: "Each spark is a separate particle. It leaves hot and fast, slows as the air drags on it, cools, and ends as an ember that drifts wherever the air goes. Drag to throw sparks and stir the air, tap to set off one of five fireworks in turn, or hold still for a fountain. Sweep low over the coals to fan them.",
    how: "An incompressible Navier–Stokes solver moves the air. Every spark feels gravity and Stokes drag toward the local air speed, integrated exactly each step, and its drag response shortens as it burns away. The sparks do not push back on the air; strokes and bursts push it directly instead. The coals are drawn, not burned: they brighten and throw embers higher where the air above them moves faster. The background stirring, the colours, the crackle, the bursting stars, and the glow are artistic choices, and Air swirl also adds vorticity confinement, an artificial force that keeps small eddies alive. Smoke from the bursts is warm and rises.",
    where: "The same drag model is used for fuel sprays, blowing embers in wildfires, volcanic ash, and droplets in clouds. Filming small tracer particles is also how laboratories measure air flow.",
  },
  controls: [
    { id: "burst", type: "action", label: "Grand finale", primary: true },
    { id: "auto", type: "toggle", label: "Auto show", value: true },
    { id: "palette", type: "select", label: "Colour", value: "ember", options: [["ember", "Ember"], ["salts", "Metal salts"], ["aurora", "Aurora"], ["voltage", "Voltage"]] },
    { id: "weight", type: "range", label: "Spark weight", min: 0, max: 100, value: 58, format: (v) => `${v}%` },
    { id: "swirl", type: "range", label: "Air swirl", min: 0, max: 100, value: 55, format: (v) => `${v}%` },
    { id: "burn", type: "range", label: "Burn time", min: 40, max: 180, value: 100, format: (v) => `${(v / 100).toFixed(1)}×` },
    { id: "trails", type: "range", label: "Trails", min: 0, max: 100, value: 50, format: (v) => `${v}%` },
  ],
  create: (env) => new SparksInstance(env),
};
