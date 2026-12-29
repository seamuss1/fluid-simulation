"use strict";

const assert = require("node:assert/strict");

const DT = 1 / 60;
const near = (value, wanted, share, label) => assert.ok(
  Math.abs(value / wanted - 1) < share, `${label}: ${value}, expected ${wanted} within ${share * 100} %.`,
);

function run(tube, ticks, each) {
  for (let tick = 0; tick < ticks; tick += 1) {
    tube.step(DT);
    each?.(tick);
  }
}

const average = (list) => list.reduce((sum, value) => sum + value, 0) / list.length;

function momentum(tube) {
  let x = 0;
  let y = 0;
  for (let p = 0; p < tube.count; p += 1) {
    x += tube.vx[p];
    y += tube.vy[p];
  }
  return [x, y];
}

// Pairs closer than `share` of a diameter.
function overlaps(tube, share) {
  const limit = (tube.diameter * share) ** 2;
  let found = 0;
  for (let p = 0; p < tube.count; p += 1) {
    for (let q = p + 1; q < tube.count; q += 1) {
      const dx = tube.x[p] - tube.x[q];
      if (dx * dx > limit) continue;
      const dy = tube.y[p] - tube.y[q];
      if (dx * dx + dy * dy < limit) found += 1;
    }
  }
  return found;
}

function assertInside(tube, label) {
  const r = tube.diameter / 2 - 1e-9;
  for (let p = 0; p < tube.count; p += 1) {
    const inside = tube.x[p] >= tube.pistonX + r && tube.x[p] <= tube.endX - r && tube.y[p] >= r && tube.y[p] <= 1 - r;
    assert.ok(inside, `${label}: molecule ${p} left the tube at ${tube.x[p]}, ${tube.y[p]}.`);
  }
}

// Density along the tube relative to the gas at rest, averaged over 0.16.
function profile(tube) {
  const bins = Math.max(160, Math.round(tube.length * 40));
  const width = tube.length / bins;
  const counts = new Float64Array(bins);
  tube.countAlong(counts, new Float64Array(bins), width);
  return (x) => {
    const from = Math.max(0, Math.floor((x - 0.08) / width));
    const to = Math.min(bins, from + Math.round(0.16 / width));
    let sum = 0;
    for (let bin = from; bin < to; bin += 1) sum += counts[bin];
    return sum / ((to - from) * width * tube.density) - 1;
  };
}

