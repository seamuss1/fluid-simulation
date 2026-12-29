// Ripple Tank on the GPU. The update is the same damped finite-difference
// wave equation as the CPU reference in wave-core.js (same stencil, same
// reflecting obstacles, same impact pulse), so the two can be compared
// cell for cell; see validate.js.
//
// The picture is a pool lit from above. The surface refracts sunlight onto a
// tiled floor, so the bright net on the tiles is computed from the waves:
// each patch of light is moved by the local slope and dimmed or brightened
// by how much it was spread or squeezed. We look down through the same
// surface, so the patch seen at a pixel is the patch that lights it, and no
// separate light map is needed.
//
// Lengths are in tank heights and v runs downward, as in the CPU reference.

import { clamp, createRandom, runOpening } from "../gl.js";

// Position on a stone in its own frame (xy) and distance to its outline (z).
// The outline must match outline() below.
const STONE = `
vec3 stoneAt(vec2 p, vec4 stone) {
  vec2 d = p - stone.xy;
  float c = cos(stone.w);
  float s = sin(stone.w);
  d = vec2(c * d.x + s * d.y, (c * d.y - s * d.x) * 1.22);
  float angle = atan(d.y, d.x);
  float outline = 1.0 + 0.06 * sin(2.0 * angle + stone.w * 3.0) + 0.045 * sin(3.0 * angle + stone.w * 7.0) + 0.02 * sin(5.0 * angle + stone.w * 5.0);
  return vec3(d, length(d) - stone.z * outline);
}`;

const STEP = `#version 300 es
precision highp float;
precision highp sampler2D;
uniform sampler2D uState;   // r: height, g: vertical velocity
uniform sampler2D uSolid;
uniform ivec2 uSize;
uniform float uPropagation;
uniform float uDamping;
uniform float uSponge;
uniform vec4 uSources[4];   // xy: position (uv), z: radius, w: 1 = vertical line, 2 = horizontal line
uniform int uSourceCount;
uniform float uSourceDrive;
out vec4 fragColor;
bool solidAt(ivec2 p) { return texelFetch(uSolid, p, 0).r > 0.5; }
float heightAt(ivec2 p, float fallback) {
  if (p.x < 0 || p.y < 0 || p.x >= uSize.x || p.y >= uSize.y || solidAt(p)) return fallback;
  return texelFetch(uState, p, 0).r;
}
void main() {
  ivec2 p = ivec2(gl_FragCoord.xy);
  if (solidAt(p)) { fragColor = vec4(0.0); return; }
  vec2 state = texelFetch(uState, p, 0).rg;
  float center = state.r;
  // A blocked neighbour mirrors the centre value: a no-flux, reflecting edge.
  float laplacian = heightAt(p - ivec2(1, 0), center) + heightAt(p + ivec2(1, 0), center)
    + heightAt(p - ivec2(0, 1), center) + heightAt(p + ivec2(0, 1), center) - 4.0 * center;
  float velocity = (state.g + laplacian * uPropagation) * uDamping;
  vec2 uv = (vec2(p) + 0.5) / vec2(uSize);
  float aspect = float(uSize.x) / float(uSize.y);
  for (int i = 0; i < 4; i++) {
    if (i >= uSourceCount) break;
    vec2 d = uv - uSources[i].xy;
    d.x *= aspect;
    if (uSources[i].w > 1.5) d.x = 0.0;
    else if (uSources[i].w > 0.5) d.y = 0.0;
    velocity += uSourceDrive * exp(-dot(d, d) / (uSources[i].z * uSources[i].z));
  }
  velocity = clamp(velocity, -8.0, 8.0);
  float height = clamp(center + velocity, -8.0, 8.0);
  if (uSponge > 0.0) {
    // Absorbing margin for open-water layouts.
    vec2 edge = min(uv, 1.0 - uv);
    float fade = 1.0 - smoothstep(0.0, 0.09, min(edge.x * aspect, edge.y));
    float keep = 1.0 - uSponge * fade * fade;
    height *= keep;
    velocity *= keep;
  }
  fragColor = vec4(height, velocity, 0.0, 1.0);
}`;

const IMPACT = `#version 300 es
precision highp float;
precision highp sampler2D;
uniform sampler2D uState;
uniform sampler2D uSolid;
uniform ivec2 uSize;
uniform vec4 uImpacts[8];   // xy: position (uv), z: radius, w: amplitude
uniform int uCount;
out vec4 fragColor;
void main() {
  ivec2 p = ivec2(gl_FragCoord.xy);
  vec2 state = texelFetch(uState, p, 0).rg;
  if (texelFetch(uSolid, p, 0).r < 0.5) {
    vec2 uv = (vec2(p) + 0.5) / vec2(uSize);
    float aspect = float(uSize.x) / float(uSize.y);
    for (int i = 0; i < 8; i++) {
      if (i >= uCount) break;
      float radius = max(0.004, uImpacts[i].z);
      vec2 d = uv - uImpacts[i].xy;
      d.x *= aspect;
      float distanceSquared = dot(d, d);
      float reach = radius * 3.4;
      if (distanceSquared > reach * reach) continue;
      // A crest ringed by a trough: near-zero net volume, so a tap makes an
      // outgoing ripple instead of raising the whole tank.
      float n = distanceSquared / (radius * radius);
      float pulse = exp(-n / 0.68) * (1.0 - n / 0.68);
      state.g = clamp(state.g + uImpacts[i].w * pulse, -8.0, 8.0);
    }
  }
  fragColor = vec4(state, 0.0, 1.0);
}`;

// Everything that moves through the water, once per tick. A dragged finger or
// the swimming duck presses a dent along its path; a sliding stone raises the
// water it pushes into and lowers the water it leaves.
const FORCES = `#version 300 es
precision highp float;
precision highp sampler2D;
uniform sampler2D uState;
uniform sampler2D uSolid;
uniform ivec2 uSize;
uniform vec4 uPaths[8];   // from xy, to xy; for a knock, the stone
uniform vec4 uShapes[8];  // radius, strength, kind: 0 dent, 1 sliding stone, 2 knock, 3 smooth only
uniform int uCount;
uniform float uLevel;     // keeps the mean level from wandering over hours
uniform sampler2D uTotals; // sums of height and velocity, and the open cells
uniform float uRefill;    // 1 = put back the mean level that sliding stones took
uniform float uVelocityScale;
uniform sampler2D uWasSolid; // before the last stone moved
uniform float uSmoothing;    // short ripples die first, as viscosity makes them
out vec4 fragColor;
${STONE}
void main() {
  ivec2 cell = ivec2(gl_FragCoord.xy);
  vec2 state = texelFetch(uState, cell, 0).rg;
  if (texelFetch(uSolid, cell, 0).r < 0.5) {
    bool uncovered = texelFetch(uWasSolid, cell, 0).r > 0.5;
    vec2 total = vec2(0.0);
    float count = 0.0;
    int rings = uncovered ? 5 : 1;
    for (int ring = 0; ring < rings; ring++) {
      int reach = 1 + 3 * ring;
      for (int i = 0; i < 4; i++) {
        ivec2 q = cell + reach * ivec2(i == 0 ? -1 : i == 1 ? 1 : 0, i == 2 ? -1 : i == 3 ? 1 : 0);
        if (q.x < 0 || q.y < 0 || q.x >= uSize.x || q.y >= uSize.y) continue;
        if (texelFetch(uSolid, q, 0).r > 0.5 || texelFetch(uWasSolid, q, 0).r > 0.5) continue;
        float weight = 1.0 / float(reach * reach);
        total += weight * texelFetch(uState, q, 0).rg;
        count += weight;
      }
    }
    // Water closes in behind a stone at the level around it, but at rest:
    // copying its speed too would smear a passing ring into a swell.
    if (uncovered) state = vec2(count > 0.0 ? total.r / count : 0.0, 0.0);
    // Next to a sliding stone the outline jumps a cell at a time; smooth
    // away the jitter that would add.
    float smoothing = uSmoothing;
    vec2 p = (vec2(cell) + 0.5) / float(uSize.y);
    for (int i = 0; i < 8; i++) {
      if (i >= uCount) break;
      if (uShapes[i].z != 1.0 && uShapes[i].z != 3.0) continue;
      float gap = max(length(p - uPaths[i].zw) - uShapes[i].x, 0.0) / 0.06;
      smoothing = max(smoothing, 0.22 * exp(-gap * gap));
    }
    if (!uncovered) state += smoothing * (total - count * state);
    // The same shift everywhere makes no waves.
    vec4 totals = texelFetch(uTotals, ivec2(0), 0);
    state -= uRefill * totals.rg / max(totals.b, 1.0);
  }
  state.r *= uLevel;
  state.g *= uVelocityScale;
  if (texelFetch(uSolid, cell, 0).r < 0.5) {
    vec2 p = (vec2(cell) + 0.5) / float(uSize.y);
    for (int i = 0; i < 8; i++) {
      if (i >= uCount) break;
      vec2 a = uPaths[i].xy;
      vec2 b = uPaths[i].zw;
      float radius = uShapes[i].x;
      if (uShapes[i].z < 0.5) {
        vec2 along = b - a;
        float t = clamp(dot(p - a, along) / max(dot(along, along), 1e-9), 0.0, 1.0);
        vec2 d = p - a - along * t;
        float n = dot(d, d) / (radius * radius);
        // Crest around trough, balanced so the stroke moves no net water.
        float stretch = length(along) / (radius * 1.7725);
        state.g += uShapes[i].y * exp(-n) * (1.0 - n * (1.0 + stretch) / (1.0 + 0.5 * stretch));
      } else if (uShapes[i].z < 1.5) {
        const float width = 0.022;
        float before = max(length(p - a) - radius, 0.0) / width;
        float after = max(length(p - b) - radius, 0.0) / width;
        state.r += uShapes[i].y * (exp(-after * after) - exp(-before * before));
      } else if (uShapes[i].z < 2.5) {
        // A crest hugging the outline with a trough around it, balanced for
        // a ring this size, so only a ring leaves.
        float n = max(stoneAt(p, uPaths[i]).z, 0.0) / radius;
        float balance = (1.7725 * uPaths[i].z + radius) / (uPaths[i].z + 0.8862 * radius);
        state.g += uShapes[i].y * exp(-n * n) * (1.0 - balance * n);
      }
    }
  }
  fragColor = vec4(state, 0.0, 1.0);
}`;

// Adds up a field in 8 x 8 blocks, then the blocks, down to one texel. It
// stays on the GPU, so the frame never waits for it.
const TOTAL = `#version 300 es
precision highp float;
precision highp sampler2D;
uniform sampler2D uSource;
uniform sampler2D uSolid;
uniform int uCells;   // 1: open cells of the height field, 0: blocks
out vec4 fragColor;
void main() {
  ivec2 size = textureSize(uSource, 0);
  ivec2 base = ivec2(gl_FragCoord.xy) * 8;
  vec4 total = vec4(0.0);
  for (int j = 0; j < 8; j++) {
    for (int i = 0; i < 8; i++) {
      ivec2 q = base + ivec2(i, j);
      if (q.x >= size.x || q.y >= size.y) continue;
      vec4 value = texelFetch(uSource, q, 0);
      if (uCells == 0) total += value;
      else if (texelFetch(uSolid, q, 0).r < 0.5) total += vec4(value.rg, 1.0, 0.0);
    }
  }
  fragColor = total;
}`;

