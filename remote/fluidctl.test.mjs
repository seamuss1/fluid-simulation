// Exercises fluidctl.mjs against a stand-in for ssh, so the promises that matter (reserve
// first, release only once stopped, never start after Ctrl+C) are checked without a server.

import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { SCENES, parseCommand } from "./options.mjs";

const here = dirname(fileURLToPath(import.meta.url));
const folder = mkdtempSync(join(tmpdir(), "fluidctl-test-"));

// Plays both machines. FAKE says what should go wrong; "once" faults happen one time.
writeFileSync(join(folder, "fake-ssh.mjs"), `
import { appendFileSync, readFileSync } from "node:fs";
const command = process.argv.at(-1);
const fake = process.env.FAKE;
const log = process.env.FAKE_LOG;
const word = /gpu_claim (\\w+)/.exec(command)?.[1] || /host\\.sh '(\\w+)'/.exec(command)?.[1]
  || (command.includes("app.new") ? "upload" : command.includes("tar -cf") ? "fetch" : "other");
const before = readFileSync(log, "utf8").split("\\n").filter((line) => line === word).length;
appendFileSync(log, word + "\\n");
const first = before === 0;
const pause = (ms) => new Promise((done) => setTimeout(done, ms));
const now = Date.now() / 1000;
const ends = now + (fake.startsWith("short") ? 700 : 1800);
const say = (value, code = 0) => { console.log('{"event": "progress"}'); console.log(JSON.stringify(value, null, 1)); process.exitCode = code; };
process.stdin.resume().on("error", () => {});
switch (word) {
  case "status": if (fake === "interrupt-status") await pause(700); say(fake === "held" ? { ok: true, lease: { owner: "tester" } } : { ok: true, lease: null }); break;
  case "acquire":
    if (fake === "refused") say({ ok: false, vm: { error: "held by 'someone' until 1798509422.34" } }, 1);
    else if (fake === "lostanswer") process.exitCode = 255;
    else { if (fake === "interrupt-acquire") await pause(700); say({ ok: true, lease: { expires_at: ends }, others: [{ expires_at: 5 }] }); }
    break;
  case "renew": fake === "short-renewfails" && first ? say({ ok: false, error: "network" }, 1) : say({ ok: true, lease: { expires_at: now + 700 + before } }); break;
  case "release": fake === "releasefails" && first ? (process.exitCode = 255) : say({ ok: true }); break;
  case "running": process.exitCode = fake === "busy" ? 0 : 1; break;
  case "upload": if (fake === "interrupt-upload") await pause(3000); if (fake === "badupload") process.exitCode = 1; break;
  case "deadline": {
    const end = Number(/'(\\d{10})'/.exec(command)[1]);
    if (end < now + 400 || end > ends) { console.error("bad deadline"); process.exitCode = 1; }
    if (fake === "short-deadlinefails" && before === 1) process.exitCode = 255;
    break;
  }
  case "run": await pause(fake.startsWith("short") ? 1500 : fake === "interrupt-run" ? 1200 : 0); process.exitCode = fake === "wronggpu" ? 3 : 0; break;
  case "stop": process.exitCode = fake === "stuck" ? 1 : 0; break;
  case "fetch": if (fake === "fetchfails") process.exitCode = 255; else process.stdout.write(Buffer.alloc(1024)); break; // an empty archive
}
`);

const config = { ssh: process.execPath, host: { ssh: [], docker: "docker", dir: "lab" }, gpu: { card: "card1", name: "B70" }, reserve: { ssh: [], command: "gpu_claim", owner: "tester" } };

// ssh is run as <program> -o BatchMode=yes ... <command>. Node would reject those options, so
// a preload swaps the program, and presses Ctrl+C at the moment under test.
const preload = `data:text/javascript,${encodeURIComponent(`
  import cp from "node:child_process"; import { statSync } from "node:fs"; import { syncBuiltinESMExports } from "node:module";
  const real = cp.spawn;
  const press = { "interrupt-upload": "app.new", "interrupt-acquire": "gpu_claim acquire", "interrupt-status": "gpu_claim status", "interrupt-run": "'run'" }[process.env.FAKE];
  cp.spawn = (program, args, options) => {
    if (program !== process.execPath) return real(program, args, options);
    if (press && args.at(-1).includes(press)) {
      // Once the stand-in is up, which takes a while on a busy computer.
      const size = () => statSync(process.env.FAKE_LOG).size;
      const before = size();
      const timer = setInterval(() => {
        if (size() === before) return;
        clearInterval(timer);
        setTimeout(() => process.emit("SIGINT"), 100);
      }, 20);
    }
    return real(program, [${JSON.stringify(join(folder, "fake-ssh.mjs"))}, args.at(-1)], options);
  };
  syncBuiltinESMExports();`)}`;

