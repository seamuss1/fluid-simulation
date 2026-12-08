// Wind Tunnel: lattice-Boltzmann flow past an obstacle, with live drag, lift,
// and vortex-shedding frequency measured from the simulation.

import { LatticeBoltzmann } from "../lattice-boltzmann.js";
import { createAdvection, COLORMAPS } from "../advect.js";
import { clamp } from "../gl.js";

const INLET_SPEED = 0.1; // lattice units; Mach 0.17, inside the low-Mach range

const SMOKE_VELOCITY = `
uniform sampler2D uMacro;
uniform vec2 uCells;
vec2 velocityAt(vec2 uv) { return texture(uMacro, uv).ba / uCells; }
`;

const INJECT = `#version 300 es
precision highp float;
in vec2 vUv;
out vec4 fragColor;
uniform sampler2D uDye;
uniform sampler2D uSolid;
uniform vec2 uCells;
uniform float uLines;
void main() {
  vec4 dye = texture(uDye, vUv);
  if (vUv.x * uCells.x < 3.0) {
    // A rake of smoke filaments, tinted by height so streams stay traceable.
    float stripe = abs(fract(vUv.y * uLines) - 0.5);
    float line = 1.0 - smoothstep(0.10, 0.20, stripe);
    vec3 tint = mix(vec3(0.35, 0.85, 1.0), vec3(1.0, 0.72, 0.35), vUv.y);
    dye = vec4(tint * line, 1.0);
  }
  dye *= 1.0 - step(0.5, texture(uSolid, vUv).r);
  fragColor = dye;
}`;

const DISPLAY = `#version 300 es
precision highp float;
precision highp sampler2D;
in vec2 vUv;
out vec4 fragColor;
uniform sampler2D uMacro;
uniform sampler2D uSolid;
uniform sampler2D uDye;
uniform vec2 uCells;
uniform int uView;
uniform float uSpeed;
uniform float uBodySize;
${COLORMAPS}
void main() {
  vec2 dx = vec2(1.0 / uCells.x, 0.0);
  vec2 dy = vec2(0.0, 1.0 / uCells.y);
  vec3 m = texture(uMacro, vUv).gba;
  vec2 u = m.yz;
  float vorticity = 0.5 * ((texture(uMacro, vUv + dx).a - texture(uMacro, vUv - dx).a)
    - (texture(uMacro, vUv + dy).b - texture(uMacro, vUv - dy).b));
  // Scaled by the body size and inlet speed so the picture is tier-independent.
  float w = vorticity * uBodySize / uSpeed;
  vec3 smoke = texture(uDye, vUv).rgb;
  vec3 color;
  if (uView == 0) {
    color = signedMap(w * 0.2);
  } else if (uView == 1) {
    color = speedMap(length(u) / (uSpeed * 1.9));
  } else if (uView == 2) {
    // Pressure coefficient: p = rho / 3 in lattice units.
    float cp = (m.x - 1.0) / (1.5 * uSpeed * uSpeed);
    color = signedMap(cp * 0.75);
  } else {
    color = vec3(0.02, 0.026, 0.036) + signedMap(w * 0.2) * 0.22 + smoke * 0.95;
  }
  float body = smoothstep(0.35, 0.65, texture(uSolid, vUv).r);
  float rim = texture(uSolid, vUv + (dx + dy) * 1.5).r - texture(uSolid, vUv - (dx + dy) * 1.5).r;
  vec3 bodyColor = vec3(0.13, 0.15, 0.18) + vec3(0.30, 0.34, 0.38) * clamp(-rim, 0.0, 1.0);
  fragColor = vec4(mix(color, bodyColor, body), 1.0);
}`;

const SHAPES = {
  cylinder: { label: "Cylinder", angle: 0 },
  airfoil: { label: "Airfoil", angle: 14 },
  plate: { label: "Flat plate", angle: 0 },
  square: { label: "Square", angle: 0 },
  tandem: { label: "Two cylinders", angle: 0 },
  none: { label: "Empty — draw your own", angle: 0 },
};

function insideShape(shape, lx, ly, minHalfThickness) {
  switch (shape) {
    case "cylinder": return lx * lx + ly * ly < 0.07 * 0.07;
    case "square": return Math.abs(lx) < 0.062 && Math.abs(ly) < 0.062;
    case "plate": return Math.abs(lx) < Math.max(0.01, minHalfThickness) && Math.abs(ly) < 0.09;
    case "tandem": return lx * lx + ly * ly < 0.05 * 0.05 || (lx - 0.3) ** 2 + ly * ly < 0.05 * 0.05;
    case "airfoil": {
      // NACA 0014 thickness distribution with a closed trailing edge.
      const chord = 0.44;
      const x = lx / chord + 0.35;
      if (x < 0 || x > 1) return false;
      const half = 5 * 0.14 * chord * (0.2969 * Math.sqrt(x) - 0.126 * x - 0.3516 * x * x + 0.2843 * x ** 3 - 0.1036 * x ** 4);
      return Math.abs(ly) < Math.max(half, x < 0.98 ? minHalfThickness * 0.6 : 0);
    }
    default: return false;
  }
}

