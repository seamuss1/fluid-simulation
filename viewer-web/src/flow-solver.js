// Incompressible Navier-Stokes on a staggered (MAC) grid, entirely on the GPU.
//
// Layout: texel (i, j) of the velocity texture stores u on the cell's left
// face and v on its bottom face; pressure and dye live at cell centres. With
// this arrangement the discrete divergence, gradient, and the 5-point
// Laplacian are consistent, so the projection drives divergence to zero as
// the pressure solve converges (a collocated grid cannot).
//
// Pressure is solved with geometric multigrid (V-cycles of damped Jacobi
// smoothing), warm-started from the previous step. Time stepping uses the
// advection-reflection scheme (Zehnder et al. 2018): two half steps with the
// pressure correction reflected in between, which removes most of the kinetic
// energy the classic advect-then-project splitting destroys.
//
// Units: the domain is 1 unit tall and nx/ny units wide; velocity is in
// domain units per second. Grid resolution therefore changes fidelity, not
// the scene's behaviour.

import { createAdvection } from "./advect.js";

const HEADER = `#version 300 es
precision highp float;
precision highp sampler2D;
in vec2 vUv;
out vec4 fragColor;
uniform vec2 uTexel;
uniform vec2 uDomain;
`;

// Face-centred components are fetched half a cell away from the query point.
export const VELOCITY_GLSL = `
uniform sampler2D uVelocity;
uniform vec2 uTexel;
uniform vec2 uDomain;
vec2 velocityAt(vec2 uv) {
  float u = texture(uVelocity, uv + vec2(0.5 * uTexel.x, 0.0)).r;
  float v = texture(uVelocity, uv + vec2(0.0, 0.5 * uTexel.y)).g;
  return vec2(u, v) / uDomain;
}
`;

const SOLID = `
uniform sampler2D uSolid;
float solid(vec2 uv) { return step(0.5, texture(uSolid, uv).r); }
`;

const STAGGERED_TRACE = `
vec2 velocityAt(vec2 uv) {
  float u = texture(uVelocity, uv + vec2(0.5 * uTexel.x, 0.0)).r;
  float v = texture(uVelocity, uv + vec2(0.0, 0.5 * uTexel.y)).g;
  return vec2(u, v) / uDomain;
}
vec2 trace(vec2 uv) {
  vec2 mid = uv - 0.5 * uDt * velocityAt(uv);
  return uv - uDt * velocityAt(mid);
}
`;

// Neighbour mask bits: left = 1, right = 2, bottom = 4, top = 8.
const STENCIL = `
vec4 neighbours(float mask) {
  float fl = mod(mask, 2.0); mask = floor(mask * 0.5);
  float fr = mod(mask, 2.0); mask = floor(mask * 0.5);
  float fb = mod(mask, 2.0);
  return vec4(fl, fr, fb, floor(mask * 0.5));
}
float neighbourSum(vec2 uv, vec4 f) {
  return f.x * texture(uPressure, uv - vec2(uLevelTexel.x, 0.0)).r + f.y * texture(uPressure, uv + vec2(uLevelTexel.x, 0.0)).r
    + f.z * texture(uPressure, uv - vec2(0.0, uLevelTexel.y)).r + f.w * texture(uPressure, uv + vec2(0.0, uLevelTexel.y)).r;
}
`;

