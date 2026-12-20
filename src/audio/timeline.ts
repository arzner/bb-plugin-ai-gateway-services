// The timeline of a track as its packets describe it, shared by planning
// (no decoding) and decoding, so both agree on a recording's length.

import { unsupportedCodec } from "./errors";
import { PADDING_TRIM_LIMIT_SECONDS, type DemuxedTrack, type Packet } from "./track";

/**
 * Work budget: at most this many packets per second of the length limit are
 * walked, however short the packets claim to be (real ones are 2.5 ms or
 * longer, PCM blocks rarely under 5 ms), so a file of countless empty packets
 * cannot keep the plugin busy. The duration limit itself applies to playable
 * audio only.
 */
export const MAX_PACKETS_PER_SECOND = 2000;

/**
 * A packet that starts this much later than the previous one ended follows a
 * real gap (a dropped stretch of a recording), which is filled with silence.
 * Capture-clock jitter between consecutive packets is a few milliseconds.
 */
export const GAP_SECONDS = 0.1;

/** Sample rates and channel counts the pipeline accepts at its decoder boundary. */
export const MIN_SAMPLE_RATE = 4000;
export const MAX_SAMPLE_RATE = 384000;
export const MAX_CHANNELS = 8;

export class Timeline {
  /** Seconds of output so far, gaps included and discard padding excluded, before priming is trimmed. */
  position = 0;
  packetCount = 0;
  private expected: number | null = null;

  /** Accounts for one packet; returns the seconds of silence to insert before it. */
  advance(packet: Packet): number {
    this.packetCount++;
    const seconds = packet.seconds ?? 0;
    let gap = 0;
    if (packet.time !== null) {
      if (this.expected !== null && packet.time - this.expected > GAP_SECONDS) gap = packet.time - this.expected;
      this.expected = packet.time + seconds;
    } else if (this.expected !== null) {
      this.expected += seconds;
    }
    const discarded = (packet.discardStartSeconds ?? 0) + (packet.discardEndSeconds ?? 0);
    this.position += gap + Math.max(0, seconds - discarded);
    return gap;
  }

  /** More packets than the work budget of a `seconds` limit allows. */
  overWorkBudget(seconds: number): boolean {
    return this.packetCount > MAX_PACKETS_PER_SECOND * (seconds + 1);
  }
}

/** The playable length of a track whose packets add up to `walkedSeconds` (gaps included). */
export function playableSeconds(track: DemuxedTrack, walkedSeconds: number): number {
  let seconds = track.leadSeconds + Math.max(0, walkedSeconds - track.trimStartSeconds - (track.trimEndSeconds ?? 0));
  const exact = track.exactDurationSeconds;
  if (exact !== undefined && exact < seconds) {
    if (!track.exactIsPadding || seconds - exact <= PADDING_TRIM_LIMIT_SECONDS) seconds = exact;
  }
  return seconds;
}

/** The track's media ends here (an MP4 edit's duration): packets after it need not be decoded. */
export function pastMediaEnd(track: DemuxedTrack, walkedSeconds: number): boolean {
  const exact = track.exactDurationSeconds;
  if (exact === undefined || track.exactIsPadding) return false;
  // A little more than the edit keeps decoders that hold samples back complete.
  return track.leadSeconds + walkedSeconds - track.trimStartSeconds > exact + 0.25;
}

/** A container's float sample rate, as an integer when it is one up to rounding (44100.0000001). */
export function normalizeRate(rate: number): number {
  const rounded = Math.round(rate);
  return Math.abs(rate - rounded) <= 0.01 ? rounded : rate;
}

/** Rejects rates and layouts the decoders and the resampler must not be sized from. */
export function checkFormat(sampleRate: number, channels: number): void {
  if (!Number.isInteger(sampleRate) || sampleRate < MIN_SAMPLE_RATE || sampleRate > MAX_SAMPLE_RATE) {
    const shown = Number.isFinite(sampleRate) ? String(Math.round(sampleRate * 1000) / 1000) : "an invalid rate of";
    throw unsupportedCodec(`Audio at ${shown} Hz is not supported.`);
  }
  if (!Number.isInteger(channels) || channels < 1 || channels > MAX_CHANNELS) {
    throw unsupportedCodec(`Audio with ${channels} channels is not supported.`);
  }
}
