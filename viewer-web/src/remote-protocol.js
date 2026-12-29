// Shared by both ends of a remote session.

// Bytes before each encoded frame: u8 key flag, u32 last input applied (at 4),
// f64 timestamp in microseconds (at 8).
export const FRAME_HEADER = 16;

// In order of preference. On a processor H.264 is the quickest at this size
// (10 ms per 1080p frame against 13 for AV1); `runner.mjs probe` measures it.
export const HARDWARE_CODECS = ["av01.0.13M.08", "avc1.640033", "vp09.00.51.08", "avc1.42E033"];
export const SOFTWARE_CODECS = ["avc1.640033", "vp09.00.51.08", "av01.0.13M.08", "avc1.42E033", "vp8"];
