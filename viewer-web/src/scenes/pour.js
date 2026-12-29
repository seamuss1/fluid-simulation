// Splash Tank: a side view of a tank of splashing liquid. The solver
// (pbd-liquid.js) is a particle/grid hybrid on the CPU; the GPU only draws.
// Particles are splatted into a density field, and one pass shades that field
// as a continuous liquid in front of the tank and its floating toys.

import { clamp, runOpening } from "../gl.js";
import { forTier } from "../quality.js";

// Tank coordinates have unit area whatever the aspect, so gravity, particle
// size and toy size look the same on a phone and a wide screen.
const TANK_GLSL = `
uniform vec4 uFrame;  // canvas size in pixels, pixels per tank unit, tilt
uniform vec2 uTank;   // tank width and height
vec2 toTank(vec2 pixel) {
  vec2 p = (pixel - uFrame.xy * 0.5) / uFrame.z;
  float c = cos(uFrame.w), s = sin(uFrame.w);
  return vec2(c * p.x + s * p.y, -s * p.x + c * p.y) + uTank * 0.5;
}
vec4 toClip(vec2 p) {
  p -= uTank * 0.5;
  float c = cos(uFrame.w), s = sin(uFrame.w);
  vec2 q = vec2(c * p.x - s * p.y, s * p.x + c * p.y) * uFrame.z;
  return vec4(q * 2.0 / uFrame.xy, 0.0, 1.0);
}`;

const SPLAT_VERTEX = `#version 300 es
precision highp float;
layout(location = 0) in vec4 aState;  // position, velocity
layout(location = 1) in vec2 aLook;   // fullness of its surroundings, foam
uniform float uRadius;                // pixels in the field target
out vec4 vShape;
out vec2 vLook;
${TANK_GLSL}
void main() {
  // Lone particles are drawn smaller but denser, so spray reads as drops.
  float lone = 1.0 - smoothstep(0.1, 0.75, aLook.x);
  float speed = length(aState.zw);
  float stretch = 1.0 + lone * min(speed * 0.5, 1.4);
  float tilt = uFrame.w;
  vec2 along = speed > 1e-4 ? aState.zw / speed : vec2(1.0, 0.0);
  along = vec2(cos(tilt) * along.x - sin(tilt) * along.y, sin(tilt) * along.x + cos(tilt) * along.y);
  float radius = uRadius * mix(1.0, 0.62, lone);
  gl_Position = toClip(aState.xy);
  gl_PointSize = 2.0 * radius * stretch;
  vShape = vec4(along, stretch, mix(1.0, 3.4, lone));
  vLook = aLook;
}`;

const SPLAT_FRAGMENT = `#version 300 es
precision highp float;
in vec4 vShape;
in vec2 vLook;
out vec4 fragColor;
void main() {
  vec2 d = (gl_PointCoord * 2.0 - 1.0) * vec2(1.0, -1.0) * vShape.z;
  d = vec2(dot(d, vShape.xy) / vShape.z, dot(d, vec2(-vShape.y, vShape.x)));
  float r2 = dot(d, d);
  if (r2 > 1.0) discard;
  float k = (1.0 - r2) * (1.0 - r2) * vShape.w;
  fragColor = vec4(k, k * vLook.y, 0.0, 0.0);
}`;

const BLUR_FRAGMENT = `#version 300 es
precision highp float;
in vec2 vUv;
out vec4 fragColor;
uniform sampler2D uSource;
uniform vec2 uOffset;
void main() {
  fragColor = texture(uSource, vUv) * 0.4
    + (texture(uSource, vUv + uOffset * 1.3) + texture(uSource, vUv - uOffset * 1.3)) * 0.3;
}`;

