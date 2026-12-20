// Ogg demuxer for Opus streams (RFC 7845).
//
// A header-only pass over the pages finds the first Opus stream and refuses
// chained files (one logical stream after another: each link would need its
// own decoder state and trimming). Packets are then assembled lazily, page by
// page, and a page whose CRC fails is dropped together with any packet it was
// carrying on. Vorbis is not decoded: no browser records it.

import { concatBytes, i64le, startsWith, u32le } from "../bytes";
import { AudioDecodeError, corrupt, unsupportedCodec } from "../errors";
import { opusPacketSamples, parseOpusHead, type DemuxedTrack, type OpusConfig, type PacketStep } from "../track";

const HEADER_CONTINUED = 0x01;
const HEADER_BOS = 0x02;
const HEADER_EOS = 0x04;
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

/** The packets of the selected stream that end on one page, with the page's granule position. */
interface OggPage {
  packets: Uint8Array[];
  granule: number | null;
  /** The stream's last page (end-of-stream flag). */
  eos: boolean;
}

/** Pages of one logical stream with the packets completed on each, assembled across pages; null after pages it stepped over. */
function* assemble(bytes: Uint8Array, serial: number): Generator<OggPage | null, void, undefined> {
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
    if (completed.length > 0) {
      const known = page.granule >= 0 && !page.truncated;
      yield { packets: completed, granule: known ? page.granule : null, eos: (page.headerType & HEADER_EOS) !== 0 };
    }
    if (page.truncated) return;
  }
}

/** Reads the first Opus stream of an Ogg file. */
export function demuxOgg(bytes: Uint8Array): DemuxedTrack {
  if (!startsWith(bytes, 0, "OggS")) {
    throw new AudioDecodeError("unsupported_format", "The recording is not an Ogg file.");
  }
  const streams = new Map<number, StreamCodec>();
  let selected: number | null = null;
  let sawDataPage = false;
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
      if (selected === null && codec === "opus") selected = page.serial;
    } else {
      sawDataPage = true;
    }
  }
  if (selected === null) {
    if (streams.size === 0) throw corrupt("The Ogg file has no complete pages.");
    if ([...streams.values()].includes("vorbis")) throw unsupportedCodec("Ogg Vorbis recordings are not supported; use Opus.");
    throw unsupportedCodec("The Ogg file has no Opus audio stream.");
  }
  return opusTrack(bytes, selected);
}

/** The first `count` packets of a stream (its headers). */
function headerPackets(bytes: Uint8Array, serial: number, count: number): Uint8Array[] {
  const headers: Uint8Array[] = [];
  for (const page of assemble(bytes, serial)) {
    if (page) headers.push(...page.packets);
    if (headers.length >= count) break;
  }
  return headers.slice(0, count);
}

function opusTrack(bytes: Uint8Array, serial: number): DemuxedTrack {
  const [head, tags] = headerPackets(bytes, serial, 2);
  const opus: OpusConfig | null = head ? parseOpusHead(head) : null;
  if (!head || !opus) throw corrupt("The Ogg Opus identification header is invalid.");
  const skip = tags && startsWith(tags, 0, "OpusTags") ? 2 : 1;
  const track: DemuxedTrack = {
    container: "ogg",
    codec: "opus",
    sampleRate: 48000,
    channels: opus.channels,
    codecPrivate: head,
    opus,
    *packets() {
      // End trimming (RFC 7845, section 4.4): the last page's granule position may be
      // smaller than the samples its packets decode to; the difference is dropped. It is
      // known before the last page's packets are handed out, so length limits see it.
      let index = 0;
      let previousGranule = 0;
      let samplesSince = 0;
      for (const page of assemble(bytes, serial)) {
        if (page === null) {
          yield null;
          continue;
        }
        const audio = page.packets.filter(() => index++ >= skip);
        for (const data of audio) samplesSince += opusPacketSamples(data);
        if (page.granule !== null) {
          if (page.eos) {
            const trim = previousGranule + samplesSince - page.granule;
            if (trim > samplesSince) throw corrupt("The Ogg Opus end position lies before its last page.");
            track.trimEndSeconds = Math.max(0, trim) / 48000;
          }
          previousGranule = page.granule;
          samplesSince = 0;
        }
        for (const data of audio) yield { data, time: null, seconds: opusPacketSamples(data) / 48000 };
      }
    },
    trimStartSeconds: opus.preSkip / 48000,
    leadSeconds: 0,
    headerDurationSeconds: null,
  };
  return track;
}