const SHADERS = {
  // Semi-Lagrangian transport of the face-centred field uSource by uVelocity.
  // Each component is traced back from its own face position.
  advectVelocity: `${HEADER}
uniform sampler2D uVelocity;
uniform sampler2D uSource;
uniform float uDt;
uniform float uDamping;
${STAGGERED_TRACE}
void main() {
  vec2 hx = vec2(0.5 * uTexel.x, 0.0);
  vec2 hy = vec2(0.0, 0.5 * uTexel.y);
  float u = texture(uSource, trace(vUv - hx) + hx).r;
  float v = texture(uSource, trace(vUv - hy) + hy).g;
  fragColor = vec4(vec2(u, v) * uDamping, 0.0, 1.0);
}`,

  // MacCormack correction for velocity: remove the error estimated from the
  // forward/backward pair, limited per component to the range of the four
  // source samples around the departure point.
  correctVelocity: `${HEADER}
uniform sampler2D uVelocity;
uniform sampler2D uSource;
uniform sampler2D uForward;
uniform sampler2D uBackward;
uniform float uDt;
uniform float uDamping;
${STAGGERED_TRACE}
vec2 range(vec2 departure, int channel) {
  vec2 base = (floor(departure / uTexel - 0.5) + 0.5) * uTexel;
  float a = texture(uSource, base)[channel];
  float b = texture(uSource, base + vec2(uTexel.x, 0.0))[channel];
  float c = texture(uSource, base + vec2(0.0, uTexel.y))[channel];
  float d = texture(uSource, base + uTexel)[channel];
  return vec2(min(min(a, b), min(c, d)), max(max(a, b), max(c, d)));
}
void main() {
  vec2 hx = vec2(0.5 * uTexel.x, 0.0);
  vec2 hy = vec2(0.0, 0.5 * uTexel.y);
  vec2 corrected = texture(uForward, vUv).rg + 0.5 * (texture(uSource, vUv).rg - texture(uBackward, vUv).rg);
  vec2 ru = range(trace(vUv - hx) + hx, 0);
  vec2 rv = range(trace(vUv - hy) + hy, 1);
  fragColor = vec4(vec2(clamp(corrected.x, ru.x, ru.y), clamp(corrected.y, rv.x, rv.y)) * uDamping, 0.0, 1.0);
}`,

  // h * vorticity at the lower-left corner of each cell.
  curl: `${HEADER}
uniform sampler2D uVelocity;
void main() {
  vec2 c = texture(uVelocity, vUv).rg;
  float vLeft = texture(uVelocity, vUv - vec2(uTexel.x, 0.0)).g;
  float uBelow = texture(uVelocity, vUv - vec2(0.0, uTexel.y)).r;
  fragColor = vec4((c.g - vLeft) - (c.r - uBelow), 0.0, 0.0, 1.0);
}`,

  // Body forces, then the no-penetration condition on every blocked face.
  forces: `${HEADER}
uniform sampler2D uVelocity;
uniform sampler2D uScalar;
uniform sampler2D uCurl;
uniform float uDt;
uniform float uBuoyancy;
uniform float uBuoyancyReference;
uniform vec3 uBuoyancyWeights;
uniform float uConfinement;
${SOLID}
float curlAt(vec2 p) { return texture(uCurl, p + 0.5 * uTexel).r; }
vec2 confinement(vec2 p) {
  float l = abs(curlAt(p - vec2(uTexel.x, 0.0)));
  float r = abs(curlAt(p + vec2(uTexel.x, 0.0)));
  float b = abs(curlAt(p - vec2(0.0, uTexel.y)));
  float t = abs(curlAt(p + vec2(0.0, uTexel.y)));
  vec2 grad = vec2(r - l, t - b);
  float len = length(grad);
  if (len < 1e-7) return vec2(0.0);
  vec2 n = grad / len;
  return uConfinement * curlAt(p) * vec2(n.y, -n.x);
}
void main() {
  vec2 velocity = texture(uVelocity, vUv).rg;
  vec2 uFace = vUv - vec2(0.5 * uTexel.x, 0.0);
  vec2 vFace = vUv - vec2(0.0, 0.5 * uTexel.y);
  if (uBuoyancy != 0.0) {
    float density = dot(texture(uScalar, vFace).rgb, uBuoyancyWeights) - uBuoyancyReference;
    velocity.y += uDt * uBuoyancy * density;
  }
  if (uConfinement > 0.0) {
    velocity.x += uDt * confinement(uFace).x;
    velocity.y += uDt * confinement(vFace).y;
  }
  float here = solid(vUv);
  if (here + solid(vUv - vec2(uTexel.x, 0.0)) > 0.5) velocity.x = 0.0;
  if (here + solid(vUv - vec2(0.0, uTexel.y)) > 0.5) velocity.y = 0.0;
  fragColor = vec4(velocity, 0.0, 1.0);
}`,

  // One diffusion pass. Explicit mode advances x by a * Laplacian(x) (stable
  // for a <= 1/4); implicit mode is a Jacobi sweep of (I - a L) x = b.
  diffuse: `${HEADER}
uniform sampler2D uIterate;
uniform sampler2D uRhs;
uniform vec2 uCellTexel;
uniform float uAlpha;
uniform float uExplicit;
uniform float uThermalWall;
void main() {
  vec4 sum = texture(uIterate, vUv - vec2(uCellTexel.x, 0.0)) + texture(uIterate, vUv + vec2(uCellTexel.x, 0.0))
    + texture(uIterate, vUv - vec2(0.0, uCellTexel.y)) + texture(uIterate, vUv + vec2(0.0, uCellTexel.y));
  vec4 value = uExplicit > 0.5
    ? texture(uIterate, vUv) + uAlpha * (sum - 4.0 * texture(uIterate, vUv))
    : (texture(uRhs, vUv) + uAlpha * sum) / (1.0 + 4.0 * uAlpha);
  if (uThermalWall > 0.0) {
    // Isothermal plates: hot floor, cold ceiling.
    if (vUv.y < uThermalWall) value = vec4(1.0, 0.0, 0.0, 1.0);
    else if (vUv.y > 1.0 - uThermalWall) value = vec4(0.0, 0.0, 0.0, 1.0);
  }
  fragColor = value;
}`,

  // r: h * divergence. g: the cell's fluid-neighbour mask (0 for a solid).
  divergence: `${HEADER}
uniform sampler2D uVelocity;
uniform sampler2D uBits;
void main() {
  float bits = floor(texture(uBits, vUv).r * 255.0 + 0.5);
  if (bits < 0.5) { fragColor = vec4(0.0); return; }
  vec2 c = texture(uVelocity, vUv).rg;
  float uRight = texture(uVelocity, vUv + vec2(uTexel.x, 0.0)).r;
  float vTop = texture(uVelocity, vUv + vec2(0.0, uTexel.y)).g;
  fragColor = vec4(uRight - c.r + vTop - c.g, bits, 0.0, 1.0);
}`,

  // Damped Jacobi sweep of the pressure Poisson equation on one multigrid
  // level. A solid neighbour drops out of the stencil, which is the Neumann
  // (zero normal gradient) wall condition.
  smooth: `${HEADER}
uniform sampler2D uPressure;
uniform sampler2D uRhs;
uniform vec2 uLevelTexel;
uniform float uOmega;
${STENCIL}
void main() {
  vec2 d = texture(uRhs, vUv).rg;
  vec4 f = neighbours(d.g);
  float n = f.x + f.y + f.z + f.w;
  if (n < 0.5) { fragColor = vec4(0.0); return; }
  float p = texture(uPressure, vUv).r;
  fragColor = vec4(mix(p, (neighbourSum(vUv, f) - d.r) / n, uOmega), 0.0, 0.0, 1.0);
}`,

  // Residual of the fine level, summed over each coarse cell's four children
  // (the factor 4 from the doubled cell size is folded into the sum).
  restrict: `${HEADER}
uniform sampler2D uPressure;
uniform sampler2D uRhs;
uniform sampler2D uBits;
uniform vec2 uLevelTexel;
${STENCIL}
float residual(vec2 uv) {
  vec2 d = texture(uRhs, uv).rg;
  vec4 f = neighbours(d.g);
  float n = f.x + f.y + f.z + f.w;
  if (n < 0.5) return 0.0;
  return d.r - (neighbourSum(uv, f) - n * texture(uPressure, uv).r);
}
void main() {
  float bits = floor(texture(uBits, vUv).r * 255.0 + 0.5);
  if (bits < 0.5) { fragColor = vec4(0.0); return; }
  vec2 o = 0.5 * uLevelTexel;
  float r = residual(vUv + vec2(-o.x, -o.y)) + residual(vUv + vec2(o.x, -o.y))
    + residual(vUv + vec2(-o.x, o.y)) + residual(vUv + vec2(o.x, o.y));
  fragColor = vec4(r, bits, 0.0, 1.0);
}`,

  // Adds the coarse-level correction, interpolated bilinearly by the sampler.
  correct: `${HEADER}
uniform sampler2D uPressure;
uniform sampler2D uCoarse;
uniform sampler2D uRhs;
void main() {
  if (texture(uRhs, vUv).g < 0.5) { fragColor = vec4(0.0); return; }
  fragColor = vec4(texture(uPressure, vUv).r + texture(uCoarse, vUv).r, 0.0, 0.0, 1.0);
}`,

  // Reflection about the divergence-free field: 2 * projected - unprojected.
  reflect: `${HEADER}
uniform sampler2D uProjected;
uniform sampler2D uUnprojected;
void main() {
  fragColor = vec4(2.0 * texture(uProjected, vUv).rg - texture(uUnprojected, vUv).rg, 0.0, 1.0);
}`,

  project: `${HEADER}
uniform sampler2D uVelocity;
uniform sampler2D uPressure;
${SOLID}
void main() {
  vec2 dx = vec2(uTexel.x, 0.0);
  vec2 dy = vec2(0.0, uTexel.y);
  vec2 velocity = texture(uVelocity, vUv).rg;
  float p = texture(uPressure, vUv).r;
  velocity -= vec2(p - texture(uPressure, vUv - dx).r, p - texture(uPressure, vUv - dy).r);
  float here = solid(vUv);
  if (here + solid(vUv - dx) > 0.5) velocity.x = 0.0;
  if (here + solid(vUv - dy) > 0.5) velocity.y = 0.0;
  fragColor = vec4(velocity, 0.0, 1.0);
}`,

  // Up to eight Gaussian sources per pass.
  splat: `${HEADER}
uniform sampler2D uTarget;
uniform vec4 uSplatPoint[8];
uniform vec4 uSplatValue[8];
uniform int uCount;
uniform float uLimit;
uniform vec2 uWrap;
void main() {
  vec4 value = texture(uTarget, vUv);
  for (int i = 0; i < 8; i++) {
    if (i >= uCount) break;
    vec2 d = vUv - uSplatPoint[i].xy;
    d -= uWrap * round(d);
    d *= uDomain;
    float r = uSplatPoint[i].z;
    value += uSplatValue[i] * exp(-dot(d, d) / (r * r));
  }
  fragColor = clamp(value, vec4(-uLimit), vec4(uLimit));
}`,

  copy: `${HEADER}
uniform sampler2D uSource;
void main() { fragColor = texture(uSource, vUv); }`,
};