// Everything behind the liquid: landscape, tank, ledges, wheel, pipes. The
// landscape stays level while the tank rocks in front of it.
const BACKDROP_FRAGMENT = `#version 300 es
precision highp float;
out vec4 fragColor;
uniform vec4 uSolidA[6];
uniform vec4 uSolidB[6];
uniform int uSolids;
uniform vec4 uWheel;      // centre, radius, angle
uniform vec4 uWheelShape; // paddles, half thickness, hub radius, present
uniform vec4 uPost;       // fountain column: centre, top, half width, present
uniform vec4 uSpouts[3];  // nozzle mouth and direction; zero direction = none
uniform vec4 uPipe;       // mouth, width, present
uniform vec4 uSky[4];     // zenith to horizon
uniform vec3 uLand;       // nearest hill
uniform float uTime;
${TANK_GLSL}
float capsule(vec2 p, vec2 a, vec2 b, float r) {
  vec2 e = b - a;
  return length(p - a - e * clamp(dot(p - a, e) / dot(e, e), 0.0, 1.0)) - r;
}
float box(vec2 p, vec2 centre, vec2 size, float r) {
  vec2 q = abs(p - centre) - size + r;
  return length(max(q, 0.0)) + min(max(q.x, q.y), 0.0) - r;
}
// A flat-bottomed heap of puffs, about two units wide.
float puffs(vec2 p) {
  float d = min(length(p - vec2(-0.55, 0.14)) - 0.34, length(p - vec2(-0.08, 0.30)) - 0.46);
  d = min(d, min(length(p - vec2(0.46, 0.18)) - 0.36, box(p, vec2(0.0, -0.02), vec2(0.98, 0.16), 0.16)));
  return max(d, -0.10 - p.y);
}
// p is centred on the tank in tank units, h runs from its floor (0) to its lid.
vec3 landscape(vec2 p, float h) {
  float t = (h - 0.40) / 0.60;
  vec3 color = mix(uSky[3].rgb, uSky[2].rgb, smoothstep(0.0, 0.30, t));
  color = mix(color, uSky[1].rgb, smoothstep(0.20, 0.66, t));
  color = mix(color, uSky[0].rgb, smoothstep(0.55, 1.10, t));
  vec2 sun = vec2(p.x - uTank.x * 0.25, p.y - uTank.y * 0.15);
  float far = length(sun);
  color += uSky[3].rgb * (0.42 * exp(-far * 6.0) + 0.16 * exp(-far * 2.2));
  color = mix(color, mix(vec3(1.0), uSky[3].rgb, 0.30 + 0.35 * smoothstep(0.0, 0.055, far)) * 1.04, smoothstep(0.057, 0.054, far));
  for (int i = 0; i < 5; i++) {
    float n = float(i);
    float size = 0.075 + 0.030 * fract(n * 0.62 + 0.3);
    float span = uTank.x + 0.6;
    float x = mod(n * 0.37 * span + uTime * (0.004 + 0.003 * size / 0.1), span) - span * 0.5;
    vec2 c = (p - vec2(x, uTank.y * (0.215 + 0.20 * fract(n * 0.56 + 0.15)))) / size;
    if (abs(c.x) > 1.4 || abs(c.y) > 1.2) continue;
    float d = puffs(c);
    vec3 lit = mix(mix(uSky[1].rgb, uSky[2].rgb, 0.55), uSky[3].rgb * 0.5 + 0.46, smoothstep(-0.12, 0.72, c.y + 0.20 * c.x));
    color = mix(color, lit, smoothstep(0.05, -0.05, d) * 0.80);
  }
  // Three ridges, hazier with distance; the nearest carries round trees.
  float ridge = 0.485 + 0.050 * sin(p.x * 5.2 + 0.9) + 0.026 * sin(p.x * 12.1 + 2.0);
  float edge = 1.6 / (uFrame.z * uTank.y);
  color = mix(color, mix(uLand, mix(uSky[1].rgb, uSky[2].rgb, 0.35), 0.75), smoothstep(edge, -edge, h - ridge));
  ridge = 0.425 + 0.036 * sin(p.x * 6.4 + 3.6) + 0.012 * sin(p.x * 17.0);
  color = mix(color, mix(uLand, uSky[1].rgb, 0.45), smoothstep(edge, -edge, h - ridge));
  ridge = 0.350 + 0.026 * sin(p.x * 5.1 + 5.2);
  float slot = floor(p.x / 0.034);
  float pick = fract(sin(slot * 91.7) * 4375.5);
  float crown = 0.010 + 0.007 * pick;
  vec2 tree = vec2(p.x - (slot + 0.5) * 0.034, (h - ridge) * uTank.y - crown * (0.2 + pick));
  float wood = pick > 0.2 ? length(tree) - crown : 1.0;
  color = mix(color, uLand * (1.0 + 0.5 * smoothstep(0.0, 0.06, h - 0.32)), smoothstep(edge, -edge, min(h - ridge, wood)));
  return mix(uLand * 0.45, color, smoothstep(0.0, 0.33, h));
}
void main() {
  vec2 p = toTank(gl_FragCoord.xy);
  float px = 1.0 / uFrame.z;
  vec2 world = (gl_FragCoord.xy - uFrame.xy * 0.5) * px;
  vec3 view = landscape(world, world.y / uTank.y + 0.5);

  float tank = box(p, uTank * 0.5, uTank * 0.5, 0.012);
  float inside = smoothstep(px, -px, tank);
  // Outside the glass the same view is dimmed, so the tank holds the eye.
  vec3 color = mix(view * 0.20 + vec3(0.008, 0.011, 0.018), view, inside);
  // Two faint streaks and a bright edge are the glass itself.
  float streak = p.x - uTank.x * 0.5 - (p.y - uTank.y) * 0.45;
  float shine = smoothstep(0.012, 0.0, abs(streak + 0.16) - 0.030) + 0.6 * smoothstep(0.008, 0.0, abs(streak + 0.075) - 0.010);
  color += inside * 0.045 * shine * smoothstep(0.45, 1.0, p.y / uTank.y);
  color += vec3(0.20, 0.25, 0.30) * smoothstep(2.2 * px, 0.0, abs(tank)) + 0.05 * inside * smoothstep(-0.02, 0.0, tank);

  if (uPipe.w > 0.5) {
    float bore = uPipe.z * 0.5;
    float half_ = bore + 0.006;
    // Riser first, then the elbow and spout in front of it.
    for (int part = 0; part < 2; part++) {
      float along = part == 0 ? p.x - half_ - 0.006 : p.y - uPipe.y;
      float pipe = part == 0 ? box(p, vec2(half_ + 0.006, uPipe.y * 0.5 + 0.015), vec2(half_, uPipe.y * 0.5 - 0.015), 0.004)
        : box(p, vec2(uPipe.x * 0.5 + 0.004, uPipe.y), vec2(uPipe.x * 0.5, half_ + 0.004), 0.016);
      float across = along / half_ * (part == 0 ? -1.0 : 1.0);
      vec3 metal = mix(vec3(0.22, 0.27, 0.33), vec3(0.72, 0.79, 0.84), exp(-pow((across - 0.35) * 2.4, 2.0)));
      color = mix(color, metal, smoothstep(px, -px, pipe));
    }
  }

  if (uPost.w > 0.5) {
    float half_ = uPost.z * (1.0 + 0.5 * smoothstep(0.1, 0.0, p.y) + 0.35 * smoothstep(0.1, 0.0, uPost.y - p.y));
    float across = (p.x - uPost.x) / half_;
    float post = max(max((abs(across) - 1.0) * half_, p.y - uPost.y), tank);
    vec3 marble = mix(vec3(0.24, 0.28, 0.34), vec3(0.66, 0.68, 0.70), exp(-pow((across + 0.35) * 1.7, 2.0)));
    color = mix(color, marble, smoothstep(px, -px, post));
  }
  for (int i = 0; i < 3; i++) {
    vec2 aim = uSpouts[i].zw;
    if (dot(aim, aim) < 0.5) break;
    vec2 d = p - uSpouts[i].xy;
    float back_ = -dot(d, aim);
    float side = dot(d, vec2(-aim.y, aim.x)) / 0.022;
    float reach = abs(aim.x) > 0.01 ? 0.25 : 0.03;
    float spout = max(max(abs(side) * 0.022 - 0.022, abs(back_ - reach) - reach), tank);
    // Brass tip on a steel riser.
    float tip = smoothstep(0.075, 0.07, back_);
    vec3 brass = mix(mix(vec3(0.20, 0.25, 0.31), vec3(0.36, 0.24, 0.12), tip), mix(vec3(0.60, 0.66, 0.72), vec3(0.96, 0.78, 0.44), tip), exp(-pow((side - 0.3) * 2.0, 2.0)));
    color = mix(color, brass, smoothstep(px, -px, spout));
  }

  float solid = 1e3;
  for (int i = 0; i < uSolids; i++) solid = min(solid, capsule(p, uSolidA[i].xy, uSolidA[i].zw, uSolidB[i].x));
  if (solid < 0.02 && tank < px) {
    vec3 stone = mix(vec3(0.60, 0.62, 0.64), vec3(0.25, 0.29, 0.35), smoothstep(0.0, 0.015, -solid));
    color *= 1.0 - 0.35 * smoothstep(0.02, 0.0, solid);
    color = mix(color, stone, smoothstep(px, -px, max(solid, tank)));
  }

  if (uWheelShape.w > 0.5) {
    vec2 d = p - uWheel.xy;
    float r = length(d);
    float sector = 6.2831853 / uWheelShape.x;
    float a = atan(d.y, d.x) - uWheel.w;
    a -= round(a / sector) * sector;
    vec2 local = r * vec2(cos(a), sin(a));
    float end = uWheel.z - uWheelShape.y;
    float past = local.x > end ? local.x - end : min(local.x, 0.0);
    float paddle = length(vec2(past, local.y)) - uWheelShape.y;
    float ring = abs(r - uWheel.z * 0.62) - 0.005;
    float hub = r - uWheelShape.z;
    vec3 wood = mix(vec3(0.80, 0.52, 0.28), vec3(0.45, 0.25, 0.12), smoothstep(-0.8, 1.0, local.y / uWheelShape.y));
    wood *= 0.9 + 0.1 * sin(local.x * 190.0);
    color = mix(color, vec3(0.40, 0.25, 0.14), smoothstep(px, -px, ring) * 0.85);
    color = mix(color, wood, smoothstep(px, -px, paddle));
    vec3 brass = mix(vec3(0.95, 0.78, 0.42), vec3(0.42, 0.28, 0.12), clamp(length(d / uWheelShape.z - vec2(-0.35, 0.4)) * 0.8, 0.0, 1.0));
    color = mix(color, brass, smoothstep(px, -px, hub));
  }
  fragColor = vec4(color, 1.0);
}`;

const TOY_VERTEX = `#version 300 es
precision highp float;
uniform vec4 uToy;    // centre, radius, angle
out vec2 vLocal;
${TANK_GLSL}
void main() {
  vec2 corner = vec2(float(gl_VertexID & 1), float(gl_VertexID >> 1)) * 2.0 - 1.0;
  vLocal = corner * 1.75;
  float c = cos(uToy.w), s = sin(uToy.w);
  vec2 d = vec2(c * vLocal.x - s * vLocal.y, s * vLocal.x + c * vLocal.y) * uToy.z;
  gl_Position = toClip(uToy.xy + d);
}`;

