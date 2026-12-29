#!/usr/bin/env node
// Runs Fluid Lab on another machine's GPU, from this workstation.
//
//   node remote/fluidctl.mjs up [--scene shear] [--quality extreme]   play it live in your browser
//   node remote/fluidctl.mjs render --scene shear --seconds 20 --size 3840x2160 --quality extreme
//   node remote/fluidctl.mjs bench [--quality medium,ultra] [--scenes shear,sparks]
//   node remote/fluidctl.mjs validate | probe | capture --plan plan.json
//   node remote/fluidctl.mjs status
//   node remote/fluidctl.mjs stop          end a session and give the GPU back
//   node remote/fluidctl.mjs deploy        upload the lab and build the image, nothing else
//   node remote/fluidctl.mjs uninstall     remove the image from the GPU machine
//
// The machine, its SSH login and how its GPU is reserved are read from
// ~/.fluid-remote/config.json (or $FLUID_REMOTE_CONFIG). That file stays out of the
// repository; config.example.json shows its shape.
//
// Everything that uses the GPU runs inside a reservation: it is taken first, renewed only
// while work is running or somebody is watching, and released at the end. If this command
// dies, the container stops itself when the reservation runs out.

import { spawn } from "node:child_process";
import { randomBytes } from "node:crypto";
import { existsSync, mkdirSync, readFileSync, readdirSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { QUALITIES, SCENES, UsageError, parseCommand } from "./options.mjs";

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const CONFIG = process.env.FLUID_REMOTE_CONFIG || join(homedir(), ".fluid-remote", "config.json");
const MARGIN_S = 120; // the container stops this long before the reservation ends
const LIVE_LEASE_MIN = 20;
const BATCH_LEASE_MIN = 30;
// Above the live page's 10-minute idle limit plus the margin, so a closed page always ends
// for that reason and never early.
const RENEW_BELOW_S = 840;
const SILENT_LIMIT_MS = 15 * 60 * 1000; // a batch job this quiet is not worth renewing for
const TICK_MS = Number(process.env.FLUID_TICK_MS) || 15000; // tests shorten this
const sleep = (ms) => new Promise((done) => setTimeout(done, ms));
const nowSeconds = () => Math.floor(Date.now() / 1000);
const quote = (text) => `'${String(text).replaceAll("'", `'\\''`)}'`;

class Failure extends Error {}

function loadConfig() {
  if (!existsSync(CONFIG)) throw new Failure(`No configuration at ${CONFIG}. Copy remote/config.example.json there and fill it in.`);
  const config = JSON.parse(readFileSync(CONFIG, "utf8"));
  for (const key of ["ssh", "host", "gpu"]) if (!config[key]) throw new Failure(`${CONFIG} has no "${key}".`);
  const expand = (text) => text.replace(/^~(?=\/)/, homedir().replaceAll("\\", "/")).replace(/=~(?=\/)/, `=${homedir().replaceAll("\\", "/")}`);
  config.host.ssh = config.host.ssh.map(expand);
  if (config.reserve) config.reserve.ssh = config.reserve.ssh.map(expand);
  config.host.dir ||= "fluid-lab";
  config.host.docker ||= "docker";
  config.host.port ||= 18765;
  config.localPort ||= 4180;
  return config;
}

// Runs a program; resolves with its exit code and output, never rejects.
function run(program, args, { input = null, show = false, timeout = 0, signal = null, onOutput = null } = {}) {
  return new Promise((done) => {
    const child = spawn(program, args, { stdio: ["pipe", "pipe", "pipe"], windowsHide: true });
    let out = "";
    let err = "";
    let timer = null;
    if (timeout) timer = setTimeout(() => { err += `timed out after ${timeout / 1000} s`; child.kill(); }, timeout);
    signal?.addEventListener("abort", () => child.kill(), { once: true });
    child.stdout.on("data", (chunk) => { out += chunk; onOutput?.(); if (show) process.stdout.write(chunk); });
    child.stderr.on("data", (chunk) => { err += chunk; onOutput?.(); if (show) process.stderr.write(chunk); });
    child.stdin.on("error", () => {});
    child.on("error", (error) => { clearTimeout(timer); done({ code: -1, out, err: err + error.message }); });
    child.on("close", (code) => { clearTimeout(timer); done({ code: code ?? -1, out, err }); });
    if (input && typeof input.pipe === "function") input.pipe(child.stdin);
    else child.stdin.end(input ?? "");
  });
}

const SSH_OPTIONS = ["-o", "BatchMode=yes", "-o", "ConnectTimeout=10", "-o", "ServerAliveInterval=15", "-o", "ServerAliveCountMax=4"];

function remote(config, where, command, options) {
  return run(config.ssh, [...SSH_OPTIONS, ...config[where].ssh, command], options);
}

function host(config, args, options) {
  const env = `FLUID_DOCKER=${quote(config.host.docker)} FLUID_PORT=${config.host.port}${config.gpu.flags ? ` FLUID_GPU_FLAGS=${quote(config.gpu.flags)}` : ""}${process.env.FLUID_BROWSER_LOG ? " FLUID_BROWSER_LOG=1" : ""}`;
  return remote(config, "host", `${env} bash ${quote(config.host.dir)}/app/remote/host.sh ${args.map(quote).join(" ")}`, options);
}

// -------------------------------------------------------------- reservation

// The reservation tool prints progress lines, then one JSON document.
function lastJson(text) {
  const starts = [...text.matchAll(/^\{/gm)].map((match) => match.index).reverse();
  for (const start of starts) {
    try {
      return JSON.parse(text.slice(start));
    } catch {
      // An earlier line; keep looking.
    }
  }
  return null;
}

// Every "expires_at" in this claim's own pieces. Lists hold other people's leases.
function expiries(value, found = []) {
  if (value && typeof value === "object" && !Array.isArray(value)) {
    for (const [key, item] of Object.entries(value)) {
      if (key === "expires_at" && typeof item === "number") found.push(item);
      else expiries(item, found);
    }
  }
  return found;
}

// Why a reservation was refused, with Unix times made readable.
function reasons(value, found = []) {
  if (value && typeof value === "object") {
    for (const [key, item] of Object.entries(value)) {
      if (key === "error" && typeof item === "string") found.push(item.replace(/\b1\d{9}(\.\d+)?\b/g, (seconds) => new Date(seconds * 1000).toLocaleString()));
      else reasons(item, found);
    }
  }
  return found;
}

class Reservation {
  constructor(config) {
    this.config = config;
    this.settings = config.reserve || null;
    this.ends = 0;
    // True from the moment we ask: an answer lost on the way back may still have been a yes.
    this.mayBeOurs = false;
  }

  async call(action, extra = "") {
    const { command, owner } = this.settings;
    const { code, out, err } = await remote(this.config, "reserve", `${command} ${action} --owner ${quote(owner)}${extra} 2>&1`, { timeout: 30 * 60 * 1000 });
    const result = lastJson(out);
    if (!result) throw new Failure(`The GPU reservation tool gave no answer to "${action}" (exit ${code}): ${(out + err).trim().slice(-400)}`);
    return { ok: code === 0 && result.ok !== false, result };
  }

  async held() {
    if (!this.settings) return false;
    const { result } = await this.call("status");
    return JSON.stringify(result).includes(`"${this.settings.owner}"`);
  }

  setEnd(result, minutes) {
    const ends = expiries(result);
    if (!ends.length) throw new Failure("The GPU reservation reported no end time, so nothing was started.");
    this.ends = Math.floor(Math.min(...ends, nowSeconds() + minutes * 60));
  }

  async acquire(minutes) {
    if (!this.settings) {
      this.ends = nowSeconds() + minutes * 60;
      return;
    }
    this.mayBeOurs = true;
    const { ok, result } = await this.call("acquire", ` --gpus ${quote(this.config.gpu.card)} --ttl ${minutes}m --reason ${quote("Fluid Lab simulation")}`);
    if (!ok) {
      this.mayBeOurs = false; // the tool gives back whatever a refused call took
      throw new Failure(`The GPU is not available, so nothing was started.\n${reasons(result).join("\n") || JSON.stringify(result, null, 1)}`);
    }
    this.setEnd(result, minutes);
  }

  async renew(minutes) {
    if (this.settings) {
      const { ok, result } = await this.call("renew", ` --ttl ${minutes}m`);
      if (!ok) throw new Failure(`The GPU reservation could not be renewed. ${reasons(result).join(" ")}`);
      this.setEnd(result, minutes);
    } else {
      this.ends = nowSeconds() + minutes * 60;
    }
  }

  async release() {
    if (!this.settings) return true;
    for (let tries = 0; tries < 3; tries += 1) {
      if (tries) await sleep(3000);
      try {
        const { ok, result } = await this.call("release");
        if (ok) {
          this.mayBeOurs = false;
          console.log("GPU released.");
          return true;
        }
        console.error(reasons(result).join("\n") || JSON.stringify(result, null, 1));
      } catch (error) {
        console.error(error.message);
      }
    }
    console.error('The GPU could not be released. It frees itself when the reservation runs out; "stop" tries again.');
    return false;
  }
}

// One use of the GPU, from reservation to release.
class Session {
  constructor(config, lease) {
    this.config = config;
    this.lease = lease;
    this.reservation = new Reservation(config);
    this.id = randomBytes(9).toString("base64url");
    this.started = false; // whether a container was ever asked for
    this.deadline = 0; // the last one the GPU machine confirmed
    this.abort = new AbortController();
    this.interruption = new Promise((_, failed) => { this.interrupt = failed; });
    this.interruption.catch(() => {});
  }

  check() {
    if (this.interrupted) throw this.interrupted;
  }

  onSignal() {
    if (this.interrupted) {
      console.error("\nLeaving now. Anything still running stops by itself when the reservation runs out.");
      process.exit(1);
    }
    console.error(this.reserving
      ? "\nStopping. The server has to answer the reservation first; it is released straight after. Press Ctrl+C again to leave at once."
      : "\nStopping…");
    this.interrupted = new Failure("Stopped.");
    this.interrupt(this.interrupted);
    this.abort.abort(); // ends an upload or image build
  }

  async open() {
    const { config, reservation } = this;
    if (await reservation.held()) throw new Failure(`A "${config.reserve.owner}" reservation is already active. Use "status" to look at it or "stop" to end it.`);
    this.check();
    if (reservation.settings) console.log(`Reserving ${config.gpu.card} for ${this.lease} minutes (a sleeping server can take about 10 minutes to wake)…`);
    this.reserving = true;
    try {
      await reservation.acquire(this.lease);
    } finally {
      this.reserving = false;
    }
    this.check();
    await refuseIfRunning(config);
    await deploy(config, this.abort.signal);
    this.check();
    await this.confirmDeadline();
    this.check();
  }

  async confirmDeadline() {
    const deadline = this.reservation.ends - MARGIN_S;
    if (deadline === this.deadline) return;
    const { code, err } = await host(this.config, ["deadline", String(deadline)], { timeout: 60000 });
    if (code !== 0) throw new Failure(`Could not set the container's deadline: ${err.trim()}`);
    this.deadline = deadline;
  }

  // Called again and again while the session runs. A failure is reported and retried on the
  // next call: a short network fault must not end a session that has minutes left.
  async keep(wanted) {
    if (this.keeping || this.closing || this.interrupted) return;
    this.keeping = true;
    try {
      if (wanted && this.reservation.ends - nowSeconds() < RENEW_BELOW_S) await this.reservation.renew(this.lease);
      await this.confirmDeadline();
    } catch (error) {
      console.error(`${error.message} Trying again.`);
    }
    this.keeping = false;
  }

  // A pause that Ctrl+C cuts short.
  pause(ms) {
    return Promise.race([sleep(ms), this.interruption]);
  }

  start(mode, args, options) {
    this.started = true;
    return host(this.config, ["run", this.id, this.config.gpu.card, mode, ...args], options);
  }

  // Releases only once the container is confirmed gone, and only what this session took.
  async close() {
    this.closing = true;
    if (this.started) {
      let stopped = null;
      for (let tries = 0; tries < 3 && stopped?.code !== 0; tries += 1) {
        if (tries) await sleep(3000);
        stopped = await host(this.config, ["stop", this.id], { timeout: 150000 });
      }
      if (stopped.code !== 0) {
        console.error(`Could not confirm the container stopped, so the GPU stays reserved until that runs out. "stop" tries again. ${stopped.err.trim()}`);
        return false;
      }
    }
    return this.reservation.mayBeOurs ? this.reservation.release() : true;
  }
}

