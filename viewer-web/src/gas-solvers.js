// The two solvers of Gas Piston behind one face, so that the scene need not
// care which of them runs. GasTube (gas-core.js) moves up to 20,000 molecules on
// the CPU, GasTubeGpu (gas-gpu.js) up to millions on the graphics card.
//
//   tube                   the solver itself, for all that both have alike
//   earn()                 to be called for every sixtieth of a second that passes
//   ready                  false while the next tick has to wait
//   start(dt, turnover)    begins a tick; piston and balls have their speeds.
//                          turnover = share of the marks that is lost per second
//   work()                 goes on with it, returns true once it is done
//   finish()               the whole of it, however long that takes, for films
//   retireMarks()          the marks of the latest push start to fade
//   moment                 what is known of the present: count, pistonX, endX
//   takeMoments()          the same for every tick counted since the last call
//   countAlong(all, marked, binWidth, moment), meanMark(moment)
//   draw(layout, target, ratio), dispose()

import { GasTube, MARK_FADE, collisionsAtRest } from "./gas-core.js";
import { GasTubeGpu } from "./gas-gpu.js";
import { programOf } from "./gas-gpu-programs.js";
import { classifyRenderer } from "./quality.js";

// How the GPU is kept busy while somebody watches, in milliseconds of its time.
const BUDGET = 15; // for the gas and its picture per frame, the rest is for the page
const NOTICE = 2; // until the page hears that something is done
const COARSE = 0.45; // tolerance once a tick takes longer than that
const LONG = 40; // from here on a tick is too long for an answer to come with the next

// What is known of the GPU solver on each graphics context. `cost` is what a
// slice of a tick takes per molecule: at first the guess for a slow GPU.
const gpus = new WeakMap();

export function gpuOf(glx) {
  if (!gpus.has(glx)) {
    const { gl } = glx;
    const named = gl.getExtension("WEBGL_debug_renderer_info");
    const drawnByCpu = classifyRenderer(gl.getParameter(named ? named.UNMASKED_RENDERER_WEBGL : gl.RENDERER)).kind === "software";
    gpus.set(glx, { ready: false, obstacle: drawnByCpu ? "The browser does not use a graphics card." : "", cost: 2e-5 });
  }
  return gpus.get(glx);
}

// Compiles the GPU solver without holding up the page. If that is impossible
// it says why in `obstacle`, and the CPU has to do.
export function prepareGpu(glx) {
  const gpu = gpuOf(glx);
  if (gpu.obstacle) return Promise.resolve();
  gpu.preparing ||= GasTubeGpu.prepare(glx).then(
    () => { gpu.ready = true; },
    (error) => { gpu.obstacle = error.message; },
  );
  return gpu.preparing;
}

// ---------------------------------------------------------------------- CPU

// Where the tube is on the canvas, see arrange() in scenes/gas.js.
export const FRAME = `
uniform vec2 uCanvas;
uniform vec2 uOrigin;  // pixel of along = down = 0
uniform vec2 uAlong;   // unit vector of the tube axis on the canvas
uniform float uScale;  // pixels per tube height
vec2 toPixel(vec2 q) {
  return uOrigin + uScale * (uAlong * q.x + vec2(uAlong.y, -uAlong.x) * q.y);
}
`;

const DOTS = {
  vertex: `#version 300 es
precision highp float;
layout(location = 0) in vec3 aMolecule;  // x, y, mark
uniform float uDot;                      // diameter in pixels
uniform vec2 uFade;                      // where the gas fades out towards an open end
out vec4 vColor;
out float vRadius;
${FRAME}
void main() {
  vec2 p = toPixel(vec2(aMolecule.x, 1.0 - aMolecule.y));
  gl_Position = vec4(p * 2.0 / uCanvas - 1.0, 0.0, 1.0);
  vRadius = uDot * 0.5 * (1.0 + 0.18 * aMolecule.z);
  gl_PointSize = 2.0 * vRadius + 2.0;
  // Outside an open end the gas goes on, but it is no longer followed.
  float alpha = 1.0 - smoothstep(uFade.x, uFade.y, aMolecule.x);
  vColor = vec4(mix(vec3(0.39, 0.74, 0.94), vec3(1.0, 0.70, 0.24), aMolecule.z), alpha);
}`,
  fragment: `#version 300 es
precision highp float;
in vec4 vColor;
in float vRadius;
out vec4 fragColor;
void main() {
  float r = length(gl_PointCoord - 0.5) * (2.0 * vRadius + 2.0);
  float cover = clamp(vRadius + 0.5 - r, 0.0, 1.0) * vColor.a;
  fragColor = vec4(vColor.rgb * cover, cover);
}`,
};

export class CpuGas {
  onGpu = false;
  ready = true;

