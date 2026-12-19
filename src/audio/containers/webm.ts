// WebM / Matroska audio demuxer.
//
// MediaRecorder streams its output, so Chrome, Edge and Android write the
// Segment and every Cluster with an "unknown" size, no Duration and no Cues.
// The parser therefore walks elements flatly: Segment and Cluster are entered
// rather than skipped, so their size is never needed, and the IDs of their
// children never collide with top-level IDs.

import { ascii } from "../bytes";
import { AudioDecodeError, corrupt, unsupportedCodec } from "../errors";
import {
  AAC_SAMPLE_RATES,
  aacFrameSeconds,
  defaultOpusConfig,
  opusPacketSamples,
  parseOpusHead,
  pcmFrameBytes,
  type AudioCodec,
  type DemuxedTrack,
  type OpusConfig,
  type PcmFormat,
} from "../track";

const ID = {
  EBML: 0x1a45dfa3,
  DocType: 0x4282,
  Segment: 0x18538067,
  Info: 0x1549a966,
  TimecodeScale: 0x2ad7b1,
  Duration: 0x4489,
  Tracks: 0x1654ae6b,
  TrackEntry: 0xae,
  TrackNumber: 0xd7,
  TrackType: 0x83,
  CodecID: 0x86,
  CodecPrivate: 0x63a2,
  CodecDelay: 0x56aa,
  ContentEncodings: 0x6d80,
  Audio: 0xe1,
  SamplingFrequency: 0xb5,
  OutputSamplingFrequency: 0x78b5,
  Channels: 0x9f,
  BitDepth: 0x6264,
  Cluster: 0x1f43b675,
  Timecode: 0xe7,
  SimpleBlock: 0xa3,
  BlockGroup: 0xa0,
  Block: 0xa1,
} as const;

const TRACK_TYPE_AUDIO = 2;

interface ElementHeader {
  id: number;
  /** -1 for an unknown size. */
  size: number;
  dataStart: number;
}

function readVint(bytes: Uint8Array, pos: number, keepMarker: boolean): { value: number; length: number; allOnes: boolean } | null {
  const first = bytes[pos];
  if (first === undefined || first === 0) return null;
  let length = 1;
  let mask = 0x80;
  while ((first & mask) === 0) {
    mask >>= 1;
    length++;
  }
  if (pos + length > bytes.length) return null;
  let value = keepMarker ? first : first & (mask - 1);
  let allOnes = (first & (mask - 1)) === mask - 1;
  for (let i = 1; i < length; i++) {
    value = value * 256 + bytes[pos + i]!;
    if (bytes[pos + i] !== 0xff) allOnes = false;
  }
  return { value, length, allOnes };
}

function readElementHeader(bytes: Uint8Array, pos: number): ElementHeader | null {
  const id = readVint(bytes, pos, true);
  if (!id || id.length > 4) return null;
  const size = readVint(bytes, pos + id.length, false);
  if (!size) return null;
  return {
    id: id.value,
    size: size.allOnes ? -1 : size.value,
    dataStart: pos + id.length + size.length,
  };
}

function readUint(bytes: Uint8Array, start: number, size: number): number {
  let value = 0;
  for (let i = 0; i < size; i++) value = value * 256 + bytes[start + i]!;
  return value;
}

function readFloat(bytes: Uint8Array, start: number, size: number): number {
  const view = new DataView(bytes.buffer, bytes.byteOffset + start, size);
  if (size === 4) return view.getFloat32(0);
  if (size === 8) return view.getFloat64(0);
  return 0;
}

/** Calls `visit` for each child of a master element whose size is known. */
function forEachChild(
  bytes: Uint8Array,
  start: number,
  end: number,
  visit: (id: number, dataStart: number, dataEnd: number) => void,
): void {
  let pos = start;
  while (pos < end) {
    const header = readElementHeader(bytes, pos);
    if (!header || header.size < 0) return;
    const dataEnd = header.dataStart + header.size;
    if (dataEnd > end) return;
    visit(header.id, header.dataStart, dataEnd);
    pos = dataEnd;
  }
}

