// Ripple Tank on the GPU. The update is the same damped finite-difference
// wave equation as the CPU reference in wave-core.js (same stencil, same
// reflecting obstacles, same impact pulse), so the two can be compared
// cell for cell; see validate.js.

import { clamp } from "../gl.js";

const STEP = `#version 300 es
precision highp float;
precision highp sampler2D;
uniform sampler2D uState;   // r: height, g: vertical velocity
uniform sampler2D uSolid;
uniform ivec2 uSize;
uniform float uPropagation;
uniform float uDamping;
uniform float uSponge;
uniform vec4 uSources[4];   // xy: position (uv), z: radius, w: 1 = vertical line
uniform int uSourceCount;
uniform float uSourceDrive;
out vec4 fragColor;
bool solidAt(ivec2 p) { return texelFetch(uSolid, p, 0).r > 0.5; }
float heightAt(ivec2 p, float fallback) {
  if (p.x < 0 || p.y < 0 || p.x >= uSize.x || p.y >= uSize.y || solidAt(p)) return fallback;
  return texelFetch(uState, p, 0).r;
}
void main() {
  ivec2 p = ivec2(gl_FragCoord.xy);
  if (solidAt(p)) { fragColor = vec4(0.0); return; }
  vec2 state = texelFetch(uState, p, 0).rg;
  float center = state.r;
  // A blocked neighbour mirrors the centre value: a no-flux, reflecting edge.
  float laplacian = heightAt(p - ivec2(1, 0), center) + heightAt(p + ivec2(1, 0), center)
    + heightAt(p - ivec2(0, 1), center) + heightAt(p + ivec2(0, 1), center) - 4.0 * center;
  float velocity = (state.g + laplacian * uPropagation) * uDamping;
  vec2 uv = (vec2(p) + 0.5) / vec2(uSize);
  float aspect = float(uSize.x) / float(uSize.y);
  for (int i = 0; i < 4; i++) {
    if (i >= uSourceCount) break;
    vec2 d = uv - uSources[i].xy;
    d.x *= aspect;
    if (uSources[i].w > 0.5) d.y = 0.0;
    velocity += uSourceDrive * exp(-dot(d, d) / (uSources[i].z * uSources[i].z));
  }
  velocity = clamp(velocity, -8.0, 8.0);
  float height = clamp(center + velocity, -8.0, 8.0);
  if (uSponge > 0.0) {
    // Absorbing margin for open-water layouts.
    vec2 edge = min(uv, 1.0 - uv);
    float fade = 1.0 - smoothstep(0.0, 0.09, min(edge.x * aspect, edge.y));
    float keep = 1.0 - uSponge * fade * fade;
    height *= keep;
    velocity *= keep;
  }
  fragColor = vec4(height, velocity, 0.0, 1.0);
}`;

const IMPACT = `#version 300 es
precision highp float;
precision highp sampler2D;
uniform sampler2D uState;
uniform sampler2D uSolid;
uniform ivec2 uSize;
uniform vec4 uImpacts[8];   // xy: position (uv), z: radius, w: amplitude
uniform int uCount;
out vec4 fragColor;
void main() {
  ivec2 p = ivec2(gl_FragCoord.xy);
  vec2 state = texelFetch(uState, p, 0).rg;
  if (texelFetch(uSolid, p, 0).r < 0.5) {
    vec2 uv = (vec2(p) + 0.5) / vec2(uSize);
    float aspect = float(uSize.x) / float(uSize.y);
    for (int i = 0; i < 8; i++) {
      if (i >= uCount) break;
      float radius = max(0.004, uImpacts[i].z);
      vec2 d = uv - uImpacts[i].xy;
      d.x *= aspect;
      float distanceSquared = dot(d, d);
      float reach = radius * 3.4;
      if (distanceSquared > reach * reach) continue;
      // A crest ringed by a trough: near-zero net volume, so a tap makes an
      // outgoing ripple instead of raising the whole tank.
      float n = distanceSquared / (radius * radius);
      float pulse = exp(-n / 0.68) * (1.0 - n / 0.68);
      state.g = clamp(state.g + uImpacts[i].w * pulse, -8.0, 8.0);
    }
  }
  fragColor = vec4(state, 0.0, 1.0);
}`;