const TOY_FRAGMENT = `#version 300 es
precision highp float;
in vec2 vLocal;
out vec4 fragColor;
uniform vec4 uToy;
uniform vec4 uToyLook;  // kind, facing, colour index, opacity
float ellipse(vec2 p, vec2 r) {
  float k = length(p / r);
  return (k - 1.0) * min(r.x, r.y);
}
float blend(float a, float b, float k) {
  float h = clamp(0.5 + 0.5 * (b - a) / k, 0.0, 1.0);
  return mix(b, a, h) - k * h * (1.0 - h);
}
void main() {
  vec2 p = vLocal;
  float aa = fwidth(p.x) + fwidth(p.y);
  // Light always comes from above, however the toy has turned.
  float c = cos(uToy.w), s = sin(uToy.w);
  vec2 light = vec2(s * 0.85 - c * 0.35, c * 0.85 + s * 0.35);
  vec3 color;
  float shape;
  if (uToyLook.x < 0.5) {
    p.x *= uToyLook.y;
    light.x *= uToyLook.y;
    float body = ellipse(p - vec2(-0.05, -0.28), vec2(1.12, 0.74));
    float tail = ellipse(p - vec2(-1.02, 0.12), vec2(0.30, 0.34));
    float head = length(p - vec2(0.50, 0.62)) - 0.50;
    shape = blend(blend(body, tail, 0.35), head, 0.16);
    float beak = ellipse(p - vec2(1.05, 0.52), vec2(0.30, 0.13));
    vec3 yellow = uToyLook.z < 0.5 ? vec3(1.0, 0.80, 0.16) : uToyLook.z < 1.5 ? vec3(0.98, 0.52, 0.58) : vec3(0.62, 0.86, 0.95);
    float glow = clamp(dot(head < body ? (p - vec2(0.50, 0.62)) / 0.5 : (p - vec2(-0.05, -0.28)) / vec2(1.12, 0.74), light), -1.0, 1.0);
    color = yellow * (0.80 + 0.24 * glow);
    float wing = ellipse(p - vec2(-0.32, -0.16), vec2(0.50, 0.30));
    color *= 1.0 - 0.20 * smoothstep(0.07, 0.0, abs(wing));
    color = mix(color, vec3(0.98, 0.45, 0.12) * (0.85 + 0.3 * smoothstep(0.4, 0.62, p.y)), smoothstep(aa, -aa, beak));
    shape = min(shape, beak);
    float eye = length(p - vec2(0.66, 0.74));
    color = mix(color, vec3(0.05), smoothstep(0.10 + aa, 0.10 - aa, eye));
    color += smoothstep(0.04 + aa, 0.04 - aa, length(p - vec2(0.63, 0.78)));
  } else {
    float r = length(p);
    shape = r - 1.0;
    vec3 normal = vec3(p, sqrt(max(0.0, 1.0 - r * r)));
    float lit = dot(normal, normalize(vec3(light, 0.75)));
    if (uToyLook.x < 1.5) {
      float sector = atan(p.y, p.x) / 6.2831853 * 6.0 + 6.0;
      int panel = int(floor(sector)) % 6;
      vec3 paint = panel == 0 ? vec3(0.94, 0.24, 0.22) : panel == 2 ? vec3(0.16, 0.48, 0.88) : panel == 4 ? vec3(1.0, 0.76, 0.18) : vec3(0.96);
      paint = mix(paint, vec3(0.96), smoothstep(0.17 + aa, 0.17 - aa, r));
      color = paint * (0.50 + 0.55 * max(lit, 0.0)) + 0.5 * pow(max(lit, 0.0), 40.0);
    } else {
      color = vec3(0.10, 0.11, 0.13) * (0.5 + max(lit, 0.0)) + vec3(0.75, 0.82, 0.9) * pow(max(lit, 0.0), 26.0) * 0.8;
    }
  }
  float cover = smoothstep(aa, -aa, shape) * uToyLook.w;
  fragColor = vec4(color * cover, cover);
}`;

const LIQUID_FRAGMENT = `#version 300 es
precision highp float;
in vec2 vUv;
out vec4 fragColor;
uniform sampler2D uField;
uniform sampler2D uScene;
uniform sampler2D uLight;   // light reaching each cell, liquid above it and in its whole column
uniform sampler2D uBroad;   // the field blurred over a hand's width: 1 deep inside
uniform vec2 uBroadTexel;
uniform vec2 uFieldTexel;
uniform float uFull;        // field value of undisturbed liquid
uniform float uTime;
uniform float uReach;       // splat radius in tank units
uniform int uLiquid;
uniform vec4 uToys[10];     // centre and radius of each toy
${TANK_GLSL}
float hash(vec2 p) { return fract(sin(dot(p, vec2(127.1, 311.7))) * 43758.5453); }
float noise(vec2 p) {
  vec2 i = floor(p), f = fract(p);
  f = f * f * (3.0 - 2.0 * f);
  return mix(mix(hash(i), hash(i + vec2(1, 0)), f.x), mix(hash(i + vec2(0, 1)), hash(i + vec2(1, 1)), f.x), f.y);
}
// A small studio: bright strip lights above, dark room below.
vec3 studio(vec3 r) {
  float up = r.y * 0.5 + 0.5;
  vec3 c = mix(vec3(0.03, 0.04, 0.06), vec3(0.42, 0.50, 0.60), smoothstep(0.25, 0.95, up));
  c += vec3(1.0, 0.96, 0.9) * smoothstep(0.08, 0.02, abs(r.y - 0.62 - r.x * 0.12)) * 0.9;
  c += vec3(0.55, 0.72, 1.0) * smoothstep(0.10, 0.02, abs(r.x + 0.78)) * 0.5;
  return c;
}
void main() {
  vec2 p = toTank(gl_FragCoord.xy);
  vec2 q = p / uTank;
  vec4 field = texture(uField, vUv) / uFull;
  // Half of every splat at a wall falls outside it; make up for that.
  vec2 gap = min(p, uTank - p) / uReach;
  vec2 lost = 0.5 + 0.5 * smoothstep(-0.1, 0.9, gap);
  field /= lost.x * lost.y;
  float density = field.r;
  // Splats thin out against a hull too. Close that gap where there is liquid,
  // so a floating toy sits in the water without a bright ring around it. A thin
  // film on its back is left out: the drawn toy is smaller than its hull there.
  float thick = texture(uBroad, vUv).r / uFull;
  float hull = 0.0;
  for (int i = 0; i < 10; i++) {
    if (uToys[i].z <= 0.0) break;
    hull = max(hull, smoothstep(uReach * 0.9, 0.0, distance(p, uToys[i].xy) - uToys[i].z));
  }
  density += hull * 0.75 * smoothstep(0.15, 0.6, density);
  density *= 1.0 - hull * smoothstep(0.42, 0.28, thick);
  float fine = fwidth(density) + 1e-4;
  float inside = step(-0.004, q.x) * step(q.x, 1.004) * step(-0.004, q.y) * step(q.y, 1.004);
  float cover = smoothstep(0.42 - fine, 0.42 + fine, density) * inside;
  // Alpha marks toys (0) in the scene: they float in front of the liquid,
  // slightly tinted when they are pushed under.
  vec4 behind = texture(uScene, vUv);
  vec3 lit = texture(uLight, q).rgb;
  vec3 back = behind.rgb;
  if (uLiquid == 0) back *= mix(vec3(1.0), vec3(0.50, 0.78, 0.95), (1.0 - behind.a) * smoothstep(0.03, 0.22, lit.g));
  cover *= behind.a;
  if (cover <= 0.0) { fragColor = vec4(back, 1.0); return; }

  vec2 e = uFieldTexel * 1.5;
  vec2 grad = vec2(
    texture(uField, vUv + vec2(e.x, 0.0)).r - texture(uField, vUv - vec2(e.x, 0.0)).r,
    texture(uField, vUv + vec2(0.0, e.y)).r - texture(uField, vUv - vec2(0.0, e.y)).r) / uFull;
  // The rim curves toward the viewer's sides like a thick lens.
  grad *= 1.0 - hull;
  float rim = (1.0 - smoothstep(0.42, 0.95, density)) * (1.0 - hull);
  vec3 normal = normalize(vec3(-grad * 3.2 * rim - grad * 0.35, 0.55 + 0.45 * (1.0 - rim)));
  float shafts = lit.r;
  float depth = lit.g;
  // Drops, jets and sheets have air on both sides, which the broad field sees
  // as a dome. They are shaded as rounded lenses; the pool below is not.
  vec2 swell = vec2(
    texture(uBroad, vUv + vec2(uBroadTexel.x, 0.0)).r - texture(uBroad, vUv - vec2(uBroadTexel.x, 0.0)).r,
    texture(uBroad, vUv + vec2(0.0, uBroadTexel.y)).r - texture(uBroad, vUv - vec2(0.0, uBroadTexel.y)).r);
  swell *= 0.5 * uFrame.z / (uFull * uFrame.xy * uBroadTexel);
  float loose = 1.0 - smoothstep(0.10, 0.20, lit.b);
  vec3 dome = normalize(vec3(-swell * 0.13, 1.0));
  normal = normalize(mix(normal, vec3(normal.xy + dome.xy, dome.z), loose));
  float foam = clamp(field.g / max(density, 0.3), 0.0, 1.0);
  float speck = noise(p * 95.0 + vec2(0.0, uTime * 0.3)) * 0.6 + noise(p * 210.0) * 0.4;
  float froth = smoothstep(0.10, 0.75, foam + (speck - 0.5) * 0.55 * smoothstep(0.02, 0.25, foam));
  float fresnel = pow(1.0 - normal.z, 3.0);
  vec3 mirrored = reflect(vec3(0.0, 0.0, -1.0), normal);
  vec3 sky = mix(studio(mirrored), vec3(0.62, 0.72, 0.86) * smoothstep(-0.3, 1.0, mirrored.y), loose);
  vec2 bend = normal.xy * (0.012 * rim + 0.010 + 0.05 * loose) + (shafts - 0.6) * vec2(0.004, 0.003);
  vec4 refracted = texture(uScene, clamp(vUv - bend * uFrame.z / uFrame.xy, 0.001, 0.999));
  vec3 seen = mix(back, refracted.rgb, refracted.a);
  float glint = pow(max(dot(normal, normalize(vec3(-0.25, 0.75, 0.6))), 0.0), 40.0);

  // A lens lit from above gathers its light on the lower side.
  float gather = mix(1.0, 0.70 - 0.75 * dome.y, loose);

  vec3 color;
  if (uLiquid == 0) {
    vec3 through = exp(-vec3(5.2, 1.35, 0.75) * (0.16 + depth * 0.95 + 0.08 * thick * loose));
    color = seen * through * 0.8;
    color += mix(vec3(0.05, 0.42, 0.56), vec3(0.015, 0.11, 0.27), smoothstep(0.0, 0.42, depth)) * (0.42 + 0.66 * shafts) * gather;
    color += vec3(0.35, 0.75, 0.80) * rim * 0.28 + sky * fresnel * 0.6 + glint * 0.55;
    color = mix(color, vec3(0.90, 0.97, 1.0) * (0.70 + 0.3 * shafts), froth * 0.88);
  } else if (uLiquid == 1) {
    vec3 through = exp(-vec3(0.35, 1.9, 7.0) * (0.22 + depth * 1.3));
    color = seen * through * 1.5;
    color += mix(vec3(0.95, 0.52, 0.06), vec3(0.42, 0.14, 0.01), smoothstep(0.0, 0.4, depth)) * (0.42 + 0.5 * shafts) * gather;
    color += vec3(1.0, 0.75, 0.25) * rim * 0.30 + sky * fresnel * 0.55 + glint * 0.8;
  } else if (uLiquid == 2) {
    // Opaque metal: only reflections. The body is shaded as if it bulged
    // toward the viewer below its surface, so the studio lights follow waves.
    float slope = texture(uLight, q + vec2(0.02, 0.0)).g - texture(uLight, q - vec2(0.02, 0.0)).g;
    vec3 calm = mix(vec3(0.0, 0.0, 1.0), normal, max(0.25 + 0.75 * rim, loose * 0.6));
    vec3 bulge = normalize(calm + vec3(slope * -2.2 + (shafts - 0.6) * 0.06, 0.95 * exp(-depth * 7.0) - 0.12, 0.0));
    color = studio(reflect(vec3(0.0, 0.0, -1.0), bulge)) * 1.15 + vec3(0.11, 0.12, 0.14);
    color += glint * 0.6 + 0.10 * rim;
    color = mix(color, vec3(0.80, 0.84, 0.88), froth * 0.35);
  }
  fragColor = vec4(mix(back, color, cover), 1.0);
}`;

