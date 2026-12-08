// Quality tiers and the automatic governor.
//
// A tier changes fidelity only: grid sizes, pressure-solver cycles, and how many
// solver steps run per displayed frame. Scene parameters are expressed in
// domain units, so the same scene behaves the same way on every tier.

export const TIERS = [
  {
    id: "low", label: "Low", hint: "Older or software graphics",
    flowGrid: 224, dyeScale: 1, pressureCycles: 1,
    latticeGrid: 320, latticeSteps: 5, waveGrid: 320, maxPixelRatio: 1,
  },
  {
    id: "medium", label: "Medium", hint: "Integrated laptop graphics",
    flowGrid: 384, dyeScale: 2, pressureCycles: 1,
    latticeGrid: 512, latticeSteps: 8, waveGrid: 512, maxPixelRatio: 1.5,
  },
  {
    id: "high", label: "High", hint: "Recent integrated or entry dedicated GPU",
    flowGrid: 640, dyeScale: 2, pressureCycles: 2,
    latticeGrid: 800, latticeSteps: 12, waveGrid: 800, maxPixelRatio: 2,
  },
  {
    id: "ultra", label: "Ultra", hint: "Dedicated GPU",
    flowGrid: 1024, dyeScale: 2, pressureCycles: 2,
    latticeGrid: 1280, latticeSteps: 16, waveGrid: 1280, maxPixelRatio: 2,
  },
  {
    id: "extreme", label: "Extreme", hint: "High-end dedicated GPU",
    flowGrid: 1536, dyeScale: 2, pressureCycles: 3,
    latticeGrid: 1920, latticeSteps: 20, waveGrid: 1920, maxPixelRatio: 2,
  },
];

export const tierIndexById = (id) => TIERS.findIndex((tier) => tier.id === id);

const SOFTWARE = /swiftshader|software|llvmpipe|warp|basic render/i;
const DEDICATED = /\b(rtx|gtx|geforce|quadro|radeon (rx|pro)|rx \d{3,4}|arc(\(tm\))? ?(pro )?[ab]\d{2,3}|titan)\b/i;
const APPLE_SILICON = /apple (m\d|gpu)/i;
const MOBILE = /adreno|mali|powervr|apple a\d/i;

// A first guess from the renderer name. It only picks where the governor
// starts; measured GPU time decides where it ends up.
export function classifyRenderer(renderer) {
  const name = String(renderer || "");
  if (!name || SOFTWARE.test(name)) return { kind: "software", tier: "low" };
  if (DEDICATED.test(name)) return { kind: "dedicated", tier: "ultra" };
  if (APPLE_SILICON.test(name)) return { kind: "integrated", tier: "high" };
  if (MOBILE.test(name)) return { kind: "mobile", tier: "low" };
  return { kind: "integrated", tier: "medium" };
}

// Moves the tier from measured GPU time per displayed frame. Display frame
// rate is deliberately not an input: it is capped by vsync and throttled in
// background or embedded views, so it can neither prove headroom nor reliably
// prove overload. Samples come from GPU timer queries, or from an occasional
// blocking probe where the browser does not expose them.
export function createGovernor({ index, maxIndex = TIERS.length - 1, budgetMs = 1000 / 60 } = {}) {
  const state = { index, ceiling: maxIndex, heavySamples: 0, lightSamples: 0, settleSamples: 2 };

  function change(next) {
    state.index = next;
    state.heavySamples = 0;
    state.lightSamples = 0;
    state.settleSamples = 2; // skip samples polluted by reallocation and shader warm-up
    return next;
  }

  return {
    state,
    reset(nextIndex) {
      change(nextIndex);
      state.ceiling = maxIndex;
    },
    // `frameMs` is the display's current frame interval, the time actually
    // available per frame (60 Hz, 144 Hz, or a throttled embedded view).
    // Returns the new tier index when the tier should change, otherwise null.
    gpuSample(gpuMs, frameMs = budgetMs) {
      if (!Number.isFinite(gpuMs)) return null;
      const budget = Math.min(50, Math.max(4, frameMs));
      if (state.settleSamples > 0) {
        state.settleSamples -= 1;
        return null;
      }
      state.heavySamples = gpuMs > budget * 0.85 ? state.heavySamples + 1 : 0;
      state.lightSamples = gpuMs < budget * 0.2 ? state.lightSamples + 1 : 0;
      if (state.heavySamples >= 3 && state.index > 0) {
        // Remember that the tier above did not fit, so it is not retried.
        state.ceiling = state.index - 1;
        return change(state.index - 1);
      }
      if (state.lightSamples >= 5 && state.index < state.ceiling) {
        return change(state.index + 1);
      }
      return null;
    },
  };
}