// The short side snaps to 16 cells so small viewport changes (a mobile
// address bar sliding away) do not rebuild the lattice and restart the flow.
function latticeSize(env) {
  const grid = env.tier.latticeGrid;
  const snap = (value) => Math.max(96, Math.round(value / 16) * 16);
  return env.aspect >= 1 ? { nx: grid, ny: snap(grid / env.aspect) } : { nx: snap(grid * env.aspect), ny: grid };
}

class TunnelInstance {
  constructor(env) {
    this.env = env;
    this.glx = env.glx;
    const { nx, ny } = latticeSize(env);
    this.nx = nx;
    this.ny = ny;
    this.stepsPerTick = env.tier.latticeSteps;
    this.lbm = new LatticeBoltzmann(env.glx, { nx, ny, boundary: "tunnel" });
    this.lbm.inlet = [INLET_SPEED, 0];
    this.lbm.sponge = 0.4;
    this.advection = createAdvection(env.glx, SMOKE_VELOCITY);
    this.injectProgram = env.glx.program(INJECT);
    this.displayProgram = env.glx.program(DISPLAY);
    this.dye = env.glx.double(nx, ny, { format: "rgba16f" });
    this.dyeScratchA = env.glx.target(nx, ny, { format: "rgba16f" });
    this.dyeScratchB = env.glx.target(nx, ny, { format: "rgba16f" });
    this.referenceSize = 1;
    this.frontalSize = 1;
    this.ticks = 0;
    this.history = [];
    this.coefficients = null;
    this.strouhal = null;
    this.lastStroke = new Map();
    this.buildShape();
    this.reset();
  }

  get params() {
    return this.env.params;
  }

  buildShape() {
    const { nx, ny } = this;
    const mask = this.lbm.mask;
    mask.fill(0);
    const scale = Math.min(ny, nx * 0.6);
    const cx = nx * 0.27;
    // A fraction of a cell off-centre breaks the mirror symmetry, so vortex
    // shedding starts without waiting for round-off to grow.
    const cy = ny * 0.5 + 0.37;
    const angle = (this.params.angle * Math.PI) / 180;
    const cosine = Math.cos(angle);
    const sine = Math.sin(angle);
    const minHalf = 1.6 / scale;
    for (let y = 0; y < ny; y += 1) {
      for (let x = 1; x < nx - 1; x += 1) {
        const dx = (x + 0.5 - cx) / scale;
        const dy = (y + 0.5 - cy) / scale;
        if (insideShape(this.params.shape, dx * cosine - dy * sine, dx * sine + dy * cosine, minHalf)) {
          mask[y * nx + x] = 255;
        }
      }
    }
    this.lbm.uploadMask();
    this.measureBody();
    this.referenceSize = this.frontalSize;
    this.applyViscosity();
  }

  // Frontal height (cells) of everything solid: the length scale for the
  // Reynolds number and the force coefficients.
  measureBody() {
    const { nx, ny } = this;
    const mask = this.lbm.mask;
    let rows = 0;
    for (let y = 0; y < ny; y += 1) {
      for (let x = 0; x < nx; x += 1) {
        if (mask[y * nx + x]) {
          rows += 1;
          break;
        }
      }
    }
    this.frontalSize = Math.max(1, rows);
    this.history.length = 0;
    this.strouhal = null;
  }

  applyViscosity() {
    const reynolds = 10 ** this.params.reynolds;
    const size = this.params.shape === "none" ? this.ny * 0.14 : this.referenceSize;
    this.lbm.viscosity = (INLET_SPEED * size) / reynolds;
    // BGK alone becomes unstable as tau approaches 1/2; the subgrid model
    // supplies the missing dissipation at high Reynolds numbers.
    this.lbm.smagorinsky = this.lbm.tau < 0.56 ? 0.14 : 0;
  }

  reset() {
    const { ny } = this;
    this.lbm.setState((x, y) => [1, INLET_SPEED, INLET_SPEED * 0.02 * Math.sin((y / ny) * Math.PI * 2)]);
    const gl = this.glx.gl;
    for (const target of [this.dye.read, this.dye.write]) {
      gl.bindFramebuffer(gl.FRAMEBUFFER, target.fbo);
      gl.clearColor(0, 0, 0, 0);
      gl.clear(gl.COLOR_BUFFER_BIT);
    }
    this.history.length = 0;
    this.coefficients = null;
    this.strouhal = null;
    this.ticks = 0;
  }

