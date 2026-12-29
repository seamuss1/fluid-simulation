// Analytic checks that run on the user's own GPU. Each compares a solver
// against a closed-form solution (or the CPU reference) and reports the
// measured error; nothing here is a visual judgement.

import { LatticeBoltzmann } from "./lattice-boltzmann.js";
import { FlowSolver } from "./flow-solver.js";
import { gasAgainstTheory } from "./gas-gpu-check.js";
import { WaveField } from "./scenes/ripple.js";
import { TunnelBench } from "./scenes/tunnel.js";

const pause = () => new Promise((resolve) => setTimeout(resolve, 0));

function result(name, quantity, expected, measured, tolerancePercent, note = "") {
  const errorPercent = expected === 0 ? Math.abs(measured) * 100 : (Math.abs(measured - expected) / Math.abs(expected)) * 100;
  return { name, quantity, expected, measured, errorPercent, tolerancePercent, pass: errorPercent <= tolerancePercent, note };
}

// The Wind Tunnel's own step shader: recursive regularised collision, mirrored
// floor and ceiling, moving walls. Only its inlet, outlet, and sound absorbers
// are left out, which have no exact solution to compare with.
function tunnelTaylorGreen(glx) {
  const n = 128;
  const viscosity = 0.002; // tau 0.506: as thin as the scene's air at Re 2500
  const speed = 0.04;
  const steps = 3000;
  const k = (2 * Math.PI) / n;
  const bench = new TunnelBench(glx, { nx: n, ny: n, viscosity });
  // These eddies meet floor and ceiling as a frictionless wall would have it.
  bench.start((x, y) => [
    1 + 0.75 * speed * speed * (Math.cos(2 * k * x) + Math.cos(2 * k * y)),
    speed * Math.sin(k * x) * Math.cos(k * y),
    -speed * Math.cos(k * x) * Math.sin(k * y),
  ]);
  const measure = () => {
    const cells = bench.read();
    let energy = 0;
    let mass = 0;
    for (let index = 0; index < cells.length; index += 4) {
      mass += cells[index + 1];
      energy += cells[index + 2] ** 2 + cells[index + 3] ** 2;
    }
    return { energy, mass };
  };
  bench.step(200); // let the rebuilt populations settle
  const before = measure();
  bench.step(steps);
  const after = measure();
  bench.dispose();
  const measuredViscosity = -Math.log(after.energy / before.energy) / (4 * k * k * steps);
  return [
    result("Wind Tunnel step · Taylor–Green vortex decay", "effective viscosity", viscosity, measuredViscosity, 1,
      `${n}² lattice, ${steps} steps, frictionless floor and ceiling, subgrid model off`),
    result("Wind Tunnel step · mass conservation", "relative mass drift", 0, (after.mass - before.mass) / before.mass, 1e-3,
      "same run, no walls or openings"),
  ];
}

// Flow between two fixed walls with nothing driving it settles into half a
// sine wave across the channel and dies away as exp(-nu (pi / H)^2 t).
function tunnelChannel(glx) {
  const nx = 8;
  const ny = 34;
  const channel = ny - 2;
  const viscosity = 0.02;
  const speed = 0.05;
  const steps = 4000;
  const walls = new Uint8Array(nx * ny);
  walls.fill(1, 0, nx).fill(1, (ny - 1) * nx);
  const bench = new TunnelBench(glx, { nx, ny, viscosity, walls });
  const profile = (y) => Math.sin((Math.PI * (y - 1)) / channel); // walls lie halfway between cells
  bench.start((x, y) => [1, speed * Math.max(0, profile(y)), 0]);
  bench.step(steps);
  const cells = bench.read();
  bench.dispose();
  const decay = Math.exp(-viscosity * (Math.PI / channel) ** 2 * steps);
  let errorSquared = 0;
  let exactSquared = 0;
  for (let j = 1; j <= channel; j += 1) {
    const exact = speed * decay * profile(j + 0.5);
    errorSquared += (cells[(j * nx + 3) * 4 + 2] - exact) ** 2;
    exactSquared += exact * exact;
  }
  return [result("Wind Tunnel step · decaying channel flow", "velocity profile (relative L2 error)", 0, Math.sqrt(errorSquared / exactSquared), 1,
    `${channel} cells across, fixed bounce-back walls, ${steps} steps`)];
}

