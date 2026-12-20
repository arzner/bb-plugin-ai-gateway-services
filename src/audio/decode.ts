import { checkDecoderConfig, createPacketDecoder, type DecodedBlock } from "./codecs";
import { demuxAdts, demuxMp3 } from "./containers/mpeg";
import { demuxMp4 } from "./containers/mp4";
import { demuxOgg } from "./containers/ogg";
import { demuxWebm } from "./containers/webm";
import { AudioDecodeError, corrupt } from "./errors";
import { containerForMimeType, normalizeMimeType, sniffContainer } from "./format";
import { Resampler } from "./resample";
import { checkFormat, pastMediaEnd, playableSeconds, Timeline } from "./timeline";
import { PADDING_TRIM_LIMIT_SECONDS, type AudioCodec, type AudioContainer, type DemuxedTrack } from "./track";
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
export const YIELD_INTERVAL_MS = 15;

function yieldToEventLoop(): Promise<void> {
  return new Promise((resolve) => setImmediate(resolve));
}

/** Runs between slices of synchronous work: yields when the slice is used up, and honours the signal. */
export class Slicer {
  private sliceStart = performance.now();
  constructor(private readonly signal: AbortSignal | undefined) {}

  async maybeYield(): Promise<void> {
    this.signal?.throwIfAborted();
    if (performance.now() - this.sliceStart < YIELD_INTERVAL_MS) return;
    await yieldToEventLoop();
    this.signal?.throwIfAborted();
    this.sliceStart = performance.now();
  }
}

export function tooLong(maxSeconds: number): AudioDecodeError {
  const limit =
    maxSeconds < 120 ? `${Math.round(maxSeconds)} seconds` : `${Math.round((maxSeconds / 60) * 10) / 10} minutes`;
  return new AudioDecodeError("too_long", `The recording is longer than ${limit}.`);
}

/**
 * Decodes a recording to 16 kHz mono 16-bit PCM inside the plugin: no ffmpeg,
 * no native addons. Packets are read lazily and every packet counts against
 * the length limit, so a hostile file cannot make us walk or allocate more
 * than the limit allows. Work is split into slices of about 15 ms with the
 * event loop free in between, and `signal` is honoured between slices.
 */
export async function decodeAudio(bytes: Uint8Array, options: DecodeOptions = {}): Promise<DecodedAudio> {
  const { signal } = options;
  const maxSeconds = options.maxDurationSeconds ?? DEFAULT_MAX_DURATION_SECONDS;
  signal?.throwIfAborted();
  const track = demuxAudio(bytes, options.mimeType);
  checkFormat(track.sampleRate, track.channels);
  checkDecoderConfig(track);
  if (track.headerDurationSeconds !== null && track.headerDurationSeconds > maxSeconds + 1) throw tooLong(maxSeconds);

  const editEnd = track.exactDurationSeconds !== undefined && !track.exactIsPadding ? track.exactDurationSeconds : undefined;
  const sink = new PcmSink({
    trimStartSeconds: track.trimStartSeconds,
    maxSamples: Math.ceil(maxSeconds * PCM_SAMPLE_RATE),
    endSample: editEnd === undefined ? undefined : Math.round(editEnd * PCM_SAMPLE_RATE),
    // Decoded audio may run past the limit by what trimming removes at the end.
    allowance: () => TRIM_SLACK_SAMPLES + Math.round((track.trimEndSeconds ?? 0) * PCM_SAMPLE_RATE),
    expectedSamples:
      track.headerDurationSeconds === null ? 0 : Math.ceil(track.headerDurationSeconds * PCM_SAMPLE_RATE) + 4096,
    onTooLong: () => tooLong(maxSeconds),
  });
  sink.writeSilence(track.leadSeconds);
  const decoder = await createPacketDecoder(track);
  const slicer = new Slicer(signal);
  const between = () => slicer.maybeYield();
  const timeline = new Timeline();
  try {
    for (const step of track.packets()) {
      if (step !== null) {
        const gap = timeline.advance(step);
        // The length limit applies to playable audio; the work budget to the packets walked.
        if (playableSeconds(track, timeline.position) > maxSeconds + 1) throw tooLong(maxSeconds);
        if (timeline.overWorkBudget(maxSeconds)) throw corrupt("The recording has too many audio packets for its length.");
        if (gap > 0) await sink.writeGap(gap, between);
        const block = decoder.decode(step.data);
        if (block) sink.write(block, step.discardStartSeconds ?? 0, step.discardEndSeconds ?? 0);
        if (pastMediaEnd(track, timeline.position)) break;
      }
      await between();
    }
    const tail = decoder.flush();
    if (tail) sink.write(tail, 0, 0);
    const packets = timeline.packetCount;
    if (decoder.errors > Math.max(3, packets * 0.1)) {
      throw corrupt(`The recording is damaged: ${decoder.errors} of ${packets} audio packets could not be decoded.`);
    }
  } finally {
    decoder.free();
  }
  signal?.throwIfAborted();
  if (timeline.packetCount === 0) throw new AudioDecodeError("empty", "The recording contains no audio.");
  const samples = sink.finish(track.exactDurationSeconds, track.exactIsPadding ?? false, track.trimEndSeconds ?? 0);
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
  /** The most samples the finished output may hold. */
  maxSamples: number;
  /** Samples at and after this output position are dropped as they arrive (the end of an MP4 edit). */
  endSample?: number | undefined;
  /** Samples beyond `maxSamples` tolerated while decoding, because trimming at the end removes them. */
  allowance: () => number;
  expectedSamples: number;
  onTooLong: () => Error;
}

