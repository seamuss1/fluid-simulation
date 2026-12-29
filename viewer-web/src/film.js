// "Render, then play": computes a film of the current scene frame by frame,
// however long each takes, and then plays it in real time. The scene on the
// stage is only covered meanwhile; it holds still and carries on afterwards.

import { FRAME_RATE } from "./film-encoder.js";
import { clearLeftovers, roomForFilm } from "./film-store.js";
import { Take } from "./film-take.js";
import { FILM_TIERS } from "./quality.js";

const LONGEST_SIDE = 3840;
const PICTURES = [["1080p", 1920, 1080], ["1440p", 2560, 1440], ["4K", 3840, 2160]];
// A film that may take longer than this many seconds says so, and starts by
// itself after a countdown. Shorter ones just start.
const ASK_ABOVE = 30;
const COUNTDOWN = 10;
const KEEP_FROM = FRAME_RATE / 2; // fewer frames than this are not worth keeping
const OPENING = 3 * FRAME_RATE; // frames, after which a scene that opens calm no longer is
const DOUBLE_CLICK = 450; // milliseconds

const byId = (id) => document.getElementById(id);

const oneOf = (count, unit) => `${count} ${unit}${count === 1 ? "" : "s"}`;

function roundedTime(seconds) {
  if (seconds < 55) return [Math.max(5, Math.round(seconds / 5) * 5), "second"];
  if (seconds < 3300) return [Math.max(1, Math.round(seconds / 60)), "minute"];
  return [Math.round(seconds / 1800) / 2, "hour"];
}

function roundedSize(bytes) {
  if (bytes >= 995e6) return [(bytes / 1e9).toFixed(1), "GB"];
  const step = bytes < 100e6 ? 1e6 : 10e6;
  return [Math.max(1, Math.round(bytes / step) * (step / 1e6)), "MB"];
}

// "about 2 minutes", or "40 seconds to 2 minutes" where it is less certain.
function spokenTime(low, high = low) {
  if (high < 8) return "a few seconds";
  const [from, small] = roundedTime(low);
  const [to, large] = roundedTime(high);
  if (from === to && small === large) return `about ${oneOf(to, large)}`;
  return `${small === large ? from : oneOf(from, small)} to ${oneOf(to, large)}`;
}

function spokenSize(low, high = low) {
  const [from, small] = roundedSize(low);
  const [to, large] = roundedSize(high);
  if (from === to && small === large) return `${to} ${large}`;
  return `${small === large ? from : `${from} ${small}`} to ${to} ${large}`;
}

const clockTime = (seconds) => `${Math.floor(seconds / 60)}:${String(Math.floor(seconds % 60)).padStart(2, "0")}`;

function spokenPace(frameSeconds) {
  const slower = frameSeconds * FRAME_RATE;
  const number = (value) => (value < 9.95 ? value.toFixed(1) : Math.round(value));
  return slower >= 1 ? `${number(slower)} times slower than real time` : `${number(1 / slower)} times faster than real time`;
}

function whyNot() {
  if (!window.isSecureContext) return "Browsers only make films on pages from https or from localhost.";
  if (typeof VideoEncoder === "undefined") return "This browser cannot make films: it has no video encoder for web pages (WebCodecs). Recent versions of Chrome, Edge, Firefox and Safari do.";
  return "";
}

