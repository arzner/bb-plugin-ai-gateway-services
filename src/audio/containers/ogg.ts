// Ogg demuxer for Opus (RFC 7845) and Vorbis streams.
//
// A header-only pass over the pages finds the first Opus or Vorbis stream,
// refuses chained files (one logical stream after another: each link would
// need its own decoder state and trimming), and reads the final granule
// position. Packets are then assembled lazily, page by page, and a page whose
// CRC fails is dropped together with any packet it was carrying on.

import { concatBytes, i64le, startsWith, u32le, xiphLace } from "../bytes";
import { AudioDecodeError, corrupt, unsupportedCodec } from "../errors";
import { opusPacketSamples, parseOpusHead, type DemuxedTrack, type OpusConfig, type PacketStep } from "../track";

const HEADER_CONTINUED = 0x01;
const HEADER_BOS = 0x02;
const PAGE_HEADER_BYTES = 27;
const MAX_STREAMS = 64;
/** Report progress to the consumer after stepping over this many pages of other streams. */
const PROGRESS_INTERVAL = 64;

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

interface Page {
  start: number;
  headerType: number;
  granule: number;
  serial: number;
  segments: number;
  bodyStart: number;
  bodyEnd: number;
  /** The file ends inside the page body. */
  truncated: boolean;
}

/** Page headers in order, resynchronising on the capture pattern after junk; ends with a truncated page, if any. */
function* pages(bytes: Uint8Array): Generator<Page, void, undefined> {
  let pos = 0;
  while (pos + PAGE_HEADER_BYTES <= bytes.length) {
    if (!startsWith(bytes, pos, "OggS") || bytes[pos + 4] !== 0) {
      const next = findNextPage(bytes, pos + 1);
      if (next < 0) return;
      pos = next;
      continue;
    }
    const segments = bytes[pos + 26]!;
    const bodyStart = pos + PAGE_HEADER_BYTES + segments;
    if (bodyStart > bytes.length) return;
    let bodyLength = 0;
    for (let i = 0; i < segments; i++) bodyLength += bytes[pos + PAGE_HEADER_BYTES + i]!;
    const truncated = bodyStart + bodyLength > bytes.length;
    yield {
      start: pos,
      headerType: bytes[pos + 5]!,
      granule: i64le(bytes, pos + 6),
      serial: u32le(bytes, pos + 14),
      segments,
      bodyStart,
      bodyEnd: Math.min(bytes.length, bodyStart + bodyLength),
      truncated,
    };
    if (truncated) return;
    pos = bodyStart + bodyLength;
  }
}

type StreamCodec = "opus" | "vorbis" | "other";

/** A complete packet of the selected stream, and the granule of its page when it is the last packet to end there. */
interface OggPacket {
  data: Uint8Array;
  granule: number | null;
  /** The page it ends on states a granule position. */
  granuleKnown: boolean;
}

/** Packets of one logical stream, assembled across pages; null after pages it stepped over. */
function* assemble(bytes: Uint8Array, serial: number): Generator<OggPacket | null, void, undefined> {
  let pending: Uint8Array[] = [];
  let skipped = 0;
  for (const page of pages(bytes)) {
    if (page.serial !== serial) {
      if (++skipped % PROGRESS_INTERVAL === 0) yield null;
      continue;
    }
    if (!page.truncated && !pageCrcMatches(bytes, page.start, page.bodyEnd)) {
      pending = [];
      yield null;
      continue;
    }
    const continued = (page.headerType & HEADER_CONTINUED) !== 0;
    if (!continued) pending = []; // a continuation was promised and never came
    let dropContinuation = continued && pending.length === 0;
    const completed: Uint8Array[] = [];
    let packetStart = page.bodyStart;
    let packetLength = 0;
    for (let i = 0; i < page.segments; i++) {
      const lace = bytes[page.start + PAGE_HEADER_BYTES + i]!;
      packetLength += lace;
      if (lace === 255) continue;
      const end = packetStart + packetLength;
      if (end > bytes.length) break;
      const piece = bytes.subarray(packetStart, end);
      if (dropContinuation) dropContinuation = false;
      else if (pending.length > 0) {
        pending.push(piece);
        completed.push(concatBytes(pending));
        pending = [];
      } else completed.push(piece);
      packetStart = end;
      packetLength = 0;
    }
    if (packetLength > 0 && !page.truncated && !dropContinuation) {
      pending.push(bytes.subarray(packetStart, packetStart + packetLength));
    }
    for (let i = 0; i < completed.length; i++) {
      const last = i === completed.length - 1;
      const known = page.granule >= 0 && !page.truncated;
      yield { data: completed[i]!, granule: last && known ? page.granule : null, granuleKnown: known };
    }
    if (page.truncated) return;
  }
}

