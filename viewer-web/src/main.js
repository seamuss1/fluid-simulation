// Fluid Lab shell: one WebGL2 context, one scene mounted at a time, a fixed
// 60 Hz simulation clock, and a quality governor that fits the workload to
// whichever GPU the browser was given.

import { GLX } from "./gl.js";
import { FILM_TIERS, TIERS, tierIndexById, classifyRenderer, createGovernor, graphicsAdvice } from "./quality.js";
import { candleScene } from "./scenes/candle.js";
import { convectionScene } from "./scenes/convection.js";
import { shearScene } from "./scenes/shear.js";
import { paintScene } from "./scenes/paint.js";
import { sparksScene } from "./scenes/sparks.js";
import { tunnelScene } from "./scenes/tunnel.js";
import { rippleScene } from "./scenes/ripple.js";
import { gasScene } from "./scenes/gas.js";
import { pourScene } from "./scenes/pour.js";
import { runValidation } from "./validate.js";
import { RemoteSession } from "./remote-client.js";
import { createFilmMode } from "./film.js";
import { createGraphicsHelp } from "./graphics-help.js";
import { SceneCopy } from "./film-take.js";

const byId = (id) => document.getElementById(id);
const canvas = byId("sim-canvas");
const stage = byId("stage");
const status = byId("status");
const notice = byId("notice");
const playHint = byId("play-hint");

const scenes = [
  tunnelScene,
  candleScene,
  convectionScene,
  shearScene,
  rippleScene,
  gasScene,
  paintScene,
  sparksScene,
  pourScene,
];
const LEGACY_SCENE_IDS = { "flow-paint": "paint", "wave-tank": "ripple", "pour-spill": "pour" };
const FIXED_STEP = 1 / 60;
const MAX_STEPS_PER_FRAME = 3;
const QUALITY_KEY = "fluidlab.quality";

const query = new URLSearchParams(location.search);
const motionQuery = window.matchMedia("(prefers-reduced-motion: reduce)");

let gl = null;
let glx = null;
let gpuMonitor = null;
let fatal = null;
let scene = null;
let instance = null;
let env = null;
let paused = motionQuery.matches;
// True while the pause comes from the reduced-motion preference rather than
// from the user. The first deliberate interaction then starts the scene, so
// it never looks broken.
let heldForMotion = paused;
let accumulator = 0;
let lastFrame = performance.now();
let fps = 0;
let ticksThisSecond = 0;
let ticksPerSecond = 60;
let lastSecond = performance.now();
let lastPanelUpdate = 0;
let lastGpuSample = 0;
let framesSinceProbe = 0;
let probedGpuMs = NaN;
const probePixel = new Uint8Array(4);
let resizeTimer = 0;
let softwareRendering = false;
let remote = null; // set when another machine's GPU runs the simulation
let afterRender = null; // set when this page is that other machine
let workPerSecond = 0;
let graphics = null; // the chip in use, and the way to a faster one; see graphics-help.js
let film = null; // covers the stage while it renders or plays; see film.js
let wanted = null; // a scene's id, or "reset", from a click; see want()
let announced = false;
let openingMs = 0; // how long the page stood still the last time
const sceneParams = new Map();
const autoTierByScene = new Map();
const pointers = new Map();
const controlInputs = new Map();

// ---------------------------------------------------------------- GPU setup

function createContext() {
  const attributes = {
    alpha: false,
    antialias: false,
    depth: false,
    stencil: false,
    powerPreference: "high-performance",
    preserveDrawingBuffer: false,
  };
  let context = canvas.getContext("webgl2", { ...attributes, failIfMajorPerformanceCaveat: true });
  if (!context && !query.has("requireGpu")) {
    // No hardware path: run on the software rasteriser at the lowest tier
    // instead of refusing to start. Strict GPU mode never takes this branch.
    context = canvas.getContext("webgl2", attributes);
    softwareRendering = Boolean(context);
  }
  return context;
}

function fail(message, error) {
  fatal = message;
  paused = true;
  gpuMonitor?.stop();
  document.body.classList.add("unsupported");
  status.textContent = message;
  notice.textContent = message;
  notice.classList.add("is-visible", "is-error");
  if (error) console.error("[Fluid Lab]", error);
  window.FluidLab?.onFatal?.(message);
}

canvas.addEventListener("webglcontextlost", (event) => {
  event.preventDefault();
  if (gpuMonitor?.isStrict()) {
    fail("GPU requirement failed: the required GPU context was lost.");
    return;
  }
  fail("The graphics context was lost. Reload the page to continue.");
});