// Grid sides are multiples of 32 so the multigrid hierarchy can halve the
// grid five times.
export function flowGridFor(longSide, aspect) {
  const snap = (value) => Math.max(32, Math.round(value / 32) * 32);
  return aspect >= 1
    ? { nx: snap(longSide), ny: snap(longSide / aspect) }
    : { nx: snap(longSide * aspect), ny: snap(longSide) };
}

export class FlowSolver {
  constructor(glx, { nx, ny, dyeScale = 1, wrapX = false, wrapY = false, pressureCycles = 2, highOrder = true, dyeFormat = "rgba16f" }) {
    this.glx = glx;
    this.nx = nx;
    this.ny = ny;
    this.dyeScale = dyeScale;
    this.wrapX = wrapX;
    this.wrapY = wrapY;
    this.pressureCycles = pressureCycles;
    this.highOrder = highOrder;
    // Half floats truncate on some GPUs, which slowly drains a long-lived
    // scalar. Scenes whose dye is a physical quantity ask for "rgba32f".
    this.dyeFormat = dyeFormat === "rgba32f" && !glx.floatLinear ? "rgba16f" : dyeFormat;
    this.params = {
      viscosity: 0,
      diffusivity: 0,
      buoyancy: 0,
      buoyancyWeights: [1 / 3, 1 / 3, 1 / 3],
      buoyancyReference: 0,
      confinement: 0,
      velocityDamping: 1,
      dyeDissipation: 1,
      thermalWalls: false,
      dyeLimit: 4,
    };
    this.pendingSplats = [];
    this.programs = {};
    for (const key in SHADERS) this.programs[key] = glx.program(SHADERS[key]);
    this.advection = createAdvection(glx, VELOCITY_GLSL);
    this.allocate();
  }

