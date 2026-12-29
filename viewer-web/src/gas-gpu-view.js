// Draws the molecules of a GasTubeGpu, from some thousand separate dots to
// many millions smaller than a pixel, with one formula and no switch between.
//
// Every molecule adds its light to a picture of the tube. From it the density
// around each pixel is estimated: the picture is smoothed over five widths,
// and a finer one adds its detail only where it differs from the next coarser
// one by more than chance would explain. Where the density clearly rises in one
// direction there is a front, and there the picture is averaged along it, over
// a long way, instead. So a gas at rest is smooth and a front stays sharp. The
// more molecules share a pixel, the less each of them shines and the more this
// estimate counts instead of the single dots, which by then would look like
// noise.

import { HEAD, programOf, wholePicture } from "./gas-gpu-programs.js";

const SPLAT_VERTEX = `${HEAD}
uniform sampler2D uState;
uniform int uWidthBits;
uniform vec4 uPlace;   // pixels per tube height, offset, pixel radius of a dot
uniform vec2 uSize;
uniform vec4 uLevels;  // brightness of the four marks
out float vMark;
void main() {
  vec4 m = texelFetch(uState, ivec2(gl_VertexID & ((1 << uWidthBits) - 1), gl_VertexID >> uWidthBits), 0);
  vec2 p = vec2(abs(m.x), 1.0 - abs(m.y)) * uPlace.x + uPlace.yz;
  vMark = uLevels[int(m.x < 0.0) + 2 * int(m.y < 0.0)];
  gl_Position = m.x == 0.0 ? vec4(2.0, 2.0, 0.0, 1.0) : vec4(p / uSize * 2.0 - 1.0, 0.0, 1.0);
  // One pixel more than a soft dot covers: Intel leaves out half of one on one
  // side, and the whole gas was darker there than on other GPUs.
  gl_PointSize = 2.0 * uPlace.w + 2.0;
}`;

const SPLAT = `${HEAD}
uniform vec4 uPlace;
in float vMark;
out vec2 light;  // all, marked
void main() {
  float r = length(gl_PointCoord - 0.5) * (2.0 * uPlace.w + 2.0);
  float cover = clamp(uPlace.w + 0.5 - r, 0.0, 1.0);
  light = cover * vec2(1.0, vMark);
}`;

// A smaller picture with, as third number, how much of each pixel lies inside
// the gas: dividing by it afterwards keeps walls and piston from darkening
// what is next to them.
const SHRINK = `${HEAD}
uniform sampler2D uLight;
uniform int uStep;
uniform vec4 uInside;  // first and last pixel along, across
out vec4 light;
void main() {
  ivec2 base = ivec2(gl_FragCoord.xy) * uStep;
  ivec2 size = textureSize(uLight, 0);
  light = vec4(0.0);
  for (int j = 0; j < uStep; j++) {
    for (int i = 0; i < uStep; i++) {
      ivec2 p = base + ivec2(i, j);
      if (p.x < size.x && p.y < size.y) light.xy += texelFetch(uLight, p, 0).xy;
    }
  }
  vec2 from = vec2(base);
  vec2 share = clamp((min(from + float(uStep), uInside.yw) - max(from, uInside.xz)) / float(uStep), 0.0, 1.0);
  light = vec4(light.xy / float(uStep * uStep), share.x * share.y, 0.0);
}`;

// Smooths with (1 4 6 4 1) / 16 over pixels `uAlong` apart. Repeated with
// twice the distance each time this comes close to ever wider bell curves.
const SMOOTH = `${HEAD}
uniform sampler2D uLight;
uniform ivec2 uAlong;
out vec4 light;
vec4 at(ivec2 p) {
  return p == clamp(p, ivec2(0), textureSize(uLight, 0) - 1) ? texelFetch(uLight, p, 0) : vec4(0.0);
}
void main() {
  ivec2 p = ivec2(gl_FragCoord.xy);
  light = (at(p - 2 * uAlong) + 4.0 * at(p - uAlong) + 6.0 * at(p) + 4.0 * at(p + uAlong) + at(p + 2 * uAlong)) / 16.0;
}`;

// Half-widths of the bell curves this amounts to, in pixels.
const WIDTHS = [1, 1.41, 2.45, 4.69, 9.27];
const LEVELS = WIDTHS.length;