  step() {
    const { glx, lbm } = this;
    lbm.step(this.stepsPerTick);
    const cells = [this.nx, this.ny];
    this.advection.advect(this.dye, this.dyeScratchA, this.dyeScratchB, { uMacro: lbm.macro, uCells: cells }, this.stepsPerTick, 1, true);
    glx.draw(this.injectProgram, { uDye: this.dye, uSolid: lbm.solid, uCells: cells, uLines: this.params.lines }, this.dye.write);
    this.dye.swap();
    this.ticks += 1;
    if (this.ticks % 2 === 0) this.sampleForces();
  }

  sampleForces() {
    const [fx, fy] = this.lbm.bodyForce();
    const dynamic = 0.5 * INLET_SPEED * INLET_SPEED * this.frontalSize;
    const sample = { step: this.lbm.stepCount, drag: fx / dynamic, lift: fy / dynamic };
    const history = this.history;
    history.push(sample);
    if (history.length > 900) history.shift();
    const recent = history.slice(-45);
    this.coefficients = {
      drag: recent.reduce((total, item) => total + item.drag, 0) / recent.length,
      lift: recent.reduce((total, item) => total + item.lift, 0) / recent.length,
    };
    if (this.ticks % 30 === 0) this.strouhal = this.estimateStrouhal();
  }

  // Shedding frequency from upward zero crossings of the smoothed lift
  // signal. Reported only when the oscillation is regular; an irregular wake
  // has no single Strouhal number.
  estimateStrouhal() {
    const history = this.history;
    if (history.length < 160) return null;
    const lift = new Float64Array(history.length);
    let mean = 0;
    for (let index = 0; index < history.length; index += 1) {
      let total = 0;
      let count = 0;
      for (let k = Math.max(0, index - 3); k <= Math.min(history.length - 1, index + 3); k += 1) {
        total += history[k].lift;
        count += 1;
      }
      lift[index] = total / count;
      mean += lift[index];
    }
    mean /= lift.length;
    let variance = 0;
    for (const value of lift) variance += (value - mean) ** 2;
    if (Math.sqrt(variance / lift.length) < 0.01) return null;
    const crossings = [];
    for (let index = 1; index < lift.length; index += 1) {
      const before = lift[index - 1] - mean;
      const after = lift[index] - mean;
      if (before < 0 && after >= 0) {
        const t = before / (before - after);
        crossings.push(history[index - 1].step + t * (history[index].step - history[index - 1].step));
      }
    }
    if (crossings.length < 4) return null;
    const period = (crossings[crossings.length - 1] - crossings[0]) / (crossings.length - 1);
    let spread = 0;
    for (let index = 1; index < crossings.length; index += 1) spread += (crossings[index] - crossings[index - 1] - period) ** 2;
    if (Math.sqrt(spread / (crossings.length - 1)) > 0.15 * period) return null;
    return this.frontalSize / (INLET_SPEED * period);
  }

  render() {
    const view = { vorticity: 0, speed: 1, pressure: 2, smoke: 3 }[this.params.view] ?? 0;
    this.glx.draw(this.displayProgram, {
      uMacro: this.lbm.macro,
      uSolid: this.lbm.solid,
      uDye: this.dye,
      uCells: [this.nx, this.ny],
      uView: view,
      uSpeed: INLET_SPEED,
      uBodySize: this.frontalSize,
    }, null);
  }

  paint(p, fromX, fromY) {
    const { nx, ny } = this;
    const mask = this.lbm.mask;
    const value = this.params.tool === "erase" ? 0 : 255;
    const radius = Math.max(1.6, ny * (value ? 0.012 : 0.03));
    const x1 = p.x * nx;
    const y1 = p.y * ny;
    const x0 = fromX * nx;
    const y0 = fromY * ny;
    const count = Math.max(1, Math.ceil(Math.hypot(x1 - x0, y1 - y0) / radius));
    for (let k = 0; k <= count; k += 1) {
      const cx = x0 + ((x1 - x0) * k) / count;
      const cy = y0 + ((y1 - y0) * k) / count;
      for (let y = Math.max(0, Math.floor(cy - radius)); y <= Math.min(ny - 1, Math.ceil(cy + radius)); y += 1) {
        // Keep the inlet and outlet columns open.
        for (let x = Math.max(2, Math.floor(cx - radius)); x <= Math.min(nx - 3, Math.ceil(cx + radius)); x += 1) {
          if ((x + 0.5 - cx) ** 2 + (y + 0.5 - cy) ** 2 <= radius * radius) mask[y * nx + x] = value;
        }
      }
    }
    this.lbm.uploadMask();
    this.measureBody();
  }

  pointerDown(p) {
    this.lastStroke.set(p.id, [p.x, p.y]);
    this.paint(p, p.x, p.y);
  }