// Each liquid gets an evening sky that sets off its own colour: four stops
// from zenith to horizon, then the nearest hill.
const LIQUIDS = {
  water: {
    index: 0, viscosity: 0, flip: 0.985, density: 1,
    sky: [0.10, 0.11, 0.30, 0, 0.38, 0.20, 0.44, 0, 0.88, 0.42, 0.38, 0, 1.0, 0.70, 0.40, 0], land: [0.10, 0.10, 0.23],
  },
  honey: {
    index: 1, viscosity: 0.035, flip: 0.9, density: 1.4,
    sky: [0.05, 0.10, 0.22, 0, 0.09, 0.28, 0.42, 0, 0.26, 0.58, 0.62, 0, 0.80, 0.90, 0.74, 0], land: [0.035, 0.10, 0.13],
  },
  mercury: {
    index: 2, viscosity: 0, flip: 0.985, density: 13.5,
    sky: [0.07, 0.07, 0.22, 0, 0.22, 0.20, 0.50, 0, 0.56, 0.42, 0.76, 0, 0.90, 0.66, 0.78, 0], land: [0.07, 0.065, 0.16],
  },
};
const PARTICLES = { low: 5000, medium: 8000, high: 12000, ultra: 14000, extreme: 16000, studio: 40000, cinema: 90000 };
const FILL = 0.40; // share of the tank holding liquid
const EARTH = 5; // tank units per second squared at the 100 % setting
const METRES = 9.81 / EARTH; // so one tank unit is about two metres
const TAP_SECONDS = 0.24;
const IDLE_SECONDS = 8;
const SWIM_ROOM = 0.3; // how far apart ducks try to stay
const SWIM_PUSH = 1.6; // tank units per second squared
const BROAD = 0.03; // width of the wide blur that tells drops from the pool
const HAND_RADIUS = 0.115;

// Pressure sweeps and substeps: work levels for machines that cannot keep up,
// best first. Films take what a finer grid needs to behave the same.
const EFFORT = [[20, 2], [16, 2], [16, 1]];
const FILM_EFFORT = { low: EFFORT[0], studio: [45, 4], cinema: [96, 6] };

class PourInstance {
  constructor(env) {
    this.env = env;
    this.glx = env.glx;
    if (!window.PbdLiquid) throw new Error("The liquid solver did not load.");
    const glx = env.glx;
    this.splat = glx.program(SPLAT_FRAGMENT, SPLAT_VERTEX);
    this.blur = glx.program(BLUR_FRAGMENT);
    this.backdrop = glx.program(BACKDROP_FRAGMENT);
    this.toy = glx.program(TOY_FRAGMENT, TOY_VERTEX);
    this.shade = glx.program(LIQUID_FRAGMENT);
    const gl = env.gl;
    this.vao = gl.createVertexArray();
    this.buffer = gl.createBuffer();
    this.pointers = new Map();
    this.effort = 0;
    this.stepMs = 0;
    this.measure();
    this.allocateTargets();
    this.build();
  }

  get params() {
    return this.env.params;
  }

  // Tank size in tank units and its scale on this canvas.
  measure() {
    const { canvas, tier } = this.env;
    const inset = Math.min(canvas.width, canvas.height) * 0.032;
    const wide = Math.max(8, canvas.width - inset * 2);
    const tall = Math.max(8, canvas.height - inset * 2);
    const particles = forTier(PARTICLES, tier);
    const cell = Math.sqrt((window.PbdLiquid.PER_CELL * FILL) / particles);
    const nx = Math.round(Math.sqrt(wide / tall) / cell);
    const ny = Math.round(nx * (tall / wide));
    this.width = nx * cell;
    this.height = ny * cell;
    this.cell = cell;
    this.capacity = Math.round(particles * 1.12);
    this.scale = wide / this.width;
  }

  allocateTargets() {
    const { gl, canvas } = this.env;
    const glx = this.glx;
    glx.dispose(this.scene, this.field, this.broad, this.light);
    this.scene = glx.target(canvas.width, canvas.height, { format: "rgba8" });
    this.field = glx.double(Math.max(1, canvas.width >> 1), Math.max(1, canvas.height >> 1), { format: "rg16f" });
    this.broad = glx.double(Math.max(1, canvas.width >> 3), Math.max(1, canvas.height >> 3), { format: "rg16f" });
    this.light = null;
    gl.bindFramebuffer(gl.FRAMEBUFFER, null);
  }

  allocateSolverResources() {
    const gl = this.env.gl;
    const { nx, ny } = this.liquid;
    this.glx.dispose(this.light);
    this.lightData = new Float32Array(nx * ny * 4);
    this.lightSmooth = new Float32Array(nx * ny);
    this.lightReady = false;
    this.light = this.glx.texture(nx, ny, { format: "rgba16f", data: this.lightData });
    this.vertices = new Float32Array(this.liquid.maxParticles * 6);
    gl.bindVertexArray(this.vao);
    gl.bindBuffer(gl.ARRAY_BUFFER, this.buffer);
    gl.bufferData(gl.ARRAY_BUFFER, this.vertices.byteLength, gl.DYNAMIC_DRAW);
    gl.enableVertexAttribArray(0);
    gl.vertexAttribPointer(0, 4, gl.FLOAT, false, 24, 0);
    gl.enableVertexAttribArray(1);
    gl.vertexAttribPointer(1, 2, gl.FLOAT, false, 24, 16);
    gl.bindVertexArray(this.glx.vao);
  }

