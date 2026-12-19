/** Containers this library reads. */
export type AudioContainer = "webm" | "mp4" | "ogg" | "wav" | "mp3" | "adts";

/** Codecs this library decodes. */
export type AudioCodec = "opus" | "vorbis" | "aac" | "mp3" | "pcm";

/** Layout of raw PCM samples (WAV, Matroska `A_PCM/*`). */
export interface PcmFormat {
  bitsPerSample: 8 | 16 | 24 | 32 | 64;
  float: boolean;
  littleEndian: boolean;
  /** 8-bit samples are unsigned in WAV and Matroska. */
  unsigned8: boolean;
}

/** The Opus identification header fields a decoder needs. */
export interface OpusConfig {
  channels: number;
  /** Samples at 48 kHz to drop from the start (encoder priming). */
  preSkip: number;
  streamCount: number;
  coupledStreamCount: number;
  channelMapping: number[];
}

/** One audio track read out of its container, without decoding. */
export interface DemuxedTrack {
  container: AudioContainer;
  codec: AudioCodec;
  /** Sample rate the container declares (the decoder may report another one, e.g. HE-AAC). */
  sampleRate: number;
  channels: number;
  /** OpusHead, Xiph-laced Vorbis headers, or an AAC AudioSpecificConfig. */
  codecPrivate?: Uint8Array | undefined;
  opus?: OpusConfig | undefined;
  pcm?: PcmFormat | undefined;
  /** Compressed packets (or raw PCM blocks) in decode order. Views into the input, not copies. */
  packets: Uint8Array[];
  /** Seconds of encoder priming to drop from the decoded start. */
  trimStartSeconds: number;
  /** Playable duration from container metadata or packet timing, or null when unknown. */
  durationSeconds: number | null;
  /** Authoritative playable duration (Ogg granule position, LAME gapless tag); output is cut to it. */
  exactDurationSeconds?: number | undefined;
}

const SILK_FRAME_SAMPLES = [480, 960, 1920, 2880];
const CELT_FRAME_SAMPLES = [120, 240, 480, 960];

/** Samples at 48 kHz of one Opus packet, from its TOC byte (RFC 6716, section 3.1). */
export function opusPacketSamples(packet: Uint8Array): number {
  const toc = packet[0];
  if (toc === undefined) return 0;
  const config = toc >> 3;
  let frameSamples: number;
  if (config < 12) frameSamples = SILK_FRAME_SAMPLES[config & 3]!;
  else if (config < 16) frameSamples = (config & 1) === 0 ? 480 : 960;
  else frameSamples = CELT_FRAME_SAMPLES[config & 3]!;
  const code = toc & 3;
  let frames: number;
  if (code === 0) frames = 1;
  else if (code === 3) frames = (packet[1] ?? 0) & 0x3f;
  else frames = 2;
  return frames * frameSamples;
}

/** Parses an Ogg `OpusHead` identification header (RFC 7845, section 5.1). */
export function parseOpusHead(head: Uint8Array): OpusConfig | null {
  if (head.length < 19) return null;
  const magic = "OpusHead";
  for (let i = 0; i < magic.length; i++) {
    if (head[i] !== magic.charCodeAt(i)) return null;
  }
  const channels = head[9]!;
  const preSkip = head[10]! | (head[11]! << 8);
  const family = head[18]!;
  if (channels === 0) return null;
  if (family === 0) {
    if (channels > 2) return null;
    return {
      channels,
      preSkip,
      streamCount: 1,
      coupledStreamCount: channels === 2 ? 1 : 0,
      channelMapping: channels === 2 ? [0, 1] : [0],
    };
  }
  if (head.length < 21 + channels) return null;
  return {
    channels,
    preSkip,
    streamCount: head[19]!,
    coupledStreamCount: head[20]!,
    channelMapping: Array.from(head.subarray(21, 21 + channels)),
  };
}

/** Default Opus layout for a channel count when a container has no OpusHead. */
export function defaultOpusConfig(channels: number, preSkip: number): OpusConfig {
  const stereo = channels === 2;
  return {
    channels: stereo ? 2 : 1,
    preSkip,
    streamCount: 1,
    coupledStreamCount: stereo ? 1 : 0,
    channelMapping: stereo ? [0, 1] : [0],
  };
}

/** Bytes of one interleaved PCM frame (all channels of one sample instant). */
export function pcmFrameBytes(format: PcmFormat, channels: number): number {
  return (format.bitsPerSample / 8) * channels;
}

/** MPEG-4 sampling frequency index -> rate (ISO/IEC 14496-3, 1.6.3.4). */
export const AAC_SAMPLE_RATES = [96000, 88200, 64000, 48000, 44100, 32000, 24000, 22050, 16000, 12000, 11025, 8000, 7350];

/**
 * Seconds of audio in one AAC frame: 1024 samples at the core sampling rate of
 * an AudioSpecificConfig (for HE-AAC that is the rate before SBR doubles it).
 */
export function aacFrameSeconds(audioSpecificConfig: Uint8Array | undefined): number | null {
  if (!audioSpecificConfig || audioSpecificConfig.length < 2) return null;
  const byte = (i: number) => audioSpecificConfig[i] ?? 0;
  const bits = (byte(0) << 24) | (byte(1) << 16) | (byte(2) << 8) | byte(3);
  let position = 5;
  if (bits >>> 27 === 31) position += 6; // escaped object type
  const index = (bits >>> (32 - position - 4)) & 15;
  if (index === 15) {
    if (audioSpecificConfig.length < 5) return null;
    // A 24-bit explicit rate follows the escape index.
    let rate = 0;
    for (let i = 0; i < 24; i++) {
      const bit = position + 4 + i;
      rate = rate * 2 + ((byte(bit >> 3) >> (7 - (bit & 7))) & 1);
    }
    return rate > 0 ? 1024 / rate : null;
  }
  const rate = AAC_SAMPLE_RATES[index];
  return rate ? 1024 / rate : null;
}
