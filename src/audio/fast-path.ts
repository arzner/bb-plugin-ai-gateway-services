// Fast path vs chunked path (docs/ARCHITECTURE.md, section 4.1).
//
// Most dictation is short and goes to the gateway untouched, in one request,
// with no decoding. Only recordings that may exceed the gateway's 120 s limit
// are decoded and split. The duration comes from the container (WAV header,
// Ogg granule, MP4 sample tables, WebM block timing, MP3 frame count) without
// decoding a single packet; the byte-size heuristic of the specification is
// the fallback when a container does not reveal its duration.

import { demuxAudio } from "./decode";
import { AudioDecodeError } from "./errors";
import type { AudioCodec, AudioContainer } from "./track";

/** Recordings up to this long go to the gateway in one request. */
export const FAST_PATH_MAX_SECONDS = 105;

/**
 * When the duration is unknown: a compressed recording this small cannot run
 * much past 120 s at browser bitrates (24 kbps and up). A gateway `413` still
 * sends a recording that slipped through down the chunked path.
 */
export const FAST_PATH_MAX_COMPRESSED_BYTES = 380 * 1024;

export type TranscriptionPathReason =
  /** Duration known and at most FAST_PATH_MAX_SECONDS. */
  | "short"
  /** Duration known and longer. */
  | "long"
  /** Duration unknown, file at most FAST_PATH_MAX_COMPRESSED_BYTES. */
  | "small-file"
  /** Duration unknown, file larger. */
  | "large-file"
  /** The plugin cannot read the recording; only the gateway can try. */
  | "unreadable";

export interface TranscriptionPlan {
  path: "fast" | "chunked";
  reason: TranscriptionPathReason;
  durationSeconds: number | null;
  container: AudioContainer | null;
  codec: AudioCodec | null;
  /** The recording can be decoded and split here (false only for "unreadable"). */
  canSplit: boolean;
}

/**
 * Decides whether a recording may go to the gateway as it is (fast path) or
 * must be decoded and split first (chunked path). Cheap: it reads container
 * structures, never audio data.
 */
export function planTranscription(bytes: Uint8Array, mimeType?: string | null): TranscriptionPlan {
  let track;
  try {
    track = demuxAudio(bytes, mimeType);
  } catch (error) {
    if (!(error instanceof AudioDecodeError)) throw error;
    // Unknown or damaged here does not mean unknown to the gateway: let it try.
    return { path: "fast", reason: "unreadable", durationSeconds: null, container: null, codec: null, canSplit: false };
  }
  const base = { durationSeconds: track.durationSeconds, container: track.container, codec: track.codec, canSplit: true };
  if (track.durationSeconds !== null) {
    return track.durationSeconds <= FAST_PATH_MAX_SECONDS
      ? { ...base, path: "fast", reason: "short" }
      : { ...base, path: "chunked", reason: "long" };
  }
  return bytes.length <= FAST_PATH_MAX_COMPRESSED_BYTES
    ? { ...base, path: "fast", reason: "small-file" }
    : { ...base, path: "chunked", reason: "large-file" };
}