  allocate() {
    const { glx, nx, ny } = this;
    const wrap = { wrapS: this.wrapX ? "repeat" : "clamp", wrapT: this.wrapY ? "repeat" : "clamp" };
    // Full floats where the device can filter them; half floats otherwise.
    const precise = glx.floatLinear;
    this.velocity = glx.double(nx, ny, { format: precise ? "rg32f" : "rg16f", ...wrap });
    this.velocityScratch = glx.target(nx, ny, { format: precise ? "rg32f" : "rg16f", ...wrap });
    this.velocityScratchB = glx.target(nx, ny, { format: precise ? "rg32f" : "rg16f", ...wrap });
    this.velocityReflected = glx.target(nx, ny, { format: precise ? "rg32f" : "rg16f", ...wrap });
    this.curl = glx.target(nx, ny, { format: "r16f", ...wrap });
    this.dyeWidth = nx * this.dyeScale;
    this.dyeHeight = ny * this.dyeScale;
    this.dye = glx.double(this.dyeWidth, this.dyeHeight, { format: this.dyeFormat, ...wrap });
    this.dyeScratchA = glx.target(this.dyeWidth, this.dyeHeight, { format: this.dyeFormat, ...wrap });
    this.dyeScratchB = glx.target(this.dyeWidth, this.dyeHeight, { format: this.dyeFormat, ...wrap });

    // A one-cell solid ring closes every non-periodic side of the domain.
    let mask = new Uint8Array(nx * ny);
    for (let j = 0; j < ny; j += 1) {
      for (let i = 0; i < nx; i += 1) {
        const wallX = !this.wrapX && (i === 0 || i === nx - 1);
        const wallY = !this.wrapY && (j === 0 || j === ny - 1);
        if (wallX || wallY) mask[j * nx + i] = 255;
      }
    }
    this.solid = glx.texture(nx, ny, { format: "r8", filter: "nearest", ...wrap, data: mask });

    // Multigrid hierarchy. Each level stores pressure, the right-hand side,
    // and a static per-cell mask of which neighbours are fluid. A coarse cell
    // is solid only when all four of its children are.
    this.levels = [];
    let width = nx;
    let height = ny;
    for (;;) {
      const bits = neighbourBits(mask, width, height, this.wrapX, this.wrapY);
      this.levels.push({
        width,
        height,
        texel: [1 / width, 1 / height],
        pressure: glx.double(width, height, { format: precise ? "r32f" : "r16f", ...wrap }),
        rhs: glx.target(width, height, { format: precise ? "rg32f" : "rg16f", filter: "nearest", ...wrap }),
        bits: glx.texture(width, height, { format: "r8", filter: "nearest", ...wrap, data: bits }),
      });
      if (width % 2 || height % 2 || Math.min(width, height) < 12 || this.levels.length >= 8) break;
      mask = coarsenMask(mask, width, height);
      width /= 2;
      height /= 2;
    }
    this.pressure = this.levels[0].pressure;
    this.divergence = this.levels[0].rhs;
  }

