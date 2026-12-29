// Command-line options shared by fluidctl.mjs and runner.mjs, so a mistake is
// found on the workstation before a server is woken for it.

import { parseArgs } from "node:util";

export const QUALITIES = ["low", "medium", "high", "ultra", "extreme"];
// Finer than anything can show live, so only for pictures and videos.
export const FILM_QUALITIES = [...QUALITIES, "studio", "cinema"];
export const SCENES = ["tunnel", "candle", "convection", "shear", "ripple", "gas", "paint", "sparks", "pour"];

export class UsageError extends Error {
  exitCode = 2;
}

const number = (min, max) => (name, text) => {
  const value = Number(text);
  if (text.trim() === "" || !Number.isFinite(value) || value < min || value > max) throw new UsageError(`--${name} must be between ${min} and ${max}.`);
};
const oneOf = (list) => (name, text) => {
  if (!list.includes(text)) throw new UsageError(`--${name} takes ${list.join(", ")}; not "${text}".`);
};
const listOf = (list) => (name, text) => text.split(",").forEach((item) => oneOf(list)(name, item));
const size = (name, text) => {
  const match = /^(\d+)x(\d+)$/.exec(text);
  if (!match || match[1] < 64 || match[2] < 64 || match[1] > 7680 || match[2] > 4320) throw new UsageError(`--${name} looks like 1920x1080 (at most 7680x4320).`);
};
const json = (name, text) => {
  let value = null;
  try {
    value = JSON.parse(text);
  } catch {
    // Reported below.
  }
  if (!value || typeof value !== "object" || Array.isArray(value)) throw new UsageError(`--${name} must be a JSON object, for example {"palette":"neptune"}.`);
};
const rate = (name, text) => {
  number(10, 60)(name, text);
  if (60 % Number(text)) throw new UsageError(`--${name} must divide 60, the simulation rate.`);
};
const anything = (name, text) => {
  if (!text) throw new UsageError(`--${name} needs a value.`);
};

const CHECKS = {
  scene: oneOf(SCENES), scenes: listOf(SCENES), size, params: json, fps: rate, plan: anything, out: anything, gpu: anything,
  ticks: number(10, 5000), warmup: number(0, 5000), seconds: number(0.1, 600), skip: number(0, 3600), crf: number(0, 40),
};

// Options each command understands, and their defaults.
export const COMMANDS = {
  probe: {},
  validate: {},
  bench: { quality: "medium,ultra", scenes: SCENES.join(","), size: "1920x1080", params: "{}", ticks: "120", warmup: "120" },
  capture: { scene: "shear", quality: "high", size: "1920x1080", params: "{}", plan: "" },
  render: { scene: "shear", quality: "ultra", size: "1920x1080", params: "{}", plan: "", seconds: "20", skip: "0", fps: "60", crf: "16" },
};

// Parses and checks the options of one batch command. `more` adds options
// that only the caller knows, with their defaults.
export function parseCommand(command, args, more = {}) {
  const defaults = { ...COMMANDS[command], ...more };
  let values;
  try {
    ({ values } = parseArgs({ args, options: Object.fromEntries(Object.keys(defaults).map((name) => [name, { type: "string" }])) }));
  } catch (error) {
    throw new UsageError(`${command}: ${error.message.split(/\. |\n/)[0].replace(/\.$/, "")}.`);
  }
  for (const [name, text] of Object.entries(values)) {
    if (name === "quality") (command === "bench" ? listOf(QUALITIES) : oneOf(["capture", "render"].includes(command) ? FILM_QUALITIES : QUALITIES))(name, text);
    else CHECKS[name]?.(name, text);
  }
  return { ...defaults, ...values };
}