// Couette flow: a sliding wall drags the air along, a straight velocity
// profile whose drag on the wall is viscosity x speed / gap per cell of length.
function tunnelSlidingWall(glx) {
  const nx = 8;
  const ny = 34;
  const channel = ny - 2;
  const viscosity = 0.1;
  const speed = 0.05;
  const walls = new Uint8Array(nx * ny);
  walls.fill(1, 0, nx).fill(2, (ny - 1) * nx);
  const bench = new TunnelBench(glx, { nx, ny, viscosity, walls, velocity: [speed, 0] });
  bench.start(() => [1, 0, 0]);
  bench.step(24000);
  const cells = bench.read();
  const [drag] = bench.bodyForce();
  bench.dispose();
  let errorSquared = 0;
  let exactSquared = 0;
  for (let j = 1; j <= channel; j += 1) {
    const exact = (speed * (j - 0.5)) / channel;
    errorSquared += (cells[(j * nx + 3) * 4 + 2] - exact) ** 2;
    exactSquared += exact * exact;
  }
  return [
    result("Wind Tunnel step · sliding wall (Couette flow)", "velocity profile (relative L2 error)", 0, Math.sqrt(errorSquared / exactSquared), 0.5,
      `${channel} cells across, moving-wall bounce-back`),
    result("Wind Tunnel force · drag on the sliding wall", "force per cell of wall", (-viscosity * speed) / channel, drag / nx, 0.5,
      "the readout's momentum exchange"),
  ];
}

// Taylor-Green vortex: kinetic energy must decay as exp(-4 nu k^2 t).
function latticeTaylorGreen(glx) {
  const n = 128;
  const viscosity = 0.02;
  const speed = 0.04;
  const steps = 1500;
  const k = (2 * Math.PI) / n;
  const lbm = new LatticeBoltzmann(glx, { nx: n, ny: n, boundary: "periodic" });
  lbm.viscosity = viscosity;
  lbm.setState((x, y) => [
    1 - 0.75 * speed * speed * (Math.cos(2 * k * x) + Math.cos(2 * k * y)),
    -speed * Math.cos(k * x) * Math.sin(k * y),
    speed * Math.sin(k * x) * Math.cos(k * y),
  ]);
  const measure = () => {
    const macro = lbm.readMacro();
    let energy = 0;
    let mass = 0;
    for (let index = 0; index < macro.length; index += 4) {
      mass += macro[index + 1];
      energy += macro[index + 2] ** 2 + macro[index + 3] ** 2;
    }
    return { energy, mass };
  };
  lbm.step(1); // populate the macroscopic channels consistently
  const before = measure();
  lbm.step(steps);
  const after = measure();
  lbm.dispose();
  const measuredViscosity = -Math.log(after.energy / before.energy) / (4 * k * k * steps);
  return [
    result("Plain lattice solver (BGK) · Taylor–Green vortex decay", "effective viscosity", viscosity, measuredViscosity, 2,
      `${n}² lattice, ${steps} steps`),
    result("Plain lattice solver (BGK) · mass conservation", "relative mass drift", 0, (after.mass - before.mass) / before.mass, 1e-3,
      "periodic box"),
  ];
}

// Force-driven channel: steady profile must be the Poiseuille parabola.
function latticePoiseuille(glx) {
  const nx = 8;
  const ny = 34;
  const channel = ny - 2;
  const force = 1e-5;
  const lbm = new LatticeBoltzmann(glx, { nx, ny, boundary: "periodic" });
  lbm.tau = 1;
  lbm.force = [force, 0];
  for (let x = 0; x < nx; x += 1) {
    lbm.mask[x] = 255;
    lbm.mask[(ny - 1) * nx + x] = 255;
  }
  lbm.uploadMask();
  lbm.setState(() => [1, 0, 0]);
  lbm.step(9000);
  const macro = lbm.readMacro();
  const viscosity = lbm.viscosity;
  lbm.dispose();
  let errorSquared = 0;
  let exactSquared = 0;
  for (let j = 1; j <= channel; j += 1) {
    const y = j - 0.5; // bounce-back puts the wall half a cell outside the fluid
    const exact = (force / (2 * viscosity)) * y * (channel - y);
    const measured = macro[(j * nx + 3) * 4 + 2];
    errorSquared += (measured - exact) ** 2;
    exactSquared += exact * exact;
  }
  return [result("Plain lattice solver (BGK) · Poiseuille channel", "velocity profile (relative L2 error)", 0, Math.sqrt(errorSquared / exactSquared), 1,
    `${channel} cells across, bounce-back walls`)];
}

