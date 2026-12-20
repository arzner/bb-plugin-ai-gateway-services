// The transcriber's audio seam over the embedded pipeline in `src/audio`
// (WebAssembly libopus and TypeScript decoders, no ffmpeg): planning reads
// container structures only; splitting decodes to 16 kHz mono PCM and cuts
// WAV chunks of at most 110 s in pauses. Both run in slices that keep the
// event loop free and stop when the signal aborts.

import { planTranscription, splitRecording, SPLIT_MAX_SECONDS } from "./audio/index.js";
import type { RecordingAudio, RecordingChunk, RecordingPlan, UploadContainer } from "./transcribe.js";

const EBML_ID = 0x1a45dfa3;
const DOC_TYPE_ID = 0x4282;
/** The EBML header is a few dozen bytes; never read further than this. */
const MAX_EBML_HEADER_BYTES = 4096;

/** An EBML variable-length integer at `pos`: its length and value (marker kept for ids). */
function readVint(bytes: Uint8Array, pos: number, keepMarker: boolean): { length: number; value: number } | null {
  const first = bytes[pos];
  if (first === undefined || first === 0) return null;
  const length = Math.clz32(first) - 23;
  if (length > 8 || pos + length > bytes.byteLength) return null;
  let value = keepMarker ? first : first & (0xff >> length);
  for (let index = 1; index < length; index += 1) value = value * 256 + bytes[pos + index]!;
  return { length, value };
}

/**
 * The `DocType` of an EBML file (`webm`, `matroska`), read from its header
 * only, or `null` when the header is missing, damaged or has none.
 */
export function ebmlDocType(bytes: Uint8Array): string | null {
  const id = readVint(bytes, 0, true);
  if (id === null || id.value !== EBML_ID) return null;
  const size = readVint(bytes, id.length, false);
  if (size === null) return null;
  const end = Math.min(id.length + size.length + size.value, bytes.byteLength, MAX_EBML_HEADER_BYTES);
  let pos = id.length + size.length;
  while (pos < end) {
    const child = readVint(bytes, pos, true);
    if (child === null) return null;
    const childSize = readVint(bytes, pos + child.length, false);
    if (childSize === null) return null;
    const body = pos + child.length + childSize.length;
    if (body + childSize.value > end) return null;
    if (child.value === DOC_TYPE_ID) {
      return new TextDecoder().decode(bytes.subarray(body, body + childSize.value)).replace(/\0+$/u, "");
    }
    pos = body + childSize.value;
  }
  return null;
}

/** The library reads WebM and Matroska alike; the upload names the one the header declares. */
function uploadContainer(container: RecordingPlan["container"], bytes: Uint8Array): UploadContainer | null {
  if (container === "webm" && ebmlDocType(bytes) === "matroska") return "matroska";
  return container;
}

export const embeddedRecordingAudio: RecordingAudio = {
  async plan(bytes, { mimeType, signal }): Promise<RecordingPlan> {
    const plan = await planTranscription(bytes, { mimeType, signal });
    return {
      path: plan.path,
      // Known only when the plan walked the whole recording (or a validated header).
      durationSeconds: plan.durationSeconds,
      canSplit: plan.canSplit,
      container: uploadContainer(plan.container, bytes),
      reason: plan.reason,
      ...(plan.error !== undefined ? { message: plan.error.message } : {}),
    };
  },

  async split(bytes, { mimeType, signal }): Promise<RecordingChunk[]> {
    const { chunks } = await splitRecording(bytes, { mimeType, signal, maxSeconds: SPLIT_MAX_SECONDS });
    return chunks.map((chunk) => ({
      name: chunk.name,
      wav: chunk.wav,
      durationSeconds: chunk.durationSeconds,
      silent: chunk.silent,
    }));
  },
};
