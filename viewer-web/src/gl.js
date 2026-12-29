// Thin WebGL2 layer shared by every scene: typed uniform setting, render
// targets (single, ping-pong, and multiple-render-target), and a block
// reduction used for diagnostics that must not read a whole field back.

export const FULLSCREEN_VERTEX = `#version 300 es
precision highp float;
out vec2 vUv;
void main() {
  vec2 pos = vec2(float((gl_VertexID << 1) & 2), float(gl_VertexID & 2));
  vUv = pos;
  gl_Position = vec4(pos * 2.0 - 1.0, 0.0, 1.0);
}`;

const FORMATS = {
  r8: ["R8", "RED", "UNSIGNED_BYTE"],
  rgba8: ["RGBA8", "RGBA", "UNSIGNED_BYTE"],
  r16f: ["R16F", "RED", "HALF_FLOAT"],
  rg16f: ["RG16F", "RG", "HALF_FLOAT"],
  rgba16f: ["RGBA16F", "RGBA", "HALF_FLOAT"],
  r32f: ["R32F", "RED", "FLOAT"],
  rg32f: ["RG32F", "RG", "FLOAT"],
  rgba32f: ["RGBA32F", "RGBA", "FLOAT"],
};

const REDUCE_BLOCK = 32;

const REDUCE_FRAGMENT = `#version 300 es
precision highp float;
precision highp sampler2D;
uniform sampler2D uSource;
uniform ivec2 uSize;
uniform int uMode;
out vec4 fragColor;
void main() {
  ivec2 base = ivec2(gl_FragCoord.xy) * ${REDUCE_BLOCK};
  vec4 acc = vec4(0.0);
  for (int j = 0; j < ${REDUCE_BLOCK}; j++) {
    for (int i = 0; i < ${REDUCE_BLOCK}; i++) {
      ivec2 p = base + ivec2(i, j);
      if (p.x >= uSize.x || p.y >= uSize.y) continue;
      vec4 value = texelFetch(uSource, p, 0);
      if (uMode == 0) {
        acc += value;
      } else {
        // (sum |r|, max |r|, sum |g|, max |g|)
        acc.x += abs(value.r);
        acc.y = max(acc.y, abs(value.r));
        acc.z += abs(value.g);
        acc.w = max(acc.w, abs(value.g));
      }
    }
  }
  fragColor = acc;
}`;

export class GLX {
  constructor(gl) {
    this.gl = gl;
    this.floatLinear = Boolean(gl.getExtension("OES_texture_float_linear"));
    this.vao = gl.createVertexArray();
    gl.bindVertexArray(this.vao);
    gl.disable(gl.DEPTH_TEST);
    gl.disable(gl.BLEND);
    gl.pixelStorei(gl.UNPACK_ALIGNMENT, 1);
    gl.pixelStorei(gl.PACK_ALIGNMENT, 1);
    this.reduceProgram = null;
    this.reduceTargets = new Map();
  }

  program(fragmentSource, vertexSource = FULLSCREEN_VERTEX) {
    const gl = this.gl;
    const program = gl.createProgram();
    const shaders = [
      this.compile(gl.VERTEX_SHADER, vertexSource),
      this.compile(gl.FRAGMENT_SHADER, fragmentSource),
    ];
    shaders.forEach((shader) => gl.attachShader(program, shader));
    gl.linkProgram(program);
    if (!gl.getProgramParameter(program, gl.LINK_STATUS)) {
      throw new Error(gl.getProgramInfoLog(program) || "Shader program failed to link.");
    }
    shaders.forEach((shader) => gl.deleteShader(shader));

    const uniforms = new Map();
    const count = gl.getProgramParameter(program, gl.ACTIVE_UNIFORMS);
    for (let index = 0; index < count; index += 1) {
      const info = gl.getActiveUniform(program, index);
      if (!info) continue;
      const name = info.name.replace(/\[0\]$/, "");
      uniforms.set(name, { location: gl.getUniformLocation(program, name), type: info.type });
    }
    return { program, uniforms };
  }

  compile(type, source) {
    const gl = this.gl;
    const shader = gl.createShader(type);
    gl.shaderSource(shader, source);
    gl.compileShader(shader);
    if (!gl.getShaderParameter(shader, gl.COMPILE_STATUS)) {
      const log = gl.getShaderInfoLog(shader) || "Shader failed to compile.";
      gl.deleteShader(shader);
      throw new Error(log);
    }
    return shader;
  }

