import assert from "node:assert/strict";
import { FILM_TIERS, TIERS, classifyRenderer, createGovernor, forTier, graphicsAdvice, tierIndexById } from "./src/quality.js";

// Renderer names as Chrome reports them through ANGLE.
assert.equal(classifyRenderer("ANGLE (Intel, Intel(R) Iris(R) Xe Graphics (0x000046A8) Direct3D11 vs_5_0 ps_5_0, D3D11)").tier, "medium");
assert.equal(classifyRenderer("ANGLE (Intel, Intel(R) Arc(TM) Pro B70 Graphics Direct3D11 vs_5_0 ps_5_0, D3D11)").kind, "dedicated");
assert.equal(classifyRenderer("ANGLE (NVIDIA, NVIDIA GeForce RTX 5060 Ti (0x00002D04) Direct3D11 vs_5_0 ps_5_0, D3D11)").tier, "ultra");
assert.equal(classifyRenderer("ANGLE (Intel, Vulkan 1.4.363 (Intel(R) Graphics (BMG G31) (0x0000E223)), Intel open-source Mesa driver)").kind, "dedicated");
assert.equal(classifyRenderer("ANGLE (Intel, Vulkan 1.4.363 (Intel(R) Iris(R) Xe Graphics (RPL-P) (0x0000A7A0)), Intel open-source Mesa driver)").kind, "integrated");
assert.equal(classifyRenderer("ANGLE (AMD, AMD Radeon(TM) Graphics Direct3D11 vs_5_0 ps_5_0, D3D11)").kind, "integrated");
assert.equal(classifyRenderer("ANGLE (Google, Vulkan 1.3.0 (SwiftShader Device (Subzero)), SwiftShader driver)").tier, "low");
assert.equal(classifyRenderer("").tier, "low");

// Advice names the user's own browser, and only when there is something to do.
const chrome = "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/159.0.0.0 Safari/537.36";
assert.match(graphicsAdvice("software", chrome), /In Chrome, .*graphics acceleration/);
assert.doesNotMatch(graphicsAdvice("none", chrome), /slowly/);
assert.match(graphicsAdvice("integrated", `${chrome} Edg/159.0.0.0`), /set Edge to High performance/);
assert.match(graphicsAdvice("integrated", "Mozilla/5.0 (Windows NT 10.0; Win64; x64; rv:150.0) Gecko/20100101 Firefox/150.0"), /set Firefox/);
assert.equal(graphicsAdvice("integrated", chrome.replace("Windows NT 10.0; Win64; x64", "Macintosh; Intel Mac OS X 10_15_7")), "");
assert.equal(graphicsAdvice("dedicated", chrome), "");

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
