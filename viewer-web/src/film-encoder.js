// Turns finished pictures on a WebGL canvas into an MP4 file, as fast as the
// GPU delivers them and without dropping any. Used by film-take.js.

import { FilmStore } from "./film-store.js";
import { mp4Header } from "./mp4.js";

export const FRAME_RATE = 60;
const KEY_EVERY = 60; // frames; a player can only jump to these
const ENCODER_QUEUE = 8;
// Pictures on their way back from the GPU. More than two keep it busy while a
// hidden tab is slow to respond; a heavy scene never gets that far ahead.
const FEWEST_WAITING = 2;
const MOST_WAITING = 5;
const WORK_WAITING = 80; // milliseconds
const COLOR = { primaries: "bt709", transfer: "bt709", matrix: "bt709", fullRange: false };

// The browser's own conversion of a canvas to video colours differs between
// browsers and is slow, so it is done here: a full-size plane of brightness
// (Y), then a half-size one of colour pairs (Cb, Cr) taken at the position H.264
// assumes, level with every other column and between two rows. Four bytes
// travel per texel, and row 0 is the top of the picture.
const TO_VIDEO = `#version 300 es
precision highp float;
precision highp sampler2D;
uniform sampler2D uPicture;
uniform ivec2 uSize;
out vec4 fragColor;
const vec3 LUMA = vec3(0.2126, 0.7152, 0.0722);
vec3 pictureAt(int x, int y) {
  return texelFetch(uPicture, ivec2(clamp(x, 0, uSize.x - 1), uSize.y - 1 - y), 0).rgb;
}
float brightness(int x, int y) {
  return (16.0 + 219.0 * dot(pictureAt(x, y), LUMA)) / 255.0;
}
vec2 color(int x, int y) {
  vec3 sum = vec3(0.0);
  for (int j = 0; j < 2; j++) {
    sum += pictureAt(x - 1, y + j) + 2.0 * pictureAt(x, y + j) + pictureAt(x + 1, y + j);
  }
  sum /= 8.0;
  return (128.0 + 224.0 * (sum.br - dot(sum, LUMA)) / vec2(1.8556, 1.5748)) / 255.0;
}
void main() {
  ivec2 p = ivec2(gl_FragCoord.xy);
  int x = p.x * 4;
  if (p.y < uSize.y) {
    fragColor = vec4(brightness(x, p.y), brightness(x + 1, p.y), brightness(x + 2, p.y), brightness(x + 3, p.y));
  } else {
    int y = (p.y - uSize.y) * 2;
    fragColor = vec4(color(x, y), color(x + 2, y));
  }
}`;

// Page timers slow down to one a second in a hidden tab; a worker's do not.
// Overlapping pauses may end early, so callers check what they wait for.
let clock = null;
export function pause(ms) {
  clock ||= new Worker(URL.createObjectURL(new Blob(["onmessage = ({ data }) => setTimeout(postMessage, data, 0)"])));
  return new Promise((resolve) => {
    clock.addEventListener("message", resolve, { once: true });
    clock.postMessage(ms);
  });
}

// Best first. A fixed quantiser spends whatever each picture needs, so a calm
// scene makes a small file and a busy one keeps its detail; encoders without
// one get a high fixed rate. Hardware encoders refuse large pictures at 60
// frames a second because they could not keep up live, which does not matter
// here, so the rate is only mentioned where it steers the bits.
function encoderSetups(width, height) {
  const h264 = "avc1.640034";
  const av1 = "av01.0.13M.08";
  const bitrate = Math.round(Math.min(200e6, width * height * FRAME_RATE * 0.45));
  const fixed = { bitrateMode: "quantizer" };
  const steady = { bitrateMode: "constant", bitrate, framerate: FRAME_RATE };
  return [
    { quantizer: { avc: { quantizer: 18 } }, config: { codec: h264, hardwareAcceleration: "prefer-hardware", ...fixed } },
    { quantizer: { av1: { quantizer: 60 } }, config: { codec: av1, hardwareAcceleration: "prefer-hardware", ...fixed } },
    { config: { codec: h264, ...steady } },
    { config: { codec: av1, ...steady } },
  ].map((setup) => ({ ...setup, config: { ...setup.config, width, height, latencyMode: "quality" } }));
}

