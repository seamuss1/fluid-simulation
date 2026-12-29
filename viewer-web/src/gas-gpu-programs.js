// The shader programs of the GPU gas and its picture. They live as long as the
// graphics context, so that a second tube finds them ready. A source is
// { fragment, vertex, outputs, given }, with `outputs` where a pass writes several.

export const HEAD = `#version 300 es
precision highp float;
precision highp int;
precision highp sampler2D;
`;

const programs = new WeakMap(); // GLX -> source -> program

export function programOf(glx, source) {
  if (!programs.has(glx)) programs.set(glx, new Map());
  const known = programs.get(glx);
  if (!known.has(source)) {
    const program = glx.program(source.fragment, source.vertex);
    for (const name of source.given || []) {
      const uniform = program.uniforms.get(`given_${name}`);
      if (uniform) program.uniforms.set(name, uniform);
    }
    known.set(source, program);
  }
  return known.get(source);
}

// A pass over a whole picture. Its constants take the way through the vertex
// shader: drivers at times build a second version of a fragment shader around
// the constants of the moment, which rounds differently in the last digit, and
// then no run of the gas repeats exactly.
export function wholePicture(source) {
  const given = [];
  let declared = "";
  const fragment = source.fragment.replace(/^uniform (float|int|ivec2|vec[234]) ([\w, ]+);/gm, (line, type, list) => {
    const names = list.split(", ");
    given.push(...names);
    declared += `uniform ${type} ${names.map((name) => `given_${name}`).join(", ")};\nflat out ${type} ${list};\n`;
    return `flat in ${type} ${list};`;
  });
  const vertex = `#version 300 es
${declared}void main() {
  gl_Position = vec4(vec2(float((gl_VertexID << 1) & 2), float(gl_VertexID & 2)) * 2.0 - 1.0, 0.0, 1.0);
${given.map((name) => `  ${name} = given_${name};`).join("\n")}
}`;
  return { ...source, fragment, vertex, given };
}

// Resolves when the GPU has done everything asked of it so far. Messages to
// itself let the page look again at once, timers would add some ms each time.
// Chrome notices the second of two fences 130 ms late unless flushed again.
export function idle(gl) {
  const sync = gl.fenceSync(gl.SYNC_GPU_COMMANDS_COMPLETE, 0);
  return new Promise((done, failed) => {
    const { port1, port2 } = new MessageChannel();
    port1.onmessage = () => {
      const lost = gl.isContextLost();
      gl.flush();
      if (!lost && gl.getSyncParameter(sync, gl.SYNC_STATUS) !== gl.SIGNALED) {
        port2.postMessage(0);
        return;
      }
      port1.close();
      gl.deleteSync(sync);
      if (lost) failed(new Error("The graphics context was lost."));
      else done();
    };
    port2.postMessage(0);
  });
}

const pause = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

// Compiles all `sources` without holding up the page. Built one by one, each
// when first needed, they would stop it for more than half a second in total.
export async function compile(glx, sources) {
  const { gl } = glx;
  const missing = sources.filter((source) => !programs.get(glx)?.has(source));
  if (missing.length === 0) return;
  const parallel = gl.getExtension("KHR_parallel_shader_compile");
  if (parallel) {
    // Started together they are compiled side by side, and the browser
    // remembers the outcome for the proper programs below.
    const started = missing.map(({ fragment, vertex }) => {
      const program = gl.createProgram();
      const shaders = [[gl.VERTEX_SHADER, vertex], [gl.FRAGMENT_SHADER, fragment]].map(([type, text]) => {
        const shader = gl.createShader(type);
        gl.shaderSource(shader, text);
        gl.compileShader(shader);
        gl.attachShader(program, shader);
        return shader;
      });
      gl.linkProgram(program);
      return { program, shaders };
    });
    gl.flush();
    while (!gl.isContextLost() && !started.every(({ program }) => gl.getProgramParameter(program, parallel.COMPLETION_STATUS_KHR))) await pause(4);
    for (const { program, shaders } of started) {
      shaders.forEach((shader) => gl.deleteShader(shader));
      gl.deleteProgram(program);
    }
  }
  for (const source of missing) {
    programOf(glx, source);
    await pause(0);
  }
  // Direct3D compiles for several outputs only when such a pass first draws, and
  // no picture reaches the screen meanwhile. So some get through after each.
  for (const source of missing.filter(({ outputs }) => outputs > 1)) {
    const dot = glx.target(1, 1, { filter: "nearest", attachments: source.outputs });
    gl.activeTexture(gl.TEXTURE0);
    gl.bindTexture(gl.TEXTURE_2D, null);
    gl.useProgram(programOf(glx, source).program);
    gl.drawArrays(gl.TRIANGLES, 0, 3);
    glx.dispose(dot);
    await idle(gl);
    await pause(40);
  }
}
