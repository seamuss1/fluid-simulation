(function (root, factory) {
  const PbdLiquid = factory();
  if (typeof module !== "undefined" && module.exports) {
    module.exports = PbdLiquid;
  }
  root.PbdLiquid = PbdLiquid;
})(typeof globalThis !== "undefined" ? globalThis : this, function () {
  "use strict";

  const CELL_OFFSET = 1 << 20;
  const CELL_STRIDE = 1 << 22;
  const CELL_COUNT_LIMIT = 1 << 20;

  class PbdLiquid {
    constructor(options = {}) {
      this.maxParticles = options.maxParticles ?? 1800;
      this.particleRadius = options.particleRadius ?? 0.009;
      this.interactionRadius = options.interactionRadius ?? 0.038;
      this.gravity = options.gravity ?? 1.45;
      this.restDensity = options.restDensity ?? 2.8;
      this.stiffness = options.stiffness ?? 52;
      this.nearStiffness = options.nearStiffness ?? 108;
      this.viscosity = options.viscosity ?? 0.085;
      this.constraintIterations = options.constraintIterations ?? 1;
      this.viscosityPhase = 0;
      this.rimY = 0.43;
      this.bowlCenterX = 0.5;
      this.bowlRadiusX = 0.46;
      this.bowlRadiusY = 0.5;
      this.particles = [];
      // Spatial hash: cell key -> packed (start * CELL_COUNT_LIMIT + count)
      // into `gridOrder`, which lists particle indices sorted by cell and then
      // by index. Keeping that order matters: the density solve moves
      // neighbours in place, so traversal order affects the result.
      this.grid = new Map();
      this.gridOrder = new Uint32Array(0);
      this.cellKeys = new Float64Array(0);
      this.sortScratch = [];
      this.neighborBuffer = new Uint32Array(64);
      this.neighborCount = 0;
      this.pairIndex = new Uint32Array(64);
      this.pairDx = new Float64Array(64);
      this.pairDy = new Float64Array(64);
      this.pairDistance = new Float64Array(64);
      this.pairQ = new Float64Array(64);
      this.viscosityDeltaX = new Float32Array(0);
      this.viscosityDeltaY = new Float32Array(0);
    }

    clear() {
      this.particles.length = 0;
      this.grid.clear();
    }

    setGravity(value) {
      this.gravity = Math.max(0.2, Math.min(2.8, value));
    }

    setViscosity(value) {
      this.viscosity = Math.max(0, Math.min(0.22, value));
    }

    addParticle(x, y, vx = 0, vy = 0) {
      if (this.particles.length >= this.maxParticles) {
        return false;
      }
      this.particles.push({ x, y, px: x, py: y, vx, vy, contained: false });
      return true;
    }

    emitStream(count = 1, x = 0.5, y = 0.1) {
      let emitted = 0;
      const columns = Math.min(3, count);
      const spacing = this.particleRadius * 2.25;
      for (let index = 0; index < count; index += 1) {
        const column = index % columns;
        const row = Math.floor(index / columns);
        const offsetX = (column - (columns - 1) * 0.5) * spacing;
        const jitter = (Math.random() - 0.5) * this.particleRadius * 0.18;
        if (this.addParticle(x + offsetX + jitter, y - row * spacing, 0, 0.06)) {
          emitted += 1;
        }
      }
      return emitted;
    }

    addImpulse(x, y, dx, dy, radius = 0.1) {
      const radiusSquared = radius * radius;
      for (const particle of this.particles) {
        const offsetX = particle.x - x;
        const offsetY = particle.y - y;
        const distanceSquared = offsetX * offsetX + offsetY * offsetY;
        if (distanceSquared >= radiusSquared) {
          continue;
        }
        const falloff = 1 - Math.sqrt(distanceSquared) / radius;
        particle.vx += dx * falloff;
        particle.vy += dy * falloff;
      }
    }

    step(dt) {
      if (this.particles.length === 0) {
        return;
      }

      for (const particle of this.particles) {
        particle.px = particle.x;
        particle.py = particle.y;
        particle.vy += this.gravity * dt;
        particle.x += particle.vx * dt;
        particle.y += particle.vy * dt;
        this.constrainParticle(particle);
      }

      for (let iteration = 0; iteration < this.constraintIterations; iteration += 1) {
        this.rebuildGrid();
        this.relaxDensity(dt);
        for (const particle of this.particles) {
          this.constrainParticle(particle);
        }
      }

      const inverseDt = 1 / Math.max(dt, 1e-6);
      for (const particle of this.particles) {
        particle.vx = (particle.x - particle.px) * inverseDt;
        particle.vy = (particle.y - particle.py) * inverseDt;
      }

      // Viscosity changes slowly relative to pressure. Solving it every other
      // tick preserves the damping while leaving more time for interaction.
      this.viscosityPhase += 1;
      if (this.viscosityPhase % 2 === 0) {
        this.applyViscosity(2);
      }
      // Compact in place (order preserved) instead of allocating a new array
      // every tick.
      let kept = 0;
      for (const particle of this.particles) {
        if (Number.isFinite(particle.x) && Number.isFinite(particle.y) && particle.y < 1.2) {
          this.particles[kept] = particle;
          kept += 1;
        }
      }
      this.particles.length = kept;
    }

    cellKey(cellX, cellY) {
      // Exact for any |cell| < 2^20, far beyond the reachable range.
      return (cellX + CELL_OFFSET) * CELL_STRIDE + (cellY + CELL_OFFSET);
    }

    rebuildGrid() {
      const count = this.particles.length;
      const size = this.interactionRadius;
      if (this.cellKeys.length < count) {
        const capacity = Math.max(count, this.cellKeys.length * 2, 64);
        this.cellKeys = new Float64Array(capacity);
        this.gridOrder = new Uint32Array(capacity);
      }

      const keys = this.cellKeys;
      const order = this.sortScratch;
      order.length = count;
      for (let index = 0; index < count; index += 1) {
        const particle = this.particles[index];
        keys[index] = this.cellKey(Math.floor(particle.x / size), Math.floor(particle.y / size));
        order[index] = index;
      }
      order.sort((a, b) => keys[a] - keys[b] || a - b);

      this.grid.clear();
      let start = 0;
      while (start < count) {
        const key = keys[order[start]];
        let end = start;
        while (end < count && keys[order[end]] === key) {
          this.gridOrder[end] = order[end];
          end += 1;
        }
        this.grid.set(key, start * CELL_COUNT_LIMIT + (end - start));
        start = end;
      }
    }

    // Fills `neighborBuffer` with candidate indices from the 3x3 surrounding
    // cells (rows by offsetY, then offsetX, ascending index within a cell)
    // and returns how many were written.
    gatherNeighbors(particle) {
      const size = this.interactionRadius;
      const cellX = Math.floor(particle.x / size);
      const cellY = Math.floor(particle.y / size);
      let written = 0;
      for (let offsetY = -1; offsetY <= 1; offsetY += 1) {
        for (let offsetX = -1; offsetX <= 1; offsetX += 1) {
          const packed = this.grid.get(this.cellKey(cellX + offsetX, cellY + offsetY));
          if (packed === undefined) {
            continue;
          }
          const start = Math.floor(packed / CELL_COUNT_LIMIT);
          const length = packed - start * CELL_COUNT_LIMIT;
          if (written + length > this.neighborBuffer.length) {
            const grown = new Uint32Array(Math.max(written + length, this.neighborBuffer.length * 2));
            grown.set(this.neighborBuffer.subarray(0, written));
            this.neighborBuffer = grown;
          }
          for (let slot = start; slot < start + length; slot += 1) {
            this.neighborBuffer[written] = this.gridOrder[slot];
            written += 1;
          }
        }
      }
      return written;
    }

    // Kept for callers that want a plain array of candidate neighbours.
    neighborIndices(particle) {
      return Array.from(this.neighborBuffer.subarray(0, this.gatherNeighbors(particle)));
    }

    ensurePairCapacity(required) {
      if (required <= this.pairIndex.length) {
        return;
      }
      const capacity = Math.max(required, this.pairIndex.length * 2);
      const grow = (source, Type) => {
        const next = new Type(capacity);
        next.set(source);
        return next;
      };
      this.pairIndex = grow(this.pairIndex, Uint32Array);
      this.pairDx = grow(this.pairDx, Float64Array);
      this.pairDy = grow(this.pairDy, Float64Array);
      this.pairDistance = grow(this.pairDistance, Float64Array);
      this.pairQ = grow(this.pairQ, Float64Array);
    }

    relaxDensity(dt) {
      const radius = this.interactionRadius;
      const radiusSquared = radius * radius;
      const particles = this.particles;

      for (let index = 0; index < particles.length; index += 1) {
        const particle = particles[index];
        let density = 0;
        let nearDensity = 0;
        let pairs = 0;

        const candidates = this.gatherNeighbors(particle);
        this.ensurePairCapacity(candidates);
        const candidateBuffer = this.neighborBuffer;
        for (let slot = 0; slot < candidates; slot += 1) {
          const neighborIndex = candidateBuffer[slot];
          if (neighborIndex === index) {
            continue;
          }
          const neighbor = particles[neighborIndex];
          const dx = neighbor.x - particle.x;
          const dy = neighbor.y - particle.y;
          const distanceSquared = dx * dx + dy * dy;
          if (distanceSquared <= 1e-12 || distanceSquared >= radiusSquared) {
            continue;
          }
          const distance = Math.sqrt(distanceSquared);
          const q = 1 - distance / radius;
          density += q * q;
          nearDensity += q * q * q;
          this.pairIndex[pairs] = neighborIndex;
          this.pairDx[pairs] = dx;
          this.pairDy[pairs] = dy;
          this.pairDistance[pairs] = distance;
          this.pairQ[pairs] = q;
          pairs += 1;
        }

        // Negative pressure makes sparse surface particles pull into beads. A
        // liquid pool should settle and spread instead, so pressure only
        // resists compression while near-pressure keeps particles separated.
        const pressure = this.stiffness * Math.max(0, density - this.restDensity);
        const nearPressure = this.nearStiffness * nearDensity;
        let displacementX = 0;
        let displacementY = 0;

        for (let pair = 0; pair < pairs; pair += 1) {
          const q = this.pairQ[pair];
          const distance = this.pairDistance[pair];
          const magnitude = dt * dt * (
            pressure * q
            + nearPressure * q * q
          ) * 0.5;
          const directionX = this.pairDx[pair] / distance;
          const directionY = this.pairDy[pair] / distance;
          const moveX = directionX * magnitude;
          const moveY = directionY * magnitude;
          const neighbor = particles[this.pairIndex[pair]];
          neighbor.x += moveX;
          neighbor.y += moveY;
          displacementX -= moveX;
          displacementY -= moveY;
        }

        particle.x += displacementX;
        particle.y += displacementY;
      }
    }

    applyViscosity(strengthMultiplier = 1) {
      this.rebuildGrid();
      const radius = this.interactionRadius;
      const radiusSquared = radius * radius;
      const count = this.particles.length;
      if (this.viscosityDeltaX.length < count) {
        const capacity = Math.max(count, this.viscosityDeltaX.length * 2, 64);
        this.viscosityDeltaX = new Float32Array(capacity);
        this.viscosityDeltaY = new Float32Array(capacity);
      }
      const deltaX = this.viscosityDeltaX;
      const deltaY = this.viscosityDeltaY;
      deltaX.fill(0, 0, count);
      deltaY.fill(0, 0, count);

      for (let index = 0; index < count; index += 1) {
        const particle = this.particles[index];
        const candidates = this.gatherNeighbors(particle);
        for (let slot = 0; slot < candidates; slot += 1) {
          const neighborIndex = this.neighborBuffer[slot];
          if (neighborIndex <= index) {
            continue;
          }
          const neighbor = this.particles[neighborIndex];
          const dx = neighbor.x - particle.x;
          const dy = neighbor.y - particle.y;
          const distanceSquared = dx * dx + dy * dy;
          if (distanceSquared >= radiusSquared) {
            continue;
          }
          const q = 1 - Math.sqrt(Math.max(distanceSquared, 0)) / radius;
          const blend = Math.min(0.24, this.viscosity * strengthMultiplier * q * 0.5);
          const velocityX = (neighbor.vx - particle.vx) * blend;
          const velocityY = (neighbor.vy - particle.vy) * blend;
          deltaX[index] += velocityX;
          deltaY[index] += velocityY;
          deltaX[neighborIndex] -= velocityX;
          deltaY[neighborIndex] -= velocityY;
        }
      }

      for (let index = 0; index < count; index += 1) {
        this.particles[index].vx += deltaX[index];
        this.particles[index].vy += deltaY[index];
      }
    }

    constrainParticle(particle) {
      const radius = this.particleRadius;
      if (particle.y < this.rimY) {
        // Crossing above the rim releases a particle from the bowl. It can
        // then travel over either side and fall out of the viewport.
        particle.contained = false;
        return;
      }

      const effectiveRadiusX = this.bowlRadiusX - radius;
      const effectiveRadiusY = this.bowlRadiusY - radius;
      const offsetX = particle.x - this.bowlCenterX;
      const offsetY = particle.y - this.rimY;
      const normalized = (
        (offsetX * offsetX) / (effectiveRadiusX * effectiveRadiusX)
        + (offsetY * offsetY) / (effectiveRadiusY * effectiveRadiusY)
      );

      if (normalized <= 1) {
        particle.contained = true;
        return;
      }

      // Particles already outside the bowl should not collide with its inner
      // surface. This is what lets overflow continue downward instead of
      // being pulled back into the container.
      if (!particle.contained) {
        return;
      }

      const scale = 1 / Math.sqrt(normalized);
      const boundaryX = this.bowlCenterX + offsetX * scale;
      const boundaryY = this.rimY + offsetY * scale;
      const normalXRaw = (boundaryX - this.bowlCenterX) / (effectiveRadiusX * effectiveRadiusX);
      const normalYRaw = (boundaryY - this.rimY) / (effectiveRadiusY * effectiveRadiusY);
      const normalLength = Math.hypot(normalXRaw, normalYRaw) || 1;
      particle.x = boundaryX - (normalXRaw / normalLength) * 0.0005;
      particle.y = boundaryY - (normalYRaw / normalLength) * 0.0005;
    }
  }

  return PbdLiquid;
});