// Carries a field over to a new grid. Cubic B-spline weights keep the slopes
// smooth, or the old cells would show in the light; solid cells hold no water
// and are left out.
const CARRY = `#version 300 es
precision highp float;
precision highp sampler2D;
in vec2 vUv;
out vec4 fragColor;
uniform sampler2D uSource;
uniform sampler2D uSolid;
uniform float uWhole;   // 1 = use every cell
vec4 spline(float t) {
  float u = 1.0 - t;
  return vec4(u * u * u, 3.0 * t * t * t - 6.0 * t * t + 4.0, 3.0 * u * u * u - 6.0 * u * u + 4.0, t * t * t) / 6.0;
}
void main() {
  ivec2 size = textureSize(uSource, 0);
  vec2 at = vUv * vec2(size) - 0.5;
  ivec2 base = ivec2(floor(at));
  vec4 across = spline(fract(at.x));
  vec4 down = spline(fract(at.y));
  vec4 total = vec4(0.0);
  float weight = 0.0;
  for (int j = 0; j < 4; j++) {
    for (int i = 0; i < 4; i++) {
      ivec2 q = clamp(base + ivec2(i - 1, j - 1), ivec2(0), size - 1);
      float amount = across[i] * down[j];
      if (uWhole < 0.5) amount *= step(texelFetch(uSolid, q, 0).r, 0.5);
      total += amount * texelFetch(uSource, q, 0);
      weight += amount;
    }
  }
  fragColor = total / max(weight, 1e-4);
}`;

// Analytic starting water: rings already on their way, or the steady wave
// train a driven layout settles into.
const START = `#version 300 es
precision highp float;
precision highp sampler2D;
uniform sampler2D uSolid;
uniform ivec2 uSize;
uniform vec4 uRings[4];     // centre xy, radius, height
uniform int uRingCount;
uniform vec4 uTrain;        // wavenumber, height, wave speed per step, kind: 1 line, 2 points
uniform vec4 uTrainSource;  // line: source position, wall position, portrait; points: both centres
uniform vec4 uTrainSlits;   // both slit centres
out vec4 fragColor;
void main() {
  ivec2 cell = ivec2(gl_FragCoord.xy);
  if (texelFetch(uSolid, cell, 0).r > 0.5) { fragColor = vec4(0.0); return; }
  vec2 p = (vec2(cell) + 0.5) / float(uSize.y);
  float height = 0.0;
  float slope = 0.0; // along the direction of travel
  for (int i = 0; i < 4; i++) {
    if (i >= uRingCount) break;
    const float width = 0.02;
    float x = (length(p - uRings[i].xy) - uRings[i].z) / width;
    float amount = uRings[i].w * sqrt(0.1 / (uRings[i].z + 0.05)) * exp(-x * x);
    height += amount * (1.0 - 2.0 * x * x);
    slope += amount * (4.0 * x * x - 6.0) * x / width;
  }
  float k = uTrain.x;
  if (uTrain.w > 1.5) {
    for (int i = 0; i < 2; i++) {
      float r = max(length(p - (i == 0 ? uTrainSource.xy : uTrainSource.zw)), 0.012);
      float amount = uTrain.y * sqrt(0.1 / r);
      height -= amount * cos(k * r - 0.785);
      slope += amount * k * sin(k * r - 0.785);
    }
  } else if (uTrain.w > 0.5) {
    float s = uTrainSource.z > 0.5 ? p.y : p.x;
    if (s < uTrainSource.y) {
      float r = abs(s - uTrainSource.x);
      height -= uTrain.y * cos(k * r);
      slope += uTrain.y * k * sin(k * r);
    } else {
      for (int i = 0; i < 2; i++) {
        float r = max(length(p - (i == 0 ? uTrainSlits.xy : uTrainSlits.zw)), 0.02);
        float amount = uTrain.y * 0.05 * sqrt(k / (6.283 * r));
        float phase = k * (r + uTrainSource.y - uTrainSource.x) - 0.785;
        height -= amount * cos(phase);
        slope += amount * k * sin(phase);
      }
    }
  }
  fragColor = vec4(height, -uTrain.z * slope, 0.0, 1.0);
}`;

// Adds (or with the opposite blend mode, rubs out) one capsule of hand-drawn
// wall in a distance map.
const WALL = `#version 300 es
precision highp float;
in vec2 vUv;
out vec4 fragColor;
uniform vec4 uPath;
uniform float uAspect;
uniform float uRadius;
uniform float uErase;
void main() {
  vec2 p = vec2(vUv.x * uAspect, vUv.y);
  vec2 along = uPath.zw - uPath.xy;
  float t = clamp(dot(p - uPath.xy, along) / max(dot(along, along), 1e-9), 0.0, 1.0);
  float d = length(p - uPath.xy - along * t) - uRadius;
  // Steep when erasing, so no trace of the old outline shades the floor.
  fragColor = vec4(mix(d, -4.0 * d, uErase), 0.0, 0.0, 1.0);
}`;

const NOISE = `
float hash(vec2 p) { return fract(sin(dot(p, vec2(127.1, 311.7))) * 43758.5453); }
float noise(vec2 p) {
  vec2 i = floor(p);
  vec2 f = fract(p);
  f = f * f * (3.0 - 2.0 * f);
  return mix(mix(hash(i), hash(i + vec2(1.0, 0.0)), f.x), mix(hash(i + vec2(0.0, 1.0)), hash(i + 1.0), f.x), f.y);
}`;

// Stones and walls as a map of (distance to the waterline, height above the
// water, 1 = masonry, mottling). Redrawn only when something moves. The
// shapes here must match solidDistance() below.
const TERRAIN = `#version 300 es
precision highp float;
precision highp sampler2D;
in vec2 vUv;
out vec4 fragColor;
uniform sampler2D uWalls;
uniform float uAspect;
uniform float uPortrait;
uniform int uKind;        // 0 none, 1 ellipse, 2 double slit, 3 dish
uniform vec4 uShape;      // ellipse: semi-axes; slits: wall, spacing, width; dish: vertex, focal length, half aperture
uniform vec4 uStones[8];  // centre xy, radius, seed
uniform int uStoneCount;
${NOISE}
${STONE}
void main() {
  vec2 p = vec2(vUv.x * uAspect, vUv.y);
  // Along and across the long side, so portrait screens get the same layout.
  vec2 q = uPortrait < 0.5 ? vec2(p.x, p.y - 0.5) : vec2(p.y, p.x - uAspect * 0.5);
  float wall = texture(uWalls, vUv).r;
  if (uKind == 1) {
    vec2 e = vec2(q.x - (uPortrait < 0.5 ? uAspect : 1.0) * 0.5, q.y);
    float k0 = length(e / uShape.xy);
    float k1 = length(e / (uShape.xy * uShape.xy));
    wall = min(wall, k0 * (1.0 - k0) / max(k1, 1e-4));
  } else if (uKind == 2) {
    float y = abs(q.y);
    float gap = abs(y - uShape.y * 0.5) - uShape.z * 0.5;
    wall = min(wall, max(abs(q.x - uShape.x) - 0.011, -gap));
  } else if (uKind == 3) {
    float s = (q.x - uShape.x + q.y * q.y / (4.0 * uShape.y)) / sqrt(1.0 + pow(q.y / (2.0 * uShape.y), 2.0));
    wall = min(wall, max(abs(s - 0.018) - 0.018, abs(q.y) - uShape.z));
  }
  float mottle = noise(p * 40.0) * 0.55 + noise(p * 95.0) * 0.3 + noise(p * 210.0) * 0.15;
  vec4 result = vec4(wall, 0.022 * smoothstep(0.0, 0.007, -wall) + 0.0008 * mottle, 1.0, mottle);
  for (int i = 0; i < 8; i++) {
    if (i >= uStoneCount) break;
    vec4 stone = uStones[i];
    vec3 at = stoneAt(p, stone);
    float distance = at.z;
    if (distance < result.x) {
      float inside = clamp(-distance / stone.z, 0.0, 1.0);
      vec2 grain = at.xy + stone.w * 3.0;
      float bumps = noise(grain * 26.0) * 0.6 + noise(grain * 62.0) * 0.28 + noise(grain * 140.0) * 0.12;
      float dome = sqrt(max(0.0, 1.0 - (1.0 - inside) * (1.0 - inside)));
      result = vec4(distance, stone.z * (0.62 * dome + 0.16 * bumps * dome), 0.0, bumps);
    }
  }
  fragColor = result;
}`;

const SOLID = `#version 300 es
precision highp float;
precision highp sampler2D;
in vec2 vUv;
out vec4 fragColor;
uniform sampler2D uTerrain;
void main() { fragColor = vec4(texture(uTerrain, vUv).r < 0.0 ? 1.0 : 0.0); }`;

// Height, slope, and the area change of a light patch refracted at each cell:
// det(I + D H) with H the matrix of second derivatives.
const SURFACE = `#version 300 es
precision highp float;
precision highp sampler2D;
uniform sampler2D uState;
uniform sampler2D uSolid;
uniform ivec2 uSize;
uniform float uDepth;
out vec4 fragColor;
float heightAt(ivec2 p, float fallback) {
  if (p.x < 0 || p.y < 0 || p.x >= uSize.x || p.y >= uSize.y || texelFetch(uSolid, p, 0).r > 0.5) return fallback;
  return texelFetch(uState, p, 0).r;
}
void main() {
  ivec2 p = ivec2(gl_FragCoord.xy);
  if (texelFetch(uSolid, p, 0).r > 0.5) { fragColor = vec4(0.0, 0.0, 0.0, 1.0); return; }
  float c = texelFetch(uState, p, 0).r;
  float l = heightAt(p + ivec2(-1, 0), c);
  float r = heightAt(p + ivec2(1, 0), c);
  float u = heightAt(p + ivec2(0, -1), c);
  float d = heightAt(p + ivec2(0, 1), c);
  float lu = heightAt(p + ivec2(-1, -1), c);
  float ru = heightAt(p + ivec2(1, -1), c);
  float ld = heightAt(p + ivec2(-1, 1), c);
  float rd = heightAt(p + ivec2(1, 1), c);
  float n = float(uSize.y);
  vec2 slope = vec2((r - l) * 2.0 + ru - lu + rd - ld, (d - u) * 2.0 + ld - lu + rd - ru) * n / 8.0;
  float xx = ((l + r - 2.0 * c) * 2.0 + lu + ru - 2.0 * u + ld + rd - 2.0 * d) * n * n / 4.0;
  float yy = ((u + d - 2.0 * c) * 2.0 + lu + ld - 2.0 * l + ru + rd - 2.0 * r) * n * n / 4.0;
  float xy = (rd + lu - ru - ld) * n * n / 4.0;
  fragColor = vec4(c, slope, (1.0 + uDepth * xx) * (1.0 + uDepth * yy) - uDepth * uDepth * xy * xy);
}`;

