// MP4 / M4A (ISO base media file format) audio demuxer.
//
// Reads both layouts a voice recording comes in: a progressive file whose
// sample tables live in `moov` (iOS Voice Memos, encoders), and a fragmented
// file whose samples are described by `moof`/`trun` boxes (Safari and Chrome
// `MediaRecorder` with `audio/mp4`).

import { ascii, i32be, i64be, u16be, u32be, u64be } from "../bytes";
import { AudioDecodeError, corrupt, unsupportedCodec } from "../errors";
import { normalizeRate } from "../timeline";
import { aacFrameSeconds, opusPacketSamples, type AudioCodec, type DemuxedTrack, type OpusConfig, type PacketStep } from "../track";

interface Box {
  type: string;
  start: number;
  /** First byte after the box header. */
  body: number;
  end: number;
}

/** The box at `pos`; `end` is clipped to `limit` when the file is truncated, `declaredEnd` is not. */
function readBox(bytes: Uint8Array, pos: number, limit: number): (Box & { declaredEnd: number }) | null {
  if (pos + 8 > limit) return null;
  let size = u32be(bytes, pos);
  const type = ascii(bytes, pos + 4, 4);
  let body = pos + 8;
  if (size === 1) {
    if (pos + 16 > limit) return null;
    size = u64be(bytes, pos + 8);
    body = pos + 16;
  } else if (size === 0) {
    size = limit - pos;
  }
  if (size < body - pos) return null;
  return { type, start: pos, body, end: Math.min(limit, pos + size), declaredEnd: pos + size };
}

function children(bytes: Uint8Array, start: number, end: number): Box[] {
  const boxes: Box[] = [];
  let pos = start;
  while (pos < end) {
    const box = readBox(bytes, pos, end);
    if (!box || box.end <= pos) break;
    if (boxes.length >= MAX_CHILD_BOXES) throw corrupt("The MP4 file has too many boxes.");
    boxes.push(box);
    pos = box.end;
  }
  return boxes;
}

/** Top-level boxes, one at a time (a hostile file may hold millions of them). */
function* topLevelBoxes(bytes: Uint8Array, from = 0): Generator<Box & { declaredEnd: number }, void, undefined> {
  let pos = from;
  while (pos < bytes.length) {
    const box = readBox(bytes, pos, bytes.length);
    if (!box || box.end <= pos) return;
    yield box;
    pos = box.end;
  }
}

function child(bytes: Uint8Array, parent: Box, type: string): Box | undefined {
  return children(bytes, parent.body, parent.end).find((box) => box.type === type);
}

function path(bytes: Uint8Array, parent: Box, ...types: string[]): Box | undefined {
  let current: Box | undefined = parent;
  for (const type of types) {
    if (!current) return undefined;
    current = child(bytes, current, type);
  }
  return current;
}

interface SampleEntry {
  codec: AudioCodec;
  sampleRate: number;
  channels: number;
  codecPrivate?: Uint8Array;
  opus?: OpusConfig;
}

interface TrackInfo {
  id: number;
  timescale: number;
  entry: SampleEntry | null;
  entryType: string;
  edits: Edits;
  stbl: Box | undefined;
}

/** What a track's edit list keeps of its media. */
interface Edits {
  /** Silence before the media starts (a leading empty edit), in seconds. */
  leadSeconds: number;
  /** First media sample time shown, in the media timescale (encoder priming). */
  mediaTime: number;
  /** Seconds of media shown, when the edit says. */
  durationSeconds: number | undefined;
}

interface TrackDefaults {
  duration: number;
  size: number;
}

/** A track's samples, as they come out of the sample tables or the fragments. */
interface Sample {
  data: Uint8Array;
  /** Duration in the media timescale (0 when the container does not say). */
  ticks: number;
  /** Decode time in the media timescale, for fragments that carry a tfdt. */
  time: number | null;
}

/** Media data payload: [start, declaredEnd), of which [start, availableEnd) is in the file. */
interface MediaData {
  start: number;
  declaredEnd: number;
  availableEnd: number;
}

/** Boxes in one container beyond this are not a recording. */
const MAX_CHILD_BOXES = 4096;
/** Report progress to the consumer after stepping over this many boxes or fragments. */
const PROGRESS_INTERVAL = 64;