interface TrackEntry {
  number: number;
  type: number;
  codecId: string;
  codecPrivate?: Uint8Array;
  codecDelayNs: number;
  sampleRate: number;
  channels: number;
  bitDepth: number;
  encoded: boolean;
}

function readTrackEntry(bytes: Uint8Array, start: number, end: number): TrackEntry {
  const entry: TrackEntry = {
    number: 0,
    type: 0,
    codecId: "",
    codecDelayNs: 0,
    sampleRate: 8000,
    channels: 1,
    bitDepth: 0,
    encoded: false,
  };
  forEachChild(bytes, start, end, (id, s, e) => {
    switch (id) {
      case ID.TrackNumber:
        entry.number = readUint(bytes, s, e - s);
        break;
      case ID.TrackType:
        entry.type = readUint(bytes, s, e - s);
        break;
      case ID.CodecID:
        entry.codecId = ascii(bytes, s, e - s).replace(/\0+$/, "");
        break;
      case ID.CodecPrivate:
        entry.codecPrivate = bytes.subarray(s, e);
        break;
      case ID.CodecDelay:
        entry.codecDelayNs = readUint(bytes, s, e - s);
        break;
      case ID.ContentEncodings:
        entry.encoded = true;
        break;
      case ID.Audio:
        forEachChild(bytes, s, e, (aid, as, ae) => {
          if (aid === ID.SamplingFrequency) entry.sampleRate = readFloat(bytes, as, ae - as);
          else if (aid === ID.Channels) entry.channels = readUint(bytes, as, ae - as);
          else if (aid === ID.BitDepth) entry.bitDepth = readUint(bytes, as, ae - as);
        });
        break;
    }
  });
  return entry;
}

interface BlockList {
  frames: Uint8Array[];
  /** Block timestamps in TimecodeScale units, one per frame (laced frames share their block's). */
  times: number[];
}

/** Splits a Block / SimpleBlock body into its frames. Returns null when it is malformed. */
function readBlock(
  bytes: Uint8Array,
  start: number,
  end: number,
): { track: number; relativeTime: number; frames: Uint8Array[] } | null {
  const track = readVint(bytes, start, false);
  if (!track || start + track.length + 3 > end) return null;
  let pos = start + track.length;
  const raw = (bytes[pos]! << 8) | bytes[pos + 1]!;
  const relativeTime = raw >= 0x8000 ? raw - 0x10000 : raw;
  const flags = bytes[pos + 2]!;
  pos += 3;
  const lacing = (flags >> 1) & 3;
  if (lacing === 0) return { track: track.value, relativeTime, frames: [bytes.subarray(pos, end)] };
  if (pos >= end) return null;
  const count = bytes[pos++]! + 1;
  const sizes: number[] = [];
  if (lacing === 1) {
    // Xiph lacing
    for (let i = 0; i < count - 1; i++) {
      let size = 0;
      let byte: number;
      do {
        if (pos >= end) return null;
        byte = bytes[pos++]!;
        size += byte;
      } while (byte === 255);
      sizes.push(size);
    }
  } else if (lacing === 3) {
    // EBML lacing: first size, then signed differences
    const first = readVint(bytes, pos, false);
    if (!first) return null;
    pos += first.length;
    sizes.push(first.value);
    for (let i = 1; i < count - 1; i++) {
      const delta = readVint(bytes, pos, false);
      if (!delta) return null;
      pos += delta.length;
      const bias = 2 ** (7 * delta.length - 1) - 1;
      sizes.push(sizes[i - 1]! + delta.value - bias);
    }
  } else {
    // Fixed-size lacing
    const each = Math.floor((end - pos) / count);
    for (let i = 0; i < count - 1; i++) sizes.push(each);
  }
  const frames: Uint8Array[] = [];
  for (const size of sizes) {
    if (size < 0 || pos + size > end) return null;
    frames.push(bytes.subarray(pos, pos + size));
    pos += size;
  }
  if (pos > end) return null;
  frames.push(bytes.subarray(pos, end));
  return { track: track.value, relativeTime, frames };
}

