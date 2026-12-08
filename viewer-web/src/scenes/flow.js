// Scenes built on the Navier-Stokes solver: Flow Paint, Sparks, Convection
// Cells (Rayleigh-Benard), and Shear Layers (Kelvin-Helmholtz).

import { FlowSolver, flowGridFor } from "../flow-solver.js";
import { COLORMAPS } from "../advect.js";
import { clamp, mix } from "../gl.js";

const DISPLAY = `#version 300 es
precision highp float;
precision highp sampler2D;
in vec2 vUv;
out vec4 fragColor;
uniform sampler2D uDye;
uniform sampler2D uVelocity;
uniform vec2 uDyeTexel;
uniform float uGlow;
uniform int uLook;
uniform float uTime;
${COLORMAPS}
void main() {
  vec3 dye = max(texture(uDye, vUv).rgb, 0.0);
  vec3 color;
  if (uLook == 2 || uLook == 3) {
    // Temperature. Look 3 is a synthetic schlieren image: brightness follows
    // the magnitude of the temperature gradient, as the optical method
    // follows density gradients.
    float t = texture(uDye, vUv).r;
    vec2 grad = vec2(
      texture(uDye, vUv + vec2(uDyeTexel.x, 0.0)).r - texture(uDye, vUv - vec2(uDyeTexel.x, 0.0)).r,
      texture(uDye, vUv + vec2(0.0, uDyeTexel.y)).r - texture(uDye, vUv - vec2(0.0, uDyeTexel.y)).r);
    if (uLook == 2) {
      color = heatMap(t * 0.96 + 0.02) * (0.9 + 2.2 * length(grad));
    } else {
      float knife = 0.5 + 9.0 * grad.x;
      color = vec3(0.86, 0.93, 1.0) * clamp(knife, 0.0, 1.0) * (0.35 + 0.65 * smoothstep(0.0, 0.08, length(grad) + 0.03));
    }
  } else if (uLook == 4) {
    // Two labelled fluids; the filaments between them are the result.
    color = filmic(dye * 1.15);
  } else {
    vec3 blur = vec3(0.0);
    blur += texture(uDye, vUv + vec2(uDyeTexel.x, 0.0) * 3.0).rgb;
    blur += texture(uDye, vUv - vec2(uDyeTexel.x, 0.0) * 3.0).rgb;
    blur += texture(uDye, vUv + vec2(0.0, uDyeTexel.y) * 3.0).rgb;
    blur += texture(uDye, vUv - vec2(0.0, uDyeTexel.y) * 3.0).rgb;
    blur += texture(uDye, vUv + uDyeTexel * 2.0).rgb;
    blur += texture(uDye, vUv - uDyeTexel * 2.0).rgb;
    blur = max(blur, 0.0) / 6.0;
    float edge = length(blur - dye);
    float density = max(max(dye.r, dye.g), dye.b);
    float vignette = 1.0 - smoothstep(0.14, 1.24, length(vUv - 0.5));
    vec3 halo = max(blur - dye * 0.08, 0.0);
    if (uLook == 1) {
      vec3 base = vec3(0.014, 0.018, 0.022) + vignette * vec3(0.028, 0.022, 0.014);
      color = base + dye + halo * (0.55 + uGlow * 1.4) + edge * 0.18 * vec3(1.0, 0.82, 0.5);
    } else {
      float pooled = smoothstep(0.0002, 0.03, density);
      vec3 base = vec3(0.012, 0.011, 0.012) + vignette * vec3(0.036, 0.024, 0.012);
      vec3 liquid = dye * (1.5 + pooled * 1.4);
      vec3 subsurface = max(blur, dye) * (0.3 + 0.7 * uGlow) * (0.45 + pooled);
      float highlight = pow(clamp(pooled * 1.2 - edge * 1.6, 0.0, 1.0), 8.0) * smoothstep(0.25, 0.9, density);
      color = base + liquid + subsurface + halo * (0.3 + uGlow * 0.8);
      color += highlight * vec3(1.0, 0.97, 0.88) * (0.05 + uGlow * 0.3);
    }
    color = pow(filmic(color), vec3(0.93));
  }
  fragColor = vec4(color, 1.0);
}`;