  // Sampler uniforms accept a WebGLTexture, a target, or a ping-pong pair
  // (its read side); texture units are assigned in call order.
  use(program, values = {}) {
    const gl = this.gl;
    gl.useProgram(program.program);
    let unit = 0;
    for (const key in values) {
      const uniform = program.uniforms.get(key);
      if (!uniform) continue;
      const value = values[key];
      switch (uniform.type) {
        case gl.SAMPLER_2D: {
          const texture = value instanceof WebGLTexture ? value : (value.read ? value.read.texture : value.texture);
          gl.activeTexture(gl.TEXTURE0 + unit);
          gl.bindTexture(gl.TEXTURE_2D, texture);
          gl.uniform1i(uniform.location, unit);
          unit += 1;
          break;
        }
        case gl.FLOAT: gl.uniform1f(uniform.location, value); break;
        case gl.FLOAT_VEC2: gl.uniform2f(uniform.location, value[0], value[1]); break;
        case gl.FLOAT_VEC3: gl.uniform3f(uniform.location, value[0], value[1], value[2]); break;
        case gl.FLOAT_VEC4:
          // Longer arrays feed `uniform vec4 name[n]`.
          if (value.length > 4) gl.uniform4fv(uniform.location, value);
          else gl.uniform4f(uniform.location, value[0], value[1], value[2], value[3]);
          break;
        case gl.INT_VEC2: gl.uniform2i(uniform.location, value[0], value[1]); break;
        default: gl.uniform1i(uniform.location, value);
      }
    }
  }

  // Runs one full-screen pass into `target` (null = the canvas).
  draw(program, values, target) {
    const gl = this.gl;
    this.use(program, values);
    if (target) {
      gl.bindFramebuffer(gl.FRAMEBUFFER, target.fbo);
      gl.viewport(0, 0, target.width, target.height);
    } else {
      gl.bindFramebuffer(gl.FRAMEBUFFER, null);
      gl.viewport(0, 0, gl.drawingBufferWidth, gl.drawingBufferHeight);
    }
    gl.drawArrays(gl.TRIANGLES, 0, 3);
  }