/** Reads an MPEG-4 descriptor's tag and size; the size is a chain of 7-bit groups. */
function readDescriptor(bytes: Uint8Array, pos: number, end: number): { tag: number; body: number; end: number } | null {
  if (pos + 2 > end) return null;
  const tag = bytes[pos]!;
  let size = 0;
  let p = pos + 1;
  for (let i = 0; i < 4 && p < end; i++) {
    const byte = bytes[p++]!;
    size = (size << 7) | (byte & 0x7f);
    if ((byte & 0x80) === 0) break;
  }
  return { tag, body: p, end: Math.min(end, p + size) };
}

/** Object type and DecoderSpecificInfo of an `esds` box. */
function readEsds(bytes: Uint8Array, esds: Box): { objectType: number; specificInfo?: Uint8Array } | null {
  const es = readDescriptor(bytes, esds.body + 4, esds.end);
  if (!es || es.tag !== 0x03) return null;
  let p = es.body + 2;
  const flags = bytes[p++] ?? 0;
  if (flags & 0x80) p += 2;
  if (flags & 0x40) p += 1 + (bytes[p] ?? 0);
  if (flags & 0x20) p += 2;
  while (p < es.end) {
    const desc = readDescriptor(bytes, p, es.end);
    if (!desc) return null;
    if (desc.tag === 0x04) {
      const objectType = bytes[desc.body] ?? 0;
      let q = desc.body + 13;
      while (q < desc.end) {
        const inner = readDescriptor(bytes, q, desc.end);
        if (!inner) break;
        if (inner.tag === 0x05) return { objectType, specificInfo: bytes.subarray(inner.body, inner.end) };
        q = inner.end;
      }
      return { objectType };
    }
    p = desc.end;
  }
  return null;
}

/** Finds a box anywhere below `parent` (QuickTime nests `esds` inside `wave`). */
function findDeep(bytes: Uint8Array, start: number, end: number, type: string, depth = 0): Box | undefined {
  for (const box of children(bytes, start, end)) {
    if (box.type === type) return box;
    if (depth < 2 && box.type === "wave") {
      const found = findDeep(bytes, box.body, box.end, type, depth + 1);
      if (found) return found;
    }
  }
  return undefined;
}

function readSampleEntry(bytes: Uint8Array, entry: Box): SampleEntry | null {
  const base = entry.body; // after the 8-byte box header
  if (base + 28 > entry.end) return null;
  const soundVersion = u16be(bytes, base + 8);
  let channels = u16be(bytes, base + 16);
  let sampleRate = u32be(bytes, base + 24) / 65536;
  let childStart = base + 28;
  if (soundVersion === 1) childStart += 16;
  else if (soundVersion === 2) {
    if (base + 64 > entry.end) return null;
    sampleRate = normalizeRate(new DataView(bytes.buffer, bytes.byteOffset + base + 32, 8).getFloat64(0));
    channels = u32be(bytes, base + 40);
    childStart = base + 64;
  }

  const type = entry.type;
  if (type === "mp4a") {
    const esdsBox = findDeep(bytes, childStart, entry.end, "esds");
    const esds = esdsBox ? readEsds(bytes, esdsBox) : null;
    if (!esds) throw corrupt("The MP4 audio track has no decoder configuration.");
    if (esds.objectType === 0x40 || (esds.objectType >= 0x66 && esds.objectType <= 0x68)) {
      if (!esds.specificInfo?.length) throw corrupt("The MP4 AAC track has no AudioSpecificConfig.");
      return { codec: "aac", sampleRate, channels, codecPrivate: esds.specificInfo };
    }
    if (esds.objectType === 0x69 || esds.objectType === 0x6b) return { codec: "mp3", sampleRate, channels };
    throw unsupportedCodec(`MP4 audio object type 0x${esds.objectType.toString(16)} is not supported.`);
  }
  if (type === "Opus") {
    const dOps = findDeep(bytes, childStart, entry.end, "dOps");
    if (!dOps || dOps.body + 11 > dOps.end) throw corrupt("The MP4 Opus track has no dOps box.");
    const b = dOps.body;
    const outputChannels = bytes[b + 1]!;
    const preSkip = u16be(bytes, b + 2);
    const gain = u16be(bytes, b + 8);
    const gainDb = (gain >= 0x8000 ? gain - 0x10000 : gain) / 256;
    const family = bytes[b + 10]!;
    let opus: OpusConfig;
    if (family === 0) {
      opus = {
        channels: outputChannels,
        preSkip,
        gainDb,
        streamCount: 1,
        coupledStreamCount: outputChannels === 2 ? 1 : 0,
        channelMapping: outputChannels === 2 ? [0, 1] : [0],
      };
    } else {
      if (b + 13 + outputChannels > dOps.end) throw corrupt("The MP4 Opus channel mapping is truncated.");
      opus = {
        channels: outputChannels,
        preSkip,
        gainDb,
        streamCount: bytes[b + 11]!,
        coupledStreamCount: bytes[b + 12]!,
        channelMapping: Array.from(bytes.subarray(b + 13, b + 13 + outputChannels)),
      };
    }
    if (opus.channels < 1) throw corrupt("The MP4 Opus track has no channels.");
    // dOps is big-endian; decoders take the little-endian Ogg OpusHead layout.
    return { codec: "opus", sampleRate: 48000, channels: opus.channels, opus };
  }
  if (type === ".mp3" || type === "mp3 ") return { codec: "mp3", sampleRate, channels };
  return null;
}

