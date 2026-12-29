"use strict";

const assert = require("node:assert/strict");
const PbdLiquid = require("./pbd-liquid.js");

const DT = 1 / 60;

function tank(options = {}) {
  return new PbdLiquid({ width: 1, height: 1, cell: 1 / 40, maxParticles: 4000, ...options });
}

function run(liquid, ticks) {
  for (let tick = 0; tick < ticks; tick += 1) liquid.step(DT);
}

function assertSane(liquid, label) {
  const top = liquid.ny * liquid.cell;
  for (let p = 0; p < liquid.count; p += 1) {
    const state = [liquid.x[p], liquid.y[p], liquid.vx[p], liquid.vy[p], liquid.foam[p]];
    assert.ok(state.every(Number.isFinite), `${label}: particle ${p} must stay finite.`);
    assert.ok(state[0] >= 0 && state[0] <= liquid.width && state[1] >= 0 && state[1] <= top, `${label}: particle ${p} must stay inside the tank.`);
  }
}

// Filling is at rest density, so the count follows from the area.
{
  const liquid = tank();
  const added = liquid.fill((x, y) => y < 0.5);
  const expected = (0.5 / (liquid.cell * liquid.cell)) * PbdLiquid.PER_CELL;
  assert.equal(added, liquid.count);
  assert.ok(Math.abs(added / expected - 1) < 0.02, `Expected about ${expected} particles, got ${added}.`);
}

// Dam break: conserved, contained, and at rest at the height its area implies.
{
  const liquid = tank();
  liquid.fill((x, y) => x < 0.4 && y < 0.75);
  const count = liquid.count;
  let reachedFarWall = false;
  let fastest = 0;
  for (let tick = 0; tick < 1500; tick += 1) {
    liquid.step(DT);
    if (tick < 90) reachedFarWall ||= liquid.surfaceHeight(0.97) > 0.1;
    fastest = Math.max(fastest, liquid.fastest);
    if (tick % 100 === 0) assertSane(liquid, "dam break");
  }
  assert.equal(liquid.count, count, "The number of particles is the volume and must not change.");
  assert.ok(reachedFarWall, "The front should cross the tank within 1.5 s.");
  assert.ok(fastest > 1.5 && fastest < 6, `Peak speed should be near free fall, got ${fastest}.`);
  for (const x of [0.1, 0.3, 0.5, 0.7, 0.9]) {
    const height = liquid.surfaceHeight(x);
    assert.ok(Math.abs(height - 0.3) < 0.045, `Settled height at ${x} should be about 0.30, got ${height}.`);
  }
  const [, middle] = liquid.centerOfMass();
  assert.ok(Math.abs(middle - 0.15) < 0.012, `Volume must not collapse: centre of mass at ${middle}, expected 0.15.`);
}

// A level pool stays quiet: no buzzing, no creeping.
{
  const liquid = tank();
  liquid.fill((x, y) => y < 0.4);
  run(liquid, 600);
  const speed = Math.sqrt(2 * liquid.kineticEnergy());
  assert.ok(speed < 0.05, `A resting pool should be nearly still, mean speed ${speed}.`);
}

// Gravity accelerates a falling blob at g and in the right direction.
{
  const liquid = tank({ gravityY: -5 });
  liquid.fill((x, y) => Math.hypot(x - 0.5, y - 0.8) < 0.1);
  const [startX, startY] = liquid.centerOfMass();
  run(liquid, 24);
  const [x, y] = liquid.centerOfMass();
  const t = 24 * DT;
  assert.ok(Math.abs(startY - y - 0.5 * 5 * t * t) < 0.03, `Free fall of ${startY - y} should match g t^2 / 2.`);
  assert.ok(Math.abs(x - startX) < 0.005, "Straight-down gravity must not push sideways.");

  const sideways = tank({ gravityX: 5, gravityY: 0 });
  sideways.fill((px, py) => px < 0.3 && py < 0.5);
  run(sideways, 300);
  assert.ok(sideways.centerOfMass()[0] > 0.8, "Liquid should pile up on the side gravity points to.");
}

// Without gravity, a moving blob keeps its momentum.
{
  const liquid = tank({ gravityY: 0 });
  liquid.fill((x, y) => Math.hypot(x - 0.3, y - 0.5) < 0.12, () => [0.8, 0.2]);
  run(liquid, 20);
  let vx = 0;
  let vy = 0;
  for (let p = 0; p < liquid.count; p += 1) {
    vx += liquid.vx[p] / liquid.count;
    vy += liquid.vy[p] / liquid.count;
  }
  assert.ok(Math.abs(vx - 0.8) < 0.02 && Math.abs(vy - 0.2) < 0.02, `Momentum drifted to ${vx}, ${vy}.`);
}

