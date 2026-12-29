// Molecular dynamics of a two-dimensional gas: hard discs in a long tube with a
// piston at the left end. Discs fly in straight lines and exchange momentum and
// energy exactly when they touch. Nothing in here knows about sound.
//
// Units: the tube is one unit high, a molecule has mass one, time is in seconds.
// x runs along the tube, y across it.

const DIAMETER = 0.008;
// In a denser gas the discs shrink so that they still fill the same share of the
// tube: a crowded gas stays a gas, only finer grained.
const FULL_SIZE_DENSITY = 5000 / 3.7;
// Share of the tube that discs of any size may cover. Close to half of it they
// would soon freeze into a solid.
const MAX_PACKING = 0.42;
export const MAX_SPEED = 4.8; // limit after a hit by the piston or a ball
export const MAX_FLIGHT = 0.02; // of a molecule that was hit, per sub-step
export const OPEN_MARGIN = 0.12; // stretch of outside gas simulated beyond an open end
export const STRAYED = 0.12; // share of the gas that may be missing behind one before it is filled up
export const PLATE_TRAVEL = 0.2;
export const PLATE_MASS = 0.16; // as a share of all the gas in the tube
export const PLATE_RATE = 2.4; // of the plate on its spring alone, radians per second
// The gas is cooled slice by slice, 16 of them in the usual tube.
export const SLICE_LENGTH = 0.23;
const SLICE_CROWD = 60; // molecules that each must hold at least
export const SLICE_MEMORY = 1; // seconds of averaging, so that passing waves are left alone
export const MARK_FADE = 0.8; // seconds until the mark of an earlier push is gone

// Of discs `size` times as wide as usual, as far as that leaves them room.
export const discDiameter = (density, size = 1) => Math.min(
  size * DIAMETER * Math.min(1, Math.sqrt(FULL_SIZE_DENSITY / density)),
  Math.sqrt((4 * MAX_PACKING) / (Math.PI * density)),
);

// Share of the area covered by discs, for `density` molecules per unit area.
export const packing = (density, diameter) => (density * Math.PI * diameter * diameter) / 4;

// Pressure over that of an ideal gas (Henderson's equation of state).
export const compressibility = (eta) => (1 + (eta * eta) / 8) / (1 - eta) ** 2;

// Speed of weak sound. An ideal two-dimensional gas has sqrt(2 kT/m); the size
// of the discs adds to it, about 15 % when they cover 7 % of the area.
export function soundSpeed(temperature, eta) {
  const z = compressibility(eta);
  const slope = (compressibility(eta + 1e-4) - z) / 1e-4;
  return Math.sqrt(temperature * (z + eta * slope + z * z));
}

// Mean distance flown between collisions, from Enskog theory.
export function meanFreePath(density, diameter) {
  const eta = packing(density, diameter);
  const crowding = (1 - (7 * eta) / 16) / (1 - eta) ** 2;
  return 1 / (2 * Math.SQRT2 * density * diameter * crowding);
}

// How often per second two of `count` molecules meet in a gas at rest.
export const collisionsAtRest = (count, density, diameter, thermal) => (count * thermal * Math.sqrt(Math.PI / 2)) / (2 * meanFreePath(density, diameter));

// Molecules leave a wall that hits them at up to twice its speed.
export const kickSpeed = ({ pistonSpeed, balls }) => 2 * Math.max(
  0, pistonSpeed, ...balls.map((ball) => Math.hypot(ball.vx, ball.vy) + ball.growth),
);