const STRENGTH = `#version 300 es
precision highp float;
precision highp sampler2D;
in vec2 vUv;
out vec4 fragColor;
uniform sampler2D uStrength;
uniform sampler2D uState;
uniform float uBlend;
void main() {
  float height = texture(uState, vUv).r;
  fragColor = vec4(mix(texture(uStrength, vUv).r, height * height * 1e6, uBlend), 0.0, 0.0, 1.0);
}`;

const DISPLAY = `#version 300 es
precision highp float;
precision highp sampler2D;
in vec2 vUv;
out vec4 fragColor;
uniform sampler2D uSurface;
uniform sampler2D uTerrain;
uniform sampler2D uStrength;
uniform float uAspect;
uniform float uDepth;
uniform vec2 uTexel;       // terrain texel, uv
uniform float uPixel;      // one screen pixel, tank heights
uniform int uView;         // 0 sunlight, 1 crests and troughs, 2 average strength
uniform float uReference;  // typical wave height, for the two measuring views
uniform float uTint;
uniform vec4 uMarks;       // floor rosettes: both centres
uniform float uMarkCount;
uniform float uLane;       // the dark band of tiles
uniform vec4 uDuck;        // xy, heading, size (0 = no duck)
uniform vec4 uBuoys;       // both centres
uniform float uBuoyCount;
uniform vec4 uPaddle;      // centre xy, half size xy (0 = none)
${NOISE}
const vec3 SUN = vec3(-0.46, -0.58, 0.67);
const vec2 SHADOW = vec2(0.62, 0.78);

// Pool tiles: small mosaic with a darker band around the edge.
vec3 tiles(vec2 p) {
  const float size = 0.044;
  vec2 room = vec2(uAspect, 1.0);
  vec2 grid = (p - room * 0.5) / size + 0.5;
  vec2 cell = floor(grid);
  vec2 f = abs(fract(grid) - 0.5);
  float tone = hash(cell);
  vec3 color = mix(vec3(0.22, 0.61, 0.72), vec3(0.37, 0.74, 0.81), tone);
  color = mix(color, vec3(0.52, 0.84, 0.86), step(0.93, hash(cell + 17.0)));
  vec2 rim = room * 0.5 / size - abs(cell);
  float band = min(rim.x, rim.y);
  float lane = uLane * step(1.0, band) * step(band, 2.0);
  color = mix(color, mix(vec3(0.05, 0.28, 0.50), vec3(0.10, 0.40, 0.62), tone), lane * 0.85);
  for (int i = 0; i < 2; i++) {
    if (float(i) >= uMarkCount) break;
    float r = length(p - (i == 0 ? uMarks.xy : uMarks.zw));
    float ring = smoothstep(0.004, 0.0, abs(r - 0.036) - 0.006) + smoothstep(0.004, 0.0, r - 0.010);
    color = mix(color, vec3(0.86, 0.36, 0.16), min(ring, 1.0) * 0.9);
  }
  float soft = uPixel / size;
  float grout = smoothstep(0.465 - soft, 0.475 + soft * 0.5, max(f.x, f.y));
  return mix(color, vec3(0.87, 0.93, 0.88), grout * 0.75);
}

// Lights a rounded object: colour, surface normal, and a soft highlight.
vec3 shade(vec3 color, vec3 normal, float gloss) {
  float sun = max(dot(normal, normalize(SUN)), 0.0);
  float shine = pow(max(dot(normal, normalize(normalize(SUN) + vec3(0.0, 0.0, 1.0))), 0.0), 60.0) * gloss;
  return color * (vec3(0.34, 0.42, 0.50) + vec3(0.92, 0.86, 0.74) * sun) + shine;
}

vec3 bump(vec2 d, vec2 radius) {
  vec2 e = d / radius;
  return normalize(vec3(0.8 * e / radius * min(radius.x, radius.y), sqrt(max(1.0 - dot(e, e), 0.0)) + 0.25));
}

float ellipse(vec2 d, vec2 radius) {
  float k = length(d / radius);
  return k * (k - 1.0) / max(length(d / (radius * radius)), 1e-3);
}

void main() {
  vec2 uv = vec2(vUv.x, 1.0 - vUv.y);
  vec2 p = vec2(uv.x * uAspect, uv.y);
  vec2 toUv = vec2(1.0 / uAspect, 1.0);
  vec4 surface = texture(uSurface, uv);
  vec2 slope = surface.gb;
  vec4 terrain = texture(uTerrain, uv);

  // The floor point seen through the tilted surface.
  vec2 floorPoint = p + slope * uDepth;
  vec2 floorUv = floorPoint * toUv;
  float shore = texture(uTerrain, floorUv).r;
  // Light squeezed into a smaller area is brighter by as much. Past the focus
  // (negative area) rays from several patches cross; instead of adding them
  // up, that part is a plain bright band that dims slowly with distance from
  // the focus. Water bends blue a little more than red.
  vec3 area = 1.0 + (surface.a - 1.0) * vec3(0.96, 1.0, 1.04);
  vec3 light = 1.0 / max(area, 0.14 - 0.056 * min(area, 0.0));
  // Slopes are unreliable in the last two cells before a stepped outline.
  float margin = 2.0 / float(textureSize(uSurface, 0).y);
  light = mix(vec3(1.0), light, smoothstep(margin, margin + 0.008, min(shore, terrain.r)));

  float behind = min(texture(uTerrain, (floorPoint - SHADOW * 0.030) * toUv).r, texture(uTerrain, (floorPoint - SHADOW * 0.052) * toUv).r + 0.004);
  float sun = smoothstep(-0.008, 0.010, behind);
  float contact = 0.55 + 0.45 * smoothstep(0.0, 0.045, shore);
  if (uDuck.w > 0.0) {
    vec2 d = floorPoint - uDuck.xy - SHADOW * 0.04;
    sun *= 0.25 + 0.75 * smoothstep(0.6, 1.25, length(d) / uDuck.w);
  }
  for (int i = 0; i < 2; i++) {
    if (float(i) >= uBuoyCount) break;
    vec2 d = floorPoint - (i == 0 ? uBuoys.xy : uBuoys.zw) - SHADOW * 0.032;
    sun *= 0.25 + 0.75 * smoothstep(0.014, 0.032, length(d));
  }

  vec3 color = tiles(floorPoint) * contact * (vec3(0.20, 0.33, 0.42) + vec3(0.84, 0.72, 0.56) * light * sun);
  color *= vec3(0.80, 0.97, 1.0) - vec3(0.20, 0.09, 0.05) * smoothstep(0.1, 1.0, uv.y);
  // The stone carries on below the waterline.
  float skirt = (1.0 - smoothstep(0.0, 0.020, terrain.r)) * (1.0 - terrain.b);
  color = mix(color, vec3(0.13, 0.25, 0.27) * (0.8 + 0.3 * light.g * sun), skirt * 0.8);
  // Surface reflections: a faint sky sheen, and glints where the slope
  // mirrors the sun into the eye.
  color += vec3(0.75, 0.88, 1.0) * clamp(0.05 + dot(slope, vec2(0.30, 0.38)), 0.0, 0.35);
  vec2 miss = slope - vec2(0.17, 0.22);
  color += vec3(1.0, 0.97, 0.88) * 0.9 * exp(-dot(miss, miss) * 160.0);
  color *= 1.0 + uTint * clamp(surface.r / uReference, -1.0, 1.0);

  if (uView == 1) {
    float level = clamp(surface.r / uReference, -2.0, 2.0) * 0.5;
    level = level / (1.0 + 0.45 * abs(level)) * 1.35;
    vec3 calm = vec3(0.12, 0.34, 0.47);
    color = level > 0.0 ? mix(calm, vec3(1.0, 0.95, 0.80), level) : mix(calm, vec3(0.01, 0.03, 0.14), -level);
    color += clamp(dot(slope, vec2(0.30, 0.38)), -0.1, 0.1);
  } else if (uView == 2) {
    float level = sqrt(max(texture(uStrength, uv).r, 0.0)) * 1e-3 / uReference;
    level = 1.0 - exp(-level * 1.7);
    color = mix(vec3(0.03, 0.02, 0.11), vec3(0.48, 0.09, 0.42), smoothstep(0.0, 0.40, level));
    color = mix(color, vec3(0.98, 0.50, 0.20), smoothstep(0.33, 0.68, level));
    color = mix(color, vec3(1.0, 0.96, 0.74), smoothstep(0.62, 0.95, level));
  }

  float edge = max(uPixel, 0.0012);
  float rock = smoothstep(edge, -edge, terrain.r);
  if (rock > 0.0) {
    vec2 h = uTexel * 1.5;
    vec2 rise = vec2(texture(uTerrain, uv + vec2(h.x, 0.0)).g - texture(uTerrain, uv - vec2(h.x, 0.0)).g,
      texture(uTerrain, uv + vec2(0.0, h.y)).g - texture(uTerrain, uv - vec2(0.0, h.y)).g) / (2.0 * h.y);
    vec3 normal = normalize(vec3(-rise, 1.0));
    vec3 stone;
    if (terrain.b > 0.5) {
      stone = mix(vec3(0.68, 0.60, 0.49), vec3(0.88, 0.81, 0.69), terrain.a);
      if (terrain.r < -0.026) {
        // Paving behind the coping.
        vec2 slab = p / vec2(0.13, 0.085);
        slab.x += 0.5 * mod(floor(slab.y), 2.0);
        vec2 joint = abs(fract(slab) - 0.5);
        stone *= 0.80 + 0.12 * hash(floor(slab));
        stone *= 1.0 - 0.35 * smoothstep(0.475, 0.49, max(joint.x, joint.y));
      }
    } else {
      stone = mix(vec3(0.33, 0.36, 0.37), vec3(0.67, 0.66, 0.61), smoothstep(0.2, 0.85, terrain.a));
      stone = mix(stone, vec3(0.40, 0.47, 0.32), 0.45 * smoothstep(0.55, 0.8, noise(p * 17.0)));
    }
    // Wet and dark at the waterline.
    stone *= mix(0.42, 1.0, smoothstep(0.0, 0.012, -terrain.r));
    vec3 lit = shade(stone, normal, 0.10);
    if (uView > 0) lit = mix(lit, vec3(dot(lit, vec3(0.33))), 0.8) * 0.62;
    color = mix(color, lit, rock);
  }

  if (uPaddle.z > 0.0) {
    vec2 d = abs(p - uPaddle.xy) - uPaddle.zw;
    float shape = max(d.x, d.y);
    float across = uPaddle.z < uPaddle.w ? (p.x - uPaddle.x) / uPaddle.z : (p.y - uPaddle.y) / uPaddle.w;
    float grain = noise(uPaddle.z < uPaddle.w ? p * vec2(300.0, 14.0) : p * vec2(14.0, 300.0));
    vec3 wood = mix(vec3(0.42, 0.24, 0.12), vec3(0.72, 0.47, 0.25), grain) * (1.0 - 0.45 * across * across);
    color = mix(color, wood, smoothstep(edge, -edge, shape));
  }

  for (int i = 0; i < 2; i++) {
    if (float(i) >= uBuoyCount) break;
    vec2 centre = i == 0 ? uBuoys.xy : uBuoys.zw;
    vec2 tilt = texture(uSurface, centre * toUv).gb;
    vec2 d = p - centre;
    float r = length(d);
    if (r < 0.03) {
      vec3 paint = mix(vec3(0.90, 0.20, 0.13), vec3(0.97, 0.95, 0.90), smoothstep(edge, -edge, abs(length(d + tilt * 0.02) - 0.0125) - 0.0035));
      color = mix(color, shade(paint, bump(d, vec2(0.024)), 0.5), smoothstep(edge, -edge, r - 0.022));
    }
  }

  if (uDuck.w > 0.0) {
    vec2 tilt = texture(uSurface, uDuck.xy * toUv).gb;
    vec2 d = (p - uDuck.xy) / uDuck.w;
    float c = cos(uDuck.z);
    float s = sin(uDuck.z);
    d = vec2(c * d.x + s * d.y, c * d.y - s * d.x);
    if (dot(d, d) < 4.0) {
      float blur = edge / uDuck.w;
      mat2 turn = mat2(c, s, -s, c);
      vec3 yellow = vec3(1.0, 0.76, 0.08);
      // Body, pinched toward the tail.
      vec2 b = d + vec2(0.10, 0.0);
      b.y /= 0.80 + 0.20 * smoothstep(-1.1, 0.2, b.x);
      float body = ellipse(b, vec2(1.0, 0.72));
      vec3 normal = bump(b, vec2(1.0, 0.72));
      normal.xy = turn * normal.xy;
      vec3 paint = shade(yellow, normalize(normal - vec3(tilt, 0.0)), 0.25);
      for (float side = -1.0; side < 2.0; side += 2.0) {
        vec2 w = d - vec2(-0.30, 0.40 * side);
        float wing = ellipse(w, vec2(0.52, 0.22));
        vec3 wingNormal = bump(w, vec2(0.52, 0.22));
        wingNormal.xy = turn * wingNormal.xy;
        paint = mix(paint, shade(vec3(1.0, 0.70, 0.04), wingNormal, 0.2), smoothstep(blur, -blur, wing));
      }
      color = mix(color, paint, smoothstep(blur, -blur, body));
      vec2 beak = d - vec2(0.98, 0.0);
      color = mix(color, shade(vec3(1.0, 0.38, 0.06), normalize(vec3(turn * (beak * vec2(0.5, 1.6)), 1.0)), 0.3), smoothstep(blur, -blur, ellipse(beak, vec2(0.26, 0.20))));
      vec2 head = d - vec2(0.52, 0.0);
      vec3 headNormal = bump(head, vec2(0.46));
      headNormal.xy = turn * headNormal.xy;
      float headShape = length(head) - 0.46;
      color = mix(color, color * 0.72, smoothstep(0.16, 0.0, length(head + vec2(0.08, 0.0)) - 0.46) * step(body, 0.0));
      color = mix(color, shade(vec3(1.0, 0.82, 0.16), headNormal, 0.4), smoothstep(blur, -blur, headShape));
      float eyes = length(vec2(head.x - 0.20, abs(head.y) - 0.25)) - 0.065;
      color = mix(color, vec3(0.05, 0.05, 0.07), smoothstep(blur, -blur, eyes));
    }
  }
  // Roll the brightest caustics off instead of clipping them.
  color = mix(color, 1.0 - 0.28 * exp(-(color - 0.72) / 0.28), step(0.72, color));
  fragColor = vec4(color, 1.0);
}`;

