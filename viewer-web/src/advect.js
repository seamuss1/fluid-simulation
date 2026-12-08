// Scalar/colour advection shared by the grid solvers.
//
// The caller supplies GLSL that defines `vec2 velocityAt(vec2 uv)` in uv units
// per unit time. Back-tracing uses a midpoint (RK2) step. With `highOrder`
// the field is advanced with the MacCormack scheme (Selle et al. 2008): a
// forward and a reversed semi-Lagrangian pass estimate the interpolation
// error, which is removed and then limited to the local source range so the
// correction cannot create new extrema.

const HEADER = `#version 300 es
precision highp float;
precision highp sampler2D;
in vec2 vUv;
out vec4 fragColor;
uniform sampler2D uSource;
uniform float uDt;
uniform float uDissipation;
`;

const TRACE = `
vec2 trace(vec2 uv, float dt) {
  vec2 mid = uv - 0.5 * dt * velocityAt(uv);
  return uv - dt * velocityAt(mid);
}
`;

export function createAdvection(glx, velocityGLSL) {
  const advectProgram = glx.program(`${HEADER}${velocityGLSL}${TRACE}
void main() {
  fragColor = texture(uSource, trace(vUv, uDt)) * uDissipation;
}`);

  const correctProgram = glx.program(`${HEADER}
uniform sampler2D uForward;
uniform sampler2D uBackward;
uniform vec2 uSourceTexel;
${velocityGLSL}${TRACE}
void main() {
  vec2 back = trace(vUv, uDt);
  vec2 base = (floor(back / uSourceTexel - 0.5) + 0.5) * uSourceTexel;
  vec4 a = texture(uSource, base);
  vec4 b = texture(uSource, base + vec2(uSourceTexel.x, 0.0));
  vec4 c = texture(uSource, base + vec2(0.0, uSourceTexel.y));
  vec4 d = texture(uSource, base + uSourceTexel);
  vec4 corrected = texture(uForward, vUv) + 0.5 * (texture(uSource, vUv) - texture(uBackward, vUv));
  fragColor = clamp(corrected, min(min(a, b), min(c, d)), max(max(a, b), max(c, d))) * uDissipation;
}`);

  return {
    // `field` is a ping-pong pair; `scratchA`/`scratchB` are same-size targets.
    advect(field, scratchA, scratchB, uniforms, dt, dissipation, highOrder) {
      if (!highOrder) {
        glx.draw(advectProgram, { ...uniforms, uSource: field, uDt: dt, uDissipation: dissipation }, field.write);
        field.swap();
        return;
      }
      glx.draw(advectProgram, { ...uniforms, uSource: field, uDt: dt, uDissipation: 1 }, scratchA);
      glx.draw(advectProgram, { ...uniforms, uSource: scratchA, uDt: -dt, uDissipation: 1 }, scratchB);
      glx.draw(correctProgram, {
        ...uniforms,
        uSource: field,
        uForward: scratchA,
        uBackward: scratchB,
        uDt: dt,
        uDissipation: dissipation,
        uSourceTexel: [1 / field.width, 1 / field.height],
      }, field.write);
      field.swap();
    },
    dispose() {
      glx.dispose(advectProgram, correctProgram);
    },
  };
}

// Colour ramps used by the scientific views.
export const COLORMAPS = `
vec3 ramp5(float t, vec3 a, vec3 b, vec3 c, vec3 d, vec3 e) {
  t = clamp(t, 0.0, 1.0) * 4.0;
  if (t < 1.0) return mix(a, b, t);
  if (t < 2.0) return mix(b, c, t - 1.0);
  if (t < 3.0) return mix(c, d, t - 2.0);
  return mix(d, e, t - 3.0);
}
// Dark-to-bright sequential map for heat and speed.
vec3 heatMap(float t) {
  return ramp5(t, vec3(0.02, 0.02, 0.07), vec3(0.30, 0.06, 0.42), vec3(0.78, 0.20, 0.34),
    vec3(0.98, 0.56, 0.16), vec3(1.0, 0.96, 0.72));
}
vec3 speedMap(float t) {
  return ramp5(t, vec3(0.03, 0.04, 0.10), vec3(0.10, 0.25, 0.55), vec3(0.10, 0.62, 0.62),
    vec3(0.62, 0.86, 0.36), vec3(1.0, 0.95, 0.55));
}
// Diverging map with a dark neutral, for signed quantities such as vorticity.
vec3 signedMap(float t) {
  float m = clamp(abs(t), 0.0, 1.0);
  vec3 warm = mix(vec3(0.85, 0.28, 0.10), vec3(1.0, 0.86, 0.52), m);
  vec3 cool = mix(vec3(0.10, 0.36, 0.86), vec3(0.58, 0.92, 1.0), m);
  return mix(vec3(0.025, 0.03, 0.045), t > 0.0 ? warm : cool, pow(m, 0.8));
}
vec3 filmic(vec3 x) {
  return clamp((x * (2.25 * x + 0.03)) / (x * (2.43 * x + 0.59) + 0.14), 0.0, 1.0);
}
`;
