#!/usr/bin/env node
// Runs Fluid Lab headlessly on this machine's GPU. Used inside the container
// by fluidctl.mjs, and directly for local comparisons:
//
//   node remote/runner.mjs probe
//   node remote/runner.mjs bench    --quality medium,ultra --scenes shear,sparks
//   node remote/runner.mjs validate
//   node remote/runner.mjs capture  --scene shear --plan plan.json --out out/local
//   node remote/runner.mjs render   --scene shear --seconds 20 --size 3840x2160 --out out/local
//   node remote/runner.mjs serve    (needs FLUID_TOKEN; see fluidctl.mjs)
//
// --gpu NAME makes any other GPU an error. --out DIR receives the results.
// Exit codes: 0 done, 1 failed, 2 bad usage, 3 wrong GPU.

import { spawn } from "node:child_process";
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { timingSafeEqual } from "node:crypto";
import { Browser, isLocalHost, serveStatic, sleep } from "./browser.mjs";
import { UsageError, parseCommand } from "./options.mjs";
import { acceptWebSockets } from "./websocket.mjs";

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const command = process.argv[2];
let options = {};

const sizeOption = () => options.size.split("x").map((side) => Number(side) & ~1);

function save(name, data) {
  if (!options.out) return "";
  const path = join(options.out, name);
  mkdirSync(dirname(path), { recursive: true });
  writeFileSync(path, data);
  return path;
}

// A page whose clock only moves when told to, with panels out of the way so
// the canvas is exactly the requested size.
async function withLab({ width, height, scene = "shear", quality = "medium", intercept = null }, work) {
  const server = await serveStatic(ROOT, { intercept });
  const browser = await Browser.launch({ width, height });
  try {
    const url = `http://127.0.0.1:${server.address().port}/viewer-web/?scene=${encodeURIComponent(scene)}&quality=${quality}`;
    const renderer = await browser.openLab(url, { expectGpu: options.gpu });
    await browser.evaluate("document.body.classList.contains('panels-hidden') || document.getElementById('panel-btn').click(); 1");
    for (let tries = 0; tries < 40; tries += 1) {
      const [w, h] = await browser.evaluate("FluidLab.state.canvas");
      if (w === width && h === height) break;
      if (tries === 39) throw new Error(`The canvas stayed at ${w}x${h} instead of ${width}x${height}.`);
      await sleep(100);
    }
    return await work(browser, renderer);
  } finally {
    await browser.close();
    server.closeAllConnections();
    server.close();
  }
}

// A picture or a video is made with a second copy of the scene. It takes any
// size and quality, and does all its work however long that takes, where the
// page's own scene would do less to keep up.
async function withCopy({ scene, params, quality, intercept }, work) {
  const [width, height] = sizeOption();
  await withLab({ width: 1280, height: 720, quality: "low", intercept }, async (browser, renderer) => {
    console.log(`GPU: ${renderer}`);
    await selectScene(browser, scene, JSON.parse(params));
    await browser.evaluate(`openCopy("${quality}", ${width}, ${height}).then(() => 1)`);
    await work(browser);
  });
}

// Says something every now and then, and at least once a minute: fluidctl.mjs
// keeps the GPU reserved only while it hears from a run.
let heard = Date.now();
function report(text, due) {
  if (!due && Date.now() - heard < 60000) return;
  heard = Date.now();
  console.error(text);
}

// Moves the clock without making pictures.
async function pass(browser, ticks, note) {
  let count = 1;
  for (let left = ticks; left > 0;) {
    count = Math.min(count, left);
    const start = Date.now();
    await browser.evaluate(`advance(${count}).then(() => { sync(); healthy(); return 1; })`);
    const milestone = Math.floor(left / 600) > Math.floor((left - count) / 600);
    left -= count;
    if (left > 0) report(`${note}${(left / 60).toFixed(1)} s to go`, milestone);
    // As many at once next time as take a few seconds.
    count = Math.max(1, Math.min(30, Math.floor((3000 * count) / Math.max(1, Date.now() - start))));
  }
}

async function selectScene(browser, scene, params = {}) {
  await browser.evaluate(`FluidLab.selectScene(${JSON.stringify(scene)}); 1`);
  for (const [id, value] of Object.entries(params)) {
    await browser.evaluate(`FluidLab.setParam(${JSON.stringify(id)}, ${JSON.stringify(value)}); 1`);
  }
}

// ----------------------------------------------------------------- commands

