// CPU liquid for the splash tank: a hybrid particle/grid (PIC/FLIP) solver.
// Particles carry the liquid, so splashes and volume are exact in count; a
// staggered grid makes the motion incompressible. The file and global keep
// their historical names (PbdLiquid) because the page loads them as a script.
//
// Units: lengths are arbitrary domain units with y up, time is in seconds.
// Masses are measured in "one grid cell of liquid", so body densities are
// relative to the liquid.
(function (root, factory) {
  const PbdLiquid = factory();
  if (typeof module !== "undefined" && module.exports) {
    module.exports = PbdLiquid;
  }
  root.PbdLiquid = PbdLiquid;
})(typeof globalThis !== "undefined" ? globalThis : this, function () {
  "use strict";

  const PER_CELL = 4; // particles per full cell
  const MIN_GAP = 0.47; // closest allowed particle spacing, in cells
  const MAX_SPEED = 7;

  const clamp = (value, min, max) => (value < min ? min : value > max ? max : value);

  // Signed distances (negative inside) for the shapes solids are made of.
  function capsuleDistance(x, y, ax, ay, bx, by, radius) {
    const ex = bx - ax;
    const ey = by - ay;
    const t = clamp(((x - ax) * ex + (y - ay) * ey) / (ex * ex + ey * ey + 1e-12), 0, 1);
    return Math.hypot(x - ax - ex * t, y - ay - ey * t) - radius;
  }

  // The busiest loop of the solver, on its own so the compiler can keep all of
  // it in registers: cells whose four faces are open.
  function sweepFree(cells, count, stride, u, v, target, pressure, gain) {
    for (let n = 0; n < count; n += 1) {
      const k = cells[n];
      const l = u[k];
      const r = u[k + 1];
      const b = v[k];
      const t = v[k + stride];
      const push = (target[k] - (r - l + t - b)) * gain;
      pressure[k] += push;
      u[k] = l - push;
      u[k + 1] = r + push;
      v[k] = b - push;
      v[k + stride] = t + push;
    }
  }

  class PbdLiquid {
    constructor(options = {}) {
      this.width = options.width ?? 1;
      this.height = options.height ?? 1;
      this.maxParticles = options.maxParticles ?? 9000;
      // The width is a whole number of cells; the top wall may sit up to one
      // cell above the requested height.
      this.nx = Math.max(8, Math.round(this.width / (options.cell ?? 0.0125)));
      this.cell = this.width / this.nx;
      this.ny = Math.max(8, Math.ceil(this.height / this.cell - 1e-6));
      this.stride = this.nx + 1;

      this.gravityX = options.gravityX ?? 0;
      this.gravityY = options.gravityY ?? -5;
      this.viscosity = options.viscosity ?? 0; // kinematic, domain units^2/s
      this.flip = options.flip ?? 0.97; // per 1/120 s; 1 = keeps every ripple
      this.keep = this.flip;
      this.fastest = 0;
      this.iterations = options.iterations ?? 30;
      this.substeps = options.substeps ?? 2;
      this.foamDecay = options.foamDecay ?? 1.1; // seconds
      this.seed = (options.seed ?? 1) >>> 0;

      const count = this.maxParticles;
      this.count = 0;
      this.x = new Float32Array(count);
      this.y = new Float32Array(count);
      this.vx = new Float32Array(count);
      this.vy = new Float32Array(count);
      this.foam = new Float32Array(count);

      const size = this.stride * (this.ny + 1);
      this.u = new Float64Array(size);
      this.v = new Float64Array(size);
      this.du = new Float64Array(size);
      this.dv = new Float64Array(size);
      this.mu = new Float64Array(size);
      this.mv = new Float64Array(size);
      this.density = new Float64Array(size);
      this.pressure = new Float64Array(size);
      this.target = new Float64Array(size);
      this.wet = new Uint8Array(size);
      // Open fraction of each face: fixed walls, then with moving bodies.
      this.fixedU = new Float64Array(size);
      this.fixedV = new Float64Array(size);
      this.openU = new Float64Array(size);
      this.openV = new Float64Array(size);
      this.skin = new Uint8Array(size); // liquid cells that touch air
      this.nearSolid = new Uint8Array(size); // 1 fixed geometry, 2 moving body
      this.distance = new Float32Array(size); // fixed geometry, at cell corners

      this.freeCells = new Int32Array(size);
      this.cutCells = new Int32Array(size);
      this.boundCells = new Int32Array(size);
      this.firstLink = new Int32Array(size).fill(-1);
      this.links = 0;
      this.linkNext = new Int32Array(4096);
      this.linkBody = new Int32Array(4096);
      this.linkX = new Float32Array(4096);
      this.linkY = new Float32Array(4096);
      this.linkTurn = new Float32Array(4096);
      this.linkGain = new Float64Array(size); // relaxation over total weight, per bound cell
      this.motion = new Float64Array(96); // vx, vy, spin of every body
      this.yield = new Float64Array(96); // how much each of those gives way
      this.bodyU = new Float32Array(size);
      this.bodyV = new Float32Array(size);

      this.gap = MIN_GAP * this.cell;
      this.binsX = Math.ceil(this.width / this.gap) + 1;
      this.binsY = Math.ceil((this.ny * this.cell) / this.gap) + 1;
      this.binStart = new Int32Array(this.binsX * this.binsY + 1);
      this.binOf = new Int32Array(count);
      this.spare = Array.from({ length: 5 }, () => new Float32Array(count));

      this.bodies = [];
      this.pulses = [];
      this.hands = [];
      this.solidFaces = [];
      this.setSolids([]);
    }

    random() {
      this.seed = (Math.imul(this.seed, 1664525) + 1013904223) >>> 0;
      return this.seed / 4294967296;
    }

    addParticle(x, y, vx = 0, vy = 0, foam = 0) {
      if (this.count >= this.maxParticles) return false;
      const index = this.count;
      this.count += 1;
      this.x[index] = x;
      this.y[index] = y;
      this.vx[index] = vx;
      this.vy[index] = vy;
      this.foam[index] = foam;
      return true;
    }

    // Fills every point where inside(x, y) holds, at rest density.
    fill(inside, velocity = null) {
      const spacing = this.cell / Math.sqrt(PER_CELL);
      const top = this.ny * this.cell;
      let added = 0;
      for (let y = spacing / 2; y < top; y += spacing) {
        for (let x = spacing / 2; x < this.width; x += spacing) {
          const px = x + (this.random() - 0.5) * spacing * 0.5;
          const py = y + (this.random() - 0.5) * spacing * 0.5;
          if (!inside(px, py) || this.solidDistance(px, py) < spacing * 0.5) continue;
          const start = velocity ? velocity(px, py) : null;
          if (!this.addParticle(px, py, start ? start[0] : 0, start ? start[1] : 0)) return added;
          added += 1;
        }
      }
      return added;
    }

    clear() {
      this.count = 0;
      this.pressure.fill(0);
      this.pulses.length = 0;
    }

    // ---------------------------------------------------------------- solids

    // Fixed geometry: capsules { ax, ay, bx, by, radius }.
    setSolids(solids) {
      this.solids = solids;
      const { nx, ny, stride, cell, fixedU, fixedV, distance } = this;
      const cover = (x, y) => clamp(0.5 - this.solidDistance(x, y) / cell, 0, 1);
      for (let j = 0; j <= ny; j += 1) {
        for (let i = 0; i <= nx; i += 1) {
          const k = j * stride + i;
          distance[k] = this.solidDistance(i * cell, j * cell);
          fixedU[k] = i === 0 || i === nx || j === ny ? 0 : 1 - cover(i * cell, (j + 0.5) * cell);
          fixedV[k] = j === 0 || j === ny || i === nx ? 0 : 1 - cover((i + 0.5) * cell, j * cell);
        }
      }
      for (let j = 0; j < ny; j += 1) {
        for (let i = 0; i < nx; i += 1) {
          const near = this.solidDistance((i + 0.5) * cell, (j + 0.5) * cell) < cell * 1.6;
          this.nearSolid[j * stride + i] = near ? 1 : 0;
        }
      }
      this.solidFaces = [this.buriedFaces(fixedU, true), this.buriedFaces(fixedV, false)];
    }

    solidDistance(x, y) {
      let nearest = 1e3;
      for (const s of this.solids) {
        const d = capsuleDistance(x, y, s.ax, s.ay, s.bx, s.by, s.radius);
        if (d < nearest) nearest = d;
      }
      return nearest;
    }

    // Faces inside fixed geometry that touch open ones, with their open
    // neighbours. They copy the flow beside them so liquid slides along a
    // ledge instead of sticking to it.
    buriedFaces(open, vertical) {
      const { nx, ny, stride } = this;
      const list = [];
      const lastI = nx - 1;
      const lastJ = ny - 1;
      for (let j = vertical ? 0 : 1; j <= lastJ; j += 1) {
        for (let i = vertical ? 1 : 0; i <= lastI; i += 1) {
          const k = j * stride + i;
          if (open[k] > 0) continue;
          const near = [];
          if (i > 0 && open[k - 1] > 0) near.push(k - 1);
          if (i < lastI && open[k + 1] > 0) near.push(k + 1);
          if (j > 0 && open[k - stride] > 0) near.push(k - stride);
          if (j < lastJ && open[k + stride] > 0) near.push(k + stride);
          if (near.length) list.push(k, near[0], near[1 % near.length], near[2 % near.length], near[3 % near.length]);
        }
      }
      return Int32Array.from(list);
    }

    // ---------------------------------------------------------------- bodies
    // kind "round": a free disc. kind "wheel": eight paddles on a fixed axle.
  
    addBody(options) {
      const body = {
        kind: "round", x: 0, y: 0, angle: 0, vx: 0, vy: 0, spin: 0, radius: 0.05, density: 0.4,
        keel: 0, restitution: 0.35, thickness: 0.012, hub: 0.03, brake: 0, held: null,
        ...options,
      };
      this.bodies.push(body);
      return body;
    }

    bodyDistance(body, x, y) {
      const dx = x - body.x;
      const dy = y - body.y;
      const r = Math.sqrt(dx * dx + dy * dy);
      if (body.kind === "round") return r - body.radius;
      // Turn with the wheel, then fold by its eightfold symmetry onto one
      // paddle. This runs for every nearby particle, so it avoids trig calls.
      if (body.turned !== body.angle) {
        body.turned = body.angle;
        body.cos = Math.cos(body.angle);
        body.sin = Math.sin(body.angle);
      }
      let a = Math.abs(body.cos * dx + body.sin * dy);
      let b = Math.abs(body.cos * dy - body.sin * dx);
      if (b > a) { const swap = a; a = b; b = swap; }
      const diagonal = (a - b) * Math.SQRT1_2;
      const across = b < diagonal ? b : diagonal;
      const along = b < diagonal ? a : (a + b) * Math.SQRT1_2;
      const end = body.radius - body.thickness;
      const past = along > end ? along - end : 0;
      return Math.min(r - body.hub, Math.sqrt(past * past + across * across) - body.thickness);
    }

    // Share of a grid face at (x, y) covered by the body.
    coverage(body, x, y) {
      const dx = x - body.x;
      const dy = y - body.y;
      const reach = body.radius + this.cell * 0.5;
      if (dx * dx + dy * dy > reach * reach) return 0;
      return clamp(0.5 - this.bodyDistance(body, x, y) / this.cell, 0, 1);
    }

    prepareBodies() {
      const { stride, cell, openU, openV, bodyU, bodyV, nearSolid, firstLink } = this;
      openU.set(this.fixedU);
      openV.set(this.fixedV);
      for (let n = 0; n < this.linkedCells?.length; n += 1) firstLink[this.linkedCells[n]] = -1;
      this.linkedCells = [];
      this.links = 0;
      for (let k = 0; k < nearSolid.length; k += 1) nearSolid[k] &= 1;

      this.bodies.forEach((body, index) => {
        const area = Math.PI * body.radius * body.radius;
        const mass = Math.max(1e-3, (body.density * area) / (cell * cell));
        body.inverseMass = body.kind === "round" ? 1 / mass : 0;
        body.inverseTurn = 1 / (0.5 * mass * body.radius * body.radius);
        // Particles in cells the body can reach this step are checked against it.
        const travel = (Math.hypot(body.vx, body.vy) + Math.abs(body.spin) * body.radius) * 0.017;
        // A light float is also thrown about by the pressure within the step.
        const near = cell * (body.kind === "round" ? 2.5 : 1.5) + travel;
        const reach = body.radius + near;
        const i0 = clamp(Math.floor((body.x - reach) / cell), 0, this.nx - 1);
        const i1 = clamp(Math.ceil((body.x + reach) / cell), 0, this.nx - 1);
        const j0 = clamp(Math.floor((body.y - reach) / cell), 0, this.ny - 1);
        const j1 = clamp(Math.ceil((body.y + reach) / cell), 0, this.ny - 1);
        const span = i1 - i0 + 2;
        const faces = span * (j1 - j0 + 2);
        if (!body.coverU || body.coverU.length < faces) {
          body.coverU = new Float32Array(faces + span * 2 + 8);
          body.coverV = new Float32Array(faces + span * 2 + 8);
        }
        body.box = [i0, i1, j0, j1, span];
        for (let j = j0; j <= j1 + 1; j += 1) {
          for (let i = i0; i <= i1 + 1; i += 1) {
            const k = j * stride + i;
            const apart = this.bodyDistance(body, (i + 0.5) * cell, (j + 0.5) * cell);
            // A face is half a cell from the centre, so further off none is covered.
            const touching = apart < cell * 1.01;
            const su = touching ? Math.min(openU[k], this.coverage(body, i * cell, (j + 0.5) * cell)) : 0;
            const sv = touching ? Math.min(openV[k], this.coverage(body, (i + 0.5) * cell, j * cell)) : 0;
            bodyU[k] = su;
            bodyV[k] = sv;
            const at = (j - j0) * span + i - i0;
            body.coverU[at] = su;
            body.coverV[at] = sv;
            openU[k] -= su;
            openV[k] -= sv;
            if (apart < near) nearSolid[k] |= 2;
          }
        }
        for (let j = j0; j <= j1; j += 1) {
          for (let i = i0; i <= i1; i += 1) {
            const k = j * stride + i;
            const jx = bodyU[k + 1] - bodyU[k];
            const jy = bodyV[k + stride] - bodyV[k];
            if ((jx === 0 && jy === 0) || this.links >= this.linkNext.length) continue;
            const link = this.links;
            this.links += 1;
            if (firstLink[k] < 0) this.linkedCells.push(k);
            this.linkNext[link] = firstLink[k];
            firstLink[k] = link;
            this.linkBody[link] = index * 3;
            this.linkX[link] = jx;
            this.linkY[link] = jy;
            this.linkTurn[link] = jy * ((i + 0.5) * cell - body.x) - jx * ((j + 0.5) * cell - body.y);
          }
        }
      });
    }

    driveBodies(dt) {
      for (const body of this.bodies) {
        if (body.kind === "round") {
          body.vx += this.gravityX * dt;
          body.vy += this.gravityY * dt;
          if (body.keel) {
            // Centre of mass sits below the middle of the hull.
            const lever = body.keel * body.radius;
            const ox = lever * Math.sin(body.angle);
            const oy = -lever * Math.cos(body.angle);
            body.spin += ((ox * this.gravityY - oy * this.gravityX) / (0.5 * body.radius * body.radius)) * dt;
            body.spin *= Math.exp(-2.5 * dt);
          }
          if (body.held) {
            // A critically damped spring, so a grabbed body follows the hand
            // and keeps the hand's speed when it is let go.
            const stiffness = 900;
            const damping = 60;
            const gain = 1 / (1 + damping * dt + stiffness * dt * dt);
            body.vx = (body.vx + (stiffness * (body.held.x - body.x) + damping * body.held.vx) * dt) * gain;
            body.vy = (body.vy + (stiffness * (body.held.y - body.y) + damping * body.held.vy) * dt) * gain;
          }
          const speed = Math.hypot(body.vx, body.vy);
          if (speed > MAX_SPEED * 0.7) {
            body.vx *= (MAX_SPEED * 0.7) / speed;
            body.vy *= (MAX_SPEED * 0.7) / speed;
          }
        } else if (body.kind === "wheel") {
          body.spin *= Math.exp(-body.brake * dt);
          if (body.held) {
            const rx = body.held.x - body.x;
            const ry = body.held.y - body.y;
            const wanted = (rx * body.held.vy - ry * body.held.vx) / Math.max(rx * rx + ry * ry, body.radius * body.radius * 0.1);
            body.spin += (clamp(wanted, -14, 14) - body.spin) * Math.min(1, 14 * dt);
          }
          body.spin = clamp(body.spin, -16, 16);
        }
      }
    }

    moveBodies(dt) {
      const { cell, stride, u, v, wet, width } = this;
      const top = this.ny * cell;
      const bodies = this.bodies;
      for (const body of bodies) {
        if (body.kind === "round") {
          // Skin drag: pull the body toward the liquid passing its rim.
          let hits = 0;
          let sumX = 0;
          let sumY = 0;
          let sumTurn = 0;
          for (let n = 0; n < 8; n += 1) {
            const cx = Math.cos((n * Math.PI) / 4);
            const cy = Math.sin((n * Math.PI) / 4);
            const i = Math.floor((body.x + cx * (body.radius + cell)) / cell);
            const j = Math.floor((body.y + cy * (body.radius + cell)) / cell);
            if (i < 0 || j < 0 || i >= this.nx || j >= this.ny) continue;
            const k = j * stride + i;
            if (!wet[k]) continue;
            const fu = (u[k] + u[k + 1]) * 0.5;
            const fv = (v[k] + v[k + stride]) * 0.5;
            hits += 1;
            sumX += fu;
            sumY += fv;
            sumTurn += (cx * fv - cy * fu) / body.radius;
          }
          if (hits) {
            const share = hits / 8;
            const grip = 1 - Math.exp(-share * (0.5 + this.viscosity * 180) * dt / Math.max(0.2, body.density));
            const turn = 1 - Math.exp(-share * (2 + this.viscosity * 180) * dt);
            body.vx += (sumX / hits - body.vx) * grip;
            body.vy += (sumY / hits - body.vy) * grip;
            body.spin += (sumTurn / hits - body.spin) * turn;
          }
          body.x += body.vx * dt;
          body.y += body.vy * dt;
        }
        body.angle += body.spin * dt;
      }

      // Contacts between bodies, then with the walls so nothing ends outside.
      for (let a = 0; a < bodies.length; a += 1) {
        const p = bodies[a];
        for (let b = a + 1; b < bodies.length; b += 1) {
          const q = bodies[b];
          const dx = q.x - p.x;
          const dy = q.y - p.y;
          const reach = p.radius + q.radius;
          const d = Math.hypot(dx, dy);
          if (d >= reach) continue;
          const nx = d > 1e-6 ? dx / d : 0;
          const ny = d > 1e-6 ? dy / d : 1;
          const total = p.inverseMass + q.inverseMass;
          if (!(total > 0)) continue;
          const overlap = (reach - d) / total;
          p.x -= nx * overlap * p.inverseMass;
          p.y -= ny * overlap * p.inverseMass;
          q.x += nx * overlap * q.inverseMass;
          q.y += ny * overlap * q.inverseMass;
          const closing = (q.vx - p.vx) * nx + (q.vy - p.vy) * ny;
          if (closing < 0) {
            const push = (-(1 + Math.min(p.restitution, q.restitution)) * closing) / total;
            p.vx -= nx * push * p.inverseMass;
            p.vy -= ny * push * p.inverseMass;
            q.vx += nx * push * q.inverseMass;
            q.vy += ny * push * q.inverseMass;
          }
        }
      }
      for (const body of bodies) {
        if (body.kind !== "round") continue;
        const r = body.radius;
        for (const s of this.solids) {
          const ex = s.bx - s.ax;
          const ey = s.by - s.ay;
          const t = clamp(((body.x - s.ax) * ex + (body.y - s.ay) * ey) / (ex * ex + ey * ey + 1e-12), 0, 1);
          const dx = body.x - s.ax - ex * t;
          const dy = body.y - s.ay - ey * t;
          const d = Math.hypot(dx, dy);
          if (d < r + s.radius && d > 1e-6) this.bounce(body, dx / d, dy / d, r + s.radius - d);
        }
        // Light bodies stop short of the walls: without room for liquid
        // behind them there is no pressure to push them off again.
        const reach = r + (body.density < 1 ? cell * 0.8 : 0);
        if (body.x < reach) this.bounce(body, 1, 0, reach - body.x);
        if (body.x > width - reach) this.bounce(body, -1, 0, body.x - width + reach);
        if (body.y < reach) this.bounce(body, 0, 1, reach - body.y);
        if (body.y > top - reach) this.bounce(body, 0, -1, body.y - top + reach);
      }
    }

    bounce(body, nx, ny, depth) {
      body.x += nx * depth;
      body.y += ny * depth;
      const into = body.vx * nx + body.vy * ny;
      if (into >= 0) return;
      const rebound = into < -0.25 ? 1 + body.restitution : 1;
      body.vx -= rebound * into * nx;
      body.vy -= rebound * into * ny;
      // Rolling contact: share the sliding speed with the spin.
      const slide = body.vx * -ny + body.vy * nx;
      const mismatch = slide + body.spin * body.radius;
      body.spin -= (mismatch / body.radius) * 0.15;
    }

    // ----------------------------------------------------------- interaction

    // hand: { x, y, vx, vy, radius, strength }. Liquid inside follows it.
    applyHands(dt) {
      const { x, y, vx, vy, count, gravityX, gravityY } = this;
      for (const hand of this.hands) {
        const r2 = hand.radius * hand.radius;
        const follow = 32 * hand.strength * dt;
        const gather = 5 * hand.strength;
        for (let p = 0; p < count; p += 1) {
          const dx = hand.x - x[p];
          if (dx > hand.radius || dx < -hand.radius) continue;
          const dy = hand.y - y[p];
          const d2 = dx * dx + dy * dy;
          if (d2 > r2) continue;
          const near = 1 - d2 / r2;
          const share = Math.min(0.9, follow * near);
          // The same share of gravity is carried by the hand.
          vx[p] += (hand.vx + dx * gather - vx[p]) * share - gravityX * dt * Math.min(1, near * 2);
          vy[p] += (hand.vy + dy * gather - vy[p]) * share - gravityY * dt * Math.min(1, near * 2);
        }
      }
    }

    // A pocket of gas expanding for a moment: pushes liquid out in all
    // directions and leaves a cavity that collapses again.
    blast(x, y, radius, strength, duration = 0.07) {
      this.pulses.push({ x, y, radius, strength, left: duration });
      const { cell } = this;
      for (let p = 0; p < this.count; p += 1) {
        const dx = this.x[p] - x;
        const dy = this.y[p] - y;
        const d = Math.hypot(dx, dy);
        if (d > radius * 2) continue;
        const kick = strength * (1 - d / (radius * 2));
        this.vx[p] += (dx / (d + cell)) * kick;
        this.vy[p] += (dy / (d + cell)) * kick;
        this.foam[p] = Math.max(this.foam[p], 1 - d / (radius * 2));
      }
    }

    isLiquid(x, y) {
      const i = clamp(Math.floor(x / this.cell), 0, this.nx - 1);
      const j = clamp(Math.floor(y / this.cell), 0, this.ny - 1);
      return this.density[j * this.stride + i] > PER_CELL * 0.5;
    }

    // Moves particles picked evenly out of the bulk into a falling blob, so
    // the amount of liquid never changes. `ragged` (0 to 1) gives it an uneven
    // outline, a few loose drops and a gentle stretch; 0 is a plain disc.
    gatherBlob(x, y, radius, vx = 0, vy = 0, ragged = 0) {
      const spacing = this.cell / Math.sqrt(PER_CELL);
      const spots = [];
      const phases = [1, 2, 3].map(() => (ragged ? this.random() * Math.PI * 2 : 0));
      const outline = (a) => radius * (1 + ragged * (0.20 * Math.sin(2 * a + phases[0]) + 0.13 * Math.sin(3 * a + phases[1]) + 0.07 * Math.sin(5 * a + phases[2])));
      const drops = [];
      for (let n = 0; n < Math.round(ragged * 3); n += 1) {
        const a = phases[2] + n * 2.4 + this.random();
        const far = radius * (1.4 + 0.45 * n);
        drops.push([x + Math.cos(a) * far, y + Math.sin(a) * far, radius * (0.32 - 0.08 * n)]);
      }
      const reach = radius * (1 + ragged * 1.5);
      for (let py = y - reach; py <= y + reach; py += spacing) {
        for (let px = x - reach; px <= x + reach; px += spacing) {
          const dx = px - x;
          const dy = py - y;
          if (Math.hypot(dx, dy) > outline(Math.atan2(dy, dx)) && !drops.some((d) => Math.hypot(px - d[0], py - d[1]) < d[2])) continue;
          if (px < spacing || px > this.width - spacing || py < spacing || py > this.ny * this.cell - spacing) continue;
          if (this.solidDistance(px, py) < spacing) continue;
          spots.push(px, py);
        }
      }
      // A smooth shear and spin, which the grid carries, rather than noise.
      const pull = ragged * 2.6;
      const lean = Math.cos(phases[0]) * pull;
      const twist = Math.sin(phases[1]) * pull;
      const wanted = Math.min(spots.length / 2, Math.floor(this.count / 6));
      const step = Math.max(1, Math.floor(this.count / Math.max(1, wanted)));
      let moved = 0;
      for (let offset = 0; offset < step && moved < wanted; offset += 1) {
        for (let p = offset; p < this.count && moved < wanted; p += step) {
          const dx = this.x[p] - x;
          const dy = this.y[p] - y;
          if (dx * dx + dy * dy < radius * radius * 1.5 || !this.isLiquid(this.x[p], this.y[p])) continue;
          const px = spots[moved * 2] + (this.random() - 0.5) * spacing * 0.4;
          const py = spots[moved * 2 + 1] + (this.random() - 0.5) * spacing * 0.4;
          this.x[p] = px;
          this.y[p] = py;
          this.vx[p] = vx + (px - x) * lean - (py - y) * twist;
          this.vy[p] = vy - (py - y) * lean + (px - x) * twist;
          this.foam[p] = 0;
          moved += 1;
        }
      }
      return moved;
    }

    // -------------------------------------------------------------- stepping

    step(dt) {
      // Calm liquid that crosses under 1.5 cells per tick needs one substep; a
      // little more is fine where there is nothing thin for it to jump over.
      const thin = this.solids.length > 0 || this.bodies.some((body) => body.kind === "wheel");
      const calm = Math.max(this.fastest, this.fastestBody()) * dt < this.cell * (thin ? 1.5 : 2.2)
        && this.hands.length === 0 && this.pulses.length === 0;
      const substeps = calm ? 1 : Math.max(1, this.substeps);
      const h = dt / substeps;
      this.keep = Math.pow(this.flip, h * 120); // same damping either way
      for (let n = 0; n < substeps; n += 1) this.substep(h, n === substeps - 1);
    }

    fastestBody() {
      let fastest = 0;
      for (const body of this.bodies) {
        fastest = Math.max(fastest, body.kind === "wheel" ? 0 : Math.hypot(body.vx, body.vy));
      }
      return fastest;
    }

    substep(dt, last = true) {
      if (this.hands.length) this.applyHands(dt);
      this.driveBodies(dt);
      this.prepareBodies();
      this.toGrid(dt);
      if (this.viscosity > 0) this.diffuse(dt);
      this.project(dt);
      this.toParticles(dt);
      this.moveBodies(dt);
      if (last) this.separate();
      for (let n = this.pulses.length - 1; n >= 0; n -= 1) {
        this.pulses[n].left -= dt;
        if (this.pulses[n].left <= 0) this.pulses.splice(n, 1);
      }
    }

    // Recomputes the density for drawing without advancing time.
    refresh() {
      this.prepareBodies();
      this.toGrid(0);
    }

    toGrid(dt) {
      const { x, y, vx, vy, u, v, du, dv, mu, mv, density, wet, nx, ny, stride, count } = this;
      const inverse = 1 / this.cell;
      u.fill(0);
      v.fill(0);
      mu.fill(0);
      mv.fill(0);
      density.fill(0);
      wet.fill(0);
      const lastI = nx - 1;
      const lastJ = ny - 1;
      for (let p = 0; p < count; p += 1) {
        const gx = x[p] * inverse;
        const gy = y[p] * inverse;
        const i = gx | 0;
        const j = gy | 0;
        const tx = gx - i;
        const ty = gy - j;
        // Half-cell offset samples, clamped at the walls (free slip there).
        let hx = gx - 0.5;
        if (hx < 0) hx = 0; else if (hx > lastI) hx = lastI;
        let hy = gy - 0.5;
        if (hy < 0) hy = 0; else if (hy > lastJ) hy = lastJ;
        const hi = hx | 0;
        const hj = hy | 0;
        const sx = hx - hi;
        const sy = hy - hj;
        const pu = vx[p];
        const pv = vy[p];
        wet[j * stride + i] += wet[j * stride + i] < 200 ? 1 : 0;

        let k = hj * stride + i;
        let a = (1 - tx) * (1 - sy);
        let b = tx * (1 - sy);
        let c = (1 - tx) * sy;
        let d = tx * sy;
        u[k] += a * pu; mu[k] += a;
        u[k + 1] += b * pu; mu[k + 1] += b;
        u[k + stride] += c * pu; mu[k + stride] += c;
        u[k + stride + 1] += d * pu; mu[k + stride + 1] += d;

        k = j * stride + hi;
        a = (1 - sx) * (1 - ty);
        b = sx * (1 - ty);
        c = (1 - sx) * ty;
        d = sx * ty;
        v[k] += a * pv; mv[k] += a;
        v[k + 1] += b * pv; mv[k + 1] += b;
        v[k + stride] += c * pv; mv[k + stride] += c;
        v[k + stride + 1] += d * pv; mv[k + stride + 1] += d;

        k = hj * stride + hi;
        density[k] += (1 - sx) * (1 - sy);
        density[k + 1] += sx * (1 - sy);
        density[k + stride] += (1 - sx) * sy;
        density[k + stride + 1] += sx * sy;
      }
      const gu = this.gravityX * dt;
      const gv = this.gravityY * dt;
      for (let k = 0; k < u.length; k += 1) {
        if (mu[k] > 0) {
          const value = u[k] / mu[k];
          du[k] = value;
          u[k] = value + gu;
        } else du[k] = 0;
        if (mv[k] > 0) {
          const value = v[k] / mv[k];
          dv[k] = value;
          v[k] = value + gv;
        } else dv[k] = 0;
      }
    }

    // Implicit viscosity on each velocity component. Unlike the full stress
    // tensor this also resists rotation a little; it is stable for honey.
    diffuse(dt) {
      const { nx, ny, stride, fixedU, fixedV } = this;
      const rate = (this.viscosity * dt) / (this.cell * this.cell);
      const sweeps = Math.min(14, 3 + Math.ceil(Math.sqrt(rate) * 5));
      this.smooth(this.u, this.mu, fixedU, rate, sweeps, 1, nx - 1, 0, ny - 1, stride);
      this.smooth(this.v, this.mv, fixedV, rate, sweeps, 0, nx - 1, 1, ny - 1, stride);
    }

    smooth(field, mass, open, rate, sweeps, i0, i1, j0, j1, stride) {
      const start = this.scratch ||= new Float64Array(field.length);
      start.set(field);
      const floorGrip = i0 === 1; // sideways motion drags on the floor
      for (let sweep = 0; sweep < sweeps; sweep += 1) {
        for (let j = j0; j <= j1; j += 1) {
          for (let i = i0; i <= i1; i += 1) {
            const k = j * stride + i;
            if (mass[k] <= 0 || open[k] <= 0) continue;
            let sum = 0;
            let links = 0;
            if (i > 0 && (mass[k - 1] > 0 || open[k - 1] <= 0)) { links += 1; sum += open[k - 1] > 0 ? field[k - 1] : 0; }
            if (mass[k + 1] > 0 || open[k + 1] <= 0) { links += 1; sum += open[k + 1] > 0 ? field[k + 1] : 0; }
            if (j > 0) {
              if (mass[k - stride] > 0 || open[k - stride] <= 0) { links += 1; sum += open[k - stride] > 0 ? field[k - stride] : 0; }
            } else if (floorGrip) links += 1;
            if (mass[k + stride] > 0) { links += 1; sum += field[k + stride]; }
            field[k] = (start[k] + rate * sum) / (1 + rate * links);
          }
        }
      }
    }

    project(dt) {
      const { nx, ny, stride, cell, u, v, wet, density, target, pressure, openU, openV, firstLink, bodies } = this;
      const { freeCells, cutCells, boundCells, linkNext, linkBody, linkX, linkY, linkTurn, linkGain } = this;
      if (this.motion.length < bodies.length * 3) {
        this.motion = new Float64Array(bodies.length * 6);
        this.yield = new Float64Array(bodies.length * 6);
      }
      // The sweeps below touch these thousands of times, so they work on flat
      // arrays and the bodies get the result at the end.
      const { motion, yield: give } = this;
      bodies.forEach((body, n) => {
        motion[n * 3] = body.vx;
        motion[n * 3 + 1] = body.vy;
        motion[n * 3 + 2] = body.spin;
        give[n * 3] = body.inverseMass;
        give[n * 3 + 1] = body.inverseMass;
        give[n * 3 + 2] = body.inverseTurn;
      });
      let free = 0;
      let cut = 0;
      let bound = 0;
      const correction = (0.12 * cell) / dt;
      // Checkerboard order: cells of one colour share no face, so the processor
      // can overlap their updates in the sweeps below.
      for (let row = 0; row < ny * 2; row += 1) {
        const j = row % ny;
        for (let i = (j + (row < ny ? 0 : 1)) & 1; i < nx; i += 2) {
          const k = j * stride + i;
          const fullness = density[k] / PER_CELL;
          // Thin spray flies freely; it only becomes liquid once it gathers.
          if (wet[k] === 0 || (wet[k] <= 2 && fullness < 0.4)) {
            wet[k] = 0;
            pressure[k] = 0;
            continue;
          }
          const open = openU[k] + openU[k + 1] + openV[k] + openV[k + stride];
          if (firstLink[k] >= 0) { boundCells[bound] = k; bound += 1; }
          else if (open > 3.9999) { freeCells[free] = k; free += 1; }
          else if (open > 0.05) { cutCells[cut] = k; cut += 1; }
          else { pressure[k] = 0; continue; }
          // Drift control: crowded cells expand, hollow interior cells close.
          let error = fullness - 1;
          if (error < 0) {
            const inside = i > 0 && i < nx - 1 && j > 0 && j < ny - 1
              && wet[k - 1] && wet[k + 1] && wet[k - stride] && wet[k + stride];
            error = inside && open > 3.9999 ? Math.max(error, -0.5) : 0;
          } else {
            error = Math.min(0.5, Math.max(0, error - 0.04));
          }
          target[k] = error * correction;
        }
      }
      const skin = this.skin;
      for (let n = 0; n < free + cut + bound; n += 1) {
        const k = n < free ? freeCells[n] : n < free + cut ? cutCells[n - free] : boundCells[n - free - cut];
        const i = k % stride;
        skin[k] = (k + stride < ny * stride && !wet[k + stride] && openV[k + stride] > 0.5)
          || (i > 0 && !wet[k - 1] && openU[k] > 0.5) || (i < nx - 1 && !wet[k + 1] && openU[k + 1] > 0.5) ? 1 : 0;
      }
      for (const pulse of this.pulses) {
        const reach = Math.ceil(pulse.radius / cell);
        const ci = Math.floor(pulse.x / cell);
        const cj = Math.floor(pulse.y / cell);
        const source = (pulse.strength * cell) / pulse.radius;
        for (let j = Math.max(0, cj - reach); j <= Math.min(ny - 1, cj + reach); j += 1) {
          for (let i = Math.max(0, ci - reach); i <= Math.min(nx - 1, ci + reach); i += 1) {
            const d = Math.hypot((i + 0.5) * cell - pulse.x, (j + 0.5) * cell - pulse.y) / pulse.radius;
            if (d < 1) target[j * stride + i] = source * (1 - d * d);
          }
        }
      }

      // Start from the last pressure: a resting tank is already solved.
      // Stored pressures are velocity steps, so they scale with the time step.
      const warm = (0.96 * dt) / (this.lastDt || dt);
      this.lastDt = dt;
      for (let n = 0; n < free + cut + bound; n += 1) {
        const k = n < free ? freeCells[n] : n < free + cut ? cutCells[n - free] : boundCells[n - free - cut];
        const push = pressure[k] * warm;
        pressure[k] = push;
        u[k] -= push;
        u[k + 1] += push;
        v[k] -= push;
        v[k + stride] += push;
        for (let link = firstLink[k]; link >= 0; link = linkNext[link]) {
          const b = linkBody[link];
          motion[b] += push * linkX[link] * give[b];
          motion[b + 1] += push * linkY[link] * give[b + 1];
          motion[b + 2] += push * linkTurn[link] * give[b + 2];
        }
      }

      // Over-relaxed Gauss-Seidel directly on the face velocities. Bodies are
      // part of the same system, so light floats stay stable and buoyancy
      // comes out of the pressure instead of being added by hand.
      const relax = 1.86;
      for (let n = 0; n < bound; n += 1) {
        const k = boundCells[n];
        let weight = openU[k] + openU[k + 1] + openV[k] + openV[k + stride];
        for (let link = firstLink[k]; link >= 0; link = linkNext[link]) {
          const b = linkBody[link];
          weight += (linkX[link] ** 2 + linkY[link] ** 2) * give[b] + linkTurn[link] ** 2 * give[b + 2];
        }
        linkGain[n] = weight < 0.05 ? 0 : relax / weight;
      }
      for (let sweep = 0; sweep < this.iterations; sweep += 1) {
        sweepFree(freeCells, free, stride, u, v, target, pressure, relax * 0.25);
        for (let n = 0; n < cut; n += 1) {
          const k = cutCells[n];
          const wl = openU[k];
          const wr = openU[k + 1];
          const wb = openV[k];
          const wt = openV[k + stride];
          const flow = u[k + 1] * wr - u[k] * wl + v[k + stride] * wt - v[k] * wb;
          const push = ((target[k] - flow) * relax) / (wl + wr + wb + wt);
          pressure[k] += push;
          u[k] -= push;
          u[k + 1] += push;
          v[k] -= push;
          v[k + stride] += push;
        }
        for (let n = 0; n < bound; n += 1) {
          const k = boundCells[n];
          let flow = u[k + 1] * openU[k + 1] - u[k] * openU[k] + v[k + stride] * openV[k + stride] - v[k] * openV[k];
          const first = firstLink[k];
          for (let link = first; link >= 0; link = linkNext[link]) {
            const b = linkBody[link];
            flow += linkX[link] * motion[b] + linkY[link] * motion[b + 1] + linkTurn[link] * motion[b + 2];
          }
          const push = (target[k] - flow) * linkGain[n];
          pressure[k] += push;
          u[k] -= push;
          u[k + 1] += push;
          v[k] -= push;
          v[k + stride] += push;
          for (let link = first; link >= 0; link = linkNext[link]) {
            const b = linkBody[link];
            motion[b] += push * linkX[link] * give[b];
            motion[b + 1] += push * linkY[link] * give[b + 1];
            motion[b + 2] += push * linkTurn[link] * give[b + 2];
          }
        }
      }
      bodies.forEach((body, n) => {
        body.vx = motion[n * 3];
        body.vy = motion[n * 3 + 1];
        body.spin = motion[n * 3 + 2];
      });
      this.wetCells = free + cut + bound;
      this.sealFaces();
    }

    // Gives faces behind a boundary the velocity of that boundary, and turns
    // du/dv from "velocity before" into "change this step".
    sealFaces() {
      const { nx, ny, stride, cell, u, v, du, dv } = this;
      for (let j = 0; j < ny; j += 1) {
        u[j * stride] = 0;
        u[j * stride + nx] = 0;
      }
      for (let i = 0; i < nx; i += 1) {
        v[i] = 0;
        v[ny * stride + i] = 0;
      }
      for (let k = 0; k < u.length; k += 1) {
        du[k] = u[k] - du[k];
        dv[k] = v[k] - dv[k];
      }
      const slide = (list, field, change) => {
        for (let n = 0; n < list.length; n += 5) {
          const k = list[n];
          field[k] = (field[list[n + 1]] + field[list[n + 2]] + field[list[n + 3]] + field[list[n + 4]]) * 0.25;
          change[k] = (change[list[n + 1]] + change[list[n + 2]] + change[list[n + 3]] + change[list[n + 4]]) * 0.25;
        }
      };
      slide(this.solidFaces[0], u, du);
      slide(this.solidFaces[1], v, dv);
      for (const body of this.bodies) {
        const [i0, i1, j0, j1, span] = body.box;
        for (let j = j0; j <= j1; j += 1) {
          for (let i = i0; i <= i1; i += 1) {
            const k = j * stride + i;
            const at = (j - j0) * span + i - i0;
            if (body.coverU[at] > 0.5) {
              const next = body.vx - body.spin * ((j + 0.5) * cell - body.y);
              du[k] += next - u[k];
              u[k] = next;
            }
            if (body.coverV[at] > 0.5) {
              const next = body.vy + body.spin * ((i + 0.5) * cell - body.x);
              dv[k] += next - v[k];
              v[k] = next;
            }
          }
        }
      }
    }

    toParticles(dt) {
      const { x, y, vx, vy, foam, u, v, du, dv, density, skin, nearSolid, nx, ny, stride, count, cell, keep } = this;
      const inverse = 1 / cell;
      const lastI = nx - 1;
      const lastJ = ny - 1;
      const right = this.width - cell * 0.02;
      const top = ny * cell - cell * 0.02;
      const low = cell * 0.02;
      const foamKeep = Math.exp(-dt / this.foamDecay);
      const rise = this.gravityY < 0 ? 0.05 * dt : -0.05 * dt;
      const foamGain = this.viscosity > 1e-3 ? 0 : 1;
      let fastest = 0;
      for (let p = 0; p < count; p += 1) {
        const gx = x[p] * inverse;
        const gy = y[p] * inverse;
        const i = gx | 0;
        const j = gy | 0;
        const tx = gx - i;
        const ty = gy - j;
        let hx = gx - 0.5;
        if (hx < 0) hx = 0; else if (hx > lastI) hx = lastI;
        let hy = gy - 0.5;
        if (hy < 0) hy = 0; else if (hy > lastJ) hy = lastJ;
        const hi = hx | 0;
        const hj = hy | 0;
        const sx = hx - hi;
        const sy = hy - hj;

        let k = hj * stride + i;
        let a = (1 - tx) * (1 - sy);
        let b = tx * (1 - sy);
        let c = (1 - tx) * sy;
        let d = tx * sy;
        const gridU = a * u[k] + b * u[k + 1] + c * u[k + stride] + d * u[k + stride + 1];
        const changeU = a * du[k] + b * du[k + 1] + c * du[k + stride] + d * du[k + stride + 1];
        k = j * stride + hi;
        a = (1 - sx) * (1 - ty);
        b = sx * (1 - ty);
        c = (1 - sx) * ty;
        d = sx * ty;
        const gridV = a * v[k] + b * v[k + 1] + c * v[k + stride] + d * v[k + stride + 1];
        const changeV = a * dv[k] + b * dv[k + 1] + c * dv[k + stride] + d * dv[k + stride + 1];

        const offU = vx[p] + changeU - gridU;
        const offV = vy[p] + changeV - gridV;
        let nu = gridU + offU * keep;
        let nv = gridV + offV * keep;
        const speed2 = nu * nu + nv * nv;
        if (!(speed2 < MAX_SPEED * MAX_SPEED)) {
          const scale = speed2 > 0 && speed2 < Infinity ? MAX_SPEED / Math.sqrt(speed2) : 0;
          nu = scale ? nu * scale : 0;
          nv = scale ? nv * scale : 0;
        }
        if (speed2 > fastest) fastest = speed2;
        vx[p] = nu;
        vy[p] = nv;

        // Whitewater where air can get in: at a torn-up surface, where
        // neighbours disagree about the velocity, and in fast thin sheets.
        const cellIndex = j * stride + i;
        let white = foam[p] * foamKeep;
        if (white < 1e-3) white = 0; // denormal floats are very slow
        const thin = 1 - density[cellIndex] * (1 / PER_CELL);
        if (foamGain && (thin > 0.35 || skin[cellIndex])) {
          let gain = 0;
          if (thin > 0.35 && speed2 > 1) gain = (thin - 0.35) * 0.5;
          if (skin[cellIndex] || thin > 0.5) {
            const shear = Math.sqrt(offU * offU + offV * offV);
            if (shear > 0.25) gain += (shear - 0.25) * 2;
          }
          if (gain > 0) white += gain * dt * 14;
          if (white > 1) white = 1;
        }
        foam[p] = white;

        // Particles move with the smooth grid velocity; this is what keeps a
        // resting tank from buzzing.
        let px = x[p] + (nu === 0 && nv === 0 ? 0 : gridU) * dt;
        let py = y[p] + (nu === 0 && nv === 0 ? 0 : gridV) * dt + white * rise * (density[cellIndex] > 3 ? 1 : 0);
        if (!(px > low)) { px = low; if (vx[p] < 0) vx[p] = 0; } else if (px > right) { px = right; if (vx[p] > 0) vx[p] = 0; }
        if (!(py > low)) { py = low; if (vy[p] < 0) vy[p] = 0; } else if (py > top) { py = top; if (vy[p] > 0) vy[p] = 0; }
        x[p] = px;
        y[p] = py;
        const flags = nearSolid[cellIndex] | nearSolid[((py * inverse) | 0) * stride + ((px * inverse) | 0)];
        if (flags) this.collide(p, flags);
      }
      this.fastest = Math.sqrt(fastest);
    }

    collide(p, flags) {
      const { x, y, cell, stride, distance } = this;
      const margin = cell * 0.2;
      if (flags & 1) {
        const gx = x[p] / cell;
        const gy = y[p] / cell;
        const i = gx | 0;
        const j = gy | 0;
        const tx = gx - i;
        const ty = gy - j;
        const k = j * stride + i;
        const a = distance[k];
        const b = distance[k + 1];
        const c = distance[k + stride];
        const d = distance[k + stride + 1];
        const depth = margin - ((a * (1 - tx) + b * tx) * (1 - ty) + (c * (1 - tx) + d * tx) * ty);
        if (depth > 0) {
          let nx = (b - a) * (1 - ty) + (d - c) * ty;
          let ny = (c - a) * (1 - tx) + (d - b) * tx;
          const length = Math.sqrt(nx * nx + ny * ny) || 1;
          nx /= length;
          ny /= length;
          this.pushOut(p, nx, ny, depth, 0, 0);
        }
      }
      if (flags & 2) {
        for (const body of this.bodies) {
          const dx = x[p] - body.x;
          const dy = y[p] - body.y;
          const r2 = dx * dx + dy * dy;
          if (r2 > (body.radius + margin) * (body.radius + margin)) continue;
          if (body.kind === "round") {
            const r = Math.sqrt(r2) || 1e-6;
            this.pushOut(p, dx / r, dy / r, body.radius + margin - r, body.vx - body.spin * dy, body.vy + body.spin * dx);
            continue;
          }
          const depth = margin * 0.5 - this.bodyDistance(body, x[p], y[p]);
          if (depth <= 0) continue;
          const e = cell * 0.25;
          let nx = this.bodyDistance(body, x[p] + e, y[p]) - this.bodyDistance(body, x[p] - e, y[p]);
          let ny = this.bodyDistance(body, x[p], y[p] + e) - this.bodyDistance(body, x[p], y[p] - e);
          const length = Math.sqrt(nx * nx + ny * ny) || 1;
          nx /= length;
          ny /= length;
          this.pushOut(p, nx, ny, Math.min(depth, cell), -body.spin * dy, body.spin * dx);
        }
      }
      const edge = cell * 0.02;
      x[p] = clamp(x[p], edge, this.width - edge);
      y[p] = clamp(y[p], edge, this.ny * cell - edge);
    }

    pushOut(p, nx, ny, depth, wallX, wallY) {
      this.x[p] += nx * depth;
      this.y[p] += ny * depth;
      const into = (this.vx[p] - wallX) * nx + (this.vy[p] - wallY) * ny;
      if (into < 0) {
        this.vx[p] -= into * nx;
        this.vy[p] -= into * ny;
      }
    }

    // Pushes particles that are too close apart, so the liquid keeps its
    // volume and an even texture. Positions only: no energy is added.
    separate() {
      const { count, gap, binsX, binsY, binStart, binOf, nearSolid, cell, stride } = this;
      const inverse = 1 / gap;
      const last = binStart.length - 1;
      binStart.fill(0);
      for (let p = 0; p < count; p += 1) {
        const bin = ((this.y[p] * inverse) | 0) * binsX + ((this.x[p] * inverse) | 0);
        binOf[p] = bin;
        binStart[bin] += 1;
      }
      let total = 0;
      for (let bin = 0; bin <= last; bin += 1) {
        total += binStart[bin];
        binStart[bin] = total;
      }
      this.sortByBin();
      const { x, y } = this;
      const gap2 = gap * gap;
      for (let bin = 0; bin < last; bin += 1) {
        const from = binStart[bin];
        const to = binStart[bin + 1];
        if (from === to) continue;
        // The rest of this bin and the one to the right, then the row above.
        const beside = binStart[bin + 2 <= last ? bin + 2 : bin + 1];
        const inside = bin < binsX * (binsY - 1);
        const above = inside ? binStart[bin + binsX - 1] : 0;
        const aboveEnd = inside ? binStart[Math.min(bin + binsX + 2, last)] : 0;
        for (let p = from; p < to; p += 1) {
          let px = x[p];
          let py = y[p];
          for (let q = p + 1; q < beside; q += 1) {
            const dx = x[q] - px;
            const dy = y[q] - py;
            const d2 = dx * dx + dy * dy;
            if (d2 >= gap2 || d2 === 0) continue;
            const d = Math.sqrt(d2);
            const push = (0.5 * (gap - d)) / d;
            px -= dx * push;
            py -= dy * push;
            x[q] += dx * push;
            y[q] += dy * push;
          }
          for (let q = above; q < aboveEnd; q += 1) {
            const dx = x[q] - px;
            const dy = y[q] - py;
            const d2 = dx * dx + dy * dy;
            if (d2 >= gap2 || d2 === 0) continue;
            const d = Math.sqrt(d2);
            const push = (0.5 * (gap - d)) / d;
            px -= dx * push;
            py -= dy * push;
            x[q] += dx * push;
            y[q] += dy * push;
          }
          x[p] = px;
          y[p] = py;
        }
      }
      const low = cell * 0.02;
      const right = this.width - low;
      const top = this.ny * cell - low;
      const perCell = 1 / cell;
      for (let p = 0; p < count; p += 1) {
        if (!(x[p] > low)) x[p] = low + this.random() * low; else if (x[p] > right) x[p] = right - this.random() * low;
        if (!(y[p] > low)) y[p] = low + this.random() * low; else if (y[p] > top) y[p] = top - this.random() * low;
        const flags = nearSolid[((y[p] * perCell) | 0) * stride + ((x[p] * perCell) | 0)];
        if (flags) this.collide(p, flags);
      }
    }

    // Stores the particles in bin order, so neighbours in the tank are also
    // neighbours in memory. Expects binStart to hold the end of every bin.
    sortByBin() {
      const { count, binStart, binOf, spare } = this;
      const { x, y, vx, vy, foam } = this;
      const [nx, ny, nvx, nvy, nfoam] = spare;
      for (let p = count - 1; p >= 0; p -= 1) {
        const at = (binStart[binOf[p]] -= 1);
        nx[at] = x[p];
        ny[at] = y[p];
        nvx[at] = vx[p];
        nvy[at] = vy[p];
        nfoam[at] = foam[p];
      }
      this.spare = [x, y, vx, vy, foam];
      this.x = nx;
      this.y = ny;
      this.vx = nvx;
      this.vy = nvy;
      this.foam = nfoam;
    }

    // ----------------------------------------------------------- diagnostics

    kineticEnergy() {
      let sum = 0;
      for (let p = 0; p < this.count; p += 1) sum += this.vx[p] * this.vx[p] + this.vy[p] * this.vy[p];
      return this.count ? sum / (2 * this.count) : 0;
    }

    centerOfMass() {
      let sumX = 0;
      let sumY = 0;
      for (let p = 0; p < this.count; p += 1) {
        sumX += this.x[p];
        sumY += this.y[p];
      }
      return [sumX / Math.max(1, this.count), sumY / Math.max(1, this.count)];
    }

    // Height of the liquid at x: the top of the highest cell that is at least
    // half full, refined by how full it is.
    surfaceHeight(x) {
      const i = clamp(Math.floor(x / this.cell), 0, this.nx - 1);
      let height = 0;
      for (let j = 0; j < this.ny; j += 1) {
        height += Math.min(1, this.density[j * this.stride + i] / PER_CELL) * this.cell;
      }
      return height;
    }
  }

  PbdLiquid.PER_CELL = PER_CELL;
  return PbdLiquid;
});