gl = createContext();
if (!gl) {
  fail(`This browser offered no WebGL2 graphics. ${graphicsAdvice("none", navigator.userAgent)}`);
} else if (!gl.getExtension("EXT_color_buffer_float")) {
  fail("This GPU cannot render to floating-point textures, which the solvers need.");
} else {
  try {
    gpuMonitor = window.FluidGpuRuntime?.createMonitor(gl);
    if (!gpuMonitor) throw new Error("GPU runtime telemetry did not load.");
    glx = new GLX(gl);
  } catch (error) {
    fail(`GPU requirement failed: ${error instanceof Error ? error.message : String(error)}`, error);
  }
}

// ------------------------------------------------------------------ quality

const rendererName = gpuMonitor?.telemetry.renderer.value || "";
const rendererClass = softwareRendering ? { kind: "software", tier: "low" } : classifyRenderer(rendererName);
let qualityMode = "auto";
{
  let stored = null;
  try {
    stored = localStorage.getItem(QUALITY_KEY);
  } catch {
    // Storage can be unavailable (private mode); the default still works.
  }
  const requested = query.get("quality") || stored;
  if (requested && (requested === "auto" || tierIndexById(requested) >= 0)) qualityMode = requested;
}
const governor = createGovernor({ index: tierIndexById(rendererClass.tier) });

function currentTierIndex() {
  return qualityMode === "auto" ? governor.state.index : tierIndexById(qualityMode);
}

function currentTier() {
  return TIERS[currentTierIndex()];
}

// --------------------------------------------------------------- scene shell

function paramsFor(definition) {
  if (!sceneParams.has(definition.id)) {
    const values = {};
    for (const control of definition.controls) {
      if (control.type !== "action") values[control.id] = control.value;
    }
    sceneParams.set(definition.id, values);
  }
  return sceneParams.get(definition.id);
}

function resizeCanvas() {
  const ratio = Math.min(window.devicePixelRatio || 1, remote ? 2 : currentTier().maxPixelRatio);
  const bounds = stage.getBoundingClientRect();
  const width = Math.max(1, Math.floor(bounds.width * ratio));
  const height = Math.max(1, Math.floor(bounds.height * ratio));
  if (canvas.width !== width || canvas.height !== height) {
    canvas.width = width;
    canvas.height = height;
  }
}

function makeEnv() {
  return { gl, glx, canvas, tier: currentTier(), aspect: canvas.width / canvas.height, params: paramsFor(scene) };
}

function mountScene() {
  if (fatal) return;
  const started = performance.now();
  try {
    instance?.dispose();
    instance = null;
    resizeCanvas();
    env = makeEnv();
    instance = remote ? remote.mount(scene, env, { quality: qualityMode, paused }) : scene.create(env);
    accumulator = 0;
    openingMs = performance.now() - started;
  } catch (error) {
    fail(`${scene.title} could not start: ${error instanceof Error ? error.message : String(error)}`, error);
  }
}

// Size or tier changed: let the scene adapt in place, or rebuild it.
function refitScene() {
  if (fatal || !instance || film.active) return;
  resizeCanvas();
  const next = makeEnv();
  try {
    if (instance.resize(next)) {
      env = next;
    } else {
      mountScene();
    }
  } catch (error) {
    fail(`${scene.title} could not resize: ${error instanceof Error ? error.message : String(error)}`, error);
  }
  film.refresh();
}

function selectScene(id, { updateUrl = true, params = null } = {}) {
  let next = scenes.find((candidate) => candidate.id === id) || scenes[0];
  if (next.cpuSolver && gpuMonitor?.isStrict()) {
    if (scene) return;
    next = scenes[0];
  }
  scene = next;
  if (qualityMode === "auto" && autoTierByScene.has(scene.id)) {
    governor.reset(autoTierByScene.get(scene.id));
  } else if (qualityMode === "auto") {
    governor.reset(tierIndexById(rendererClass.tier));
  }
  document.title = `${scene.title} · Fluid Lab`;
  document.body.style.setProperty("--accent", scene.accent);
  byId("scene-title").textContent = scene.title;
  byId("scene-method").textContent = scene.method;
  canvas.setAttribute("aria-label", `${scene.title} interactive simulation. ${scene.hint}.`);
  byId("about-what").textContent = scene.about.what;
  byId("about-how").textContent = scene.about.how;
  byId("about-where").textContent = scene.about.where;
  for (const button of document.querySelectorAll("[data-scene]")) {
    if (button.dataset.scene === scene.id) {
      button.setAttribute("aria-current", "page");
      // On a phone the list is a strip that can hide the current scene.
      button.scrollIntoView({ block: "nearest", inline: "center" });
    } else {
      button.removeAttribute("aria-current");
    }
  }
  playHint.textContent = scene.hint;
  playHint.classList.remove("is-dismissed");
  playHint.classList.toggle("is-top", scene.hintAt === "top");
  if (params) Object.assign(paramsFor(scene), params);
  buildControls();
  mountScene();
  updateQualityUi();
  updatePanel(true);
  film.refresh();
  if (updateUrl) syncUrl();
}