// The same Taylor-Green decay on the Navier-Stokes projection solver.
function flowTaylorGreen(glx) {
  const n = 256;
  const viscosity = 2e-3;
  const speed = 0.5;
  const steps = 60;
  const dt = 1 / 60;
  const k = 2 * Math.PI;
  const solver = new FlowSolver(glx, { nx: n, ny: n, wrapX: true, wrapY: true, pressureCycles: 2 });
  solver.params.viscosity = viscosity;
  solver.setVelocity((x, y) => [speed * Math.sin(k * x) * Math.cos(k * y), -speed * Math.cos(k * x) * Math.sin(k * y)]);
  const energy = () => {
    const pixels = glx.readPixels(solver.velocity.read);
    let total = 0;
    for (let index = 0; index < pixels.length; index += 4) total += pixels[index] ** 2 + pixels[index + 1] ** 2;
    return total;
  };
  const before = energy();
  for (let index = 0; index < steps; index += 1) solver.step(dt);
  const after = energy();
  const residual = solver.divergenceResidual();
  solver.dispose();
  const measuredViscosity = -Math.log(after / before) / (4 * k * k * steps * dt);
  return [
    result("Navier–Stokes · Taylor–Green vortex decay", "effective viscosity", viscosity, measuredViscosity, 5,
      `${n}² grid; any excess is numerical diffusion from advection`),
    result("Navier–Stokes · incompressibility", "divergence left after projection (fraction of mean speed)", 0, residual.relative, 1,
      "two multigrid V-cycles per projection"),
  ];
}

// GPU ripple tank against the CPU reference solver, cell for cell.
function rippleAgainstReference(glx) {
  const core = window.WaveTankCore;
  if (!core) return [];
  const columns = 96;
  const rows = 64;
  const isSolid = (u, v, aspect) => ((u - 0.5) * aspect) ** 2 + (v - 0.3) ** 2 < 0.01;
  const reference = new core.WaveTank({ columns, rows });
  const field = new WaveField(glx, columns, rows);
  reference.rasterizeSolids(isSolid);
  field.rasterizeSolids(isSolid);
  for (const target of [reference, field]) {
    target.impact(0.3, 0.45, 0.32, 0.035);
    target.impact(0.66, 0.57, -0.27, 0.031);
  }
  for (let index = 0; index < 55; index += 1) {
    reference.step(0.23, 0.995);
    field.step(0.23, 0.995);
  }
  const pixels = field.read();
  field.dispose();
  let worst = 0;
  let peak = 0;
  for (let index = 0; index < columns * rows; index += 1) {
    worst = Math.max(worst, Math.abs(pixels[index * 4] - reference.height[index]));
    peak = Math.max(peak, Math.abs(reference.height[index]));
  }
  return [result("Ripple Tank · GPU against CPU reference", "largest height difference (fraction of peak)", 0, worst / peak, 0.01,
    `${columns}×${rows} cells, 55 steps, obstacle and two impacts`)];
}

export async function runValidation(glx) {
  const results = [];
  for (const test of [tunnelTaylorGreen, tunnelChannel, tunnelSlidingWall, latticeTaylorGreen, latticePoiseuille, flowTaylorGreen, rippleAgainstReference, gasAgainstTheory]) {
    try {
      results.push(...test(glx));
    } catch (error) {
      results.push({ name: test.name, quantity: "did not run", expected: 0, measured: NaN, errorPercent: NaN, tolerancePercent: 0, pass: false, note: String(error.message || error) });
    }
    await pause();
  }
  return results;
}
