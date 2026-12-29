import assert from "node:assert/strict";
import { FILM_TIERS, TIERS, classifyRenderer, createGovernor, forTier, graphicsAdvice, tierIndexById } from "./src/quality.js";
import { graphicsSteps, shortRenderer } from "./src/graphics-help.js";

// Renderer names as Chrome reports them through ANGLE.
assert.equal(classifyRenderer("ANGLE (Intel, Intel(R) Iris(R) Xe Graphics (0x000046A8) Direct3D11 vs_5_0 ps_5_0, D3D11)").tier, "medium");
assert.equal(classifyRenderer("ANGLE (Intel, Intel(R) Arc(TM) Pro B70 Graphics Direct3D11 vs_5_0 ps_5_0, D3D11)").kind, "dedicated");
assert.equal(classifyRenderer("ANGLE (NVIDIA, NVIDIA GeForce RTX 5060 Ti (0x00002D04) Direct3D11 vs_5_0 ps_5_0, D3D11)").tier, "ultra");
assert.equal(classifyRenderer("ANGLE (Intel, Vulkan 1.4.363 (Intel(R) Graphics (BMG G31) (0x0000E223)), Intel open-source Mesa driver)").kind, "dedicated");
assert.equal(classifyRenderer("ANGLE (Intel, Vulkan 1.4.363 (Intel(R) Iris(R) Xe Graphics (RPL-P) (0x0000A7A0)), Intel open-source Mesa driver)").kind, "integrated");
assert.equal(classifyRenderer("ANGLE (AMD, AMD Radeon(TM) Graphics Direct3D11 vs_5_0 ps_5_0, D3D11)").kind, "integrated");
assert.equal(classifyRenderer("ANGLE (Google, Vulkan 1.3.0 (SwiftShader Device (Subzero)), SwiftShader driver)").tier, "low");
assert.equal(classifyRenderer("").tier, "low");

// Advice names the user's own browser.
const chrome = "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/159.0.0.0 Safari/537.36";
assert.match(graphicsAdvice(chrome), /In Chrome, .*graphics acceleration/);

// A laptop's NVIDIA or AMD card counts as one, whatever its series, and the
// chip in the processor does not.
const d3d = (vendor, name) => `ANGLE (${vendor}, ${name} (0x00001234) Direct3D11 vs_5_0 ps_5_0, D3D11)`;
for (const name of ["NVIDIA RTX A3000 Laptop GPU", "NVIDIA T600 Laptop GPU", "NVIDIA Quadro P620", "NVIDIA GeForce MX450"]) assert.equal(classifyRenderer(d3d("NVIDIA", name)).kind, "dedicated", name);
for (const name of ["AMD Radeon RX 6600M", "AMD Radeon(TM) RX 7700S", "AMD Radeon Pro W6600", "AMD Radeon R9 200 Series", "Radeon RX Vega", "AMD Radeon RX Vega 64", "Radeon (TM) RX 480 Graphics", "Intel(R) Arc(TM) A370M Graphics"]) assert.equal(classifyRenderer(d3d("AMD", name)).kind, "dedicated", name);
for (const name of ["Intel(R) UHD Graphics", "Intel(R) Arc(TM) 140V GPU (16GB)", "AMD Radeon 780M Graphics", "AMD Radeon(TM) Vega 8 Graphics", "AMD Radeon(TM) RX Vega 10 Graphics", "AMD Radeon(TM) RX Vega 11 Graphics"]) assert.equal(classifyRenderer(d3d("", name)).kind, "integrated", name);

assert.equal(classifyRenderer("ANGLE (NVIDIA Corporation, NVIDIA Tegra X1, OpenGL ES 3.2)").kind, "mobile");
assert.equal(classifyRenderer("ANGLE (NVIDIA, NVIDIA GeForce GTX 980 Direct3D11 vs_5_0 ps_5_0), or similar").kind, "dedicated");

// On Windows Chrome and Edge have a page for it, which must be the person's own
// browser's. Others go through the system's settings, and a Mac needs nothing.
const firefox = "Mozilla/5.0 (Windows NT 10.0; Win64; x64; rv:150.0) Gecko/20100101 Firefox/150.0";
const mac = chrome.replace("Windows NT 10.0; Win64; x64", "Macintosh; Intel Mac OS X 10_15_7");
const uhd = "Intel UHD Graphics";
assert.equal(graphicsSteps("integrated", chrome, uhd).address, "chrome://flags/#force-high-performance-gpu");
assert.equal(graphicsSteps("integrated", `${chrome} Edg/159.0.0.0`, uhd).address, "edge://flags/#force-high-performance-gpu");
assert.match(graphicsSteps("integrated", `${chrome} Edg/159.0.0.0`, uhd).otherwise, /Add Edge .*High performance/);
assert.equal(graphicsSteps("integrated", firefox, uhd).address, undefined);
assert.match(graphicsSteps("integrated", firefox, uhd).steps.join(" "), /Add Firefox .*High performance/);
assert.equal(graphicsSteps("integrated", mac, uhd), null);
assert.equal(graphicsSteps("dedicated", chrome, "NVIDIA T600 Laptop GPU"), null);
assert.equal(graphicsSteps("software", chrome, "").address, "chrome://settings/system");
assert.ok(graphicsSteps("software", firefox, "").steps.length > 0);