  get common() {
    return { uTexel: [1 / this.nx, 1 / this.ny], uDomain: [this.nx / this.ny, 1] };
  }

  setVelocity(fn) {
    const { nx, ny } = this;
    const data = new Float32Array(nx * ny * 2);
    const width = nx / ny;
    for (let j = 0; j < ny; j += 1) {
      for (let i = 0; i < nx; i += 1) {
        const index = (j * nx + i) * 2;
        // u at the left face, v at the bottom face (world coordinates).
        data[index] = fn((i / nx) * width, (j + 0.5) / ny)[0];
        data[index + 1] = fn(((i + 0.5) / nx) * width, j / ny)[1];
      }
    }
    this.glx.upload(this.velocity.read.texture, nx, ny, this.velocity.read.format, data);
    this.clearPressure();
  }

  setDye(fn) {
    const { dyeWidth, dyeHeight } = this;
    const data = new Float32Array(dyeWidth * dyeHeight * 4);
    const width = this.nx / this.ny;
    const color = [0, 0, 0, 1];
    for (let j = 0; j < dyeHeight; j += 1) {
      for (let i = 0; i < dyeWidth; i += 1) {
        fn(((i + 0.5) / dyeWidth) * width, (j + 0.5) / dyeHeight, color);
        data.set(color, (j * dyeWidth + i) * 4);
      }
    }
    this.glx.upload(this.dye.read.texture, dyeWidth, dyeHeight, this.dyeFormat, data);
  }