function syncUrl() {
  if (afterRender) return;
  const params = new URLSearchParams();
  if (remote) params.set("remote", "1");
  params.set("scene", scene.id);
  if (qualityMode !== "auto") params.set("quality", qualityMode);
  if (gpuMonitor?.isStrict()) params.set("requireGpu", gpuMonitor.telemetry.requirement.expectedRenderer);
  history.replaceState(null, "", `${location.pathname}?${params}`);
}

// ----------------------------------------------------------------- controls

function buildSceneList() {
  const list = byId("scene-list");
  const strict = gpuMonitor?.isStrict();
  for (const definition of scenes) {
    const button = document.createElement("button");
    button.type = "button";
    button.className = "scene-item";
    button.dataset.scene = definition.id;
    button.style.setProperty("--item-accent", definition.accent);
    button.innerHTML = `<span class="scene-item-title"></span><span class="scene-item-summary"></span><span class="scene-item-method"></span>`;
    button.children[0].textContent = definition.title;
    button.children[1].textContent = definition.summary;
    button.children[2].textContent = definition.method;
    if (definition.cpuSolver && strict) {
      button.disabled = true;
      button.title = `${definition.title} uses a CPU solver and is unavailable in strict GPU mode.`;
    }
    button.addEventListener("click", () => want(definition.id));
    list.append(button);
  }
}

function setParam(id, value) {
  const params = paramsFor(scene);
  // Some choices carry defaults for other controls (a body's default angle).
  const linked = instance?.paramDefaults?.(id, value);
  if (linked) {
    for (const key in linked) {
      params[key] = linked[key];
      controlInputs.get(key)?.sync(linked[key]);
    }
  }
  params[id] = value;
  instance?.setParam(id, value);
}

function buildControls() {
  const container = byId("controls");
  container.replaceChildren();
  controlInputs.clear();
  const params = paramsFor(scene);
  const actions = document.createElement("div");
  actions.className = "actions";

  for (const control of scene.controls) {
    if (control.type === "action") {
      const button = document.createElement("button");
      button.type = "button";
      button.className = control.primary ? "button button-primary" : "button";
      button.textContent = control.label;
      button.addEventListener("click", () => {
        dismissHint();
        instance?.action(control.id);
      });
      actions.append(button);
      continue;
    }

    const field = document.createElement("label");
    field.className = `field field-${control.type}`;
    const label = document.createElement("span");
    label.textContent = control.label;

    if (control.type === "toggle") {
      const input = document.createElement("input");
      input.type = "checkbox";
      input.setAttribute("role", "switch");
      input.checked = Boolean(params[control.id]);
      input.addEventListener("change", () => setParam(control.id, input.checked));
      const track = document.createElement("span");
      track.className = "switch";
      field.append(label, input, track);
      controlInputs.set(control.id, { sync: (value) => { input.checked = Boolean(value); } });
    } else if (control.type === "select") {
      const select = document.createElement("select");
      for (const [value, text] of control.options) select.append(new Option(text, value));
      select.value = params[control.id];
      select.addEventListener("change", () => setParam(control.id, select.value));
      field.append(label, select);
      controlInputs.set(control.id, { sync: (value) => { select.value = value; } });
    } else {
      const output = document.createElement("output");
      const input = document.createElement("input");
      input.type = "range";
      input.min = control.min;
      input.max = control.max;
      input.step = control.step || 1;
      input.value = params[control.id];
      const format = control.format || ((value) => String(value));
      output.textContent = format(Number(input.value));
      input.addEventListener("input", () => {
        output.textContent = format(Number(input.value));
        setParam(control.id, Number(input.value));
      });
      label.append(output);
      field.append(label, input);
      controlInputs.set(control.id, {
        sync: (value) => {
          input.value = value;
          output.textContent = format(Number(value));
        },
      });
    }
    container.append(field);
  }
  if (actions.children.length > 0) container.prepend(actions);
}

