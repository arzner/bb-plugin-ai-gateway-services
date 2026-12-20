// Fast path vs chunked path (docs/ARCHITECTURE.md, section 4.1).
//
// Most dictation is short and goes to the gateway untouched, in one request,
// with no decoding. Only recordings that may exceed the gateway's 120 s limit
// are decoded and split. The length comes from the container: the WAV header,
// or the packets' own durations (Opus TOC bytes, AAC and MP3 frame counts,
// PCM block sizes, Ogg granule positions, block timestamps), walked without
// decoding and only until the fast-path limit is passed. The byte-size rule
// of the specification is the fallback when packets do not reveal their
// length. A recording the plugin cannot read gets no fast path: nothing
// proves it is short, and it could not be split after a gateway 413.

import { checkDecoderConfig } from "./codecs";
import { demuxAudio, Slicer } from "./decode";
import { AudioDecodeError, type AudioErrorCode } from "./errors";
import { checkFormat, playableSeconds, Timeline } from "./timeline";
import type { AudioCodec, AudioContainer } from "./track";

/** Recordings up to this long go to the gateway in one request. */
export const FAST_PATH_MAX_SECONDS = 105;

/**
 * When packets do not reveal the length: a compressed recording this small
 * cannot run much past 120 s at browser bitrates (24 kbps and up). A gateway
 * `413` still sends a recording that slipped through down the chunked path.
 */
export const FAST_PATH_MAX_COMPRESSED_BYTES = 380 * 1024;

export type TranscriptionPathReason =
  /** Length known and at most FAST_PATH_MAX_SECONDS. */
  | "short"
  /** Length known to exceed FAST_PATH_MAX_SECONDS. */
  | "long"
  /** The header misstates the length (a recovered WAV data size): sent as freshly wrapped chunks. */
  | "inconsistent-header"
  /** Length unknown, file at most FAST_PATH_MAX_COMPRESSED_BYTES. */
  | "small-file"
  /** Length unknown, file larger. */
  | "large-file"
  /** The plugin cannot read the recording (see `error`). */
  | "unreadable";

export interface TranscriptionPlan {
  /**
   * - `fast`: send the recording as it is, in one request.
   * - `chunked`: decode and split it with `splitRecording`.
   * - `unsupported`: the plugin cannot read it; nothing proves it is short, and it could not be split.
   */
  path: "fast" | "chunked" | "unsupported";
  reason: TranscriptionPathReason;
  /** Playable length when the plan walked the whole recording; null when unknown or only known to be long. */
  durationSeconds: number | null;
  container: AudioContainer | null;
  codec: AudioCodec | null;
  /** `splitRecording` can decode and split the recording. */
  canSplit: boolean;
  /** Why the recording is unreadable (path `unsupported`), safe to show to users. */
  error?: { code: AudioErrorCode; message: string };
}

export interface PlanOptions {
  mimeType?: string | null | undefined;
  signal?: AbortSignal | undefined;
}

/**
 * Decides whether a recording may go to the gateway as it is (fast path) or
 * must be decoded and split first (chunked path). Reads container structures,
 * never audio data, in slices that keep the event loop free.
 */
export async function planTranscription(bytes: Uint8Array, options: PlanOptions = {}): Promise<TranscriptionPlan> {
  const { signal } = options;
  // Every plan is returned through here: a signal aborted while planning wins over the plan.
  const settle = async (plan: TranscriptionPlan): Promise<TranscriptionPlan> => {
    await Promise.resolve();
    signal?.throwIfAborted();
    return plan;
  };
  signal?.throwIfAborted();
  try {
    const track = demuxAudio(bytes, options.mimeType);
    checkFormat(track.sampleRate, track.channels);
    checkDecoderConfig(track);
    const base = { container: track.container, codec: track.codec, canSplit: true };
    if (track.headerDurationSeconds !== null) {
      const duration = track.headerDurationSeconds;
      // A gateway that trusts the header would transcribe part of the recording and report success.
      if (track.headerMisstatesLength) {
        return await settle({ ...base, path: "chunked", reason: "inconsistent-header", durationSeconds: duration });
      }
      return await settle(
        duration <= FAST_PATH_MAX_SECONDS
          ? { ...base, path: "fast", reason: "short", durationSeconds: duration }
          : { ...base, path: "chunked", reason: "long", durationSeconds: duration },
      );
    }
    const timeline = new Timeline();
    const slicer = new Slicer(signal);
    let unknown = false;
    for (const step of track.packets()) {
      if (step !== null) {
        if (step.seconds === null) unknown = true;
        timeline.advance(step);
        if (!unknown && playableSeconds(track, timeline.position) > FAST_PATH_MAX_SECONDS) {
          return await settle({ ...base, path: "chunked", reason: "long", durationSeconds: null });
        }
        // Countless tiny packets: the length cannot be learned within the work budget.
        if (timeline.overWorkBudget(FAST_PATH_MAX_SECONDS)) {
          unknown = true;
          break;
        }
      }
      await slicer.maybeYield();
    }
    if (timeline.packetCount === 0) throw new AudioDecodeError("empty", "The recording contains no audio.");
    if (unknown) {
      return await settle(
        bytes.length <= FAST_PATH_MAX_COMPRESSED_BYTES
          ? { ...base, path: "fast", reason: "small-file", durationSeconds: null }
          : { ...base, path: "chunked", reason: "large-file", durationSeconds: null },
      );
    }
    const duration = playableSeconds(track, timeline.position);
    return await settle(
      duration <= FAST_PATH_MAX_SECONDS
        ? { ...base, path: "fast", reason: "short", durationSeconds: duration }
        : { ...base, path: "chunked", reason: "long", durationSeconds: duration },
    );
  } catch (error) {
    if (!(error instanceof AudioDecodeError)) throw error;
    return await settle({
      path: "unsupported",
      reason: "unreadable",
      durationSeconds: null,
      container: null,
      codec: null,
      canSplit: false,
      error: { code: error.code, message: error.message },
    });
  }
}