async function probe() {
  await withLab({ width: 1920, height: 1080 }, async (browser, renderer) => {
    const report = await browser.evaluate(`(async () => {
      const gl = document.getElementById("sim-canvas").getContext("webgl2");
      // Milliseconds per 1080p frame of moving fluid, encoder and all.
      const canvas = document.getElementById("sim-canvas");
      const encoders = {};
      for (const codec of ["av01.0.13M.08", "avc1.640033", "vp09.00.51.08", "avc1.42E033", "vp8"]) {
        for (const mode of ["prefer-hardware", "prefer-software"]) {
          const config = {
            codec, width: 1920, height: 1080, framerate: 60, bitrate: 3.5e7, hardwareAcceleration: mode, latencyMode: "realtime",
            ...(codec.startsWith("avc1") ? { avc: { format: "annexb" } } : {}),
          };
          try {
            if (!(await VideoEncoder.isConfigSupported(config)).supported) continue;
            let bytes = 0;
            let failure = null;
            const encoder = new VideoEncoder({ output: (chunk) => { bytes += chunk.byteLength; }, error: (error) => { failure = error; } });
            encoder.configure(config);
            const frames = 45;
            let start = 0;
            for (let k = 0; k < frames + 5; k++) {
              if (k === 5) { await encoder.flush(); start = performance.now(); bytes = 0; }
              await advance(1);
              instance.render(k / 60);
              const frame = new VideoFrame(canvas, { timestamp: k * 16667 });
              encoder.encode(frame);
              frame.close();
              while (encoder.encodeQueueSize > 1) await new Promise((done) => setTimeout(done, 0));
            }
            await encoder.flush();
            const ms = (performance.now() - start) / frames;
            encoder.close();
            encoders[codec + " " + mode.slice(7)] = failure ? String(failure) : ms.toFixed(1) + " ms, " + ((bytes * 8 * 60) / frames / 1e6).toFixed(0) + " Mbit/s";
          } catch (error) {
            encoders[codec + " " + mode.slice(7)] = String(error);
          }
        }
      }
      return {
        browser: navigator.userAgent.match(/Chrom[a-z]*\\/[\\d.]+/)?.[0],
        floatTargets: Boolean(gl.getExtension("EXT_color_buffer_float")),
        floatFiltering: Boolean(gl.getExtension("OES_texture_float_linear")),
        gpuTimer: Boolean(gl.getExtension("EXT_disjoint_timer_query_webgl2")),
        encoders,
      };
    })()`);
    console.log(JSON.stringify({ renderer, ...report }, null, 2));
  });
}

async function bench() {
  const ticks = Number(options.ticks);
  const warmup = Number(options.warmup);
  const [width, height] = sizeOption();
  const results = [];
  let renderer = "";
  await withLab({ width, height }, async (browser, name) => {
    renderer = name;
    console.error(`GPU: ${renderer}\n${width}x${height}, ${ticks} ticks per sample, best of 3\n`);
    for (const quality of options.quality.split(",")) {
      await browser.evaluate(`FluidLab.setQuality("${quality}", { remember: false }); 1`);
      for (const scene of options.scenes.split(",")) {
        await selectScene(browser, scene, JSON.parse(options.params));
        // Gas Piston opens with a show for a thin gas until somebody touches it.
        // One on the GPU does live only what it has time for, so what a whole
        // tick takes is measured with a copy that waits for it.
        if (await browser.evaluate("instance.touch?.(); Boolean(instance.strains?.(instance.wanted()))")) await browser.evaluate(`openCopy("${quality}", ${width}, ${height}).then(() => 1)`);
        const row = await browser.evaluate(`(async () => {
          const pause = () => new Promise((done) => setTimeout(done, 0));
          for (let left = ${warmup}; left > 0; left -= 20) { await advance(Math.min(20, left)); sync(); await pause(); }
          const best = { step: Infinity, render: Infinity };
          for (let sample = 0; sample < 3; sample++) {
            let total = 0;
            for (let left = ${ticks}; left > 0; left -= 20) {
              const count = Math.min(20, left);
              sync();
              const start = performance.now();
              await advance(count); sync();
              total += performance.now() - start;
              await pause();
            }
            best.step = Math.min(best.step, total / ${ticks});
            const start = performance.now();
            for (let k = 0; k < 20; k++) instance.render(k / 60);
            sync();
            best.render = Math.min(best.render, (performance.now() - start) / 20);
          }
          const error = stage().getContext("webgl2").getError();
          closeCopy();
          return { ...best, error, fatal: FluidLab.state.fatal };
        })()`);
        if (row.fatal || row.error) throw new Error(`${scene} at ${quality}: ${row.fatal || `GL error ${row.error}`}`);
        const frame = row.step + row.render;
        results.push({ scene, quality, stepMs: row.step, renderMs: row.render, frameMs: frame });
        console.log(`${quality.padEnd(8)} ${scene.padEnd(11)} step ${row.step.toFixed(2).padStart(7)} ms   render ${row.render.toFixed(2).padStart(6)} ms   ${frame <= 1000 / 60 ? "60 fps ok" : `${Math.floor(1000 / frame)} fps`}`);
      }
    }
  });
  const path = save("bench.json", JSON.stringify({ renderer, width, height, ticks, results }, null, 2));
  if (path) console.error(`\nwrote ${path}`);
}