// Buoyancy comes out of the pressure solve: Archimedes decides who floats.
{
  const liquid = tank();
  liquid.fill((x, y) => y < 0.45);
  const light = liquid.addBody({ x: 0.25, y: 0.3, radius: 0.08, density: 0.3 });
  const half = liquid.addBody({ x: 0.55, y: 0.5, radius: 0.08, density: 0.5 });
  const heavy = liquid.addBody({ x: 0.82, y: 0.6, radius: 0.08, density: 7.8 });
  run(liquid, 900);
  // Balls drift, and a column under a ball holds less; use the upper quartile.
  const columns = Array.from({ length: 40 }, (_, i) => liquid.surfaceHeight((i + 0.5) / 40)).sort((a, b) => a - b);
  const surface = columns[30];
  assert.ok(light.y > surface + 0.01 && light.y < surface + 0.06, `A light ball should float high, at ${light.y}.`);
  assert.ok(Math.abs(half.y - surface) < 0.04, `A half-density ball should float at its middle: ${half.y} against ${surface}.`);
  assert.ok(heavy.y < 0.12, `An iron ball should sink, at ${heavy.y}.`);
  assertSane(liquid, "bodies");
}

// A wheel turns when liquid lands on one side of it.
{
  const liquid = tank();
  const wheel = liquid.addBody({ kind: "wheel", x: 0.5, y: 0.4, radius: 0.2, density: 0.9, thickness: 0.016 });
  liquid.fill((x, y) => x > 0.56 && x < 0.68 && y > 0.65);
  run(liquid, 40);
  assert.ok(wheel.spin < -0.5, `A load on the right should turn the wheel clockwise, spin ${wheel.spin}.`);
  assert.ok(wheel.x === 0.5 && wheel.y === 0.4, "The axle is fixed.");
}

// A ledge holds liquid up; thin walls do not leak.
{
  const liquid = tank();
  liquid.setSolids([
    { ax: 0.2, ay: 0.5, bx: 0.8, by: 0.5, radius: 0.03 },
    { ax: 0.2, ay: 0.5, bx: 0.2, by: 0.8, radius: 0.03 },
    { ax: 0.8, ay: 0.5, bx: 0.8, by: 0.8, radius: 0.03 },
  ]);
  liquid.fill((x, y) => x > 0.2 && x < 0.8 && y > 0.5 && y < 0.7);
  run(liquid, 400);
  let below = 0;
  for (let p = 0; p < liquid.count; p += 1) if (liquid.y[p] < 0.5) below += 1;
  assert.equal(below, 0, `${below} particles leaked through a ledge.`);
}

// Interaction: hands, blasts and blobs move liquid and conserve it.
{
  const liquid = tank();
  liquid.fill((x, y) => y < 0.4);
  const count = liquid.count;
  const highest = () => liquid.y.subarray(0, liquid.count).reduce((a, b) => Math.max(a, b), 0);
  run(liquid, 5);
  liquid.hands.push({ x: 0.5, y: 0.3, vx: 0, vy: 2.5, radius: 0.12, strength: 1 });
  for (let tick = 0; tick < 12; tick += 1) {
    liquid.hands[0].y += 2.5 * DT;
    liquid.step(DT);
  }
  liquid.hands.length = 0;
  assert.ok(highest() > 0.6, `An upward throw should lift liquid, highest ${highest()}.`);
  liquid.blast(0.5, 0.2, 0.08, 2.5);
  run(liquid, 30);
  const moved = liquid.gatherBlob(0.3, 0.85, 0.06, 0, -1);
  assert.ok(moved > 20, "A blob should gather real liquid.");
  run(liquid, 60);
  assert.equal(liquid.count, count);
  assertSane(liquid, "interaction");
}