async function main() {
  const { GasTube, compressibility, fitPulse, meanFreePath, pushFront, soundSpeed } = await import("./src/gas-core.js");

  // A closed box keeps its energy, and its momentum changes by exactly what
  // the walls gave.
  {
    const tube = new GasTube({ molecules: 3000, seed: 4 });
    const energy = tube.energy;
    const [x, y] = momentum(tube);
    run(tube, 600);
    assert.equal(tube.count, 3000);
    near(tube.energy, energy, 1e-10, "Energy in a closed box");
    const [endX, endY] = momentum(tube);
    assert.ok(Math.abs(endX - x - tube.impulse.x) < 1e-6 && Math.abs(endY - y - tube.impulse.y) < 1e-6, "Momentum must balance the walls.");
    assert.ok(tube.collisions > 100000, `Expected many collisions, got ${tube.collisions}.`);
  }

  // Molecules that all start equally fast sort themselves into the
  // two-dimensional Maxwell distribution, by collisions alone.
  {
    const speeds = (colliding) => {
      const tube = new GasTube({ molecules: 5000, seed: 9 });
      tube.colliding = colliding;
      for (let p = 0; p < tube.count; p += 1) {
        const angle = tube.random() * Math.PI * 2;
        tube.vx[p] = 0.55 * Math.cos(angle);
        tube.vy[p] = 0.55 * Math.sin(angle);
      }
      let mean = 0;
      let fourth = 0;
      let fast = 0;
      const samples = 5;
      for (let n = 0; n < samples; n += 1) {
        run(tube, 40);
        for (let p = 0; p < tube.count; p += 1) {
          const speed = Math.hypot(tube.vx[p], tube.vy[p]) / 0.55;
          mean += speed / tube.count / samples;
          fourth += speed ** 4 / tube.count / samples;
          if (speed > 1.5) fast += 1 / tube.count / samples;
        }
      }
      return { mean, fourth, fast };
    };
    const { mean, fourth, fast } = speeds(true);
    near(mean, Math.sqrt(Math.PI) / 2, 0.01, "Mean over rms speed");
    near(fourth, 2, 0.05, "Fourth moment of the speeds");
    near(fast, Math.exp(-2.25), 0.08, "Share of molecules above 1.5 times the rms speed");
    near(speeds(false).fourth, 1, 1e-9, "Without collisions speeds stay as they were");
  }

  // Pressure on the far end against the equation of state, and the distance
  // between collisions against Enskog theory, from thin to crowded, for small
  // and large discs, and in a tube eight times as long.
  for (const [molecules, size, length] of [
    [400, 1, 3.9], [5000, 1, 3.9], [12000, 1, 3.9], [5000, 0.5, 3.9], [5000, 2, 3.9], [5000, 9, 3.9], [20000, 1, 31.6],
  ]) {
    const tube = new GasTube({ molecules, size, length, seed: 21 });
    const label = `with ${molecules} molecules of size ${size} in a tube of length ${length}`;
    run(tube, 60);
    const load = tube.endLoad;
    const collisions = tube.collisions;
    const ticks = molecules > 9000 ? 240 : 900;
    run(tube, ticks);
    const pressure = (tube.endLoad - load) / (ticks * DT);
    // In the long tube far fewer reach the end.
    near(pressure, tube.density * tube.temperature * compressibility(tube.packing), length > 4 ? 0.08 : 0.04, `Pressure ${label}`);
    const perSecond = (tube.collisions - collisions) / (ticks * DT);
    const path = (molecules * Math.sqrt((Math.PI / 2) * tube.temperature)) / (2 * perSecond);
    near(path, meanFreePath(tube.density, tube.diameter), 0.04, `Mean free path ${label}`);
  }

  // Discs may change their size while they fly. That costs and gives no energy,
  // loses nobody, and those who then overlap part within a few ticks.
  {
    const tube = new GasTube({ molecules: 4000, seed: 5 });
    run(tube, 20);
    const { energy, diameter } = tube;
    tube.setSize(2);
    near(tube.diameter, 2 * diameter, 1e-9, "Diameter at size 2");
    tube.setSize(9);
    near(tube.packing, 0.42, 1e-9, "Share of the tube that discs may cover at most");
    near(tube.sizeInUse, tube.diameter / diameter, 1e-9, "Size really in use");
    assert.ok(tube.size === 9 && tube.sizeInUse < 3, `Size 9 does not fit, yet ${tube.sizeInUse} is in use.`);
    assert.ok(overlaps(tube, 0.7) > 200, "Discs that grow at once must overlap at first.");
    run(tube, 20);
    assert.ok(overlaps(tube, 0.7) <= 2, `Overlaps must be gone soon, ${overlaps(tube, 0.7)} are left.`);
    assertInside(tube, "grown discs");
    tube.setSize(0.5);
    run(tube, 20);
    assert.equal(tube.count, 4000);
    near(tube.energy, energy, 1e-10, "Energy after growing and shrinking");
  }

  // Weak sound: a gentle standing wave of one full wavelength, over in a few
  // swings. Its frequency gives the speed, which must include the correction
  // for the size of the discs (15 % here).
  {
    const ticks = 420;
    const swing = new Float64Array(ticks);
    let theory = 0;
    let ideal = 0;
    const runs = 7;
    let wave = 0;
    for (let seed = 1; seed <= runs; seed += 1) {
      const tube = new GasTube({ molecules: 5000, seed });
      wave = (2 * Math.PI) / (tube.length - tube.pistonX);
      for (let p = 0; p < tube.count; p += 1) tube.vx[p] += 0.09 * Math.sin(wave * (tube.x[p] - tube.pistonX));
      tube.measure();
      theory += tube.theorySpeed / runs;
      ideal += soundSpeed(tube.temperature, 0) / runs;
      run(tube, ticks, (tick) => {
        for (let p = 0; p < tube.count; p += 1) swing[tick] += tube.vx[p] * Math.sin(wave * (tube.x[p] - tube.pistonX));
      });
    }
    // Least squares over frequency and damping of a decaying swing.
    let best = { left: Infinity };
    for (let speed = 0.4; speed < 0.95; speed += 0.0025) {
      for (let damping = 0; damping < 0.4; damping += 0.02) {
        let cc = 0; let ss = 0; let cs = 0; let yc = 0; let ys = 0; let yy = 0;
        for (let tick = 0; tick < ticks; tick += 1) {
          const t = (tick + 1) * DT;
          const c = Math.exp(-damping * t) * Math.cos(speed * wave * t);
          const s = Math.exp(-damping * t) * Math.sin(speed * wave * t);
          cc += c * c; ss += s * s; cs += c * s;
          yc += swing[tick] * c; ys += swing[tick] * s; yy += swing[tick] ** 2;
        }
        const det = cc * ss - cs * cs;
        const left = yy - (yc * yc * ss - 2 * yc * ys * cs + ys * ys * cc) / det;
        if (left < best.left) best = { left, speed, damping };
      }
    }
    console.log(`Sound: measured ${best.speed.toFixed(3)}, theory ${theory.toFixed(3)}.`);
    near(best.speed, theory, 0.04, "Speed of weak sound");
    assert.ok(best.speed > 1.08 * ideal, `The size of the discs must show: ${best.speed} against ${ideal} for points.`);
  }

  // A piston that keeps moving drives a shock. Its speed follows from mass,
  // momentum and energy across the front with the same equation of state.
  {
    const speed = 0.5;
    const runs = 4;
    let measured = 0;
    let expected = 0;
    let smooth = 0;
    for (let seed = 1; seed <= runs; seed += 1) {
      const tube = new GasTube({ molecules: 5000, seed });
      const { density, temperature, packing } = tube;
      const before = density * temperature * compressibility(packing);
      const front = (ratio) => (speed * ratio) / (ratio - 1);
      let low = 1.01;
      let high = 2.9;
      for (let n = 0; n < 50; n += 1) {
        const ratio = (low + high) / 2;
        const after = before + density * front(ratio) * speed;
        const heat = temperature + ((before + after) / 2) * (1 / density - 1 / (density * ratio));
        // Too little squeezed: the gas does not push back hard enough yet.
        if (density * ratio * heat * compressibility(packing * ratio) < after) low = ratio;
        else high = ratio;
      }
      expected += front(low) / runs;
      const places = pushFront({ piston: (time) => speed * time, speed, temperature, eta: packing, room: tube.length - tube.pistonX, every: 0.2 });
      smooth += (places[14] - places[4]) / 2 / runs;
      // The front sweeps up gas and sets it moving with the piston, so the
      // momentum of all the gas grows with the speed of the front.
      tube.pistonSpeed = speed;
      const track = [];
      run(tube, 150, () => track.push(momentum(tube)[0]));
      const gained = average(track.slice(-40)) - average(track.slice(20, 60));
      measured += gained / (90 * DT * density * speed) / runs;
    }
    console.log(`Shock: measured ${measured.toFixed(3)}, theory ${expected.toFixed(3)}.`);
    near(measured, expected, 0.05, "Speed of a steady shock");
    near(smooth, expected, 0.02, "The same shock from the equations of a smooth gas");
    const whisper = pushFront({ piston: (time) => 0.004 * time, speed: 0.004, temperature: 0.0625, eta: 0.07, room: 4, every: 0.5 });
    near((whisper[9] - whisper[3]) / 3, soundSpeed(0.0625, 0.07), 0.02, "The faintest push runs at the speed of sound");
  }

  // One push: a dense band crosses the gas, as fast as the equations for a
  // smooth gas say, and leaves the molecules that were hit behind. When
  // molecules pass through each other it is the other way round.
  {
    const push = (colliding, end = "wall") => {
      const tube = new GasTube({ molecules: 6000, seed: 8, pistonX: 0.25, length: 3.95, thermal: 0.22, cooling: 1 / 6 });
      tube.setColliding(colliding);
      tube.setEnd(end);
      run(tube, 30);
      const places = pushFront({ piston: (time) => Math.min(0.33, 0.47 * time), speed: 0.47, temperature: tube.temperature, eta: tube.packing, room: 3.7, every: 0.1 });
      const rows = [];
      const cast = [];
      run(tube, 600, (tick) => {
        tube.pistonSpeed = tick < 42 ? 0.47 : 0;
        rows.push(profile(tube));
        cast.push(tube.count);
      });
      const [from, to] = [1.2, 3.1];
      const when = (x) => places.findIndex((place) => 0.25 + place > x) * 0.1;
      const theory = (to - from) / (when(to) - when(from));
      // The front is where the density falls most from behind to ahead.
      const at = (t) => rows[Math.min(rows.length - 1, Math.round(t / DT))];
      const fit = fitPulse((x, t) => at(t)(x - 0.08) - at(t)(x + 0.08), { origin: 0.25, start: 0, from, to, slow: 0.7 * theory, fast: 1.5 * theory });
      let marked = 0;
      let place = 0;
      for (let p = 0; p < tube.count; p += 1) {
        marked += tube.tag[p];
        place += tube.tag[p] * tube.x[p];
      }
      const crest = Math.max(...rows.slice(120, 240).map((row) => Math.max(row(1.8), row(2.2), row(2.6))));
      // Echo: the density halfway back, when the reflected pulse is there.
      const echo = Math.max(...rows.slice(400, 580).map((row) => row(2.4)));
      return { speed: fit.speed, theory, front: fit.height, crest, place: place / marked, echo, filling: average(cast.slice(-60)) / (tube.density * (tube.endX - tube.pistonX)) };
    };
    const crowded = push(true);
    console.log(`Push: front measured ${crowded.speed.toFixed(3)}, theory ${crowded.theory.toFixed(3)}, crest ${(1 + crowded.crest).toFixed(2)} times rest.`);
    near(crowded.speed, crowded.theory, 0.08, "Speed of the front after one push");
    assert.ok(crowded.crest > 0.5, `A push must cross as a dense band, crest ${crowded.crest}.`);
    assert.ok(crowded.place < 1, `The molecules that were hit stay near the piston, not at ${crowded.place}.`);
    const free = push(false);
    assert.ok(free.front < 0.5 * crowded.front, `Without collisions there must be no front, height ${free.front} against ${crowded.front}.`);
    assert.ok(free.place > 1.4, `Without collisions the molecules that were hit fly on, got ${free.place}.`);
    const open = push(true, "open");
    assert.ok(open.echo < 0.5 * crowded.echo, `An open end must not echo: ${open.echo} against ${crowded.echo}.`);
    near(open.filling, 1, 0.1, "Density in an open tube after the push");
  }

  // The same in a long tube with larger discs. On so long a way the cooling makes
  // the push weaker and slower, in the smooth gas as well.
  {
    const cooling = 1 / 6;
    const tube = new GasTube({ molecules: 20000, size: 1.5, seed: 2, pistonX: 0.25, length: 15.8, thermal: 0.22, cooling });
    const smooth = { piston: (time) => Math.min(0.94, 0.47 * time), speed: 0.47, temperature: tube.temperature, eta: tube.packing, room: 15.55, every: 0.2 };
    const rows = [];
    run(tube, 700, (tick) => {
      tube.pistonSpeed = tick < 120 ? 0.47 : 0;
      rows.push(profile(tube));
    });
    const [from, to] = [4, 9];
    const timesIn = (places) => (x) => {
      const n = places.findIndex((place) => 0.25 + place > x);
      return 0.2 * (n - (0.25 + places[n] - x) / (places[n] - places[n - 1]));
    };
    const speedIn = (when) => (to - from) / (when(to) - when(from));
    const when = timesIn(pushFront({ ...smooth, cooling }));
    const theory = speedIn(when);
    const bend = (share) => ((when(from + (to - from) * share) - when(from)) * theory) / (to - from);
    const at = (t) => rows[Math.min(rows.length - 1, Math.round(t / DT))];
    const fit = fitPulse((x, t) => at(t)(x - 0.1) - at(t)(x + 0.1), { origin: 0.25, start: 0, from, to, slow: 0.7 * theory, fast: 1.5 * theory, bend });
    console.log(`Long tube: front measured ${fit.speed.toFixed(3)}, theory ${theory.toFixed(3)}, without cooling ${speedIn(timesIn(pushFront(smooth))).toFixed(3)}.`);
    near(fit.speed, theory, 0.06, "Speed of the front in a long tube");
  }

  // Outside an end that has just been opened there is gas at rest, so nothing
  // flows and no wave runs in. Averaged over a few tubes, chance leaves 1 %.
  {
    let change = 0;
    for (let seed = 1; seed <= 4; seed += 1) {
      const tube = new GasTube({ molecules: 12000, seed, pistonX: 0.25, length: 3.95, thermal: 0.22, cooling: 1 / 6 });
      tube.setEnd("open");
      run(tube, 90, (tick) => {
        if (tick >= 30) for (let x = 3.4; x < 3.9; x += 0.1) change += profile(tube)(x) / 4 / 60 / 5;
      });
    }
    assert.ok(Math.abs(change) < 0.03, `The gas behind an opened end must stay at rest, its density changed by ${change}.`);
    // A piston that is pushed in and held there drives gas out for good.
    const tube = new GasTube({ molecules: 12000, seed: 5, pistonX: 0.25, length: 3.95, thermal: 0.22, cooling: 1 / 6 });
    tube.setEnd("open");
    run(tube, 360, (tick) => { tube.pistonSpeed = tick < 100 ? 0.9 : 0; });
    near(tube.count / (tube.density * (tube.endX - tube.pistonX)), 1, 0.2, "Density in front of a piston that is held in");
  }

  // A slam at six times the speed of sound: the front still runs as the smooth
  // gas says, and the gas is squeezed no more than to the three times its
  // density that a strong shock allows, plus what chance adds.
  {
    const runs = 3;
    let measured = 0;
    let theory = 0;
    let crest = 0;
    for (let seed = 1; seed <= runs; seed += 1) {
      const tube = new GasTube({ molecules: 8000, seed, pistonX: 0.25, length: 3.95, thermal: 0.22, tolerance: 0.2 });
      const places = pushFront({ piston: (time) => 2.2 * time, speed: 2.2, temperature: tube.temperature, eta: tube.packing, room: 3.7, every: 0.1 });
      tube.pistonSpeed = 2.2;
      run(tube, 30);
      const row = profile(tube);
      let x = 3.6;
      while (row(x) < 0.8) x -= 0.01;
      measured += (x - 0.25) / runs;
      theory += places[5] / runs;
      crest = Math.max(crest, 1 + row(tube.pistonX + 0.3), 1 + row(tube.pistonX + 0.45));
    }
    console.log(`Slam: front at ${measured.toFixed(2)}, theory ${theory.toFixed(2)}, ${crest.toFixed(1)} times rest density behind it.`);
    near(measured, theory, 0.1, "Front of a slam after half a second");
    assert.ok(crest < 3.6, `A slam must not pile molecules up, found ${crest} times rest density.`);
  }

  // Cooling evens out a tube that is hot at one end, takes no momentum from the
  // gas, and leaves the other end at rest.
  {
    const tube = new GasTube({ molecules: 4000, seed: 3, cooling: 0.5 });
    const middle = (tube.pistonX + tube.length) / 2;
    for (let p = 0; p < tube.count; p += 1) {
      if (tube.x[p] > middle) continue;
      tube.vx[p] *= 1.5;
      tube.vy[p] *= 1.5;
    }
    const [x, y] = momentum(tube);
    run(tube, 900);
    const [endX, endY] = momentum(tube);
    assert.ok(Math.abs(endX - x - tube.impulse.x) < 1e-6 && Math.abs(endY - y - tube.impulse.y) < 1e-6, "Cooling must not touch momentum.");
    const heat = [0, 0];
    const number = [0, 0];
    for (let p = 0; p < tube.count; p += 1) {
      const half = tube.x[p] > middle ? 1 : 0;
      heat[half] += (tube.vx[p] ** 2 + tube.vy[p] ** 2) / 2 / tube.thermal ** 2;
      number[half] += 1;
    }
    near(heat[0] / number[0], 1, 0.06, "Temperature of the end that was hot");
    near(heat[1] / number[1], 1, 0.06, "Temperature of the other end");
  }

  // Without collisions nothing carries heat from one direction to the other.
  // The gas must stay a gas under steady pumping, and an open tube must keep the
  // density of the still gas outside.
  {
    const tube = new GasTube({ molecules: 3000, seed: 12, cooling: 1 / 6 });
    run(tube, 20);
    tube.setColliding(false);
    assert.equal(tube.freePath, Infinity, "Molecules that pass through each other never meet.");
    let across = 0;
    run(tube, 3600, (tick) => {
      tube.pistonSpeed = tick % 540 < 36 ? 0.5 : tick % 540 < 396 ? -0.05 : 0;
      if (tick >= 3000) for (let p = 0; p < tube.count; p += 1) across += (tube.vy[p] / tube.thermal) ** 2 / tube.count / 600;
    });
    near(across, 1, 0.05, "Temperature across the tube after a minute of pumping");
    assert.equal(tube.collisionRate, 0);
    const open = new GasTube({ molecules: 3000, seed: 13, cooling: 1 / 6 });
    open.setColliding(false);
    open.setEnd("open");
    let count = 0;
    run(open, 4200, (tick) => {
      if (tick >= 1200) count += open.count / 3000;
    });
    near(count, open.density * (open.endX - open.pistonX), 0.03, "Molecules in an open tube without collisions");
  }

  // However hard the piston, a ball and a loose plate are shaken, nobody gets
  // out, nobody sits on top of a neighbour, and numbers stay finite.
  {
    const tube = new GasTube({ molecules: 3000, seed: 6, cooling: 0.2 });
    tube.setEnd("plate");
    const ball = { x: 1.6, y: 0.5, vx: 0, vy: 0, radius: 0.02, growth: 0.6 };
    tube.balls.push(ball);
    let crushed = 0;
    run(tube, 420, (tick) => {
      const target = tick % 60 < 25 ? 1.3 : 0.1;
      tube.pistonSpeed = Math.max(-1.7, Math.min(1.7, (target - tube.pistonX) / DT));
      ball.growth = ball.radius < 0.08 ? 0.6 : 0;
      ball.vx = 1.2 * Math.cos(tick * 0.1);
      ball.vy = 0.9 * Math.sin(tick * 0.17);
      if (tick === 200) tube.setTarget(4500);
      if (tick % 20 === 0) {
        assertInside(tube, "shaken tube");
        crushed += overlaps(tube, 0.5);
      }
    });
    assert.equal(tube.count, 4500);
    assert.ok(Number.isFinite(tube.temperature) && tube.temperature < 30 * tube.thermal ** 2, `Temperature ${tube.temperature}.`);
    console.log(`Shaken tube: ${crushed} deep overlaps among 4,500 molecules in 21 looks, temperature ${(tube.temperature / tube.thermal ** 2).toFixed(1)} times rest.`);
    assert.ok(crushed <= 21 * 4, `Deep overlaps should be rare even then, counted ${crushed} in 21 looks.`);
    // Left alone it calms down, the plate too. Cooling spares the waves, which
    // take longest.
    tube.balls.length = 0;
    tube.pistonSpeed = 0;
    tube.cooling = 1;
    run(tube, 900);
    near(tube.temperature, tube.thermal ** 2, 0.03, "Cooling back to the rest temperature");
    assert.ok(overlaps(tube, 0.7) <= 2, "A calm gas has next to no overlaps.");
    assert.ok(Math.abs(tube.endX - tube.length) < 0.08, `The plate should rest near the end, at ${tube.endX}.`);
  }

  // The same seed gives the same gas, bit for bit.
  {
    const [first, second] = [0, 1].map(() => {
      const tube = new GasTube({ molecules: 2000, seed: 42 });
      tube.pistonSpeed = 0.3;
      run(tube, 120);
      return tube;
    });
    assert.deepEqual(first.x, second.x);
    assert.deepEqual(first.vy, second.vy);
  }

  console.log("Gas tube tests passed.");
}

main().catch((error) => {
  console.error(error);
  process.exit(1);
});