async function withGpu(config, lease, work) {
  const session = new Session(config, lease);
  const onSignal = () => session.onSignal();
  const signals = ["SIGINT", "SIGTERM", "SIGHUP", ...(process.platform === "win32" ? ["SIGBREAK"] : [])];
  for (const signal of signals) process.on(signal, onSignal);
  try {
    await session.open();
    return await Promise.race([work(session), session.interruption]);
  } finally {
    if (!(await session.close())) process.exitCode = 1;
  }
}

// --------------------------------------------------------------- deployment

async function refuseIfRunning(config) {
  const { code, err } = await host(config, ["running"], { timeout: 60000 });
  if (code === 0) throw new Failure('A session is already running on the GPU machine. Use "stop" to end it.');
  // 127: nothing was ever uploaded, so nothing can be running.
  if (code !== 1 && code !== 127) throw new Failure(`Could not check the GPU machine: ${err.trim() || `exit ${code}`}`);
}

async function deploy(config, signal = null) {
  const dir = config.host.dir;
  const tar = spawn("tar", ["-czf", "-", "viewer-web", "remote"], { cwd: ROOT, stdio: ["ignore", "pipe", "inherit"], windowsHide: true });
  const packed = new Promise((done) => {
    tar.on("close", done);
    tar.on("error", () => done(-1));
  });
  // Unpack beside the old copy and swap, so a broken upload leaves the old one working.
  const { code, err } = await remote(config, "host",
    `set -e; mkdir -p ${quote(dir)}; cd ${quote(dir)}; rm -rf app.new; mkdir app.new; tar -xzf - -C app.new; test -f app.new/remote/host.sh; rm -rf app; mv app.new app`, { input: tar.stdout, timeout: 180000, signal });
  if (signal?.aborted) return;
  if (code !== 0 || (await packed) !== 0) throw new Failure(`Upload failed: ${err.trim() || `exit ${code}`}`);
  if ((await host(config, ["image"], { timeout: 60000 })).code === 0 || signal?.aborted) return;
  console.log("Building the container image (first time only, a minute or two)…");
  const built = await host(config, ["build"], { timeout: 20 * 60 * 1000, signal });
  if (built.code !== 0 && !signal?.aborted) throw new Failure(`The image did not build:\n${(built.out + built.err).trim().slice(-2500)}`);
}