  clearPressure() {
    this.clearTargets(this.pressure.read, this.pressure.write);
  }

  clearTargets(...targets) {
    const gl = this.glx.gl;
    for (const target of targets) {
      gl.bindFramebuffer(gl.FRAMEBUFFER, target.fbo);
      gl.clearColor(0, 0, 0, 0);
      gl.clear(gl.COLOR_BUFFER_BIT);
    }
  }

  clear() {
    const gl = this.glx.gl;
    for (const target of [this.velocity.read, this.velocity.write, this.dye.read, this.dye.write]) {
      gl.bindFramebuffer(gl.FRAMEBUFFER, target.fbo);
      gl.clearColor(0, 0, 0, 0);
      gl.clear(gl.COLOR_BUFFER_BIT);
    }
    this.clearPressure();
    this.pendingSplats.length = 0;
  }

  // x, y in uv (origin bottom-left); velocity in domain units per second;
  // radius in domain units.
  splat(x, y, velocity, color, radius) {
    this.pendingSplats.push({ x, y, velocity, color, radius });
  }

  flushSplats() {
    const queue = this.pendingSplats;
    if (queue.length === 0) return;
    const points = new Float32Array(32);
    const velocities = new Float32Array(32);
    const colors = new Float32Array(32);
    const wrap = [this.wrapX ? 1 : 0, this.wrapY ? 1 : 0];
    for (let start = 0; start < queue.length; start += 8) {
      const count = Math.min(8, queue.length - start);
      let anyVelocity = false;
      let anyColor = false;
      for (let k = 0; k < count; k += 1) {
        const item = queue[start + k];
        points.set([item.x, item.y, item.radius, 0], k * 4);
        velocities.set([item.velocity[0], item.velocity[1], 0, 0], k * 4);
        colors.set([item.color[0], item.color[1], item.color[2], 0], k * 4);
        anyVelocity ||= item.velocity[0] !== 0 || item.velocity[1] !== 0;
        anyColor ||= item.color[0] !== 0 || item.color[1] !== 0 || item.color[2] !== 0;
      }
      const shared = { ...this.common, uSplatPoint: points, uCount: count, uWrap: wrap };
      if (anyVelocity) {
        this.glx.draw(this.programs.splat, { ...shared, uTarget: this.velocity, uSplatValue: velocities, uLimit: 40 }, this.velocity.write);
        this.velocity.swap();
      }
      if (anyColor) {
        this.glx.draw(this.programs.splat, { ...shared, uTarget: this.dye, uSplatValue: colors, uLimit: this.params.dyeLimit }, this.dye.write);
        this.dye.swap();
      }
    }
    queue.length = 0;
  }

  // Diffuses pair.read by `alpha` (= diffusivity * dt / h^2); the result
  // becomes pair.read. `scratchKey` names a third same-size target on `this`.
  // Explicit sub-steps are exact for the smooth modes that matter and are
  // used whenever a reasonable number of them is stable; beyond that an
  // unconditionally stable Jacobi iteration takes over. Films have the time
  // for as many as it takes.
  diffuse(pair, scratchKey, alpha, cellTexel, thermalWall = 0) {
    const explicitPasses = Math.max(1, Math.ceil(alpha / 0.22));
    const explicit = explicitPasses <= 24 || Boolean(this.glx.offline);
    const passes = explicit ? explicitPasses : 24;
    const uniforms = {
      uCellTexel: cellTexel,
      uAlpha: explicit ? alpha / passes : alpha,
      uExplicit: explicit ? 1 : 0,
      uThermalWall: thermalWall,
    };
    const rhs = pair.read;
    let source = rhs;
    let targetA = pair.write;
    let targetB = this[scratchKey];
    for (let index = 0; index < passes; index += 1) {
      this.glx.draw(this.programs.diffuse, { ...uniforms, uIterate: source.texture, uRhs: rhs.texture }, targetA);
      source = targetA;
      [targetA, targetB] = [targetB, targetA];
    }
    // `source` holds the answer; `targetA` and `rhs` are now free.
    pair.read = source;
    pair.write = targetA;
    this[scratchKey] = rhs;
  }

