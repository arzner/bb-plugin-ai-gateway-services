// Packet decoders for every codec the demuxers emit. All of them run inside
// the plugin: libopus compiled to WebAssembly (opus-decoder) for Opus, and the
// pure TypeScript decoders of @ts-audio for AAC and MP3.

import { AacDecodeError, createAacDecoder, parseAacAudioSpecificConfig } from "@ts-audio/aac";
import type { AudioPacketDecoder, AudioTrack, EncodedPacket } from "@ts-audio/core";
import { Mp3DecodeError, Mp3Decoder } from "@ts-audio/mp3";
import { OpusDecoder } from "opus-decoder";
import { corrupt, unsupportedCodec } from "./errors";
import type { DemuxedTrack, OpusConfig, PcmFormat } from "./track";

/** Planar samples of one decoded packet. */
export interface DecodedBlock {
  sampleRate: number;
  channels: Float32Array[];
}

export interface PacketDecoder {
  /** Samples of one packet, or null when it produced none (headers, codec delay). */
  decode(packet: Uint8Array): DecodedBlock | null;
  /** Samples a decoder held back, at the end of the stream. */
  flush(): DecodedBlock | null;
  free(): void;
  /** Packets that could not be decoded and became silence or a gap. */
  readonly errors: number;
}

/** Opus decodes straight to the 16 kHz the pipeline needs; libopus resamples internally. */
export const OPUS_OUTPUT_RATE = 16000;

export async function createPacketDecoder(track: DemuxedTrack): Promise<PacketDecoder> {
  switch (track.codec) {
    case "opus":
      return createOpusDecoder(track.opus as OpusConfig);
    case "aac":
      return createAacPacketDecoder(track);
    case "mp3":
      return createMp3Decoder();
    case "pcm":
      return createPcmDecoder(track.pcm as PcmFormat, track.channels, track.sampleRate);
  }
}

async function createOpusDecoder(config: OpusConfig): Promise<PacketDecoder> {
  if (config.channels > 255 || config.streamCount < 1) throw unsupportedCodec("This Opus channel layout is not supported.");
  const decoder = new OpusDecoder({
    sampleRate: OPUS_OUTPUT_RATE,
    channels: config.channels,
    streamCount: config.streamCount,
    coupledStreamCount: config.coupledStreamCount,
    channelMappingTable: config.channelMapping,
    // Priming is trimmed by the PCM sink, the same way for every codec.
    preSkip: 0,
  });
  await decoder.ready;
  // The header's output gain (RFC 7845, section 5.1) applies to every decoded sample.
  const gain = 10 ** (config.gainDb / 20);
  let errors = 0;
  return {
    decode(packet) {
      if (packet.length === 0) return null;
      const result = decoder.decodeFrame(packet);
      errors += result.errors.length;
      if (result.samplesDecoded === 0) return null;
      if (gain !== 1) {
        for (const channel of result.channelData) {
          for (let i = 0; i < channel.length; i++) channel[i]! *= gain;
        }
      }
      return { sampleRate: result.sampleRate, channels: result.channelData };
    },
    flush: () => null,
    free: () => decoder.free(),
    get errors() {
      return errors;
    },
  };
}

/** AAC object types @ts-audio/aac decodes: LC, and the LC core of HE-AAC (SBR) and HE-AAC v2 (PS). */
const AAC_OBJECT_TYPES = new Set([2, 5, 29]);

/**
 * Rejects decoder configurations that would only fail once decoding started:
 * AAC Main, LTP and 960-sample frames, and impossible Opus channel layouts.
 * Planning runs it too, so a recording it accepts can be decoded.
 */
export function checkDecoderConfig(track: DemuxedTrack): void {
  if (track.codec === "aac") {
    let config: ReturnType<typeof parseAacAudioSpecificConfig>;
    try {
      config = parseAacAudioSpecificConfig(track.codecPrivate ?? new Uint8Array(0));
    } catch (error) {
      throw corrupt("The AAC configuration is invalid.", error);
    }
    if (!AAC_OBJECT_TYPES.has(config.audioObjectType)) {
      throw unsupportedCodec(`AAC object type ${config.audioObjectType} is not supported; use AAC-LC or HE-AAC.`);
    }
    if (config.frameLengthFlag) throw unsupportedCodec("AAC with 960-sample frames is not supported.");
  } else if (track.codec === "opus") {
    const opus = track.opus as OpusConfig;
    const decoded = opus.streamCount + opus.coupledStreamCount;
    if (opus.streamCount < 1 || opus.coupledStreamCount > opus.streamCount || opus.channelMapping.length !== opus.channels) {
      throw corrupt("The Opus channel layout is invalid.");
    }
    if (opus.channelMapping.some((m) => m !== 255 && m >= decoded)) throw corrupt("The Opus channel mapping is invalid.");
  }
}