  texture(width, height, { format = "rgba16f", filter = "linear", wrapS = "clamp", wrapT = "clamp", data = null } = {}) {
    const gl = this.gl;
    const [internal, base, type] = FORMATS[format];
    const texture = gl.createTexture();
    gl.bindTexture(gl.TEXTURE_2D, texture);
    const wantsLinear = filter === "linear" && (!format.endsWith("32f") || this.floatLinear);
    const mode = wantsLinear ? gl.LINEAR : gl.NEAREST;
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MIN_FILTER, mode);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MAG_FILTER, mode);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_S, wrapS === "repeat" ? gl.REPEAT : gl.CLAMP_TO_EDGE);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_T, wrapT === "repeat" ? gl.REPEAT : gl.CLAMP_TO_EDGE);
    // Float data may be uploaded to half-float storage; the driver converts.
    const uploadType = data instanceof Float32Array ? gl.FLOAT : gl[type];
    gl.texImage2D(gl.TEXTURE_2D, 0, gl[internal], width, height, 0, gl[base], uploadType, data);
    return texture;
  }

  upload(texture, width, height, format, data) {
    const gl = this.gl;
    const [internal, base, type] = FORMATS[format];
    gl.bindTexture(gl.TEXTURE_2D, texture);
    const uploadType = data instanceof Float32Array ? gl.FLOAT : gl[type];
    gl.texImage2D(gl.TEXTURE_2D, 0, gl[internal], width, height, 0, gl[base], uploadType, data);
  }

  // `attachments` > 1 creates a multiple-render-target framebuffer.
  target(width, height, options = {}) {
    const gl = this.gl;
    const attachments = options.attachments || 1;
    const textures = [];
    const fbo = gl.createFramebuffer();
    gl.bindFramebuffer(gl.FRAMEBUFFER, fbo);
    for (let index = 0; index < attachments; index += 1) {
      const data = options.data ? options.data[index] ?? null : null;
      const texture = this.texture(width, height, { ...options, data: attachments > 1 ? data : options.data || null });
      gl.framebufferTexture2D(gl.FRAMEBUFFER, gl.COLOR_ATTACHMENT0 + index, gl.TEXTURE_2D, texture, 0);
      textures.push(texture);
    }
    gl.drawBuffers(textures.map((_, index) => gl.COLOR_ATTACHMENT0 + index));
    if (gl.checkFramebufferStatus(gl.FRAMEBUFFER) !== gl.FRAMEBUFFER_COMPLETE) {
      throw new Error(`A ${options.format || "rgba16f"} render target is not supported on this GPU.`);
    }
    if (!options.data) {
      gl.viewport(0, 0, width, height);
      gl.clearColor(0, 0, 0, 0);
      gl.clear(gl.COLOR_BUFFER_BIT);
    }
    return { fbo, texture: textures[0], textures, width, height, format: options.format || "rgba16f" };
  }

  double(width, height, options = {}) {
    const pair = {
      width,
      height,
      read: this.target(width, height, options),
      write: this.target(width, height, options),
      swap() {
        const previous = pair.read;
        pair.read = pair.write;
        pair.write = previous;
      },
    };
    return pair;
  }

  dispose(...resources) {
    const gl = this.gl;
    for (const resource of resources) {
      if (!resource) continue;
      if (resource instanceof WebGLTexture) {
        gl.deleteTexture(resource);
      } else if (resource.read) {
        this.dispose(resource.read, resource.write);
      } else if (resource.fbo) {
        gl.deleteFramebuffer(resource.fbo);
        resource.textures.forEach((texture) => gl.deleteTexture(texture));
      } else if (resource.program) {
        gl.deleteProgram(resource.program);
      }
    }
  }

  // Holds the page until the GPU has done everything it was given.
  wait() {
    const gl = this.gl;
    const bound = gl.getParameter(gl.FRAMEBUFFER_BINDING);
    gl.bindFramebuffer(gl.FRAMEBUFFER, null);
    gl.readPixels(0, 0, 1, 1, gl.RGBA, gl.UNSIGNED_BYTE, new Uint8Array(4));
    gl.bindFramebuffer(gl.FRAMEBUFFER, bound);
  }

  // Reads a whole float target. Only for validation and small diagnostics.
  readPixels(target, attachment = 0) {
    const gl = this.gl;
    gl.bindFramebuffer(gl.FRAMEBUFFER, target.fbo);
    gl.readBuffer(gl.COLOR_ATTACHMENT0 + attachment);
    const pixels = new Float32Array(target.width * target.height * 4);
    gl.readPixels(0, 0, target.width, target.height, gl.RGBA, gl.FLOAT, pixels);
    gl.readBuffer(gl.COLOR_ATTACHMENT0);
    return pixels;
  }

  // Sums a field on the GPU in 32x32 blocks and reads back only the block
  // totals. mode "sum": per-channel totals. mode "abs": mean/max of |r|, |g|.
  reduce(texture, width, height, mode = "sum") {
    const gl = this.gl;
    this.reduceProgram ||= this.program(REDUCE_FRAGMENT);
    const reducedWidth = Math.ceil(width / REDUCE_BLOCK);
    const reducedHeight = Math.ceil(height / REDUCE_BLOCK);
    const key = `${reducedWidth}x${reducedHeight}`;
    let target = this.reduceTargets.get(key);
    if (!target) {
      target = this.target(reducedWidth, reducedHeight, { format: "rgba32f", filter: "nearest" });
      this.reduceTargets.set(key, target);
    }
    this.draw(this.reduceProgram, { uSource: texture, uSize: [width, height], uMode: mode === "sum" ? 0 : 1 }, target);
    const pixels = this.readPixels(target);
    const result = [0, 0, 0, 0];
    for (let index = 0; index < pixels.length; index += 4) {
      if (mode === "sum") {
        for (let channel = 0; channel < 4; channel += 1) result[channel] += pixels[index + channel];
      } else {
        result[0] += pixels[index];
        result[1] = Math.max(result[1], pixels[index + 1]);
        result[2] += pixels[index + 2];
        result[3] = Math.max(result[3], pixels[index + 3]);
      }
    }
    if (mode !== "sum") {
      const cells = width * height;
      return { meanR: result[0] / cells, maxR: result[1], meanG: result[2] / cells, maxG: result[3] };
    }
    return result;
  }
}

export const clamp = (value, min, max) => Math.min(max, Math.max(min, value));
export const mix = (a, b, t) => a + (b - a) * t;

// Small deterministic generator, so that scripted input repeats after a reset.
export function createRandom(seed) {
  let state = seed >>> 0;
  return () => {
    state = (state + 0x6d2b79f5) >>> 0;
    let t = Math.imul(state ^ (state >>> 15), 1 | state);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

const PORTION = 100; // ms of work the GPU gets at a time while a scene opens
const PATIENCE = 2500; // ms after which a slow computer goes without the rest

// Runs the ticks that a scene wants behind it before its first picture. They
// must be the last thing a scene does while it is being created: a film takes
// them over (film-take.js), so that the page stays responsive. Live the page
// waits for them, in portions: a slow graphics card that got them all at once
// would be taken for stuck by the system, and reset. The last tick always runs.
export function runOpening({ glx, opening }, ticks, tick) {
  let queued = 0;
  let portion = 1;
  const started = performance.now();
  let since = started;
  if (opening) opening.length = 0; // a scene that starts again has no use for the old ones
  for (let index = 0; index < ticks; index += 1) {
    if (opening) {
      opening.push(() => tick(index));
      continue;
    }
    if (since - started > PATIENCE && index < ticks - 1) continue;
    tick(index);
    queued += 1;
    if (queued < portion) continue;
    glx.wait();
    const now = performance.now();
    portion = Math.max(1, Math.floor((PORTION * queued) / Math.max(now - since, 0.1)));
    since = now;
    queued = 0;
  }
}
