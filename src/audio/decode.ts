import { createPacketDecoder, type DecodedBlock } from "./codecs";
import { demuxAdts, demuxMp3 } from "./containers/mpeg";
import { demuxMp4 } from "./containers/mp4";
import { demuxOgg } from "./containers/ogg";
import { demuxWebm } from "./containers/webm";
import { AudioDecodeError, corrupt } from "./errors";
import { containerForMimeType, normalizeMimeType, sniffContainer } from "./format";
import { Resampler } from "./resample";
import type { AudioCodec, AudioContainer, DemuxedTrack } from "./track";
import { demuxWav } from "./wav";

/** Every decoded recording is 16 kHz mono 16-bit PCM, what speech-to-text gateways take. */
export const PCM_SAMPLE_RATE = 16000;

/** Default longest recording `decodeAudio` accepts: 30 minutes, 57.6 MB of PCM. */
export const DEFAULT_MAX_DURATION_SECONDS = 30 * 60;

export interface DecodeOptions {
  /** The recording's MIME type, a hint when its bytes are ambiguous; the bytes decide. */
  mimeType?: string | null | undefined;
  signal?: AbortSignal | undefined;
  /** Longer recordings fail with `too_long` before or while decoding. */
  maxDurationSeconds?: number | undefined;
}

export interface AudioSourceInfo {
  container: AudioContainer;
  codec: AudioCodec;
  /** Rate and channel count of the encoded track. */
  sampleRate: number;
  channels: number;
}

export interface DecodedAudio {
  /** 16 kHz mono 16-bit samples. */
  samples: Int16Array;
  sampleRate: typeof PCM_SAMPLE_RATE;
  durationSeconds: number;
  source: AudioSourceInfo;
}

/** Reads the audio track of a recording without decoding it. */
export function demuxAudio(bytes: Uint8Array, mimeType?: string | null): DemuxedTrack {
  let container = sniffContainer(bytes);
  if (!container) {
    const hinted = containerForMimeType(mimeType);
    if (!hinted) {
      const type = normalizeMimeType(mimeType);
      throw new AudioDecodeError(
        "unsupported_format",
        type ? `Recordings of type ${type} are not supported.` : "The recording's audio format is not recognised.",
      );
    }
    container = hinted;
  }
  switch (container) {
    case "webm":
      return demuxWebm(bytes);
    case "mp4":
      return demuxMp4(bytes);
    case "ogg":
      return demuxOgg(bytes);
    case "wav":
      return demuxWav(bytes);
    case "mp3":
      return demuxMp3(bytes);
    case "adts":
      return demuxAdts(bytes);
  }
}

/** Yield to the event loop at least this often, so a long decode never stalls the BB server. */
const YIELD_INTERVAL_MS = 15;

function yieldToEventLoop(): Promise<void> {
  return new Promise((resolve) => setImmediate(resolve));
}

function tooLong(maxSeconds: number): AudioDecodeError {
  const limit =
    maxSeconds < 120 ? `${Math.round(maxSeconds)} seconds` : `${Math.round((maxSeconds / 60) * 10) / 10} minutes`;
  return new AudioDecodeError("too_long", `The recording is longer than ${limit}.`);
}

/**
 * Decodes a recording to 16 kHz mono 16-bit PCM inside the plugin: no ffmpeg,
 * no native addons. Work is split into slices of about 15 ms with the event
 * loop free in between, and `signal` is honoured between slices.
 */