// A ragged blob is uneven, moves as one smooth body, and is still conserved.
{
  const gather = (ragged) => {
    const liquid = tank();
    liquid.fill((x, y) => y < 0.4);
    run(liquid, 5);
    const count = liquid.count;
    const moved = liquid.gatherBlob(0.5, 0.75, 0.08, 0, -1, ragged);
    assert.equal(liquid.count, count);
    const blob = [];
    for (let p = 0; p < count; p += 1) if (liquid.y[p] > 0.5) blob.push(p);
    assert.equal(blob.length, moved, "Every gathered particle belongs to the blob.");
    // How far the main body reaches in each of twelve directions.
    const reach = new Array(12).fill(0);
    let sumX = 0;
    let sumY = 0;
    for (const p of blob) {
      const dx = liquid.x[p] - 0.5;
      const dy = liquid.y[p] - 0.75;
      const r = Math.hypot(dx, dy);
      if (r < 0.08 * 1.35) {
        const slot = Math.floor(((Math.atan2(dy, dx) / Math.PI + 1) / 2) * 12) % 12;
        reach[slot] = Math.max(reach[slot], r);
      }
      sumX += liquid.vx[p] / moved;
      sumY += liquid.vy[p] / moved;
    }
    const spread = blob.map((p) => Math.hypot(liquid.vx[p] - sumX, liquid.vy[p] - sumY)).reduce((a, b) => Math.max(a, b), 0);
    run(liquid, 60);
    assertSane(liquid, "ragged blob");
    return { uneven: Math.max(...reach) - Math.min(...reach), spread, sumX, sumY };
  };
  const plain = gather(0);
  const ragged = gather(1);
  assert.ok(plain.uneven < 0.02 && plain.spread < 1e-6, `Without raggedness the blob is a disc at one speed: ${plain.uneven}, ${plain.spread}.`);
  assert.ok(ragged.uneven > 0.025, `A ragged outline should vary, got ${ragged.uneven}.`);
  assert.ok(ragged.spread > 0.05 && ragged.spread < 0.6, `Its velocity should vary a little, got ${ragged.spread}.`);
  assert.ok(Math.abs(ragged.sumX) < 0.12 && Math.abs(ragged.sumY + 1) < 0.12, `It should still fall as asked: ${ragged.sumX}, ${ragged.sumY}.`);
}

// A turning wheel sweeps liquid along; none ends up inside its paddles.
{
  const liquid = tank();
  const wheel = liquid.addBody({ kind: "wheel", x: 0.5, y: 0.35, radius: 0.25, density: 0.9, thickness: 0.016 });
  liquid.fill((x, y) => y < 0.4 && liquid.bodyDistance(wheel, x, y) > 0.005);
  for (let tick = 0; tick < 240; tick += 1) {
    wheel.spin = 10;
    liquid.step(DT);
    let inside = 0;
    for (let p = 0; p < liquid.count; p += 1) if (liquid.bodyDistance(wheel, liquid.x[p], liquid.y[p]) < -0.25 * liquid.cell) inside += 1;
    assert.ok(inside <= 2, `${inside} particles inside the wheel at tick ${tick}.`);
  }
}

// Particles change places in memory, but each keeps its own state.
{
  const liquid = tank({ gravityY: 0, flip: 1 });
  liquid.fill((x, y) => y < 0.3, (x) => [x < 0.5 ? 0.2 : -0.2, 0]);
  liquid.foam.fill(0);
  for (let p = 0; p < liquid.count; p += 1) liquid.foam[p] = liquid.x[p] < 0.5 ? 1 : 0;
  const before = liquid.foam.subarray(0, liquid.count).reduce((a, b) => a + b, 0);
  liquid.separate();
  for (let p = 0; p < liquid.count; p += 1) {
    if (Math.abs(liquid.x[p] - 0.5) < 0.03) continue;
    const left = liquid.x[p] < 0.5;
    assert.equal(liquid.foam[p], left ? 1 : 0);
    assert.ok(Math.abs(liquid.vx[p] - (left ? 0.2 : -0.2)) < 1e-6);
  }
  assert.equal(liquid.foam.subarray(0, liquid.count).reduce((a, b) => a + b, 0), before);
}

// Honey keeps less motion than water.
{
  const energy = [0, 0.03].map((viscosity) => {
    const liquid = tank({ viscosity });
    liquid.fill((x, y) => x < 0.4 && y < 0.75);
    run(liquid, 120);
    return liquid.kineticEnergy();
  });
  assert.ok(energy[1] < energy[0] * 0.5, `Viscous energy ${energy[1]} against ${energy[0]}.`);
}

// The same seed gives the same splash, bit for bit.
{
  const [first, second] = [0, 1].map(() => {
    const liquid = tank({ seed: 42 });
    liquid.fill((x, y) => x < 0.4 && y < 0.6);
    liquid.addBody({ x: 0.7, y: 0.4, radius: 0.06, density: 0.3 });
    run(liquid, 90);
    return liquid;
  });
  assert.deepEqual(first.x, second.x);
  assert.deepEqual(first.vy, second.vy);
}

// A corrupted particle must not spread through the grid for ever.
{
  const liquid = tank();
  liquid.fill((x, y) => y < 0.3);
  liquid.vx[10] = 1e9;
  run(liquid, 60);
  assertSane(liquid, "recovery");
}

console.log("Splash tank solver tests passed.");
