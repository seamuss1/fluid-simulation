// Accuracy checks for gas-gpu.js, in the form src/validate.js reports. They
// compare with kinetic theory, which knows nothing about cells, slices or
// rounds: numbers that depend on every collision being found.

import { compressibility, meanFreePath } from "./gas-core.js";
import { GasTubeGpu } from "./gas-gpu.js";

const DT = 1 / 60;

function result(name, quantity, expected, measured, tolerancePercent, note) {
  const errorPercent = (Math.abs(measured - expected) / Math.abs(expected)) * 100;
  return { name, quantity, expected, measured, errorPercent, tolerancePercent, pass: errorPercent <= tolerancePercent, note };
}

function moments(tube) {
  const molecules = tube.molecules();
  const count = molecules.length / 5;
  let square = 0;
  let fourth = 0;
  for (let n = 0; n < molecules.length; n += 5) {
    const speed2 = molecules[n + 2] ** 2 + molecules[n + 3] ** 2;
    square += speed2;
    fourth += speed2 * speed2;
  }
  return { count, energy: square / 2, fourth: (fourth / count) / (square / count) ** 2 };
}

// The usual gas, then one so crowded by large discs that each has several
// neighbours within reach. Takes about a second on a dedicated GPU and two or
// three on integrated graphics.
export function gasAgainstTheory(glx, molecules = 100000) {
  const usual = closedTube(glx, { molecules, settling: 40, ticks: 100 });
  const [collisions, pressure] = closedTube(glx, { molecules: molecules / 2, size: 2.4, settling: 10, ticks: 40 });
  return [...usual, collisions, pressure];
}

// All molecules start equally fast.
function closedTube(glx, { molecules, size = 1, settling, ticks }) {
  const tube = new GasTubeGpu(glx, { molecules, size, seed: 2, tolerance: 0.2 });
  try {
    tube.setSpeeds(0.55);
    const start = moments(tube);
    for (let tick = 0; tick < settling; tick += 1) tube.step(DT);
    tube.settleReports();
    tube.takeReports();
    for (let tick = 0; tick < ticks; tick += 1) tube.step(DT);
    tube.settleReports();
    const reports = tube.takeReports();
    const end = moments(tube);
    const sum = (pick) => reports.reduce((total, report) => total + pick(report), 0);
    const { density, diameter } = tube;
    const temperature = end.energy / end.count;
    const seconds = ticks * DT;
    const note = `${molecules.toLocaleString("en-US")} hard discs, ${ticks} ticks, about ${tube.substeps} slices each`;
    const name = `Gas Piston on the GPU${size === 1 ? "" : ", large discs"}`;
    return [
      result(`${name} · collisions`, "per molecule and second, against Enskog theory",
        Math.sqrt((Math.PI / 2) * temperature) / meanFreePath(density, diameter), (2 * sum((report) => report.collisions)) / molecules / seconds, 2, note),
      result(`${name} · pressure`, "on both ends, against the equation of state of hard discs",
        density * temperature * compressibility(tube.packing), sum((report) => report.endLoad + report.pistonLoad) / 2 / seconds, 3,
        `${((compressibility(tube.packing) - 1) * 100).toFixed(0)}% of it exists only because the discs collide`),
      result(`${name} · speeds`, "fourth moment, 2 for a Maxwell distribution", 2, end.fourth, 2,
        "all molecules started equally fast, which is 1"),
      result(`${name} · energy`, "after over before", 1, end.energy / start.energy, 2e-3, "closed tube, nothing moves"),
      result(`${name} · molecules`, "none may be lost", molecules, end.count, 0, "counted one by one"),
    ];
  } finally {
    tube.dispose();
  }
}