const ESTIMATE = `
uniform sampler2D ${WIDTHS.map((_, k) => `uLevel${k}`).join(", ")};
uniform float uRest;    // light at rest
uniform float uNumber;  // molecules per pixel of this picture at rest
vec3 level[${LEVELS}];
void readLevels(ivec2 p) {
${WIDTHS.map((_, k) => `  level[${k}] = texelFetch(uLevel${k}, p, 0).xyz;`).join("\n")}
  for (int k = 0; k < ${LEVELS}; k++) level[k].xy /= max(level[k].z, 0.02) * uRest;
}`;

// How far the detail at each width stands out from chance, times the same for
// the next width: a real edge does so at both and in the same direction,
// noise seldom does.
const EVIDENCE = `${HEAD}${ESTIMATE}
out vec4 evidence;
void main() {
  readLevels(ivec2(gl_FragCoord.xy));
  float chance = sqrt(0.6 * max(level[${LEVELS - 1}].x, 0.05) / (12.566 * uNumber));
  float clear[${LEVELS}];
  const float WIDTHS[${LEVELS}] = float[${LEVELS}](${WIDTHS.map((width) => width.toFixed(2)).join(", ")});
  for (int k = 0; k < ${LEVELS - 1}; k++) clear[k] = (level[k].x - level[k + 1].x) * WIDTHS[k] / chance;
  clear[${LEVELS - 1}] = clear[${LEVELS - 2}];
  evidence = clamp(vec4(clear[0] * clear[1], clear[1] * clear[2], clear[2] * clear[3], clear[3] * clear[4]), -12.0, 24.0);
}`;

// How steep the density is and which way, as a tensor so that it can be
// averaged: squares and product of the slopes, of which chance makes one each.
// Next to a wall the slope is not known; the last number says where it is.
const SLOPE = `${HEAD}${ESTIMATE}
out vec4 slope;
float at(ivec2 p) {
  vec4 light = texelFetch(uLevel3, clamp(p, ivec2(0), textureSize(uLevel3, 0) - 1), 0);
  return light.x / max(light.z, 0.3);
}
void main() {
  ivec2 p = ivec2(gl_FragCoord.xy);
  readLevels(p);
  vec2 rise = vec2(at(p + ivec2(2, 0)) - at(p - ivec2(2, 0)), at(p + ivec2(0, 2)) - at(p - ivec2(0, 2))) / (4.0 * uRest);
  float chance = 0.6 * max(level[4].x, 0.05) / (25.13 * uNumber * ${(WIDTHS[3] ** 4).toFixed(1)});
  float known = smoothstep(0.9, 1.0, level[3].z);
  // Very steep ones are cut down as a whole, or they would all seem to lean 45 degrees.
  slope = known * vec4(vec3(rise * rise, rise.x * rise.y) / max(chance, dot(rise, rise) / 1000.0), 1.0);
}`;

// Along a front the picture may be averaged over a long way without blurring
// it. Follows it in small steps to both sides, at three widths at once, and
// keeps the finer ones where they still say more than chance would.
const FOLLOW = `${HEAD}${ESTIMATE}
uniform sampler2D uSlope;
out vec4 followed;  // density along the front, how clearly there is one
vec3 front(vec2 p) {  // its direction, and how clear
  vec4 s = texture(uSlope, p / vec2(textureSize(uSlope, 0)));
  s /= max(s.w, 0.02);
  vec2 twice = vec2(s.x - s.y, 2.0 * s.z);
  float angle = 0.5 * atan(twice.y, twice.x + 1e-9);
  return vec3(-sin(angle), cos(angle), length(twice));
}
vec4 widths(vec2 p) {
  vec2 q = p / vec2(textureSize(uLevel1, 0));
  vec4 a = texture(uLevel1, q);
  vec4 b = texture(uLevel2, q);
  vec4 c = texture(uLevel3, q);
  return a.z < 0.3 ? vec4(0.0) : vec4(a.x / a.z, b.x / b.z, c.x / c.z, 1.0);
}
void main() {
  vec3 here = front(gl_FragCoord.xy);
  followed = vec4(0.0);
  if (here.z < 2.5) return;
  vec4 sum = widths(gl_FragCoord.xy);
  for (int side = -1; side <= 1; side += 2) {
    vec2 p = gl_FragCoord.xy;
    vec2 way = here.xy * float(side);
    for (int n = 1; n <= 12; n++) {
      p += 2.5 * way;
      vec2 next = front(p).xy;
      way = dot(next, way) < 0.0 ? -next : next;
      sum += exp(-float(n * n) / 72.0) * widths(p);
    }
  }
  if (sum.w == 0.0) return;
  vec3 density = sum.xyz / (sum.w * uRest);
  // The path amounts to a bell curve of 15 pixels.
  float chance = sqrt(0.6 * density.z / (12.566 * uNumber * 15.0));
  vec2 finer = vec2(density.x - density.y, density.y - density.z);
  vec2 trust = smoothstep(vec2(1.5), vec2(3.5), abs(finer) / (chance / sqrt(vec2(${WIDTHS[1]}, ${WIDTHS[2]}))));
  followed = vec4(density.z + dot(trust, finer), smoothstep(2.5, 6.0, here.z), 0.0, 0.0);
}`;