// Stone positions are uv; radii are tank heights on a landscape screen.
const LAYOUTS = {
  garden: {
    label: "Stone garden",
    duck: true,
    rain: 45,
    depth: 0.062, // a deeper pool gathers the light of low waves better
    stones: [
      { x: 0.25, y: 0.29, radius: 0.088, seed: 0.7 },
      { x: 0.76, y: 0.36, radius: 0.108, seed: 2.3 },
      { x: 0.83, y: 0.54, radius: 0.046, seed: 4.1 },
      { x: 0.36, y: 0.77, radius: 0.066, seed: 5.2 },
      { x: 0.235, y: 0.79, radius: 0.036, seed: 1.4 },
    ],
  },
  ellipse: { label: "Whispering pool", kind: 1, pace: 1.5, rain: 0 },
  slits: { label: "Double slit", kind: 2, open: true, period: 0.34, crest: 0.0012, rain: 0 },
  sources: { label: "Two sources", open: true, period: 0.36, crest: 0.0007, rain: 0 },
  dish: { label: "Dish mirror", kind: 3, open: true, period: 0.34, crest: 0.0006, rain: 0 },
};
const LAYOUT_KEYS = Object.keys(LAYOUTS);

export function pointInObstacle(u, v, shape, aspect) {
  if (shape.type === "box") return Math.abs(u - shape.x) <= shape.w * 0.5 && Math.abs(v - shape.y) <= shape.h * 0.5;
  const dx = (u - shape.x) * aspect;
  const dy = v - shape.y;
  if (shape.type === "circle") return dx * dx + dy * dy <= shape.radius * shape.radius;
  const cosine = Math.cos(shape.rotation || 0);
  const sine = Math.sin(shape.rotation || 0);
  const localX = dx * cosine + dy * sine;
  const localY = -dx * sine + dy * cosine;
  const halfLength = Math.max(0, shape.length * 0.5 - shape.width * 0.5);
  const distanceX = localX - clamp(localX, -halfLength, halfLength);
  return distanceX * distanceX + localY * localY <= (shape.width * 0.5) ** 2;
}

// The GPU height field. Mirrors the WaveTank API in wave-core.js.
export class WaveField {
  constructor(glx, columns, rows) {
    this.glx = glx;
    this.columns = columns;
    this.rows = rows;
    this.stepProgram = glx.program(STEP);
    this.impactProgram = glx.program(IMPACT);
    this.state = glx.double(columns, rows, { format: "rg32f", filter: "linear" });
    this.mask = new Uint8Array(columns * rows);
    this.solid = glx.texture(columns, rows, { format: "r8", filter: "linear", data: this.mask });
    this.pendingImpacts = [];
    this.sources = [];
    this.sponge = 0;
  }

  rasterizeSolids(isSolid) {
    const aspect = this.columns / this.rows;
    for (let y = 0; y < this.rows; y += 1) {
      for (let x = 0; x < this.columns; x += 1) {
        this.mask[y * this.columns + x] = isSolid((x + 0.5) / this.columns, (y + 0.5) / this.rows, aspect) ? 255 : 0;
      }
    }
    this.glx.upload(this.solid, this.columns, this.rows, "r8", this.mask);
    this.clear();
  }

  isSolidAt(u, v) {
    const x = clamp(Math.floor(u * this.columns), 0, this.columns - 1);
    const y = clamp(Math.floor(v * this.rows), 0, this.rows - 1);
    return this.mask[y * this.columns + x] !== 0;
  }

  clear() {
    const gl = this.glx.gl;
    for (const target of [this.state.read, this.state.write]) {
      gl.bindFramebuffer(gl.FRAMEBUFFER, target.fbo);
      gl.clearColor(0, 0, 0, 0);
      gl.clear(gl.COLOR_BUFFER_BIT);
    }
    this.pendingImpacts.length = 0;
  }

  impact(u, v, amplitude = 1, radius = 0.03) {
    this.pendingImpacts.push([u, v, radius, amplitude]);
  }

  flushImpacts() {
    const queue = this.pendingImpacts;
    const packed = new Float32Array(32);
    for (let start = 0; start < queue.length; start += 8) {
      const count = Math.min(8, queue.length - start);
      for (let k = 0; k < count; k += 1) packed.set(queue[start + k], k * 4);
      this.glx.draw(this.impactProgram, {
        uState: this.state, uSolid: this.solid, uSize: [this.columns, this.rows], uImpacts: packed, uCount: count,
      }, this.state.write);
      this.state.swap();
    }
    queue.length = 0;
  }

  step(propagation = 0.23, damping = 0.994, sourceDrive = 0) {
    this.flushImpacts();
    const packed = new Float32Array(16);
    this.sources.forEach((source, index) => packed.set([source.x, source.y, source.radius, source.horizontal ? 2 : source.line ? 1 : 0], index * 4));
    this.glx.draw(this.stepProgram, {
      uState: this.state,
      uSolid: this.solid,
      uSize: [this.columns, this.rows],
      uPropagation: clamp(propagation, 0.02, 0.31), // inside the explicit scheme's CFL limit
      uDamping: clamp(damping, 0.9, 1),
      uSponge: this.sponge,
      uSources: packed,
      uSourceCount: this.sources.length,
      uSourceDrive: sourceDrive,
    }, this.state.write);
    this.state.swap();
  }

  read() {
    this.flushImpacts();
    return this.glx.readPixels(this.state.read);
  }

  dispose() {
    this.glx.dispose(this.state, this.solid, this.stepProgram, this.impactProgram);
  }
}

const REFRACTION = 0.055;    // water depth × (1 - 1/1.33): how far a unit slope shifts a ray
const WALL_RADIUS = 0.013;
const GUIDE = 64;            // coarse grid the duck uses to see drawn walls
const STONE_GAP = 0.008;     // water left between stones, so they never fuse
const EDGE_GAP = 0.005;
const SHOVE_PASSES = 8;
const SMOOTHEST = 0.2;       // of that difference one pass may take
const WOBBLE = 0.32;         // seconds a tapped stone rocks
// The duck's outline as circles along its length: position, radius, in body
// sizes. The first reaches the tip of the beak.
const HULL = [[0.80, 0.50], [0.10, 0.74], [-0.60, 0.56]];

// A stone's outline in its own frame, as a multiple of its radius.
function outline(seed, angle) {
  return 1 + 0.06 * Math.sin(2 * angle + seed * 3) + 0.045 * Math.sin(3 * angle + seed * 7) + 0.02 * Math.sin(5 * angle + seed * 5);
}

function stoneDistance(stone, x, y) {
  const cosine = Math.cos(stone.seed);
  const sine = Math.sin(stone.seed);
  const dx = cosine * (x - stone.x) + sine * (y - stone.y);
  const dy = (cosine * (y - stone.y) - sine * (x - stone.x)) * 1.22;
  return Math.hypot(dx, dy) - stone.radius * outline(stone.seed, Math.atan2(dy, dx));
}

