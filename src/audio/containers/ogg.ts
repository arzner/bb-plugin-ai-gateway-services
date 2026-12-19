// Ogg demuxer for Opus (RFC 7845) and Vorbis streams.

import { concatBytes, i64le, startsWith, u32le, xiphLace } from "../bytes";
import { AudioDecodeError, corrupt, unsupportedCodec } from "../errors";
import { opusPacketSamples, parseOpusHead, type DemuxedTrack, type OpusConfig } from "../track";

const HEADER_CONTINUED = 0x01;
const HEADER_BOS = 0x02;
const PAGE_HEADER_BYTES = 27;

interface LogicalStream {
  codec: "opus" | "vorbis" | "other" | "unknown";
  packets: Uint8Array[];
  /** Pieces of a packet that continues on the next page. */
  pending: Uint8Array[];
  lastGranule: number;
}

const CRC_TABLE = (() => {
  const table = new Uint32Array(256);
  for (let i = 0; i < 256; i++) {
    let r = i << 24;
    for (let k = 0; k < 8; k++) r = r & 0x80000000 ? (r << 1) ^ 0x04c11db7 : r << 1;
    table[i] = r >>> 0;
  }
  return table;
})();

/** Ogg's CRC-32 (polynomial 0x04C11DB7, no reflection) over a page with its CRC field taken as zero. */
function pageCrcMatches(bytes: Uint8Array, start: number, end: number): boolean {
  let crc = 0;
  for (let i = start; i < end; i++) {
    const byte = i >= start + 22 && i < start + 26 ? 0 : bytes[i]!;
    crc = ((crc << 8) ^ CRC_TABLE[((crc >>> 24) ^ byte) & 255]!) >>> 0;
  }
  return crc === u32le(bytes, start + 22);
}

function findNextPage(bytes: Uint8Array, from: number): number {
  for (let pos = from; pos + 4 <= bytes.length; pos++) {
    if (bytes[pos] === 0x4f && bytes[pos + 1] === 0x67 && bytes[pos + 2] === 0x67 && bytes[pos + 3] === 0x53) {
      return pos;
    }
  }
  return -1;
}

/** Reads the first Opus or Vorbis stream of an Ogg file. */
export function demuxOgg(bytes: Uint8Array): DemuxedTrack {
  if (!startsWith(bytes, 0, "OggS")) {
    throw new AudioDecodeError("unsupported_format", "The recording is not an Ogg file.");
  }
  const streams = new Map<number, LogicalStream>();
  let selected: number | null = null;

  let pos = 0;
  while (pos + PAGE_HEADER_BYTES <= bytes.length) {
    if (!startsWith(bytes, pos, "OggS") || bytes[pos + 4] !== 0) {
      const next = findNextPage(bytes, pos + 1);
      if (next < 0) break;
      pos = next;
      continue;
    }
    const headerType = bytes[pos + 5]!;
    const granule = i64le(bytes, pos + 6);
    const serial = u32le(bytes, pos + 14);
    const segments = bytes[pos + 26]!;
    const bodyStart = pos + PAGE_HEADER_BYTES + segments;
    if (bodyStart > bytes.length) break;
    let bodyLength = 0;
    for (let i = 0; i < segments; i++) bodyLength += bytes[pos + PAGE_HEADER_BYTES + i]!;
    const truncated = bodyStart + bodyLength > bytes.length;
    if (!truncated && !pageCrcMatches(bytes, pos, bodyStart + bodyLength)) {
      // A damaged page: drop it, and any packet it was carrying on, then find the next page.
      for (const other of streams.values()) other.pending = [];
      const next = findNextPage(bytes, pos + 1);
      if (next < 0) break;
      pos = next;
      continue;
    }

    let stream = streams.get(serial);
    if (!stream) {
      if (!(headerType & HEADER_BOS)) {
        // A page of a stream whose first page we never saw.
        pos = bodyStart + bodyLength;
        continue;
      }
      stream = { codec: "unknown", packets: [], pending: [], lastGranule: -1 };
      streams.set(serial, stream);
    }

    if (!(headerType & HEADER_CONTINUED) && stream.pending.length > 0) {
      // The previous page promised a continuation that never came.
      stream.pending = [];
    }
    let packetStart = bodyStart;
    let packetLength = 0;
    let dropContinuation = (headerType & HEADER_CONTINUED) !== 0 && stream.pending.length === 0;
    for (let i = 0; i < segments; i++) {
      const lace = bytes[pos + PAGE_HEADER_BYTES + i]!;
      packetLength += lace;
      if (lace === 255) continue;
      const end = packetStart + packetLength;
      if (end > bytes.length) break;
      const piece = bytes.subarray(packetStart, end);
      if (dropContinuation) {
        dropContinuation = false;
      } else if (stream.pending.length > 0) {
        stream.pending.push(piece);
        stream.packets.push(concatBytes(stream.pending));
        stream.pending = [];
      } else {
        stream.packets.push(piece);
      }
      packetStart = end;
      packetLength = 0;
    }
    if (packetLength > 0 && !truncated && !dropContinuation) {
      stream.pending.push(bytes.subarray(packetStart, packetStart + packetLength));
    }

    if (stream.codec === "unknown" && stream.packets.length > 0) {
      const head = stream.packets[0]!;
      if (startsWith(head, 0, "OpusHead")) stream.codec = "opus";
      else if (head[0] === 1 && startsWith(head, 1, "vorbis")) stream.codec = "vorbis";
      else stream.codec = "other";
    }
    if (stream.codec === "other") stream.packets = [];
    if (selected === null && (stream.codec === "opus" || stream.codec === "vorbis")) selected = serial;
    if (granule >= 0 && !truncated) stream.lastGranule = granule;
    if (truncated) break;
    pos = bodyStart + bodyLength;
  }

  if (selected === null) {
    if (streams.size === 0) throw corrupt("The Ogg file has no complete pages.");
    throw unsupportedCodec("The Ogg file has no Opus or Vorbis audio stream.");
  }
  const stream = streams.get(selected) as LogicalStream;
  return stream.codec === "opus" ? opusTrack(stream) : vorbisTrack(stream);
}

