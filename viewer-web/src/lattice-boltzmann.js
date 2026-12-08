// D2Q9 lattice-Boltzmann solver (BGK collision with an optional Smagorinsky
// subgrid model), one fragment-shader pass per time step.
//
// State is three RGBA32F textures written together through multiple render
// targets. They hold post-collision populations as deviations from the
// lattice weights (f_i - w_i), which keeps single-precision round-off far
// below the flow signal:
//   A = (f0, f1, f2, f3)   B = (f4, f5, f6, f7)   C = (f8, rho, ux, uy)
// Each step pulls populations from upstream neighbours (streaming), applies
// half-way bounce-back at solid cells, and relaxes toward equilibrium.

const E = [[0, 0], [1, 0], [0, 1], [-1, 0], [0, -1], [1, 1], [-1, 1], [-1, -1], [1, -1]];
const W = [4 / 9, 1 / 9, 1 / 9, 1 / 9, 1 / 9, 1 / 36, 1 / 36, 1 / 36, 1 / 36];

const LATTICE_GLSL = `
const vec2 E[9] = vec2[9](vec2(0, 0), vec2(1, 0), vec2(0, 1), vec2(-1, 0), vec2(0, -1),
  vec2(1, 1), vec2(-1, 1), vec2(-1, -1), vec2(1, -1));
const float W[9] = float[9](4.0 / 9.0, 1.0 / 9.0, 1.0 / 9.0, 1.0 / 9.0, 1.0 / 9.0,
  1.0 / 36.0, 1.0 / 36.0, 1.0 / 36.0, 1.0 / 36.0);
// Equilibrium minus the lattice weight.
float equilibrium(int i, float rho, vec2 u) {
  float eu = dot(E[i], u);
  return W[i] * ((rho - 1.0) + rho * (3.0 * eu + 4.5 * eu * eu - 1.5 * dot(u, u)));
}
`;