const PALETTES = {
  amber: (t) => [0.92 + 0.08 * Math.sin(t * 0.9 + 0.2), 0.52 + 0.28 * Math.sin(t * 1.1 + 1.3), 0.1 + 0.12 * Math.sin(t * 1.5 + 2.6)],
  moss: (t) => [0.18 + 0.12 * Math.sin(t * 1.1 + 1.1), 0.48 + 0.28 * Math.sin(t * 1.4 + 0.4), 0.12 + 0.08 * Math.sin(t * 1.8 + 2.0)],
  chrome: (t) => [0.72 + 0.16 * Math.sin(t * 1.6 + 0.8), 0.72 + 0.16 * Math.sin(t * 1.2 + 2.2), 0.74 + 0.18 * Math.sin(t * 1.8 + 1.7)],
  ember: (t) => [0.88 + 0.12 * Math.sin(t * 0.9), 0.28 + 0.32 * Math.sin(t * 1.3 + 1.1), 0.08 + 0.18 * Math.sin(t * 1.7 + 2.7)],
  aurora: (t) => [0.18 + 0.24 * Math.sin(t * 1.2 + 2.1), 0.75 + 0.22 * Math.sin(t * 1.4 + 0.7), 0.48 + 0.42 * Math.sin(t * 1.8 + 1.4)],
  voltage: (t) => [0.9 + 0.08 * Math.sin(t * 1.5 + 0.6), 0.84 + 0.14 * Math.sin(t * 1.1 + 2.3), 0.2 + 0.3 * Math.sin(t * 2.2 + 1.9)],
};