function readTrak(bytes: Uint8Array, trak: Box, movieTimescale: number): TrackInfo | null {
  const mdia = child(bytes, trak, "mdia");
  const hdlr = mdia && child(bytes, mdia, "hdlr");
  if (!mdia || !hdlr || ascii(bytes, hdlr.body + 8, 4) !== "soun") return null;
  const tkhd = child(bytes, trak, "tkhd");
  const mdhd = child(bytes, mdia, "mdhd");
  if (!tkhd || !mdhd) throw corrupt("The MP4 audio track is missing its headers.");
  const id = bytes[tkhd.body] === 1 ? u32be(bytes, tkhd.body + 20) : u32be(bytes, tkhd.body + 12);
  const timescale = bytes[mdhd.body] === 1 ? u32be(bytes, mdhd.body + 20) : u32be(bytes, mdhd.body + 12);
  if (!timescale) throw corrupt("The MP4 audio track has no timescale.");

  const stbl = path(bytes, mdia, "minf", "stbl");
  const stsd = stbl && child(bytes, stbl, "stsd");
  let entry: SampleEntry | null = null;
  let entryType = "";
  if (stsd) {
    const first = readBox(bytes, stsd.body + 8, stsd.end);
    if (first) {
      entryType = first.type;
      entry = readSampleEntry(bytes, first);
    }
  }
  const elst = path(bytes, trak, "edts", "elst");
  const edits = elst ? readEdits(bytes, elst, movieTimescale) : { leadSeconds: 0, mediaTime: 0, durationSeconds: undefined };
  return { id, timescale, entry, entryType, edits, stbl };
}

/**
 * The edit list shapes recordings use: an optional leading empty edit (a
 * delay), then one edit that shows the media from `media_time` at normal
 * speed, for `segment_duration` (0: to the end). Anything else is refused
 * rather than played differently from browsers.
 */
function readEdits(bytes: Uint8Array, elst: Box, movieTimescale: number): Edits {
  const version = bytes[elst.body];
  const count = u32be(bytes, elst.body + 4);
  const entrySize = version === 1 ? 20 : 12;
  if (count > 16 || elst.body + 8 + count * entrySize > elst.end) throw corrupt("The MP4 edit list is invalid.");
  const entries = Array.from({ length: count }, (_, i) => {
    const p = elst.body + 8 + i * entrySize;
    return version === 1
      ? { duration: u64be(bytes, p), mediaTime: i64be(bytes, p + 8), rate: u32be(bytes, p + 16) }
      : { duration: u32be(bytes, p), mediaTime: i32be(bytes, p + 4), rate: u32be(bytes, p + 8) };
  });
  if (entries.length === 0) return { leadSeconds: 0, mediaTime: 0, durationSeconds: undefined };
  let leadSeconds = 0;
  if (entries[0]?.mediaTime === -1) {
    if (!movieTimescale) throw corrupt("The MP4 movie header has no timescale.");
    leadSeconds = entries.shift()!.duration / movieTimescale;
  }
  const edit = entries[0];
  // Exactly one media edit must follow: an empty edit alone would show nothing but silence.
  if (entries.length !== 1 || !edit || edit.mediaTime < 0 || edit.rate !== 0x10000) {
    throw new AudioDecodeError("unsupported_format", "MP4 edit lists with several segments or another speed are not supported.");
  }
  if (edit.duration > 0 && !movieTimescale) throw corrupt("The MP4 movie header has no timescale.");
  return {
    leadSeconds,
    mediaTime: edit.mediaTime,
    durationSeconds: edit.duration > 0 ? edit.duration / movieTimescale : undefined,
  };
}