  // ---------------------------------------------------------------- settings

  layout() {
    const W = this.width;
    const H = this.height;
    if (this.params.setting === "mill") {
      const radius = clamp((H * 0.7 - 0.25) / 1.82, 0.06, Math.min(0.17, W * 0.24));
      const wheel = { x: W * 0.5, y: H * 0.3 + radius * 0.82, radius };
      // The chute ends just before the axle so the stream lands on the
      // paddles moving down.
      const lip = wheel.x - 0.14;
      const chute = wheel.y + radius + 0.035;
      return {
        solids: [
          { ax: -0.05, ay: chute + 0.10, bx: lip, by: chute, radius: 0.014 },
          { ax: W + 0.05, ay: H * 0.3 + 0.12, bx: W * 0.86, by: H * 0.3 + 0.085, radius: 0.014 },
          // The underside slopes back to the wall so toys cannot lodge there.
          { ax: W + 0.05, ay: H * 0.3 + 0.01, bx: W * 0.86, by: H * 0.3 + 0.08, radius: 0.016 },
          { ax: W + 0.05, ay: H * 0.3 + 0.06, bx: W * 0.92, by: H * 0.3 + 0.075, radius: 0.03 },
        ],
        wheel,
        pipe: { x: 0.10, y: chute + 0.17, width: 0.07 },
        spouts: [{ x: 0.10, y: chute + 0.17, aimX: 1, aimY: 0, width: 0.07, speed: 1.1, intake: 0.65 }],
        level: H * 0.31,
        // Cannonballs fall in the gap between the wheel and the ledge.
        open: [wheel.x + radius + 0.07, Math.max(wheel.x + radius + 0.08, W * 0.86 - 0.05)],
      };
    }
    if (this.params.setting === "fountain") {
      const x = W * 0.5;
      const y = H * 0.44;
      const half = Math.min(0.21, W * 0.27);
      const level = H * 0.27;
      const side = Math.min(0.14, W * 0.14);
      return {
        solids: [
          { ax: x - half, ay: y + 0.055, bx: x - half * 0.35, by: y, radius: 0.013 },
          { ax: x - half * 0.35, ay: y, bx: x + half * 0.35, by: y, radius: 0.013 },
          { ax: x + half * 0.35, ay: y, bx: x + half, by: y + 0.055, radius: 0.013 },
        ],
        post: { x, y, half: 0.026 },
        spouts: [
          { x, y: y + 0.05, aimX: 0, aimY: 1, width: 0.034, height: H * 0.42, beat: 0 },
          { x: side, y: level + 0.05, aimX: 0.34, aimY: 0.94, width: 0.022, height: H * 0.31, beat: 1 },
          { x: W - side, y: level + 0.05, aimX: -0.34, aimY: 0.94, width: 0.022, height: H * 0.31, beat: 2 },
        ],
        level,
      };
    }
    return { solids: [], level: H * FILL };
  }

  build() {
    const Liquid = window.PbdLiquid;
    this.liquid = new Liquid({
      width: this.width, height: this.height, cell: this.cell, maxParticles: this.capacity, seed: 7,
    });
    this.allocateSolverResources();
    this.time = 0;
    this.shots = [];
    this.flipLeft = 0;
    this.pumpScan = 0;
    this.idle = 0;
    this.tilt = 0;
    this.levels = [];
    this.releasePointers();
    this.furnish();

    const W = this.width;
    const H = this.height;
    const { setting } = this.params;
    const liquid = this.liquid;
    if (setting === "mill") {
      liquid.fill((x, y) => y < this.plan.level);
      this.wheel.spin = -4;
    } else if (setting === "fountain") {
      const { level, post } = this.plan;
      liquid.fill((x, y) => y < level || (y > post.y && y < post.y + 0.06 && Math.abs(x - post.x) < 0.19));
    } else {
      // A dam that has just been let go, with a shallow layer in its path.
      const column = W * 0.36;
      const shallow = H * 0.07;
      const tall = (H * FILL - shallow * 0.64) / 0.36;
      const ripple = (x) => 0.008 * Math.sin(x * 34) + 0.005 * Math.sin(x * 61 + 1);
      liquid.fill((x, y) => y < (x < column ? tall : shallow) + ripple(x), (x, y) => (x < column ? [1.6 * (x / column) * (1 - (0.6 * y) / tall), 0] : null));
    }
    this.addToys();
    this.applyParams();
    // Let the opening develop far enough that the first frame has shape.
    runOpening(this.env, setting === "tank" ? 34 : 40, () => this.step(1 / 60, true));
  }

  // Puts the fixed and driven parts of the current setting into the solver.
  furnish() {
    const plan = this.layout();
    this.plan = plan;
    const liquid = this.liquid;
    liquid.setSolids(plan.solids);
    this.wheel = plan.wheel
      ? liquid.addBody({ kind: "wheel", ...plan.wheel, density: 0.9, thickness: Math.max(0.009, this.cell * 0.62), hub: 0.028, brake: 0.35 })
      : null;
    this.spouts = (plan.spouts || []).map((spout) => ({ ...spout, debt: 0 }));
  }

  addToys() {
    const wanted = this.params.toys;
    const liquid = this.liquid;
    const toys = liquid.bodies.filter((body) => body.toy);
    while (toys.length > wanted) {
      const body = toys.pop();
      this.dropBody(body);
    }
    const W = this.width;
    const spots = [0.62, 0.82, 0.18, 0.72, 0.34, 0.9];
    for (let n = toys.length; n < wanted; n += 1) {
      const ball = n % 3 === 1;
      const size = [0.052, 0.058, 0.040, 0.046, 0.044, 0.038][n];
      const x = clamp(spots[n] * W, size, W - size);
      liquid.addBody({
        x, y: Math.min(this.height - size, Math.max(this.columnTop(x), this.plan.level * 0.5) + size + 0.02),
        radius: size, angle: 0, relative: ball ? 0.12 : 0.36, density: 0.3, keel: ball ? 0 : 0.45,
        restitution: ball ? 0.7 : 0.3, toy: true, look: ball ? 1 : 0, facing: n % 2 ? -1 : 1, tint: Math.floor(n / 2) % 3,
      });
    }
    this.applyDensities();
  }

  columnTop(x) {
    const { liquid } = this;
    let top = 0;
    for (let p = 0; p < liquid.count; p += 1) {
      if (Math.abs(liquid.x[p] - x) < 0.04 && liquid.y[p] > top) top = liquid.y[p];
    }
    return top;
  }

  dropBody(body) {
    for (const pointer of this.pointers.values()) if (pointer.body === body) pointer.body = null;
    this.liquid.bodies.splice(this.liquid.bodies.indexOf(body), 1);
  }

  applyDensities() {
    const kind = LIQUIDS[this.params.liquid] || LIQUIDS.water;
    for (const body of this.liquid.bodies) {
      if (body.relative) body.density = body.relative / kind.density;
      if (body.kind === "wheel") body.density = 0.9 / kind.density;
    }
  }

  applyParams() {
    const kind = LIQUIDS[this.params.liquid] || LIQUIDS.water;
    this.liquid.viscosity = kind.viscosity;
    this.liquid.flip = kind.flip;
    this.liquid.foamDecay = this.params.setting === "tank" ? 2 : 1.1; // seconds
    this.applyDensities();
  }

  // ---------------------------------------------------------------- stepping