const DISPLAY = `#version 300 es
precision highp float;
precision highp sampler2D;
in vec2 vUv;
out vec4 fragColor;
uniform sampler2D uState;
uniform sampler2D uSolid;
uniform vec2 uCells;
uniform float uSlopeScale;
uniform float uSignedGain;
uniform float uTime;
void main() {
  // Rows are stored top-down to match the CPU reference.
  vec2 uv = vec2(vUv.x, 1.0 - vUv.y);
  vec2 dx = vec2(1.0 / uCells.x, 0.0);
  vec2 dy = vec2(0.0, 1.0 / uCells.y);
  vec2 state = texture(uState, uv).rg;
  float slopeX = (texture(uState, uv + dx).r - texture(uState, uv - dx).r) * uSlopeScale;
  float slopeY = (texture(uState, uv + dy).r - texture(uState, uv - dy).r) * uSlopeScale;
  float slope = length(vec2(slopeX, slopeY));
  float crest = clamp(abs(state.r) * 5.2 + slope * 6.4 + abs(state.g) * 0.58 * uSlopeScale, 0.0, 1.0);
  if (uSignedGain > 0.0) {
    // Driven layouts: bright crests and dark troughs, compressed so the
    // strong incoming wave and the weak diffracted one are both readable.
    crest = 0.5 + 0.5 * tanh(state.r * uSignedGain);
    crest *= crest;
  }
  float light = clamp(0.48 - slopeX * 0.82 - slopeY * 0.56 + state.r * 0.18, 0.14, 0.92);
  float shimmer = 0.06 * sin(uTime * 0.75 + uv.x * 42.0 + uv.y * 26.0);
  vec3 water = vec3(3.0 + light * 9.0 + crest * 56.0 + shimmer * 14.0,
    28.0 + light * 32.0 + crest * 112.0 + shimmer * 24.0,
    42.0 + light * 42.0 + crest * 122.0 + shimmer * 20.0) / 255.0;
  water += vec3(0.02, 0.06, 0.06) * (1.0 - smoothstep(0.0, 0.9, distance(vUv, vec2(0.17, 0.89))));
  float rock = smoothstep(0.35, 0.65, texture(uSolid, uv).r);
  float rim = texture(uSolid, uv - (dx + dy) * 1.5).r - texture(uSolid, uv + (dx + dy) * 1.5).r;
  float fleck = 0.03 * sin(uv.x * 260.0 + uv.y * 390.0) + 0.015 * sin(uv.x * 770.0 - uv.y * 450.0);
  vec3 stone = vec3(0.08, 0.14, 0.145) + fleck + vec3(0.30, 0.42, 0.40) * clamp(-rim, 0.0, 1.0);
  fragColor = vec4(mix(water, stone, rock), 1.0);
}`;

// Positions are uv with v measured from the top; circle/pill sizes are in
// units of the tank height (the field is aspect-corrected like the solver).
const LAYOUTS = {
  reefs: {
    label: "Reef garden",
    obstacles: [
      { type: "circle", x: 0.27, y: 0.31, radius: 0.078 },
      { type: "circle", x: 0.7, y: 0.45, radius: 0.105 },
      { type: "pill", x: 0.46, y: 0.72, length: 0.25, width: 0.065, rotation: -0.36 },
      { type: "circle", x: 0.84, y: 0.76, radius: 0.052 },
    ],
  },
  breakwater: {
    label: "Breakwater",
    obstacles: [
      { type: "pill", x: 0.48, y: 0.35, length: 0.31, width: 0.062, rotation: 0.12 },
      { type: "pill", x: 0.66, y: 0.7, length: 0.24, width: 0.06, rotation: -0.6 },
      { type: "circle", x: 0.19, y: 0.66, radius: 0.07 },
    ],
  },
  islands: {
    label: "Island run",
    obstacles: [
      { type: "circle", x: 0.34, y: 0.37, radius: 0.115 },
      { type: "circle", x: 0.58, y: 0.6, radius: 0.083 },
      { type: "circle", x: 0.78, y: 0.3, radius: 0.062 },
      { type: "pill", x: 0.22, y: 0.78, length: 0.18, width: 0.055, rotation: 0.48 },
    ],
  },
  slits: {
    label: "Double slit",
    open: true,
    wavelength: 0.05,
    drive: 0.0022,
    sources: [{ x: 0.07, y: 0.5, radius: 0.012, line: true }],
    obstacles: [
      { type: "box", x: 0.3, y: 0.2, w: 0.014, h: 0.4 },
      { type: "box", x: 0.3, y: 0.5, w: 0.014, h: 0.12 },
      { type: "box", x: 0.3, y: 0.8, w: 0.014, h: 0.4 },
    ],
  },
  sources: {
    label: "Two sources",
    open: true,
    wavelength: 0.06,
    sources: [{ x: 0.5, y: 0.38, radius: 0.012 }, { x: 0.5, y: 0.62, radius: 0.012 }],
    obstacles: [],
  },
};