function buildQualitySelect() {
  const select = byId("quality-select");
  select.append(new Option("Automatic", "auto"));
  for (const tier of TIERS) select.append(new Option(`${tier.label} — ${tier.hint}`, tier.id));
  select.value = qualityMode;
  select.addEventListener("change", () => setQuality(select.value));
}

function setQuality(mode, { remember = true } = {}) {
  if (mode !== "auto" && tierIndexById(mode) < 0) return;
  qualityMode = mode;
  try {
    if (remember) localStorage.setItem(QUALITY_KEY, mode);
  } catch {
    // Not persisted; the choice still applies to this session.
  }
  if (mode === "auto") governor.reset(tierIndexById(rendererClass.tier));
  byId("quality-select").value = mode;
  if (remote) remote.setQuality(mode);
  else refitScene();
  updateQualityUi();
  syncUrl();
}

function updateQualityUi() {
  const tier = currentTier();
  const note = byId("quality-note");
  if (remote) {
    note.textContent = "The simulation runs on the remote GPU below and arrives as video.";
  } else if (scene?.cpuSolver) {
    note.textContent = `${scene.solverNote || "This scene's solver runs on the CPU."} ${tier.label} sets how finely it is computed and drawn.`;
  } else if (qualityMode === "auto") {
    note.textContent = `Automatic is using ${tier.label}. It starts from the detected GPU class and adjusts from measured GPU time.`;
  } else {
    note.textContent = `Fixed at ${tier.label}: ${tier.hint.toLowerCase()}.`;
  }
}

function showNotice(text, { lasting = false, seconds = 3.2 } = {}) {
  notice.textContent = text;
  notice.classList.add("is-visible");
  window.clearTimeout(showNotice.timer);
  if (lasting) return;
  showNotice.timer = window.setTimeout(() => notice.classList.remove("is-visible"), seconds * 1000);
}

function applyGovernorChange(index) {
  if (index == null) return;
  autoTierByScene.set(scene.id, index);
  showNotice(`Quality set to ${TIERS[index].label} for this GPU`);
  refitScene();
  updateQualityUi();
}

// ------------------------------------------------------------------- panel

function renderRows(list, rows) {
  // Rebuild only when the shape changes; otherwise update values in place.
  if (list.children.length !== rows.length * 2) {
    list.replaceChildren();
    for (const [label] of rows) {
      const term = document.createElement("dt");
      term.textContent = label;
      list.append(term, document.createElement("dd"));
    }
  }
  rows.forEach(([label, value], index) => {
    const term = list.children[index * 2];
    const detail = list.children[index * 2 + 1];
    if (term.textContent !== label) term.textContent = label;
    if (detail.textContent !== value) detail.textContent = value;
  });
}

function drawSeries(series) {
  const figure = byId("series");
  if (!series || series.values.length < 2) {
    figure.hidden = true;
    return;
  }
  figure.hidden = false;
  byId("series-label").textContent = series.label;
  const chart = byId("series-canvas");
  const context = chart.getContext("2d");
  const { width, height } = chart;
  const values = series.values;
  let min = Infinity;
  let max = -Infinity;
  for (const value of values) {
    min = Math.min(min, value);
    max = Math.max(max, value);
  }
  const span = Math.max(max - min, 0.2);
  const middle = (max + min) / 2;
  const toY = (value) => height / 2 - ((value - middle) / span) * (height - 24);
  context.clearRect(0, 0, width, height);
  context.strokeStyle = "rgba(255, 255, 255, 0.14)";
  context.lineWidth = 1;
  context.beginPath();
  context.moveTo(0, toY(0));
  context.lineTo(width, toY(0));
  context.stroke();
  context.strokeStyle = getComputedStyle(document.body).getPropertyValue("--accent").trim() || "#6fd3ff";
  context.lineWidth = 2.5;
  context.lineJoin = "round";
  context.beginPath();
  values.forEach((value, index) => {
    const x = (index / (values.length - 1)) * width;
    if (index === 0) context.moveTo(x, toY(value));
    else context.lineTo(x, toY(value));
  });
  context.stroke();
}

