/** Containers this library reads. */
export type AudioContainer = "webm" | "mp4" | "ogg" | "wav" | "mp3" | "adts";

/** Codecs this library decodes. */
export type AudioCodec = "opus" | "aac" | "mp3" | "pcm";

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
  /** Output gain in dB (Q7.8 in the header), applied to the decoded samples. */
  gainDb: number;
  streamCount: number;
  coupledStreamCount: number;
  channelMapping: number[];
}

/** One packet of the selected track, as a view into the input (never a copy, unless it spans Ogg pages). */
export interface Packet {
  data: Uint8Array;
  /**
   * Presentation time of the packet's start in seconds, when the container
   * states one (WebM blocks, MP4 fragments); used to find real gaps.
   */
  time: number | null;
  /** Seconds of audio the packet decodes to, when known without decoding it. */
  seconds: number | null;
  /** Seconds of the decoded packet to drop at its start and end (Matroska DiscardPadding). */
  discardStartSeconds?: number;
  discardEndSeconds?: number;
}

/**
 * What a demuxer's packet iterator yields: the next packet of the selected
 * track, or null after it stepped over other data (other tracks, damaged
 * pages, junk), so that consumers can keep the event loop free and stop.
 */
export type PacketStep = Packet | null;

/** One audio track read out of its container, without decoding. */
export interface DemuxedTrack {
  container: AudioContainer;
  codec: AudioCodec;
  /** Sample rate the container declares (the decoder may report another one, e.g. HE-AAC). */
  sampleRate: number;
  channels: number;
  /** OpusHead or an AAC AudioSpecificConfig. */
  codecPrivate?: Uint8Array | undefined;
  opus?: OpusConfig | undefined;
  pcm?: PcmFormat | undefined;
  /**
   * Walks the track's packets in decode order, lazily: nothing is collected,
   * so the work a hostile file can cause is bounded by what the caller reads.
   */
  packets(): Generator<PacketStep, void, undefined>;
  /** Seconds of encoder priming to drop from the decoded start. */
  trimStartSeconds: number;
  /** Seconds of silence before the first sample (an MP4 empty edit). */
  leadSeconds: number;
  /** A length the header states and the plugin trusts without walking packets (WAV). */
  headerDurationSeconds: number | null;
  /**
   * The header states another length than the file holds (a WAV placeholder or
   * stale data size, recovered from the file size): a reader that trusts the
   * header would hear another recording, so the file is never sent as it is.
   */
  headerMisstatesLength?: boolean;
  /** The output is cut to this length (MP4 edit list, LAME tag). */
  exactDurationSeconds?: number | undefined;
  /**
   * The exact duration only removes encoder padding (the LAME tag), so it may
   * cut at most PADDING_TRIM_LIMIT_SECONDS; a larger cut means the header is
   * wrong and is ignored. MP4 edit lists cut wherever they say.
   */
  exactIsPadding?: boolean;
  /** Seconds to drop from the end (Ogg Opus end trimming); set once the last packet has been read. */
  trimEndSeconds?: number | undefined;
}

/** Encoder padding is at most a frame or two; a larger "padding" cut would drop real audio. */
export const PADDING_TRIM_LIMIT_SECONDS = 1;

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
  const gain = head[16]! | (head[17]! << 8);
  const gainDb = (gain >= 0x8000 ? gain - 0x10000 : gain) / 256;
  const family = head[18]!;
  if (channels === 0) return null;
  if (family === 0) {
    if (channels > 2) return null;
    return {
      channels,
      preSkip,
      gainDb,
      streamCount: 1,
      coupledStreamCount: channels === 2 ? 1 : 0,
      channelMapping: channels === 2 ? [0, 1] : [0],
    };
  }
  if (head.length < 21 + channels) return null;
  return {
    channels,
    preSkip,
    gainDb,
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
    gainDb: 0,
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