const STEP = `#version 300 es
precision highp float;
precision highp sampler2D;
uniform sampler2D uA;
uniform sampler2D uB;
uniform sampler2D uC;
uniform sampler2D uSolid;
uniform ivec2 uSize;
uniform int uBoundary;      // 0: wind tunnel (inlet/outlet in x, periodic y). 1: fully periodic.
uniform float uTau;
uniform float uSmagorinsky;
uniform vec2 uInlet;
uniform vec2 uForce;
uniform float uSponge;
layout(location = 0) out vec4 oA;
layout(location = 1) out vec4 oB;
layout(location = 2) out vec4 oC;
${LATTICE_GLSL}
ivec2 wrap(ivec2 p) {
  p.y = (p.y + uSize.y) % uSize.y;
  p.x = uBoundary == 1 ? (p.x + uSize.x) % uSize.x : clamp(p.x, 0, uSize.x - 1);
  return p;
}
bool solidAt(ivec2 p) { return texelFetch(uSolid, p, 0).r > 0.5; }

void writeEquilibrium(float rho, vec2 u) {
  oA = vec4(equilibrium(0, rho, u), equilibrium(1, rho, u), equilibrium(2, rho, u), equilibrium(3, rho, u));
  oB = vec4(equilibrium(4, rho, u), equilibrium(5, rho, u), equilibrium(6, rho, u), equilibrium(7, rho, u));
  oC = vec4(equilibrium(8, rho, u), rho, u);
}

void main() {
  ivec2 p = ivec2(gl_FragCoord.xy);
  if (solidAt(p)) {
    // Solid cells hold resting fluid so an erased wall leaves a sane state.
    oA = vec4(0.0); oB = vec4(0.0); oC = vec4(0.0, 1.0, 0.0, 0.0);
    return;
  }
  if (uBoundary == 0) {
    if (p.x == 0) { writeEquilibrium(1.0, uInlet); return; }
    if (p.x == uSize.x - 1) {
      // Zero-gradient outflow.
      ivec2 q = p - ivec2(1, 0);
      oA = texelFetch(uA, q, 0); oB = texelFetch(uB, q, 0); oC = texelFetch(uC, q, 0);
      return;
    }
  }

  vec4 a = texelFetch(uA, p, 0);
  vec4 b = texelFetch(uB, p, 0);
  float c = texelFetch(uC, p, 0).r;

  // Streaming. A population that would arrive from a solid cell is instead
  // this cell's own opposite population, reflected (bounce-back).
  float f[9];
  ivec2 q;
  f[0] = a.x;
  q = wrap(p - ivec2(1, 0));   f[1] = solidAt(q) ? a.w : texelFetch(uA, q, 0).y;
  q = wrap(p - ivec2(0, 1));   f[2] = solidAt(q) ? b.x : texelFetch(uA, q, 0).z;
  q = wrap(p + ivec2(1, 0));   f[3] = solidAt(q) ? a.y : texelFetch(uA, q, 0).w;
  q = wrap(p + ivec2(0, 1));   f[4] = solidAt(q) ? a.z : texelFetch(uB, q, 0).x;
  q = wrap(p - ivec2(1, 1));   f[5] = solidAt(q) ? b.w : texelFetch(uB, q, 0).y;
  q = wrap(p + ivec2(1, -1));  f[6] = solidAt(q) ? c   : texelFetch(uB, q, 0).z;
  q = wrap(p + ivec2(1, 1));   f[7] = solidAt(q) ? b.y : texelFetch(uB, q, 0).w;
  q = wrap(p + ivec2(-1, 1));  f[8] = solidAt(q) ? b.z : texelFetch(uC, q, 0).x;

  float rho = 1.0;
  vec2 momentum = vec2(0.0);
  for (int i = 0; i < 9; i++) {
    rho += f[i];
    momentum += f[i] * E[i];
  }
  if (!(rho > 0.4 && rho < 2.5)) {
    // Diverged cell (NaN or runaway density): reseed from the free stream.
    writeEquilibrium(1.0, uInlet);
    return;
  }
  vec2 u = momentum / rho;
  // Body force by the velocity-shift method; the reported velocity includes
  // the half-step correction.
  vec2 uEq = u + uTau * uForce / rho;
  vec2 uOut = u + 0.5 * uForce / rho;

  float feq[9];
  vec3 stress = vec3(0.0);
  for (int i = 0; i < 9; i++) {
    feq[i] = equilibrium(i, rho, uEq);
    float neq = f[i] - feq[i];
    stress += neq * vec3(E[i].x * E[i].x, E[i].x * E[i].y, E[i].y * E[i].y);
  }
  float tau = uTau;
  if (uSmagorinsky > 0.0) {
    // Eddy viscosity from the local non-equilibrium stress (no extra fetches).
    float q2 = sqrt(stress.x * stress.x + 2.0 * stress.y * stress.y + stress.z * stress.z);
    tau = 0.5 * (uTau + sqrt(uTau * uTau + 18.0 * 1.41421356 * uSmagorinsky * uSmagorinsky * q2 / rho));
  }
  if (uBoundary == 0 && uSponge > 0.0) {
    // Extra viscosity ahead of the outlet damps vortices before they leave.
    tau += uSponge * smoothstep(0.9, 1.0, (float(p.x) + 0.5) / float(uSize.x));
  }
  float omega = 1.0 / tau;
  for (int i = 0; i < 9; i++) f[i] -= omega * (f[i] - feq[i]);

  oA = vec4(f[0], f[1], f[2], f[3]);
  oB = vec4(f[4], f[5], f[6], f[7]);
  oC = vec4(f[8], rho, uOut);
}`;

// Momentum exchange: every population that bounces off a solid link hands
// 2 f e to the body. Summed over the lattice this is the fluid force on it.
const FORCE = `#version 300 es
precision highp float;
precision highp sampler2D;
uniform sampler2D uA;
uniform sampler2D uB;
uniform sampler2D uC;
uniform sampler2D uSolid;
uniform ivec2 uSize;
uniform int uBoundary;
out vec4 fragColor;
${LATTICE_GLSL}
const int OPPOSITE[9] = int[9](0, 3, 4, 1, 2, 7, 8, 5, 6);
ivec2 wrap(ivec2 p) {
  p.y = (p.y + uSize.y) % uSize.y;
  p.x = uBoundary == 1 ? (p.x + uSize.x) % uSize.x : clamp(p.x, 0, uSize.x - 1);
  return p;
}
void main() {
  ivec2 p = ivec2(gl_FragCoord.xy);
  vec2 force = vec2(0.0);
  if (texelFetch(uSolid, p, 0).r < 0.5) {
    vec4 a = texelFetch(uA, p, 0);
    vec4 b = texelFetch(uB, p, 0);
    float f[9] = float[9](a.x, a.y, a.z, a.w, b.x, b.y, b.z, b.w, texelFetch(uC, p, 0).r);
    for (int i = 1; i < 9; i++) {
      ivec2 q = wrap(p + ivec2(E[i]));
      if (texelFetch(uSolid, q, 0).r > 0.5) force += 2.0 * (f[i] + W[i]) * E[i];
    }
  }
  fragColor = vec4(force, 0.0, 1.0);
}`;