  step(dt, warming = false) {
    const started = performance.now();
    this.time += dt;
    const { liquid, params } = this;
    const t = this.time;
    const drive = params.motion / 100;
    let tilt = 0;
    if (params.setting === "tank") {
      // Rocking close to the tank's own sloshing period builds real waves;
      // the slow envelope alternates calm and rough spells.
      const k = Math.PI / this.width;
      const natural = Math.sqrt(EARTH * Math.max(0.1, params.gravity / 100) * k * Math.tanh(k * this.plan.level));
      this.rock = (this.rock ?? 0) + natural * 0.97 * dt;
      const envelope = 0.72 + 0.28 * Math.cos(t * 0.27);
      tilt = drive * 0.10 * envelope * Math.sin(this.rock) * Math.min(1, t / 2);
    }
    this.tilt = tilt;
    this.flipLeft = Math.max(0, this.flipLeft - dt);
    const pull = EARTH * (params.gravity / 100) * (this.flipLeft > 0 ? -1.15 : 1);
    liquid.gravityX = -Math.sin(tilt) * pull;
    liquid.gravityY = -Math.cos(tilt) * pull;

    for (const spout of this.spouts) this.pump(spout, drive, dt);
    this.driveHands(dt);
    this.ageShots(dt);
    this.paddle(dt);
    // Rocking alone settles into a smooth slosh, so an untouched tank gets a
    // cannonball now and then to keep it breaking.
    this.idle = this.pointers.size ? 0 : this.idle + dt;
    if (params.setting === "tank" && drive > 0 && this.idle > IDLE_SECONDS) this.burst();

    const [iterations, substeps] = this.env.offline ? forTier(FILM_EFFORT, this.env.tier) : EFFORT[this.effort];
    liquid.iterations = iterations;
    liquid.substeps = substeps;
    liquid.step(dt);
    if (warming) return;

    this.levels.push(liquid.surfaceHeight(this.width * 0.04) * METRES * 100);
    if (this.levels.length > 360) this.levels.shift();
    this.stepMs += (performance.now() - started - this.stepMs) * 0.04;
    if (this.env.offline) return;
    // Shed work rather than fall behind; come back once there is room.
    this.sinceShift = (this.sinceShift || 0) + 1;
    if (this.stepMs > 11 && this.effort < EFFORT.length - 1 && this.sinceShift > 60) {
      this.effort += 1;
      this.sinceShift = 0;
    } else if (this.stepMs < 4 && this.effort > 0 && this.sinceShift > 600) {
      this.effort -= 1;
      this.sinceShift = 0;
    }
  }

  // Lifts liquid from the pool to a nozzle; nothing is created.
  pump(spout, drive, dt) {
    const { liquid } = this;
    if (drive <= 0) return;
    const spacing = this.cell / 2;
    let { speed } = spout;
    let width = spout.width * (0.3 + 0.7 * drive);
    if (!speed) {
      // Fountain jets are aimed at a height, so they look right at any
      // gravity. The centre one breathes; the outer two take turns.
      const swing = Math.sin(this.time * 1.5 + spout.beat * Math.PI);
      const lift = spout.beat ? clamp(0.2 + swing, 0, 1) : 0.75 + 0.25 * Math.sin(this.time * 0.9);
      if (lift < 0.15) return;
      width = spout.width;
      speed = Math.min(5, Math.sqrt(2 * EARTH * (this.params.gravity / 100) * spout.height * lift * (0.25 + drive)));
    }
    const rows = Math.max(1, Math.round(width / spacing));
    const flow = (rows * speed * dt) / spacing;
    spout.debt = Math.min(spout.debt + flow, Math.max(60, flow * 1.5));
    // Particles are stored in tank order, so big strides draw from all over. A
    // prime that does not divide the count still visits every particle.
    const stride = liquid.count % 1277 ? 1277 : 1279;
    for (let scanned = 0, lane = 0; spout.debt >= 1 && scanned < liquid.count; scanned += 1) {
      this.pumpScan = (this.pumpScan + stride) % liquid.count;
      const p = this.pumpScan;
      if (liquid.y[p] > this.plan.level * 0.6 || liquid.x[p] > this.width * (spout.intake || 1)) continue;
      spout.debt -= 1;
      const ahead = liquid.random() * speed * dt;
      const across = (((lane % rows) + 0.5) / rows - 0.5) * rows * spacing;
      liquid.x[p] = spout.x + spout.aimX * ahead - spout.aimY * across;
      liquid.y[p] = spout.y + spout.aimY * ahead + spout.aimX * across;
      liquid.vx[p] = spout.aimX * speed;
      liquid.vy[p] = spout.aimY * speed;
      liquid.foam[p] = 0;
      lane += 1;
    }
  }

  // Ducks swim apart; left to the waves, every toy ends up in one heap.
  paddle(dt) {
    const { liquid } = this;
    const toys = liquid.bodies.filter((body) => body.toy);
    for (const duck of toys) {
      if (duck.look !== 0 || duck.held || !liquid.isLiquid(duck.x, duck.y - duck.radius - this.cell * 2)) continue;
      let push = 0;
      for (const other of toys) {
        const gap = duck.x - other.x;
        if (other === duck || Math.abs(gap) > SWIM_ROOM) continue;
        push += (gap < 0 || (gap === 0 && duck.facing < 0) ? -1 : 1) * (1 - Math.abs(gap) / SWIM_ROOM);
      }
      duck.vx += clamp(push, -1, 1) * SWIM_PUSH * dt;
    }
  }

  // Cannonballs shrink away after a while so the tank does not fill up.
  ageShots(dt) {
    for (let n = this.shots.length - 1; n >= 0; n -= 1) {
      const shot = this.shots[n];
      shot.age += dt;
      if (shot.age > 7) shot.body.radius -= dt * 0.09;
      if (shot.body.radius < 0.012) {
        this.dropBody(shot.body);
        this.shots.splice(n, 1);
      }
    }
  }

  driveHands(dt) {
    const { liquid } = this;
    liquid.hands.length = 0;
    for (const pointer of this.pointers.values()) {
      pointer.age += dt;
      const target = this.toTank(pointer.u, pointer.v);
      // A fast flick is followed over a few ticks so it never skips liquid.
      let dx = target[0] - pointer.x;
      let dy = target[1] - pointer.y;
      const reach = Math.hypot(dx, dy);
      const limit = 0.075;
      if (reach > limit) {
        dx *= limit / reach;
        dy *= limit / reach;
      }
      pointer.x += dx;
      pointer.y += dy;
      pointer.vx += (dx / dt - pointer.vx) * 0.6;
      pointer.vy += (dy / dt - pointer.vy) * 0.6;
      if (pointer.body) {
        pointer.body.held = pointer;
      } else {
        liquid.hands.push({ x: pointer.x, y: pointer.y, vx: pointer.vx, vy: pointer.vy, radius: HAND_RADIUS, strength: 1 });
      }
    }
  }

  // --------------------------------------------------------------- rendering

  frame() {
    const { canvas } = this.env;
    return [canvas.width, canvas.height, this.scale, this.tilt];
  }

  // Follows rays from the surface down through the grid. Waves bend them, so
  // crests focus light into moving shafts; bodies and ledges cast shadows.
  traceLight() {
    const { liquid, lightData, lightSmooth } = this;
    const { nx, ny, stride, density, openU } = liquid;
    const full = window.PbdLiquid.PER_CELL;
    const surface = this.surface ||= [];
    surface.length = nx;
    for (let i = 0; i < nx; i += 1) {
      let sum = 0;
      for (let j = 0; j < ny; j += 1) sum += Math.min(1, density[j * stride + i] / full);
      surface[i] = sum;
    }
    for (let pass = 0; pass < 3; pass += 1) {
      let previous = surface[0];
      for (let i = 0; i < nx; i += 1) {
        const here = surface[i];
        surface[i] = (previous + here * 2 + surface[Math.min(nx - 1, i + 1)]) / 4;
        previous = here;
      }
    }
    const rays = this.rays ||= new Float32Array(0);
    if (rays.length !== nx * ny) this.rays = new Float32Array(nx * ny);
    const deposit = this.rays;
    deposit.fill(0);
    const perCell = 3;
    for (let n = 0; n < nx * perCell; n += 1) {
      let x = (n + 0.5) / perCell;
      const c = clamp(Math.round(x - 0.5), 1, nx - 2);
      // Mostly the short waves: a long slope would bend every ray alike.
      const far = 5;
      const left = Math.max(0, c - far);
      const right = Math.min(nx - 1, c + far);
      const broad = (surface[right] - surface[left]) / (right - left);
      const slope = clamp((surface[c + 1] - surface[c - 1]) * 0.5 - broad * 0.75, -1, 1);
      const drift = slope * 0.7;
      let energy = 1 / perCell;
      let heading = 1;
      for (let j = ny - 1; j >= 0; j -= 1) {
        const i = x | 0;
        const k = j * stride + i;
        if (openU[k] < 0.5 && i > 0) { energy *= 0.55; if (energy < 0.02) break; }
        const wet = density[k] / full;
        if (wet > 0.5) x += drift * heading;
        if (x < 0 || x >= nx) { heading = -heading; x = clamp(x, 0, nx - 0.001); }
        const f = clamp(x - 0.5, 0, nx - 1.001);
        const a = f | 0;
        deposit[j * nx + a] += energy * (1 - (f - a));
        deposit[j * nx + a + 1] += energy * (f - a);
      }
    }
    const cell = this.cell;
    const upside = this.flipLeft > 0;
    const ease = this.lightReady ? 0.22 : 1;
    this.lightReady = true;
    for (let i = 0; i < nx; i += 1) {
      let depth = 0;
      for (let n = 0; n < ny; n += 1) {
        const j = upside ? n : ny - 1 - n;
        const at = j * nx + i;
        const wet = Math.min(1, density[j * stride + i] / full);
        depth = (depth + wet * cell) * (wet < 0.2 ? 0.8 : 1);
        lightSmooth[at] += (deposit[at] - lightSmooth[at]) * ease;
        lightData[at * 4] = lightSmooth[at] * Math.exp(-depth * 1.1);
        // Ease depth so splashes overhead do not flicker through the tank.
        lightData[at * 4 + 1] += (depth - lightData[at * 4 + 1]) * ease;
        lightData[at * 4 + 2] = depth;
      }
      // The same again from the other end: little in total means loose liquid.
      let below = 0;
      for (let n = 0; n < ny; n += 1) {
        const j = upside ? ny - 1 - n : n;
        const at = (j * nx + i) * 4 + 2;
        const wet = Math.min(1, density[j * stride + i] / full);
        lightData[at] += below;
        below = (below + wet * cell) * (wet < 0.2 ? 0.8 : 1);
      }
    }
  }