const COMBINE = `${HEAD}${ESTIMATE}
uniform sampler2D uEvidence, uFollowed;
out vec4 gas;  // density over that at rest, marked share, how clearly there is a front
void main() {
  ivec2 p = ivec2(gl_FragCoord.xy);
  readLevels(p);
  vec4 trust = smoothstep(vec4(5.0, 5.0, 3.5, 3.0), vec4(12.0, 12.0, 8.0, 7.0), texelFetch(uEvidence, p, 0));
  // Pixels half covered by a wall hold too few molecules for fine detail.
  trust *= smoothstep(0.5, 0.95, level[1].z);
  float density = level[${LEVELS - 1}].x;
  for (int k = 0; k < ${LEVELS - 1}; k++) density += trust[k] * (level[k].x - level[k + 1].x);
  vec2 followed = texelFetch(uFollowed, p, 0).xy;
  density = mix(density, followed.x, followed.y);
  gas = vec4(max(density, 0.0), level[3].y / max(level[3].x, 1e-4), followed.y, 0.0);
}`;

const RESOLVE = `${HEAD}
uniform sampler2D uLight, uGas;
uniform vec4 uPlace;
uniform vec2 uOrigin, uAlong;  // the tube on the canvas
uniform vec2 uGasScale;        // from pixels to the density picture
uniform vec4 uTone;            // light at rest, light per dot, share of single dots, step of the density picture
uniform vec4 uInside;
uniform vec2 uFade;            // where the gas fades out towards an open end
uniform float uSparse;         // how much of the picture is that of a small gas
out vec4 fragColor;
vec4 gas(vec2 p) {
  return texture(uGas, clamp(p, uInside.xz + 0.5, uInside.yw - 0.5) * uGasScale);
}
void main() {
  vec2 q = gl_FragCoord.xy - uOrigin;
  vec2 p = vec2(dot(q, uAlong), dot(q, vec2(uAlong.y, -uAlong.x))) + uPlace.yz;
  // Dots at the wall may reach a little beyond it.
  vec2 off = max(uInside.xz - p, p - uInside.yw);
  if (max(off.x, off.y) > 1.0) discard;
  vec2 dots = texelFetch(uLight, ivec2(p), 0).xy;
  vec3 here = gas(p).xyz;
  float marked = here.y;
  // Where the gas grows denser towards the piston it catches some light, like
  // the folds of a cloth, but only at fronts, not from the grain of a calm gas.
  vec2 fine = vec2(1.5 * uTone.w, 0.0);
  vec2 soft = 4.0 * fine;
  float folds = 1.5 * (gas(p - fine).x - gas(p + fine).x) + 0.7 * (gas(p + fine.yx).x - gas(p - fine.yx).x)
    + 1.0 * (gas(p - soft).x - gas(p + soft).x) + 0.6 * (gas(p + soft.yx).x - gas(p - soft.yx).x);
  float sheen = 1.0 + (1.0 - uTone.z) * here.z * clamp(folds, -0.4, 1.0);
  vec2 light = mix(here.x * uTone.x * vec2(1.0, marked), dots, uTone.z) * uTone.y;
  // Crowds shine brighter than their number. Marks do so less, or they would
  // turn white where it is dense and brown where it is thin; and among many
  // blue ones on the same pixel each has to be brighter to be seen.
  float crowd = clamp(here.x, 0.05, 3.2);
  vec3 glow = max(light.x - light.y, 0.0) * pow(crowd, 2.2) * vec3(0.85, 2.05, 3.3)
    + light.y * pow(crowd, 1.2) * mix(vec3(16.0, 7.4, 1.6), vec3(6.8, 2.3, 0.45), uTone.z);
  // Light adds up and then saturates like on film, blue through cyan to white
  // and amber to a warm white.
  vec3 color = 1.0 - exp(-glow * sheen);
  vec4 large = vec4(color, max(color.r, max(color.g, color.b)));
  // The CPU draws a small gas as plain dots before a glow where it is crowded.
  // So does this, and one look turns into the other as their number grows.
  float cover = min(dots.x, 1.0);
  float dense = max(here.x - 1.08, 0.0);
  float thin = clamp(0.92 - here.x, 0.0, 1.0);
  vec4 small = vec4(mix(vec3(0.39, 0.74, 0.94), vec3(1.0, 0.70, 0.24), dots.y / max(dots.x, 1e-4)) * cover, cover);
  small += (1.0 - cover) * vec4(vec3(0.06, 0.21, 0.40) * dense / (0.5 + dense), thin);
  fragColor = mix(large, small, uSparse) * (1.0 - smoothstep(uFade.x, uFade.y, p.x));
}`;