async function fetchResults(config, target) {
  mkdirSync(target, { recursive: true });
  for (let tries = 0; tries < 2; tries += 1) {
    const unpack = spawn("tar", ["-xf", "-"], { cwd: target, stdio: ["pipe", "inherit", "inherit"], windowsHide: true });
    const unpacked = new Promise((done) => unpack.on("close", done));
    const pull = spawn(config.ssh, [...SSH_OPTIONS, ...config.host.ssh, `tar -cf - -C ${quote(config.host.dir)}/out .`], { stdio: ["ignore", "pipe", "inherit"], windowsHide: true });
    const pulled = new Promise((done) => pull.on("close", done));
    unpack.stdin.on("error", () => {});
    pull.stdout.pipe(unpack.stdin);
    // Both ends must succeed: some versions of tar accept an empty archive without complaint.
    if ((await pulled) === 0 && (await unpacked) === 0) {
      for (const name of readdirSync(target)) console.log(`  ${join(target, name)}`);
      return;
    }
  }
  throw new Failure(`Could not copy the results back. They are still on the GPU machine in ${config.host.dir}/out until the next run.`);
}

// ----------------------------------------------------------------- commands

async function batch(config, command, options) {
  const target = resolve(options.out || join(ROOT, "out", "remote"));
  const plan = options.plan ? readFileSync(options.plan, "utf8") : "";
  if (plan) JSON.parse(plan); // fail here rather than on the other machine
  const args = [command];
  for (const [name, value] of Object.entries(options)) {
    if (name === "out" || name === "plan") continue;
    // Escapes that survive every shell and argument parser on the way.
    args.push(`--${name}`, name === "params" ? JSON.stringify(JSON.parse(value)).replaceAll("\\\\", "\\u005c").replaceAll('\\"', "\\u0022") : value);
  }
  if (plan) args.push("--plan", "/state/plan.json");
  args.push("--gpu", config.gpu.name, "--out", "/out");

  return withGpu(config, BATCH_LEASE_MIN, async (session) => {
    if (plan) {
      const { code } = await remote(config, "host", `cat > ${quote(config.host.dir)}/state/plan.json`, { input: plan, timeout: 60000 });
      if (code !== 0) throw new Failure("Could not upload the plan.");
      session.check();
    }
    let lastOutput = Date.now();
    const keeper = setInterval(() => session.keep(Date.now() - lastOutput < SILENT_LIMIT_MS), TICK_MS);
    try {
      const { code } = await session.start("fg", args, { show: true, onOutput: () => { lastOutput = Date.now(); } });
      session.check();
      if (code !== 0) throw new Failure(code === 3 ? "The container did not get the reserved GPU." : `The run failed (exit ${code}).`);
      await fetchResults(config, target);
    } finally {
      clearInterval(keeper);
    }
  });
}