/** Reads the first Opus or Vorbis stream of an Ogg file. */
export function demuxOgg(bytes: Uint8Array): DemuxedTrack {
  if (!startsWith(bytes, 0, "OggS")) {
    throw new AudioDecodeError("unsupported_format", "The recording is not an Ogg file.");
  }
  const streams = new Map<number, StreamCodec>();
  let selected: number | null = null;
  let sawDataPage = false;
  let lastGranulePage: Page | null = null;
  for (const page of pages(bytes)) {
    if (page.headerType & HEADER_BOS) {
      if (sawDataPage) {
        throw new AudioDecodeError("unsupported_format", "Chained Ogg files (several recordings in a row) are not supported.");
      }
      if (streams.size >= MAX_STREAMS) throw corrupt("The Ogg file has too many streams.");
      const codec: StreamCodec = startsWith(bytes, page.bodyStart, "OpusHead")
        ? "opus"
        : bytes[page.bodyStart] === 1 && startsWith(bytes, page.bodyStart + 1, "vorbis")
          ? "vorbis"
          : "other";
      streams.set(page.serial, codec);
      if (selected === null && codec !== "other") selected = page.serial;
    } else {
      sawDataPage = true;
    }
    if (page.serial === selected && page.granule >= 0 && !page.truncated) lastGranulePage = page;
  }
  if (selected === null) {
    if (streams.size === 0) throw corrupt("The Ogg file has no complete pages.");
    throw unsupportedCodec("The Ogg file has no Opus or Vorbis audio stream.");
  }
  const lastGranule =
    lastGranulePage && pageCrcMatches(bytes, lastGranulePage.start, lastGranulePage.bodyEnd) ? lastGranulePage.granule : -1;
  const serial = selected;
  return streams.get(serial) === "opus" ? opusTrack(bytes, serial, lastGranule) : vorbisTrack(bytes, serial, lastGranule);
}

/** The first `count` packets of a stream (its headers). */
function headerPackets(bytes: Uint8Array, serial: number, count: number): Uint8Array[] {
  const headers: Uint8Array[] = [];
  for (const packet of assemble(bytes, serial)) {
    if (packet) headers.push(packet.data);
    if (headers.length === count) break;
  }
  return headers;
}

function opusTrack(bytes: Uint8Array, serial: number, lastGranule: number): DemuxedTrack {
  const [head, tags] = headerPackets(bytes, serial, 2);
  const opus: OpusConfig | null = head ? parseOpusHead(head) : null;
  if (!head || !opus) throw corrupt("The Ogg Opus identification header is invalid.");
  const skip = tags && startsWith(tags, 0, "OpusTags") ? 2 : 1;
  return {
    container: "ogg",
    codec: "opus",
    sampleRate: 48000,
    channels: opus.channels,
    codecPrivate: head,
    opus,
    *packets() {
      let index = 0;
      for (const packet of assemble(bytes, serial)) {
        if (packet === null) yield null;
        else if (index++ >= skip) yield { data: packet.data, time: null, seconds: opusPacketSamples(packet.data) / 48000 };
      }
    },
    trimStartSeconds: opus.preSkip / 48000,
    leadSeconds: 0,
    headerDurationSeconds: null,
    exactDurationSeconds: lastGranule > opus.preSkip ? (lastGranule - opus.preSkip) / 48000 : undefined,
    exactIsPadding: true,
  };
}

function vorbisTrack(bytes: Uint8Array, serial: number, lastGranule: number): DemuxedTrack {
  const [identification, comment, setup] = headerPackets(bytes, serial, 3);
  if (!identification || !comment || !setup) throw corrupt("The Ogg Vorbis stream is missing its headers.");
  if (identification.length < 30 || setup[0] !== 5 || !startsWith(setup, 1, "vorbis")) {
    throw corrupt("The Ogg Vorbis headers are invalid.");
  }
  const channels = identification[11]!;
  const sampleRate = u32le(identification, 12);
  if (channels < 1 || sampleRate < 1) throw corrupt("The Ogg Vorbis identification header is invalid.");
  return {
    container: "ogg",
    codec: "vorbis",
    sampleRate,
    channels,
    codecPrivate: xiphLace([identification, comment, setup]),
    *packets() {
      // A page's granule position counts the samples of the packets ending on it;
      // the last of them carries the page's samples.
      let index = 0;
      let previousGranule = 0;
      for (const packet of assemble(bytes, serial)) {
        if (packet === null) {
          yield null;
          continue;
        }
        if (index++ < 3) continue;
        // Without a granule on its page a packet's length is unknown until decoded.
        let seconds: number | null = packet.granuleKnown ? 0 : null;
        if (packet.granule !== null) {
          seconds = Math.max(0, packet.granule - previousGranule) / sampleRate;
          previousGranule = packet.granule;
        }
        yield { data: packet.data, time: null, seconds };
      }
    },
    trimStartSeconds: 0,
    leadSeconds: 0,
    headerDurationSeconds: null,
    exactDurationSeconds: lastGranule > 0 ? lastGranule / sampleRate : undefined,
    exactIsPadding: true,
  };
}
