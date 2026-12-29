import assert from "node:assert/strict";
import { mp4Header } from "./src/mp4.js";

// Reads the boxes back into a tree the way a player would.
const CONTAINERS = new Set(["moov", "trak", "edts", "mdia", "minf", "dinf", "stbl"]);
function parse(bytes, from = 0, to = bytes.length) {
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  const boxes = {};
  for (let at = from; at < to;) {
    const type = String.fromCharCode(...bytes.subarray(at + 4, at + 8));
    let size = view.getUint32(at);
    let head = 8;
    if (size === 1) {
      size = Number(view.getBigUint64(at + 8));
      head = 16;
    }
    assert.ok(type === "mdat" || at + size <= to, `${type} must end inside its parent`);
    assert.equal(boxes[type], undefined, `${type} must not appear twice`);
    boxes[type] = CONTAINERS.has(type) ? parse(bytes, at + 8, at + size) : { at: at + head, size: size - head };
    boxes[type].start = at;
    at += type === "mdat" ? head : size;
  }
  return boxes;
}

const numbers = (bytes, box, skip = 0) => {
  const view = new DataView(bytes.buffer, box.at + skip, box.size - skip);
  return Array.from({ length: Math.floor((box.size - skip) / 4) }, (_, index) => view.getUint32(index * 4));
};
const find = (bytes, word) => Buffer.from(bytes).indexOf(word);

const COLOR = { primaries: "bt709", transfer: "bt709", matrix: "bt709", fullRange: false };
const at60 = (frame) => Math.round((frame * 1e6) / 60);
const avc = (samples) => ({ codec: "avc1.640034", width: 1920, height: 1080, frameRate: 60, description: Uint8Array.of(1, 0x64, 0, 0x34, 0xff), color: COLOR, samples });

// Frames in the order they are shown.
{
  const samples = Array.from({ length: 150 }, (_, frame) => ({ size: 1000 + frame, key: frame % 60 === 0, timestamp: at60(frame) }));
  const header = mp4Header(avc(samples));
  const { moov, mdat, ftyp } = parse(header);
  const { mdia, edts, tkhd } = moov.trak;
  const tables = mdia.minf.stbl;
  assert.equal(ftyp.start, 0);
  assert.equal(mdat.at, header.length, "the frames follow the header directly");
  assert.equal(mdat.size, samples.reduce((sum, { size }) => sum + size, 0));
  assert.deepEqual(numbers(header, tables.stco).slice(2), [header.length], "the one chunk starts where the frames do");
  assert.deepEqual(numbers(header, tables.stsc).slice(2), [1, 150, 1]);
  assert.deepEqual(numbers(header, tables.stsz).slice(1), [0, 150, ...samples.map(({ size }) => size)]);
  assert.deepEqual(numbers(header, tables.stss).slice(1), [3, 1, 61, 121], "key frames are counted from one");
  assert.deepEqual(numbers(header, tables.stts).slice(1), [1, 150, 1000]);
  const [, , , timescale, duration] = numbers(header, mdia.mdhd);
  assert.equal(duration / timescale, 2.5, "150 frames at 60 a second last 2.5 s");
  assert.deepEqual(numbers(header, tkhd).slice(-2), [1920 * 65536, 1080 * 65536]);
  assert.equal(tables.ctts, undefined, "nothing to reorder");
  assert.equal(edts, undefined);
  const config = find(header, "avcC");
  assert.deepEqual([...header.subarray(config + 4, config + 9)], [1, 0x64, 0, 0x34, 0xff]);
  const color = find(header, "nclx");
  assert.deepEqual([...header.subarray(color + 4, color + 11)], [0, 1, 0, 1, 0, 1, 0]);
}

// Encoders that look ahead: each frame must still be shown at its own time, also
// if the times start late (Firefox counts from one) or some frames are missing
// because the encoder stopped.
for (const order of [[0, 3, 1, 2, 6, 4, 5, 7], [1, 3, 2, 5, 4, 7, 6], [1, 2, 3], [0, 3, 1, 6, 4]]) {
  const header = mp4Header(avc(order.map((frame, index) => ({ size: 10, key: index === 0, timestamp: at60(frame) }))));
  const { trak } = parse(header).moov;
  const places = order.map((frame) => order.filter((other) => other < frame).length);
  const reordered = places.some((place, index) => place !== index);
  const { ctts } = trak.mdia.minf.stbl;
  assert.equal(Boolean(ctts), reordered, "the table is there exactly when the order differs");
  assert.equal(Boolean(trak.edts), reordered);
  if (!reordered) continue;
  const rows = numbers(header, ctts).slice(2);
  const offsets = [];
  for (let row = 0; row < rows.length; row += 2) for (let k = 0; k < rows[row]; k += 1) offsets.push(rows[row + 1]);
  const [, , , start] = numbers(header, trak.edts.elst);
  assert.deepEqual(offsets.map((offset, index) => (index * 1000 + offset - start) / 1000), places);
}

// AV1: the sequence header is found behind other units and copied whole.
{
  const delimiter = [0x12, 0];
  const sequence = [0x0a, 3, 7, 8, 9];
  const picture = [0x32, 2, 1, 1];
  const firstFrame = Uint8Array.from([...delimiter, ...sequence, ...picture]);
  const samples = [{ size: firstFrame.length, key: true, timestamp: 0 }];
  const header = mp4Header({ codec: "av01.0.13M.08", width: 3840, height: 2160, frameRate: 60, color: { ...COLOR, fullRange: true }, firstFrame, samples });
  const config = find(header, "av1C");
  assert.deepEqual([...header.subarray(config + 4, config + 13)], [0x81, 13, 0b1100, 0, ...sequence]);
  assert.equal(header[find(header, "nclx") + 10], 128, "full range is marked");
  assert.throws(() => mp4Header({ codec: "av01.0.13M.08", width: 2, height: 2, frameRate: 60, color: COLOR, firstFrame: Uint8Array.from(delimiter), samples }));
}

console.log("MP4 header tests passed.");