/** Encoder padding the end trims remove later (LAME padding, decoder delay): 0.5 s of output. */
const TRIM_SLACK_SAMPLES = PCM_SAMPLE_RATE / 2;

/** Silence written past the end of an MP4 edit, so the resampler's delay line reaches the edge. */
const GAP_EDGE_SECONDS = 0.01;

/** Silence is fed in pieces of at most this many input samples, so a long gap allocates little. */
const SILENCE_PIECE = 16384;

/**
 * Collects decoded blocks as 16 kHz mono Int16: mixes channels down, drops the
 * encoder priming and per-block discard padding, fills gaps with silence,
 * resamples, and stops once the length limit would be passed, so memory stays
 * at 32 KB per second of audio whatever the source format claims.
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

  /** Silence at the output rate (before any audio: an MP4 empty edit). */
  writeSilence(seconds: number): void {
    let count = Math.round(seconds * PCM_SAMPLE_RATE);
    if (this.options.endSample !== undefined) count = Math.min(count, this.options.endSample - this.length);
    if (count <= 0) return;
    this.ensure(count);
    this.length += count; // the buffer is zero-filled
  }

  /**
   * Silence for a gap between packets, at the current input rate so that it
   * stays in order with the audio, in pieces with `between` (yield, check the
   * signal) after each.
   */
  async writeGap(seconds: number, between: () => Promise<void>): Promise<void> {
    // Only the part of the gap before the end of an MP4 edit is played; a little more feeds
    // the resampler's delay line. Clip first, then check the limit, then allocate.
    if (this.options.endSample !== undefined) {
      const room = Math.max(0, this.options.endSample - this.length) / PCM_SAMPLE_RATE;
      seconds = Math.min(seconds, room > 0 ? room + GAP_EDGE_SECONDS : 0);
      if (seconds <= 0) return;
    }
    this.ensure(Math.round(seconds * PCM_SAMPLE_RATE));
    if (!this.resampler) {
      this.writeSilence(seconds);
      return;
    }
    let remaining = Math.round(seconds * this.rate);
    while (remaining > 0) {
      const piece = Math.min(remaining, SILENCE_PIECE);
      this.append(this.resampler.process(new Float32Array(piece)));
      remaining -= piece;
      await between();
    }
  }

  write(block: DecodedBlock, discardStartSeconds: number, discardEndSeconds: number): void {
    const channels = block.channels;
    const first = channels[0];
    if (!first || first.length === 0) return;
    if (block.sampleRate !== this.rate) {
      checkFormat(block.sampleRate, channels.length);
      if (this.rate === 0) this.skip = Math.round(this.options.trimStartSeconds * block.sampleRate);
      else if (this.resampler) this.append(this.resampler.flush());
      this.rate = block.sampleRate;
      this.resampler = block.sampleRate === PCM_SAMPLE_RATE ? null : new Resampler(block.sampleRate, PCM_SAMPLE_RATE);
    }
    let mono = downmix(channels);
    const dropStart = Math.min(mono.length, Math.round(discardStartSeconds * block.sampleRate));
    const dropEnd = Math.min(mono.length - dropStart, Math.round(discardEndSeconds * block.sampleRate));
    if (dropStart > 0 || dropEnd > 0) mono = mono.subarray(dropStart, mono.length - dropEnd);
    if (this.skip > 0) {
      const dropped = Math.min(this.skip, mono.length);
      this.skip -= dropped;
      mono = mono.subarray(dropped);
    }
    if (mono.length === 0) return;
    this.append(this.resampler ? this.resampler.process(mono) : mono);
  }

  /**
   * The samples so far, less `trimEndSeconds` (Ogg Opus end trimming), cut
   * to `exactDurationSeconds` when the container states it. A cut that only
   * removes encoder padding is limited to PADDING_TRIM_LIMIT_SECONDS; a larger
   * one means the header is wrong.
   */
  finish(exactDurationSeconds: number | undefined, exactIsPadding: boolean, trimEndSeconds: number): Int16Array {
    if (this.resampler) {
      this.append(this.resampler.flush());
      this.resampler = null;
    }
    let length = Math.max(0, this.length - Math.round(trimEndSeconds * PCM_SAMPLE_RATE));
    if (this.options.endSample !== undefined) length = Math.min(length, this.options.endSample);
    if (exactDurationSeconds !== undefined) {
      const exact = Math.round(exactDurationSeconds * PCM_SAMPLE_RATE);
      if (exact < length && (!exactIsPadding || length - exact <= PADDING_TRIM_LIMIT_SECONDS * PCM_SAMPLE_RATE)) {
        length = exact;
      }
    }
    // The limit applies to what remains once every trim is done.
    if (length > this.options.maxSamples) throw this.options.onTooLong();
    return this.out.slice(0, length);
  }

  /** Makes room for `count` more samples, or fails when they would pass the length limit. */
  private ensure(count: number): void {
    const needed = this.length + count;
    const ceiling = this.options.maxSamples + this.options.allowance();
    if (needed > ceiling) throw this.options.onTooLong();
    if (needed > this.out.length) {
      const grown = new Int16Array(Math.min(ceiling, Math.max(needed, this.out.length * 2)));
      grown.set(this.out.subarray(0, this.length));
      this.out = grown;
    }
  }

  private append(input: Float32Array): void {
    // Past the end of an MP4 edit nothing is kept.
    const room = this.options.endSample === undefined ? input.length : Math.max(0, this.options.endSample - this.length);
    const block = room < input.length ? input.subarray(0, room) : input;
    if (block.length === 0) return;
    this.ensure(block.length);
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
