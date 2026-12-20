// The timeline of a track as its packets describe it, shared by planning
// (no decoding) and decoding, so both agree on a recording's length.

import { unsupportedCodec } from "./errors";
import { PADDING_TRIM_LIMIT_SECONDS, type DemuxedTrack, type Packet } from "./track";

/**
 * Every packet counts as at least this long against a length limit, so the
 * number of packets a hostile file can make us walk is bounded by the limit
 * (real packets are 2.5 ms or longer).
 */
export const MIN_PACKET_SECONDS = 0.001;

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
  /** Seconds of output so far, gaps included, before priming is trimmed. */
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
    this.position += gap + seconds;
    return gap;
  }

  /** The packets walked so far stand for more than `seconds` of audio. */
  exceeds(seconds: number): boolean {
    return this.position > seconds || this.packetCount * MIN_PACKET_SECONDS > seconds;
  }
}

/** The playable length of a track whose packets add up to `walkedSeconds` (gaps included). */
export function playableSeconds(track: DemuxedTrack, walkedSeconds: number): number {
  let seconds = track.leadSeconds + Math.max(0, walkedSeconds - track.trimStartSeconds);
  const exact = track.exactDurationSeconds;
  if (exact !== undefined && exact < seconds) {
    if (!track.exactIsPadding || seconds - exact <= PADDING_TRIM_LIMIT_SECONDS) seconds = exact;
  }
  return seconds;
}

/** Rejects rates and layouts the decoders and the resampler must not be sized from. */
export function checkFormat(sampleRate: number, channels: number): void {
  if (!Number.isFinite(sampleRate) || sampleRate < MIN_SAMPLE_RATE || sampleRate > MAX_SAMPLE_RATE) {
    throw unsupportedCodec(`Audio at ${Number.isFinite(sampleRate) ? Math.round(sampleRate) : "an invalid"} Hz is not supported.`);
  }
  if (Math.abs(sampleRate - Math.round(sampleRate)) > 0.01) {
    throw unsupportedCodec(`Audio at ${sampleRate} Hz is not supported.`);
  }
  if (!Number.isInteger(channels) || channels < 1 || channels > MAX_CHANNELS) {
    throw unsupportedCodec(`Audio with ${channels} channels is not supported.`);
  }
}