// Speed of a ridge in a position-time picture: the straight line from x = `from`
// to x = `to` along which `sample(x, t)` is highest on average. The ridge left
// `origin` at time `start` and moves at `slow` to `fast` units per second. A pulse
// slows down on its way, and over a long one the line follows its fast early part:
// it reads about 3 % too much over five tube heights, a tenth over eight. Who
// knows how it should slow down passes `bend`: the share of the time that a share
// of the way takes. Then the line is bent like that, and only its slope is free.
export function fitPulse(sample, { origin, start, from, to, slow, fast, bend = (share) => share }) {
  const lead = Math.abs(from - origin);
  const span = Math.abs(to - from);
  const points = Array.from({ length: 32 }, (_, n) => [(n + 0.5) / 32, bend((n + 0.5) / 32)]);
  const along = (enter, leave) => {
    let sum = 0;
    for (const [way, time] of points) sum += sample(from + (to - from) * way, enter + (leave - enter) * time);
    return sum / points.length;
  };
  // Steps through entry time and slowness, then once more around the best.
  let best = { height: -Infinity };
  const consider = (enter, slowness) => {
    const height = along(enter, enter + span * slowness);
    if (height > best.height) best = { height, enter, slowness };
  };
  const steps = 24;
  const range = 1 / slow - 1 / fast;
  for (let i = 0; i <= steps; i += 1) {
    for (let j = 0; j <= steps; j += 1) {
      consider(start + lead * (1 / fast + (range * i) / steps), 1 / fast + (range * j) / steps);
    }
  }
  const coarse = best;
  for (let i = -6; i <= 6; i += 1) {
    for (let j = -6; j <= 6; j += 1) {
      consider(coarse.enter + (lead * range * i) / steps / 6, coarse.slowness + (range * j) / steps / 6);
    }
  }
  return { speed: 1 / best.slowness, height: best.height };
}

// What the equations for a smooth gas (mass, momentum and energy, no molecules)
// expect of a push into a gas at rest that fills `room`. `piston` gives how far
// the piston has moved at a time, and `speed` is its highest speed. Returns how
// far the front is from the piston's starting place, every `every` seconds until
// it nears the other end. Solved on cells that move with the gas, with artificial
// viscosity to hold the shock. `cooling` is that of the tube; over a long way it
// makes a push weaker and slower.
export function pushFront({ piston, speed, temperature, eta, room, every, cooling = 0 }) {
  const cells = 80;
  const mass = room / cells;
  const wall = Float64Array.from({ length: cells + 1 }, (_, n) => n * mass);
  const flow = new Float64Array(cells + 1); // speeds of the cell walls
  const density = new Float64Array(cells).fill(1); // relative to the gas at rest
  const heat = new Float64Array(cells).fill(temperature);
  const warmth = new Float64Array(cells).fill(temperature); // as remembered, see cool()
  const load = new Float64Array(cells).fill(temperature * compressibility(eta));
  const steps = Math.ceil((every * (soundSpeed(temperature, eta) + 2 * speed) * 5) / mass);
  const dt = every / steps;
  const front = [0];
  for (let time = 0; ;) {
    for (let step = 0; step < steps; step += 1) {
      time += dt;
      flow[0] = (piston(time) - wall[0]) / dt;
      for (let n = 1; n < cells; n += 1) flow[n] += ((load[n - 1] - load[n]) * dt) / mass;
      for (let n = 0; n < cells; n += 1) wall[n] += flow[n] * dt;
      for (let n = 0; n < cells; n += 1) {
        const before = density[n];
        density[n] = mass / (wall[n + 1] - wall[n]);
        heat[n] += load[n] * (1 / before - 1 / density[n]);
        warmth[n] += ((heat[n] - warmth[n]) * dt) / SLICE_MEMORY;
        const kept = 1 + cooling * dt * Math.max(-20, 1 - warmth[n] / temperature);
        heat[n] *= kept;
        warmth[n] *= kept;
        const squeeze = Math.max(0, flow[n] - flow[n + 1]);
        const viscosity = squeeze * (2 * squeeze + 0.5 * Math.sqrt(2 * heat[n]));
        load[n] = density[n] * (heat[n] * compressibility(eta * density[n]) + viscosity);
      }
    }
    // The front is where the density has risen halfway to its highest.
    const half = (1 + Math.max(...density)) / 2;
    let last = cells - 2;
    while (last > 0 && density[last] < half) last -= 1;
    const share = Math.min(1, (density[last] - half) / (density[last] - density[last + 1]));
    const place = (wall[last] + wall[last + 1]) / 2 + (share * (wall[last + 2] - wall[last])) / 2;
    if (!(place < 0.95 * room) || front.length > 100) return front;
    front.push(Math.max(place, front[front.length - 1]));
  }
}