async function validate() {
  await withLab({ width: 640, height: 480 }, async (browser, renderer) => {
    console.log(`GPU: ${renderer}`);
    const rows = await browser.evaluate("FluidLab.validate()");
    for (const row of rows) console.log(`${row.pass ? "pass" : "FAIL"}  ${row.errorPercent.toExponential(1).padStart(8)} %  ${row.name} (${row.quantity})`);
    save("validate.json", JSON.stringify({ renderer, rows }, null, 2));
    if (!rows.length || rows.some((row) => !row.pass)) throw new Error("At least one accuracy check failed.");
  });
}

// Plan steps: {"ticks":n} {"js":"expression"} {"shot":"name"}. See the README
// for what an expression can use.
async function capture() {
  if (!options.out) throw new UsageError("capture needs --out.");
  const plan = options.plan ? JSON.parse(readFileSync(options.plan, "utf8")) : [{ ticks: 600 }, { shot: "10s" }];
  await withCopy(options, async (browser) => {
    for (const step of plan) {
      await pass(browser, step.ticks || 0, "");
      if (step.js) console.log("js", JSON.stringify(await browser.evaluate(step.js)));
      if (step.shot) console.log("shot", save(`${options.scene}-${step.shot}.png`, Buffer.from(await browser.evaluate('grab(0, "image/png")'), "base64")));
    }
  });
}

// Runs in the page. A frame is copied on the GPU, then compressed in workers
// while the simulation moves on; at 4K compression is the slowest part.
const FRAME_SENDER = `
window.sendFrames = (() => {
  const source = \`onmessage = async ({ data: { bitmap, index, url } }) => {
    const canvas = new OffscreenCanvas(bitmap.width, bitmap.height);
    canvas.getContext("bitmaprenderer").transferFromImageBitmap(bitmap);
    const blob = await canvas.convertToBlob({ type: "image/jpeg", quality: 0.97 });
    const reply = await fetch(url + index, { method: "POST", body: blob });
    postMessage(reply.ok);
  }\`;
  const url = URL.createObjectURL(new Blob([source], { type: "text/javascript" }));
  const idle = Array.from({ length: Math.max(2, Math.min(6, navigator.hardwareConcurrency - 2)) }, () => new Worker(url));
  const total = idle.length;
  let wake = null;
  let failed = false;
  for (const worker of idle) {
    worker.onmessage = ({ data }) => { failed ||= !data; idle.push(worker); wake?.(); };
    worker.onerror = () => { failed = true; wake?.(); };
  }
  const until = async (test) => {
    while (!test() && !failed) await new Promise((done) => { wake = done; });
    if (failed) throw new Error("A frame was lost.");
  };
  return {
    async frame(index, ticks, time) {
      await until(() => idle.length > 0);
      await advance(ticks);
      healthy();
      instance.render(time);
      const bitmap = await createImageBitmap(stage());
      idle.pop().postMessage({ bitmap, index, url: location.origin + "/frame/" }, [bitmap]);
    },
    finish: () => until(() => idle.length === total),
  };
})();
1`;