function updatePanel(force = false) {
  const now = performance.now();
  if (!force && now - lastPanelUpdate < 250) return;
  lastPanelUpdate = now;
  if (!instance || fatal) return;

  const rows = instance.readouts();
  workPerSecond = (instance.workPerTick?.() || 0) * ticksPerSecond;
  if (workPerSecond) rows.push(["Throughput", `${(workPerSecond / 1e6).toFixed(0)} M cell updates/s`]);
  renderRows(byId("readouts"), rows);
  drawSeries(instance.series?.());

  if (remote) {
    updateRemotePanel();
    return;
  }

  const timing = gpuMonitor.telemetry.timing;
  const gpuFrameMs = instance.gpuFrameMs ?? timing.gpuFrameMs; // some scenes know better than a single frame tells
  const gpuMs = Number.isFinite(gpuFrameMs)
    ? `${gpuFrameMs.toFixed(1)} ms`
    : Number.isFinite(probedGpuMs) ? `about ${probedGpuMs.toFixed(0)} ms (probed)` : "measuring…";
  renderRows(byId("gpu-readouts"), [
    ["Graphics", softwareRendering ? "Software renderer" : shortRenderer(rendererName)],
    ["Detected class", rendererClass.kind],
    ["GPU time per frame", gpuMs],
    ["Frame rate", paused ? "paused" : `${Math.round(fps)} fps`],
    ["Canvas", `${canvas.width} × ${canvas.height}`],
  ]);

  const tier = currentTier();
  const frameRate = paused ? "Paused" : `${Math.round(fps)} fps`;
  const gpuLabel = Number.isFinite(gpuFrameMs) ? ` · GPU ${gpuFrameMs.toFixed(1)} ms` : "";
  status.textContent = `${frameRate}${gpuLabel} · ${tier.label}${qualityMode === "auto" ? " (auto)" : ""} · ${shortRenderer(rendererName)}`;
}

function updateRemotePanel() {
  const { state, format, latency, connected, ended } = remote;
  if (ended) {
    status.textContent = "Remote · session over";
    renderRows(byId("gpu-readouts"), [["Remote graphics", "session over"]]);
    return;
  }
  const delay = Number.isFinite(latency) ? `${latency.toFixed(0)} ms` : "measured when you interact";
  renderRows(byId("gpu-readouts"), [
    ["Remote graphics", state ? shortRenderer(state.renderer) : "connecting…"],
    ["GPU time per frame", Number.isFinite(state?.gpuMs) ? `${state.gpuMs.toFixed(1)} ms` : "measuring…"],
    ["Remote frame rate", state ? `${Math.round(state.fps)} fps` : "—"],
    ["Quality in use", state?.tier || "—"],
    ["Input to picture", delay],
    ["Video", format ? `${format.width} × ${format.height}, ${format.codec.split(".")[0]}, ${format.hardware ? "GPU" : "CPU"} encoder` : "—"],
  ]);
  status.textContent = connected && state
    ? `Remote · ${state.paused ? "Paused" : `${Math.round(state.fps)} fps`} · ${state.tier} · ${shortRenderer(state.renderer)}`
    : "Remote · connecting…";
}