export class GasTube {
  constructor(options = {}) {
    this.length = options.length ?? 3.9; // to the far end at rest
    this.capacity = options.capacity ?? 24000;
    this.size = options.size ?? 1; // wanted width of the discs, over the usual one
    this.thermal = options.thermal ?? 0.393; // rms speed along one axis at rest
    this.seed = (options.seed ?? 1) >>> 0;
    // Collisions a molecule may average per sub-step. A second one within the
    // same sub-step is resolved only approximately, so smaller is more exact.
    this.tolerance = options.tolerance ?? 0.12;
    this.patience = options.patience ?? 12; // most sub-steps in a tick
    this.cooling = options.cooling ?? 0; // per second, toward the rest temperature
    this.colliding = true;
    this.spare = null;
    this.warmth = new Float64Array(0); // remembered temperature of every slice
    this.renewals = 0;

    const capacity = this.capacity;
    const columns = () => Array.from({ length: 5 }, () => new Float64Array(capacity));
    [this.x, this.y, this.vx, this.vy, this.tag] = columns();
    this.sorted = columns();
    this.cellOf = new Int32Array(capacity);
    this.cellAt = new Int32Array(capacity);
    this.cellStart = new Int32Array(0);

    this.count = 0;
    this.pistonX = options.pistonX ?? 0.2;
    this.restX = options.restX ?? this.pistonX; // the density at rest refers to this position
    this.pistonSpeed = 0;
    this.end = "wall";
    this.endX = this.length;
    this.endSpeed = 0;
    this.influx = 0;
    // Round pushers {x, y, vx, vy, radius, growth}, moved by the caller's speeds.
    this.balls = [];

    this.collisions = 0; // totals since the start
    this.impulse = { x: 0, y: 0 }; // given to the gas by walls, piston and balls
    this.endLoad = 0; // the part the far end took, as a measure of pressure
    this.collisionRate = 0; // per second, smoothed
    this.setTarget(options.molecules ?? 5000);
    this.add(this.target);
    this.settled = true;
    this.measure();
  }

  // Small deterministic generator, so a run can be repeated exactly.
  random() {
    this.seed = (this.seed + 0x6d2b79f5) >>> 0;
    let t = Math.imul(this.seed ^ (this.seed >>> 15), 1 | this.seed);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  }

  gauss() {
    if (this.spare !== null) {
      const value = this.spare;
      this.spare = null;
      return value;
    }
    const r = Math.sqrt(-2 * Math.log(1 - this.random()));
    const a = this.random() * Math.PI * 2;
    this.spare = r * Math.sin(a);
    return r * Math.cos(a);
  }

  // ------------------------------------------------------------- population

  // Molecules join or leave over the next steps, spread over the whole tube.
  setTarget(count) {
    const target = Math.min(this.capacity, Math.max(1, Math.round(count)));
    if (target !== this.target) this.settled = false;
    this.target = target;
    this.density = this.target / (this.length - this.restX);
    this.setSize(this.size);
  }

  // The discs grow or shrink at once. Those that overlap then part like any
  // others that touch, so the gas gains no energy from it.
  setSize(size) {
    this.size = size;
    this.diameter = discDiameter(this.density, size);
  }

  // Less than `size` where discs that wide would fill the tube.
  get sizeInUse() {
    return this.diameter / discDiameter(this.density);
  }

  // How many there should be. Behind an open end, with those outside it, as many
  // as the piston leaves room for.
  get expected() {
    return this.end === "open" ? Math.round(this.density * (this.endX - this.pistonX)) : this.target;
  }

  // A gas at rest between `from` and the far end.
  add(count, from = this.pistonX) {
    const r = this.diameter / 2;
    const width = this.endX - from - this.diameter;
    for (let n = 0; n < count && this.count < this.capacity; n += 1) {
      this.put(
        from + r + this.random() * width, r + this.random() * (1 - this.diameter),
        this.thermal * this.gauss(), this.thermal * this.gauss(),
      );
    }
  }

  put(x, y, vx, vy) {
    if (this.count >= this.capacity) return;
    const p = this.count;
    this.x[p] = x;
    this.y[p] = y;
    this.vx[p] = vx;
    this.vy[p] = vy;
    this.tag[p] = 0;
    this.count += 1;
  }