// Points on the outline, relative to the centre, and the box around them.
function traceStone(stone) {
  const cosine = Math.cos(stone.seed);
  const sine = Math.sin(stone.seed);
  stone.rim = Array.from({ length: 32 }, (_, index) => {
    const angle = (index / 32) * Math.PI * 2;
    const reach = stone.radius * outline(stone.seed, angle);
    const x = reach * Math.cos(angle);
    const y = (reach * Math.sin(angle)) / 1.22;
    return [cosine * x - sine * y, sine * x + cosine * y];
  });
  const xs = stone.rim.map((point) => point[0]);
  const ys = stone.rim.map((point) => point[1]);
  stone.box = [Math.min(...xs), Math.max(...xs), Math.min(...ys), Math.max(...ys)];
}

// Clear water between two stones, negative where they overlap.
function stoneGap(a, b) {
  let gap = 1;
  for (const [x, y] of b.rim) gap = Math.min(gap, stoneDistance(a, b.x + x, b.y + y));
  for (const [x, y] of a.rim) gap = Math.min(gap, stoneDistance(b, a.x + x, a.y + y));
  return gap;
}

function fieldSize(env) {
  const grid = env.tier.waveGrid;
  const snap = (value) => Math.max(96, Math.round(value / 16) * 16);
  return env.aspect >= 1 ? { columns: grid, rows: snap(grid / env.aspect) } : { columns: snap(grid * env.aspect), rows: grid };
}

class RippleInstance {
  constructor(env) {
    this.env = env;
    const { glx } = env;
    this.glx = glx;
    this.buildGrid(env);
    this.programs = {
      forces: glx.program(FORCES),
      total: glx.program(TOTAL),
      carry: glx.program(CARRY),
      start: glx.program(START),
      wall: glx.program(WALL),
      terrain: glx.program(TERRAIN),
      solid: glx.program(SOLID),
      surface: glx.program(SURFACE),
      strength: glx.program(STRENGTH),
      display: glx.program(DISPLAY),
    };
    this.guide = new Uint8Array(GUIDE * GUIDE);
    this.strokes = new Map();
    this.applyLayout();
  }

  // Everything whose size follows the grid.
  buildGrid(env) {
    const { glx } = this;
    const { columns, rows } = fieldSize(env);
    this.aspect = columns / rows;
    this.portrait = env.aspect < 1;
    this.unit = Math.min(1, this.aspect * 1.2);
    this.field = new WaveField(glx, columns, rows);
    // Walls and stones are drawn on the GPU, so the field's own mask texture
    // is replaced by one that can be a render target.
    glx.dispose(this.field.solid);
    this.solidPair = glx.double(columns, rows, { format: "r8" });

    const detail = clamp(2048 / Math.max(columns, rows), 1, 2);
    const size = [Math.round(columns * detail), Math.round(rows * detail)];
    this.terrain = glx.target(size[0], size[1], { format: "rgba16f" });
    this.walls = glx.target(size[0], size[1], { format: "r16f" });
    this.surface = glx.target(columns, rows, { format: "rgba16f" });
    this.strength = glx.double(columns, rows, { format: "r16f" });
    this.sums = [];
    for (let width = columns, height = rows; width > 1 || height > 1;) {
      width = Math.ceil(width / 8);
      height = Math.ceil(height / 8);
      this.sums.push(glx.target(width, height, { format: "rgba32f", filter: "nearest" }));
    }
  }

  gridResources() {
    return [this.solidPair, this.terrain, this.walls, this.surface, this.strength, ...this.sums];
  }

  get params() {
    return this.env.params;
  }

  get layout() {
    return LAYOUTS[this.params.layout] || LAYOUTS.garden;
  }

  // ------------------------------------------------------------- layout

  // (along, across) the long side to tank coordinates.
  place(s, t) {
    return this.portrait ? [this.aspect * 0.5 + t, s] : [s, 0.5 + t];
  }

  get long() {
    return this.portrait ? 1 : this.aspect;
  }

  applyLayout() {
    const { aspect, layout, unit } = this;
    this.time = 0;
    this.ticks = 0;
    this.settled = 0;
    this.phase = 0;
    this.velocityScale = 1;
    this.queue = [];
    this.splashes = [];
    this.nextRain = 0;
    this.random = createRandom(17);
    this.quietUntil = 0;
    this.burstCount = 0;
    this.strokes.clear();
    this.guide.fill(0);
    this.stones = (layout.stones || []).map((stone) => {
      const at = { x: stone.x * aspect, y: stone.y, radius: stone.radius * unit, seed: stone.seed };
      return { ...at, goalX: at.x, goalY: at.y, swayX: 0, swayY: 0, knock: null, shove: Infinity };
    });
    this.stones.forEach(traceStone);
    this.separateStones(); // narrow screens squeeze the garden
    this.walled = false;
    this.duck = layout.duck
      ? { x: aspect * 0.42, y: 0.60, heading: -0.5, spin: 0, size: 0.043 * Math.sqrt(unit), fromX: 0, fromY: 0, since: 0, target: null, held: null }
      : null;
    this.buoys = [];
    if (this.params.layout === "sources") {
      this.buoys = [-0.09, 0.09].map((t) => {
        const [x, y] = this.place(this.long * 0.42, t);
        return { x, y, goalX: x, goalY: y };
      });
    }
    this.placeFixtures();

    const gl = this.glx.gl;
    gl.bindFramebuffer(gl.FRAMEBUFFER, this.walls.fbo);
    gl.clearColor(1, 0, 0, 1);
    gl.clear(gl.COLOR_BUFFER_BIT);
    this.field.sponge = layout.open ? 0.22 : 0;
    this.placeSources();
    this.updateTerrain();
    this.wasSolid = this.solidPair.read;
    this.updatePace();
    this.velocityScale = 1; // the new water is made for the new pace
    this.startWater();
    this.freshStrength = true;
  }

  // The masonry and paddle of a layout, for the current pool shape.
  placeFixtures() {
    const { aspect, layout, long } = this;
    const wide = this.portrait ? aspect : 1;
    this.shape = [0, 0, 0, 0];
    this.foci = [];
    this.paddle = null;
    if (layout.kind === 1) {
      const a = Math.min(0.475 * long, 0.47 * wide * 1.28);
      const b = a / 1.28;
      const c = Math.sqrt(a * a - b * b);
      this.shape = [a, b, 0, 0];
      this.foci = [this.place(long * 0.5 - c, 0), this.place(long * 0.5 + c, 0)];
      this.travel = 2 * a;
    } else if (layout.kind === 2) {
      this.shape = [long * 0.24, 0.18, 0.056, 0];
    } else if (layout.kind === 3) {
      const focal = 0.26 * wide;
      this.shape = [long * 0.86, focal, 0.42 * wide, 0];
      this.foci = [this.place(long * 0.86 - focal, 0)];
    }
    if (layout.kind >= 2) this.paddle = { at: 0.05 };
  }

  placeSources() {
    const { aspect } = this;
    if (this.paddle) {
      this.field.sources = [this.portrait
        ? { x: 0.5, y: this.paddle.at, radius: 0.014, horizontal: true }
        : { x: this.paddle.at / aspect, y: 0.5, radius: 0.014, line: true }];
    } else {
      this.field.sources = this.buoys.map((buoy) => ({ x: buoy.x / aspect, y: buoy.y, radius: 0.016 }));
    }
  }

  // Wave speed is set in tank heights per second; the grid decides how many
  // stable steps that takes per tick, so every tier runs at the same pace.
  updatePace() {
    this.speed = (this.params.speed / 100) * (this.layout.pace || 1);
    const cells = (this.speed * this.field.rows) / 60;
    const steps = Math.max(1, Math.ceil(cells / 0.53));
    if (this.stepsPerTick) this.velocityScale *= this.stepsPerTick / steps;
    this.stepsPerTick = steps;
    this.propagation = (cells / steps) ** 2;
    // Mirrors and steady waves need reach: their pools lose height more slowly.
    const life = this.params.life * (this.layout.kind || this.layout.period ? 2.5 : 1);
    this.damping = Math.exp(-1 / (30 * life * steps));
    // Shorter waves are sharper lenses, so they are driven lower.
    this.crest = (this.layout.crest || 0) * (this.speed / 0.16) ** 1.5;
    this.drive = 0;
    if (!this.layout.period) return;
    // Source strength that gives the chosen crest height in open water.
    const omega = (Math.PI * 2) / this.layout.period;
    const k = omega / this.speed;
    const radius = this.field.sources[0].radius;
    const spread = Math.exp((k * radius) ** 2 / 4);
    const force = this.paddle
      ? (2 * this.speed * omega * this.crest * spread) / (radius * Math.sqrt(Math.PI))
      : (4 * this.speed ** 2 * this.crest * Math.sqrt(Math.PI * k * 0.05) * spread) / (Math.PI * radius * radius);
    this.drive = force / (60 * steps) ** 2;
    this.phaseStep = omega / (60 * steps);
  }

  startWater() {
    const { layout, aspect } = this;
    const rings = [];
    if (layout.duck) {
      rings.push([0.55 * aspect, 0.22, 0.13, 0.0021], [0.60 * aspect, 0.80, 0.09, 0.0022], [0.10 * aspect, 0.52, 0.05, 0.0020], [0.86 * aspect, 0.86, 0.03, 0.0018]);
    } else if (layout.kind === 1) {
      rings.push([...this.foci[0], 0.10, 0.0020]);
    }
    const packed = new Float32Array(16);
    rings.forEach((ring, index) => packed.set(ring, index * 4));
    const k = layout.period ? (Math.PI * 2) / (layout.period * this.speed) : 0;
    const slits = layout.kind === 2 ? [...this.place(this.shape[0], -this.shape[1] / 2), ...this.place(this.shape[0], this.shape[1] / 2)] : [0, 0, 0, 0];
    const sources = this.paddle
      ? [this.paddle.at, layout.kind === 2 ? this.shape[0] : 9, this.portrait ? 1 : 0, 0]
      : this.buoys.flatMap((buoy) => [buoy.x, buoy.y]);
    this.field.clear();
    this.glx.draw(this.programs.start, {
      uSolid: this.field.solid,
      uSize: [this.field.columns, this.field.rows],
      uRings: packed,
      uRingCount: rings.length,
      uTrain: [k, this.crest, this.speed / (60 * this.stepsPerTick), layout.period ? (this.paddle ? 1 : 2) : 0],
      uTrainSource: sources.length ? sources : [0, 0, 0, 0],
      uTrainSlits: slits,
    }, this.field.state.write);
    this.field.state.swap();
    this.nextDrip = layout.kind === 1 ? (this.travel - 0.10) / this.speed : Infinity;
    // Two thirds of a second gives the duck a wake in the first frame.
    if (layout.duck) runOpening(this.env, 40, () => this.step(1 / 60));
  }