export function pointInObstacle(u, v, shape, aspect) {
  if (shape.type === "box") return Math.abs(u - shape.x) <= shape.w * 0.5 && Math.abs(v - shape.y) <= shape.h * 0.5;
  const dx = (u - shape.x) * aspect;
  const dy = v - shape.y;
  if (shape.type === "circle") return dx * dx + dy * dy <= shape.radius * shape.radius;
  const cosine = Math.cos(shape.rotation || 0);
  const sine = Math.sin(shape.rotation || 0);
  const localX = dx * cosine + dy * sine;
  const localY = -dx * sine + dy * cosine;
  const halfLength = Math.max(0, shape.length * 0.5 - shape.width * 0.5);
  const distanceX = localX - clamp(localX, -halfLength, halfLength);
  return distanceX * distanceX + localY * localY <= (shape.width * 0.5) ** 2;
}

// The GPU height field. Mirrors the WaveTank API in wave-core.js.
export class WaveField {
  constructor(glx, columns, rows) {
    this.glx = glx;
    this.columns = columns;
    this.rows = rows;
    this.stepProgram = glx.program(STEP);
    this.impactProgram = glx.program(IMPACT);
    this.state = glx.double(columns, rows, { format: "rg32f", filter: "linear" });
    this.mask = new Uint8Array(columns * rows);
    this.solid = glx.texture(columns, rows, { format: "r8", filter: "linear", data: this.mask });
    this.pendingImpacts = [];
    this.sources = [];
    this.sponge = 0;
  }

  rasterizeSolids(isSolid) {
    const aspect = this.columns / this.rows;
    for (let y = 0; y < this.rows; y += 1) {
      for (let x = 0; x < this.columns; x += 1) {
        this.mask[y * this.columns + x] = isSolid((x + 0.5) / this.columns, (y + 0.5) / this.rows, aspect) ? 255 : 0;
      }
    }
    this.glx.upload(this.solid, this.columns, this.rows, "r8", this.mask);
    this.clear();
  }

  isSolidAt(u, v) {
    const x = clamp(Math.floor(u * this.columns), 0, this.columns - 1);
    const y = clamp(Math.floor(v * this.rows), 0, this.rows - 1);
    return this.mask[y * this.columns + x] !== 0;
  }

  clear() {
    const gl = this.glx.gl;
    for (const target of [this.state.read, this.state.write]) {
      gl.bindFramebuffer(gl.FRAMEBUFFER, target.fbo);
      gl.clearColor(0, 0, 0, 0);
      gl.clear(gl.COLOR_BUFFER_BIT);
    }
    this.pendingImpacts.length = 0;
  }

  impact(u, v, amplitude = 1, radius = 0.03) {
    this.pendingImpacts.push([u, v, radius, amplitude]);
  }

  flushImpacts() {
    const queue = this.pendingImpacts;
    const packed = new Float32Array(32);
    for (let start = 0; start < queue.length; start += 8) {
      const count = Math.min(8, queue.length - start);
      for (let k = 0; k < count; k += 1) packed.set(queue[start + k], k * 4);
      this.glx.draw(this.impactProgram, {
        uState: this.state, uSolid: this.solid, uSize: [this.columns, this.rows], uImpacts: packed, uCount: count,
      }, this.state.write);
      this.state.swap();
    }
    queue.length = 0;
  }