  constructor(glx, { hurry, ...options }) {
    this.glx = glx;
    this.tube = new GasTube({ ...options, patience: hurry ? undefined : Infinity });
    this.counted = [];
    const { gl } = glx;
    this.dots = programOf(glx, DOTS);
    this.vertices = new Float32Array(this.tube.capacity * 3);
    this.vao = gl.createVertexArray();
    this.buffer = gl.createBuffer();
    gl.bindVertexArray(this.vao);
    gl.bindBuffer(gl.ARRAY_BUFFER, this.buffer);
    gl.bufferData(gl.ARRAY_BUFFER, this.vertices.byteLength, gl.DYNAMIC_DRAW);
    gl.enableVertexAttribArray(0);
    gl.vertexAttribPointer(0, 3, gl.FLOAT, false, 0, 0);
    gl.bindVertexArray(glx.vao);
  }

  earn() {}

  start(dt, turnover) {
    this.tube.tolerance = this.tolerance;
    this.dt = dt;
    this.turnover = turnover;
  }

  work() {
    this.tube.step(this.dt);
    this.ageMarks();
    this.counted.push(this.tube);
    return true;
  }

  finish() {
    this.work();
  }

  // Marks belong to the latest push: older ones fade back to blue.
  ageMarks() {
    const { tube, dt, turnover } = this;
    const { tag, count } = tube;
    for (let p = 0; p < count; p += 1) {
      if (tag[p] === 0) continue;
      if (tag[p] < 1) tag[p] = Math.max(0, tag[p] - dt / MARK_FADE);
      else if (turnover && tube.random() < dt * turnover) tag[p] = 0.999;
    }
  }

  retireMarks() {
    const { tag, count } = this.tube;
    for (let p = 0; p < count; p += 1) if (tag[p] === 1) tag[p] = 0.999;
  }

  get moment() {
    return this.tube;
  }

  takeMoments() {
    return this.counted.splice(0);
  }

  countAlong(all, marked, binWidth) {
    this.tube.countAlong(all, marked, binWidth);
  }

  // Mean place of the freshly marked, or -1 without any.
  meanMark() {
    const { tag, x, count } = this.tube;
    let total = 0;
    let place = 0;
    for (let p = 0; p < count; p += 1) {
      if (tag[p] !== 1) continue;
      total += 1;
      place += x[p];
    }
    return total > 0 ? place / total : -1;
  }

  draw(layout, target, ratio) {
    const { glx, tube, vertices } = this;
    const { gl } = glx;
    const { x, y, tag, count } = tube;
    // Marked molecules go last, so they are never hidden by the others.
    let front = 0;
    let back = count * 3;
    for (let p = 0; p < count; p += 1) {
      let at = front;
      if (tag[p] > 0) at = back -= 3;
      else front += 3;
      vertices[at] = x[p];
      vertices[at + 1] = y[p];
      vertices[at + 2] = tag[p];
    }
    gl.bindBuffer(gl.ARRAY_BUFFER, this.buffer);
    gl.bufferSubData(gl.ARRAY_BUFFER, 0, vertices.subarray(0, count * 3));
    // True to size where that is visible, larger where it would vanish.
    const spacing = Math.sqrt((tube.length - tube.restX) / count) * layout.uScale;
    const dot = Math.max(tube.diameter * layout.uScale, Math.min(3 * ratio, Math.max(1.5 * ratio, spacing * 0.46)));
    glx.use(this.dots, { ...layout, uDot: dot, uFade: tube.end === "open" ? [tube.length, tube.endX] : [1e6, 2e6] });
    gl.bindVertexArray(this.vao);
    gl.enable(gl.BLEND);
    gl.blendFunc(gl.ONE, gl.ONE_MINUS_SRC_ALPHA);
    gl.drawArrays(gl.POINTS, 0, count);
    gl.disable(gl.BLEND);
    gl.blendFunc(gl.ONE, gl.ZERO);
    gl.bindVertexArray(glx.vao);
  }

  dispose() {
    const { gl } = this.glx;
    gl.deleteBuffer(this.buffer);
    gl.deleteVertexArray(this.vao);
  }
}

// ---------------------------------------------------------------------- GPU

export class GpuGas {
  onGpu = true;

  // `hurry`: somebody is watching. Then a tick is cut into parts that leave the
  // page some of every frame, and if it is too long for that, more coarsely.
  constructor(glx, { hurry, ...options }) {
    this.glx = glx;
    this.gpu = gpuOf(glx);
    this.hurry = hurry;
    this.tube = new GasTubeGpu(glx, { ...options, patience: Infinity });
    const { tube } = this;
    // The average over the last collisions begins with what theory expects. In
    // slow motion it would take minutes to get there from zero.
    tube.collisionRate ||= collisionsAtRest(tube.count, tube.density, tube.diameter, tube.thermal);
    this.parts = []; // of the work, still on the GPU
    this.doneAt = 0; // when the last one was finished
    this.credit = 0; // GPU time the gas may still take
    this.spent = 0; // and has taken since that was last raised ...
    this.load = 0; // ... on average
    this.slices = 0;
  }

