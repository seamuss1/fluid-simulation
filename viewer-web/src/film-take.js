// A second copy of a scene, on a canvas and a graphics context of its own,
// computed tick by tick however long that takes; and a whole film made with one.
// Used by film.js, and the copy alone by ../../remote/runner.mjs.

import { FULLSCREEN_VERTEX, GLX } from "./gl.js";
import { FRAME_RATE, FilmEncoder, caughtUp, chooseSetup, pause } from "./film-encoder.js";

const DRAWS_PER_BATCH = 16;

const SIZES = { float: 1, vec2: 2, vec3: 3, vec4: 4, int: 1, ivec2: 2 };

// Calls instead of brackets: list[k + 1] becomes listAt(k + 1).
function callInstead(source, list) {
  let out = "";
  let at = 0;
  for (;;) {
    const found = source.slice(at).search(new RegExp(`\\b${list}\\[`));
    if (found < 0) return out + source.slice(at);
    const open = at + found + list.length;
    let end = open;
    for (let depth = 0; ; end += 1) {
      if (source[end] === "[") depth += 1;
      if (source[end] === "]" && (depth -= 1) === 0) break;
    }
    out += `${source.slice(at, open)}At(${callInstead(source.slice(open + 1, end), list)})`;
    at = end + 1;
  }
}

// Hands work to the GPU in small batches. One tick of a very fine grid takes
// long enough that Windows would take it for a hang if it arrived in one piece.
class SteadyGLX extends GLX {
  offline = true;
  draws = 0;

  // Drivers compile a second version of a shader with its current constants
  // built in, and switch between the two when it suits them. They round
  // differently in the last digit, and a turbulent flow turns that into another
  // film. So full-screen passes get their constants through the vertex shader,
  // where the driver cannot take them for constants: single values share the
  // slots, lists have their own, and a list too long for that goes in a texture.
  program(fragment, vertex = FULLSCREEN_VERTEX) {
    if (vertex !== FULLSCREEN_VERTEX) return super.program(fragment, vertex);
    const names = [];
    const slots = []; // how full each is, and of what
    const tables = [];
    let declared = "";
    let copied = "";
    const carry = (type, name, array, place) => {
      names.push(name);
      declared += `uniform ${type} given_${name}${array};\n`;
      copied += `${place} = given_${name};\n`;
    };
    let steady = fragment.replace(/^uniform (float|int|ivec2|vec[234]) (\w+);(?=[ \t]*(\/\/.*)?$)/gm, (line, type, name) => {
      const kind = type.startsWith("i") ? "ivec4" : "vec4";
      let slot = slots.findIndex((one) => one.kind === kind && one.used + SIZES[type] <= 4);
      if (slot < 0) slot = slots.push({ kind, used: 0 }) - 1;
      const place = `steady${slot}.${"xyzw".slice(slots[slot].used, slots[slot].used + SIZES[type])}`;
      slots[slot].used += SIZES[type];
      carry(type, name, "", place);
      return `${names.length === 1 ? "@slots@" : ""}#define ${name} ${place}`;
    });
    const through = slots.map(({ kind }, slot) => `flat DIRECTION highp ${kind} steady${slot};\n`).join("");
    steady = steady.replace("@slots@", through.replaceAll("DIRECTION", "in"));
    declared += through.replaceAll("DIRECTION", "out");
    let room = this.gl.getParameter(this.gl.MAX_VARYING_VECTORS) - 1 - slots.length; // one is the position
    for (const [line, type, name, length] of [...steady.matchAll(/^uniform (float|int|ivec2|vec[234]) (\w+)\[(\d+)\];/gm)]) {
      if (length <= room) {
        room -= length;
        carry(type, name, `[${length}]`, name);
        declared += `flat out ${type} ${name}[${length}];\n`;
        steady = steady.replace(line, `flat in ${type} ${name}[${length}];`);
      } else if (type === "vec4") {
        tables.push({ name, data: new Float32Array(4 * length), texture: this.texture(Number(length), 1, { format: "rgba32f", filter: "nearest" }) });
        const [before, after] = steady.split(line);
        steady = `${before}uniform highp sampler2D ${name}Table;\nvec4 ${name}At(int k) { return texelFetch(${name}Table, ivec2(k, 0), 0); }${callInstead(after, name)}`;
      }
    }
    const program = super.program(steady, vertex.replace("void main() {", `${declared}void main() {`).replace(/\}$/, `${copied}}`));
    for (const name of names) {
      const uniform = program.uniforms.get(`given_${name}`);
      if (uniform) program.uniforms.set(name, uniform);
    }
    return tables.length > 0 ? { ...program, tables } : program;
  }

  use(program, values = {}) {
    if (!program.tables) {
      super.use(program, values);
      return;
    }
    const all = { ...values };
    for (const { name, data, texture } of program.tables) {
      if (values[name]) {
        data.set(values[name]);
        this.upload(texture, data.length / 4, 1, "rgba32f", data);
      }
      all[`${name}Table`] = texture;
    }
    super.use(program, all);
  }

  draw(program, values, target) {
    super.draw(program, values, target);
    this.draws += 1;
    if (this.draws % DRAWS_PER_BATCH !== 0) return;
    // While a scene is being built only the page itself can wait for the GPU.
    if (this.opening) this.wait();
    else this.gl.flush();
  }
}

