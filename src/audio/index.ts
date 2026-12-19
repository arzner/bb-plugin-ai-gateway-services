// Embedded audio pipeline: browser and CLI recordings -> 16 kHz mono 16-bit
// PCM -> WAV chunks of at most 110 s, cut in pauses. Everything runs inside
// the plugin (WebAssembly libopus and TypeScript decoders); no ffmpeg.

import { decodeAudio, type AudioSourceInfo, type DecodeOptions } from "./decode";
import { chunkToWav, splitPcm, type SplitOptions, type WavChunk } from "./splitter";

export {
  decodeAudio,
  demuxAudio,
  DEFAULT_MAX_DURATION_SECONDS,
  PCM_SAMPLE_RATE,
  type AudioSourceInfo,
  type DecodeOptions,
  type DecodedAudio,
} from "./decode";
export { AudioDecodeError, type AudioErrorCode } from "./errors";
export {
  FAST_PATH_MAX_COMPRESSED_BYTES,
  FAST_PATH_MAX_SECONDS,
  planTranscription,
  type TranscriptionPathReason,
  type TranscriptionPlan,
} from "./fast-path";
export { containerForMimeType, normalizeMimeType, sniffContainer } from "./format";
export {
  analyzeSilence,
  chunkToWav,
  splitPcm,
  SPLIT_DEFAULTS,
  type CutKind,
  type PcmChunk,
  type SilenceAnalysis,
  type SplitOptions,
  type WavChunk,
} from "./splitter";
export type { AudioCodec, AudioContainer } from "./track";
export { encodeWav, parseWavHeader, wavDurationSeconds, WAV_HEADER_BYTES, type WavInfo } from "./wav";

export interface SplitRecording {
  durationSeconds: number;
  source: AudioSourceInfo;
  chunks: WavChunk[];
}

/** Decodes a recording and returns it as WAV chunks of at most 110 s, in order. */
export async function splitRecording(
  bytes: Uint8Array,
  options: DecodeOptions & Omit<SplitOptions, "sampleRate"> = {},
): Promise<SplitRecording> {
  const decoded = await decodeAudio(bytes, options);
  const chunks = splitPcm(decoded.samples, { ...options, sampleRate: decoded.sampleRate }).map((chunk) =>
    chunkToWav(chunk, decoded.sampleRate),
  );
  return { durationSeconds: decoded.durationSeconds, source: decoded.source, chunks };
}