  // What a slice takes, in milliseconds.
  get sliceMs() {
    return this.gpu.cost * this.tube.target;
  }

  // And a tick. Sorting and counting at its end take about as long as another
  // slice, and so does the picture.
  get tickMs() {
    return (this.slices + 2) * this.sliceMs;
  }

  // Slices longer than a frame may take. They and the picture then take turns.
  get heavy() {
    return this.sliceMs > BUDGET;
  }

  // Ticks so long that a hand would wonder whether it was noticed.
  get slow() {
    return this.tickMs > LONG;
  }

  // Of work that still lies ahead of the GPU.
  get queueMs() {
    return this.parts.reduce((sum, part) => sum + part.slices, 0) * this.sliceMs;
  }

  earn() {
    this.load += (this.spent - this.load) * 0.04;
    this.spent = 0;
    this.credit = Math.min(this.credit + BUDGET, Math.max(2 * BUDGET, this.sliceMs));
  }

  get ready() {
    return this.tube.ready;
  }

  start(dt, turnover) {
    const { tube } = this;
    if (this.retiring) tube.retireMarks();
    this.retiring = false;
    tube.ageMarks(dt, turnover);
    this.dt = dt;
    if (!this.hurry) return;
    // What a tick would take at the wanted precision decides, with some room
    // so that it does not change to and fro.
    const fine = this.tickMs * (this.coarse ? tube.tolerance / this.tolerance : 1);
    this.coarse = fine > BUDGET * (this.coarse ? 0.8 : 1);
    tube.tolerance = this.coarse ? Math.max(COARSE, this.tolerance) : this.tolerance;
    // A hot gas gets the slices it needs as far as there is time for them.
    tube.patience = Math.max(2, (BUDGET / this.sliceMs - 2) / tube.cut(tube.thermal * dt, 1));
    this.slices = tube.begin(dt);
  }

  work() {
    const { tube, sliceMs } = this;
    const count = Math.min(tube.left, Math.floor(this.credit / sliceMs));
    if (count < 1 || this.queueMs > 2 * BUDGET) return false;
    tube.advance(count);
    this.watch(tube.left === 0 ? count + 1 : count);
    return tube.left === 0;
  }

  finish() {
    this.tube.tolerance = this.tolerance;
    return this.tube.stepGently(this.dt);
  }

  // Learns from all work the GPU is given how fast it is.
  watch(slices) {
    const { gl } = this.glx;
    this.credit -= slices * this.sliceMs;
    this.spent += slices * this.sliceMs;
    this.parts.push({ slices, sent: performance.now(), sync: gl.fenceSync(gl.SYNC_GPU_COMMANDS_COMPLETE, 0) });
    gl.flush();
    if (this.parts.length === 1) this.timer = setTimeout(() => this.look(), 1);
  }

  look() {
    const { gl } = this.glx;
    const { parts, gpu } = this;
    const now = performance.now();
    let slices = 0;
    let since = this.doneAt;
    while (parts.length > 0 && gl.getSyncParameter(parts[0].sync, gl.SYNC_STATUS) === gl.SIGNALED) {
      const part = parts.shift();
      gl.deleteSync(part.sync);
      // Work begins when it comes, or once that before it is done.
      if (slices === 0) since = Math.max(since, part.sent + NOTICE);
      slices += part.slices;
      this.doneAt = now;
    }
    if (slices > 0) {
      const cost = Math.min(Math.max(0.2, now - since) / slices / this.tube.target, 3 * gpu.cost);
      gpu.cost += (cost - gpu.cost) * (cost < gpu.cost ? 0.4 : 0.2);
    }
    if (parts.length === 0 || gl.isContextLost()) return;
    gl.flush(); // or Chrome would not look at the fences again
    this.timer = setTimeout(() => this.look(), 1);
  }

  // Taken in when the next tick begins; this one may be half done.
  retireMarks() {
    this.retiring = true;
  }

  get moment() {
    return this.tube.latest || this.tube;
  }

  takeMoments() {
    return this.tube.takeReports();
  }

  countAlong(all, marked, binWidth, moment) {
    this.tube.countAlong(all, marked, binWidth, moment);
  }

  meanMark(moment) {
    return this.tube.meanMark(moment);
  }

  draw(layout, target, ratio) {
    this.tube.draw(layout, target, ratio);
    if (this.hurry) this.watch(1);
  }

  dispose() {
    const { gl } = this.glx;
    clearTimeout(this.timer);
    this.parts.forEach(({ sync }) => gl.deleteSync(sync));
    this.tube.dispose();
  }
}