  remove(p) {
    this.count -= 1;
    const last = this.count;
    for (const column of [this.x, this.y, this.vx, this.vy, this.tag]) column[p] = column[last];
  }

  // Through an open end molecules come and go. There the count is left alone
  // once it has reached a new target, unless far too many have gone.
  settleCount() {
    const missing = this.expected - this.count;
    if (missing === 0 || (this.end === "open" && this.settled && missing < this.target * STRAYED)) return;
    const limit = Math.ceil(Math.max(this.count, 60) * 0.1);
    this.settled = Math.abs(missing) <= limit;
    if (missing > 0) this.add(Math.min(missing, limit));
    for (let n = Math.min(-missing, limit); n > 0; n -= 1) this.remove(Math.floor(this.random() * this.count));
  }

  // "wall", "open" (still gas outside) or "plate" (loose, on a spring).
  setEnd(kind) {
    if (kind === this.end) return;
    this.end = kind;
    this.endX = this.length + (kind === "open" ? OPEN_MARGIN : 0);
    this.endSpeed = 0;
    for (let p = this.count - 1; p >= 0; p -= 1) if (this.x[p] > this.endX - this.diameter / 2) this.remove(p);
    if (kind === "open") this.add(Math.round(this.density * OPEN_MARGIN), this.length);
  }

  // --------------------------------------------------------------- stepping

  setColliding(colliding) {
    this.colliding = colliding;
    if (!colliding) this.collisionRate = 0;
  }

  // The piston moves at `pistonSpeed` and the balls at their own speeds
  // throughout the step.
  step(dt) {
    this.settleCount();
    const spread = Math.sqrt(Math.max(this.temperature, 1e-6));
    const perSecond = this.colliding
      ? (spread * Math.sqrt(Math.PI / 2)) / meanFreePath(this.density, this.diameter) : 0;
    const kicked = kickSpeed(this);
    this.fastest = Math.max(6 * spread, Math.min(MAX_SPEED, kicked));
    const substeps = Math.min(this.patience, Math.max(2, Math.ceil((perSecond * dt) / this.tolerance), Math.ceil((kicked * dt) / MAX_FLIGHT)));
    const h = dt / substeps;
    const before = this.collisions;
    for (let n = 0; n < substeps; n += 1) {
      this.sortIntoCells(h);
      if (this.colliding) this.collide(h);
      this.advance(h);
      for (const ball of this.balls) this.pushFrom(ball, h);
      if (this.end === "open") this.exchangeOutside(h);
      if (this.end === "plate") this.swingPlate(h);
    }
    this.substeps = substeps;
    this.collisionRate += ((this.collisions - before) / dt - this.collisionRate) * Math.min(1, dt / 0.4);
    this.measure();
    if (this.cooling > 0 && this.count > 0) {
      if (this.colliding) this.cool(dt);
      else this.renew(dt);
    }
  }

  // Storing the molecules cell by cell keeps neighbours close in memory. Cells
  // are wide enough that partners for the next sub-step are at most one away.
  sortIntoCells(h) {
    const crowd = Math.sqrt((this.length + PLATE_TRAVEL) / Math.max(1, this.count));
    const cell = Math.max(this.diameter + this.fastest * h, 0.6 * crowd);
    const inverse = 1 / cell;
    // One spare cell on every side saves the pair search its edge cases.
    const stride = Math.ceil((this.length + PLATE_TRAVEL) * inverse) + 3;
    const rows = Math.ceil(inverse) + 2;
    const cells = stride * rows;
    if (this.cellStart.length < cells + 1) this.cellStart = new Int32Array(Math.ceil(cells * 1.3) + 1);
    this.stride = stride;
    const { cellOf, cellAt, cellStart, count } = this;
    const from = [this.x, this.y, this.vx, this.vy, this.tag];
    const [x, y, vx, vy, tag] = from;
    const [tx, ty, tvx, tvy, ttag] = this.sorted;
    cellStart.fill(0, 0, cells + 1);
    for (let p = 0; p < count; p += 1) {
      const c = ((y[p] * inverse) | 0) * stride + ((x[p] * inverse) | 0) + 1;
      cellOf[p] = c;
      cellStart[c] += 1;
    }
    let sum = 0;
    for (let c = 0; c <= cells; c += 1) {
      sum += cellStart[c];
      cellStart[c] = sum;
    }
    for (let p = count - 1; p >= 0; p -= 1) {
      const c = cellOf[p];
      const at = cellStart[c] - 1;
      cellStart[c] = at;
      cellAt[at] = c;
      tx[at] = x[p];
      ty[at] = y[p];
      tvx[at] = vx[p];
      tvy[at] = vy[p];
      ttag[at] = tag[p];
    }
    [this.x, this.y, this.vx, this.vy, this.tag] = this.sorted;
    this.sorted = from;
  }