export class LatticeBoltzmann {
  constructor(glx, { nx, ny, boundary = "tunnel" }) {
    if (!glx.gl.getExtension("EXT_color_buffer_float")) {
      throw new Error("Lattice Boltzmann needs 32-bit float render targets.");
    }
    this.glx = glx;
    this.nx = nx;
    this.ny = ny;
    this.boundary = boundary === "periodic" ? 1 : 0;
    this.tau = 0.6;
    this.smagorinsky = 0;
    this.inlet = [0, 0];
    this.force = [0, 0];
    this.sponge = 0;
    this.stepCount = 0;
    this.stepProgram = glx.program(STEP);
    this.forceProgram = glx.program(FORCE);
    const options = { format: "rgba32f", filter: "linear", attachments: 3 };
    this.state = glx.double(nx, ny, options);
    this.forceTarget = glx.target(nx, ny, { format: "rg32f", filter: "nearest" });
    this.mask = new Uint8Array(nx * ny);
    // The solver reads the mask with texelFetch; linear filtering only smooths
    // the obstacle outline in the display pass.
    this.solid = glx.texture(nx, ny, { format: "r8", filter: "linear", data: this.mask });
  }

  set viscosity(value) {
    this.tau = 3 * value + 0.5;
  }

  get viscosity() {
    return (this.tau - 0.5) / 3;
  }

  uploadMask() {
    this.glx.upload(this.solid, this.nx, this.ny, "r8", this.mask);
  }

  // fn(x, y) -> [rho, ux, uy] at each cell; populations start at equilibrium.
  setState(fn) {
    const { nx, ny } = this;
    const a = new Float32Array(nx * ny * 4);
    const b = new Float32Array(nx * ny * 4);
    const c = new Float32Array(nx * ny * 4);
    const g = new Float32Array(9);
    for (let y = 0; y < ny; y += 1) {
      for (let x = 0; x < nx; x += 1) {
        const index = (y * nx + x) * 4;
        const [rho, ux, uy] = this.mask[y * nx + x] ? [1, 0, 0] : fn(x, y);
        const uu = 1.5 * (ux * ux + uy * uy);
        for (let i = 0; i < 9; i += 1) {
          const eu = E[i][0] * ux + E[i][1] * uy;
          g[i] = W[i] * ((rho - 1) + rho * (3 * eu + 4.5 * eu * eu - uu));
        }
        a.set([g[0], g[1], g[2], g[3]], index);
        b.set([g[4], g[5], g[6], g[7]], index);
        c.set([g[8], rho, ux, uy], index);
      }
    }
    const read = this.state.read;
    this.glx.upload(read.textures[0], nx, ny, "rgba32f", a);
    this.glx.upload(read.textures[1], nx, ny, "rgba32f", b);
    this.glx.upload(read.textures[2], nx, ny, "rgba32f", c);
    this.stepCount = 0;
  }

  get uniforms() {
    const read = this.state.read;
    return {
      uA: read.textures[0],
      uB: read.textures[1],
      uC: read.textures[2],
      uSolid: this.solid,
      uSize: [this.nx, this.ny],
      uBoundary: this.boundary,
    };
  }

  step(count = 1) {
    for (let index = 0; index < count; index += 1) {
      this.glx.draw(this.stepProgram, {
        ...this.uniforms,
        uTau: this.tau,
        uSmagorinsky: this.smagorinsky,
        uInlet: this.inlet,
        uForce: this.force,
        uSponge: this.sponge,
      }, this.state.write);
      this.state.swap();
    }
    this.stepCount += count;
  }

  // (rho, ux, uy) live in the third texture's g, b, a channels.
  get macro() {
    return this.state.read.textures[2];
  }

  // Total fluid force on all solid cells, in lattice units.
  bodyForce() {
    this.glx.draw(this.forceProgram, this.uniforms, this.forceTarget);
    const total = this.glx.reduce(this.forceTarget.texture, this.nx, this.ny, "sum");
    return [total[0], total[1]];
  }

  readMacro() {
    return this.glx.readPixels(this.state.read, 2);
  }

  dispose() {
    this.glx.dispose(this.state, this.forceTarget, this.solid, this.stepProgram, this.forceProgram);
  }
}
