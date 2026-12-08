// Pour & Spill: position-based particle liquid. The solver (pbd-liquid.js)
// runs on the CPU; only the surface rendering is on the GPU, where particles
// are splatted into a density field and shaded as one continuous liquid.

import { clamp } from "../gl.js";

const POINT_VERTEX = `#version 300 es
precision highp float;
layout(location = 0) in vec2 aPosition;
uniform float uPointSize;
void main() {
  gl_Position = vec4(aPosition.x * 2.0 - 1.0, 1.0 - aPosition.y * 2.0, 0.0, 1.0);
  gl_PointSize = uPointSize;
}`;

const POINT_FRAGMENT = `#version 300 es
precision highp float;
out vec4 fragColor;
void main() {
  vec2 d = gl_PointCoord * 2.0 - 1.0;
  float r2 = dot(d, d);
  if (r2 > 1.0) discard;
  fragColor = vec4(exp(-4.0 * r2) * (1.0 - r2));
}`;

const COMPOSITE = `#version 300 es
precision highp float;
in vec2 vUv;
out vec4 fragColor;
uniform sampler2D uField;
uniform vec2 uFieldTexel;
uniform vec4 uBowl;   // centre x, rim y, radius x, radius y (y measured down)
uniform float uAspect;
void main() {
  vec2 p = vec2(vUv.x, 1.0 - vUv.y);
  vec3 color = mix(vec3(0.063, 0.129, 0.161), vec3(0.02, 0.035, 0.043), smoothstep(0.0, 1.0, p.y));

  // Bowl: the lower half of an ellipse, drawn from its implicit equation.
  vec2 q = (p - uBowl.xy) / uBowl.zw;
  float ellipse = length(q) - 1.0;
  float pixel = fwidth(ellipse) + 1e-5;
  float inside = (1.0 - smoothstep(-pixel, pixel, ellipse)) * step(uBowl.y, p.y);
  color += inside * mix(vec3(0.10, 0.14, 0.15), vec3(0.03, 0.05, 0.055), clamp(q.y, 0.0, 1.0)) * 0.6;
  float wall = (1.0 - smoothstep(0.0, pixel * 3.0, abs(ellipse))) * step(uBowl.y, p.y);
  float rim = (1.0 - smoothstep(0.0, 0.004, abs(p.y - uBowl.y))) * step(abs(q.x), 1.0);
  color = mix(color, vec3(0.67, 0.84, 0.89), clamp(wall * 0.7 + rim * 0.5, 0.0, 1.0));

  // Liquid surface from the splatted density field.
  float field = texture(uField, vUv).r;
  vec2 grad = vec2(
    texture(uField, vUv + vec2(uFieldTexel.x * 2.0, 0.0)).r - texture(uField, vUv - vec2(uFieldTexel.x * 2.0, 0.0)).r,
    texture(uField, vUv + vec2(0.0, uFieldTexel.y * 2.0)).r - texture(uField, vUv - vec2(0.0, uFieldTexel.y * 2.0)).r);
  float body = smoothstep(0.32, 0.46, field);
  float depth = smoothstep(0.4, 2.2, field);
  vec3 liquid = mix(vec3(0.42, 0.86, 0.95), vec3(0.10, 0.50, 0.72), depth);
  vec3 normal = normalize(vec3(-grad * 1.6, 1.0));
  float specular = pow(max(dot(normal, normalize(vec3(-0.4, 0.6, 0.7))), 0.0), 24.0);
  float edge = body * (1.0 - smoothstep(0.46, 0.75, field));
  liquid += specular * 0.55 + edge * vec3(0.25, 0.32, 0.34);
  fragColor = vec4(mix(color, liquid, body * 0.94), 1.0);
}`;

const FIXED_STEP = 1 / 75;
const STREAM_INTERVAL = 1 / 18;
const MINIMUM_TAP = 0.32;