  // Finds every pair that touches within the next h seconds and swaps their
  // speeds along the line between the centres, which is the exact outcome for
  // equal elastic discs. The change happens at the moment of contact: positions
  // are moved back by as much as if the new velocity had applied all along.
  collide(h) {
    const { x, y, vx, vy, cellAt, cellStart, stride, count } = this;
    const d2 = this.diameter * this.diameter;
    const inverse = 1 / this.diameter;
    const twice = 2 * h;
    let hits = 0;
    for (let p = 0; p < count; p += 1) {
      const c = cellAt[p];
      let px = x[p];
      let py = y[p];
      let pu = vx[p];
      let pv = vy[p];
      let q = p + 1;
      let stop = cellStart[c + 2];
      for (let range = 0; range < 2; range += 1) {
        for (; q < stop; q += 1) {
          const dx = x[q] - px;
          const dy = y[q] - py;
          const du = vx[q] - pu;
          const dv = vy[q] - pv;
          const gap = dx * dx + dy * dy - d2;
          const closing = -(dx * du + dy * dv);
          // Too far to close the gap in time: true for nearly every pair.
          if (gap >= twice * closing) continue;
          if (closing <= 0) continue;
          let t = 0;
          let scale = inverse;
          if (gap > 0) {
            const root = closing * closing - (du * du + dv * dv) * gap;
            if (root < 0) continue;
            t = gap / (Math.sqrt(root) + closing);
            if (t >= h) continue;
          } else {
            // Already overlapping, e.g. just inserted: they part at once.
            scale = 1 / Math.sqrt(gap + d2 + 1e-30);
          }
          const nx = (dx + du * t) * scale;
          const ny = (dy + dv * t) * scale;
          const swap = du * nx + dv * ny;
          const ix = swap * nx;
          const iy = swap * ny;
          pu += ix;
          pv += iy;
          px -= ix * t;
          py -= iy * t;
          vx[q] -= ix;
          vy[q] -= iy;
          x[q] += ix * t;
          y[q] += iy * t;
          hits += 1;
        }
        q = cellStart[c + stride - 1];
        stop = cellStart[c + stride + 2];
      }
      x[p] = px;
      y[p] = py;
      vx[p] = pu;
      vy[p] = pv;
    }
    this.collisions += hits;
  }

  // Straight flight, then mirror images at the walls. For a wall moving at a
  // constant speed the mirrored position is exactly where the bounce ends.
  advance(h) {
    const { x, y, vx, vy, tag, impulse } = this;
    const r = this.diameter / 2;
    const speed = this.pistonSpeed;
    this.pistonX += speed * h;
    const left = this.pistonX + r;
    const solid = this.end !== "open";
    const mass = this.end === "plate" ? Math.max(4, PLATE_MASS * this.target) : Infinity;
    const share = mass === Infinity ? 1 : mass / (1 + mass);
    if (this.end === "plate") this.endX += this.endSpeed * h;
    const right = this.endX - r;
    const top = 1 - r;
    let load = 0;
    // Only a piston that is really shoving marks what it hits.
    const marks = speed > 0.12 * this.thermal;
    for (let p = 0; p < this.count; p += 1) {
      let px = x[p] + vx[p] * h;
      let py = y[p] + vy[p] * h;
      if (px < left) {
        px = 2 * left - px;
        if (vx[p] < speed) {
          const after = Math.min(MAX_SPEED, 2 * speed - vx[p]);
          impulse.x += after - vx[p];
          vx[p] = after;
        }
        if (marks) tag[p] = 1;
      } else if (solid && px > right) {
        px = 2 * right - px;
        const closing = vx[p] - this.endSpeed;
        if (closing > 0) {
          // The plate has a finite mass and takes its part of the momentum.
          const kick = 2 * closing * share;
          vx[p] -= kick;
          impulse.x -= kick;
          load += kick;
          this.endSpeed += kick / mass;
        }
      }
      if (py < r) {
        py = 2 * r - py;
        if (vy[p] < 0) {
          impulse.y -= 2 * vy[p];
          vy[p] = -vy[p];
        }
      } else if (py > top) {
        py = 2 * top - py;
        if (vy[p] > 0) {
          impulse.y -= 2 * vy[p];
          vy[p] = -vy[p];
        }
      }
      // Squeezed from two sides a molecule stays inside whatever happens.
      x[p] = solid && px > right ? right : px < left ? left : px;
      y[p] = py < r ? r : py > top ? top : py;
    }
    this.endLoad += load;
  }