  uploadParticles() {
    const { liquid, vertices } = this;
    const { x, y, vx, vy, foam, density, count, stride } = liquid;
    const inverse = 1 / liquid.cell;
    const full = 1 / window.PbdLiquid.PER_CELL;
    for (let p = 0, at = 0; p < count; p += 1, at += 6) {
      vertices[at] = x[p];
      vertices[at + 1] = y[p];
      vertices[at + 2] = vx[p];
      vertices[at + 3] = vy[p];
      vertices[at + 4] = density[((y[p] * inverse) | 0) * stride + ((x[p] * inverse) | 0)] * full;
      vertices[at + 5] = foam[p];
    }
  }

  render(seconds = 0) {
    const { gl, canvas } = this.env;
    const glx = this.glx;
    const liquid = this.liquid;
    if (this.scene.width !== canvas.width || this.scene.height !== canvas.height) return;
    const kind = LIQUIDS[this.params.liquid] || LIQUIDS.water;
    const view = { uFrame: this.frame(), uTank: [this.width, this.height] };
    this.traceLight();
    glx.upload(this.light, liquid.nx, liquid.ny, "rgba16f", this.lightData);

    const solidA = new Float32Array(24);
    const solidB = new Float32Array(24);
    this.plan.solids.forEach((s, n) => {
      solidA.set([s.ax, s.ay, s.bx, s.by], n * 4);
      solidB[n * 4] = s.radius;
    });
    const { wheel } = this;
    const { pipe, post } = this.plan;
    const spouts = new Float32Array(12);
    if (post) this.spouts.forEach((n, k) => spouts.set([n.x, n.y, n.aimX, n.aimY], k * 4));
    glx.draw(this.backdrop, {
      ...view,
      uSolidA: solidA,
      uSolidB: solidB,
      uSolids: this.plan.solids.length,
      uWheel: wheel ? [wheel.x, wheel.y, wheel.radius, wheel.angle] : [0, 0, 1, 0],
      uWheelShape: wheel ? [8, wheel.thickness, wheel.hub, 1] : [8, 1, 1, 0],
      uPost: post ? [post.x, post.y, post.half, 1] : [0, 0, 1, 0],
      uSpouts: spouts,
      uPipe: pipe ? [pipe.x, pipe.y, pipe.width, 1] : [0, 0, 1, 0],
      uSky: kind.sky,
      uLand: kind.land,
      uTime: this.time,
    }, this.scene);

    gl.enable(gl.BLEND);
    gl.blendFuncSeparate(gl.ONE, gl.ONE_MINUS_SRC_ALPHA, gl.ZERO, gl.ONE_MINUS_SRC_ALPHA);
    for (const body of liquid.bodies) {
      if (body.look === undefined) continue;
      glx.use(this.toy, {
        ...view,
        uToy: [body.x, body.y, body.radius, body.angle],
        uToyLook: [body.look, body.facing || 1, body.tint || 0, 1],
      });
      gl.drawArrays(gl.TRIANGLE_STRIP, 0, 4);
    }

    // Particle density at half resolution, then a light blur.
    const field = this.field;
    this.uploadParticles();
    gl.bindFramebuffer(gl.FRAMEBUFFER, field.write.fbo);
    gl.viewport(0, 0, field.width, field.height);
    gl.clearColor(0, 0, 0, 0);
    gl.clear(gl.COLOR_BUFFER_BIT);
    const radiusCells = 1.25;
    glx.use(this.splat, { ...view, uRadius: radiusCells * this.cell * this.scale * (field.height / canvas.height) });
    gl.bindVertexArray(this.vao);
    gl.bindBuffer(gl.ARRAY_BUFFER, this.buffer);
    gl.bufferSubData(gl.ARRAY_BUFFER, 0, this.vertices.subarray(0, liquid.count * 6));
    gl.blendFunc(gl.ONE, gl.ONE);
    gl.drawArrays(gl.POINTS, 0, liquid.count);
    gl.disable(gl.BLEND);
    gl.blendFunc(gl.ONE, gl.ZERO);
    gl.bindVertexArray(glx.vao);
    field.swap();
    const spread = Math.max(1, (this.cell * this.scale * 0.22 * field.height) / canvas.height);
    glx.draw(this.blur, { uSource: field, uOffset: [spread / field.width, 0] }, field.write);
    field.swap();
    glx.draw(this.blur, { uSource: field, uOffset: [0, spread / field.height] }, field.write);
    field.swap();

    // The same field over a wide area, at an eighth of the size.
    const { broad } = this;
    const reach = (BROAD * this.scale * broad.height) / canvas.height;
    [field, broad, broad, broad].forEach((source, pass) => {
      const step = reach * (pass < 2 ? 0.55 : 0.83);
      glx.draw(this.blur, { uSource: source, uOffset: pass % 2 ? [0, step / broad.height] : [step / broad.width, 0] }, broad.write);
      broad.swap();
    });

    const toys = new Float32Array(40);
    liquid.bodies.filter((body) => body.look !== undefined).slice(0, 10)
      .forEach((body, n) => toys.set([body.x, body.y, body.radius, 0], n * 4));
    glx.draw(this.shade, {
      ...view,
      uToys: toys,
      uField: field,
      uScene: this.scene,
      uLight: this.light,
      uFieldTexel: [1 / field.width, 1 / field.height],
      uBroad: broad,
      uBroadTexel: [1 / broad.width, 1 / broad.height],
      uFull: (window.PbdLiquid.PER_CELL * Math.PI * radiusCells * radiusCells) / 3,
      uTime: seconds % 1000,
      uReach: radiusCells * this.cell,
      uLiquid: kind.index,
    }, null);
  }

  // ------------------------------------------------------------- interaction

  toTank(u, v) {
    const { canvas } = this.env;
    const px = ((u - 0.5) * canvas.width) / this.scale;
    const py = ((v - 0.5) * canvas.height) / this.scale;
    const c = Math.cos(this.tilt);
    const s = Math.sin(this.tilt);
    return [
      clamp(c * px + s * py + this.width / 2, 0.005, this.width - 0.005),
      clamp(-s * px + c * py + this.height / 2, 0.005, this.height - 0.005),
    ];
  }