class PourInstance {
  constructor(env) {
    this.env = env;
    this.glx = env.glx;
    const gl = env.gl;
    if (!window.PbdLiquid) throw new Error("The particle solver did not load.");
    this.liquid = new window.PbdLiquid();
    this.pointProgram = env.glx.program(POINT_FRAGMENT, POINT_VERTEX);
    this.compositeProgram = env.glx.program(COMPOSITE);
    this.positions = new Float32Array(this.liquid.maxParticles * 2);
    this.vao = gl.createVertexArray();
    this.buffer = gl.createBuffer();
    gl.bindVertexArray(this.vao);
    gl.bindBuffer(gl.ARRAY_BUFFER, this.buffer);
    gl.bufferData(gl.ARRAY_BUFFER, this.positions.byteLength, gl.DYNAMIC_DRAW);
    gl.enableVertexAttribArray(0);
    gl.vertexAttribPointer(0, 2, gl.FLOAT, false, 0, 0);
    gl.bindVertexArray(env.glx.vao);
    this.time = 0;
    this.accumulator = 0;
    this.lastEmission = 0;
    this.pointers = new Map();
    this.trailing = [];
    this.allocate();
    this.applyParams();
  }

  get params() {
    return this.env.params;
  }

  allocate() {
    const gl = this.env.gl;
    if (this.field) this.glx.dispose(this.field);
    this.field = this.glx.target(Math.max(1, gl.drawingBufferWidth >> 1), Math.max(1, gl.drawingBufferHeight >> 1), { format: "rgba16f" });
  }

  applyParams() {
    this.liquid.setGravity(this.params.gravity / 100);
    this.liquid.setViscosity(this.params.viscosity / 100);
  }

  // The shell ticks at 60 Hz; the particle solver keeps its own 75 Hz step.
  step(dt) {
    this.time += dt;
    const liquid = this.liquid;
    for (const pointer of this.pointers.values()) {
      if (this.time >= pointer.nextEmission) {
        liquid.emitStream(1, pointer.x, pointer.y);
        pointer.nextEmission = this.time + STREAM_INTERVAL;
      }
    }
    for (let index = this.trailing.length - 1; index >= 0; index -= 1) {
      const pour = this.trailing[index];
      if (this.time > pour.endsAt) {
        this.trailing.splice(index, 1);
      } else if (this.time >= pour.nextEmission) {
        liquid.emitStream(1, pour.x, pour.y);
        pour.nextEmission = this.time + STREAM_INTERVAL;
      }
    }
    if (this.params.auto && this.time - this.lastEmission >= 1 / Math.max(1, this.params.rate)) {
      liquid.emitStream(1);
      this.lastEmission = this.time;
    }
    this.accumulator += dt;
    let steps = 0;
    while (this.accumulator >= FIXED_STEP && steps < 3) {
      liquid.step(FIXED_STEP);
      this.accumulator -= FIXED_STEP;
      steps += 1;
    }
  }

  render() {
    const gl = this.env.gl;
    const liquid = this.liquid;
    const particles = liquid.particles;
    const width = gl.drawingBufferWidth;
    const height = gl.drawingBufferHeight;
    if (this.field.width !== Math.max(1, width >> 1) || this.field.height !== Math.max(1, height >> 1)) this.allocate();

    for (let index = 0; index < particles.length; index += 1) {
      this.positions[index * 2] = particles[index].x;
      this.positions[index * 2 + 1] = particles[index].y;
    }
    gl.bindFramebuffer(gl.FRAMEBUFFER, this.field.fbo);
    gl.viewport(0, 0, this.field.width, this.field.height);
    gl.clearColor(0, 0, 0, 0);
    gl.clear(gl.COLOR_BUFFER_BIT);
    if (particles.length > 0) {
      const particlePixels = Math.max(5, liquid.particleRadius * Math.min(width, height) * 2.1);
      this.glx.use(this.pointProgram, { uPointSize: particlePixels * 0.5 * 4.4 });
      gl.bindVertexArray(this.vao);
      gl.bindBuffer(gl.ARRAY_BUFFER, this.buffer);
      gl.bufferSubData(gl.ARRAY_BUFFER, 0, this.positions.subarray(0, particles.length * 2));
      gl.enable(gl.BLEND);
      gl.blendFunc(gl.ONE, gl.ONE);
      gl.drawArrays(gl.POINTS, 0, particles.length);
      gl.disable(gl.BLEND);
      gl.bindVertexArray(this.glx.vao);
    }
    this.glx.draw(this.compositeProgram, {
      uField: this.field,
      uFieldTexel: [1 / this.field.width, 1 / this.field.height],
      uBowl: [liquid.bowlCenterX, liquid.rimY, liquid.bowlRadiusX, liquid.bowlRadiusY],
      uAspect: width / height,
    }, null);
  }