function createAacPacketDecoder(track: DemuxedTrack): PacketDecoder {
  const audioTrack: AudioTrack = {
    type: "audio",
    id: 1,
    index: 0,
    codec: "aac",
    sampleRate: track.sampleRate,
    channels: track.channels,
    ...(track.codecPrivate ? { codecDescription: track.codecPrivate } : {}),
  };
  let inner: AudioPacketDecoder;
  try {
    inner = createAacDecoder(audioTrack);
  } catch (error) {
    throw mapCodecError(error);
  }
  const packet: EncodedPacket = { data: new Uint8Array(0), timestamp: 0, isKeyframe: true, trackId: 1 };
  return {
    decode(data) {
      packet.data = data;
      try {
        return inner.decode(packet);
      } catch (error) {
        throw mapCodecError(error);
      }
    },
    flush() {
      try {
        return inner.flush?.() ?? null;
      } catch (error) {
        throw mapCodecError(error);
      }
    },
    free: () => inner.close?.(),
    // The AAC decoder conceals a few damaged packets and throws past its own limit.
    errors: 0,
  };
}

function mapCodecError(error: unknown): unknown {
  if (error instanceof AacDecodeError) {
    const unsupported = /not supported|refused/i.test(error.message);
    return unsupported ? unsupportedCodec(error.message) : corrupt(error.message, error);
  }
  return error;
}

const MP3_FRAME_SAMPLES = 1152;

function createMp3Decoder(): PacketDecoder {
  const decoder = new Mp3Decoder();
  let errors = 0;
  let lastRate = 0;
  let lastChannels = 1;
  return {
    decode(frame) {
      try {
        const block = decoder.decodeFrame(frame);
        lastRate = block.sampleRate;
        lastChannels = block.channels.length;
        return block;
      } catch (error) {
        if (!(error instanceof Mp3DecodeError)) throw error;
        errors++;
        // A damaged frame is heard as a moment of silence, as players do.
        if (!lastRate) return null;
        return {
          sampleRate: lastRate,
          channels: Array.from({ length: lastChannels }, () => new Float32Array(MP3_FRAME_SAMPLES)),
        };
      }
    },
    flush: () => null,
    free: () => {},
    get errors() {
      return errors;
    },
  };
}

type SampleReader = (view: DataView, offset: number) => number;

function sampleReader(format: PcmFormat): SampleReader {
  const le = format.littleEndian;
  switch (format.bitsPerSample) {
    case 8:
      return format.unsigned8 ? (v, o) => (v.getUint8(o) - 128) / 128 : (v, o) => v.getInt8(o) / 128;
    case 16:
      return (v, o) => v.getInt16(o, le) / 32768;
    case 24:
      return le
        ? (v, o) => (((v.getUint8(o) | (v.getUint8(o + 1) << 8) | (v.getUint8(o + 2) << 16)) << 8) >> 8) / 8388608
        : (v, o) => (((v.getUint8(o + 2) | (v.getUint8(o + 1) << 8) | (v.getUint8(o) << 16)) << 8) >> 8) / 8388608;
    case 32:
      return format.float ? (v, o) => v.getFloat32(o, le) : (v, o) => v.getInt32(o, le) / 2147483648;
    case 64:
      return (v, o) => v.getFloat64(o, le);
  }
}

/** Raw PCM blocks, mixed straight to one channel. */
function createPcmDecoder(format: PcmFormat, channels: number, sampleRate: number): PacketDecoder {
  const bytesPerSample = format.bitsPerSample / 8;
  const frameBytes = bytesPerSample * channels;
  const gain = 1 / channels;
  const read = sampleReader(format);
  let carry = new Uint8Array(0);
  return {
    decode(data) {
      // Matroska blocks need not hold whole frames; carry the remainder over.
      let input = data;
      if (carry.length > 0) {
        input = new Uint8Array(carry.length + data.length);
        input.set(carry);
        input.set(data, carry.length);
      }
      const frames = Math.floor(input.length / frameBytes);
      carry = input.slice(frames * frameBytes);
      if (frames === 0) return null;
      const mono = new Float32Array(frames);
      const view = new DataView(input.buffer, input.byteOffset, frames * frameBytes);
      if (channels === 1) {
        for (let i = 0, offset = 0; i < frames; i++, offset += bytesPerSample) mono[i] = read(view, offset);
      } else {
        let offset = 0;
        for (let i = 0; i < frames; i++) {
          let sum = 0;
          for (let c = 0; c < channels; c++, offset += bytesPerSample) sum += read(view, offset);
          mono[i] = sum * gain;
        }
      }
      return { sampleRate, channels: [mono] };
    },
    flush: () => null,
    free: () => {},
    errors: 0,
  };
}