  // A ball is a round wall: molecules bounce off its moving, growing surface.
  pushFrom(ball, h) {
    const { x, y, vx, vy, tag, impulse } = this;
    const half = this.diameter / 2;
    ball.x += ball.vx * h;
    ball.y += ball.vy * h;
    ball.radius += ball.growth * h;
    const reach = ball.radius + half;
    const marks = Math.max(ball.growth, Math.hypot(ball.vx, ball.vy)) > 0.12 * this.thermal;
    for (let p = 0; p < this.count; p += 1) {
      const dx = x[p] - ball.x;
      const dy = y[p] - ball.y;
      const r2 = dx * dx + dy * dy;
      if (r2 >= reach * reach) continue;
      const r = Math.sqrt(r2) + 1e-9;
      const nx = dx / r;
      const ny = dy / r;
      const closing = ball.growth + (ball.vx - vx[p]) * nx + (ball.vy - vy[p]) * ny;
      if (closing > 0) {
        let ax = vx[p] + 2 * closing * nx;
        let ay = vy[p] + 2 * closing * ny;
        const speed = Math.hypot(ax, ay);
        if (speed > MAX_SPEED) {
          ax *= MAX_SPEED / speed;
          ay *= MAX_SPEED / speed;
        }
        impulse.x += ax - vx[p];
        impulse.y += ay - vy[p];
        vx[p] = ax;
        vy[p] = ay;
      }
      if (marks) tag[p] = 1;
      const out = Math.min(2 * reach - r, reach + this.diameter);
      x[p] = Math.min(this.endX - half, Math.max(this.pistonX + half, ball.x + nx * out));
      y[p] = Math.min(1 - half, Math.max(half, ball.y + ny * out));
    }
  }

  // The world beyond an open end is still gas at the rest density: what flies
  // out is gone, and as many come in as a gas at rest would send. Fast ones
  // cross a line more often, hence the square root for the normal speed. The
  // missing neighbours outside would have pushed back too; raising the inflow
  // by the same share as the pressure makes up for it.
  exchangeOutside(h) {
    for (let p = this.count - 1; p >= 0; p -= 1) if (this.x[p] > this.endX) this.remove(p);
    this.influx += ((this.density * this.thermal) / Math.sqrt(2 * Math.PI)) * this.stiffness * h;
    for (; this.influx >= 1; this.influx -= 1) {
      const vx = -this.thermal * Math.sqrt(-2 * Math.log(1 - this.random()));
      const r = this.diameter / 2;
      this.put(this.endX + vx * h * this.random(), r + this.random() * (1 - this.diameter), vx, this.thermal * this.gauss());
    }
  }

  // Preloaded against the gas pressure, so at rest the plate sits at the end.
  swingPlate(h) {
    const mass = Math.max(4, PLATE_MASS * this.target);
    const load = this.density * this.thermal ** 2 * this.stiffness;
    const offset = this.endX - this.length;
    this.endSpeed -= (load / mass + PLATE_RATE * PLATE_RATE * offset) * h;
    if (Math.abs(offset) > PLATE_TRAVEL && offset * this.endSpeed > 0) this.endSpeed *= -0.5;
  }