  pointerDown(p) {
    const x = p.x;
    const y = 1 - p.y;
    this.pointers.set(p.id, { x, y, startedAt: this.time, nextEmission: 0 });
  }

  pointerMove(p) {
    const pointer = this.pointers.get(p.id);
    if (!pointer) return;
    const x = p.x;
    const y = 1 - p.y;
    this.liquid.addImpulse(x, y, (x - pointer.x) * 9, (y - pointer.y) * 9, 0.11);
    pointer.x = x;
    pointer.y = y;
  }

  pointerUp(p) {
    const pointer = this.pointers.get(p.id);
    if (pointer) {
      // A quick tap still pours a short, visible stream.
      const remaining = MINIMUM_TAP - (this.time - pointer.startedAt);
      if (remaining > 0) {
        this.trailing.push({ x: pointer.x, y: pointer.y, endsAt: this.time + remaining, nextEmission: Math.min(pointer.nextEmission, this.time) });
      }
    }
    this.pointers.delete(p.id);
  }

  setParam() {
    this.applyParams();
  }

  action(id) {
    if (id === "clear") this.reset();
    if (id === "burst") this.burst();
  }

  burst() {
    this.liquid.emitStream(24, clamp(0.3 + Math.random() * 0.4, 0, 1), 0.12);
  }

  reset() {
    this.liquid.clear();
    this.pointers.clear();
    this.trailing.length = 0;
  }

  resize() {
    this.allocate();
    return true;
  }

  readouts() {
    return [
      ["Particles", `${this.liquid.particles.length} / ${this.liquid.maxParticles}`],
      ["Solver", "CPU · 75 Hz"],
      ["Rendering", "GPU density field"],
    ];
  }

  dispose() {
    const gl = this.env.gl;
    gl.deleteBuffer(this.buffer);
    gl.deleteVertexArray(this.vao);
    this.glx.dispose(this.field, this.pointProgram, this.compositeProgram);
  }
}

export const pourScene = {
  id: "pour",
  title: "Pour & Spill",
  method: "Position-based particles · CPU solver",
  accent: "#70d7ed",
  cpuSolver: true,
  summary: "Particle liquid that fills, sloshes, and spills from a bowl.",
  hint: "Tap or hold to pour",
  about: {
    what: "Liquid made of particles pours into an open bowl, sloshes, and spills over the rim when you drag it. Each particle carries a fixed amount of liquid, so filling and spilling come from particle motion, not from a drawn water level.",
    how: "Position-based dynamics: after gravity moves the particles, a density constraint pushes crowded neighbours apart until the liquid is back at its rest density, found through a spatial hash. This solver runs on the CPU; the GPU only draws the surface by splatting particles into a density field.",
    where: "Particle methods like this (PBD, SPH) handle splashing and free surfaces that grid solvers struggle with. They are used for real-time liquids in games and surgery simulators, and their SPH relatives for dam-break, sloshing-tank, and coastal studies.",
  },
  controls: [
    { id: "burst", type: "action", label: "Pour a splash", primary: true },
    { id: "clear", type: "action", label: "Empty" },
    { id: "auto", type: "toggle", label: "Auto pour", value: true },
    { id: "gravity", type: "range", label: "Gravity", min: 60, max: 240, value: 145, format: (v) => (v / 100).toFixed(2) },
    { id: "viscosity", type: "range", label: "Thickness", min: 0, max: 20, value: 8, format: (v) => `${v}%` },
    { id: "rate", type: "range", label: "Pour rate", min: 4, max: 20, value: 8, format: (v) => `${v}/s` },
  ],
  create: (env) => new PourInstance(env),
};