/** Counts bytes handed out as samples: more than the file holds means samples overlap. */
class ByteBudget {
  private used = 0;
  constructor(private readonly limit: number) {}
  take(size: number): void {
    this.used += size;
    if (this.used > this.limit) throw corrupt("The MP4 sample tables point at the same data more than once.");
  }
}

/** Where a sample may lie: true inside a payload, "truncated" past the end of a cut file, false elsewhere. */
function locate(media: readonly MediaData[], offset: number, size: number): boolean | "truncated" {
  for (const m of media) {
    if (offset >= m.start && offset + size <= m.declaredEnd) return offset + size <= m.availableEnd ? true : "truncated";
  }
  return false;
}

/** Samples the progressive tables declare (fragmented files have an empty init table). */
function tableSampleCount(bytes: Uint8Array, stbl: Box): number {
  const stsz = child(bytes, stbl, "stsz") ?? child(bytes, stbl, "stz2");
  return stsz && stsz.body + 12 <= stsz.end ? u32be(bytes, stsz.body + 8) : 0;
}

/** Samples of a progressive file, read entry by entry from its tables. */
function* tableSamples(
  bytes: Uint8Array,
  stbl: Box,
  media: readonly MediaData[],
  budget: ByteBudget,
): Generator<Sample, void, undefined> {
  const stsz = child(bytes, stbl, "stsz");
  const stz2 = child(bytes, stbl, "stz2");
  const stsc = child(bytes, stbl, "stsc");
  const stco = child(bytes, stbl, "stco");
  const co64 = child(bytes, stbl, "co64");
  const stts = child(bytes, stbl, "stts");

  let sampleCount = 0;
  let sizeOf: (index: number) => number;
  if (stsz) {
    const constant = u32be(bytes, stsz.body + 4);
    sampleCount = u32be(bytes, stsz.body + 8);
    if (constant) sizeOf = () => constant;
    else {
      sampleCount = Math.min(sampleCount, Math.floor((stsz.end - stsz.body - 12) / 4));
      sizeOf = (i) => u32be(bytes, stsz.body + 12 + i * 4);
    }
  } else if (stz2) {
    const field = bytes[stz2.body + 7] ?? 0;
    const p = stz2.body + 12;
    sampleCount = u32be(bytes, stz2.body + 8);
    if (![4, 8, 16].includes(field) || p + Math.ceil((sampleCount * field) / 8) > stz2.end) {
      throw corrupt("The MP4 sample size table is invalid.");
    }
    sizeOf =
      field === 16
        ? (i) => u16be(bytes, p + i * 2)
        : field === 8
          ? (i) => bytes[p + i]!
          : (i) => (i % 2 === 0 ? bytes[p + (i >> 1)]! >> 4 : bytes[p + (i >> 1)]! & 15);
  } else {
    return;
  }
  if (sampleCount === 0) return;

  const chunkTable = stco ?? co64;
  if (!chunkTable || !stsc) throw corrupt("The MP4 sample tables are incomplete.");
  const wide = !stco;
  const chunkCount = Math.min(u32be(bytes, chunkTable.body + 4), Math.floor((chunkTable.end - chunkTable.body - 8) / (wide ? 8 : 4)));
  const chunkOffset = (chunk: number) =>
    wide ? u64be(bytes, chunkTable.body + 8 + (chunk - 1) * 8) : u32be(bytes, chunkTable.body + 8 + (chunk - 1) * 4);
  const runCount = Math.min(u32be(bytes, stsc.body + 4), Math.floor((stsc.end - stsc.body - 8) / 12));
  // Every run must move forward: chunks numbered from 1, strictly increasing,
  // each holding samples of the one sample description the decoder is set up for.
  for (let run = 0, previous = 0; run < runCount; run++) {
    const p = stsc.body + 8 + run * 12;
    const firstChunk = u32be(bytes, p);
    if (run === 0 ? firstChunk !== 1 : firstChunk <= previous) throw corrupt("The MP4 sample-to-chunk table is invalid.");
    if (u32be(bytes, p + 4) === 0) throw corrupt("The MP4 sample-to-chunk table has an empty run.");
    if (u32be(bytes, p + 8) !== 1) {
      throw new AudioDecodeError("unsupported_format", "MP4 tracks with several sample descriptions are not supported.");
    }
    previous = firstChunk;
  }

  // Durations from stts, consumed alongside the samples.
  const sttsCount = stts ? Math.min(u32be(bytes, stts.body + 4), Math.floor((stts.end - stts.body - 8) / 8)) : 0;
  let sttsEntry = 0;
  let sttsLeft = sttsCount > 0 ? u32be(bytes, stts!.body + 8) : 0;
  const nextTicks = () => {
    while (sttsLeft === 0 && sttsEntry + 1 < sttsCount) {
      sttsEntry++;
      sttsLeft = u32be(bytes, stts!.body + 8 + sttsEntry * 8);
    }
    if (sttsLeft === 0) return 0;
    sttsLeft--;
    return u32be(bytes, stts!.body + 12 + sttsEntry * 8);
  };

  let sample = 0;
  for (let run = 0; run < runCount && sample < sampleCount; run++) {
    const p = stsc.body + 8 + run * 12;
    const firstChunk = u32be(bytes, p);
    const samplesPerChunk = u32be(bytes, p + 4);
    const lastChunk = run + 1 < runCount ? u32be(bytes, p + 12) - 1 : chunkCount;
    if (firstChunk < 1 || lastChunk > chunkCount) throw corrupt("The MP4 sample-to-chunk table is invalid.");
    for (let chunk = firstChunk; chunk <= lastChunk && sample < sampleCount; chunk++) {
      let offset = chunkOffset(chunk);
      for (let i = 0; i < samplesPerChunk && sample < sampleCount; i++) {
        const size = sizeOf(sample++);
        const where = locate(media, offset, size);
        if (where === "truncated") return; // a cut recording: keep the samples before
        if (!where) throw corrupt("An MP4 sample lies outside the media data.");
        budget.take(size);
        yield { data: bytes.subarray(offset, offset + size), ticks: nextTicks(), time: null };
        offset += size;
      }
    }
  }
}