export async function decodeAudio(bytes: Uint8Array, options: DecodeOptions = {}): Promise<DecodedAudio> {
  const { signal } = options;
  const maxSeconds = options.maxDurationSeconds ?? DEFAULT_MAX_DURATION_SECONDS;
  signal?.throwIfAborted();
  const track = demuxAudio(bytes, options.mimeType);
  if (track.durationSeconds !== null && track.durationSeconds > maxSeconds + 1) throw tooLong(maxSeconds);
  if (track.packets.length === 0) throw new AudioDecodeError("empty", "The recording contains no audio.");

  const sink = new PcmSink({
    trimStartSeconds: track.trimStartSeconds,
    maxSamples: Math.ceil(maxSeconds * PCM_SAMPLE_RATE),
    expectedSamples: track.durationSeconds === null ? 0 : Math.ceil(track.durationSeconds * PCM_SAMPLE_RATE) + 4096,
    onTooLong: () => tooLong(maxSeconds),
  });
  const decoder = await createPacketDecoder(track);
  try {
    let sliceStart = performance.now();
    const packets = track.packets;
    for (let i = 0; i < packets.length; i++) {
      const block = decoder.decode(packets[i]!);
      if (block) sink.write(block);
      if (performance.now() - sliceStart >= YIELD_INTERVAL_MS) {
        await yieldToEventLoop();
        signal?.throwIfAborted();
        sliceStart = performance.now();
      }
    }
    const tail = decoder.flush();
    if (tail) sink.write(tail);
    if (decoder.errors > Math.max(3, packets.length * 0.1)) {
      throw corrupt(`The recording is damaged: ${decoder.errors} of ${packets.length} audio packets could not be decoded.`);
    }
  } finally {
    decoder.free();
  }
  signal?.throwIfAborted();
  const samples = sink.finish(track.exactDurationSeconds);
  if (samples.length === 0) throw new AudioDecodeError("empty", "The recording contains no audio.");
  return {
    samples,
    sampleRate: PCM_SAMPLE_RATE,
    durationSeconds: samples.length / PCM_SAMPLE_RATE,
    source: { container: track.container, codec: track.codec, sampleRate: track.sampleRate, channels: track.channels },
  };
}

interface PcmSinkOptions {
  trimStartSeconds: number;
  maxSamples: number;
  expectedSamples: number;
  onTooLong: () => Error;
}

/**
 * Collects decoded blocks as 16 kHz mono Int16: mixes channels down, drops the
 * encoder priming, resamples, and stops once the length limit is passed, so
 * memory stays at 32 KB per second of audio whatever the source format.
 */
export class PcmSink {
  private out: Int16Array;
  private length = 0;
  private rate = 0;
  private resampler: Resampler | null = null;
  private skip = 0;
  private readonly options: PcmSinkOptions;

  constructor(options: PcmSinkOptions) {
    this.options = options;
    const initial = Math.min(options.maxSamples + 1, Math.max(PCM_SAMPLE_RATE * 10, options.expectedSamples));
    this.out = new Int16Array(initial);
  }

  write(block: DecodedBlock): void {
    const channels = block.channels;
    const first = channels[0];
    if (!first || first.length === 0) return;
    if (block.sampleRate !== this.rate) {
      if (this.rate === 0) this.skip = Math.round(this.options.trimStartSeconds * block.sampleRate);
      else if (this.resampler) this.append(this.resampler.flush());
      this.rate = block.sampleRate;
      this.resampler = block.sampleRate === PCM_SAMPLE_RATE ? null : new Resampler(block.sampleRate, PCM_SAMPLE_RATE);
    }
    let mono = downmix(channels);
    if (this.skip > 0) {
      const dropped = Math.min(this.skip, mono.length);
      this.skip -= dropped;
      mono = mono.subarray(dropped);
      if (mono.length === 0) return;
    }
    this.append(this.resampler ? this.resampler.process(mono) : mono);
  }

  /** The samples so far, cut to `exactDurationSeconds` when the container states it. */
  finish(exactDurationSeconds?: number): Int16Array {
    if (this.resampler) {
      this.append(this.resampler.flush());
      this.resampler = null;
    }
    let length = this.length;
    if (exactDurationSeconds !== undefined) {
      length = Math.min(length, Math.round(exactDurationSeconds * PCM_SAMPLE_RATE));
    }
    return this.out.slice(0, length);
  }

  private append(block: Float32Array): void {
    const needed = this.length + block.length;
    if (needed > this.options.maxSamples) throw this.options.onTooLong();
    if (needed > this.out.length) {
      const grown = new Int16Array(Math.min(this.options.maxSamples, Math.max(needed, this.out.length * 2)));
      grown.set(this.out.subarray(0, this.length));
      this.out = grown;
    }
    const out = this.out;
    let k = this.length;
    for (let i = 0; i < block.length; i++) {
      const value = block[i]! * 32768;
      out[k++] = value >= 32767 ? 32767 : value <= -32768 ? -32768 : Math.round(value);
    }
    this.length = k;
  }
}

function downmix(channels: Float32Array[]): Float32Array {
  const first = channels[0]!;
  if (channels.length === 1) return first;
  const length = first.length;
  const mono = new Float32Array(length);
  for (const channel of channels) {
    for (let i = 0; i < length; i++) mono[i]! += channel[i]!;
  }
  const gain = 1 / channels.length;
  for (let i = 0; i < length; i++) mono[i]! *= gain;
  return mono;
}