function pcmFormatFor(entry: TrackEntry): PcmFormat {
  const bits = entry.bitDepth;
  if (entry.codecId === "A_PCM/FLOAT/IEEE") {
    if (bits !== 32 && bits !== 64) throw unsupportedCodec(`${bits}-bit float PCM is not supported.`);
    return { bitsPerSample: bits, float: true, littleEndian: true, unsigned8: false };
  }
  if (![8, 16, 24, 32].includes(bits)) throw unsupportedCodec(`${bits}-bit PCM is not supported.`);
  return {
    bitsPerSample: bits as PcmFormat["bitsPerSample"],
    float: false,
    littleEndian: entry.codecId === "A_PCM/INT/LIT",
    unsigned8: true,
  };
}

/** Legacy `A_AAC/MPEG4/LC` style tracks carry no AudioSpecificConfig; build an AAC-LC one. */
function syntheticAudioSpecificConfig(sampleRate: number, channels: number): Uint8Array {
  const index = AAC_SAMPLE_RATES.indexOf(Math.round(sampleRate));
  if (index < 0) throw unsupportedCodec(`AAC at ${sampleRate} Hz is not supported.`);
  const objectType = 2;
  return Uint8Array.of((objectType << 3) | (index >> 1), ((index & 1) << 7) | (channels << 3));
}

function codecOf(codecId: string): AudioCodec | null {
  if (codecId === "A_OPUS") return "opus";
  if (codecId === "A_VORBIS") return "vorbis";
  if (codecId === "A_AAC" || codecId.startsWith("A_AAC/")) return "aac";
  if (codecId === "A_MPEG/L3") return "mp3";
  if (codecId === "A_PCM/INT/LIT" || codecId === "A_PCM/INT/BIG" || codecId === "A_PCM/FLOAT/IEEE") return "pcm";
  return null;
}

