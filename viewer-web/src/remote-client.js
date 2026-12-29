// Viewer half of a remote session: the lab's own interface runs here, while
// the simulation runs on another machine's GPU and arrives as video. Opened
// with ?remote=1 by remote/fluidctl.mjs; see remote/README.md.

import { FRAME_HEADER, SOFTWARE_CODECS } from "./remote-protocol.js";

const TOKEN_KEY = "fluidlab.remoteToken";
const RETRY_MS = 1500;

const DISPLAY = `#version 300 es
precision highp float;
in vec2 vUv;
out vec4 fragColor;
uniform sampler2D uFrame;
void main() { fragColor = vec4(texture(uFrame, vUv).rgb, 1.0); }`;

// The token arrives in the URL fragment, which is never sent to a server, and
// moves to session storage so a reload keeps working.
function takeToken() {
  const token = new URLSearchParams(location.hash.slice(1)).get("token");
  if (token) {
    sessionStorage.setItem(TOKEN_KEY, token);
    history.replaceState(null, "", location.pathname + location.search);
  }
  return token || sessionStorage.getItem(TOKEN_KEY) || "";
}

export class RemoteSession {
  constructor({ onParams, onNotice }) {
    this.onParams = onParams;
    this.onNotice = onNotice;
    this.token = takeToken();
    this.state = null;
    this.format = null;
    this.latency = NaN;
    this.delays = [];
    this.connected = false;
    this.opening = null; // what to ask for when the connection (re)opens
    this.frame = null;
    this.sequence = 0;
    this.awaiting = null;
    this.received = 0;
    this.calls = new Map();
    this.nextCall = 0;
    this.ended = ""; // why the session is over, once it is
    this.parameterSequence = 0;
    this.connect();
  }

  async connect() {
    if (typeof VideoDecoder === "undefined") {
      this.end("This browser cannot decode the remote video (WebCodecs is missing).");
      return;
    }
    this.decodes ||= await this.probeDecoders();
    const socket = new WebSocket(`${location.protocol === "https:" ? "wss" : "ws"}://${location.host}/client?token=${encodeURIComponent(this.token)}`);
    socket.binaryType = "arraybuffer";
    this.socket = socket;
    socket.onopen = () => {
      this.connected = true;
      this.sendOpen();
    };
    socket.onmessage = (event) => {
      if (typeof event.data === "string") this.receive(JSON.parse(event.data));
      else this.decode(event.data);
    };
    socket.onclose = (event) => {
      const wasConnected = this.connected;
      this.connected = false;
      this.dropDecoder();
      for (const { reject } of this.calls.values()) reject(new Error("The remote session closed."));
      this.calls.clear();
      if (event.code === 4001) this.end("This remote session was opened in another window.");
      else if (event.code === 4002) this.end(`The remote session ended: ${event.reason || "stopped"}.`);
      else this.retry(wasConnected);
    };
  }

  // The reason stays on screen: a session that is over must not look as if it
  // were still connecting.
  end(reason) {
    this.ended = reason;
    this.onNotice(reason, { lasting: true });
  }

  async retry(wasConnected) {
    // A refused token and a missing server look the same to a WebSocket.
    const reply = wasConnected ? null : await fetch("/status", { headers: { Authorization: `Bearer ${this.token}` } }).catch(() => null);
    if (reply?.status === 403) {
      this.end("This link belongs to a session that is over. Run fluidctl again for a new one.");
      return;
    }
    if (wasConnected || !this.warned) this.onNotice("Not connected to the remote GPU. Retrying…");
    this.warned = true;
    setTimeout(() => this.connect(), RETRY_MS);
  }

  async probeDecoders() {
    const usable = [];
    const only = new URLSearchParams(location.search).get("codec"); // for comparisons
    for (const codec of SOFTWARE_CODECS) {
      if (only && !codec.startsWith(only)) continue;
      const { supported } = await VideoDecoder.isConfigSupported({ codec }).catch(() => ({ supported: false }));
      if (supported) usable.push(codec);
    }
    return usable;
  }

  send(message) {
    if (this.socket?.readyState === WebSocket.OPEN) this.socket.send(JSON.stringify(message));
  }

  // Input carries a sequence number that comes back on the first frame drawn
  // after it was applied, which measures the full input-to-picture delay.
  sendInput(message) {
    this.sequence += 1;
    this.awaiting ||= { sequence: this.sequence, at: performance.now() };
    this.send({ ...message, seq: this.sequence });
  }

  sendOpen() {
    if (!this.connected || !this.opening) return;
    // After a dropped connection the simulation carries on where it was.
    this.send({ t: "open", decodes: this.decodes, ...this.opening, resume: Boolean(this.opened), visible: !document.hidden });
    this.opened = true;
  }

  receive(message) {
    if (message.t === "format") {
      this.received = 0;
      this.startDecoder(message);
    } else if (message.t === "state") {
      this.state = message.state;
    } else if (message.t === "params") {
      // An answer to an older change would undo a newer one still on its way.
      if (!(message.seq < this.parameterSequence)) this.onParams(message.scene, message.params);
    } else if (message.t === "error") {
      this.onNotice(`Remote: ${message.message}`);
    } else if (message.t === "reply") {
      const call = this.calls.get(message.call);
      this.calls.delete(message.call);
      if (message.error) call?.reject(new Error(message.error));
      else call?.resolve(message.value);
    }
  }