  // Transports `source` by `advector` into `out` (none may alias the others
  // or the two scratch targets).
  advectVelocity(advector, source, dt, damping, out) {
    const { glx, programs } = this;
    const uniforms = { ...this.common, uVelocity: advector };
    if (!this.highOrder) {
      glx.draw(programs.advectVelocity, { ...uniforms, uSource: source, uDt: dt, uDamping: damping }, out);
      return;
    }
    glx.draw(programs.advectVelocity, { ...uniforms, uSource: source, uDt: dt, uDamping: 1 }, this.velocityScratch);
    glx.draw(programs.advectVelocity, { ...uniforms, uSource: this.velocityScratch, uDt: -dt, uDamping: 1 }, this.velocityScratchB);
    glx.draw(programs.correctVelocity, {
      ...uniforms, uSource: source, uForward: this.velocityScratch, uBackward: this.velocityScratchB, uDt: dt, uDamping: damping,
    }, out);
  }

  // Body forces, wall conditions, and implicit viscosity over `dt`.
  applyForces(dt) {
    const { glx, programs, params, common } = this;
    if (params.confinement > 0) {
      glx.draw(programs.curl, { ...common, uVelocity: this.velocity }, this.curl);
    }
    glx.draw(programs.forces, {
      ...common,
      uVelocity: this.velocity,
      uScalar: this.dye,
      uCurl: this.curl,
      uSolid: this.solid,
      uDt: dt,
      uBuoyancy: params.buoyancy,
      uBuoyancyReference: params.buoyancyReference,
      uBuoyancyWeights: params.buoyancyWeights,
      uConfinement: params.confinement,
    }, this.velocity.write);
    this.velocity.swap();

    if (params.viscosity > 0) {
      const h = 1 / this.ny;
      this.diffuse(this.velocity, "velocityScratch", (params.viscosity * dt) / (h * h), common.uTexel);
    }
  }

  step(dt) {
    const { glx, programs, params, common } = this;
    this.flushSplats();

    if (this.highOrder) {
      // Advection-reflection: half step, project, reflect, half step, project.
      const half = dt / 2;
      const damping = Math.sqrt(params.velocityDamping);
      this.advectVelocity(this.velocity.read, this.velocity.read, half, damping, this.velocity.write);
      this.velocity.swap();
      this.applyForces(half);
      this.project();
      // After the projection's swap, the write side still holds the
      // unprojected field.
      glx.draw(programs.reflect, { ...common, uProjected: this.velocity.read, uUnprojected: this.velocity.write }, this.velocityReflected);
      this.advectVelocity(this.velocity.read, this.velocityReflected, half, damping, this.velocity.write);
      this.velocity.swap();
      this.applyForces(half);
      this.project();
    } else {
      this.advectVelocity(this.velocity.read, this.velocity.read, dt, params.velocityDamping, this.velocity.write);
      this.velocity.swap();
      this.applyForces(dt);
      this.project();
    }

    this.advection.advect(
      this.dye, this.dyeScratchA, this.dyeScratchB,
      { ...common, uVelocity: this.velocity },
      dt, params.dyeDissipation, this.highOrder,
    );

    if (params.diffusivity > 0 || params.thermalWalls) {
      const dyeH = 1 / this.dyeHeight;
      this.diffuse(
        this.dye, "dyeScratchA", (params.diffusivity * dt) / (dyeH * dyeH),
        [1 / this.dyeWidth, dyeH], params.thermalWalls ? 1 / this.ny : 0,
      );
    }
  }

  smooth(level, sweeps) {
    for (let index = 0; index < sweeps; index += 1) {
      this.glx.draw(this.programs.smooth, {
        uPressure: level.pressure, uRhs: level.rhs, uLevelTexel: level.texel, uOmega: 0.8,
      }, level.pressure.write);
      level.pressure.swap();
    }
  }

