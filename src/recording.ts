// Interim audio seam until the embedded decoder and splitter (issue #3) is on
// main: it recognizes containers by their magic bytes, reads a validated
// duration from WAV headers, and cannot split anything. The transcriber only
// depends on the `RecordingAudio` interface, so the real pipeline replaces
// this file without other changes.

import type { AudioContainer, RecordingAudio, RecordingPlan } from "./transcribe.js";

const ascii = (bytes: Uint8Array, offset: number, length = 4) =>
  String.fromCharCode(...bytes.subarray(offset, offset + length));

/** The container named by a recording's first bytes, or `null`. */
export function sniffContainer(bytes: Uint8Array): AudioContainer | null {
  if (bytes.byteLength >= 12 && ascii(bytes, 0) === "RIFF" && ascii(bytes, 8) === "WAVE") return "wav";
  if (bytes.byteLength >= 4 && bytes[0] === 0x1a && bytes[1] === 0x45 && bytes[2] === 0xdf && bytes[3] === 0xa3) return "webm";
  if (bytes.byteLength >= 4 && ascii(bytes, 0) === "OggS") return "ogg";
  if (bytes.byteLength >= 8 && ascii(bytes, 4) === "ftyp") return "mp4";
  if (bytes.byteLength >= 3 && ascii(bytes, 0, 3) === "ID3") return "mp3";
  return null;
}

const PCM_FORMATS = new Set([1, 3, 0xfffe]);

/**
 * Duration of a WAV file from its `fmt ` and `data` chunks, or `null` when
 * the header cannot be trusted: the byte rate and block size must agree with
 * the sample rate, channel count and sample size, and the chunks must
 * account for the file exactly (a stale header is rejected, not believed).
 * Ambiguous layouts are rejected too: exactly one `fmt ` chunk, before
 * exactly one `data` chunk, and nothing else that could carry audio.
 */
export function wavDurationSeconds(bytes: Uint8Array): number | null {
  if (sniffContainer(bytes) !== "wav") return null;
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  let byteRate: number | null = null;
  let blockAlign = 0;
  let dataBytes: number | null = null;
  let offset = 12;
  while (offset + 8 <= bytes.byteLength) {
    const id = ascii(bytes, offset);
    // A chunk id is a printable FourCC; anything else is audio past a stale size.
    if (!/^[\x20-\x7e]{4}$/u.test(id)) return null;
    const size = view.getUint32(offset + 4, true);
    const body = offset + 8;
    if (id === "fmt ") {
      // A second `fmt ` could change the byte rate after the fact.
      if (byteRate !== null || dataBytes !== null) return null;
      if (size < 16 || body + 16 > bytes.byteLength) return null;
      const format = view.getUint16(body, true);
      const channels = view.getUint16(body + 2, true);
      const sampleRate = view.getUint32(body + 4, true);
      const rate = view.getUint32(body + 8, true);
      blockAlign = view.getUint16(body + 12, true);
      const bits = view.getUint16(body + 14, true);
      const valid =
        PCM_FORMATS.has(format) &&
        channels >= 1 &&
        channels <= 8 &&
        sampleRate >= 8000 &&
        sampleRate <= 192000 &&
        [8, 16, 24, 32, 64].includes(bits) &&
        blockAlign === channels * (bits / 8) &&
        rate === sampleRate * blockAlign;
      if (!valid) return null;
      byteRate = rate;
    } else if (id === "data") {
      // A second `data` chunk is audio the first one's size does not count.
      if (byteRate === null || dataBytes !== null) return null;
      const available = bytes.byteLength - body;
      // Streaming writers leave the size at 0 or 0xFFFFFFFF: the data runs to the end of the file.
      if (size === 0 || size === 0xffffffff) {
        dataBytes = available;
        offset = bytes.byteLength;
        break;
      }
      if (size > available) return null;
      dataBytes = size;
    }
    offset = body + size + (size % 2);
  }
  if (byteRate === null || dataBytes === null || dataBytes % blockAlign !== 0) return null;
  // The chunks must account for the file exactly (a missing final pad byte is
  // tolerated): trailing or missing bytes mean the sizes are stale.
  if (offset !== bytes.byteLength && offset !== bytes.byteLength + 1) return null;
  return dataBytes / byteRate;
}

export const interimRecordingAudio: RecordingAudio = {
  plan(bytes): RecordingPlan {
    const container = sniffContainer(bytes);
    const durationSeconds = container === "wav" ? wavDurationSeconds(bytes) : null;
    return {
      path: "unsupported",
      durationSeconds,
      canSplit: false,
      container,
      reason: durationSeconds === null ? "unreadable" : "wav-header",
      message: "this build cannot decode recordings yet",
    };
  },
  split() {
    return Promise.reject(new Error("This build cannot decode recordings yet."));
  },
};