let count = 0;
async function run(fake, { args = ["probe"], settings = config } = {}) {
  count += 1;
  const log = join(folder, `log-${count}.txt`);
  const configPath = join(folder, `config-${count}.json`);
  writeFileSync(log, "");
  writeFileSync(configPath, JSON.stringify(settings));
  const child = spawn(process.execPath, ["--import", preload, join(here, "fluidctl.mjs"), ...args, "--out", join(folder, `out-${count}`)],
    { env: { ...process.env, FAKE: fake, FAKE_LOG: log, FLUID_REMOTE_CONFIG: configPath, FLUID_TICK_MS: "200" }, stdio: ["ignore", "pipe", "pipe"] });
  let output = "";
  child.stdout.on("data", (chunk) => { output += chunk; });
  child.stderr.on("data", (chunk) => { output += chunk; });
  const code = await new Promise((done) => child.on("close", done));
  return { code, output, steps: readFileSync(log, "utf8").trim().split("\n") };
}
const { reserve, ...unshared } = config;

try {
  const cases = {
    good: run("none"), refused: run("refused"), held: run("held"), wrong: run("wronggpu"), stuck: run("stuck"), upload: run("badupload"),
    lost: run("lostanswer"), releaseOnce: run("releasefails"), fetch: run("fetchfails"),
    pressStatus: run("interrupt-status"), pressAcquire: run("interrupt-acquire"), pressUpload: run("interrupt-upload"), pressRun: run("interrupt-run"),
    renew: run("short-renewfails"), deadline: run("short-deadlinefails"),
    busy: run("busy", { settings: unshared }), typo: run("none", { args: ["render", "--quality", "utlra"] }),
  };
  const done = {};
  for (const name in cases) done[name] = await cases[name];
  const { good, refused, held, wrong, stuck, upload, lost, releaseOnce, fetch, pressStatus, pressAcquire, pressUpload, pressRun, renew, deadline, busy, typo } = done;

  assert.equal(good.code, 0, good.output);
  assert.deepEqual(good.steps, ["status", "acquire", "running", "upload", "image", "deadline", "run", "fetch", "stop", "release"], "a normal run");

  assert.equal(refused.code, 1);
  assert.match(refused.output, /held by 'someone' until .*202\d/, "says who holds the GPU and until when");
  assert.deepEqual(refused.steps, ["status", "acquire"], "a refused GPU is never touched, and nothing is released");
  assert.deepEqual(held.steps, ["status"], "a running session is not disturbed");
  assert.deepEqual([typo.code, typo.steps], [2, [""]], "a mistake is found before anything is woken");

  assert.match(wrong.output, /did not get the reserved GPU/);
  assert.deepEqual(wrong.steps.slice(-2), ["stop", "release"], "a failed run still gives the GPU back");
  assert.equal(stuck.steps.includes("release"), false, "no release while the container may still be running");
  assert.match(stuck.output, /stays reserved until/);
  assert.equal(upload.code, 1);
  assert.deepEqual(upload.steps.slice(-2), ["upload", "release"], "no container was started, so a failed upload releases at once");
  assert.deepEqual(lost.steps, ["status", "acquire", "release"], "an unanswered reservation may have been granted, so it is given back");
  assert.deepEqual(releaseOnce.steps.slice(-2), ["release", "release"], "a failed release is tried again");
  assert.equal(fetch.code, 1, "lost results are an error");
  assert.match(fetch.output, /still on the GPU machine/);

  assert.deepEqual(pressStatus.steps, ["status"], "Ctrl+C before the reservation reserves nothing");
  assert.deepEqual(pressAcquire.steps, ["status", "acquire", "release"], "Ctrl+C while reserving releases as soon as it can");
  assert.match(pressAcquire.output, /Stopping\. The server has to answer/);
  assert.deepEqual(pressUpload.steps, ["status", "acquire", "running", "upload", "release"], "Ctrl+C during the upload never starts a container");
  assert.deepEqual(pressRun.steps.slice(-3), ["run", "stop", "release"], "Ctrl+C during a run stops the container, then releases");
  for (const pressed of [pressStatus, pressAcquire, pressUpload, pressRun]) assert.equal(pressed.code, 1);

  assert.equal(renew.code, 0, "one failed renewal does not end a run");
  assert.ok(renew.steps.filter((step) => step === "renew").length >= 2, "and it is tried again");
  assert.equal(deadline.code, 0);
  assert.ok(deadline.steps.filter((step) => step === "deadline").length >= 3, "a deadline that did not arrive is sent again");

  assert.match(busy.output, /already running/);
  assert.deepEqual(busy.steps, ["running"], "on an unshared GPU a second command leaves the first alone");

  // The scene list is written down once more in options.mjs; keep it honest.
  const files = readdirSync(join(here, "..", "viewer-web", "src", "scenes"));
  const ids = files.map((name) => /^\s+id: "(\w+)",\n\s+title:/m.exec(readFileSync(join(here, "..", "viewer-web", "src", "scenes", name), "utf8").replaceAll("\r", ""))?.[1]);
  assert.deepEqual([...ids].sort(), [...SCENES].sort());
  assert.equal(parseCommand("render", ["--size=3840x2160", "--params={\"a\":1}"]).size, "3840x2160", "both option styles work");
  for (const bad of [["--fps", "7"], ["--size", "big"], ["--params", "nope"], ["--seconds", ""], ["--scene", "sheer"], ["--colour", "red"], ["--out"]]) {
    assert.throws(() => parseCommand("render", bad, { out: "" }), { exitCode: 2 }, bad.join(" "));
  }
  console.log("Remote control tests passed.");
} finally {
  rmSync(folder, { recursive: true, force: true });
}
