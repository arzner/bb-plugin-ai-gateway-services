// WebM / Matroska audio demuxer.
//
// MediaRecorder streams its output, so Chrome, Edge and Android write the
// Segment and every Cluster with an "unknown" size, no Duration and no Cues.
// The parser therefore walks elements flatly: Segment and Cluster are entered
// rather than skipped, so their size is never needed, and the IDs of their
// children never collide with top-level IDs.

import { parseMp3Header } from "@ts-audio/mp3";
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
  type Packet,
  type PacketStep,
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
  DiscardPadding: 0x75a2,
} as const;

/** More tracks than any recording has; a file with more is not a voice note. */
const MAX_TRACK_ENTRIES = 64;
/** Report progress to the consumer after stepping over this many elements. */
const PROGRESS_INTERVAL = 256;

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

/** A signed EBML integer of 1 to 8 bytes (exact up to 2^53 in magnitude). */
function readInt(bytes: Uint8Array, start: number, size: number): number {
  if (size < 1 || size > 8) return 0;
  const value = readUint(bytes, start, size);
  return bytes[start]! & 0x80 ? value - 2 ** (8 * size) : value;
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

/** Splits a Block / SimpleBlock of the given track into its frames; null for other tracks or a malformed block. */
function readBlock(
  bytes: Uint8Array,
  start: number,
  end: number,
  trackNumber: number,
): { relativeTime: number; frames: Uint8Array[] } | null {
  const track = readVint(bytes, start, false);
  if (!track || track.value !== trackNumber || start + track.length + 3 > end) return null;
  let pos = start + track.length;
  const raw = (bytes[pos]! << 8) | bytes[pos + 1]!;
  const relativeTime = raw >= 0x8000 ? raw - 0x10000 : raw;
  const flags = bytes[pos + 2]!;
  pos += 3;
  const lacing = (flags >> 1) & 3;
  if (lacing === 0) return { relativeTime, frames: [bytes.subarray(pos, end)] };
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
  return { relativeTime, frames };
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

/** Track entries and the timecode scale, read up to the first Cluster after the Tracks element. */
function readHeaders(bytes: Uint8Array): { timecodeScale: number; tracks: TrackEntry[] } {
  let timecodeScale = 1_000_000;
  let tracks: TrackEntry[] | null = null;
  let pos = 0;
  while (pos < bytes.length) {
    const header = readElementHeader(bytes, pos);
    if (!header) break;
    const { id, size, dataStart } = header;
    if (id === ID.Segment || id === ID.Cluster) {
      if (id === ID.Cluster && tracks) break;
      pos = dataStart;
      continue;
    }
    if (size < 0) break;
    const dataEnd = dataStart + size;
    if (dataEnd > bytes.length) break;
    if (id === ID.Info) {
      forEachChild(bytes, dataStart, dataEnd, (cid, s, e) => {
        if (cid === ID.TimecodeScale) timecodeScale = readUint(bytes, s, e - s) || 1_000_000;
      });
    } else if (id === ID.Tracks && !tracks) {
      const found: TrackEntry[] = [];
      forEachChild(bytes, dataStart, dataEnd, (cid, s, e) => {
        if (cid !== ID.TrackEntry) return;
        if (found.length >= MAX_TRACK_ENTRIES) throw corrupt("The WebM file declares too many tracks.");
        found.push(readTrackEntry(bytes, s, e));
      });
      tracks = found;
    }
    pos = dataEnd;
  }
  return { timecodeScale, tracks: tracks ?? [] };
}

/** Reads the first decodable audio track of a WebM / Matroska file. */
export function demuxWebm(bytes: Uint8Array): DemuxedTrack {
  const first = readElementHeader(bytes, 0);
  if (!first || first.id !== ID.EBML) {
    throw new AudioDecodeError("unsupported_format", "The recording is not a WebM file.");
  }
  const { timecodeScale, tracks } = readHeaders(bytes);
  const audio = tracks.filter((t) => t.type === TRACK_TYPE_AUDIO || (t.type === 0 && t.codecId.startsWith("A_")));
  if (audio.length === 0) throw corrupt("The WebM file has no audio track.");
  const entry = audio.find((t) => codecOf(t.codecId) !== null);
  if (!entry) throw unsupportedCodec(`The WebM audio codec ${audio[0]?.codecId || "(none)"} is not supported.`);
  if (entry.encoded) throw unsupportedCodec("Compressed or encrypted WebM tracks are not supported.");
  const codec = codecOf(entry.codecId) as AudioCodec;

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

  const frameSeconds = frameDuration(codec, sampleRate, channels, pcm, codecPrivate);
  const secondsPerTick = timecodeScale / 1e9;
  const trackNumber = entry.number;
  return {
    container: "webm",
    codec,
    sampleRate,
    channels,
    codecPrivate,
    opus,
    pcm,
    packets: () => blockPackets(bytes, trackNumber, secondsPerTick, frameSeconds),
    trimStartSeconds,
    leadSeconds: 0,
    headerDurationSeconds: null,
  };
}

/** Seconds one frame decodes to, from its bytes; null for Vorbis, whose frames say so only once decoded. */
function frameDuration(
  codec: AudioCodec,
  sampleRate: number,
  channels: number,
  pcm: PcmFormat | undefined,
  codecPrivate: Uint8Array | undefined,
): (frame: Uint8Array) => number | null {
  switch (codec) {
    case "opus":
      return (frame) => opusPacketSamples(frame) / 48000;
    case "pcm": {
      const frameBytes = pcmFrameBytes(pcm as PcmFormat, channels);
      return (frame) => frame.length / frameBytes / sampleRate;
    }
    case "aac": {
      const seconds = aacFrameSeconds(codecPrivate) ?? 1024 / sampleRate;
      return () => seconds;
    }
    case "mp3":
      return (frame) => {
        const header = parseMp3Header(frame, 0);
        return header ? header.samples / header.sampleRate : 1152 / sampleRate;
      };
    case "vorbis":
      return () => null;
  }
}

/**
 * The selected track's frames, walking the file flatly. Laced frames get
 * their block's time plus the frames before them; DiscardPadding goes on the
 * first (negative) or last (positive) frame of its block. Vorbis frames only
 * learn their length from the next block's time, so a block is held back
 * until then.
 */
function* blockPackets(
  bytes: Uint8Array,
  trackNumber: number,
  secondsPerTick: number,
  frameSeconds: (frame: Uint8Array) => number | null,
): Generator<PacketStep, void, undefined> {
  let held: Packet[] = [];
  let heldTime = 0;
  let spacing = 0;
  let blocks = 0;
  let firstTime: number | null = null;

  function* emit(frames: Uint8Array[], blockTime: number, discardPaddingNs: number): Generator<PacketStep, void, undefined> {
    const packets: Packet[] = [];
    let time: number | null = blockTime;
    for (const data of frames) {
      const seconds = frameSeconds(data);
      packets.push({ data, time, seconds });
      time = time !== null && seconds !== null ? time + seconds : null;
    }
    if (discardPaddingNs > 0) packets[packets.length - 1]!.discardEndSeconds = discardPaddingNs / 1e9;
    else if (discardPaddingNs < 0) packets[0]!.discardStartSeconds = -discardPaddingNs / 1e9;
    if (packets[0]!.seconds !== null) {
      yield* packets;
      return;
    }
    // Vorbis: release the previous block now that its length is known.
    if (held.length > 0) {
      const length = Math.max(0, blockTime - heldTime);
      held[held.length - 1]!.seconds = length;
      yield* held;
    }
    firstTime ??= blockTime;
    blocks++;
    spacing = blocks > 1 ? (blockTime - firstTime) / (blocks - 1) : 0;
    held = packets.map((p) => ({ ...p, time: null, seconds: 0 }));
    held[0]!.time = blockTime;
    heldTime = blockTime;
  }

  let pos = 0;
  let clusterTime = 0;
  let steps = 0;
  while (pos < bytes.length) {
    const header = readElementHeader(bytes, pos);
    if (!header) break;
    const { id, size, dataStart } = header;
    if (id === ID.Segment || id === ID.Cluster) {
      if (id === ID.Cluster) clusterTime = 0;
      pos = dataStart;
      continue;
    }
    if (size < 0) break; // an unknown-size element we cannot step over
    const dataEnd = dataStart + size;
    if (dataEnd > bytes.length) break; // truncated recording: keep what came before
    if (id === ID.Timecode) {
      clusterTime = readUint(bytes, dataStart, size);
    } else if (id === ID.SimpleBlock) {
      const block = readBlock(bytes, dataStart, dataEnd, trackNumber);
      if (block) yield* emit(block.frames, (clusterTime + block.relativeTime) * secondsPerTick, 0);
    } else if (id === ID.BlockGroup) {
      let block: ReturnType<typeof readBlock> = null;
      let discardPadding = 0;
      forEachChild(bytes, dataStart, dataEnd, (cid, s, e) => {
        if (cid === ID.Block) block = readBlock(bytes, s, e, trackNumber);
        else if (cid === ID.DiscardPadding) discardPadding = readInt(bytes, s, e - s);
      });
      const found = block as ReturnType<typeof readBlock>;
      if (found) yield* emit(found.frames, (clusterTime + found.relativeTime) * secondsPerTick, discardPadding);
    }
    pos = dataEnd;
    if (++steps % PROGRESS_INTERVAL === 0) yield null;
  }
  if (held.length > 0) {
    held[held.length - 1]!.seconds = spacing;
    yield* held;
  }
}