function opusTrack(stream: LogicalStream): DemuxedTrack {
  const head = stream.packets[0]!;
  const opus: OpusConfig | null = parseOpusHead(head);
  if (!opus) throw corrupt("The Ogg Opus identification header is invalid.");
  let first = 1;
  if (stream.packets[1] && startsWith(stream.packets[1], 0, "OpusTags")) first = 2;
  const packets = stream.packets.slice(first);
  let samples = 0;
  for (const packet of packets) samples += opusPacketSamples(packet);
  const trimStartSeconds = opus.preSkip / 48000;
  const fromPackets = Math.max(0, samples / 48000 - trimStartSeconds);
  let exact = stream.lastGranule > opus.preSkip ? (stream.lastGranule - opus.preSkip) / 48000 : undefined;
  // A stream cut out of a longer one does not start at granule 0; then the end granule says nothing.
  if (exact !== undefined && Math.abs(exact - fromPackets) > 1) exact = undefined;
  return {
    container: "ogg",
    codec: "opus",
    sampleRate: 48000,
    channels: opus.channels,
    codecPrivate: head,
    opus,
    packets,
    trimStartSeconds,
    durationSeconds: exact ?? fromPackets,
    exactDurationSeconds: exact,
  };
}

function vorbisTrack(stream: LogicalStream): DemuxedTrack {
  const [identification, comment, setup] = stream.packets;
  if (!identification || !comment || !setup) throw corrupt("The Ogg Vorbis stream is missing its headers.");
  if (identification.length < 30 || setup[0] !== 5 || !startsWith(setup, 1, "vorbis")) {
    throw corrupt("The Ogg Vorbis headers are invalid.");
  }
  const channels = identification[11]!;
  const sampleRate = u32le(identification, 12);
  if (channels < 1 || sampleRate < 1) throw corrupt("The Ogg Vorbis identification header is invalid.");
  const exact = stream.lastGranule > 0 ? stream.lastGranule / sampleRate : undefined;
  return {
    container: "ogg",
    codec: "vorbis",
    sampleRate,
    channels,
    codecPrivate: xiphLace([identification, comment, setup]),
    packets: stream.packets.slice(3),
    trimStartSeconds: 0,
    durationSeconds: exact ?? null,
    exactDurationSeconds: exact,
  };
}