  updateTerrain() {
    const packed = new Float32Array(32);
    this.stones.forEach((stone, index) => packed.set([stone.x, stone.y, stone.radius, stone.seed], index * 4));
    this.glx.draw(this.programs.terrain, {
      uWalls: this.walls,
      uAspect: this.aspect,
      uPortrait: this.portrait ? 1 : 0,
      uKind: this.layout.kind || 0,
      uShape: this.shape,
      uStones: packed,
      uStoneCount: this.stones.length,
    }, this.terrain);
    this.wasSolid = this.solidPair.read;
    this.glx.draw(this.programs.solid, { uTerrain: this.terrain }, this.solidPair.write);
    this.solidPair.swap();
    this.field.solid = this.solidPair.read.texture;
    this.terrainDirty = false;
  }

  // Distance to the nearest stone or wall, negative inside; the CPU twin of
  // the terrain pass, with drawn walls on a coarse grid.
  solidDistance(x, y) {
    const { aspect, shape, portrait } = this;
    let distance = 1;
    const s = portrait ? y : x;
    const t = portrait ? x - aspect * 0.5 : y - 0.5;
    if (this.layout.kind === 1) {
      const e = s - this.long * 0.5;
      const k0 = Math.hypot(e / shape[0], t / shape[1]);
      const k1 = Math.hypot(e / shape[0] ** 2, t / shape[1] ** 2);
      distance = (k0 * (1 - k0)) / Math.max(k1, 1e-4);
    } else if (this.layout.kind === 2) {
      distance = Math.max(Math.abs(s - shape[0]) - 0.011, shape[2] * 0.5 - Math.abs(Math.abs(t) - shape[1] * 0.5));
    } else if (this.layout.kind === 3) {
      const offset = (s - shape[0] + (t * t) / (4 * shape[1])) / Math.hypot(1, t / (2 * shape[1]));
      distance = Math.max(Math.abs(offset - 0.018) - 0.018, Math.abs(t) - shape[2]);
    }
    for (const stone of this.stones) distance = Math.min(distance, stoneDistance(stone, x, y));
    if (this.onDrawnWall(x, y)) distance = Math.min(distance, -0.001);
    return distance;
  }

  onDrawnWall(x, y) {
    const column = clamp(Math.floor((x / this.aspect) * GUIDE), 0, GUIDE - 1);
    return this.guide[clamp(Math.floor(y * GUIDE), 0, GUIDE - 1) * GUIDE + column] > 0;
  }

  // Open water around a point, counting the pool edges. Drawn walls are seen
  // up to 0.06 away, which is all the duck needs to turn aside.
  clearance(x, y) {
    let distance = Math.min(this.solidDistance(x, y), x, y, this.aspect - x, 1 - y);
    if (!this.walled || distance < 0) return distance;
    const column = Math.floor((x / this.aspect) * GUIDE);
    const row = Math.floor(y * GUIDE);
    const reach = Math.ceil((0.06 * GUIDE) / this.aspect);
    for (let j = Math.max(0, row - 4); j <= Math.min(GUIDE - 1, row + 4); j += 1) {
      for (let i = Math.max(0, column - reach); i <= Math.min(GUIDE - 1, column + reach); i += 1) {
        if (this.guide[j * GUIDE + i]) distance = Math.min(distance, Math.hypot(((i + 0.5) / GUIDE) * this.aspect - x, (j + 0.5) / GUIDE - y) - 0.006);
      }
    }
    return distance;
  }

  drawWall(x0, y0, x1, y1, erase) {
    if (!erase) this.walled = true;
    const { gl } = this.glx;
    const radius = erase ? 0.045 : WALL_RADIUS;
    gl.enable(gl.BLEND);
    gl.blendEquation(erase ? gl.MAX : gl.MIN);
    this.glx.draw(this.programs.wall, { uPath: [x0, y0, x1, y1], uAspect: this.aspect, uRadius: radius, uErase: erase ? 1 : 0 }, this.walls);
    gl.blendEquation(gl.FUNC_ADD);
    gl.disable(gl.BLEND);
    this.terrainDirty = true;
    const count = Math.ceil(Math.hypot(x1 - x0, y1 - y0) / 0.008) + 1;
    for (let index = 0; index < count; index += 1) {
      const amount = count > 1 ? index / (count - 1) : 0;
      const x = x0 + (x1 - x0) * amount;
      const y = y0 + (y1 - y0) * amount;
      const reach = Math.ceil(radius * GUIDE);
      for (let j = -reach; j <= reach; j += 1) {
        for (let i = -reach; i <= reach; i += 1) {
          if (Math.hypot(i, j) > Math.max(1, radius * GUIDE)) continue;
          const column = Math.floor((x / this.aspect) * GUIDE + i / this.aspect);
          const row = Math.floor(y * GUIDE) + j;
          if (column >= 0 && row >= 0 && column < GUIDE && row < GUIDE) this.guide[row * GUIDE + column] = erase ? 0 : 1;
        }
      }
    }
  }

  // ------------------------------------------------------------- forces

  // `height` is roughly the crest a drop leaves, whatever the wave speed.
  drop(x, y, height, radius) {
    this.field.impact(x / this.aspect, y, (height * this.speed) / (radius * 60 * this.stepsPerTick), radius);
  }

  dent(x0, y0, x1, y1, radius, height) {
    if (this.queue.length < 40) this.queue.push({ path: [x0, y0, x1, y1], radius, height, kind: 0 });
  }

  applyForces() {
    const queue = this.queue;
    const sliding = queue.filter((item) => item.kind === 1);
    this.ticks += 1;
    if (sliding.length > 0) this.settled = this.time + 1;
    const refill = !this.layout.open && this.ticks % (this.time < this.settled ? 6 : 60) === 0;
    if (refill) this.addUp();
    this.forcePass(queue.slice(0, 8), 0.999, refill);
    for (let done = 1; done < this.smoothing.passes; done += 1) this.forcePass([], 1);
    for (let start = 8; start < queue.length; start += 8) this.forcePass(queue.slice(start, start + 8), 1);
    this.wasSolid = this.solidPair.read;
    if (sliding.length > 0) {
      const calm = sliding.slice(0, 8).map((item) => ({ ...item, kind: 3 }));
      for (let pass = 0; pass < 3; pass += 1) this.forcePass(calm, 1);
    }
    queue.length = 0;
  }

  addUp() {
    let source = this.field.state;
    for (const target of this.sums) {
      this.glx.draw(this.programs.total, { uSource: source, uSolid: this.field.solid, uCells: source === this.field.state ? 1 : 0 }, target);
      source = target;
    }
  }

  // How much of the difference to its neighbours a cell loses per tick. One
  // pass can only take so much, which falls short on a film's grid; there the
  // amount is shared between as many as it needs.
  get smoothing() {
    const still = this.layout.kind || this.layout.period;
    const wanted = (still ? 0.012 : 0.05) * (this.field.rows / 512) ** 2;
    const passes = this.env.offline ? Math.ceil(wanted / SMOOTHEST) : 1;
    return { passes, perPass: Math.min(SMOOTHEST, wanted / passes) };
  }

  forcePass(items, level, refill = false) {
    const paths = new Float32Array(32);
    const shapes = new Float32Array(32);
    items.forEach((item, index) => {
      const perStep = this.speed / (item.radius * 60 * this.stepsPerTick);
      paths.set(item.path, index * 4);
      shapes.set([item.radius, item.kind === 1 ? item.height : item.height * perStep, item.kind], index * 4);
    });
    this.glx.draw(this.programs.forces, {
      uState: this.field.state,
      uSolid: this.field.solid,
      uWasSolid: this.wasSolid,
      uSize: [this.field.columns, this.field.rows],
      uSmoothing: items[0]?.kind === 3 ? 0 : this.smoothing.perPass,
      uPaths: paths,
      uShapes: shapes,
      uCount: items.length,
      uLevel: level,
      uTotals: this.sums.at(-1),
      uRefill: refill ? 1 : 0,
      uVelocityScale: this.velocityScale,
    }, this.field.state.write);
    this.field.state.swap();
    this.velocityScale = 1;
  }

  moveStones() {
    const { stones } = this;
    const held = new Set(Array.from(this.strokes.values(), (stroke) => stroke.item));
    const from = stones.map((stone) => [stone.x, stone.y]);
    let active = false;
    for (const stone of stones) {
      const dx = stone.goalX - (stone.x - stone.swayX);
      const dy = stone.goalY - (stone.y - stone.swayY);
      const distance = Math.hypot(dx, dy);
      // Stones are heavy: they trail the finger at up to half a height a second.
      const travel = distance < 1e-4 ? 0 : Math.min(0.35, 0.008 / distance);
      let sway = 0;
      if (stone.knock) {
        const age = this.time - stone.knock.time;
        if (age < WOBBLE) sway = 0.006 * Math.sin((age / WOBBLE) * Math.PI * 4) * (1 - age / WOBBLE);
      }
      const swayX = sway * (stone.knock?.x || 0);
      const swayY = sway * (stone.knock?.y || 0);
      if (stone.knock && this.time - stone.knock.time >= WOBBLE) stone.knock = null;
      const moveX = dx * travel + swayX - stone.swayX;
      const moveY = dy * travel + swayY - stone.swayY;
      stone.x += moveX;
      stone.y += moveY;
      stone.swayX = swayX;
      stone.swayY = swayY;
      const moving = moveX !== 0 || moveY !== 0;
      stone.gliding = travel > 0;
      stone.shove = moving || held.has(stone) ? 0 : Infinity;
      active ||= moving;
    }
    if (active) {
      const aim = stones.map((stone) => [stone.x, stone.y]);
      this.separateStones();
      stones.forEach((stone, index) => {
        const [x, y] = from[index];
        const shoved = Math.hypot(stone.x - aim[index][0], stone.y - aim[index][1]) > 1e-6;
        if (Math.hypot(stone.x - x, stone.y - y) > 1e-5) {
          this.terrainDirty = true;
          // One that only rocks has its ring already.
          if (stone.gliding || shoved) this.queue.push({ path: [x, y, stone.x, stone.y], radius: stone.radius, height: 0.005, kind: 1 });
        }
        // One that was shoved, or ran into something stuck, stays there.
        if (shoved && !held.has(stone)) {
          stone.goalX = stone.x - stone.swayX;
          stone.goalY = stone.y - stone.swayY;
        }
      });
    }
    let moved = false;
    for (const buoy of this.buoys) {
      if (Math.hypot(buoy.goalX - buoy.x, buoy.goalY - buoy.y) < 1e-4) continue;
      buoy.x += (buoy.goalX - buoy.x) * 0.3;
      buoy.y += (buoy.goalY - buoy.y) * 0.3;
      moved = true;
    }
    if (moved) this.placeSources();
  }