  pointerMove(p) {
    const last = this.lastStroke.get(p.id) || [p.x, p.y];
    this.paint(p, last[0], last[1]);
    this.lastStroke.set(p.id, [p.x, p.y]);
  }

  pointerUp(p) {
    this.lastStroke.delete(p.id);
  }

  setParam(id) {
    if (id === "shape" || id === "angle") {
      this.buildShape();
    } else if (id === "reynolds") {
      this.applyViscosity();
      this.history.length = 0;
      this.strouhal = null;
    }
  }

  // Selecting a shape also selects that shape's default angle of attack.
  paramDefaults(id, value) {
    return id === "shape" ? { angle: SHAPES[value].angle } : null;
  }

  action(id) {
    if (id === "restart") this.reset();
  }

  burst() {
    this.reset();
  }

  // Keep the running flow unless the lattice itself has to change.
  resize(env) {
    const { nx, ny } = latticeSize(env);
    if (nx !== this.nx || ny !== this.ny || env.tier.latticeSteps !== this.stepsPerTick) return false;
    this.env = env;
    return true;
  }

  readouts() {
    const lbm = this.lbm;
    const reynolds = (INLET_SPEED * this.frontalSize) / lbm.viscosity;
    const rows = [
      ["Lattice", `${this.nx} × ${this.ny} (D2Q9)`],
      ["Steps per frame", String(this.stepsPerTick)],
      ["Reynolds (this body)", reynolds >= 1000 ? `${(reynolds / 1000).toFixed(1)}k` : reynolds.toFixed(0)],
      ["Relaxation time τ", `${lbm.tau.toFixed(4)}${lbm.smagorinsky > 0 ? " + LES" : ""}`],
    ];
    if (this.coefficients) {
      rows.push(["Drag coefficient", this.coefficients.drag.toFixed(2)]);
      rows.push(["Lift coefficient", this.coefficients.lift.toFixed(2)]);
    }
    rows.push(["Strouhal number", this.strouhal ? this.strouhal.toFixed(3) : "— (no regular shedding)"]);
    return rows;
  }

  series() {
    return { label: "Lift coefficient over time", values: this.history.map((item) => item.lift) };
  }

  // Lattice updates per simulation tick, for the throughput readout.
  workPerTick() {
    return this.nx * this.ny * this.stepsPerTick;
  }

  dispose() {
    this.lbm.dispose();
    this.advection.dispose();
    this.glx.dispose(this.dye, this.dyeScratchA, this.dyeScratchB, this.injectProgram, this.displayProgram);
  }
}

export const tunnelScene = {
  id: "tunnel",
  title: "Wind Tunnel",
  method: "Lattice Boltzmann · D2Q9",
  accent: "#6fd3ff",
  summary: "Air flows past a body and sheds a street of vortices.",
  hint: "Drag to draw walls in the flow",
  about: {
    what: "A uniform stream meets a solid body. Behind it the wake becomes unstable and sheds alternating vortices — a von Kármán vortex street. The panel reports drag, lift, and the Strouhal number (shedding frequency) measured from the running simulation.",
    how: "The lattice-Boltzmann method tracks populations of fluid moving along nine lattice directions. Each step they stream to neighbouring cells and relax toward equilibrium; Navier–Stokes behaviour emerges from that. Every cell needs only its neighbours, so the whole update is one GPU pass. Forces on the body come from momentum exchange at its surface. Above a Reynolds number of roughly a thousand a Smagorinsky subgrid model (LES) stands in for eddies smaller than a cell.",
    where: "This is the method behind production aerodynamics codes such as FluidX3D, PowerFLOW, and OpenLB, used for vehicle and aircraft external flow, wind loads on buildings, and flow through porous rock.",
  },
  controls: [
    { id: "restart", type: "action", label: "Restart flow", primary: true },
    { id: "shape", type: "select", label: "Body", value: "cylinder", options: Object.entries(SHAPES).map(([value, shape]) => [value, shape.label]) },
    { id: "view", type: "select", label: "View", value: "vorticity", options: [["vorticity", "Vorticity"], ["smoke", "Smoke streaklines"], ["speed", "Speed"], ["pressure", "Pressure"]] },
    { id: "tool", type: "select", label: "Drag to", value: "draw", options: [["draw", "Draw walls"], ["erase", "Erase walls"]] },
    { id: "reynolds", type: "range", label: "Reynolds number", min: 1.3, max: 4.3, step: 0.05, value: 2.4, format: (v) => { const re = 10 ** v; return re >= 1000 ? `${(re / 1000).toFixed(1)}k` : re.toFixed(0); } },
    { id: "angle", type: "range", label: "Angle of attack", min: -30, max: 45, step: 1, value: 0, format: (v) => `${v}°` },
    { id: "lines", type: "range", label: "Smoke lines", min: 6, max: 40, step: 1, value: 18 },
  ],
  create: (env) => new TunnelInstance(env),
};