  step(propagation = 0.23, damping = 0.994, sourceDrive = 0) {
    this.flushImpacts();
    const packed = new Float32Array(16);
    this.sources.forEach((source, index) => packed.set([source.x, source.y, source.radius, source.line ? 1 : 0], index * 4));
    this.glx.draw(this.stepProgram, {
      uState: this.state,
      uSolid: this.solid,
      uSize: [this.columns, this.rows],
      uPropagation: clamp(propagation, 0.02, 0.31), // inside the explicit scheme's CFL limit
      uDamping: clamp(damping, 0.9, 1),
      uSponge: this.sponge,
      uSources: packed,
      uSourceCount: this.sources.length,
      uSourceDrive: sourceDrive,
    }, this.state.write);
    this.state.swap();
  }

  read() {
    this.flushImpacts();
    return this.glx.readPixels(this.state.read);
  }

  dispose() {
    this.glx.dispose(this.state, this.solid, this.stepProgram, this.impactProgram);
  }
}

const REFERENCE_GRID = 256;

function fieldSize(env) {
  const grid = env.tier.waveGrid;
  const snap = (value) => Math.max(96, Math.round(value / 16) * 16);
  return env.aspect >= 1 ? { columns: grid, rows: snap(grid / env.aspect) } : { columns: snap(grid * env.aspect), rows: grid };
}

class RippleInstance {
  constructor(env) {
    this.env = env;
    this.glx = env.glx;
    const { columns, rows } = fieldSize(env);
    this.field = new WaveField(env.glx, columns, rows);
    // Finer grids take proportionally more steps per frame, so waves cross
    // the tank in the same time on every tier.
    this.stepsPerTick = Math.max(1, Math.round(Math.max(columns, rows) / REFERENCE_GRID));
    this.displayProgram = env.glx.program(DISPLAY);
    this.time = 0;
    this.phase = 0;
    this.lastRain = 0;
    this.strokes = new Map();
    this.applyLayout();
  }

  get params() {
    return this.env.params;
  }

  get layout() {
    return LAYOUTS[this.params.layout] || LAYOUTS.reefs;
  }

  applyLayout() {
    const layout = this.layout;
    this.field.rasterizeSolids((u, v, aspect) => layout.obstacles.some((shape) => pointInObstacle(u, v, shape, aspect)));
    this.field.sources = layout.sources || [];
    this.field.sponge = layout.open ? 0.22 : 0;
    this.phase = 0;
  }

  force(scale = 1) {
    return ((0.035 + (this.params.force / 100) * 0.16) * scale) / this.stepsPerTick;
  }

  addRipple(u, v, scale = 1, radiusScale = 1) {
    if (this.field.isSolidAt(u, v)) return false;
    this.field.impact(clamp(u, 0.01, 0.99), clamp(v, 0.01, 0.99), this.force(scale), (0.018 + (this.params.force / 100) * 0.022) * radiusScale);
    return true;
  }

  step(dt) {
    this.time += dt;
    if (this.params.rain && this.time - this.lastRain > 0.29) {
      for (let tries = 0; tries < 8; tries += 1) {
        if (this.addRipple(0.08 + Math.random() * 0.84, 0.12 + Math.random() * 0.76, 0.16, 0.48)) break;
      }
      this.lastRain = this.time;
    }
    const propagation = this.params.speed / 100;
    const damping = (this.params.damping / 1000) ** (1 / this.stepsPerTick);
    const layout = this.layout;
    // Wave speed is sqrt(propagation) cells per step; drive the sources at
    // the frequency that gives the layout's wavelength.
    const wavelengthCells = (layout.wavelength || 0.05) * this.field.rows;
    const phaseStep = (Math.PI * 2 * Math.sqrt(propagation)) / wavelengthCells;
    for (let index = 0; index < this.stepsPerTick; index += 1) {
      this.phase += phaseStep;
      const drive = layout.sources ? ((layout.drive || 0.004) * Math.sin(this.phase)) / this.stepsPerTick : 0;
      this.field.step(propagation, damping, drive);
    }
  }