  // Stones shove each other aside. The push runs outward from the moving
  // stone; it gives way only when what it pushes is stuck against the edge.
  separateStones() {
    const { stones } = this;
    const keepInside = (stone) => {
      stone.x = clamp(stone.x, EDGE_GAP - stone.box[0], this.aspect - EDGE_GAP - stone.box[1]);
      stone.y = clamp(stone.y, EDGE_GAP - stone.box[2], 1 - EDGE_GAP - stone.box[3]);
    };
    stones.forEach(keepInside);
    for (let pass = 0; pass < SHOVE_PASSES; pass += 1) {
      let touching = false;
      for (let i = 0; i < stones.length; i += 1) {
        for (let j = i + 1; j < stones.length; j += 1) {
          const a = stones[i];
          const b = stones[j];
          const dx = b.x - a.x;
          const dy = b.y - a.y;
          const distance = Math.max(Math.hypot(dx, dy), 1e-4);
          if (distance > (a.radius + b.radius) * 1.13 + STONE_GAP) continue;
          const overlap = STONE_GAP - stoneGap(a, b);
          if (overlap < 1e-5) continue;
          touching = true;
          const yielding = pass / (SHOVE_PASSES - 1);
          const share = a.shove === b.shove ? 0.5 : a.shove < b.shove ? yielding : 1 - yielding;
          if (a.shove < b.shove) b.shove = Math.min(b.shove, a.shove + 1);
          else if (b.shove < a.shove) a.shove = Math.min(a.shove, b.shove + 1);
          a.x -= (dx / distance) * overlap * share;
          a.y -= (dy / distance) * overlap * share;
          b.x += (dx / distance) * overlap * (1 - share);
          b.y += (dy / distance) * overlap * (1 - share);
          keepInside(a);
          keepInside(b);
        }
      }
      if (!touching) break;
    }
  }

  swim(dt) {
    const duck = this.duck;
    if (!duck) return;
    const fromX = duck.x;
    const fromY = duck.y;
    let speed = 0.20;
    if (duck.held) {
      const dx = duck.held.x - duck.x;
      const dy = duck.held.y - duck.y;
      const distance = Math.hypot(dx, dy);
      speed = Math.min(1.1, distance * 12);
      if (distance > 0.004) duck.heading += angleBetween(duck.heading, Math.atan2(dy, dx)) * 0.3;
      if (distance > 1e-5) {
        duck.x += (dx / distance) * speed * dt;
        duck.y += (dy / distance) * speed * dt;
      }
    } else {
      let turn = 0.75 * Math.sin(this.time * 0.43 + 0.6) + 0.55 * Math.sin(this.time * 0.29 + 2.0);
      if (duck.target) {
        const dx = duck.target.x - duck.x;
        const dy = duck.target.y - duck.y;
        if (Math.hypot(dx, dy) < 0.07 || this.time > duck.target.until) duck.target = null;
        else {
          turn = 4 * angleBetween(duck.heading, Math.atan2(dy, dx));
          speed = 0.29;
        }
      }
      // Steer along whichever side has more open water ahead.
      const look = (angle, reach) => this.clearance(duck.x + Math.cos(duck.heading + angle) * reach, duck.y + Math.sin(duck.heading + angle) * reach) - duck.size;
      const ahead = Math.min(look(0, 0.10), look(0, 0.17));
      if (ahead < 0.05) {
        const side = look(0.7, 0.13) - look(-0.7, 0.13);
        if (!duck.turning) duck.turning = side >= 0 ? 1 : -1;
        turn += (duck.turning * 4.5 - turn) * clamp((0.05 - ahead) / 0.05, 0, 1);
        speed *= clamp(0.55 + ahead * 9, 0.25, 1);
      } else if (ahead > 0.07) {
        duck.turning = 0;
      }
      duck.spin += (clamp(turn, -4.5, 4.5) - duck.spin) * 0.25;
      duck.heading += duck.spin * dt;
      duck.x += Math.cos(duck.heading) * speed * dt;
      duck.y += Math.sin(duck.heading) * speed * dt;
    }
    this.fendOff(duck);
    const moved = Math.hypot(duck.x - fromX, duck.y - fromY);
    this.dent(fromX, fromY, duck.x, duck.y, duck.size * 0.6, -0.32 * Math.min(moved, 0.02));
  }

  // Keeps the whole duck, beak to tail, off stones, walls and the pool edge,
  // including stones pushed onto it. A touch at one end also turns it.
  fendOff(duck) {
    let wedged = true;
    for (let pass = 0; pass < 4 && wedged; pass += 1) {
      wedged = false;
      for (const [along, radius] of HULL) {
        const x = duck.x + Math.cos(duck.heading) * along * duck.size;
        const y = duck.y + Math.sin(duck.heading) * along * duck.size;
        const lack = radius * duck.size - this.clearance(x, y);
        if (lack <= 1e-4) continue;
        const e = 0.006;
        const gx = this.clearance(x + e, y) - this.clearance(x - e, y);
        const gy = this.clearance(x, y + e) - this.clearance(x, y - e);
        const length = Math.hypot(gx, gy);
        if (length < 1e-6) continue;
        wedged = true;
        const push = Math.min(lack, 0.02);
        duck.x += (gx / length) * push;
        duck.y += (gy / length) * push;
        const lever = (Math.cos(duck.heading) * gy - Math.sin(duck.heading) * gx) / length;
        duck.heading += clamp((lever * along * push) / duck.size, -0.08, 0.08);
      }
    }
    duck.x = clamp(duck.x, duck.size, this.aspect - duck.size);
    duck.y = clamp(duck.y, duck.size, 1 - duck.size);
    // Pinned, or penned in for four seconds: the stones around it give way.
    if (duck.held || Math.hypot(duck.x - duck.fromX, duck.y - duck.fromY) > 0.15) Object.assign(duck, { fromX: duck.x, fromY: duck.y, since: this.time });
    const penned = this.time - duck.since > 4;
    if (!wedged && !penned) return;
    const nudge = wedged ? 0.02 : 0.006;
    for (const stone of this.stones) {
      if (stoneDistance(stone, duck.x, duck.y) > (penned ? 0.12 : duck.size * 1.3)) continue;
      const dx = stone.x - duck.x;
      const dy = stone.y - duck.y;
      const length = Math.max(Math.hypot(dx, dy), 1e-4);
      stone.goalX = stone.x - stone.swayX + (dx / length) * nudge;
      stone.goalY = stone.y - stone.swayY + (dy / length) * nudge;
    }
  }

  rainfall() {
    const amount = this.params.rain / 100;
    if (amount <= 0 || this.time < this.nextRain) return;
    this.nextRain = this.time - Math.log(1 - this.random() * 0.98) / (30 * amount ** 2);
    const x = this.random() * this.aspect;
    const y = this.random();
    // Now and then a heavy one, whose ring crosses the whole pool.
    const heavy = this.random() < 0.14 ? 1 : 0;
    if (this.solidDistance(x, y) > 0) this.drop(x, y, 0.004 + this.random() * 0.006 + heavy * 0.012, 0.010 + this.random() * 0.005 + heavy * 0.012);
  }

  step(dt) {
    this.time += dt;
    this.moveStones();
    if (this.terrainDirty) this.updateTerrain();
    this.swim(dt);
    this.rainfall();
    for (const stroke of this.strokes.values()) {
      // A finger held still keeps dripping.
      if (stroke.mode === "water" && this.time > stroke.nextDrip) {
        stroke.nextDrip = this.time + 0.36;
        this.drop(stroke.x, stroke.y, 0.010, 0.018);
      }
    }
    this.splashes = this.splashes.filter((splash) => {
      if (this.time < splash.time) return true;
      this.drop(splash.x, splash.y, splash.height, splash.radius);
      return false;
    });
    if (this.time > this.nextDrip) {
      this.nextDrip += this.travel / this.speed;
      if (this.time > this.quietUntil) this.drop(...this.foci[0], 0.030, 0.020);
    }
    this.applyForces();
    for (let index = 0; index < this.stepsPerTick; index += 1) {
      this.phase += this.phaseStep || 0;
      this.field.step(this.propagation, this.damping, this.drive ? this.drive * Math.sin(this.phase) : 0);
    }
    if (this.params.view === "strength") this.averageStrength(1 / 60);
  }

  averageStrength(blend) {
    this.glx.draw(this.programs.strength, {
      uStrength: this.strength, uState: this.field.state, uBlend: this.freshStrength ? 1 : blend,
    }, this.strength.write);
    this.strength.swap();
    this.freshStrength = false;
  }

  // ------------------------------------------------------------- picture

  render() {
    const { glx, field, aspect } = this;
    const { gl } = glx;
    const depth = this.layout.depth || REFRACTION;
    if (this.terrainDirty) this.updateTerrain();
    field.flushImpacts();
    if (this.params.view === "strength" && this.freshStrength) this.averageStrength(1);
    glx.draw(this.programs.surface, {
      uState: field.state, uSolid: field.solid, uSize: [field.columns, field.rows], uDepth: depth,
    }, this.surface);

    const duck = this.duck;
    const pair = (points) => [...(points[0] || [0, 0]), ...(points[1] || [0, 0])];
    let paddle = [0, 0, 0, 0];
    if (this.paddle) {
      const at = this.paddle.at + 0.004 * Math.sin(this.phase);
      paddle = this.portrait ? [aspect * 0.5, at, aspect * 0.5, 0.009] : [at, 0.5, 0.009, 0.5];
    }
    glx.draw(this.programs.display, {
      uSurface: this.surface,
      uTerrain: this.terrain,
      uStrength: this.strength,
      uAspect: aspect,
      uDepth: depth,
      uTexel: [1 / this.terrain.width, 1 / this.terrain.height],
      uPixel: 1 / gl.drawingBufferHeight,
      uView: VIEWS[this.params.view] || 0,
      uReference: this.crest || (this.layout.kind ? 0.0006 : this.params.view === "strength" ? 0.003 : 0.0014),
      uTint: this.layout.period ? 0.16 : 0.06,
      uMarks: pair(this.foci),
      uMarkCount: this.foci.length,
      uLane: this.layout.kind === 1 ? 0 : 1,
      uDuck: duck ? [duck.x, duck.y, duck.heading, duck.size] : [0, 0, 0, 0],
      uBuoys: pair(this.buoys.map((buoy) => [buoy.x, buoy.y])),
      uBuoyCount: this.buoys.length,
      uPaddle: paddle,
    }, null);
  }

  // ------------------------------------------------------------- pointers

  // Nearest open water, for taps that land on a wall.
  openWater(x, y) {
    for (let tries = 0; tries < 40 && this.solidDistance(x, y) < 0.015; tries += 1) {
      const dx = this.aspect * 0.5 - x;
      const dy = 0.5 - y;
      const length = Math.max(Math.hypot(dx, dy), 0.02);
      x += (dx / length) * 0.02;
      y += (dy / length) * 0.02;
    }
    return [x, y];
  }