/** Reads the first decodable audio track of a WebM / Matroska file. */
export function demuxWebm(bytes: Uint8Array): DemuxedTrack {
  const first = readElementHeader(bytes, 0);
  if (!first || first.id !== ID.EBML) {
    throw new AudioDecodeError("unsupported_format", "The recording is not a WebM file.");
  }

  let timecodeScale = 1_000_000;
  let infoDuration = 0;
  let tracks: TrackEntry[] | null = null;
  let clusterTime = 0;
  const blocks = new Map<number, BlockList>();

  const addBlock = (start: number, end: number) => {
    const block = readBlock(bytes, start, end);
    if (!block) return;
    let list = blocks.get(block.track);
    if (!list) {
      list = { frames: [], times: [] };
      blocks.set(block.track, list);
    }
    const time = clusterTime + block.relativeTime;
    for (const frame of block.frames) {
      list.frames.push(frame);
      list.times.push(time);
    }
  };

  let pos = 0;
  while (pos < bytes.length) {
    const header = readElementHeader(bytes, pos);
    if (!header) break;
    const { id, size, dataStart } = header;
    if (id === ID.Segment || id === ID.Cluster) {
      // Enter: the children follow, whatever the declared size.
      if (id === ID.Cluster) clusterTime = 0;
      pos = dataStart;
      continue;
    }
    if (size < 0) break; // an unknown-size element we cannot step over
    const dataEnd = dataStart + size;
    if (dataEnd > bytes.length) break; // truncated recording: keep what came before
    switch (id) {
      case ID.Info:
        forEachChild(bytes, dataStart, dataEnd, (cid, s, e) => {
          if (cid === ID.TimecodeScale) timecodeScale = readUint(bytes, s, e - s) || 1_000_000;
          else if (cid === ID.Duration) infoDuration = readFloat(bytes, s, e - s);
        });
        break;
      case ID.Tracks:
        if (!tracks) {
          const found: TrackEntry[] = [];
          forEachChild(bytes, dataStart, dataEnd, (cid, s, e) => {
            if (cid === ID.TrackEntry) found.push(readTrackEntry(bytes, s, e));
          });
          tracks = found;
        }
        break;
      case ID.Timecode:
        clusterTime = readUint(bytes, dataStart, size);
        break;
      case ID.SimpleBlock:
        addBlock(dataStart, dataEnd);
        break;
      case ID.BlockGroup:
        forEachChild(bytes, dataStart, dataEnd, (cid, s, e) => {
          if (cid === ID.Block) addBlock(s, e);
        });
        break;
    }
    pos = dataEnd;
  }

  const trackList: TrackEntry[] = tracks ?? [];
  const audio = trackList.filter((t) => t.type === TRACK_TYPE_AUDIO || (t.type === 0 && t.codecId.startsWith("A_")));
  if (audio.length === 0) throw corrupt("The WebM file has no audio track.");
  const entry = audio.find((t) => codecOf(t.codecId) !== null);
  if (!entry) throw unsupportedCodec(`The WebM audio codec ${audio[0]?.codecId || "(none)"} is not supported.`);
  if (entry.encoded) throw unsupportedCodec("Compressed or encrypted WebM tracks are not supported.");
  const codec = codecOf(entry.codecId) as AudioCodec;
  const list = blocks.get(entry.number) ?? { frames: [], times: [] };

  let opus: OpusConfig | undefined;
  let pcm: PcmFormat | undefined;
  let codecPrivate = entry.codecPrivate;
  let sampleRate = entry.sampleRate;
  let channels = entry.channels;
  let trimStartSeconds = 0;
  if (codec === "opus") {
    const preSkipFromDelay = Math.round((entry.codecDelayNs / 1e9) * 48000);
    opus = (codecPrivate && parseOpusHead(codecPrivate)) || defaultOpusConfig(channels, preSkipFromDelay);
    sampleRate = 48000;
    channels = opus.channels;
    trimStartSeconds = opus.preSkip / 48000;
  } else if (codec === "pcm") {
    pcm = pcmFormatFor(entry);
  } else if (codec === "aac" && !codecPrivate?.length) {
    codecPrivate = syntheticAudioSpecificConfig(sampleRate, channels);
  } else if (codec === "vorbis" && !codecPrivate?.length) {
    throw corrupt("The WebM Vorbis track has no codec headers.");
  }

  const track: DemuxedTrack = {
    container: "webm",
    codec,
    sampleRate,
    channels,
    codecPrivate,
    opus,
    pcm,
    packets: list.frames,
    trimStartSeconds,
    durationSeconds: null,
  };
  track.durationSeconds = webmDuration(track, list, timecodeScale, infoDuration);
  return track;
}

function webmDuration(track: DemuxedTrack, list: BlockList, timecodeScale: number, infoDuration: number): number | null {
  const fromPackets = summedPacketSeconds(track);
  if (fromPackets !== null) return Math.max(0, fromPackets - track.trimStartSeconds);
  if (infoDuration > 0) return Math.max(0, (infoDuration * timecodeScale) / 1e9 - track.trimStartSeconds);
  const n = list.times.length;
  if (n === 0) return 0;
  // Vorbis: block timestamps, plus the average spacing for the last block.
  const span = ((list.times[n - 1]! - list.times[0]!) * timecodeScale) / 1e9;
  return n > 1 ? span + span / (n - 1) : null;
}

/** Duration from packet sizes or headers where the codec allows it without decoding. */
function summedPacketSeconds(track: DemuxedTrack): number | null {
  switch (track.codec) {
    case "opus": {
      let samples = 0;
      for (const packet of track.packets) samples += opusPacketSamples(packet);
      return samples / 48000;
    }
    case "pcm": {
      const frameBytes = pcmFrameBytes(track.pcm as PcmFormat, track.channels);
      let bytes = 0;
      for (const packet of track.packets) bytes += packet.length;
      return Math.floor(bytes / frameBytes) / track.sampleRate;
    }
    case "aac": {
      const frame = aacFrameSeconds(track.codecPrivate);
      return frame === null ? null : track.packets.length * frame;
    }
    default:
      return null;
  }
}
