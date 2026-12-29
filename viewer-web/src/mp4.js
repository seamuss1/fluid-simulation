// The front of an MP4 file for one video track of evenly spaced frames, as
// encoded by WebCodecs. Everything a player needs to know comes first, so the
// file is this header followed by the encoded frames, untouched, one after
// another in the order they were encoded.

const text = (value) => Array.from(value, (letter) => letter.charCodeAt(0));
const u16 = (value) => [(value >>> 8) & 255, value & 255];
const u32 = (value) => [(value >>> 24) & 255, (value >>> 16) & 255, (value >>> 8) & 255, value & 255];
const u64 = (value) => [...u32(Math.floor(value / 2 ** 32)), ...u32(value % 2 ** 32)];
const zeros = (count) => new Array(count).fill(0);

// `parts` are byte arrays or other boxes.
function box(type, ...parts) {
  const size = 8 + parts.reduce((sum, part) => sum + part.length, 0);
  const bytes = new Uint8Array(size);
  bytes.set([...u32(size), ...text(type)]);
  let at = 8;
  for (const part of parts) {
    bytes.set(part, at);
    at += part.length;
  }
  return bytes;
}

const fullBox = (type, flags, ...parts) => box(type, u32(flags), ...parts);

// A table of 32-bit numbers behind its row count. These have one row per
// frame, so they are not built from plain arrays.
function table(type, rows, extra = []) {
  const values = rows.flat();
  const data = new DataView(new ArrayBuffer(4 + values.length * 4));
  data.setUint32(0, rows.length);
  values.forEach((value, index) => data.setUint32(4 + index * 4, value));
  return fullBox(type, 0, extra, new Uint8Array(data.buffer));
}

// Neighbouring equal values become one [count, value] row.
function runs(values) {
  const rows = [];
  for (const value of values) {
    const last = rows.at(-1);
    if (last && last[1] === value) last[0] += 1;
    else rows.push([1, value]);
  }
  return rows;
}

// ISO/IEC 23091-2 code points for the names WebCodecs uses.
const PRIMARIES = { bt709: 1, bt470bg: 5, smpte170m: 6, bt2020: 9, smpte432: 12 };
const TRANSFER = { bt709: 1, smpte170m: 6, "iec61966-2-1": 13, linear: 8, pq: 16, hlg: 18 };
const MATRIX = { rgb: 0, bt709: 1, bt470bg: 5, smpte170m: 6, "bt2020-ncl": 9 };

function colorBox({ primaries, transfer, matrix, fullRange }) {
  return box("colr", text("nclx"), u16(PRIMARIES[primaries] || 2), u16(TRANSFER[transfer] || 2), u16(MATRIX[matrix] ?? 2), [fullRange ? 128 : 0]);
}

// AV1 encoders give no description. Players want the profile and level, and
// the sequence header that opens the first key frame.
function av1Config(codec, firstFrame) {
  const [, profile, level, depth] = codec.split(".");
  const tier = level.endsWith("H") ? 1 : 0;
  const deep = Number(depth) > 8 ? 1 : 0;
  const subsampling = 0b1100; // 4:2:0
  return box("av1C", [0x81, (Number(profile) << 5) | parseInt(level, 10), (tier << 7) | (deep << 6) | subsampling, 0], sequenceHeader(firstFrame));
}

// Walks the units of an AV1 frame to the one that describes the stream.
function sequenceHeader(frame) {
  for (let at = 0; at < frame.length;) {
    const start = at;
    const type = (frame[at] >> 3) & 15;
    const extended = frame[at] & 4;
    const sized = frame[at] & 2;
    at += extended ? 2 : 1;
    let size = frame.length - at;
    if (sized) {
      size = 0;
      for (let shift = 0; ; shift += 7) {
        const byte = frame[at];
        at += 1;
        size += (byte & 127) * 2 ** shift;
        if (!(byte & 128)) break;
      }
    }
    at += size;
    if (type === 1) return frame.subarray(start, at);
  }
  throw new Error("The video has no AV1 sequence header.");
}

function sampleEntry({ codec, width, height, description, color, firstFrame }) {
  const type = codec.split(".")[0];
  const config = type === "av01" ? av1Config(codec, firstFrame) : box("avcC", description);
  return box(
    type, zeros(6), u16(1), zeros(16), u16(width), u16(height), u32(0x480000), u32(0x480000), zeros(4), u16(1),
    zeros(32), u16(24), u16(0xffff), config, colorBox(color), box("pasp", u32(1), u32(1)),
  );
}

// `samples` lists the encoded frames in file order as { size, key, timestamp }.
// An encoder may look ahead and put them in another order than they are shown.
// The times only tell that order: some encoders (Firefox's) start them late.
export function mp4Header({ codec, width, height, frameRate, description = null, color, firstFrame = null, samples }) {
  const step = 1000;
  const timescale = frameRate * step;
  const duration = samples.length * step;
  const shown = [];
  samples.map(({ timestamp }, index) => [timestamp, index]).sort(([a], [b]) => a - b)
    .forEach(([, index], place) => { shown[index] = place; });
  // A frame cannot be shown before it is decoded, so with reordering the whole
  // track runs late by the largest lead, and the edit list takes that back.
  const lead = shown.reduce((most, place, index) => Math.max(most, index - place), 0);
  const matrix = [0x10000, 0, 0, 0, 0x10000, 0, 0, 0, 0x40000000].flatMap(u32);
  const bytes = samples.reduce((sum, { size }) => sum + size, 0);

  const file = (dataStart) => {
    const sampleTable = box(
      "stbl",
      fullBox("stsd", 0, u32(1), sampleEntry({ codec, width, height, description, color, firstFrame })),
      table("stts", [[samples.length, step]]),
      ...(lead ? [table("ctts", runs(shown.map((place, index) => (place - index + lead) * step)))] : []),
      table("stss", samples.flatMap(({ key }, index) => (key ? [[index + 1]] : []))),
      table("stsc", [[1, samples.length, 1]]),
      table("stsz", samples.map(({ size }) => [size]), u32(0)),
      table("stco", [[dataStart]]),
    );
    const media = box(
      "mdia",
      fullBox("mdhd", 0, zeros(8), u32(timescale), u32(duration), u16(0x55c4), zeros(2)),
      fullBox("hdlr", 0, zeros(4), text("vide"), zeros(12), text("Fluid Lab"), [0]),
      box("minf", fullBox("vmhd", 1, zeros(8)), box("dinf", fullBox("dref", 0, u32(1), fullBox("url ", 1))), sampleTable),
    );
    const track = box(
      "trak",
      fullBox("tkhd", 3, zeros(8), u32(1), zeros(4), u32(duration), zeros(16), matrix, u32(width * 65536), u32(height * 65536)),
      ...(lead ? [box("edts", fullBox("elst", 0, u32(1), u32(duration), u32(lead * step), u32(0x10000)))] : []),
      media,
    );
    return [
      box("ftyp", text("isom"), u32(512), text("isom"), text("iso6"), text("mp41"), text(codec.split(".")[0])),
      box("moov", fullBox("mvhd", 0, zeros(8), u32(timescale), u32(duration), u32(0x10000), u16(0x100), zeros(10), matrix, zeros(24), u32(2)), track),
      Uint8Array.from([...u32(1), ...text("mdat"), ...u64(bytes + 16)]),
    ];
  };

  // The header's own length does not depend on the offset written in it.
  const length = file(0).reduce((sum, part) => sum + part.length, 0);
  const header = new Uint8Array(length);
  let at = 0;
  for (const part of file(length)) {
    header.set(part, at);
    at += part.length;
  }
  return header;
}
