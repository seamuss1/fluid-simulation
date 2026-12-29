// Drives a headless Chromium over the DevTools protocol and serves it the
// viewer. No packages: Node 22+ has a WebSocket client built in.

import { spawn } from "node:child_process";
import { createServer } from "node:http";
import { existsSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { readFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { extname, join, normalize, resolve, sep } from "node:path";

export const sleep = (ms) => new Promise((done) => setTimeout(done, ms));

const MIME = {
  ".html": "text/html; charset=utf-8", ".js": "text/javascript; charset=utf-8", ".mjs": "text/javascript; charset=utf-8",
  ".css": "text/css; charset=utf-8", ".json": "application/json", ".svg": "image/svg+xml", ".png": "image/png", ".wasm": "application/wasm",
};

const BROWSERS = [
  process.env.CHROME,
  "/usr/bin/chromium",
  "/usr/bin/google-chrome",
  "C:/Program Files/Google/Chrome/Application/chrome.exe",
  "C:/Program Files (x86)/Google/Chrome/Application/chrome.exe",
  "C:/Program Files (x86)/Microsoft/Edge/Application/msedge.exe",
  "/Applications/Google Chrome.app/Contents/MacOS/Google Chrome",
];

// Only this machine's own addresses. A hostile page can point its own domain at
// 127.0.0.1, but it cannot fake the Host header.
export const isLocalHost = (value) => /^(localhost|127\.0\.0\.1)(:\d+)?$/.test(value || "");

// Serves the lab's files under `root`. `intercept(request, response, url)` may answer first.
export async function serveStatic(root, { port = 0, host = "127.0.0.1", folder = "/viewer-web/", intercept = null } = {}) {
  const base = resolve(root);
  const server = createServer(async (request, response) => {
    try {
      const url = new URL(request.url, "http://localhost");
      if (!isLocalHost(request.headers.host)) throw new Error("not local");
      if (intercept && (await intercept(request, response, url))) return;
      if (!url.pathname.startsWith(folder)) throw new Error("not the lab");
      let path = resolve(base, `.${normalize(decodeURIComponent(url.pathname))}`);
      if (path !== base && !path.startsWith(base + sep)) throw new Error("outside root");
      if (url.pathname.endsWith("/")) path = join(path, "index.html");
      const body = await readFile(path);
      response.writeHead(200, { "Content-Type": MIME[extname(path)] || "application/octet-stream", "Cache-Control": "no-cache" });
      response.end(body);
    } catch {
      response.writeHead(404).end("not found");
    }
  });
  await new Promise((done, failed) => server.once("error", failed).listen(port, host, done));
  return server;
}

function gpuFlags() {
  // For example "--use-angle=d3d11 --force-low-power-gpu" to test integrated graphics.
  if (process.env.FLUID_GPU_FLAGS) return process.env.FLUID_GPU_FLAGS.split(" ");
  if (process.platform === "win32") return ["--use-angle=d3d11", "--force-high-performance-gpu"];
  if (process.platform === "darwin") return ["--use-angle=metal"];
  return ["--use-angle=vulkan", "--enable-features=Vulkan", "--disable-vulkan-surface"];
}

export class Browser {
  static async launch({ width = 1440, height = 860, log = console.error } = {}) {
    const executable = BROWSERS.find((path) => path && existsSync(path));
    if (!executable) throw new Error("No Chromium-based browser found; set CHROME to its path.");
    const browser = new Browser();
    browser.log = log;
    browser.profile = mkdtempSync(join(tmpdir(), "fluid-lab-"));
    const inContainer = process.env.FLUID_CONTAINER === "1";
    browser.process = spawn(executable, [
      "--headless=new", "--enable-gpu", "--ignore-gpu-blocklist", ...gpuFlags(),
      // The container is the sandbox: it has no privileges and loads only this repository's page.
      ...(inContainer ? ["--no-sandbox", "--disable-dev-shm-usage"] : []),
      "--no-first-run", "--disable-background-networking", "--disable-component-update", "--mute-audio",
      "--remote-debugging-port=0", `--user-data-dir=${browser.profile}`, `--window-size=${width},${height}`, "about:blank",
    ], { stdio: ["ignore", "ignore", process.env.FLUID_BROWSER_LOG ? "inherit" : "ignore"] });
    browser.exited = new Promise((done) => browser.process.once("exit", done));
    try {
      const portFile = join(browser.profile, "DevToolsActivePort");
      for (let tries = 0; tries < 200 && !existsSync(portFile); tries += 1) await sleep(100);
      if (!existsSync(portFile)) throw new Error("The browser did not start.");
      await sleep(150);
      const port = readFileSync(portFile, "utf8").split("\n")[0].trim();
      const targets = await (await fetch(`http://127.0.0.1:${port}/json`)).json();
      const socket = new WebSocket(targets.find((target) => target.type === "page").webSocketDebuggerUrl);
      await new Promise((done, failed) => { socket.onopen = done; socket.onerror = () => failed(new Error("DevTools connection failed.")); });
      browser.socket = socket;
      browser.pending = new Map();
      browser.listeners = new Map();
      browser.nextId = 0;
      // Without this a crash would leave every caller waiting for ever.
      socket.onclose = () => browser.lose("The browser closed unexpectedly.");
      browser.exited.then(() => browser.lose("The browser closed unexpectedly."));
      socket.onmessage = (event) => browser.receive(JSON.parse(event.data));
      await browser.send("Runtime.enable");
      await browser.send("Page.enable");
      await browser.send("Inspector.enable");
      await browser.setViewport(width, height);
    } catch (error) {
      await browser.close();
      throw error;
    }
    return browser;
  }

  // Fails everything in progress and everything after it.
  lose(reason) {
    if (this.lost) return;
    this.lost = new Error(reason);
    for (const { failed } of this.pending.values()) failed(this.lost);
    this.pending.clear();
    this.reportLoss?.(this.lost);
  }

  receive(message) {
    if (message.method === "Inspector.targetCrashed") {
      this.lose("The page crashed.");
      return;
    }
    if (message.id) {
      if (!this.pending.has(message.id)) return;
      const { done, failed } = this.pending.get(message.id);
      this.pending.delete(message.id);
      if (message.error) failed(new Error(message.error.message));
      else done(message.result);
      return;
    }
    if (message.method === "Runtime.exceptionThrown") {
      this.log(`page exception: ${message.params.exceptionDetails.exception?.description || message.params.exceptionDetails.text}`);
    } else if (message.method === "Runtime.consoleAPICalled" && message.params.type === "error") {
      this.log(`page error: ${message.params.args.map((item) => item.value ?? item.description).join(" ")}`);
    }
    this.listeners.get(message.method)?.splice(0).forEach((done) => done(message.params));
  }

  send(method, params = {}) {
    if (this.lost) return Promise.reject(this.lost);
    return new Promise((done, failed) => {
      this.nextId += 1;
      this.pending.set(this.nextId, { done, failed });
      this.socket.send(JSON.stringify({ id: this.nextId, method, params }));
    });
  }

  once(method) {
    return new Promise((done) => {
      if (!this.listeners.has(method)) this.listeners.set(method, []);
      this.listeners.get(method).push(done);
    });
  }

  async evaluate(expression) {
    const { result, exceptionDetails } = await this.send("Runtime.evaluate", { expression, awaitPromise: true, returnByValue: true });
    if (exceptionDetails) throw new Error((exceptionDetails.exception?.description || exceptionDetails.text).split("\n")[0].replace(/^Error: /, ""));
    return result.value;
  }

  setViewport(width, height, ratio = 1) {
    return this.send("Emulation.setDeviceMetricsOverride", { width, height, deviceScaleFactor: ratio, mobile: false });
  }

  // Loads the lab and checks which GPU it got. `expectGpu` is a name fragment;
  // a different GPU is an error, never a silent fallback. `paused` stops the
  // page's own clock so only the caller advances the simulation.
  async openLab(url, { expectGpu = "", paused = true } = {}) {
    await this.send("Emulation.setEmulatedMedia", { features: [{ name: "prefers-reduced-motion", value: paused ? "reduce" : "no-preference" }] });
    const loaded = this.once("Page.loadEventFired");
    const crashed = new Promise((_, failed) => { this.reportLoss = failed; });
    crashed.catch(() => {});
    await this.send("Page.navigate", { url });
    await Promise.race([loaded, crashed]);
    let state = null;
    for (let tries = 0; tries < 240; tries += 1) {
      state = await this.evaluate("window.FluidLab ? { ready: Boolean(FluidLab.instance), fatal: FluidLab.state.fatal } : null");
      if (state?.ready || state?.fatal) break;
      await sleep(125);
    }
    if (state?.fatal) throw new Error(`The lab stopped: ${state.fatal}`);
    if (!state?.ready) throw new Error("The lab did not start within 30 s.");
    const renderer = await this.evaluate("window.__fluidGpuTelemetry?.renderer?.value || ''");
    if (expectGpu && !renderer.toLowerCase().includes(expectGpu.toLowerCase())) {
      const error = new Error(`Wrong GPU: wanted "${expectGpu}", the browser is using "${renderer}".`);
      error.code = "WRONG_GPU";
      throw error;
    }
    await this.evaluate(PAGE_HELPERS);
    return renderer;
  }

  async close() {
    try {
      if (this.socket?.readyState === 1 && !this.lost) await Promise.race([this.send("Browser.close"), sleep(1500)]);
    } catch {
      // Already closing.
    }
    await Promise.race([this.exited, sleep(2000)]);
    this.process.kill();
    await Promise.race([this.exited, sleep(1000)]);
    try {
      rmSync(this.profile, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 });
    } catch {
      // Windows can hold a profile file for a moment; it is only a temp folder.
    }
  }
}

// Injected into the page. They act on the page's own scene, or on the second
// copy of it once openCopy() has made one. sync() blocks until the GPU has
// finished.
const PAGE_HELPERS = `
window.copy = null;
window.openCopy = async (quality, width, height) => {
  copy = FluidLab.copy(quality, width, height);
  try {
    await copy.open();
  } catch (error) {
    throw new Error(copy.explain(error));
  }
  healthy();
};
Object.defineProperty(window, "instance", { get: () => (copy || FluidLab).instance });
window.stage = () => copy?.canvas || document.getElementById("sim-canvas");
window.setParam = (id, value) => (copy || FluidLab).setParam(id, value);
window.sync = () => {
  const gl = stage().getContext("webgl2");
  gl.bindFramebuffer(gl.FRAMEBUFFER, null);
  gl.readPixels(0, 0, 1, 1, gl.RGBA, gl.UNSIGNED_BYTE, new Uint8Array(4));
};
window.healthy = () => {
  if (FluidLab.state.fatal) throw new Error("The simulation stopped: " + FluidLab.state.fatal);
  if (stage().getContext("webgl2").isContextLost()) throw new Error("The graphics context was lost.");
};
window.closeCopy = () => { copy?.close(); copy = null; };
window.advance = async (ticks) => { for (let k = 0; k < ticks; k++) await (copy ? copy.step() : instance.step(1 / 60)); };
window.drag = async (points, { id = 1, ticks = 1 } = {}) => {
  const p = { id, x: points[0][0], y: points[0][1], dx: 0, dy: 0, seed: 3 };
  instance.pointerDown(p);
  for (const [x, y] of points.slice(1)) {
    p.dx = x - p.x; p.dy = y - p.y; p.x = x; p.y = y;
    instance.pointerMove(p);
    await advance(ticks);
  }
  instance.pointerUp(p);
};
window.grab = async (time, type = "image/jpeg", quality = 0.92) => {
  await copy?.warmUp(); // if the scene has just been reset
  healthy();
  instance.render(time);
  return stage().toDataURL(type, quality).split(",")[1];
};
1`;
