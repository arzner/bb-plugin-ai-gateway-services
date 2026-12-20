// Embedded audio pipeline: browser and CLI recordings -> 16 kHz mono 16-bit
// PCM -> WAV chunks of at most 110 s, cut in pauses. Everything runs inside
// the plugin (WebAssembly libopus and TypeScript decoders); no ffmpeg.

import { decodeAudio, Slicer, type AudioSourceInfo, type DecodeOptions } from "./decode";
import { chunkToWav, splitPcmInSlices, type SplitOptions, type WavChunk } from "./splitter";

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
  type PlanOptions,
  type TranscriptionPathReason,
  type TranscriptionPlan,
} from "./fast-path";
export { containerForMimeType, normalizeMimeType, sniffContainer } from "./format";
export {
  analyzeSilence,
  chunkToWav,
  splitPcm,
  SPLIT_DEFAULTS,
  SPLIT_MAX_SECONDS,
  type CutKind,
  type PcmChunk,
  type SilenceAnalysis,
  type SplitOptions,
  type WavChunk,
} from "./splitter";
export type { AudioCodec, AudioContainer, DemuxedTrack, Packet, PacketStep } from "./track";
export { encodeWav, parseWavHeader, wavDurationSeconds, WAV_HEADER_BYTES, type WavInfo } from "./wav";

export interface SplitRecording {
  durationSeconds: number;
  source: AudioSourceInfo;
  chunks: WavChunk[];
}

/**
 * Decodes a recording and returns it as WAV chunks of at most 110 s, in order.
 * Every phase (decoding, silence analysis, WAV wrapping) runs in slices that
 * keep the event loop free, and `signal` is honoured between them.
 */
export async function splitRecording(
  bytes: Uint8Array,
  options: DecodeOptions & Omit<SplitOptions, "sampleRate"> = {},
): Promise<SplitRecording> {
  const { signal } = options;
  const decoded = await decodeAudio(bytes, options);
  const slicer = new Slicer(signal);
  const between = () => slicer.maybeYield();
  const pcmChunks = await splitPcmInSlices(decoded.samples, { ...options, sampleRate: decoded.sampleRate }, between);
  const chunks: WavChunk[] = [];
  for (const chunk of pcmChunks) {
    await between();
    chunks.push(chunkToWav(chunk, decoded.sampleRate));
  }
  signal?.throwIfAborted();
  return { durationSeconds: decoded.durationSeconds, source: decoded.source, chunks };
}
