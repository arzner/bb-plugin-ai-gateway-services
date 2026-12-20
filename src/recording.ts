// Interim audio seam until the embedded decoder and splitter (issue #3) is on
// main: it reads the duration of WAV recordings from their header and cannot
// split anything. The transcriber only depends on the `RecordingAudio`
// interface, so the real pipeline replaces this file without other changes.

import type { RecordingAudio, RecordingPlan } from "./transcribe.js";

/** Duration of a PCM WAV file from its `fmt ` and `data` chunks, or `null`. */
export function wavDurationSeconds(bytes: Uint8Array): number | null {
  if (bytes.byteLength < 12) return null;
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  const tag = (offset: number) => String.fromCharCode(...bytes.subarray(offset, offset + 4));
  if (tag(0) !== "RIFF" || tag(8) !== "WAVE") return null;
  let byteRate: number | null = null;
  for (let offset = 12; offset + 8 <= bytes.byteLength; ) {
    const id = tag(offset);
    const size = view.getUint32(offset + 4, true);
    const body = offset + 8;
    if (id === "fmt " && body + 12 <= bytes.byteLength) byteRate = view.getUint32(body + 8, true);
    if (id === "data") {
      if (byteRate === null || byteRate === 0) return null;
      // Streaming writers leave the size at 0 or 0xFFFFFFFF: count the bytes present.
      const available = bytes.byteLength - body;
      const dataBytes = size === 0 || size === 0xffffffff ? available : Math.min(size, available);
      return dataBytes / byteRate;
    }
    offset = body + size + (size % 2);
  }
  return null;
}

export const interimRecordingAudio: RecordingAudio = {
  plan(bytes): RecordingPlan {
    const durationSeconds = wavDurationSeconds(bytes);
    return {
      path: "unsupported",
      durationSeconds,
      canSplit: false,
      reason: durationSeconds === null ? "unreadable" : "wav-header",
      message: "this build cannot decode recordings yet",
    };
  },
  split() {
    return Promise.reject(new Error("This build cannot decode recordings yet."));
  },
};