const TFHD_BASE_DATA_OFFSET = 0x1;
const TFHD_SAMPLE_DESCRIPTION_INDEX = 0x2;
const TFHD_DEFAULT_DURATION = 0x8;
const TFHD_DEFAULT_SIZE = 0x10;
const TFHD_DEFAULT_FLAGS = 0x20;
const TFHD_DEFAULT_BASE_IS_MOOF = 0x20000;
const TRUN_DATA_OFFSET = 0x1;
const TRUN_FIRST_SAMPLE_FLAGS = 0x4;
const TRUN_DURATION = 0x100;
const TRUN_SIZE = 0x200;
const TRUN_FLAGS = 0x400;
const TRUN_COMPOSITION_OFFSET = 0x800;

/** The media data payload that follows a movie fragment. */
function fragmentMedia(bytes: Uint8Array, moof: Box): MediaData | null {
  for (const box of topLevelBoxes(bytes, moof.end)) {
    if (box.type === "mdat") return { start: box.body, declaredEnd: box.declaredEnd, availableEnd: box.end };
    if (box.type === "moof") return null;
  }
  return null;
}

/**
 * Samples of the selected track from every movie fragment. Each traf uses
 * its own track's defaults, so the data of other tracks is stepped over
 * correctly; samples must lie in the media data after their fragment.
 */
