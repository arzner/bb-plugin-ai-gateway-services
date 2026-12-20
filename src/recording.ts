// The transcriber's audio seam over the embedded pipeline in `src/audio`
// (WebAssembly libopus and TypeScript decoders, no ffmpeg): planning reads
// container structures only; splitting decodes to 16 kHz mono PCM and cuts
// WAV chunks of at most 110 s in pauses. Both run in slices that keep the
// event loop free and stop when the signal aborts.

import { planTranscription, splitRecording, SPLIT_MAX_SECONDS } from "./audio/index.js";
import type { RecordingAudio, RecordingChunk, RecordingPlan } from "./transcribe.js";

export const embeddedRecordingAudio: RecordingAudio = {
  async plan(bytes, { mimeType, signal }): Promise<RecordingPlan> {
    const plan = await planTranscription(bytes, { mimeType, signal });
    return {
      path: plan.path,
      // Known only when the plan walked the whole recording (or a validated header).
      durationSeconds: plan.durationSeconds,
      canSplit: plan.canSplit,
      container: plan.container,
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