  pointerDown(p) {
    const [x, y] = this.toTank(p.x, p.y);
    let body = null;
    let nearest = Infinity;
    for (const candidate of this.liquid.bodies) {
      if (candidate.held) continue;
      const d = Math.hypot(candidate.x - x, candidate.y - y);
      const reach = candidate.kind === "wheel" ? candidate.radius : candidate.radius * 1.5;
      if (d < reach && d < nearest) {
        nearest = d;
        body = candidate;
      }
    }
    this.pointers.set(p.id, { u: p.x, v: p.y, x, y, vx: 0, vy: 0, startU: p.x, startV: p.y, age: 0, travel: 0, body });
  }

  pointerMove(p) {
    const pointer = this.pointers.get(p.id);
    if (!pointer) return;
    pointer.u = p.x;
    pointer.v = p.y;
    pointer.travel = Math.max(pointer.travel, Math.hypot(p.x - pointer.startU, p.y - pointer.startV));
  }

  pointerUp(p) {
    const pointer = this.pointers.get(p.id);
    if (!pointer) return;
    this.pointers.delete(p.id);
    if (pointer.body) pointer.body.held = null;
    if (pointer.age > TAP_SECONDS || pointer.travel > 0.02) return;
    // A tap: a burst under the surface, or a falling blob in the air.
    if (pointer.body && pointer.body.kind === "round") {
      pointer.body.vy += 1.6;
      pointer.body.spin += 6 * (pointer.x > pointer.body.x ? 1 : -1);
    } else if (this.liquid.isLiquid(pointer.x, pointer.y)) {
      this.liquid.blast(pointer.x, pointer.y, 0.07, 2.6);
    } else {
      this.liquid.gatherBlob(pointer.x, pointer.y, 0.062, 0, -1.0, 1);
    }
  }

  releasePointers() {
    this.pointers.clear();
    for (const body of this.liquid.bodies) body.held = null;
  }

  setParam(id) {
    if (id === "setting") this.build();
    else if (id === "toys") this.addToys();
    else this.applyParams();
  }

  action(id) {
    if (id === "burst") this.burst();
    if (id === "flip") this.flipLeft = 1.1;
  }

  // Cannonball: a heavy iron ball dropped fast from the top.
  burst() {
    this.idle = 0;
    const radius = 0.062;
    if (this.shots.length >= 3) this.dropBody(this.shots.shift().body);
    const [from, to] = this.plan.open || [this.width * 0.3, this.width * 0.75];
    const x = from + (to - from) * this.liquid.random();
    const body = this.liquid.addBody({
      x, y: this.height - radius - 0.01, vy: -3.4, radius, relative: 7.8, density: 7.8, restitution: 0.1, look: 2,
    });
    this.shots.push({ body, age: 0 });
    this.applyDensities();
  }

  reset() {
    this.rock = 0;
    this.build();
  }

  // The liquid survives a resize: tank area is constant, so positions only
  // need rescaling. A tier change resamples the same liquid at a new count.
  resize(env) {
    const { canvas } = env;
    if (env.tier.id === this.env.tier.id && this.scene.width === canvas.width && this.scene.height === canvas.height) {
      this.env = env;
      return true;
    }
    const old = this.liquid;
    const oldWidth = this.width;
    const oldHeight = this.height;
    const tierChanged = env.tier.id !== this.env.tier.id;
    this.env = env;
    this.measure();
    this.allocateTargets();
    const sx = this.width / oldWidth;
    const sy = this.height / oldHeight;
    const next = new window.PbdLiquid({
      width: this.width, height: this.height, cell: this.cell, maxParticles: this.capacity, seed: old.seed,
    });
    const count = tierChanged ? Math.min(this.capacity, Math.round((old.count * old.cell * old.cell) / (next.cell * next.cell))) : old.count;
    for (let n = 0; n < count; n += 1) {
      const p = Math.floor((n * old.count) / count);
      const blur = tierChanged ? old.cell * 0.5 : 0;
      next.addParticle(
        clamp((old.x[p] + (next.random() - 0.5) * blur) * sx, 0.001, this.width - 0.001),
        clamp((old.y[p] + (next.random() - 0.5) * blur) * sy, 0.001, this.height - 0.001),
        old.vx[p], old.vy[p], old.foam[p],
      );
    }
    const loose = old.bodies.filter((body) => body.kind === "round");
    const turning = this.wheel;
    this.liquid = next;
    this.releasePointers();
    this.furnish();
    if (turning && this.wheel) {
      this.wheel.angle = turning.angle;
      this.wheel.spin = turning.spin;
    }
    for (const body of loose) {
      body.held = null;
      body.x = clamp(body.x * sx, body.radius, this.width - body.radius);
      body.y = clamp(body.y * sy, body.radius, this.height - body.radius);
      next.bodies.push(body);
    }
    this.allocateSolverResources();
    this.applyParams();
    next.refresh(); // so the resized frame is right even while paused
    this.pumpScan = 0;
    return true;
  }

  readouts() {
    const { liquid } = this;
    const rows = [
      ["Particles", liquid.count.toLocaleString("en-US")],
      ["Fastest liquid", `${((liquid.fastest || 0) * METRES).toFixed(1)} m/s`],
      ["Solver time", `${this.stepMs.toFixed(1)} ms per tick (CPU)`],
    ];
    if (this.wheel) rows.push(["Wheel speed", `${Math.abs((this.wheel.spin * 60) / (Math.PI * 2)).toFixed(0)} rpm`]);
    else if (this.params.setting === "tank") rows.push(["Tank tilt", `${Math.abs((this.tilt * 180) / Math.PI).toFixed(1)}°`]);
    return rows;
  }

  series() {
    return { label: "Liquid level at the left wall, last 6 seconds", values: this.levels };
  }

  dispose() {
    const gl = this.env.gl;
    gl.deleteBuffer(this.buffer);
    gl.deleteVertexArray(this.vao);
    this.glx.dispose(this.scene, this.field, this.broad, this.light, this.splat, this.blur, this.backdrop, this.toy, this.shade);
  }
}

export const pourScene = {
  id: "pour",
  title: "Splash Tank",
  method: "Particle/grid hybrid (FLIP) · CPU solver",
  accent: "#ffc83d",
  cpuSolver: true,
  summary: "Liquid that sloshes, splashes, turns a wheel and floats ducks.",
  hint: "Drag to throw, tap to splash",
  busier: 1.5, // the water has only just been let go
  about: {
    what: "A tank about two metres wide, seen from the side, holding a fixed amount of liquid. Run it over a water wheel, rock it, or pump it through a fountain. Drag to grab and throw the liquid or the toys. Tap under the surface for a burst, or tap in the air to drop a blob. Left alone, the rocking tank gets a cannonball every eight seconds. Water, honey and mercury differ in thickness and weight: iron sinks in the first two and floats on mercury, as it does in reality.",
    how: "Thousands of particles carry the liquid. At each step their motion is averaged onto a grid, the grid finds the pressure that keeps the liquid from being squeezed, and the particles take the change back (the FLIP method). Toys and the wheel are solved in the same pressure system, so buoyancy and the wheel's drive come from the pressure on them. This runs on the CPU. The model is two-dimensional and leaves out surface tension and air drag; honey is thinner than real honey. The ducks get a small push of their own so they swim apart. The foam, the light shafts and the colours are drawn for looks from the computed motion, and the landscape behind is only a picture.",
    where: "Particle and grid hybrids like this produce most of the splashing water in films, and are used in games. Engineers study sloshing in fuel tankers, ship tanks and rockets, dam breaks and water wheels with close relatives of the method.",
  },
  controls: [
    { id: "burst", type: "action", label: "Drop a cannonball", primary: true },
    { id: "flip", type: "action", label: "Flip gravity" },
    { id: "setting", type: "select", label: "Setting", value: "mill", options: [["mill", "Water wheel"], ["tank", "Rocking tank"], ["fountain", "Fountain"]] },
    { id: "liquid", type: "select", label: "Liquid", value: "water", options: [["water", "Water"], ["honey", "Honey"], ["mercury", "Mercury"]] },
    { id: "motion", type: "range", label: "Rocking and pump power", min: 0, max: 100, value: 60, format: (v) => `${v}%` },
    { id: "gravity", type: "range", label: "Gravity", min: 15, max: 200, step: 5, value: 100, format: (v) => `${(v / 100).toFixed(2)} g` },
    { id: "toys", type: "range", label: "Floating toys", min: 0, max: 6, value: 3 },
  ],
  create: (env) => new PourInstance(env),
};