// `current()` describes what is on the stage: { definition, params, tier,
// width, height }. `onClose` is called when the stage is uncovered again.
// `graphics` is from graphics-help.js.
export function createFilmMode({ current, graphics, onClose, remote }) {
  const obstacle = remote
    ? "Another machine is computing this scene. It can also make the film: run node remote/fluidctl.mjs render."
    : whyNot();
  if (obstacle) {
    byId("film-choices").hidden = true;
    byId("film-intro").textContent = obstacle;
    return { active: false, handleKey: () => false, refresh() {} };
  }

  const overlay = byId("film");
  const picture = byId("film-picture");
  const title = byId("film-title");
  const detail = byId("film-detail");
  const progress = byId("film-progress");
  const video = byId("film-video");
  const scrub = byId("film-scrub");
  const lengthInput = byId("film-length");
  const sizeSelect = byId("film-size");
  const qualitySelect = byId("film-quality");
  const saveButtons = [byId("film-save"), byId("film-save-first")];
  const measured = new Map(); // what a frame cost with each combination of choices

  let state = "closed";
  let shownAt = -Infinity; // when that became the state
  let take = null;
  let film = null; // the last finished one, kept until the next is finished
  let part = null; // of a film that failed, while an unsaved one is still kept
  let recent = []; // [time, bytes] of the last frames, at most a second's worth of film
  let timed = 0; // frames, all told
  let spent = 0; // milliseconds of computing between them
  let pressedAt = 0;
  let prepare = 0; // seconds until the first of them
  let heldSince = 0;
  let countdown = 0;
  let handPicked = false;
  let slowAccepted = false; // that a film takes its time on this chip, until the page closes
  let wakeLock = null;
  let pageTitle = "";

  // ------------------------------------------------------------- choices

  const evenSize = (width, height) => {
    const shrink = Math.min(1, LONGEST_SIDE / Math.max(width, height));
    return [Math.floor((width * shrink) / 4) * 4, Math.floor((height * shrink) / 2) * 2];
  };

  // Those that suit the window come first, and 1080p of them is chosen until
  // the person picks another.
  function listPictures() {
    const { width, height } = current();
    const both = [PICTURES, PICTURES.map(([name, long, short]) => [`${name} upright`, short, long])];
    if (window.innerHeight > window.innerWidth * 1.2) both.reverse();
    const options = [["As on screen", ...evenSize(width, height)], ...both.flat()].map(([name, w, h]) => {
      const option = new Option(`${name} (${w} × ${h})`, `${w}x${h}`);
      option.dataset.name = name;
      return option;
    });
    if (options.every(({ text }, index) => text === sizeSelect.options[index]?.text)) return;
    const chosen = handPicked ? sizeSelect.selectedOptions[0].dataset.name : options[1].dataset.name;
    sizeSelect.replaceChildren(...options);
    sizeSelect.selectedIndex = options.findIndex(({ dataset }) => dataset.name === chosen);
  }

  function listQualities() {
    const live = document.createElement("optgroup");
    const extra = document.createElement("optgroup");
    live.label = "Live qualities";
    extra.label = "Only for films";
    for (const tier of FILM_TIERS) (tier.filmOnly ? extra : live).append(new Option(tier.filmOnly ? `${tier.label} — ${tier.hint.toLowerCase()}` : tier.label, tier.id));
    qualitySelect.append(live, extra);
    qualitySelect.value = current().tier.id === "low" ? "medium" : "extreme";
  }

  function choices() {
    const [width, height] = sizeSelect.value.split("x").map(Number);
    return { seconds: Number(lengthInput.value), width, height, tier: FILM_TIERS.find(({ id }) => id === qualitySelect.value) };
  }

  const costKey = ({ definition }, { width, height, tier }) => `${definition.id} ${width}x${height} ${tier.id}`;

  // What a film takes, or the rest of it after `done` frames of `bytes`. The
  // cost was measured up to frame `seen`; what a scene does after that is
  // uncertain, but one that opens calm says how much busier it gets.
  function forecast({ prepare: before = 0, frameSeconds, frameBytes, most, seen, busier = 1 }, frames, done = 0, bytes = 0) {
    const left = frames - done;
    const unsure = Math.max(0, 1 - seen / frames);
    const growth = 1 + (busier - 1) * Math.max(0, 1 - seen / OPENING);
    const seconds = before + frameSeconds * left;
    const more = frameBytes * left * growth;
    const longest = seconds * (1 + 0.6 * unsure);
    const least = bytes + more * (1 - 0.35 * unsure);
    return {
      longest,
      least,
      time: spokenTime(seconds, longest),
      size: most ? `up to ${spokenSize(most * frames)}` : spokenSize(least, bytes + more * (1 + 0.5 * unsure)),
    };
  }

  // How the last film is kept, in words.
  function whereabouts() {
    if (film.saved) return `saved as ${film.saved}`;
    return film.handedOver ? `handed to your browser's downloads as ${film.file}` : "not saved yet";
  }

  function updateChoices() {
    const chosen = choices();
    byId("film-length-value").textContent = `${chosen.seconds} s`;
    const cost = measured.get(costKey(current(), chosen));
    const { time, size } = cost ? forecast(cost, chosen.seconds * FRAME_RATE) : {};
    byId("film-estimate").textContent = cost
      ? `Going by the last time, this takes ${time} and makes a file of ${size}.`
      : "How long it takes and how big the file gets is measured first, so you can still say no.";
    byId("film-kept").hidden = !film;
    byId("film-chip").textContent = `Films are rendered on ${graphics.name}.`;
    if (film) byId("film-kept-note").textContent = `${film.name}, ${spokenSize(film.blob.size)}, ${whereabouts()}`;
  }

  // --------------------------------------------------------------- states

  function show(next) {
    window.clearInterval(countdown);
    state = next;
    shownAt = performance.now();
    overlay.dataset.state = next;
    for (const element of overlay.querySelectorAll("[data-for]")) element.hidden = !element.dataset.for.split(" ").includes(next);
  }

  function setTabTitle(news) {
    const text = news ? `${news} · ${pageTitle}` : pageTitle;
    if (document.title !== text) document.title = text;
  }

  // What the film lies on or beside is out of reach meanwhile, also for keys.
  function cover(covered) {
    for (const element of document.querySelectorAll(".rail, .panel, .stage > :not(.film)")) element.inert = covered;
    document.body.classList.toggle("film-open", covered);
  }

  function open(next) {
    if (state === "closed") {
      pageTitle = document.title;
      overlay.hidden = false;
      cover(true);
    }
    show(next);
    // Not a button, so that Space keeps its meaning.
    overlay.focus({ preventScroll: true });
  }

  function close() {
    if (state === "closed") return;
    show("closed");
    overlay.hidden = true;
    video.pause();
    part?.remove();
    part = null;
    cover(false);
    setTabTitle("");
    if (document.fullscreenElement) document.exitFullscreen();
    updateChoices();
    onClose();
  }

  async function keepAwake() {
    wakeLock = await navigator.wakeLock?.request("screen").catch(() => null);
    if (!take) rest(); // it ended while the browser was thinking
  }

  function rest() {
    wakeLock?.release();
    wakeLock = null;
  }

  // ----------------------------------------------------------- rendering

  const hasUnsaved = () => Boolean(film && !film.saved);

  // What a frame costs. The last second alone would make the time left jump
  // whenever another program uses the graphics card.
  function presentCost() {
    const [[fromTime, fromBytes], [toTime, toBytes]] = [recent[0], recent.at(-1)];
    const count = Math.max(1, recent.length - 1);
    const pace = (toTime - fromTime) / 1000 / count;
    return {
      pace,
      frameSeconds: (pace + spent / 1000 / Math.max(1, timed - 1)) / 2,
      frameBytes: (toBytes - fromBytes) / count,
      most: take.encoder.mostPerFrame,
      seen: take.done,
      busier: take.definition.busier,
    };
  }

  function askToReplace() {
    showVideo();
    title.textContent = "Replace the last film?";
    detail.textContent = `${film.name}, ${spokenSize(film.blob.size)}, ${whereabouts()}. This page drops it once the new one is finished.`;
    open("replacing");
  }

  async function render() {
    const { definition, params } = current();
    const chosen = choices();
    const { seconds, width, height, tier } = chosen;
    const describe = (length) => `${definition.title}, ${length} s, ${width} × ${height}, ${tier.label}`;
    const name = describe(seconds);
    const key = costKey({ definition }, chosen);
    take = new Take({ definition, params, tier, width, height, frames: seconds * FRAME_RATE });
    recent = [];
    timed = 0;
    spent = 0;
    pressedAt = performance.now();
    title.textContent = "Preparing the film";
    detail.textContent = `${name}. Building a second copy of the scene and timing the first frames. The page may stand still for a few seconds.`;
    progress.style.width = "0";
    picture.replaceChildren(take.canvas);
    open("measuring");
    keepAwake();
    // Let the page show this before the scene's shaders hold it up.
    await new Promise((resolve) => setTimeout(resolve, 60));

    let made = null;
    let trouble = null;
    try {
      made = await take.run(() => onFrame(name, key));
    } catch (error) {
      console.error("[film]", error.cause || error);
      trouble = error;
      made = error.film;
      if (made && made.seconds * FRAME_RATE < KEEP_FROM) {
        made.remove();
        made = null;
      }
    }
    take = null;
    rest();
    if (made) {
      const frames = made.seconds * FRAME_RATE;
      const length = made.seconds < seconds ? made.seconds.toFixed(1) : seconds;
      measured.set(key, { prepare, frameSeconds: spent / 1000 / frames, frameBytes: made.blob.size / frames, seen: frames });
      Object.assign(made, { name: describe(length), file: `fluid-lab-${definition.id}-${length}s-${width}x${height}.mp4` });
    }
    if (trouble) fail(trouble, made);
    else if (made) watch(made);
    else close();
  }

  function onFrame(name, key) {
    const { done, frames, encoder } = take;
    if (encoder.samples.length === 0) return; // the video encoder is still waking up
    const now = performance.now();
    if (recent.length > 0) spent += now - recent.at(-1)[0];
    else prepare = (now - pressedAt) / 1000;
    timed += 1;
    recent.push([now, encoder.size]);
    if (recent.length > FRAME_RATE) recent.shift();
    if (state === "measuring") {
      // Thirty frames, or fewer if they are slow.
      if (recent.length < 2 || spent < 4000 * (1 - recent.length / 30)) return;
      const cost = presentCost();
      measured.set(key, { ...cost, prepare });
      if (forecast(cost, frames, done).longest > ASK_ABOVE) announce(name, cost);
      else show("rendering");
    }
    if (state === "rendering") showProgress();
  }

  // Says what it will take, with time to object. It must not wait for an
  // answer: the person may have left it to get on with it.
  // Only where a faster graphics card may be idle meanwhile does it need one.
  async function announce(name, cost) {
    hold("asking");
    title.textContent = "Ready to render";
    const { time, size, least } = forecast(cost, take.frames);
    const text = `${name}. This takes ${time} on ${graphics.name} and makes a file of ${size}.`;
    const room = await roomForFilm();
    if (state !== "asking") return;
    if (least > room) {
      detail.textContent = `${text} The browser has room for ${spokenSize(room)}, so choose a shorter film or a smaller picture.`;
      setTabTitle("No room for the film");
      return;
    }
    if (graphics.doubt && !slowAccepted) {
      show("doubting");
      title.textContent = "Render this the slow way?";
      detail.textContent = `${text} ${graphics.doubt}`;
      setTabTitle("Waiting for your answer");
      return;
    }
    let left = COUNTDOWN;
    const tick = () => {
      if (left === 0 || document.hidden) {
        goOn();
        return;
      }
      detail.textContent = `${text} It starts in ${oneOf(left, "second")}.`;
      setTabTitle(`Starting in ${left} s`);
      left -= 1;
    };
    countdown = window.setInterval(tick, 1000);
    tick();
  }

  function showProgress() {
    const { done, frames, encoder } = take;
    const cost = presentCost();
    const { time, size } = forecast(cost, frames, done, encoder.size);
    const percent = Math.floor((done / frames) * 100);
    title.textContent = `Rendering on ${graphics.name}`;
    detail.textContent = `Frame ${done} of ${frames}, ${spokenPace(cost.pace)}. Time left: ${time}. File: ${size}.`;
    progress.style.width = `${(done / frames) * 100}%`;
    progress.parentElement.setAttribute("aria-valuenow", percent);
    setTabTitle(`${percent} %`);
    if (done === frames) {
      show("finishing");
      title.textContent = "Finishing the file";
    }
  }

  function hold(next) {
    take.hold();
    heldSince ||= performance.now();
    show(next);
  }

  function goOn() {
    const pause = performance.now() - heldSince;
    heldSince = 0;
    recent = recent.map(([time, bytes]) => [time + pause, bytes]);
    show("rendering");
    take.goOn();
    overlay.focus({ preventScroll: true });
  }

  function renderAnyway() {
    slowAccepted = true;
    goOn();
  }

  async function seekGraphics() {
    const nothingFaster = await graphics.open();
    if (nothingFaster && state === "doubting") goOn();
  }

  function pauseRender() {
    hold("held");
    title.textContent = "Paused";
    detail.textContent = `${take.done} of ${take.frames} frames are done. The graphics card is free until you go on.`;
  }

  // Offers to keep what is done, if it amounts to anything.
  function askToStop() {
    if (take.done < KEEP_FROM) {
      stop(false);
      return;
    }
    hold("stopping");
    title.textContent = "Stop here?";
    detail.textContent = `${(take.done / FRAME_RATE).toFixed(1)} of ${take.frames / FRAME_RATE} seconds are done. You can keep them as a shorter film${hasUnsaved() ? ", in place of the last one" : ""}.`;
  }

  function stop(keep) {
    heldSince = 0;
    show("finishing");
    title.textContent = keep ? "Finishing the file" : "Stopping";
    detail.textContent = "";
    take.stop({ keep });
  }

  // `made` is the part that was finished, if any.
  function fail(error, made) {
    show("failed");
    setTabTitle(document.hidden ? "Film not finished" : "");
    title.textContent = "The film could not be finished";
    const lines = [error.message];
    if (made) lines.push(`The first ${made.seconds.toFixed(1)} seconds are finished and can be watched.`);
    if (made && hasUnsaved()) {
      part = made;
      lines.push("They then replace the last film. If you go back, you keep that one instead.");
    } else if (made) {
      adopt(made);
    }
    detail.textContent = lines.join(" ");
    byId("film-part").hidden = !made;
  }

  // -------------------------------------------------------------- player

  function adopt(made) {
    film?.remove();
    film = made;
    part = null;
  }

  function showVideo() {
    if (video.film !== film) {
      video.film = film;
      URL.revokeObjectURL(video.src);
      video.src = URL.createObjectURL(film.blob);
    }
    picture.replaceChildren(video);
  }

  function describeFilm() {
    const size = `${spokenSize(film.blob.size)}, played in real time`;
    detail.textContent = film.saved || film.handedOver ? `${size}, ${whereabouts()}.` : `${size}. It is gone when this page closes, unless you save it.`;
  }

  function watch(made = film) {
    if (made !== film) adopt(made);
    showVideo();
    video.loop = byId("film-loop").getAttribute("aria-pressed") === "true";
    title.textContent = film.name;
    describeFilm();
    scrub.max = film.seconds;
    open("playing");
    setTabTitle(document.hidden ? "Film ready" : "");
    video.play().catch(() => {}); // the play button is there if the browser refuses
    followVideo();
  }

  function followVideo() {
    if (state !== "playing") return;
    scrub.value = video.currentTime;
    byId("film-time").textContent = `${clockTime(video.currentTime)} / ${clockTime(film.seconds)}`;
    requestAnimationFrame(followVideo);
  }

  function togglePlay() {
    if (video.paused) video.play().catch(() => {});
    else video.pause();
  }

  const jump = (seconds) => { video.currentTime = Math.min(film.seconds, Math.max(0, video.currentTime + seconds)); };

  // The film waits while its position is being dragged.
  function holdWhileDragging() {
    if (video.paused) return;
    video.pause();
    const letGo = new AbortController();
    for (const type of ["pointerup", "pointercancel"]) {
      window.addEventListener(type, () => {
        letGo.abort();
        if (state === "playing") togglePlay();
      }, { signal: letGo.signal });
    }
  }

  function toggleLoop() {
    video.loop = !video.loop;
    byId("film-loop").setAttribute("aria-pressed", String(video.loop));
  }

  function toggleFullScreen() {
    if (document.fullscreenElement) document.exitFullscreen();
    else if (overlay.requestFullscreen) overlay.requestFullscreen().catch(() => {}); // the browser may refuse
    else video.webkitEnterFullscreen?.(); // phones that only let a video fill the screen
  }

  // Only where the browser lets the page write the file itself does it learn
  // what became of it. Elsewhere it is a download like any other, and the film
  // stays guarded as unsaved.
  async function save() {
    const saved = film;
    const from = state;
    const tell = (text) => { if (state === from) detail.textContent = text; };
    if (window.showSaveFilePicker) {
      for (const button of saveButtons) button.disabled = true;
      try {
        const chosen = await window.showSaveFilePicker({ suggestedName: saved.file, types: [{ accept: { "video/mp4": [".mp4"] } }] });
        tell(`Saving ${chosen.name}…`);
        await saved.blob.stream().pipeTo(await chosen.createWritable());
        saved.saved = chosen.name;
      } catch (error) {
        if (error.name !== "AbortError") tell(`The film could not be saved (${error.message}).`);
        return;
      } finally {
        for (const button of saveButtons) button.disabled = false;
      }
    } else {
      const link = document.createElement("a");
      link.href = video.src;
      link.download = saved.file;
      link.click();
      saved.handedOver = true;
    }
    if (state === "playing") describeFilm();
    else updateChoices();
  }

  async function saveFirst() {
    await save();
    if (state !== "replacing") return;
    if (film.saved) render();
    else if (film.handedOver) detail.textContent = `${film.name} went to your browser's downloads as ${film.file}. Once it is there, the new one can replace it here.`;
  }

  // The controls step aside in full screen while nothing moves.
  let idleTimer = 0;
  function stir() {
    overlay.classList.remove("is-idle");
    window.clearTimeout(idleTimer);
    idleTimer = window.setTimeout(() => overlay.classList.add("is-idle"), 2500);
  }

  // ---------------------------------------------------------------- keys

  const keys = {
    replacing: { Escape: close },
    measuring: { Escape: () => stop(false) },
    asking: { Enter: goOn, Space: goOn, Escape: () => stop(false) },
    doubting: { Escape: () => stop(false) },
    rendering: { Space: pauseRender, Escape: askToStop },
    held: { Space: goOn, Escape: askToStop },
    stopping: { Escape: goOn },
    playing: {
      Space: togglePlay, KeyF: toggleFullScreen, KeyL: toggleLoop, Escape: close,
      ArrowLeft: () => jump(-1), ArrowRight: () => jump(1),
    },
    failed: { Escape: close },
  };

  // True if the film has the stage and the key is therefore not for the scene.
  function handleKey(event) {
    if (state === "closed") return false;
    if (document.querySelector("dialog[open]")) return true;
    if (event.code === "KeyH") return false; // the side panels work as always
    if (event.ctrlKey || event.metaKey || event.altKey) return true;
    const onButton = event.target instanceof Element && event.target.closest("button");
    if (onButton && (event.code === "Space" || event.code === "Enter")) return true;
    const action = keys[state]?.[event.code];
    if (action) {
      event.preventDefault();
      if (!event.repeat || event.code.startsWith("Arrow")) action();
    }
    return true;
  }

  // The second press of a double click must not hit whatever has just appeared
  // in that place: another button, or the simulation when the film closes.
  let pressIgnored = false;
  function ignorePress(event) {
    event.preventDefault();
    event.stopImmediatePropagation();
  }
  window.addEventListener("pointerdown", (event) => {
    pressIgnored = performance.now() - shownAt < DOUBLE_CLICK;
    if (pressIgnored) ignorePress(event);
  }, true);
  window.addEventListener("click", (event) => {
    if (pressIgnored && event.detail > 0) ignorePress(event); // a key makes a click without detail
  }, true);

  // ---------------------------------------------------------------- setup

  byId("film-render").addEventListener("click", () => {
    if (hasUnsaved()) askToReplace();
    else render();
  });
  byId("film-watch").addEventListener("click", () => watch());
  byId("film-save-first").addEventListener("click", saveFirst);
  byId("film-replace").addEventListener("click", render);
  byId("film-start").addEventListener("click", goOn);
  byId("film-graphics").addEventListener("click", seekGraphics);
  byId("film-anyway").addEventListener("click", renderAnyway);
  byId("film-cancel").addEventListener("click", () => (take ? stop(false) : close()));
  byId("film-pause").addEventListener("click", pauseRender);
  byId("film-go-on").addEventListener("click", goOn);
  byId("film-stop").addEventListener("click", askToStop);
  byId("film-keep").addEventListener("click", () => stop(true));
  byId("film-discard").addEventListener("click", () => stop(false));
  byId("film-part").addEventListener("click", () => watch(part || film));
  byId("film-play").addEventListener("click", togglePlay);
  byId("film-loop").addEventListener("click", toggleLoop);
  byId("film-full").addEventListener("click", toggleFullScreen);
  byId("film-save").addEventListener("click", save);
  byId("film-again").addEventListener("click", () => {
    close();
    if (document.body.classList.contains("panels-hidden")) byId("panel-btn").click();
    byId("film-panel").scrollIntoView({ block: "center" });
    byId("film-render").focus({ preventScroll: true });
  });
  byId("film-back").addEventListener("click", close);
  for (const type of ["play", "pause"]) video.addEventListener(type, () => { byId("film-play").dataset.paused = String(video.paused); });
  video.addEventListener("click", togglePlay);
  video.addEventListener("error", () => { detail.textContent = "This browser cannot play its own film. You can still save it and open it elsewhere."; });
  scrub.addEventListener("input", () => { video.currentTime = scrub.valueAsNumber; });
  scrub.addEventListener("pointerdown", holdWhileDragging);
  overlay.addEventListener("pointermove", stir);
  overlay.addEventListener("keydown", stir);
  // After a click the keys mean the film again, not the button once more.
  overlay.addEventListener("click", (event) => {
    if (event.detail > 0 && event.target.closest("button")) overlay.focus({ preventScroll: true });
  });
  sizeSelect.addEventListener("input", () => { handPicked = true; });
  for (const input of [lengthInput, sizeSelect, qualitySelect]) input.addEventListener("input", updateChoices);
  document.addEventListener("visibilitychange", () => {
    if (document.hidden) return;
    if (take) keepAwake(); // hiding the page released it
    if (state === "playing" || state === "failed") setTabTitle("");
  });
  window.addEventListener("beforeunload", (event) => {
    if (take || part || hasUnsaved()) event.preventDefault();
  });
  clearLeftovers().catch((error) => console.warn("[film]", error));

  return {
    get active() {
      return state !== "closed";
    },
    handleKey,
    // Another scene, quality or stage size.
    refresh() {
      if (qualitySelect.options.length === 0) listQualities();
      listPictures();
      updateChoices();
    },
  };
}
