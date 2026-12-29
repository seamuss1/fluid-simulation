// On a computer with two graphics chips Windows picks the one a browser uses,
// usually the slow one inside the processor. Chrome and Edge ignore a page that
// asks for the other. So the lab says which one it got, and how to change that.

const KEY = "fluidlab.graphics";
const byId = (id) => document.getElementById(id);

const browserOf = (userAgent) => (/Electron\//.test(userAgent) ? "" : /Edg\//.test(userAgent) ? "Edge" : /Firefox\//.test(userAgent) ? "Firefox" : /Chrome\//.test(userAgent) ? "Chrome" : "");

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

function recall() {
  try {
    return JSON.parse(localStorage.getItem(KEY)) || {};
  } catch {
    return {}; // storage is not available, or holds something else
  }
}

// `name` of the chip in use, its `kind` (see classifyRenderer), and whether the
// page has nobody to tell (`quiet`): a stream, or a GPU it was told to insist on.
export function createGraphicsHelp({ name, kind, quiet, userAgent, onNotice }) {
  const help = quiet ? null : graphicsSteps(kind, userAgent);
  const known = recall(); // last: slow chip seen last time, settled and hidden: chips the person has answered for
  const remember = (news) => {
    Object.assign(known, news);
    try {
      localStorage.setItem(KEY, JSON.stringify(known));
    } catch {
      // Then it is only known until the page closes.
    }
  };
  const software = kind === "software";
  const dialog = byId("graphics-dialog");
  const offer = byId("graphics-offer");
  let answered = null; // called when the dialog closes

  if (!quiet && !help && known.last) {
    if (known.last !== name) onNotice(`Now running on ${name}.`, { seconds: 8 });
    remember({ last: "" });
  }

  function open() {
    dialog.returnValue = "";
    if (!dialog.open) dialog.showModal();
    return new Promise((resolve) => { answered = resolve; });
  }

  async function copyAddress() {
    const field = byId("graphics-address");
    const button = byId("graphics-copy");
    field.select();
    // Older browsers, and pages without https, only know the second way.
    const copied = await (navigator.clipboard?.writeText(field.value).then(() => true, () => false) ?? false) || document.execCommand("copy");
    button.textContent = copied ? "Copied" : "Press Ctrl+C";
    window.setTimeout(() => { button.textContent = "Copy"; }, 3000);
  }

  function fill() {
    byId("graphics-title").textContent = software ? "Turn on your graphics card" : "Use your graphics card";
    byId("graphics-why").textContent = software
      ? "Your browser draws this page with the processor alone. A graphics chip does the same work many times faster."
      : `Fluid Lab is running on ${name}, the chip built into your processor. If this computer also has an NVIDIA or AMD graphics card, that one is probably several times faster, and your browser is not using it. A web page cannot switch to it. You can, and it only has to be done once:`;
    byId("graphics-link").hidden = !help.address;
    byId("graphics-address").value = help.address || "";
    byId("graphics-steps").append(...help.steps.map((text) => {
      const item = document.createElement("li");
      item.textContent = text;
      return item;
    }));
    byId("graphics-after").textContent = software
      ? "The line at the bottom of the picture names what the lab runs on."
      : "The line at the bottom of the picture then names your graphics card. The browser uses it for every page, so a laptop's battery runs down sooner.";
    byId("graphics-otherwise").hidden = !help.otherwise;
    byId("graphics-otherwise-text").textContent = help.otherwise || "";
    byId("graphics-only").textContent = software ? "Carry on without" : "There is no other card";
    byId("graphics-offer-title").textContent = software ? "Running without a graphics card" : `Running on ${name}`;
    byId("graphics-offer-text").textContent = software ? "Everything is slow like this." : "If this computer also has an NVIDIA or AMD card, your browser is not using it.";
    for (const button of document.querySelectorAll("[data-graphics-help]")) {
      button.hidden = false;
      button.textContent = software ? "Turn it on…" : "Use the graphics card…";
    }
  }

  if (help) {
    if (!software) remember({ last: name });
    fill();
    offer.hidden = known.settled === name || known.hidden === name;
    byId("graphics-offer-close").addEventListener("click", () => {
      offer.hidden = true;
      remember({ hidden: name });
    });
    byId("graphics-copy").addEventListener("click", copyAddress);
    byId("graphics-only").addEventListener("click", () => {
      offer.hidden = true;
      remember({ settled: name });
      dialog.close("settled");
    });
    for (const button of document.querySelectorAll("#graphics-offer [data-graphics-help], .panel [data-graphics-help]")) button.addEventListener("click", open);
    dialog.addEventListener("close", () => {
      answered?.(dialog.returnValue === "settled");
      answered = null;
    });
  }

  return {
    name: software ? "your processor" : name,
    // What speaks against a long film on this chip, or "" when nothing does or
    // the person has ruled out that there is a faster one.
    get doubt() {
      if (!help || known.settled === name) return "";
      return software
        ? "Your browser is not using a graphics card, which would be many times faster."
        : "If this computer also has an NVIDIA or AMD graphics card, that would probably be several times faster, but your browser is not using it.";
    },
    // Resolves when the dialog closes, to true if there is nothing faster.
    open,
  };
}