export class SceneCopy {
  constructor({ definition, params, tier, width, height }) {
    Object.assign(this, { definition, params: { ...params }, tier, width, height });
    this.stopped = false;
    this.opening = []; // see runOpening in gl.js
    this.canvas = document.createElement("canvas");
    this.canvas.width = width;
    this.canvas.height = height;
    // Browsers draw a broken picture where the graphics context is gone.
    this.canvas.addEventListener("webglcontextlost", (event) => {
      event.preventDefault();
      this.canvas.remove();
    });
  }

  // Resolves with the scene ready for its first picture, unless `stopped` was
  // set meanwhile.
  async open() {
    const { canvas, width, height, tier, params } = this;
    const gl = canvas.getContext("webgl2", { alpha: false, antialias: false, depth: false, stencil: false, powerPreference: "high-performance" });
    if (!gl?.getExtension("EXT_color_buffer_float")) throw new Error("The browser gave no second graphics context.");
    const glx = new SteadyGLX(gl);
    Object.assign(this, { gl, glx });
    await this.definition.prepare?.(glx);
    await this.beforeScene(glx);
    if (this.stopped) return;
    this.building = glx.opening = true;
    this.instance = this.definition.create({ gl, glx, canvas, tier, aspect: width / height, params, offline: true, opening: this.opening });
    glx.opening = false;
    if (gl.getError() === gl.OUT_OF_MEMORY) throw new Error("Out of graphics memory.");
    this.building = false;
    await this.warmUp();
  }

  beforeScene() {}

  // Works through the ticks that the scene wants behind it before its next
  // picture: at the start, and after a reset or a choice that begins it anew.
  async warmUp() {
    const { gl, glx, opening } = this;
    let drawn = 0;
    while (opening.length > 0) {
      if (glx.draws > drawn) await caughtUp(gl);
      drawn = glx.draws;
      await pause(0); // the person may want to stop
      if (this.stopped) return;
      await opening.shift()();
    }
  }

  setParam(id, value) {
    Object.assign(this.params, this.instance.paramDefaults?.(id, value), { [id]: value });
    this.instance.setParam(id, value);
  }

  // Wait for one tick before the next: a heavy scene gives the GPU its work in
  // parts.
  async step() {
    if (this.opening.length > 0) await this.warmUp();
    return this.instance.step(1 / FRAME_RATE);
  }

  explain(error) {
    if (this.gl?.isContextLost()) return "The graphics driver was reset, or ran out of memory.";
    // While buffers are being made, what goes wrong is nearly always memory.
    if (this.building || error instanceof RangeError) return `There is not enough memory for this film. Choose ${this.definition.lighter || "a lower quality"} or a smaller picture.`;
    return error.message;
  }

  close() {
    this.canvas.remove();
    this.gl?.getExtension("WEBGL_lose_context")?.loseContext();
  }
}

export class Take extends SceneCopy {
  constructor({ frames, ...copy }) {
    super(copy);
    this.frames = frames;
    this.done = 0;
  }

  async beforeScene(glx) {
    const setup = await chooseSetup(this.width, this.height);
    if (this.stopped) return;
    this.building = true;
    this.encoder = new FilmEncoder(glx, this.width, this.height, setup);
  }

  hold() {
    this.held ||= new Promise((resolve) => { this.release = resolve; });
  }

  goOn() {
    this.release?.();
    this.held = null;
  }

  stop({ keep }) {
    this.stopped = true;
    this.keep = keep;
    this.goOn();
  }

  // Calls back after every frame. Resolves to the finished film, or to null if
  // it was stopped and not kept. Throws an error fit to be shown, with the part
  // that could be saved as its `film`.
  async run(onFrame) {
    try {
      await this.open();
      while (this.done < this.frames && !this.stopped) {
        await this.step();
        this.instance.render(this.done / FRAME_RATE);
        await this.encoder.add();
        this.done += 1;
        onFrame();
        await this.held;
      }
      if (this.stopped && !this.keep) {
        await this.encoder?.store.remove();
        return null;
      }
      return this.wrap(await this.encoder.finish());
    } catch (error) {
      const shown = new Error(this.explain(error), { cause: error });
      if (this.encoder?.samples.length > 0) shown.film = await this.encoder.salvage().then((blob) => this.wrap(blob), () => null);
      if (!shown.film) await this.encoder?.store.remove();
      throw shown;
    } finally {
      this.encoder?.close();
      this.close();
    }
  }

  wrap(blob) {
    const { width, height, encoder } = this;
    return { blob, width, height, seconds: encoder.samples.length / FRAME_RATE, remove: () => encoder.store.remove() };
  }
}