// Every frame is simulated, however long it takes, so the video is smooth at
// qualities no GPU could run live.
async function render() {
  if (!options.out) throw new UsageError("render needs --out.");
  const [width, height] = sizeOption();
  const fps = Number(options.fps);
  const total = Math.max(1, Math.round(Number(options.seconds) * fps));
  const plan = options.plan ? JSON.parse(readFileSync(options.plan, "utf8")) : [];
  mkdirSync(options.out, { recursive: true });
  const path = join(options.out, `${options.scene}-${options.quality}-${width}x${height}.mp4`);
  // Workers finish out of order; the encoder gets frames in order.
  const waiting = new Map();
  let next = 0;
  let encoder = null;
  let drained = null;
  let stopped = null;
  const intercept = async (request, response, url) => {
    if (request.method !== "POST" || !url.pathname.startsWith("/frame/")) return false;
    const parts = [];
    for await (const part of request) parts.push(part);
    waiting.set(Number(url.pathname.slice(7)), Buffer.concat(parts));
    let roomy = true;
    while (waiting.has(next)) {
      roomy = encoder.stdin.write(waiting.get(next));
      waiting.delete(next);
      next += 1;
    }
    // Holding the reply holds the worker, which holds the simulation.
    if (!roomy) {
      drained ||= new Promise((done) => encoder.stdin.once("drain", () => { drained = null; done(); }));
      await Promise.race([drained, stopped]);
    }
    response.writeHead(encoder.exitCode === null ? 204 : 500).end();
    return true;
  };
  await withCopy({ ...options, intercept }, async (browser) => {
    await pass(browser, Math.round(Number(options.skip) * 60), "skipping, ");
    encoder = spawn("ffmpeg", ["-y", "-loglevel", "error", "-f", "image2pipe", "-framerate", String(fps), "-c:v", "mjpeg", "-i", "-",
      "-c:v", "libx264", "-preset", "fast", "-crf", options.crf, "-pix_fmt", "yuv420p", "-movflags", "+faststart", path],
    { stdio: ["pipe", "inherit", "inherit"] });
    const finished = new Promise((done, failed) => {
      encoder.once("error", () => failed(new Error("ffmpeg is not installed on this machine.")));
      encoder.once("exit", (code) => (code === 0 ? done() : failed(new Error(`ffmpeg exited with ${code}.`))));
    });
    stopped = finished.catch(() => {}); // the await below reports a failure
    encoder.stdin.on("error", () => {});
    await browser.evaluate(FRAME_SENDER);
    const start = Date.now();
    for (let index = 0; index < total; index += 1) {
      // Plan steps here are {"at": seconds, "js": "expression"}.
      for (const step of plan) if (step.js && Math.round(step.at * fps) === index) await browser.evaluate(`Promise.resolve(eval(${JSON.stringify(step.js)})).then(() => 1)`);
      if (encoder.exitCode !== null) break;
      await browser.evaluate(`sendFrames.frame(${index}, ${60 / fps}, ${index / fps}).then(() => 1)`);
      const rate = (index + 1) / ((Date.now() - start) / 1000);
      report(`${index + 1}/${total} frames, ${rate.toFixed(rate < 1 ? 3 : 1)} per second`, (index + 1) % (fps * 2) === 0);
    }
    if (encoder.exitCode === null) await browser.evaluate("sendFrames.finish().then(() => 1)");
    encoder.stdin.end();
    await finished;
    if (next !== total) throw new Error(`Only ${next} of ${total} frames reached the video.`);
    console.log(`video ${path}`);
  });
}