async function reached(gl, fence) {
  for (;;) {
    const status = gl.clientWaitSync(fence, 0, 0);
    if (gl.isContextLost()) throw new Error("The graphics driver was reset.");
    if (status === gl.ALREADY_SIGNALED || status === gl.CONDITION_SATISFIED) break;
    await pause(1);
  }
  gl.deleteSync(fence);
}

// Resolves when the GPU has done everything it was given. That must have been
// something: browsers are slow to look at a fence with no work before it.
export function caughtUp(gl) {
  const fence = gl.fenceSync(gl.SYNC_GPU_COMMANDS_COMPLETE, 0);
  gl.flush();
  return reached(gl, fence);
}

const stopped = (error) => new Error(`The video encoder stopped (${error.message.replace(/\.$/, "")}).`);

const videoFrame = (bytes, width, height, index) => new VideoFrame(bytes, {
  format: "NV12", codedWidth: width, codedHeight: height, colorSpace: COLOR,
  timestamp: Math.round((index * 1e6) / FRAME_RATE), duration: Math.round(1e6 / FRAME_RATE),
});

// An encoder may be announced and then fail when it is used, so each has to
// prove itself on an empty picture.
async function works({ config, quantizer }) {
  let made = 0;
  const encoder = new VideoEncoder({ output: () => { made += 1; }, error() {} });
  try {
    encoder.configure(config);
    const frame = videoFrame(new Uint8Array((config.width * config.height * 3) / 2), config.width, config.height, 0);
    encoder.encode(frame, { keyFrame: true, ...quantizer });
    frame.close();
    await encoder.flush();
  } catch (error) {
    console.warn("[film]", config.codec, error);
  }
  if (encoder.state !== "closed") encoder.close();
  return made > 0;
}

export async function chooseSetup(width, height) {
  for (const setup of encoderSetups(width, height)) {
    const { supported } = await VideoEncoder.isConfigSupported(setup.config).catch(() => ({ supported: false }));
    if (supported && await works(setup)) return setup;
  }
  throw new Error(`This browser cannot encode video at ${width} × ${height}.`);
}

export class FilmEncoder {
  // Sides must be even, and the width a multiple of four.
  constructor(glx, width, height, setup) {
    this.glx = glx;
    this.width = width;
    this.height = height;
    this.store = new FilmStore();
    this.setup = setup;
    this.samples = [];
    this.frames = 0; // handed to the encoder
    this.size = 0; // bytes it has returned
    this.failure = null;
    this.toVideo = glx.program(TO_VIDEO);
    this.picture = glx.target(width, height, { format: "rgba8", filter: "nearest" });
    this.planes = glx.target(width / 4, (height * 3) / 2, { format: "rgba8", filter: "nearest" });
    this.bytes = new Uint8Array((width * height * 3) / 2);
    this.pending = [];
    this.spare = [];
    this.pace = WORK_WAITING; // milliseconds per picture
    this.lastAdded = 0;
    this.encoder = new VideoEncoder({
      output: (chunk, metadata) => this.collect(chunk, metadata),
      error: (error) => { this.failure ||= stopped(error); },
    });
    this.encoder.configure(setup.config);
  }

  // Bytes a frame may take on average, where the encoder was given a rate. It
  // takes a few seconds to use it, so the first frames say little.
  get mostPerFrame() {
    return (this.setup.config.bitrate || 0) / 8 / FRAME_RATE;
  }

  createBuffer() {
    const { gl } = this.glx;
    const buffer = gl.createBuffer();
    gl.bindBuffer(gl.PIXEL_PACK_BUFFER, buffer);
    gl.bufferData(gl.PIXEL_PACK_BUFFER, this.bytes.length, gl.STREAM_READ);
    gl.bindBuffer(gl.PIXEL_PACK_BUFFER, null);
    return buffer;
  }