function* fragmentSamples(
  bytes: Uint8Array,
  trackId: number,
  defaults: ReadonlyMap<number, TrackDefaults>,
  budget: ByteBudget,
): Generator<Sample | null, void, undefined> {
  let steps = 0;
  for (const moof of topLevelBoxes(bytes)) {
    if (++steps % PROGRESS_INTERVAL === 0) yield null;
    if (moof.type !== "moof") continue;
    const media = fragmentMedia(bytes, moof);
    if (!media) return; // a cut recording: the fragment's data never arrived
    let previousTrafEnd = moof.start;
    let firstTraf = true;
    for (const traf of children(bytes, moof.body, moof.end)) {
      if (traf.type !== "traf") continue;
      const tfhd = child(bytes, traf, "tfhd");
      if (!tfhd) continue;
      const tfFlags = u32be(bytes, tfhd.body) & 0xffffff;
      const id = u32be(bytes, tfhd.body + 4);
      const trex = defaults.get(id) ?? { duration: 0, size: 0 };
      let p = tfhd.body + 8;
      let base: number | null = null;
      if (tfFlags & TFHD_BASE_DATA_OFFSET) {
        base = u64be(bytes, p);
        p += 8;
      }
      if (tfFlags & TFHD_SAMPLE_DESCRIPTION_INDEX) p += 4;
      let defaultDuration = trex.duration;
      let defaultSize = trex.size;
      if (tfFlags & TFHD_DEFAULT_DURATION) {
        defaultDuration = u32be(bytes, p);
        p += 4;
      }
      if (tfFlags & TFHD_DEFAULT_SIZE) {
        defaultSize = u32be(bytes, p);
        p += 4;
      }
      if (tfFlags & TFHD_DEFAULT_FLAGS) p += 4;
      if (base === null) base = tfFlags & TFHD_DEFAULT_BASE_IS_MOOF || firstTraf ? moof.start : previousTrafEnd;
      firstTraf = false;

      const tfdt = child(bytes, traf, "tfdt");
      let time: number | null = null;
      if (tfdt) time = bytes[tfdt.body] === 1 ? u64be(bytes, tfdt.body + 4) : u32be(bytes, tfdt.body + 4);

      let dataPos = base;
      for (const trun of children(bytes, traf.body, traf.end)) {
        if (trun.type !== "trun") continue;
        const flags = u32be(bytes, trun.body) & 0xffffff;
        let count = u32be(bytes, trun.body + 4);
        let q = trun.body + 8;
        if (flags & TRUN_DATA_OFFSET) {
          dataPos = base + i32be(bytes, q);
          q += 4;
        }
        if (flags & TRUN_FIRST_SAMPLE_FLAGS) q += 4;
        // A count is bounded by the bytes that describe its samples, or by the bytes present to hold them.
        const fieldBytes = 4 * [TRUN_DURATION, TRUN_SIZE, TRUN_FLAGS, TRUN_COMPOSITION_OFFSET].filter((f) => flags & f).length;
        let cut = false;
        if (fieldBytes > 0) count = Math.min(count, Math.floor((trun.end - q) / fieldBytes));
        else if (defaultSize > 0) {
          const fitting = Math.floor(Math.max(0, media.availableEnd - dataPos) / defaultSize);
          cut = count > fitting; // the run continues past the end of a cut recording
          count = Math.min(count, fitting);
        } else count = 0;
        if (id !== trackId) {
          // Another track's samples: only their total size matters.
          if (!(flags & TRUN_SIZE)) {
            dataPos += count * defaultSize;
          } else {
            const sizeAt = q + (flags & TRUN_DURATION ? 4 : 0);
            for (let i = 0; i < count; i++) {
              dataPos += u32be(bytes, sizeAt + i * fieldBytes);
              if ((i & 255) === 255) yield null;
            }
          }
          if (cut || dataPos > media.availableEnd) return; // a cut recording: the rest never arrived
          continue;
        }
        for (let i = 0; i < count; i++) {
          let duration = defaultDuration;
          let size = defaultSize;
          if (flags & TRUN_DURATION) {
            duration = u32be(bytes, q);
            q += 4;
          }
          if (flags & TRUN_SIZE) {
            size = u32be(bytes, q);
            q += 4;
          }
          if (flags & TRUN_FLAGS) q += 4;
          if (flags & TRUN_COMPOSITION_OFFSET) q += 4;
          const where = locate([media], dataPos, size);
          if (where === "truncated") return;
          if (!where) throw corrupt("An MP4 fragment's sample lies outside its media data.");
          budget.take(size);
          yield { data: bytes.subarray(dataPos, dataPos + size), ticks: duration, time };
          if (time !== null) time += duration;
          dataPos += size;
        }
        if (cut) return;
      }
      previousTrafEnd = dataPos;
    }
  }
}