// Live session: the headless page streams to one viewer through this process.
async function serve() {
  const token = process.env.FLUID_TOKEN || "";
  if (token.length < 24) throw new UsageError("serve needs FLUID_TOKEN (at least 24 characters).");
  const deadlineFile = options.deadline;
  const idleLimit = Number(options.idle) * 1000; // nobody watching
  const quietLimit = Number(options.quiet) * 1000; // watching, but no input
  const sameToken = (value) => {
    const given = Buffer.from(value || "");
    const wanted = Buffer.from(token);
    return given.length === wanted.length && timingSafeEqual(given, wanted);
  };
  let host = null;
  let viewer = null;
  let browser = null;
  let stopping = false;
  let visible = false;
  let lastViewer = Date.now();
  let lastInput = Date.now();
  let lastState = Date.now();
  let renderer = "";
  let finish;
  const ended = new Promise((done) => { finish = done; });

  const server = await serveStatic(ROOT, {
    port: Number(options.port),
    host: options.host,
    async intercept(request, response, url) {
      if (url.pathname !== "/status") return false;
      if (!sameToken(request.headers.authorization?.replace(/^Bearer /, ""))) {
        response.writeHead(403).end();
        return true;
      }
      response.writeHead(200, { "Content-Type": "application/json" });
      response.end(JSON.stringify({ ready: Boolean(host), renderer, watching: Boolean(viewer && visible) }));
      return true;
    },
  });

  const stop = (reason) => {
    if (stopping) return;
    stopping = true;
    console.log(`stopping: ${reason}`);
    viewer?.close(4002, reason);
    finish();
  };

  acceptWebSockets(server, (request, url) => {
    if (!isLocalHost(request.headers.host) || !sameToken(url.searchParams.get("token"))) return null;
    // Any website can open a socket to localhost, so check who is asking.
    const origin = request.headers.origin;
    if (origin && !(origin.startsWith("http://") && isLocalHost(origin.slice(7)))) return null;
    return { "/host": "host", "/client": "viewer" }[url.pathname] || null;
  }, (role, peer) => {
    if (role === "host") {
      host = peer;
      peer.on("text", (text) => {
        lastState = Date.now();
        // The page cannot recover from this by itself, so the session is over.
        if (text.startsWith('{"t":"fatal"')) stop(JSON.parse(text).message);
        else viewer?.sendText(text);
      });
      peer.on("binary", (packet) => viewer?.sendBinary(packet));
      peer.on("close", () => stop("the simulation page closed"));
      return;
    }
    viewer?.close(4001, "opened elsewhere");
    viewer = peer;
    visible = false; // until the page says so
    console.log("viewer connected");
    const resize = async (message) => {
      // One factor for both sides, so a very wide window keeps its shape.
      const wanted = [Number(message.width) || 640, Number(message.height) || 480];
      const fit = Math.min(1, 3840 / wanted[0], 2160 / wanted[1]);
      const [width, height] = wanted.map((side) => Math.max(64, Math.round(side * fit)));
      // Beyond this many pixels the encoder, not the simulation, sets the frame rate.
      const ratio = Math.min(2, Math.max(0.5, Number(message.ratio) || 1), Math.sqrt((2560 * 1440) / (width * height)));
      await browser.setViewport(width, height, ratio);
    };
    peer.on("text", async (text) => {
      try {
        const message = JSON.parse(text);
        if (message.t === "open" || message.t === "resize") await resize(message);
        if (message.t === "visible" || message.t === "open") {
          visible = Boolean(message.visible);
          lastViewer = Date.now();
          lastState = Date.now();
          if (visible) lastInput = lastViewer;
        } else if (!["ack", "resize", "key"].includes(message.t)) {
          lastInput = Date.now(); // everything else is something the user did
        }
        if (message.t !== "resize") host?.sendText(text);
      } catch (error) {
        console.error(`viewer message ignored: ${error.message}`);
      }
    });
    peer.on("close", () => {
      if (viewer !== peer) return;
      viewer = null;
      lastViewer = Date.now();
      console.log("viewer left");
      host?.sendJson({ t: "suspend" });
    });
  });

  process.once("SIGTERM", () => stop("stopped"));
  process.once("SIGINT", () => stop("stopped"));
  const watch = setInterval(() => {
    // The deadline file is rewritten when the GPU claim is renewed. Missing or
    // unreadable means the claim cannot be confirmed, so the GPU is given back.
    if (deadlineFile) {
      let deadline = 0;
      try {
        deadline = Number(readFileSync(deadlineFile, "utf8")) * 1000;
      } catch {
        // Falls through with deadline 0.
      }
      if (!(deadline > Date.now())) stop("the GPU reservation ran out");
    }
    const now = Date.now();
    if (!(viewer && visible) && now - lastViewer > idleLimit) stop("nobody was watching");
    else if (viewer && now - lastInput > quietLimit) stop("no input for a while");
    // A running page reports four times a second; an accuracy check can hold it up for a while.
    else if (viewer && visible && now - lastState > 60000) stop("the simulation page stopped answering");
  }, 5000);

  try {
    browser = await Browser.launch({ width: 1280, height: 720 });
    const port = server.address().port;
    const relay = encodeURIComponent(`ws://127.0.0.1:${port}/host?token=${token}`);
    renderer = await browser.openLab(`http://127.0.0.1:${port}/viewer-web/?scene=tunnel&quality=low&stream=${relay}`, { expectGpu: options.gpu, paused: false });
    for (let tries = 0; !host; tries += 1) {
      if (tries > 100) throw new Error("The simulation page did not connect to the relay.");
      await sleep(100);
    }
    browser.reportLoss = (error) => stop(error.message);
    if (browser.lost) stop(browser.lost.message);
    console.log(`ready on ${renderer}`);
    await ended;
  } finally {
    clearInterval(watch);
    stopping = true;
    await browser?.close();
    server.closeAllConnections();
    server.close();
  }
}

const commands = { probe, bench, validate, capture, render, serve };
try {
  if (!commands[command]) throw new UsageError(`Choose one of ${Object.keys(commands).join(", ")}.`);
  options = command === "serve"
    ? parseCommand(command, process.argv.slice(3), { gpu: "", port: "8765", host: "127.0.0.1", deadline: "", idle: "600", quiet: "1800" })
    : parseCommand(command, process.argv.slice(3), { gpu: "", out: "" });
  await commands[command]();
  process.exit(0);
} catch (error) {
  console.error(`runner: ${error.message}`);
  process.exit(error.exitCode || (error.code === "WRONG_GPU" ? 3 : 1));
}