function openInBrowser(url) {
  const [program, args] = process.platform === "win32" ? ["rundll32", ["url.dll,FileProtocolHandler", url]]
    : process.platform === "darwin" ? ["open", [url]] : ["xdg-open", [url]];
  spawn(program, args, { stdio: "ignore", detached: true }).on("error", () => {}).unref();
}

function parseUp(args) {
  const options = { scene: "", quality: "", open: true };
  const rest = args.filter((arg) => arg !== "--no-open");
  options.open = rest.length === args.length;
  const { scene, quality } = parseCommand("up", rest, { scene: "", quality: "" });
  if (scene && !SCENES.includes(scene)) throw new UsageError(`--scene takes ${SCENES.join(", ")}.`);
  if (quality && !QUALITIES.includes(quality)) throw new UsageError(`--quality takes ${QUALITIES.join(", ")}.`);
  return { ...options, scene, quality };
}

async function up(config, options) {
  return withGpu(config, LIVE_LEASE_MIN, async (session) => {
    const token = randomBytes(24).toString("base64url");
    const started = await session.start("bg", ["serve", "--host", "0.0.0.0", "--gpu", config.gpu.name, "--deadline", "/state/deadline"], { input: `${token}\n`, timeout: 150000 });
    session.check();
    if (started.code !== 0) throw new Failure(`The session did not start: ${started.err.trim()}`);

    const local = config.localPort;
    let closing = false;
    let tunnel = null;
    const openTunnel = () => {
      if (closing) return;
      tunnel = spawn(config.ssh, [...SSH_OPTIONS, "-o", "ExitOnForwardFailure=yes", "-N", "-L", `127.0.0.1:${local}:127.0.0.1:${config.host.port}`, ...config.host.ssh], { stdio: ["ignore", "ignore", "inherit"], windowsHide: true });
      tunnel.on("error", () => {});
      tunnel.on("close", () => setTimeout(openTunnel, 2000));
    };
    openTunnel();
    const status = async () => {
      try {
        const response = await fetch(`http://127.0.0.1:${local}/status`, { headers: { Authorization: `Bearer ${token}` }, signal: AbortSignal.timeout(4000) });
        return response.ok ? await response.json() : null;
      } catch {
        return null;
      }
    };
    const containerGone = async () => (await host(config, ["running"], { timeout: 60000 })).code === 1;
    const lastWords = async () => (await host(config, ["logs"], { timeout: 60000 })).out.trim().split("\n").slice(-6).join("\n");

    try {
      let ready = null;
      for (let tries = 0; tries < 60 && !ready?.ready; tries += 1) {
        await session.pause(1000);
        ready = await status();
        if (!ready && tries % 5 === 4 && (await containerGone())) break;
      }
      if (!ready?.ready) throw new Failure(`The remote lab did not become ready.\n${await lastWords()}`);
      const page = new URLSearchParams({ remote: "1", ...(options.scene && { scene: options.scene }), ...(options.quality && { quality: options.quality }) });
      const url = `http://localhost:${local}/viewer-web/?${page}#token=${token}`;
      console.log(`\nRunning on ${ready.renderer}\n\n  ${url}\n\nPress Ctrl+C to finish. It also ends 10 minutes after the page is closed or hidden.`);
      if (options.open) openInBrowser(url);

      let missed = 0;
      for (;;) {
        await session.pause(TICK_MS);
        const state = await status();
        missed = state ? 0 : missed + 1;
        if (missed >= 2 && (await containerGone())) {
          console.log(`The session ended on the GPU machine.\n${await lastWords()}`);
          return;
        }
        // Not renewed while nobody is watching: an open terminal must not keep a server awake.
        await session.keep(Boolean(state?.watching));
      }
    } finally {
      closing = true;
      tunnel?.kill();
    }
  });
}