  render(time) {
    this.field.flushImpacts();
    this.glx.draw(this.displayProgram, {
      uState: this.field.state,
      uSolid: this.field.solid,
      uCells: [this.field.columns, this.field.rows],
      uSlopeScale: Math.max(this.field.columns, this.field.rows) / 220,
      uSignedGain: this.layout.sources ? this.layout.gain || 40 : 0,
      uTime: time,
    }, null);
  }

  pointerDown(p) {
    this.strokes.set(p.id, [p.x, 1 - p.y]);
    this.addRipple(p.x, 1 - p.y, 1, 1);
  }

  pointerMove(p) {
    const last = this.strokes.get(p.id);
    if (!last) return;
    const u = p.x;
    const v = 1 - p.y;
    const distance = Math.hypot(u - last[0], v - last[1]);
    if (distance <= 0.018) return;
    const count = Math.min(4, Math.ceil(distance / 0.025));
    for (let index = 1; index <= count; index += 1) {
      const amount = index / count;
      this.addRipple(last[0] + (u - last[0]) * amount, last[1] + (v - last[1]) * amount, 0.27, 0.62);
    }
    this.strokes.set(p.id, [u, v]);
  }

  pointerUp(p) {
    this.strokes.delete(p.id);
  }

  setParam(id) {
    if (id === "layout") this.applyLayout();
  }

  action(id) {
    if (id === "drop") this.burst();
  }

  burst() {
    const candidates = [[0.5, 0.5], [0.38, 0.45], [0.62, 0.58], [0.2, 0.72], [0.83, 0.24]];
    const target = candidates.find(([u, v]) => !this.field.isSolidAt(u, v)) || candidates[0];
    this.addRipple(target[0], target[1], 1.1, 1.16);
  }

  reset() {
    this.field.clear();
    this.phase = 0;
  }

  resize(env) {
    const { columns, rows } = fieldSize(env);
    if (columns !== this.field.columns || rows !== this.field.rows) return false;
    this.env = env;
    return true;
  }

  readouts() {
    return [
      ["Height field", `${this.field.columns} × ${this.field.rows}`],
      ["Steps per frame", String(this.stepsPerTick)],
      ["Edges", this.layout.open ? "Absorbing" : "Reflecting"],
    ];
  }

  dispose() {
    this.field.dispose();
    this.glx.dispose(this.displayProgram);
  }
}

export const rippleScene = {
  id: "ripple",
  title: "Ripple Tank",
  method: "Wave equation · finite differences",
  accent: "#75e4d0",
  summary: "Tap the water; waves interfere, diffract, and reflect.",
  hint: "Tap the water",
  about: {
    what: "A shallow tank seen from above. Each tap sends out a ring that reflects off rocks and adds to every other wave it crosses. The Double slit and Two sources layouts run a steady wave source to show diffraction and interference fringes.",
    how: "A height field obeying the damped 2D wave equation, advanced with an explicit finite-difference stencil. The equation is linear, so crossing waves superpose exactly. Obstacles are no-flux cells, which is what makes them reflect. The time step is held inside the scheme's stability (CFL) limit on every quality tier.",
    where: "Ripple tanks are the classic laboratory model for acoustics, optics, and antenna design. The same finite-difference approach, scaled up, is used for harbour wave studies, seismic imaging, and room acoustics.",
  },
  controls: [
    { id: "drop", type: "action", label: "Drop ripple", primary: true },
    { id: "rain", type: "toggle", label: "Rain", value: false },
    { id: "layout", type: "select", label: "Layout", value: "reefs", options: Object.entries(LAYOUTS).map(([value, layout]) => [value, layout.label]) },
    { id: "force", type: "range", label: "Ripple force", min: 20, max: 100, value: 65, format: (v) => `${v}%` },
    { id: "speed", type: "range", label: "Wave speed", min: 10, max: 28, value: 18 },
    { id: "damping", type: "range", label: "Calm-down", min: 986, max: 999, value: 994, format: (v) => `${((1000 - v) / 10).toFixed(1)}%` },
  ],
  create: (env) => new RippleInstance(env),
};
