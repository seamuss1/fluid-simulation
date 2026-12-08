import assert from "node:assert/strict";
import { TIERS, classifyRenderer, createGovernor, tierIndexById } from "./src/quality.js";

// Renderer names as Chrome reports them through ANGLE.
assert.equal(classifyRenderer("ANGLE (Intel, Intel(R) Iris(R) Xe Graphics (0x000046A8) Direct3D11 vs_5_0 ps_5_0, D3D11)").tier, "medium");
assert.equal(classifyRenderer("ANGLE (Intel, Intel(R) Arc(TM) Pro B70 Graphics Direct3D11 vs_5_0 ps_5_0, D3D11)").kind, "dedicated");
assert.equal(classifyRenderer("ANGLE (NVIDIA, NVIDIA GeForce RTX 5060 Ti (0x00002D04) Direct3D11 vs_5_0 ps_5_0, D3D11)").tier, "ultra");
assert.equal(classifyRenderer("ANGLE (AMD, AMD Radeon(TM) Graphics Direct3D11 vs_5_0 ps_5_0, D3D11)").kind, "integrated");
assert.equal(classifyRenderer("ANGLE (Google, Vulkan 1.3.0 (SwiftShader Device (Subzero)), SwiftShader driver)").tier, "low");
assert.equal(classifyRenderer("").tier, "low");

// Tiers only ever get heavier, so stepping down always sheds work.
for (let index = 1; index < TIERS.length; index += 1) {
  for (const key of ["flowGrid", "latticeGrid", "latticeSteps", "waveGrid", "pressureCycles"]) {
    assert.ok(TIERS[index][key] >= TIERS[index - 1][key], `${key} must not shrink from ${TIERS[index - 1].id} to ${TIERS[index].id}`);
  }
}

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