const PROGRAMS = {
  splat: { fragment: SPLAT, vertex: SPLAT_VERTEX },
  shrink: { fragment: SHRINK },
  smooth: { fragment: SMOOTH },
  evidence: { fragment: EVIDENCE },
  slope: { fragment: SLOPE },
  follow: { fragment: FOLLOW },
  combine: { fragment: COMBINE },
  resolve: { fragment: RESOLVE },
};
for (const [name, source] of Object.entries(PROGRAMS)) if (!source.vertex) PROGRAMS[name] = wholePicture(source);
export const VIEW_PROGRAMS = Object.values(PROGRAMS);

const LONE_DOT = 0.75; // light of a dot nobody else is near
const AT_REST = 0.1; // and of a pixel in a gas at rest, once dots overlap
const ALL_SMALL = 5000; // molecules per square height up to which they are drawn as the CPU draws them ...
const ALL_LARGE = 25000; // ... and from which none of that look is left, about 90,000 in the usual tube

export class GasView {
  constructor(glx) {
    this.glx = glx;
    for (const [name, source] of Object.entries(PROGRAMS)) this[name] = programOf(glx, source);
    this.key = "";
  }

  // `frame` says where the tube is: uCanvas (pixels), uOrigin (pixel of the
  // upper left corner of the tube), uAlong (unit vector of its axis, along x
  // or y) and uScale (pixels per tube height). `ratio` is the device pixel
  // ratio, which sets the smallest dot.
  draw(tube, { uCanvas, uOrigin, uAlong, uScale }, target = null, ratio = 1) {
    const { glx } = this;
    const { gl } = glx;
    const solid = tube.end !== "open";
    const far = Math.min(tube.length + 0.3, tube.endX);
    // The picture has the same pixels as the canvas, shifted by less than one.
    const down = [uAlong[1], -uAlong[0]];
    const shift = [uAlong, down].map((axis) => {
      const first = axis[0] * (0.5 - uOrigin[0]) + axis[1] * (0.5 - uOrigin[1]);
      return 1 + ((((0.5 - first) % 1) + 1) % 1);
    });
    const width = Math.ceil((tube.length + 0.3) * uScale) + 3;
    const height = Math.ceil(uScale) + 3;
    const density = tube.density * tube.filled; // of those that are there
    const spacing = uScale / Math.sqrt(density);
    // As large as they are, or larger where they would vanish.
    const dot = Math.max(tube.diameter * uScale, Math.min(3 * ratio, Math.max(1.5 * ratio, spacing * 0.46)));
    // At least about one molecule per pixel of the density picture.
    const step = Math.max(1, Math.min(8, Math.round(spacing)));
    const cover = Math.PI * ((dot / 2) ** 2 + 1 / 12); // light of a dot with its soft rim
    const rest = cover / spacing ** 2;
    this.allocate(width, height, step, rest > 8 ? "rg32f" : "rg16f");

    const place = [uScale, shift[0], shift[1], dot / 2];
    const inside = [tube.pistonX * uScale + shift[0], far * uScale + shift[0], shift[1], uScale + shift[1]];
    gl.bindFramebuffer(gl.FRAMEBUFFER, this.light.fbo);
    gl.viewport(0, 0, width, height);
    gl.clearBufferfv(gl.COLOR, 0, [0, 0, 0, 0]);
    gl.enable(gl.BLEND);
    gl.blendFunc(gl.ONE, gl.ONE);
    const { texture, widthBits, count } = tube.picture;
    glx.use(this.splat, { uState: texture, uWidthBits: widthBits, uPlace: place, uSize: [width, height], uLevels: tube.levels });
    gl.drawArrays(gl.POINTS, 0, count);
    gl.disable(gl.BLEND);

    const { levels, aside } = this;
    glx.draw(this.shrink, { uLight: this.light, uStep: step, uInside: inside }, levels[0]);
    levels.forEach((level, k) => {
      const apart = k === 0 ? 1 : 2 ** (k - 1);
      glx.draw(this.smooth, { uLight: k === 0 ? level : levels[k - 1], uAlong: [apart, 0] }, aside);
      glx.draw(this.smooth, { uLight: aside, uAlong: [0, apart] }, level);
    });
    const values = { ...Object.fromEntries(levels.map((level, k) => [`uLevel${k}`, level])), uRest: rest, uNumber: (step / spacing) ** 2 };
    glx.draw(this.evidence, values, this.proof);
    for (const apart of [1, 2, 3]) {
      glx.draw(this.smooth, { uLight: this.proof, uAlong: [apart, 0] }, aside);
      glx.draw(this.smooth, { uLight: aside, uAlong: [0, apart] }, this.proof);
    }
    glx.draw(this.slope, values, this.slopes);
    for (const apart of [2, 4, 6]) {
      glx.draw(this.smooth, { uLight: this.slopes, uAlong: [apart, 0] }, aside);
      glx.draw(this.smooth, { uLight: aside, uAlong: [0, apart] }, this.slopes);
    }
    glx.draw(this.follow, { ...values, uSlope: this.slopes }, this.followed);
    const { gas } = this;
    glx.draw(this.combine, { ...values, uEvidence: this.proof, uFollowed: this.followed }, gas);

    gl.enable(gl.BLEND);
    gl.blendFunc(gl.ONE, gl.ONE_MINUS_SRC_ALPHA);
    glx.use(this.resolve, {
      uLight: this.light, uGas: gas, uPlace: place, uOrigin, uAlong, uInside: inside,
      uGasScale: [1 / (step * gas.width), 1 / (step * gas.height)],
      uTone: [rest, (LONE_DOT ** -4 + (rest / AT_REST) ** 4) ** -0.25, 1 / (1 + (rest / 0.55) ** 1.5) ** 0.6, step],
      uSparse: Math.min(1, Math.max(0, Math.log(ALL_LARGE / density) / Math.log(ALL_LARGE / ALL_SMALL))),
      uFade: solid ? [1e6, 2e6] : [tube.length * uScale + shift[0], tube.endX * uScale + shift[0]],
    });
    gl.bindFramebuffer(gl.FRAMEBUFFER, target ? target.fbo : null);
    gl.viewport(0, 0, uCanvas[0], uCanvas[1]);
    gl.drawArrays(gl.TRIANGLES, 0, 3);
    gl.disable(gl.BLEND);
    gl.blendFunc(gl.ONE, gl.ZERO);
  }

  // Where many molecules share a pixel their sum needs 32 bits: next to it a
  // single dot is less than what the last digit of 16 bits stands for.
  allocate(width, height, step, format) {
    const key = `${width}x${height}/${step}/${format}`;
    if (key === this.key) return;
    const { glx } = this;
    const limit = glx.gl.getParameter(glx.gl.MAX_TEXTURE_SIZE);
    if (width > limit || height > limit) throw new Error("The picture of the tube is larger than this GPU allows.");
    this.dispose();
    this.key = key;
    this.light = glx.target(width, height, { format, filter: "nearest" });
    const small = () => glx.target(Math.ceil(width / step), Math.ceil(height / step), { format: "rgba16f" });
    this.levels = Array.from({ length: LEVELS }, small);
    this.aside = small();
    this.proof = small();
    this.slopes = small();
    this.followed = small();
    this.gas = small();
  }

  dispose() {
    this.glx.dispose(this.light, this.aside, this.proof, this.slopes, this.followed, this.gas, ...(this.levels || []));
  }
}