  call(name) {
    if (!this.connected) return Promise.reject(new Error("Not connected to the remote GPU."));
    this.nextCall += 1;
    const call = this.nextCall;
    return new Promise((resolve, reject) => {
      this.calls.set(call, { resolve, reject });
      this.send({ t: name, call });
    });
  }

  dropDecoder() {
    if (this.decoder && this.decoder.state !== "closed") this.decoder.close();
    this.decoder = null;
  }

  startDecoder(format) {
    this.dropDecoder();
    this.format = format;
    this.needKey = true;
    this.sequences = new Map();
    const decoder = new VideoDecoder({
      output: (frame) => {
        this.frame?.close();
        this.frame = frame;
        this.fresh = true;
      },
      error: () => {
        // A damaged stream recovers at the next key frame.
        if (this.decoder === decoder) {
          this.startDecoder(format);
          this.send({ t: "key" });
        }
      },
    });
    decoder.configure({ codec: format.codec, codedWidth: format.width, codedHeight: format.height, optimizeForLatency: true });
    this.decoder = decoder;
  }

  decode(packet) {
    if (!this.decoder) return;
    const view = new DataView(packet);
    const key = view.getUint8(0) === 1;
    const timestamp = view.getFloat64(8);
    this.received += 1;
    this.send({ t: "ack", n: this.received });
    if (this.needKey && !key) return;
    this.needKey = false;
    this.sequences.set(timestamp, view.getUint32(4));
    this.decoder.decode(new EncodedVideoChunk({ type: key ? "key" : "delta", timestamp, data: new Uint8Array(packet, FRAME_HEADER) }));
  }

  // The newest decoded frame, or null if nothing new arrived.
  takeFrame() {
    if (!this.fresh || !this.frame) return null;
    this.fresh = false;
    const applied = this.sequences.get(this.frame.timestamp) || 0;
    for (const timestamp of this.sequences.keys()) if (timestamp <= this.frame.timestamp) this.sequences.delete(timestamp);
    if (this.awaiting && applied >= this.awaiting.sequence) {
      // The median, because a wireless link has occasional long stalls.
      this.delays.push(performance.now() - this.awaiting.at);
      if (this.delays.length > 21) this.delays.shift();
      this.latency = [...this.delays].sort((a, b) => a - b)[this.delays.length >> 1];
      this.awaiting = null;
    }
    return this.frame;
  }

  mount(definition, env, { quality, paused }) {
    const size = () => {
      const bounds = env.canvas.getBoundingClientRect();
      return { width: Math.round(bounds.width), height: Math.round(bounds.height), ratio: env.canvas.width / Math.max(1, bounds.width) };
    };
    const changedScene = this.opening?.scene !== definition.id;
    const first = !this.opening;
    this.opening = { scene: definition.id, params: env.params, quality, paused, ...size() };
    if (first) this.sendOpen();
    else if (changedScene) this.send({ t: "scene", scene: definition.id, params: env.params });
    return new RemoteInstance(this, env, size);
  }

  setPaused(paused) {
    if (this.opening) this.opening.paused = paused;
    this.send({ t: "paused", paused });
  }

  // A hidden tab shows nothing, so the remote GPU rests until it is back.
  setVisible(visible) {
    this.send({ t: "visible", visible, paused: this.opening?.paused ?? false });
  }

  setQuality(quality) {
    if (this.opening) this.opening.quality = quality;
    this.send({ t: "quality", quality });
  }
}

// Stands in for a scene instance, so the shell needs no special cases.
class RemoteInstance {
  constructor(session, env, size) {
    this.session = session;
    this.env = env;
    this.size = size;
    this.glx = env.glx;
    this.program = env.glx.program(DISPLAY);
    this.texture = env.glx.texture(2, 2, { format: "rgba8" });
  }

  step() {}

  render() {
    const frame = this.session.takeFrame();
    if (frame) {
      const gl = this.glx.gl;
      gl.bindTexture(gl.TEXTURE_2D, this.texture);
      gl.pixelStorei(gl.UNPACK_FLIP_Y_WEBGL, true);
      gl.texImage2D(gl.TEXTURE_2D, 0, gl.RGBA8, gl.RGBA, gl.UNSIGNED_BYTE, frame);
      gl.pixelStorei(gl.UNPACK_FLIP_Y_WEBGL, false);
    }
    this.glx.draw(this.program, { uFrame: this.texture }, null);
  }

  pointerDown(p) { this.session.sendInput({ t: "down", ...p }); }
  pointerMove(p) { this.session.sendInput({ t: "move", ...p }); }
  pointerUp(p) { this.session.sendInput({ t: "up", ...p }); }
  action(id) { this.session.sendInput({ t: "action", id }); }
  burst() { this.session.sendInput({ t: "burst" }); }
  reset() { this.session.sendInput({ t: "reset" }); }

  setParam(id, value) {
    this.session.opening.params = this.env.params;
    this.session.sendInput({ t: "param", id, value });
    this.session.parameterSequence = this.session.sequence;
  }

  resize(env) {
    this.env = env;
    const next = this.size();
    Object.assign(this.session.opening, next);
    this.session.send({ t: "resize", ...next });
    return true;
  }

  readouts() {
    return this.session.state?.readouts.map((row) => [...row]) || [["Remote GPU", "connecting…"]];
  }

  series() {
    return this.session.state?.series || null;
  }

  dispose() {
    this.glx.dispose(this.program, this.texture);
  }
}