  // --------------------------------------------------------------- measures

  measure() {
    let sum = 0;
    for (let p = 0; p < this.count; p += 1) sum += this.vx[p] * this.vx[p] + this.vy[p] * this.vy[p];
    this.energy = sum / 2;
    this.temperature = this.count > 0 ? this.energy / this.count : this.thermal ** 2;
  }

  // Steers each stretch of the tube toward the rest temperature by slowing (or
  // quickening) its molecules by a tiny fraction. Only their speeds relative to
  // the stretch change, so no wave loses its momentum. A small excess of
  // temperature fades at the rate `cooling`, a large one faster.
  cool(dt) {
    const wanted = Math.round((this.length - this.restX) / SLICE_LENGTH);
    const slices = Math.max(1, Math.min(wanted, Math.floor(this.count / SLICE_CROWD)));
    if (this.warmth.length !== slices) this.warmth = new Float64Array(slices).fill(-1); // not known yet
    const { x, vx, vy, warmth, count } = this;
    const [number, sumX, sumY, square] = Array.from({ length: 4 }, () => new Float64Array(slices));
    const start = this.pistonX;
    const inverse = slices / (this.endX - start);
    const sliceOf = (p) => Math.max(0, Math.min(slices - 1, ((x[p] - start) * inverse) | 0));
    for (let p = 0; p < count; p += 1) {
      const n = sliceOf(p);
      number[n] += 1;
      sumX[n] += vx[p];
      sumY[n] += vy[p];
      square[n] += vx[p] * vx[p] + vy[p] * vy[p];
    }
    const factor = new Float64Array(slices).fill(1);
    for (let n = 0; n < slices; n += 1) {
      if (number[n] < 2) continue;
      sumX[n] /= number[n];
      sumY[n] /= number[n];
      const heat = (square[n] / number[n] - sumX[n] ** 2 - sumY[n] ** 2) / 2;
      warmth[n] = warmth[n] < 0 ? heat : warmth[n] + (heat - warmth[n]) * Math.min(1, dt / SLICE_MEMORY);
      factor[n] += 0.5 * this.cooling * dt * Math.max(-20, 1 - warmth[n] / this.thermal ** 2);
      // Remembered heat that is gone would go on cooling, far below the rest.
      warmth[n] *= factor[n] ** 2;
    }
    for (let p = 0; p < count; p += 1) {
      const n = sliceOf(p);
      vx[p] = sumX[n] + (vx[p] - sumX[n]) * factor[n];
      vy[p] = sumY[n] + (vy[p] - sumY[n]) * factor[n];
    }
  }

  // Without collisions nothing would spread the heat of the piston from one
  // direction to the other. There, now and then, a molecule gets a fresh random
  // speed instead, and starts over as one that was never hit.
  renew(dt) {
    this.renewals += this.count * this.cooling * dt;
    for (; this.renewals >= 1; this.renewals -= 1) {
      const p = Math.floor(this.random() * this.count);
      this.vx[p] = this.thermal * this.gauss();
      this.vy[p] = this.thermal * this.gauss();
      this.tag[p] = 0;
    }
  }

  // Counts per slice of the tube, for all molecules and for the marked ones.
  countAlong(all, marked, binWidth) {
    all.fill(0);
    marked.fill(0);
    const last = all.length - 1;
    const inverse = 1 / binWidth;
    for (let p = 0; p < this.count; p += 1) {
      const bin = Math.min(last, (this.x[p] * inverse) | 0);
      all[bin] += 1;
      marked[bin] += this.tag[p];
    }
  }

  get packing() {
    return packing(this.density, this.diameter);
  }

  // Pressure over that of molecules that pass through each other.
  get stiffness() {
    return this.colliding ? compressibility(this.packing) : 1;
  }

  get theorySpeed() {
    return soundSpeed(this.temperature, this.packing);
  }

  // Mean flight between collisions as counted, not as predicted.
  get freePath() {
    if (this.collisionRate <= 0) return Infinity;
    return (this.count * Math.sqrt((Math.PI / 2) * this.temperature)) / (2 * this.collisionRate);
  }
}