  // One multigrid V-cycle on the pressure equation.
  vCycle() {
    const { glx, programs, levels } = this;
    const last = levels.length - 1;
    for (let index = 0; index < last; index += 1) {
      const fine = levels[index];
      const coarse = levels[index + 1];
      this.smooth(fine, 2);
      glx.draw(programs.restrict, { uPressure: fine.pressure, uRhs: fine.rhs, uBits: coarse.bits, uLevelTexel: fine.texel }, coarse.rhs);
      this.clearTargets(coarse.pressure.read);
    }
    this.smooth(levels[last], 24);
    for (let index = last - 1; index >= 0; index -= 1) {
      const fine = levels[index];
      glx.draw(programs.correct, { uPressure: fine.pressure, uCoarse: levels[index + 1].pressure, uRhs: fine.rhs }, fine.pressure.write);
      fine.pressure.swap();
      this.smooth(fine, 2);
    }
  }

  project() {
    const { glx, programs, common, levels } = this;
    glx.draw(programs.divergence, { ...common, uVelocity: this.velocity, uBits: levels[0].bits }, this.divergence);
    // The previous pressure field is the starting guess (warm start).
    for (let cycle = 0; cycle < this.pressureCycles; cycle += 1) this.vCycle();
    glx.draw(programs.project, { ...common, uVelocity: this.velocity, uPressure: this.pressure, uSolid: this.solid }, this.velocity.write);
    this.velocity.swap();
  }

  // Mean |h div u| of the current field, relative to the mean face speed.
  divergenceResidual() {
    const { glx, programs, common } = this;
    glx.draw(programs.divergence, { ...common, uVelocity: this.velocity, uBits: this.levels[0].bits }, this.divergence);
    const div = glx.reduce(this.divergence.texture, this.nx, this.ny, "abs");
    const speed = glx.reduce(this.velocity.read.texture, this.nx, this.ny, "abs");
    const scale = speed.meanR + speed.meanG;
    return { absolute: div.meanR, relative: scale > 1e-9 ? div.meanR / scale : 0, meanSpeed: scale * 0.5 };
  }

  // Resamples another solver's state onto this grid (resize, tier change).
  copyFrom(other) {
    const { glx, programs, common } = this;
    glx.draw(programs.copy, { ...common, uSource: other.velocity }, this.velocity.read);
    glx.draw(programs.copy, { ...common, uSource: other.dye }, this.dye.read);
  }

  dispose() {
    for (const level of this.levels) this.glx.dispose(level.pressure, level.rhs, level.bits);
    this.glx.dispose(
      this.velocity, this.velocityScratch, this.velocityScratchB, this.velocityReflected, this.curl,
      this.dye, this.dyeScratchA, this.dyeScratchB, this.solid,
      ...Object.values(this.programs),
    );
    this.advection.dispose();
  }
}

function neighbourBits(mask, width, height, wrapX, wrapY) {
  const bits = new Uint8Array(width * height);
  const fluid = (i, j) => {
    if (i < 0 || i >= width) {
      if (!wrapX) return false;
      i = (i + width) % width;
    }
    if (j < 0 || j >= height) {
      if (!wrapY) return false;
      j = (j + height) % height;
    }
    return mask[j * width + i] === 0;
  };
  for (let j = 0; j < height; j += 1) {
    for (let i = 0; i < width; i += 1) {
      if (mask[j * width + i]) continue;
      bits[j * width + i] = (fluid(i - 1, j) ? 1 : 0) | (fluid(i + 1, j) ? 2 : 0) | (fluid(i, j - 1) ? 4 : 0) | (fluid(i, j + 1) ? 8 : 0);
    }
  }
  return bits;
}

function coarsenMask(mask, width, height) {
  const halfWidth = width / 2;
  const coarse = new Uint8Array(halfWidth * (height / 2));
  for (let j = 0; j < height / 2; j += 1) {
    for (let i = 0; i < halfWidth; i += 1) {
      const base = 2 * j * width + 2 * i;
      if (mask[base] && mask[base + 1] && mask[base + width] && mask[base + width + 1]) coarse[j * halfWidth + i] = 255;
    }
  }
  return coarse;
}
