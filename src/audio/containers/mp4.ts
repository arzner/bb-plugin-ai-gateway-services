// MP4 / M4A (ISO base media file format) audio demuxer.
//
// Reads both layouts a voice recording comes in: a progressive file whose
// sample tables live in `moov` (iOS Voice Memos, encoders), and a fragmented
// file whose samples are described by `moof`/`trun` boxes (Safari and Chrome
// `MediaRecorder` with `audio/mp4`).

import { ascii, i32be, i64be, u16be, u32be, u64be } from "../bytes";
import { AudioDecodeError, corrupt, unsupportedCodec } from "../errors";
import { aacFrameSeconds, opusPacketSamples, type AudioCodec, type DemuxedTrack, type OpusConfig } from "../track";

interface Box {
  type: string;
  start: number;
  /** First byte after the box header. */
  body: number;
  end: number;
}

function readBox(bytes: Uint8Array, pos: number, limit: number): Box | null {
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
  return { type, start: pos, body, end: Math.min(limit, pos + size) };
}

function children(bytes: Uint8Array, start: number, end: number): Box[] {
  const boxes: Box[] = [];
  let pos = start;
  while (pos < end) {
    const box = readBox(bytes, pos, end);
    if (!box || box.end <= pos) break;
    boxes.push(box);
    pos = box.end;
  }
  return boxes;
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
  mdhdDuration: number;
  entry: SampleEntry | null;
  entryType: string;
  /** Media time of the first edit (encoder priming), in the media timescale. */
  editMediaTime: number;
  packets: Uint8Array[];
  /** Sum of sample durations in the media timescale; null when a table lacks them. */
  ticks: number | null;
}