/** Reads the first decodable audio track of an MP4 / M4A file. */
export function demuxMp4(bytes: Uint8Array): DemuxedTrack {
  let moov: Box | undefined;
  let fragmented = false;
  let steps = 0;
  for (const box of topLevelBoxes(bytes)) {
    if (box.type === "moov") moov ??= box;
    else if (box.type === "moof") fragmented = true;
    if (moov && fragmented) break;
    if (++steps > 1_000_000) throw corrupt("The MP4 file has too many boxes.");
  }
  if (steps === 0 && !moov) throw new AudioDecodeError("unsupported_format", "The recording is not an MP4 file.");
  if (!moov) throw corrupt("The MP4 file has no movie header (moov).");

  const mvhd = child(bytes, moov, "mvhd");
  const movieTimescale = mvhd ? (bytes[mvhd.body] === 1 ? u32be(bytes, mvhd.body + 20) : u32be(bytes, mvhd.body + 12)) : 0;
  const audioTracks: TrackInfo[] = [];
  for (const box of children(bytes, moov.body, moov.end)) {
    if (box.type !== "trak") continue;
    const info = readTrak(bytes, box, movieTimescale);
    if (info) audioTracks.push(info);
  }
  if (audioTracks.length === 0) throw corrupt("The MP4 file has no audio track.");
  const track = audioTracks.find((t) => t.entry !== null);
  if (!track || !track.entry) {
    throw unsupportedCodec(`The MP4 audio codec ${audioTracks[0]?.entryType || "(none)"} is not supported.`);
  }

  const defaults = new Map<number, TrackDefaults>();
  const mvex = child(bytes, moov, "mvex");
  if (mvex) {
    for (const trex of children(bytes, mvex.body, mvex.end)) {
      if (trex.type !== "trex") continue;
      defaults.set(u32be(bytes, trex.body + 4), { duration: u32be(bytes, trex.body + 12), size: u32be(bytes, trex.body + 16) });
    }
  }

  const entry = track.entry;
  const { timescale, edits } = track;
  // Opus priming is the dOps pre-skip; an edit list, when present, states the same samples.
  const primingTicks =
    entry.codec === "opus"
      ? Math.max(edits.mediaTime, (entry.opus as OpusConfig).preSkip * (timescale / 48000))
      : edits.mediaTime;
  // Fixed-size codec frames give the exact length; MediaRecorder writes jittery capture timestamps.
  const aacFrame = entry.codec === "aac" ? aacFrameSeconds(entry.codecPrivate) : null;
  const secondsOf = (sample: Sample): number | null => {
    if (entry.codec === "opus") return opusPacketSamples(sample.data) / 48000;
    if (aacFrame !== null) return aacFrame;
    return sample.ticks > 0 ? sample.ticks / timescale : null;
  };
  const stbl = track.stbl;
  const trackId = track.id;

  function* packets(): Generator<PacketStep, void, undefined> {
    const budget = new ByteBudget(bytes.length);
    if (stbl && tableSampleCount(bytes, stbl) > 0) {
      const media: MediaData[] = [];
      for (const box of topLevelBoxes(bytes)) {
        if (box.type !== "mdat") continue;
        if (media.length >= MAX_CHILD_BOXES) throw corrupt("The MP4 file has too many media data boxes.");
        media.push({ start: box.body, declaredEnd: box.declaredEnd, availableEnd: box.end });
      }
      for (const sample of tableSamples(bytes, stbl, media, budget)) {
        yield { data: sample.data, time: null, seconds: secondsOf(sample) };
      }
    }
    if (fragmented) {
      for (const sample of fragmentSamples(bytes, trackId, defaults, budget)) {
        if (sample === null) yield null;
        else yield { data: sample.data, time: sample.time === null ? null : sample.time / timescale, seconds: secondsOf(sample) };
      }
    }
  }

  return {
    container: "mp4",
    codec: entry.codec,
    sampleRate: entry.sampleRate,
    channels: entry.channels,
    codecPrivate: entry.codecPrivate,
    opus: entry.opus,
    packets,
    trimStartSeconds: primingTicks / timescale,
    leadSeconds: edits.leadSeconds,
    headerDurationSeconds: null,
    exactDurationSeconds: edits.durationSeconds === undefined ? undefined : edits.leadSeconds + edits.durationSeconds,
    exactIsPadding: false,
  };
}