  pointerDown(p) {
    const x = p.x * this.aspect;
    const y = 1 - p.y;
    const stroke = { mode: "water", x, y, nextDrip: this.time + 0.5 };
    this.strokes.set(p.id, stroke);
    this.quietUntil = this.time + 9;
    if (this.params.tool === "wall") {
      stroke.mode = this.onDrawnWall(x, y) ? "erase" : "wall";
      this.drawWall(x, y, x, y, stroke.mode === "erase");
      return;
    }
    const duck = this.duck;
    if (duck && Math.hypot(x - duck.x, y - duck.y) < Math.max(duck.size * 1.4, 0.05)) {
      stroke.mode = "duck";
      duck.held = { x, y };
      duck.target = null;
      this.drop(duck.x, duck.y, 0.010, 0.022);
      return;
    }
    const buoy = this.buoys.find((item) => Math.hypot(x - item.x, y - item.y) < 0.05);
    if (buoy) {
      Object.assign(stroke, { mode: "carry", item: buoy, offsetX: buoy.x - x, offsetY: buoy.y - y });
      return;
    }
    // Small stones get a finger's width of reach.
    const stone = this.stones.find((item) => stoneDistance(item, x, y) < Math.max(0.006, 0.04 - item.radius));
    if (stone) {
      Object.assign(stroke, { mode: "carry", item: stone, offsetX: stone.goalX - x, offsetY: stone.goalY - y });
      // A touched stone rocks away from the finger and sends a ring outward.
      const lean = Math.hypot(stone.x - x, stone.y - y);
      stone.knock = { time: this.time, x: lean > 1e-4 ? (stone.x - x) / lean : 1, y: lean > 1e-4 ? (stone.y - y) / lean : 0 };
      this.queue.push({ path: [stone.x, stone.y, stone.radius, stone.seed], radius: 0.020, height: 0.010, kind: 2 });
      return;
    }
    const near = this.layout.kind === 1 ? this.foci.find((focus) => Math.hypot(x - focus[0], y - focus[1]) < 0.045) : null;
    this.drop(...(near || this.openWater(x, y)), 0.020, 0.021);
    if (duck) duck.target = { x, y, until: this.time + 6 };
  }

  pointerMove(p) {
    const stroke = this.strokes.get(p.id);
    if (!stroke) return;
    const x = p.x * this.aspect;
    const y = 1 - p.y;
    if (stroke.mode === "carry") {
      const box = stroke.item.box || [-0.018, 0.018, -0.018, 0.018];
      stroke.item.goalX = clamp(x + stroke.offsetX, EDGE_GAP - box[0], this.aspect - EDGE_GAP - box[1]);
      stroke.item.goalY = clamp(y + stroke.offsetY, EDGE_GAP - box[2], 1 - EDGE_GAP - box[3]);
    } else if (stroke.mode === "duck") {
      if (this.duck) this.duck.held = { x, y };
    } else {
      const distance = Math.hypot(x - stroke.x, y - stroke.y);
      if (distance < 0.004) return;
      if (stroke.mode === "water") {
        // A slow finger covers each spot for longer, so scale by distance.
        this.dent(stroke.x, stroke.y, x, y, 0.017, -0.0060 * Math.min(1, distance / 0.017));
        if (this.duck?.target) Object.assign(this.duck.target, { x, y, until: this.time + 6 });
      } else {
        this.drawWall(stroke.x, stroke.y, x, y, stroke.mode === "erase");
      }
    }
    stroke.x = x;
    stroke.y = y;
    stroke.nextDrip = this.time + 0.5;
    this.quietUntil = this.time + 9;
  }

  pointerUp(p) {
    if (this.strokes.get(p.id)?.mode === "duck" && this.duck) this.duck.held = null;
    this.strokes.delete(p.id);
  }

  // ------------------------------------------------------------- controls

  paramDefaults(id, value) {
    // Rain would drown the interference patterns, so only the garden has it.
    return id === "layout" && LAYOUTS[value] ? { rain: LAYOUTS[value].rain } : null;
  }

  setParam(id) {
    if (id === "layout") this.applyLayout();
    if (id === "speed" || id === "life") this.updatePace();
    if (id === "view") this.freshStrength = true;
    if (id === "rain") this.nextRain = this.time;
  }

  action(id) {
    if (id === "splash") this.burst();
  }

  // A big splash, then the thrown drops landing around it.
  burst() {
    const { aspect } = this;
    const spots = this.layout.kind === 1
      ? this.foci.map(([x, y]) => [x / aspect, y])
      : [[0.52, 0.52], [0.40, 0.42], [0.62, 0.70], [0.55, 0.20], [0.14, 0.60]];
    let [u, v] = spots[this.burstCount % spots.length];
    this.burstCount += 1;
    const [x, y] = this.openWater(u * aspect, v);
    this.quietUntil = this.time + 9;
    this.drop(x, y, 0.12, 0.052);
    if (this.layout.kind === 1) return; // a clean ring shows the refocusing best
    for (let index = 0; index < 14; index += 1) {
      const angle = index * 2.4 + this.random() * 0.5;
      const reach = 0.09 + this.random() * 0.17;
      const spot = { x: x + Math.cos(angle) * reach, y: y + Math.sin(angle) * reach };
      if (spot.x < 0.02 || spot.x > aspect - 0.02 || this.solidDistance(spot.x, spot.y) < 0) continue;
      this.splashes.push({ ...spot, time: this.time + 0.15 + reach * 2.2, height: 0.014, radius: 0.013 });
    }
  }

  reset() {
    this.applyLayout();
  }

  // A new quality tier or window size keeps the pool as it is: the water and
  // drawn walls are carried over to the new grid.
  resize(env) {
    const { columns, rows } = fieldSize(env);
    const same = columns === this.field.columns && rows === this.field.rows;
    const stretch = columns / rows / this.aspect;
    const turned = env.aspect < 1 !== this.portrait;
    // A very different shape, such as a turned phone, gets a fresh pool.
    if (!same && (Math.max(stretch, 1 / stretch) > 1.5 || (turned && (this.layout.kind || this.layout.period)))) return false;
    this.env = env;
    if (same) return true;

    const { field, solidPair, strength, walls, unit } = this;
    const outgrown = this.gridResources();
    this.buildGrid(env);
    this.field.sponge = field.sponge;
    this.field.pendingImpacts = field.pendingImpacts;
    const carry = (source, target, whole = 0) => {
      this.glx.draw(this.programs.carry, { uSource: source, uSolid: solidPair, uWhole: whole }, target);
    };
    carry(field.state, this.field.state.write);
    this.field.state.swap();
    carry(strength, this.strength.write);
    this.strength.swap();
    carry(walls, this.walls, 1);
    field.dispose();
    this.glx.dispose(...outgrown);

    // Lengths are in tank heights, so a wider pool moves things across.
    const { duck } = this;
    const strokes = [...this.strokes.values()];
    for (const item of [...this.stones, ...this.buoys, ...this.splashes, ...strokes, duck, duck?.target, duck?.held]) {
      if (!item) continue;
      for (const key of ["x", "goalX", "offsetX", "fromX"]) if (key in item) item[key] *= stretch;
    }
    for (const stone of this.stones) {
      stone.radius *= this.unit / unit;
      traceStone(stone);
    }
    if (duck) duck.size *= Math.sqrt(this.unit / unit);
    if (Math.abs(stretch - 1) > 0.05) this.separateStones();
    this.placeFixtures();
    this.placeSources();
    this.updateTerrain();
    this.wasSolid = this.solidPair.read;
    this.updatePace();
    return true;
  }

  readouts() {
    const rows = [
      ["Height field", `${this.field.columns} × ${this.field.rows}`],
      ["Steps per frame", String(this.stepsPerTick)],
      ["Edges", this.layout.open ? "Absorbing" : "Reflecting"],
    ];
    if (this.layout.period) rows.push(["Wavelength", `${(this.speed * this.layout.period * 100).toFixed(1)}% of tank height`]);
    else if (this.layout.kind === 1) rows.push(["Focus to focus", `${(this.travel / this.speed).toFixed(1)} s`]);
    else rows.push(["Time to cross", `${(1 / this.speed).toFixed(1)} s`]);
    return rows;
  }

  dispose() {
    this.field.dispose();
    this.glx.dispose(...this.gridResources(), ...Object.values(this.programs));
  }
}

const VIEWS = { sun: 0, height: 1, strength: 2 };

function angleBetween(from, to) {
  return Math.atan2(Math.sin(to - from), Math.cos(to - from));
}

export const rippleScene = {
  id: "ripple",
  title: "Ripple Tank",
  method: "Wave equation · finite differences",
  accent: "#75e4d0",
  summary: "A sunlit pool: make ripples, move the stones, focus the waves.",
  hint: "Tap, stir, or move a stone",
  about: {
    what: "A shallow pool seen from above. Tap for a ring, drag for a wake, and drag a stone or the duck to move it; stones shove each other aside, and a tapped one rocks. In the Whispering pool, a drop on one orange mark gathers again at the other. Double slit, Two sources, and Dish mirror run steady waves; try the Average strength view, and drag the two floats. Set Drag to Draw walls to build your own channels and mirrors; a stroke that starts on a drawn wall rubs it out, and reset clears them all.",
    how: "A height field obeying the damped 2D wave equation, advanced with an explicit finite-difference stencil inside its stability (CFL) limit. The equation is linear, so crossing waves add exactly, and walls reflect because no water flows through them. A small correction holds the average water level steady, which sliding stones would otherwise drain. The light net on the floor follows from the wave slopes by refraction: bright where the surface squeezes sunlight together, dim where it spreads it. Where steep waves make rays cross, the crossing is drawn as a plain bright band, not added up ray by ray. All ripples travel at one speed, as shallow-water waves do; real small ripples do not. Wave heights are exaggerated in the light, and the duck, tiles, glints, and floor tint are illustration: the duck makes waves but is not pushed by them.",
    where: "Ripple tanks are the classic laboratory model for acoustics, optics, and antenna design: whispering galleries, satellite dishes, and diffraction gratings all work this way. The same finite-difference approach, scaled up, is used for harbour wave studies, seismic imaging, and room acoustics.",
  },
  controls: [
    { id: "splash", type: "action", label: "Big splash", primary: true },
    { id: "layout", type: "select", label: "Pool", value: LAYOUT_KEYS[0], options: LAYOUT_KEYS.map((key) => [key, LAYOUTS[key].label]) },
    { id: "tool", type: "select", label: "Drag to", value: "hand", options: [["hand", "Stir and move things"], ["wall", "Draw walls"]] },
    { id: "view", type: "select", label: "Show", value: "sun", options: [["sun", "Sunlight"], ["height", "Crests and troughs"], ["strength", "Average strength"]] },
    { id: "rain", type: "range", label: "Rain", min: 0, max: 100, value: LAYOUTS.garden.rain, format: (v) => (v > 0 ? `${v}%` : "Off") },
    { id: "speed", type: "range", label: "Wave speed", min: 8, max: 26, value: 16 },
    { id: "life", type: "range", label: "Ripples last", min: 1, max: 20, value: 9, format: (v) => `${v} s` },
  ],
  create: (env) => new RippleInstance(env),
};
