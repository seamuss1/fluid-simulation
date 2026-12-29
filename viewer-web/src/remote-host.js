// Runs inside the headless browser on the GPU machine. Encodes the canvas
// after each rendered frame and applies the input that comes back. The other
// end is remote-client.js; remote/runner.mjs relays between them.

import { FRAME_HEADER, HARDWARE_CODECS, SOFTWARE_CODECS } from "./remote-protocol.js";

const MAX_IN_FLIGHT = 6; // frames sent but not yet shown; more only adds delay
const KEY_EVERY = 600;

export async function startRemoteHost({ url, lab, canvas }) {
  // Only the relay beside this browser may watch and steer the page, whatever
  // address a link asks for.
  if (new URL(url).hostname !== "127.0.0.1") throw new Error("A stream can only go to this machine.");
  const socket = new WebSocket(url);
  socket.binaryType = "arraybuffer";
  await new Promise((resolve, reject) => {
    socket.onopen = resolve;
    socket.onerror = () => reject(new Error("The relay refused the connection."));
  });

  let encoder = null;
  let format = null;
  let decodable = [];
  let active = false;
  let needKey = true;
  let frames = 0;
  let sent = 0;
  let acknowledged = 0;
  let inputSequence = 0;
  let lastState = 0;
  let configuring = false;

  const send = (message) => {
    if (socket.readyState === WebSocket.OPEN) socket.send(JSON.stringify(message));
  };

  function dropEncoder() {
    if (encoder && encoder.state !== "closed") encoder.close();
    encoder = null;
  }

  // First codec that this machine can encode, hardware before software, and
  // the viewer said it can decode.
  async function configure(width, height) {
    configuring = true;
    try {
      dropEncoder();
      for (const [hardwareAcceleration, codecs] of [["prefer-hardware", HARDWARE_CODECS], ["prefer-software", SOFTWARE_CODECS]]) {
        for (const codec of codecs) {
          if (!decodable.includes(codec)) continue;
          const config = {
            codec, width, height, hardwareAcceleration, framerate: 60, latencyMode: "realtime", bitrateMode: "variable",
            // Fine filaments are the subject here, so spend LAN bandwidth on them.
            bitrate: Math.round(Math.min(60e6, Math.max(8e6, width * height * 60 * 0.28))),
            ...(codec.startsWith("avc1") ? { avc: { format: "annexb" } } : {}),
          };
          const { supported } = await VideoEncoder.isConfigSupported(config).catch(() => ({ supported: false }));
          if (!supported) continue;
          encoder = new VideoEncoder({ output: emit, error: (error) => { console.error("[remote] encoder", error); encoder = null; } });
          encoder.configure(config);
          format = { codec, width, height, hardware: hardwareAcceleration === "prefer-hardware" };
          needKey = true;
          sent = 0;
          acknowledged = 0;
          send({ t: "format", ...format });
          return;
        }
      }
      send({ t: "error", message: "No video codec works on both machines." });
      active = false;
    } finally {
      configuring = false;
    }
  }

  function emit(chunk) {
    if (socket.readyState !== WebSocket.OPEN) return;
    const packet = new ArrayBuffer(FRAME_HEADER + chunk.byteLength);
    const view = new DataView(packet);
    view.setUint8(0, chunk.type === "key" ? 1 : 0);
    view.setUint32(4, inputSequence);
    view.setFloat64(8, chunk.timestamp);
    chunk.copyTo(new Uint8Array(packet, FRAME_HEADER));
    socket.send(packet);
    sent += 1;
  }

  // Called by the shell in the same task as the draw, while the drawing
  // buffer is still valid.
  function afterRender(now) {
    if (!active || configuring) return;
    const width = canvas.width & ~1; // 4:2:0 video needs even sides
    const height = canvas.height & ~1;
    if (!encoder || format.width !== width || format.height !== height) {
      configure(width, height);
      return;
    }
    if (now - lastState > 250) {
      lastState = now;
      send({ t: "state", state: lab.remoteState });
    }
    if (encoder.encodeQueueSize > 1 || sent - acknowledged > MAX_IN_FLIGHT) return;
    const frame = new VideoFrame(canvas, { timestamp: Math.round(now * 1000), visibleRect: { x: 0, y: 0, width, height } });
    encoder.encode(frame, { keyFrame: needKey || frames % KEY_EVERY === 0 });
    frame.close();
    needKey = false;
    frames += 1;
  }

  const pointer = (message) => ({ id: message.id, x: message.x, y: message.y, dx: message.dx, dy: message.dy, seed: message.seed });
  const handlers = {
    open(message) {
      decodable = message.decodes;
      lab.setQuality(message.quality, { remember: false });
      if (message.resume && lab.state.scene === message.scene) {
        // Only what changed while the connection was down.
        const current = lab.params;
        for (const id in message.params) if (message.params[id] !== current[id]) lab.setParam(id, message.params[id]);
      } else {
        handlers.scene(message);
      }
      active = message.visible;
      lab.setPaused(!active || message.paused);
      dropEncoder();
    },
    scene(message) {
      lab.selectScene(message.scene, { params: message.params });
      send({ t: "params", scene: message.scene, params: lab.params });
    },
    param(message) {
      lab.setParam(message.id, message.value);
      send({ t: "params", scene: lab.state.scene, params: lab.params, seq: message.seq });
    },
    visible(message) {
      active = message.visible;
      lab.setPaused(!active || message.paused);
      needKey = true;
    },
    quality(message) { lab.setQuality(message.quality, { remember: false }); },
    paused(message) { lab.setPaused(message.paused); },
    action(message) { lab.instance?.action(message.id); },
    burst() { lab.instance?.burst(); },
    reset() { lab.reset(); },
    down(message) { lab.instance?.pointerDown(pointer(message)); },
    move(message) { lab.instance?.pointerMove(pointer(message)); },
    up(message) { lab.instance?.pointerUp(pointer(message)); },
    ack(message) { acknowledged = message.n; },
    key() { needKey = true; },
    async validate(message) {
      try {
        send({ t: "reply", call: message.call, value: await lab.validate() });
      } catch (error) {
        send({ t: "reply", call: message.call, error: String(error?.message || error) });
      }
    },
    // The relay sends this when the viewer leaves: stop using the GPU.
    suspend() {
      active = false;
      lab.setPaused(true);
      dropEncoder();
    },
  };

  socket.onmessage = async (event) => {
    const message = JSON.parse(event.data);
    if (message.seq) inputSequence = message.seq;
    try {
      await handlers[message.t]?.(message);
    } catch (error) {
      console.error("[remote]", error);
      send({ t: "error", message: String(error?.message || error) });
    }
  };
  socket.onclose = () => handlers.suspend();
  lab.onFatal = (message) => send({ t: "fatal", message });
  lab.setPaused(true);
  return afterRender;
}