  // Takes the picture just drawn on the canvas. Call it in the same task as
  // the drawing. Resolves once the GPU has nearly caught up.
  async add() {
    const { gl } = this.glx;
    const { width, height, picture, planes } = this;
    gl.bindFramebuffer(gl.READ_FRAMEBUFFER, null);
    gl.bindFramebuffer(gl.DRAW_FRAMEBUFFER, picture.fbo);
    gl.blitFramebuffer(0, 0, width, height, 0, 0, width, height, gl.COLOR_BUFFER_BIT, gl.NEAREST);
    this.glx.draw(this.toVideo, { uPicture: picture, uSize: [width, height] }, planes);
    const buffer = this.spare.pop() || this.createBuffer();
    gl.bindBuffer(gl.PIXEL_PACK_BUFFER, buffer);
    gl.readPixels(0, 0, planes.width, planes.height, gl.RGBA, gl.UNSIGNED_BYTE, 0);
    gl.bindBuffer(gl.PIXEL_PACK_BUFFER, null);
    this.pending.push({ buffer, fence: gl.fenceSync(gl.SYNC_GPU_COMMANDS_COMPLETE, 0) });
    gl.flush();
    const now = performance.now();
    if (this.lastAdded) this.pace += (now - this.lastAdded - this.pace) * 0.1;
    this.lastAdded = now;
    const room = Math.min(MOST_WAITING, Math.max(FEWEST_WAITING, Math.floor(WORK_WAITING / this.pace)));
    while (this.pending.length >= room) await this.encodeNext();
  }

  // The oldest picture on its way: wait for it, then hand it to the encoder.
  async encodeNext() {
    const { gl } = this.glx;
    const { buffer, fence } = this.pending.shift();
    await reached(gl, fence);
    gl.bindBuffer(gl.PIXEL_PACK_BUFFER, buffer);
    gl.getBufferSubData(gl.PIXEL_PACK_BUFFER, 0, this.bytes);
    gl.bindBuffer(gl.PIXEL_PACK_BUFFER, null);
    this.spare.push(buffer);
    while (this.encoder.encodeQueueSize >= ENCODER_QUEUE) await pause(1);
    await this.store.settle();
    if (this.failure) throw this.failure;
    const frame = videoFrame(this.bytes, this.width, this.height, this.frames);
    this.encoder.encode(frame, { keyFrame: this.frames % KEY_EVERY === 0, ...this.setup.quantizer });
    frame.close();
    this.frames += 1;
  }

  collect(chunk, metadata) {
    const data = new Uint8Array(chunk.byteLength);
    chunk.copyTo(data);
    if (metadata?.decoderConfig) this.config = metadata.decoderConfig;
    this.first ||= data;
    this.samples.push({ size: data.length, key: chunk.type === "key", timestamp: chunk.timestamp });
    this.size += data.length;
    this.store.add(data);
  }

  // Ends the film with the pictures added so far.
  async finish() {
    while (this.pending.length > 0) await this.encodeNext();
    await this.encoder.flush().catch((error) => { throw this.failure || stopped(error); });
    if (this.failure) throw this.failure;
    return this.assemble();
  }

  // After an error: a film of what the encoder has returned, which is all but
  // the last few pictures.
  async salvage() {
    if (!this.failure) await this.encoder.flush().catch(() => {});
    return this.assemble();
  }

  assemble() {
    const { description, colorSpace } = this.config;
    const header = mp4Header({
      codec: this.setup.config.codec,
      width: this.width,
      height: this.height,
      frameRate: FRAME_RATE,
      description: description && new Uint8Array(description.buffer || description, description.byteOffset || 0, description.byteLength),
      color: colorSpace?.matrix ? colorSpace : COLOR,
      firstFrame: this.first,
      samples: this.samples,
    });
    return new Blob([header, this.store.collect()], { type: "video/mp4" });
  }

  close() {
    if (this.encoder.state !== "closed") this.encoder.close();
  }
}
