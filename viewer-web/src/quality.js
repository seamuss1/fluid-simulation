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

// Too heavy to play live, so only films use these (see film.js). They are kept
// out of TIERS, which the governor and the quality menu walk through.
export const FILM_TIERS = [
  ...TIERS,
  {
    id: "studio", label: "Studio", hint: "Finer than any live quality", filmOnly: true,
    flowGrid: 2048, dyeScale: 2, pressureCycles: 3,
    latticeGrid: 2930, latticeSteps: 30, waveGrid: 2880, maxPixelRatio: 2,
  },
  {
    id: "cinema", label: "Cinema", hint: "The finest, and slow", filmOnly: true,
    flowGrid: 3072, dyeScale: 2, pressureCycles: 4,
    latticeGrid: 3880, latticeSteps: 40, waveGrid: 3840, maxPixelRatio: 2,
  },
];

// A scene's own numbers by tier id. A tier the scene does not list gets those
// of the next lighter one it does.
export function forTier(numbers, tier) {
  let index = FILM_TIERS.findIndex(({ id }) => id === tier.id);
  while (index > 0 && !numbers[FILM_TIERS[index].id]) index -= 1;
  return numbers[FILM_TIERS[index].id];
}

export const tierIndexById = (id) => TIERS.findIndex((tier) => tier.id === id);

const SOFTWARE = /swiftshader|software|llvmpipe|warp|basic render/i;
const DEDICATED = /\b(nvidia(?!,? tegra)|rtx|gtx|geforce|quadro|radeon(\(tm\))? (rx|pro|r9|vii)|rx \d{3,4}|arc(\(tm\))? ?(pro )?[ab]\d{2,3}|titan)\b/i;
// Mesa names some Intel cards only by chip: DG2 and BMG are the Arc families.
const INTEL_DEDICATED_CHIP = /\((dg2|bmg)\b/i;
const APPLE_SILICON = /apple (m\d|gpu)/i;
const MOBILE = /adreno|mali|powervr|apple a\d/i;

// A first guess from the renderer name. It only picks where the governor
// starts; measured GPU time decides where it ends up.
export function classifyRenderer(renderer) {
  const name = String(renderer || "");
  if (!name || SOFTWARE.test(name)) return { kind: "software", tier: "low" };
  if (DEDICATED.test(name) || INTEL_DEDICATED_CHIP.test(name)) return { kind: "dedicated", tier: "ultra" };
  if (APPLE_SILICON.test(name)) return { kind: "integrated", tier: "high" };
  if (MOBILE.test(name)) return { kind: "mobile", tier: "low" };
  return { kind: "integrated", tier: "medium" };
}

const browserOf = (userAgent) => (/Electron\//.test(userAgent) ? "" : /Edg\//.test(userAgent) ? "Edge" : /Firefox\//.test(userAgent) ? "Firefox" : /Chrome\//.test(userAgent) ? "Chrome" : "");

// One sentence for a page without a graphics card, or "" when it has one.
export function graphicsAdvice(kind, userAgent) {
  if (kind !== "software" && kind !== "none") return "";
  const browser = browserOf(userAgent);
  const effect = kind === "none" ? "" : ", so everything runs slowly";
  if (browser === "Chrome" || browser === "Edge") {
    return `${browser} is not using your graphics card${effect}. In ${browser}, open Settings, then System, turn on "Use graphics acceleration when available", and restart ${browser}.`;
  }
  return `Your browser is not using your graphics card${effect}. Turn on hardware acceleration in its settings and restart it.`;
}

// How to get the lab onto a faster GPU than the browser gave it, or null when
// nothing can be done. `address` is a page of the browser that no link may
// open, so the person has to; the first step is to go there.
export function graphicsSteps(kind, userAgent) {
  const browser = browserOf(userAgent);
  const chromium = browser === "Chrome" || browser === "Edge";
  const own = browser.toLowerCase();
  const relaunch = "Press Relaunch. All your tabs close and open again, so save your work first, and a film you want to keep.";
  if (kind === "software") {
    if (chromium) return { address: `${own}://settings/system`, steps: ["Turn on “Use graphics acceleration when available”.", relaunch] };
    return { steps: ["Turn on hardware acceleration in your browser’s settings.", "Restart the browser."] };
  }
  if (kind !== "integrated" || !/Windows/.test(userAgent)) return null;
  const program = browser || "this program";
  const windows = [
    "Open Windows Settings, then System, Display, Graphics (at the very bottom).",
    `Add ${program} if it is not in the list, open its options and choose High performance.`,
    `Restart ${program}.`,
  ];
  if (!chromium) return { steps: windows };
  return {
    address: `${own}://flags/#force-high-performance-gpu`,
    steps: ["Set “Force High Performance GPU” to Enabled.", relaunch],
    otherwise: windows.join(" "),
  };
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