// Small deterministic generator so scripted input is repeatable per reset.
function createRandom(seed) {
  let state = seed >>> 0;
  return () => {
    state = (state + 0x6d2b79f5) >>> 0;
    let t = Math.imul(state ^ (state >>> 15), 1 | state);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

const formatExponent = (value) => {
  const exponent = Math.floor(Math.log10(value));
  const mantissa = value / 10 ** exponent;
  return `${mantissa.toFixed(1)}×10^${exponent}`;
};

class FlowInstance {
  constructor(env, kind) {
    this.env = env;
    this.kind = kind;
    this.glx = env.glx;
    this.display = env.glx.program(DISPLAY);
    this.random = createRandom(7);
    this.time = 0;
    this.steps = 0;
    this.lastAuto = 0;
    this.residual = null;
    this.build(env, null);
    this.applyParams();
    this.seed();
  }

  build(env, previous) {
    const { nx, ny } = flowGridFor(env.tier.flowGrid, env.aspect);
    const periodic = this.kind === "convection" || this.kind === "shear";
    this.solver = new FlowSolver(env.glx, {
      nx,
      ny,
      // Temperature is a solver quantity, so it stays on the velocity grid.
      dyeScale: this.kind === "convection" ? 1 : env.tier.dyeScale,
      wrapX: periodic,
      pressureCycles: env.tier.pressureCycles,
      highOrder: true,
    });
    if (previous) {
      this.solver.copyFrom(previous);
      previous.dispose();
    }
  }

  resize(env) {
    this.env = env;
    const { nx, ny } = flowGridFor(env.tier.flowGrid, env.aspect);
    if (nx !== this.solver.nx || ny !== this.solver.ny || env.tier.pressureCycles !== this.solver.pressureCycles) {
      this.build(env, this.solver);
      this.applyParams();
    }
    return true;
  }

  get params() {
    return this.env.params;
  }

  applyParams() {
    const p = this.params;
    const s = this.solver.params;
    if (this.kind === "paint") {
      const gravity = p.gravity / 100;
      const thickness = p.thickness / 100;
      // Dye is denser than the clear fluid, so it sinks (Boussinesq).
      s.buoyancy = -mix(0.5, 5.0, gravity);
      s.viscosity = 2.5e-3 * thickness * thickness;
      s.confinement = mix(0, 9, p.swirl / 100);
      s.velocityDamping = 0.997;
      s.dyeDissipation = 0.9982;
      s.diffusivity = 0;
    } else if (this.kind === "sparks") {
      s.buoyancy = 0;
      s.viscosity = 0;
      s.confinement = mix(2, 30, p.swirl / 100);
      s.velocityDamping = 0.994;
      s.dyeDissipation = p.persistence / 1000;
    } else if (this.kind === "convection") {
      // With plate spacing, temperature difference, and g*beta all equal to
      // 1, Ra = 1 / (nu * kappa). Pr = 1, so nu = kappa = Ra^-1/2.
      const rayleigh = 10 ** p.rayleigh;
      s.buoyancy = 1;
      s.buoyancyWeights = [1, 0, 0];
      s.buoyancyReference = 0.5;
      s.viscosity = 1 / Math.sqrt(rayleigh);
      s.diffusivity = s.viscosity;
      s.thermalWalls = true;
      s.dyeLimit = 1;
    } else {
      s.viscosity = 2e-5;
    }
  }

  seed() {
    const solver = this.solver;
    const width = solver.nx / solver.ny;
    this.random = createRandom(7);
    this.time = 0;
    this.steps = 0;
    solver.clear();
    if (this.kind === "paint" || this.kind === "sparks") {
      for (let index = 0; index < 8; index += 1) this.autoInput(index * 0.9, 1.1);
      if (this.kind === "sparks") this.burst();
    } else if (this.kind === "convection") {
      const random = this.random;
      // Conduction profile plus a small disturbance to start the instability.
      solver.setDye((x, y, out) => {
        out[0] = clamp(1 - y + 0.04 * (random() - 0.5) + 0.03 * Math.sin((x / width) * Math.PI * 6) * Math.sin(y * Math.PI), 0, 1);
        out[1] = 0;
        out[2] = 0;
      });
    } else {
      const speed = this.params.shear / 100;
      const delta = 0.018;
      const modes = Math.round(this.params.modes);
      const random = this.random;
      const jet = (y) => Math.tanh((y - 0.3) / delta) - Math.tanh((y - 0.7) / delta) - 1;
      solver.setVelocity((x, y) => {
        const envelope = Math.exp(-(((y - 0.3) / 0.06) ** 2)) + Math.exp(-(((y - 0.7) / 0.06) ** 2));
        const phase = (x / width) * Math.PI * 2 * modes;
        return [speed * jet(y), speed * 0.035 * envelope * (Math.sin(phase) + 0.4 * Math.sin(phase * 0.5 + 1.3)) + speed * 0.004 * (random() - 0.5)];
      });
      solver.setDye((x, y, out) => {
        const band = 0.5 + 0.5 * jet(y);
        out[0] = mix(0.05, 1.0, band);
        out[1] = mix(0.42, 0.62, band);
        out[2] = mix(0.85, 0.12, band);
      });
    }
  }

  color(phase, strength) {
    const sample = PALETTES[this.params.palette] || PALETTES.amber;
    return sample(phase).map((component) => clamp(component, 0, 1) * strength);
  }

  // Scripted ambient input; uses the seeded generator so a reset repeats.
  autoInput(time, strength = 1) {
    const random = this.random;
    const solver = this.solver;
    if (this.kind === "sparks") {
      const x = 0.5 + Math.sin(time * 0.37) * 0.26 + (random() - 0.5) * 0.06;
      const y = 0.5 + Math.cos(time * 0.29) * 0.26 + (random() - 0.5) * 0.06;
      const angle = time * 1.1 + Math.sin(time * 0.3) + random() * 0.8;
      const force = (0.5 + 0.9 * (0.5 + 0.5 * Math.sin(time * 0.63))) * strength;
      solver.splat(x, y, [Math.cos(angle) * force, Math.sin(angle) * force], this.color(time * 1.9 + x * 3, 0.75), 0.024);
    } else {
      const x = 0.2 + 0.6 * (0.5 + 0.5 * Math.sin(time * 0.43 + Math.sin(time * 0.19)));
      const y = 0.82 + random() * 0.08;
      solver.splat(x, y, [Math.sin(time * 1.7 + x * 5) * 0.25, -0.35 * strength], this.color(time * 1.6 + x * 2, 0.55), 0.03 + random() * 0.012);
    }
  }

  step(dt) {
    this.time += dt;
    this.steps += 1;
    if (this.params.auto && (this.kind === "paint" || this.kind === "sparks")) {
      const interval = this.kind === "paint" ? 0.21 : 0.13;
      if (this.time - this.lastAuto > interval || this.time < this.lastAuto) {
        this.autoInput(this.time);
        this.lastAuto = this.time;
      }
    }
    this.solver.step(dt);
    if (this.steps % 45 === 0) this.residual = this.solver.divergenceResidual();
  }

  render(time) {
    const solver = this.solver;
    const look = { paint: 0, sparks: 1, convection: this.params.view === "schlieren" ? 3 : 2, shear: 4 }[this.kind];
    this.glx.draw(this.display, {
      uDye: solver.dye,
      uVelocity: solver.velocity,
      uDyeTexel: [1 / solver.dyeWidth, 1 / solver.dyeHeight],
      uGlow: (this.params.glow ?? 50) / 100,
      uLook: look,
      uTime: time,
    }, null);
  }

  pointerDown(p) {
    const solver = this.solver;
    if (this.kind === "convection") {
      solver.splat(p.x, p.y, [0, 0], [0.5, 0, 0], 0.035);
    } else if (this.kind === "shear") {
      solver.splat(p.x, p.y, [0, 0.4], [0, 0, 0], 0.04);
    } else {
      solver.splat(p.x, p.y, [0, this.kind === "paint" ? -0.1 : 0], this.color(this.time * 2 + p.seed, this.kind === "paint" ? 0.8 : 0.5), 0.035);
    }
  }

  pointerMove(p) {
    const solver = this.solver;
    const width = solver.nx / solver.ny;
    // Pointer travel since the last event, as a domain-space velocity.
    const gain = this.kind === "sparks" ? 22 : 14;
    const velocity = [clamp(p.dx * width * gain, -12, 12), clamp(p.dy * gain, -12, 12)];
    const speed = Math.hypot(velocity[0], velocity[1]);
    if (speed < 1e-4) return;
    const radius = 0.02 + Math.min(speed * 0.004, 0.02);
    if (this.kind === "convection") {
      solver.splat(p.x, p.y, velocity, [0.35, 0, 0], radius + 0.01);
    } else if (this.kind === "shear") {
      solver.splat(p.x, p.y, velocity, [0, 0, 0], radius + 0.01);
    } else {
      solver.splat(p.x, p.y, velocity, this.color(this.time * 1.6 + p.x * 2 + p.y * 1.3 + p.seed, 0.3 + Math.min(speed * 0.12, 0.45)), radius);
    }
  }

  pointerUp() {}

  setParam(id) {
    this.applyParams();
    if (this.kind === "shear" && (id === "shear" || id === "modes")) this.seed();
  }

  action(id) {
    if (id === "burst") this.burst();
    if (id === "restart") this.seed();
  }

  burst() {
    const random = this.random;
    if (this.kind === "sparks") {
      for (let index = 0; index < 8; index += 1) {
        const angle = random() * Math.PI * 2;
        const force = 0.8 + random() * 2.2;
        this.solver.splat(0.2 + random() * 0.6, 0.2 + random() * 0.6, [Math.cos(angle) * force, Math.sin(angle) * force], this.color(this.time * 2 + index * 0.9, 0.7), 0.02 + random() * 0.012);
      }
    } else if (this.kind === "paint") {
      for (let index = 0; index < 10; index += 1) {
        const x = 0.16 + (index / 9) * 0.68 + (random() - 0.5) * 0.03;
        this.solver.splat(x, 0.8 + random() * 0.1, [(random() - 0.5) * 0.4, -0.3 - random() * 0.3], this.color(this.time * 1.8 + index * 0.7 + x, 0.9), 0.035 + random() * 0.015);
      }
    } else if (this.kind === "convection") {
      for (let index = 0; index < 4; index += 1) {
        this.solver.splat(0.15 + random() * 0.7, 0.12, [0, 0.5], [0.6, 0, 0], 0.05);
      }
    } else {
      this.seed();
    }
  }

  reset() {
    this.seed();
  }

  readouts() {
    const solver = this.solver;
    const rows = [["Velocity grid", `${solver.nx} × ${solver.ny}`]];
    if (solver.dyeScale > 1) rows.push(["Dye grid", `${solver.dyeWidth} × ${solver.dyeHeight}`]);
    rows.push(["Pressure solve", `multigrid, ${solver.pressureCycles * 2} V-cycles/step`]);
    if (this.residual) rows.push(["Divergence left", `${(this.residual.relative * 100).toFixed(2)} % of speed`]);
    if (this.kind === "convection") {
      rows.push(["Rayleigh number", formatExponent(10 ** this.params.rayleigh)]);
      rows.push(["Prandtl number", "1.0"]);
    }
    if (this.kind === "shear") rows.push(["Viscosity", "2×10^-5"]);
    return rows;
  }

  dispose() {
    this.solver.dispose();
    this.glx.dispose(this.display);
  }
}

const METHOD = "Navier–Stokes · projection method";

export const flowScenes = [
  {
    id: "paint",
    title: "Flow Paint",
    method: METHOD,
    accent: "#f0b44c",
    summary: "Heavy ink that sinks, folds, and pools in clear fluid.",
    hint: "Drag to stir in ink",
    about: {
      what: "Ink is denser than the clear fluid around it, so it sinks, drags fluid with it, and rolls up into plumes before pooling on the floor.",
      how: "An incompressible Navier–Stokes solver on a staggered grid. Each step advects velocity, adds buoyancy, applies viscosity implicitly, then projects out divergence with a pressure solve. Ink moves with a second-order MacCormack scheme so thin filaments survive.",
      where: "The same projection method drives smoke and liquid effects in film, and the buoyancy coupling is how dense-plume and sediment-settling studies are modelled.",
    },
    controls: [
      { id: "burst", type: "action", label: "Add fluid", primary: true },
      { id: "auto", type: "toggle", label: "Auto pour", value: true },
      { id: "palette", type: "select", label: "Colour", value: "amber", options: [["amber", "Amber"], ["moss", "Moss"], ["chrome", "Chrome"]] },
      { id: "gravity", type: "range", label: "Gravity", min: 0, max: 100, value: 54 },
      { id: "thickness", type: "range", label: "Thickness", min: 0, max: 100, value: 35, format: (v) => `${v}%` },
      { id: "swirl", type: "range", label: "Swirl boost", min: 0, max: 100, value: 20, format: (v) => `${v}%` },
      { id: "glow", type: "range", label: "Shine", min: 0, max: 100, value: 46, format: (v) => `${v}%` },
    ],
    create: (env) => new FlowInstance(env, "paint"),
  },
  {
    id: "sparks",
    title: "Sparks",
    method: METHOD,
    accent: "#62e6c3",
    summary: "Fast glowing trails that curl through the flow.",
    hint: "Drag to throw sparks",
    about: {
      what: "Weightless glowing dye carried by a low-viscosity flow. Every stroke sheds a pair of counter-rotating vortices that travel, collide, and wrap the dye into spirals.",
      how: "The same Navier–Stokes solver as Flow Paint with no buoyancy. Swirl adds vorticity confinement, an artificial force that restores small eddies the grid would otherwise smooth away; it is an artistic control, not physics.",
      where: "Vortex pairs and rings like these are the building blocks studied in turbulence research and in the wakes of wings and propellers.",
    },
    controls: [
      { id: "burst", type: "action", label: "Add sparks", primary: true },
      { id: "auto", type: "toggle", label: "Auto emitter", value: true },
      { id: "palette", type: "select", label: "Colour", value: "ember", options: [["ember", "Ember"], ["aurora", "Aurora"], ["voltage", "Voltage"]] },
      { id: "swirl", type: "range", label: "Swirl", min: 0, max: 100, value: 45, format: (v) => `${v}%` },
      { id: "glow", type: "range", label: "Glow", min: 0, max: 100, value: 58, format: (v) => `${v}%` },
      { id: "persistence", type: "range", label: "Persistence", min: 950, max: 999, value: 990, format: (v) => `${Math.round(((v - 950) / 49) * 100)}%` },
    ],
    create: (env) => new FlowInstance(env, "sparks"),
  },
  {
    id: "convection",
    title: "Convection Cells",
    method: "Navier–Stokes · Boussinesq buoyancy",
    accent: "#ff8a4c",
    summary: "A fluid layer heated from below breaks into rising plumes.",
    hint: "Drag to add heat",
    about: {
      what: "A layer of fluid between a hot floor and a cold ceiling. Warm fluid is lighter and rises, cold fluid sinks, and the layer organises into plumes and rolling cells. The domain wraps left to right.",
      how: "Rayleigh–Bénard convection: temperature is advected by the flow and feeds back as buoyancy (the Boussinesq approximation). The Rayleigh number sets how strongly buoyancy beats viscosity and heat diffusion; raise it and steady rolls give way to turbulent plumes. The schlieren view shows temperature gradients the way the optical technique shows density gradients in a wind tunnel.",
      where: "This is the standard model problem for weather and ocean circulation, mantle convection, stellar interiors, and the cooling of electronics and reactors.",
    },
    controls: [
      { id: "burst", type: "action", label: "Release plumes", primary: true },
      { id: "restart", type: "action", label: "Restart" },
      { id: "view", type: "select", label: "View", value: "thermal", options: [["thermal", "Temperature"], ["schlieren", "Schlieren"]] },
      { id: "rayleigh", type: "range", label: "Rayleigh number", min: 6.5, max: 10, step: 0.1, value: 8.2, format: (v) => `10^${Number(v).toFixed(1)}` },
    ],
    create: (env) => new FlowInstance(env, "convection"),
  },
  {
    id: "shear",
    title: "Shear Layers",
    method: "Navier–Stokes · Kelvin–Helmholtz instability",
    accent: "#8fb4ff",
    summary: "Two streams slide past each other and roll up into billows.",
    hint: "Drag to disturb the layers",
    about: {
      what: "A fast jet runs between two streams moving the other way. The thin layers between them are unstable: small ripples grow, roll up into a row of vortices, then pair and merge. The domain wraps left to right.",
      how: "The Kelvin–Helmholtz instability, started from a smooth velocity profile with a small seeded ripple. The run is deterministic, so Restart replays the same evolution. Low-dissipation advection matters here; a diffusive scheme would smear the layers before they roll up.",
      where: "The same mechanism makes billow clouds, the bands of Jupiter, mixing in jet engines and fuel injectors, and it is a standard test case for comparing CFD codes.",
    },
    controls: [
      { id: "restart", type: "action", label: "Restart", primary: true },
      { id: "shear", type: "range", label: "Stream speed", min: 20, max: 120, value: 60, format: (v) => `${(v / 100).toFixed(2)}` },
      { id: "modes", type: "range", label: "Seeded ripples", min: 1, max: 8, value: 4 },
    ],
    create: (env) => new FlowInstance(env, "shear"),
  },
];