interface TrackDefaults {
  duration: number;
  size: number;
}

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
    sampleRate = new DataView(bytes.buffer, bytes.byteOffset + base + 32, 8).getFloat64(0);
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
    const family = bytes[b + 10]!;
    let opus: OpusConfig;
    if (family === 0) {
      opus = {
        channels: outputChannels,
        preSkip,
        streamCount: 1,
        coupledStreamCount: outputChannels === 2 ? 1 : 0,
        channelMapping: outputChannels === 2 ? [0, 1] : [0],
      };
    } else {
      if (b + 13 + outputChannels > dOps.end) throw corrupt("The MP4 Opus channel mapping is truncated.");
      opus = {
        channels: outputChannels,
        preSkip,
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

function readTrak(bytes: Uint8Array, trak: Box): TrackInfo | null {
  const mdia = child(bytes, trak, "mdia");
  const hdlr = mdia && child(bytes, mdia, "hdlr");
  if (!mdia || !hdlr || ascii(bytes, hdlr.body + 8, 4) !== "soun") return null;
  const tkhd = child(bytes, trak, "tkhd");
  const mdhd = child(bytes, mdia, "mdhd");
  if (!tkhd || !mdhd) throw corrupt("The MP4 audio track is missing its headers.");
  const id = bytes[tkhd.body] === 1 ? u32be(bytes, tkhd.body + 20) : u32be(bytes, tkhd.body + 12);
  const v1 = bytes[mdhd.body] === 1;
  const timescale = v1 ? u32be(bytes, mdhd.body + 20) : u32be(bytes, mdhd.body + 12);
  const mdhdDuration = v1 ? u64be(bytes, mdhd.body + 24) : u32be(bytes, mdhd.body + 16);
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

  let editMediaTime = 0;
  const elst = path(bytes, trak, "edts", "elst");
  if (elst) {
    const version = bytes[elst.body];
    const count = u32be(bytes, elst.body + 4);
    const entrySize = version === 1 ? 20 : 12;
    for (let i = 0; i < count; i++) {
      const p = elst.body + 8 + i * entrySize;
      if (p + entrySize > elst.end) break;
      const mediaTime = version === 1 ? i64be(bytes, p + 8) : i32be(bytes, p + 4);
      if (mediaTime >= 0) {
        editMediaTime = mediaTime;
        break;
      }
    }
  }

  const track: TrackInfo = { id, timescale, mdhdDuration, entry, entryType, editMediaTime, packets: [], ticks: 0 };
  if (stbl) readSampleTable(bytes, stbl, track);
  return track;
}

function readSampleTable(bytes: Uint8Array, stbl: Box, track: TrackInfo): void {
  const stsz = child(bytes, stbl, "stsz");
  const stz2 = child(bytes, stbl, "stz2");
  const stsc = child(bytes, stbl, "stsc");
  const stco = child(bytes, stbl, "stco");
  const co64 = child(bytes, stbl, "co64");
  const stts = child(bytes, stbl, "stts");

  const sizes: number[] = [];
  if (stsz) {
    const constant = u32be(bytes, stsz.body + 4);
    // A damaged count must not make us loop for billions of samples that cannot exist.
    const count = Math.min(u32be(bytes, stsz.body + 8), constant ? Math.floor(bytes.length / constant) : Infinity);
    for (let i = 0; i < count; i++) {
      if (constant) sizes.push(constant);
      else {
        const p = stsz.body + 12 + i * 4;
        if (p + 4 > stsz.end) break;
        sizes.push(u32be(bytes, p));
      }
    }
  } else if (stz2) {
    const field = bytes[stz2.body + 7] ?? 0;
    const count = u32be(bytes, stz2.body + 8);
    const p = stz2.body + 12;
    if (p + Math.ceil((count * field) / 8) > stz2.end) throw corrupt("The MP4 sample size table is truncated.");
    for (let i = 0; i < count; i++) {
      if (field === 16) sizes.push(u16be(bytes, p + i * 2));
      else if (field === 8) sizes.push(bytes[p + i]!);
      else if (field === 4) sizes.push(i % 2 === 0 ? bytes[p + (i >> 1)]! >> 4 : bytes[p + (i >> 1)]! & 15);
      else throw corrupt("The MP4 sample size table is invalid.");
    }
  }
  if (sizes.length === 0) return;

  const offsets: number[] = [];
  if (stco) {
    const count = u32be(bytes, stco.body + 4);
    for (let i = 0; i < count && stco.body + 8 + i * 4 + 4 <= stco.end; i++) offsets.push(u32be(bytes, stco.body + 8 + i * 4));
  } else if (co64) {
    const count = u32be(bytes, co64.body + 4);
    for (let i = 0; i < count && co64.body + 8 + i * 8 + 8 <= co64.end; i++) offsets.push(u64be(bytes, co64.body + 8 + i * 8));
  }
  const runs: Array<{ firstChunk: number; samplesPerChunk: number }> = [];
  if (stsc) {
    const count = u32be(bytes, stsc.body + 4);
    for (let i = 0; i < count && stsc.body + 8 + i * 12 + 12 <= stsc.end; i++) {
      const p = stsc.body + 8 + i * 12;
      runs.push({ firstChunk: u32be(bytes, p), samplesPerChunk: u32be(bytes, p + 4) });
    }
  }
  if (offsets.length === 0 || runs.length === 0) throw corrupt("The MP4 sample tables are incomplete.");

  let sample = 0;
  for (let run = 0; run < runs.length && sample < sizes.length; run++) {
    const current = runs[run]!;
    const next = runs[run + 1];
    const lastChunk = next ? next.firstChunk - 1 : offsets.length;
    for (let chunk = current.firstChunk; chunk <= lastChunk && sample < sizes.length; chunk++) {
      let offset = offsets[chunk - 1];
      if (offset === undefined) break;
      for (let i = 0; i < current.samplesPerChunk && sample < sizes.length; i++) {
        const size = sizes[sample++]!;
        if (offset + size > bytes.length) return; // truncated file: keep the samples before
        track.packets.push(bytes.subarray(offset, offset + size));
        offset += size;
      }
    }
  }

  if (stts && track.ticks !== null) {
    const count = u32be(bytes, stts.body + 4);
    for (let i = 0; i < count && stts.body + 8 + i * 8 + 8 <= stts.end; i++) {
      track.ticks += u32be(bytes, stts.body + 8 + i * 8) * u32be(bytes, stts.body + 12 + i * 8);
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

function readFragment(bytes: Uint8Array, moof: Box, track: TrackInfo, defaults: TrackDefaults): void {
  let previousTrafEnd = moof.start;
  let firstTraf = true;
  for (const traf of children(bytes, moof.body, moof.end)) {
    if (traf.type !== "traf") continue;
    const tfhd = child(bytes, traf, "tfhd");
    if (!tfhd) continue;
    const tfFlags = u32be(bytes, tfhd.body) & 0xffffff;
    const trackId = u32be(bytes, tfhd.body + 4);
    let p = tfhd.body + 8;
    let base: number | null = null;
    if (tfFlags & TFHD_BASE_DATA_OFFSET) {
      base = u64be(bytes, p);
      p += 8;
    }
    if (tfFlags & TFHD_SAMPLE_DESCRIPTION_INDEX) p += 4;
    let defaultDuration = defaults.duration;
    let defaultSize = defaults.size;
    if (tfFlags & TFHD_DEFAULT_DURATION) {
      defaultDuration = u32be(bytes, p);
      p += 4;
    }
    if (tfFlags & TFHD_DEFAULT_SIZE) {
      defaultSize = u32be(bytes, p);
      p += 4;
    }
    if (tfFlags & TFHD_DEFAULT_FLAGS) p += 4;
    if (base === null) {
      base = tfFlags & TFHD_DEFAULT_BASE_IS_MOOF || firstTraf ? moof.start : previousTrafEnd;
    }
    firstTraf = false;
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
      // Bound a damaged count by the bytes that can hold its samples.
      const fieldBytes = 4 * [TRUN_DURATION, TRUN_SIZE, TRUN_FLAGS, TRUN_COMPOSITION_OFFSET].filter((f) => flags & f).length;
      if (fieldBytes > 0) count = Math.min(count, Math.floor((trun.end - q) / fieldBytes));
      else count = defaultSize > 0 ? Math.min(count, Math.floor(Math.max(0, bytes.length - dataPos) / defaultSize)) : 0;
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
        if (q > trun.end) break;
        if (trackId === track.id) {
          if (dataPos + size > bytes.length) return; // truncated recording
          track.packets.push(bytes.subarray(dataPos, dataPos + size));
          if (track.ticks !== null) track.ticks = duration ? track.ticks + duration : null;
        }
        dataPos += size;
      }
    }
    previousTrafEnd = dataPos;
  }
}

/** Reads the first decodable audio track of an MP4 / M4A file. */
export function demuxMp4(bytes: Uint8Array): DemuxedTrack {
  const top = children(bytes, 0, bytes.length);
  if (top.length === 0) throw new AudioDecodeError("unsupported_format", "The recording is not an MP4 file.");
  const moov = top.find((box) => box.type === "moov");
  if (!moov) throw corrupt("The MP4 file has no movie header (moov).");

  const audioTracks: TrackInfo[] = [];
  for (const box of children(bytes, moov.body, moov.end)) {
    if (box.type !== "trak") continue;
    const info = readTrak(bytes, box);
    if (info) audioTracks.push(info);
  }
  if (audioTracks.length === 0) throw corrupt("The MP4 file has no audio track.");
  const track = audioTracks.find((t) => t.entry !== null);
  if (!track || !track.entry) {
    throw unsupportedCodec(`The MP4 audio codec ${audioTracks[0]?.entryType || "(none)"} is not supported.`);
  }

  const defaults: TrackDefaults = { duration: 0, size: 0 };
  const mvex = child(bytes, moov, "mvex");
  if (mvex) {
    for (const trex of children(bytes, mvex.body, mvex.end)) {
      if (trex.type === "trex" && u32be(bytes, trex.body + 4) === track.id) {
        defaults.duration = u32be(bytes, trex.body + 12);
        defaults.size = u32be(bytes, trex.body + 16);
      }
    }
  }
  for (const box of top) {
    if (box.type === "moof") readFragment(bytes, box, track, defaults);
  }

  const entry = track.entry;
  // Opus priming is the dOps pre-skip; an edit list, when present, states the same samples.
  const primingTicks =
    entry.codec === "opus"
      ? Math.max(track.editMediaTime, (entry.opus as OpusConfig).preSkip * (track.timescale / 48000))
      : track.editMediaTime;
  const trimStartSeconds = primingTicks / track.timescale;

  // Fixed-size codec frames give the exact length; MediaRecorder writes jittery capture timestamps.
  let durationSeconds: number | null = null;
  const aacFrame = entry.codec === "aac" ? aacFrameSeconds(entry.codecPrivate) : null;
  if (entry.codec === "opus") {
    let samples = 0;
    for (const packet of track.packets) samples += opusPacketSamples(packet);
    durationSeconds = samples / 48000;
  } else if (aacFrame !== null) {
    durationSeconds = track.packets.length * aacFrame;
  } else if (track.ticks) {
    durationSeconds = track.ticks / track.timescale;
  } else if (track.mdhdDuration) {
    durationSeconds = track.mdhdDuration / track.timescale;
  }
  if (durationSeconds !== null) durationSeconds = Math.max(0, durationSeconds - trimStartSeconds);

  return {
    container: "mp4",
    codec: entry.codec,
    sampleRate: entry.sampleRate,
    channels: entry.channels,
    codecPrivate: entry.codecPrivate,
    opus: entry.opus,
    packets: track.packets,
    trimStartSeconds,
    durationSeconds,
  };
}