function shortRenderer(name) {
  name = name.replace(/\((?:r|tm)\)/gi, "");
  const match = /Vulkan [\d.]+ \((.+?) \(0x[0-9a-f]+\)/i.exec(name)
    || /Metal Renderer: ([^,)]+)/i.exec(name)
    || /ANGLE \([^,]+,\s*([^,(]+?)(?:\s*\(0x[0-9a-f]+\))?\s*(?:Direct3D|OpenGL|Vulkan|Metal|,|\))/i.exec(name);
  const text = (match ? match[1] : name || "Unknown GPU").replace(/\s+/g, " ").trim();
  return text.length > 44 ? `${text.slice(0, 43)}…` : text;
}

// ---------------------------------------------------------------- main loop

function frame(now) {
  if (fatal) return;
  if (grantWish()) {
    requestAnimationFrame(frame);
    return;
  }
  if (fatal) return;
  if (film.active) {
    // The scene holds still, and the film gets the whole GPU.
    lastFrame = now;
    requestAnimationFrame(frame);
    return;
  }
  try {
    gpuMonitor.poll(now);
  } catch (error) {
    fail(`GPU requirement failed: ${error.message}`, error);
    return;
  }

  const rawDelta = Math.max((now - lastFrame) / 1000, 1e-4);
  lastFrame = now;
  // Averages the interval, not the rate: two callbacks in quick succession
  // would otherwise read as thousands of frames per second.
  fps = fps === 0 ? 1 / rawDelta : 1 / (1 / fps + (rawDelta - 1 / fps) * 0.08);

  const frameStart = performance.now();
  try {
    gpuMonitor.beginFrame(now);
    if (!paused && instance) {
      accumulator += Math.min(rawDelta, FIXED_STEP * MAX_STEPS_PER_FRAME);
      let steps = 0;
      while (accumulator >= FIXED_STEP && steps < MAX_STEPS_PER_FRAME) {
        instance.step(FIXED_STEP);
        accumulator -= FIXED_STEP;
        steps += 1;
        ticksThisSecond += 1;
      }
    } else {
      accumulator = 0;
    }
    if (gl.isContextLost()) return;
    instance?.render(now * 0.001);
    afterRender?.(now);
    gpuMonitor.endFrame();
    gpuMonitor.poll(now);
  } catch (error) {
    try {
      gpuMonitor.endFrame();
    } catch {
      // The original error is more useful than a failed query cleanup.
    }
    fail(error instanceof Error ? error.message : String(error), error);
    return;
  }

  if (now - lastSecond >= 1000) {
    ticksPerSecond = (ticksThisSecond * 1000) / (now - lastSecond);
    ticksThisSecond = 0;
    lastSecond = now;
  }

  // The governor only watches GPU scenes that are actually running.
  if (qualityMode === "auto" && !paused && !document.hidden && !scene.cpuSolver && !remote) {
    const timing = gpuMonitor.telemetry.timing;
    if (timing.validSamples !== lastGpuSample) {
      lastGpuSample = timing.validSamples;
      applyGovernorChange(governor.gpuSample(timing.gpuFrameMs, 1000 / Math.max(fps, 1)));
    } else if (!Number.isFinite(timing.gpuFrameMs) && (framesSinceProbe += 1) >= 120) {
      // No timer queries here: every couple of seconds, wait for the GPU to
      // finish this frame and use the wall time as the sample.
      framesSinceProbe = 0;
      gl.bindFramebuffer(gl.FRAMEBUFFER, null);
      gl.readPixels(0, 0, 1, 1, gl.RGBA, gl.UNSIGNED_BYTE, probePixel);
      probedGpuMs = performance.now() - frameStart;
      applyGovernorChange(governor.gpuSample(probedGpuMs, 1000 / Math.max(fps, 1)));
    }
  }

  updatePanel();
  requestAnimationFrame(frame);
}

// ------------------------------------------------------------------- input

function setPaused(next, { forMotion = false } = {}) {
  paused = next;
  heldForMotion = paused && forMotion;
  remote?.setPaused(paused);
  byId("start-btn").hidden = !heldForMotion;
  const button = byId("pause-btn");
  button.dataset.paused = String(paused);
  button.setAttribute("aria-pressed", String(paused));
  button.setAttribute("aria-label", paused ? "Play simulation" : "Pause simulation");
  button.title = paused ? "Play (Space)" : "Pause (Space)";
  updatePanel(true);
}

// Called on every deliberate interaction with the scene.
function dismissHint() {
  playHint.classList.add("is-dismissed");
  if (heldForMotion) setPaused(false);
}

function resetScene() {
  const started = performance.now();
  try {
    instance?.reset();
  } catch (error) {
    fail(`${scene.title} could not start again: ${error instanceof Error ? error.message : String(error)}`, error);
  }
  accumulator = 0;
  openingMs = performance.now() - started;
}

// A scene can take seconds to open on a slow computer. What is clicked or
// pressed meanwhile arrives all at once afterwards, and only the last of it
// counts, so it is carried out by the next frame.
function want(what) {
  if (what !== "reset" || !wanted) wanted = what;
}

// True if the scene has to wait another frame, for a word to appear first.
function grantWish() {
  if (!wanted) return false;
  if (openingMs > 400 && !announced) {
    announced = true;
    showNotice("Preparing…", { lasting: true });
    return true;
  }
  const what = wanted;
  wanted = null;
  if (what === "reset") resetScene();
  else selectScene(what);
  if (announced) notice.classList.remove("is-visible");
  announced = false;
  return false;
}

function pointerPosition(event) {
  const bounds = canvas.getBoundingClientRect();
  return {
    x: Math.min(1, Math.max(0, (event.clientX - bounds.left) / Math.max(1, bounds.width))),
    y: 1 - Math.min(1, Math.max(0, (event.clientY - bounds.top) / Math.max(1, bounds.height))),
  };
}

function attachPointers() {
  canvas.addEventListener("pointerdown", (event) => {
    if (!instance || fatal) return;
    event.preventDefault();
    canvas.focus({ preventScroll: true });
    canvas.setPointerCapture?.(event.pointerId);
    dismissHint();
    const position = pointerPosition(event);
    const pointer = { id: event.pointerId, ...position, dx: 0, dy: 0, seed: Math.random() * 10 };
    pointers.set(event.pointerId, pointer);
    instance.pointerDown(pointer);
  });

  canvas.addEventListener("pointermove", (event) => {
    const pointer = pointers.get(event.pointerId);
    if (!pointer || !instance) return;
    event.preventDefault();
    const position = pointerPosition(event);
    pointer.dx = position.x - pointer.x;
    pointer.dy = position.y - pointer.y;
    pointer.x = position.x;
    pointer.y = position.y;
    instance.pointerMove(pointer);
  });

  const release = (event) => {
    const pointer = pointers.get(event.pointerId);
    if (!pointer) return;
    pointers.delete(event.pointerId);
    instance?.pointerUp(pointer);
  };
  canvas.addEventListener("pointerup", release);
  canvas.addEventListener("pointercancel", release);
  canvas.addEventListener("lostpointercapture", release);
}

function releaseAllPointers() {
  for (const pointer of pointers.values()) instance?.pointerUp(pointer);
  pointers.clear();
}

// Shortcuts must not hijack keys meant for a focused control or a dialog.
function shouldHandleShortcut(event) {
  if (event.defaultPrevented || event.repeat || event.ctrlKey || event.metaKey || event.altKey) return false;
  if (document.querySelector("dialog[open]")) return false;
  const target = event.target;
  return !(target instanceof Element && target.closest("button, input, select, textarea, a[href], summary, [contenteditable]"));
}

function togglePanels() {
  const hidden = document.body.classList.toggle("panels-hidden");
  byId("panel-btn").setAttribute("aria-pressed", String(hidden));
}

async function showValidation() {
  const dialog = byId("validation-dialog");
  const body = byId("validation-body");
  body.textContent = "Running…";
  if (!dialog.open) dialog.showModal();
  await new Promise((resolve) => requestAnimationFrame(() => resolve()));
  let results = null;
  try {
    results = await (remote ? remote.call("validate") : runValidation(glx));
  } catch (error) {
    body.textContent = `The check could not run: ${error.message}`;
    return null;
  }
  window.FluidLab.lastValidation = results;
  const table = document.createElement("table");
  table.innerHTML = "<thead><tr><th>Test</th><th>Expected</th><th>Measured</th><th>Error</th><th>Result</th></tr></thead>";
  const rows = document.createElement("tbody");
  const number = (value) => (Number.isFinite(value) ? (Math.abs(value) >= 0.01 || value === 0 ? value.toFixed(4) : value.toExponential(2)) : "—");
  for (const item of results) {
    const row = document.createElement("tr");
    const cells = [
      `${item.name}\n${item.quantity}${item.note ? ` · ${item.note}` : ""}`,
      number(item.expected),
      number(item.measured),
      Number.isFinite(item.errorPercent) ? `${item.errorPercent < 0.01 ? item.errorPercent.toExponential(1) : item.errorPercent.toFixed(2)} %` : "—",
      item.pass ? "Pass" : "Fail",
    ];
    cells.forEach((text, index) => {
      const cell = document.createElement("td");
      cell.textContent = text;
      if (index === 4) cell.className = item.pass ? "pass" : "fail";
      row.append(cell);
    });
    rows.append(row);
  }
  table.append(rows);
  body.replaceChildren(table);
  return results;
}

// --------------------------------------------------------------------- boot

window.FluidLab = {
  scenes: scenes.map((definition) => definition.id),
  selectScene: (id, options) => selectScene(id, options),
  setQuality,
  validate: () => runValidation(glx),
  setParam(id, value) {
    controlInputs.get(id)?.sync(value);
    setParam(id, value);
  },
  setPaused,
  reset: resetScene,
  get params() {
    return { ...paramsFor(scene) };
  },
  // A second copy of the scene as it is set now, for a program that advances it
  // at its own pace; see ../remote/runner.mjs. Film qualities work here too.
  copy(quality, width, height) {
    return new SceneCopy({ definition: scene, params: paramsFor(scene), tier: FILM_TIERS.find(({ id }) => id === quality), width, height });
  },
  // What a remote viewer shows in its panels.
  get remoteState() {
    const rows = instance?.readouts() || [];
    if (workPerSecond) rows.push(["Throughput", `${(workPerSecond / 1e6).toFixed(0)} M cell updates/s`]);
    return {
      readouts: rows,
      series: instance?.series?.() || null,
      renderer: rendererName,
      gpuMs: instance?.gpuFrameMs ?? gpuMonitor.telemetry.timing.gpuFrameMs,
      fps,
      tier: currentTier().label,
      paused,
    };
  },
  get state() {
    return {
      scene: scene?.id,
      tier: currentTier().id,
      qualityMode,
      paused,
      fps,
      canvas: [canvas.width, canvas.height],
      readouts: instance?.readouts(),
      fatal,
    };
  },
  get instance() {
    return instance;
  },
};

if (!fatal) {
  buildSceneList();
  buildQualitySelect();
  attachPointers();

  byId("reset-btn").addEventListener("click", () => want("reset"));
  byId("pause-btn").addEventListener("click", () => setPaused(!paused));
  byId("start-btn").addEventListener("click", () => {
    setPaused(false);
    canvas.focus({ preventScroll: true });
  });
  byId("panel-btn").addEventListener("click", togglePanels);
  byId("validate-btn").addEventListener("click", showValidation);
  for (const button of document.querySelectorAll("[data-close-dialog]")) {
    button.addEventListener("click", () => button.closest("dialog").close());
  }
  for (const dialog of document.querySelectorAll("dialog")) {
    dialog.addEventListener("pointerdown", (event) => {
      if (event.target === dialog) dialog.close();
    });
  }

  window.addEventListener("keydown", (event) => {
    if (film.handleKey(event) || !shouldHandleShortcut(event)) return;
    if (event.code === "Space") {
      event.preventDefault();
      setPaused(!paused);
    } else if (event.code === "Enter") {
      dismissHint();
      instance?.burst();
    } else if (event.code === "KeyR") {
      want("reset");
    } else if (event.code === "KeyH") {
      togglePanels();
    } else if (event.code === "KeyM") {
      const available = scenes.filter((definition) => !(definition.cpuSolver && gpuMonitor.isStrict()));
      const from = available.find(({ id }) => id === wanted) || scene;
      want(available[(available.indexOf(from) + 1) % available.length].id);
    }
  });

  new ResizeObserver(() => {
    window.clearTimeout(resizeTimer);
    resizeTimer = window.setTimeout(refitScene, 150);
  }).observe(stage);

  document.addEventListener("visibilitychange", () => {
    lastFrame = performance.now();
    accumulator = 0;
    if (document.hidden) releaseAllPointers();
    remote?.setVisible(!document.hidden);
  });
  window.addEventListener("blur", releaseAllPointers);
  motionQuery.addEventListener("change", (event) => {
    if (event.matches) setPaused(true, { forMotion: true });
  });

  if (query.has("remote")) {
    remote = new RemoteSession({
      onNotice: showNotice,
      // Choosing one option can change others; the remote scene decides.
      onParams(id, values) {
        if (id !== scene.id) return;
        Object.assign(paramsFor(scene), values);
        for (const key in values) controlInputs.get(key)?.sync(values[key]);
      },
    });
  }

  graphics = createGraphicsHelp({
    name: shortRenderer(rendererName),
    kind: rendererClass.kind,
    quiet: Boolean(remote) || query.has("stream") || gpuMonitor.isStrict(),
    userAgent: navigator.userAgent,
    onNotice: showNotice,
  });
  film = createFilmMode({
    graphics,
    current: () => ({ definition: scene, params: paramsFor(scene), tier: currentTier(), width: canvas.width, height: canvas.height }),
    // The window may have changed size meanwhile.
    onClose: refitScene,
    remote,
  });

  const requested = query.get("scene");
  selectScene(LEGACY_SCENE_IDS[requested] || requested || "tunnel", { updateUrl: false });
  setPaused(paused, { forMotion: paused });
  if (query.has("validate")) showValidation();
  requestAnimationFrame(frame);

  // Opened by remote/runner.mjs on the GPU machine.
  if (query.has("stream")) {
    document.body.classList.add("panels-hidden");
    refitScene();
    import("./remote-host.js")
      .then(({ startRemoteHost }) => startRemoteHost({ url: query.get("stream"), lab: window.FluidLab, canvas }))
      .then((hook) => {
        afterRender = hook;
        window.FluidLab.streaming = true;
      })
      .catch((error) => console.error("[remote]", error));
  }
}