// Only what is known to sit in a processor is called that: a hidden name or an
// old card may be the fast one already.
const similar = (vendor, name) => `ANGLE (${vendor}, ${name} Direct3D11 vs_5_0 ps_5_0), or similar`;
for (const [renderer, shown, offered] of [
  [d3d("Intel", "Intel(R) UHD Graphics"), "Intel UHD Graphics", true],
  [d3d("Intel", "Intel(R) Arc(TM) 140V GPU (16GB)"), "Intel Arc 140V GPU", true],
  [d3d("AMD", "AMD Radeon(TM) Graphics"), "AMD Radeon Graphics", true],
  [d3d("AMD", "AMD Radeon 780M Graphics"), "AMD Radeon 780M Graphics", true],
  [d3d("AMD", "AMD Radeon(TM) RX Vega 10 Graphics"), "AMD Radeon RX Vega 10 Graphics", true],
  [similar("Intel", "Intel(R) HD Graphics"), "Intel HD Graphics or similar", true],
  [d3d("NVIDIA", "NVIDIA RTX A3000 Laptop GPU"), "NVIDIA RTX A3000 Laptop GPU", false],
  [similar("NVIDIA", "NVIDIA GeForce GTX 980"), "NVIDIA GeForce GTX 980 or similar", false],
  [similar("AMD", "Radeon R9 200 Series"), "Radeon R9 200 Series or similar", false],
  [d3d("AMD", "AMD Radeon HD 7900 Series"), "AMD Radeon HD 7900 Series", false],
  ["Mozilla", "Mozilla", false],
  ["ANGLE (Intel, Mesa Intel(R) UHD Graphics 620 (KBL GT2), OpenGL 4.6)", "Intel UHD Graphics 620", true],
  ["ANGLE (Intel, Vulkan 1.4.363 (Intel(R) Graphics (BMG G31) (0x0000E223)), Intel open-source Mesa driver)", "Intel Graphics (BMG G31)", false],
  ["ANGLE (Apple, ANGLE Metal Renderer: Apple M3, Unspecified Version)", "Apple M3", false],
]) {
  const { kind } = classifyRenderer(renderer);
  assert.equal(shortRenderer(renderer), shown);
  assert.equal(Boolean(graphicsSteps(kind, chrome, shortRenderer(renderer))), offered, `${shown} counts as ${kind}`);
}
assert.equal(classifyRenderer(similar("AMD", "Radeon R9 200 Series")).tier, "medium");

// Tiers only ever get heavier, so stepping down always sheds work.
for (let index = 1; index < FILM_TIERS.length; index += 1) {
  for (const key of ["flowGrid", "latticeGrid", "latticeSteps", "waveGrid", "pressureCycles"]) {
    assert.ok(FILM_TIERS[index][key] >= FILM_TIERS[index - 1][key], `${key} must not shrink from ${FILM_TIERS[index - 1].id} to ${FILM_TIERS[index].id}`);
  }
}

// What is too heavy to play live is out of reach of the governor, the quality
// menu and the address bar.
assert.deepEqual(FILM_TIERS.slice(0, TIERS.length), TIERS);
for (const tier of FILM_TIERS) assert.equal(tierIndexById(tier.id) < 0, Boolean(tier.filmOnly));
assert.equal(createGovernor({ index: 0 }).state.ceiling, TIERS.length - 1);

// A tier a scene does not know gets the next lighter one, never a random one.
const numbers = { low: 1, high: 3, extreme: 5 };
assert.deepEqual(FILM_TIERS.map((tier) => forTier(numbers, tier)), [1, 1, 3, 3, 5, 5, 5]);

const feed = (governor, value, count) => {
  let change = null;
  for (let index = 0; index < count; index += 1) change = governor.gpuSample(value) ?? change;
  return change;
};

// Sustained overload steps down exactly one tier, after the settle samples.
const start = tierIndexById("high");
let governor = createGovernor({ index: start });
assert.equal(feed(governor, 30, 4), null, "two settle samples plus two heavy samples must not act yet");
assert.equal(governor.gpuSample(30), start - 1);

// A single spike is ignored.
governor = createGovernor({ index: start });
feed(governor, 5, 2);
assert.equal(governor.gpuSample(40), null);
assert.equal(feed(governor, 8, 10), null, "moderate load holds the tier");

// Measured headroom steps up, but never back onto a tier that just failed.
governor = createGovernor({ index: start });
assert.equal(feed(governor, 1, 7), start + 1, "sustained headroom steps up one tier");
assert.equal(feed(governor, 30, 5), start, "the heavier tier then proves too slow");
assert.equal(feed(governor, 1, 40), null, "the failed tier is not retried");
assert.equal(governor.state.index, start);

// Unusable samples (no timer result yet) never change anything.
governor = createGovernor({ index: 0 });
assert.equal(feed(governor, NaN, 50), null);
assert.equal(feed(governor, 30, 50), null, "cannot step below the lowest tier");

// The budget follows the display's frame interval: 12 ms of GPU work is
// overload at 144 Hz but comfortable at 60 Hz.
governor = createGovernor({ index: start });
for (let index = 0; index < 12; index += 1) assert.equal(governor.gpuSample(12, 1000 / 60), null);
governor = createGovernor({ index: start });
let fastDisplayChange = null;
for (let index = 0; index < 6; index += 1) fastDisplayChange = governor.gpuSample(12, 1000 / 144) ?? fastDisplayChange;
assert.equal(fastDisplayChange, start - 1);

console.log("Quality tier tests passed.");