async function status(config) {
  const reservation = new Reservation(config);
  if (reservation.settings) console.log(`reservation: ${(await reservation.held()) ? "active" : "none"}`);
  const { code, err } = await host(config, ["running"], { timeout: 60000 });
  const words = { 0: "running", 1: "not running", 127: "not running (nothing uploaded yet)" };
  console.log(`container:   ${words[code] || `unknown (${err.trim().split("\n").pop() || `exit ${code}`})`}`);
  if (code === 0) console.log((await host(config, ["logs"], { timeout: 60000 })).out);
}

// Ends whatever session there is, including one left by a crashed terminal.
async function stop(config) {
  const { code, err } = await host(config, ["stop"], { timeout: 150000 });
  if (code !== 0 && code !== 127) {
    console.error(`Could not confirm the container stopped, so the GPU stays reserved until that runs out. ${err.trim()}`);
    process.exitCode = 1;
    return;
  }
  const reservation = new Reservation(config);
  if (!(await reservation.held())) console.log("Nothing is reserved.");
  else if (!(await reservation.release())) process.exitCode = 1;
}

const nothing = (name) => (args) => { if (args.length) throw new UsageError(`${name} takes no options.`); };
const commands = {
  up: { parse: parseUp, run: up },
  status: { parse: nothing("status"), run: status },
  stop: { parse: nothing("stop"), run: stop },
  deploy: {
    parse: nothing("deploy"),
    async run(config) {
      await refuseIfRunning(config);
      await deploy(config);
      console.log("Uploaded.");
    },
  },
  uninstall: {
    parse: nothing("uninstall"),
    async run(config) {
      const { code, out, err } = await host(config, ["uninstall"], { timeout: 120000 });
      console.log((out + err).trim());
      process.exitCode = code === 0 ? 0 : 1;
    },
  },
};
for (const name of ["probe", "bench", "validate", "capture", "render"]) {
  commands[name] = { parse: (args) => parseCommand(name, args, { out: "" }), run: (config, options) => batch(config, name, options) };
}

const [name, ...args] = process.argv.slice(2);
try {
  if (!commands[name]) throw new UsageError(`Choose one of: ${Object.keys(commands).join(", ")}. The top of remote/fluidctl.mjs has examples.`);
  // Everything that can be wrong with the request is checked before a server is woken.
  const options = commands[name].parse(args);
  await commands[name].run(loadConfig(), options);
} catch (error) {
  console.error(error instanceof Failure || error instanceof UsageError ? error.message : error);
  process.exitCode = error.exitCode || 1;
}
process.exit();
