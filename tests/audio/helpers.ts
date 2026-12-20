// Test helpers: fixtures, a deterministic speech-like signal with known
// pauses, level measurement, and small writers for WAV, WebM and fragmented
// MP4 so long recordings can be built in memory instead of committed.

import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import type { DemuxedTrack } from "../../src/audio";

export function fixture(name: string): Uint8Array {
  return new Uint8Array(readFileSync(fileURLToPath(new URL(`../fixtures/${name}`, import.meta.url))));
}

/** The data of every packet of a track, in order. */
export function packetData(track: DemuxedTrack): Uint8Array[] {
  const out: Uint8Array[] = [];
  for (const step of track.packets()) if (step) out.push(step.data);
  return out;
}

export interface ReferenceLevels {
  generator: string;
  window: number;
  files: Record<string, { durationSeconds: number; channels: number; levelsDb: number[] }>;
}

export function referenceLevels(): ReferenceLevels {
  return JSON.parse(new TextDecoder().decode(fixture("reference-levels.json"))) as ReferenceLevels;
}

/** Speech in every fixture recording (seconds); everything else is quiet room noise. */
export const FIXTURE_SPEECH: ReadonlyArray<readonly [number, number]> = [
  [0.4, 2.0],
  [2.6, 4.4],
  [5.0, 5.6],
];

export function mulberry32(seed: number): () => number {
  return () => {
    seed |= 0;
    seed = (seed + 0x6d2b79f5) | 0;
    let t = Math.imul(seed ^ (seed >>> 15), 1 | seed);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

/**
 * The kind of signal the fixtures were made from (test/fixtures/README.md): a
 * voiced tone (140 +/- 30 Hz, harmonics below 3.4 kHz shaped by three
 * formants, a 4 Hz syllable envelope that never falls below -9 dB) in the
 * speech segments, and room noise at about -71 dBFS everywhere.
 */
export function speechLike(
  sampleRate: number,
  durationSeconds: number,
  segments: ReadonlyArray<readonly [number, number]>,
  seed = 1,
  noise = true,
): Float32Array {
  const n = Math.round(sampleRate * durationSeconds);
  const out = new Float32Array(n);
  const random = mulberry32(seed);
  const formants = [500, 1500, 2500];
  if (noise) for (let i = 0; i < n; i++) out[i] = (random() * 2 - 1) * 0.0005;
  const weights = new Float64Array(21);
  for (const [start, end] of segments) {
    const s0 = Math.round(start * sampleRate);
    const s1 = Math.min(n, Math.round(end * sampleRate));
    const fade = Math.round(0.01 * sampleRate);
    // Phase of f0(t) = 140 + 30 sin(1.4 pi t), integrated exactly so the signal is the same at every rate.
    const cycles = (t: number) => 140 * t - (30 / (1.4 * Math.PI)) * Math.cos(1.4 * Math.PI * t);
    let harmonics = 0;
    for (let i = s0; i < s1; i++) {
      const t = i / sampleRate;
      if ((i - s0) % 32 === 0) {
        // Formant weights follow f0 slowly; refresh them every 32 samples.
        const f0 = 140 + 30 * Math.sin(2 * Math.PI * 0.7 * t);
        harmonics = 0;
        for (let k = 1; k <= 20 && k * f0 <= sampleRate / 2 - 1000; k++) {
          let w = 0.05;
          for (const f of formants) w += Math.exp(-((k * f0 - f) ** 2) / (2 * 200 ** 2));
          weights[k] = w / k;
          harmonics = k;
        }
      }
      const phase = 2 * Math.PI * (cycles(t) - cycles(start));
      // sin(k x) by the recurrence sin(k x) = 2 cos(x) sin((k-1) x) - sin((k-2) x).
      const c2 = 2 * Math.cos(phase);
      let previous = 0;
      let current = Math.sin(phase);
      let v = 0;
      for (let k = 1; k <= harmonics; k++) {
        v += weights[k]! * current;
        const next = c2 * current - previous;
        previous = current;
        current = next;
      }
      let g = 0.35 + 0.65 * Math.sin(Math.PI * 4 * (t - start)) ** 2;
      const fromStart = i - s0;
      const toEnd = s1 - 1 - i;
      if (fromStart < fade) g *= fromStart / fade;
      if (toEnd < fade) g *= toEnd / fade;
      out[i]! += 0.5 * g * v + (noise ? 0.01 * g * (random() * 2 - 1) : 0);
    }
  }
  return out;
}

/** Speech segments of 4-25 s separated by pauses of `minPause` to `minPause` + 0.9 s, until `durationSeconds`. */
export function pausedSchedule(durationSeconds: number, seed = 11, minPause = 0.3): Array<[number, number]> {
  const random = mulberry32(seed);
  const speech: Array<[number, number]> = [];
  let t = 0.5;
  while (t < durationSeconds - 1) {
    const end = Math.min(durationSeconds - 0.5, t + 4 + random() * 21);
    speech.push([t, end]);
    t = end + minPause + random() * 0.9;
  }
  return speech;
}

/** The pauses between and around speech segments. */
export function pausesOf(speech: ReadonlyArray<readonly [number, number]>, durationSeconds: number): Array<[number, number]> {
  const pauses: Array<[number, number]> = [];
  let t = 0;
  for (const [start, end] of speech) {
    if (start > t) pauses.push([t, start]);
    t = end;
  }
  if (t < durationSeconds) pauses.push([t, durationSeconds]);
  return pauses;
}

export function toInt16(samples: Float32Array): Int16Array {
  const out = new Int16Array(samples.length);
  for (let i = 0; i < samples.length; i++) {
    const v = Math.round(samples[i]! * 32768);
    out[i] = v > 32767 ? 32767 : v < -32768 ? -32768 : v;
  }
  return out;
}

/** RMS level in dBFS of consecutive windows (the last partial one dropped). */
export function levelsDb(samples: Int16Array, window = 320): number[] {
  const levels: number[] = [];
  for (let start = 0; start + window <= samples.length; start += window) {
    let energy = 0;
    for (let i = start; i < start + window; i++) energy += (samples[i]! / 32768) ** 2;
    const rms = Math.sqrt(energy / window);
    levels.push(rms > 0 ? Math.max(-100, 20 * Math.log10(rms)) : -100);
  }
  return levels;
}

export function snrDb(reference: ArrayLike<number>, actual: ArrayLike<number>): number {
  let signal = 0;
  let noise = 0;
  const n = Math.min(reference.length, actual.length);
  for (let i = 0; i < n; i++) {
    signal += reference[i]! ** 2;
    noise += (reference[i]! - actual[i]!) ** 2;
  }
  return 10 * Math.log10(signal / Math.max(noise, 1e-30));
}

// ---------------------------------------------------------------------------
// WAV

export interface WavSpec {
  sampleRate: number;
  bits: 8 | 16 | 24 | 32 | 64;
  float?: boolean;
  extensible?: boolean;
  rf64?: boolean;
  /** Declared data size; `undefined` writes the real one. */
  declaredDataBytes?: number;
  /** Chunks written between `fmt ` and `data` (odd sizes get their pad byte). */
  extraChunks?: Array<{ id: string; body: Uint8Array }>;
}

/** Writes interleaved planar channels as a WAV file in the requested sample format. */
export function buildWav(channels: Float32Array[], spec: WavSpec): Uint8Array {
  const frames = channels[0]!.length;
  const bytesPerSample = spec.bits / 8;
  const blockAlign = bytesPerSample * channels.length;
  const data = new Uint8Array(frames * blockAlign);
  const view = new DataView(data.buffer);
  for (let i = 0; i < frames; i++) {
    for (let c = 0; c < channels.length; c++) {
      const x = Math.max(-1, Math.min(1, channels[c]![i]!));
      const o = i * blockAlign + c * bytesPerSample;
      if (spec.float) {
        if (spec.bits === 32) view.setFloat32(o, x, true);
        else view.setFloat64(o, x, true);
      } else if (spec.bits === 8) view.setUint8(o, Math.max(0, Math.min(255, Math.round(x * 128) + 128)));
      else if (spec.bits === 16) view.setInt16(o, Math.max(-32768, Math.min(32767, Math.round(x * 32768))), true);
      else if (spec.bits === 24) {
        const v = Math.max(-8388608, Math.min(8388607, Math.round(x * 8388608)));
        view.setUint8(o, v & 255);
        view.setUint8(o + 1, (v >> 8) & 255);
        view.setUint8(o + 2, (v >> 16) & 255);
      } else view.setInt32(o, Math.max(-2147483648, Math.min(2147483647, Math.round(x * 2147483648))), true);
    }
  }
  const tag = spec.float ? 3 : 1;
  const fmt = new Uint8Array(spec.extensible ? 40 : 16);
  const fv = new DataView(fmt.buffer);
  fv.setUint16(0, spec.extensible ? 0xfffe : tag, true);
  fv.setUint16(2, channels.length, true);
  fv.setUint32(4, spec.sampleRate, true);
  fv.setUint32(8, spec.sampleRate * blockAlign, true);
  fv.setUint16(12, blockAlign, true);
  fv.setUint16(14, spec.bits, true);
  if (spec.extensible) {
    fv.setUint16(16, 22, true);
    fv.setUint16(18, spec.bits, true);
    fv.setUint32(20, channels.length === 2 ? 3 : 4, true);
    fv.setUint16(24, tag, true);
    fmt.set([0x00, 0x00, 0x00, 0x00, 0x10, 0x00, 0x80, 0x00, 0x00, 0xaa, 0x00, 0x38, 0x9b, 0x71], 26);
  }
  const chunks: Uint8Array[] = [];
  const chunk = (id: string, body: Uint8Array, declared = body.length) => {
    const header = new Uint8Array(8);
    for (let i = 0; i < 4; i++) header[i] = id.charCodeAt(i);
    new DataView(header.buffer).setUint32(4, declared, true);
    chunks.push(header, body);
    if (body.length & 1) chunks.push(new Uint8Array(1));
  };
  if (spec.rf64) {
    const ds64 = new Uint8Array(28);
    const dv = new DataView(ds64.buffer);
    dv.setUint32(8, data.length, true);
    dv.setUint32(16, frames, true);
    chunk("ds64", ds64);
  }
  chunk("fmt ", fmt);
  for (const extra of spec.extraChunks ?? []) chunk(extra.id, extra.body);
  chunk("data", data, spec.rf64 ? 0xffffffff : (spec.declaredDataBytes ?? data.length));
  const body = concat(chunks);
  const header = new Uint8Array(12);
  const riff = spec.rf64 ? "RF64" : "RIFF";
  for (let i = 0; i < 4; i++) header[i] = riff.charCodeAt(i);
  new DataView(header.buffer).setUint32(4, spec.rf64 ? 0xffffffff : 4 + body.length, true);
  header.set([0x57, 0x41, 0x56, 0x45], 8);
  return concat([header, body]);
}

export function concat(parts: Uint8Array[]): Uint8Array {
  const out = new Uint8Array(parts.reduce((n, p) => n + p.length, 0));
  let offset = 0;
  for (const part of parts) {
    out.set(part, offset);
    offset += part.length;
  }
  return out;
}

// ---------------------------------------------------------------------------
// WebM, written the way MediaRecorder streams it: unknown-size Segment and
// Clusters, no Duration, no Cues.

function idBytes(id: number): number[] {
  const out: number[] = [];
  for (let v = id; v > 0; v = Math.floor(v / 256)) out.unshift(v & 255);
  return out;
}

function ebml(id: number, payload: Uint8Array | number[]): Uint8Array {
  const body = payload instanceof Uint8Array ? payload : Uint8Array.from(payload);
  const size = [0x01, 0, 0, 0, 0, 0, 0, 0];
  let n = body.length;
  for (let i = 7; i >= 1; i--) {
    size[i] = n & 255;
    n = Math.floor(n / 256);
  }
  return concat([Uint8Array.from(idBytes(id)), Uint8Array.from(size), body]);
}

const UNKNOWN_SIZE = [0x01, 0xff, 0xff, 0xff, 0xff, 0xff, 0xff, 0xff];

function uintBytes(value: number): number[] {
  const out: number[] = [];
  for (let v = value; v > 0 || out.length === 0; v = Math.floor(v / 256)) out.unshift(v & 255);
  return out;
}

function signedBytes(value: number): number[] {
  const out: number[] = [];
  let v = BigInt.asUintN(64, BigInt(value));
  for (let i = 0; i < 8; i++) {
    out.unshift(Number(v & 255n));
    v >>= 8n;
  }
  return out;
}

function floatBytes(value: number): Uint8Array {
  const out = new Uint8Array(8);
  new DataView(out.buffer).setFloat64(0, value);
  return out;
}

export interface WebmSpec {
  codecId: string;
  codecPrivate?: Uint8Array | undefined;
  sampleRate: number;
  channels: number;
  bitDepth?: number;
  /** Frame duration in milliseconds (block timestamps advance by it). */
  frameMs: number;
  frames: Uint8Array[];
  clusterMs?: number;
  /** Write real sizes for Segment and Clusters, as file muxers do (MediaRecorder leaves them unknown). */
  knownSizes?: boolean;
  /** Wrap frames in BlockGroup/Block instead of SimpleBlock. */
  blockGroups?: boolean;
  durationMs?: number;
  /** Put all frames into a single laced block. */
  laced?: "xiph" | "ebml" | "fixed";
  /** Elements to insert after Tracks (for example a large Void). */
  extra?: Uint8Array[];
  /** Explicit frame times in milliseconds (default: i * frameMs). */
  timesMs?: number[];
  /** DiscardPadding in nanoseconds by frame index; such frames are written as BlockGroups. */
  discardPaddingNs?: Record<number, number>;
  /** Video TrackEntries before the audio track (track numbers 2, 3, ...), each getting a copy of every block. */
  decoyTracks?: number;
}

function vint2(value: number): number[] {
  return [0x40 | (value >> 8), value & 255];
}

function lacedBlock(frames: Uint8Array[], kind: "xiph" | "ebml" | "fixed"): Uint8Array {
  const sizes: number[] = [];
  if (kind === "xiph") {
    for (const frame of frames.slice(0, -1)) {
      let size = frame.length;
      while (size >= 255) {
        sizes.push(255);
        size -= 255;
      }
      sizes.push(size);
    }
  } else if (kind === "ebml") {
    sizes.push(...vint2(frames[0]!.length));
    for (let i = 1; i < frames.length - 1; i++) sizes.push(...vint2(frames[i]!.length - frames[i - 1]!.length + 8191));
  }
  const flags = 0x80 | (kind === "xiph" ? 0x02 : kind === "fixed" ? 0x04 : 0x06);
  return concat([Uint8Array.of(0x81, 0, 0, flags, frames.length - 1, ...sizes), ...frames]);
}

export function buildWebm(spec: WebmSpec): Uint8Array {
  const header = ebml(0x1a45dfa3, concat([ebml(0x4282, Array.from("webm", (c) => c.charCodeAt(0)))]));
  const audio = [ebml(0xb5, floatBytes(spec.sampleRate)), ebml(0x9f, uintBytes(spec.channels))];
  if (spec.bitDepth) audio.push(ebml(0x6264, uintBytes(spec.bitDepth)));
  const entry = [
    ebml(0xd7, [1]),
    ebml(0x83, [2]),
    ebml(0x86, Array.from(spec.codecId, (c) => c.charCodeAt(0))),
    ebml(0xe1, concat(audio)),
  ];
  if (spec.codecPrivate) entry.push(ebml(0x63a2, spec.codecPrivate));
  const decoys = Array.from({ length: spec.decoyTracks ?? 0 }, (_, i) =>
    ebml(0xae, concat([ebml(0xd7, [i + 2]), ebml(0x83, [1]), ebml(0x86, Array.from("V_VP8", (c) => c.charCodeAt(0)))])),
  );
  const info = [ebml(0x2ad7b1, uintBytes(1_000_000))];
  if (spec.durationMs !== undefined) info.push(ebml(0x4489, floatBytes(spec.durationMs)));
  const segment: Uint8Array[] = [
    ebml(0x1549a966, concat(info)),
    ebml(0x1654ae6b, concat([...decoys, ebml(0xae, concat(entry))])),
    ...(spec.extra ?? []),
  ];

  const clusters: Array<{ time: number; blocks: Array<{ block: Uint8Array; discard?: number }> }> = [];
  if (spec.laced) {
    const discard = spec.discardPaddingNs?.[0];
    clusters.push({ time: 0, blocks: [{ block: lacedBlock(spec.frames, spec.laced), ...(discard === undefined ? {} : { discard }) }] });
  } else {
    const clusterMs = spec.clusterMs ?? 1000;
    spec.frames.forEach((frame, i) => {
      const time = Math.round(spec.timesMs?.[i] ?? i * spec.frameMs);
      let cluster = clusters[clusters.length - 1];
      if (!cluster || time - cluster.time >= clusterMs) {
        cluster = { time, blocks: [] };
        clusters.push(cluster);
      }
      const relative = time - cluster.time;
      for (let decoy = 0; decoy < (spec.decoyTracks ?? 0); decoy++) {
        cluster.blocks.push({ block: concat([Uint8Array.of(0x82 + decoy, relative >> 8, relative & 255, 0x80), frame]) });
      }
      const discard = spec.discardPaddingNs?.[i];
      cluster.blocks.push({ block: concat([Uint8Array.of(0x81, relative >> 8, relative & 255, 0x80), frame]), ...(discard === undefined ? {} : { discard }) });
    });
  }
  for (const cluster of clusters) {
    const children = [ebml(0xe7, uintBytes(cluster.time))];
    for (const { block, discard } of cluster.blocks) {
      if (spec.blockGroups || discard !== undefined) {
        const plain = block.slice();
        plain[3]! &= 0x7f; // Block has no keyframe flag
        const group = [ebml(0xa1, plain)];
        if (discard !== undefined) group.push(ebml(0x75a2, signedBytes(discard)));
        children.push(ebml(0xa0, concat(group)));
      } else children.push(ebml(0xa3, block));
    }
    segment.push(
      spec.knownSizes
        ? ebml(0x1f43b675, concat(children))
        : concat([Uint8Array.from([0x1f, 0x43, 0xb6, 0x75, ...UNKNOWN_SIZE]), ...children]),
    );
  }
  const body = concat(segment);
  return concat([
    header,
    spec.knownSizes ? ebml(0x18538067, body) : concat([Uint8Array.from([0x18, 0x53, 0x80, 0x67, ...UNKNOWN_SIZE]), body]),
  ]);
}

export interface ProgressiveMp4Spec {
  audioSpecificConfig: Uint8Array;
  sampleRate: number;
  channels: number;
  frames: Uint8Array[];
  /** Edit list entries; durations in the movie timescale (1000), media times in the media timescale. */
  edits?: Array<{ duration: number; mediaTime: number; rate?: number }>;
  /** Replace the sample tables: sizes (constant when `constantSize`), chunk offsets relative to the mdat payload. */
  tables?: { constantSize?: number; sampleCount?: number; chunkOffsets?: number[]; samplesPerChunk?: number };
  /** Raw sample-to-chunk entries: [first chunk, samples per chunk, sample description index]. */
  stsc?: Array<[number, number, number]>;
}

/** A progressive M4A with one AAC track: moov first, then one mdat. Tables can be made hostile. */
export function buildProgressiveMp4(spec: ProgressiveMp4Spec): Uint8Array {
  const asc = Array.from(spec.audioSpecificConfig);
  const decSpecific = [0x05, asc.length, ...asc];
  const decConfig = [0x04, 13 + decSpecific.length, 0x40, 0x15, 0, 0, 0, ...u32(0), ...u32(0), ...decSpecific];
  const esds = box("esds", u32(0), [0x03, 3 + decConfig.length + 3, ...u16(1), 0, ...decConfig, 0x06, 1, 2]);
  const mp4a = box("mp4a", [0, 0, 0, 0, 0, 0, ...u16(1)], [0, 0, 0, 0, 0, 0, 0, 0], u16(spec.channels), u16(16), u16(0), u16(0), u32(spec.sampleRate * 65536), esds);
  const tables = spec.tables ?? {};
  const count = tables.sampleCount ?? spec.frames.length;
  const perChunk = tables.samplesPerChunk ?? 1;
  const build = (mdatPayloadStart: number) => {
    const sizes = tables.constantSize !== undefined ? [] : spec.frames.flatMap((f) => u32(f.length));
    const stsz = box("stsz", u32(0), u32(tables.constantSize ?? 0), u32(count), sizes);
    let offsets = tables.chunkOffsets;
    if (!offsets) {
      offsets = [];
      let offset = 0;
      for (let i = 0; i < spec.frames.length; i += perChunk) {
        offsets.push(offset);
        for (let k = i; k < Math.min(spec.frames.length, i + perChunk); k++) offset += spec.frames[k]!.length;
      }
    }
    const stco = box("stco", u32(0), u32(offsets.length), offsets.flatMap((o) => u32(mdatPayloadStart + o)));
    const stbl = box(
      "stbl",
      box("stsd", u32(0), u32(1), mp4a),
      box("stts", u32(0), u32(1), u32(count), u32(1024)),
      spec.stsc
        ? box("stsc", u32(0), u32(spec.stsc.length), spec.stsc.flatMap(([first, per, index]) => [...u32(first), ...u32(per), ...u32(index)]))
        : box("stsc", u32(0), u32(1), u32(1), u32(perChunk), u32(1)),
      stsz,
      stco,
    );
    const minf = box("minf", box("smhd", u32(0), u32(0)), box("dinf", box("dref", u32(0), u32(1), box("url ", u32(1)))), stbl);
    const mdia = box(
      "mdia",
      box("mdhd", u32(0), u32(0), u32(0), u32(spec.sampleRate), u32(count * 1024), u32(0)),
      box("hdlr", u32(0), u32(0), Array.from("soun", (c) => c.charCodeAt(0)), u32(0), u32(0), u32(0), [0]),
      minf,
    );
    const edts = spec.edits
      ? [box("edts", box("elst", u32(0), u32(spec.edits.length), spec.edits.flatMap((e) => [...u32(e.duration), ...u32(e.mediaTime >>> 0), ...u32(e.rate ?? 0x10000)])))]
      : [];
    const trak = box("trak", box("tkhd", u32(3), u32(0), u32(0), u32(1), u32(0), u32(0), new Array(60).fill(0)), ...edts, mdia);
    const moov = box("moov", box("mvhd", u32(0), u32(0), u32(0), u32(1000), u32(0), new Array(80).fill(0)), trak);
    const ftyp = box("ftyp", Array.from("M4A ", (c) => c.charCodeAt(0)), u32(0), Array.from("isomM4A ", (c) => c.charCodeAt(0)));
    return { ftyp, moov };
  };
  const first = build(0);
  const payloadStart = first.ftyp.length + first.moov.length + 8;
  const { ftyp, moov } = build(payloadStart);
  return concat([ftyp, moov, box("mdat", concat(spec.frames))]);
}

// ---------------------------------------------------------------------------
// Ogg

const OGG_CRC_TABLE = (() => {
  const table = new Uint32Array(256);
  for (let i = 0; i < 256; i++) {
    let r = i << 24;
    for (let k = 0; k < 8; k++) r = r & 0x80000000 ? (r << 1) ^ 0x04c11db7 : r << 1;
    table[i] = r >>> 0;
  }
  return table;
})();

export interface OggSpec {
  /** Identification and comment (and Vorbis setup) headers come first in `packets`. */
  headerPackets?: number;
  maxSegmentsPerPage?: number;
  /** Granule position of the last page. */
  finalGranule?: number;
  /** Granule position of an earlier audio page, from the number of audio packets completed so far; default -1. */
  pageGranule?: (completedAudioPackets: number) => number;
  serial?: number;
}

/** Pages packets into an Ogg stream with valid CRCs; headers end their pages. */
export function buildOgg(packets: Uint8Array[], spec: OggSpec = {}): Uint8Array {
  const maxSegments = spec.maxSegmentsPerPage ?? 255;
  const headerPackets = spec.headerPackets ?? 2;
  const pages: Uint8Array[] = [];
  let sequence = 0;
  let segments: number[] = [];
  let body: Uint8Array[] = [];
  // Whether the page being filled starts with the rest of a packet from the previous page.
  let pageContinues = false;
  const flush = (last: boolean, granule: number) => {
    const header = new Uint8Array(27 + segments.length);
    header.set([0x4f, 0x67, 0x67, 0x53, 0]);
    header[5] = (pageContinues ? 1 : 0) | (sequence === 0 ? 2 : 0) | (last ? 4 : 0);
    const view = new DataView(header.buffer);
    view.setInt32(6, granule === -1 ? -1 : granule % 0x100000000, true);
    view.setInt32(10, granule === -1 ? -1 : Math.floor(granule / 0x100000000), true);
    view.setUint32(14, spec.serial ?? 1, true);
    view.setUint32(18, sequence++, true);
    header[26] = segments.length;
    header.set(segments, 27);
    const page = concat([header, ...body]);
    let crc = 0;
    for (const byte of page) crc = ((crc << 8) ^ OGG_CRC_TABLE[((crc >>> 24) ^ byte) & 255]!) >>> 0;
    new DataView(page.buffer).setUint32(22, crc, true);
    pages.push(page);
    segments = [];
    body = [];
    pageContinues = false;
  };
  packets.forEach((packet, index) => {
    let offset = 0;
    for (;;) {
      if (segments.length === maxSegments) {
        // Audio packets completed so far: every one before the current packet.
        const completed = index - headerPackets;
        flush(false, index < headerPackets ? 0 : (spec.pageGranule?.(completed) ?? -1));
        pageContinues = offset > 0;
      }
      const size = Math.min(255, packet.length - offset);
      segments.push(size);
      body.push(packet.subarray(offset, offset + size));
      offset += size;
      if (size < 255) break;
    }
    const isLast = index === packets.length - 1;
    if (index < headerPackets || isLast) flush(isLast, isLast ? (spec.finalGranule ?? -1) : 0);
  });
  return concat(pages);
}

// ---------------------------------------------------------------------------
// Fragmented MP4 with one AAC track, laid out like Safari's MediaRecorder output.

function box(type: string, ...payload: Array<Uint8Array | number[]>): Uint8Array {
  const body = concat(payload.map((p) => (p instanceof Uint8Array ? p : Uint8Array.from(p))));
  const out = new Uint8Array(8 + body.length);
  new DataView(out.buffer).setUint32(0, out.length);
  for (let i = 0; i < 4; i++) out[4 + i] = type.charCodeAt(i);
  out.set(body, 8);
  return out;
}

function u32(value: number): number[] {
  return [(value >>> 24) & 255, (value >>> 16) & 255, (value >>> 8) & 255, value & 255];
}

function u16(value: number): number[] {
  return [(value >> 8) & 255, value & 255];
}

export interface Mp4Spec {
  audioSpecificConfig: Uint8Array;
  sampleRate: number;
  channels: number;
  frames: Uint8Array[];
  framesPerFragment?: number;
  /** MPEG-4 object type in the esds (0x40 AAC, 0x6B MP3). */
  objectType?: number;
  /** Default sample duration in trex (0: the file states no durations). */
  frameTicks?: number;
  /** A video track whose fragment data precedes the audio in every fragment, with its own trex default size. */
  videoFirst?: { defaultSize: number };
  /** Edit list entries; durations in the movie timescale (1000), media times in the media timescale. */
  edits?: Array<{ duration: number; mediaTime: number }>;
  /** Shift the decode time (tfdt) of every fragment after `fragment` by `ticks`: a gap in the recording. */
  gap?: { fragment: number; ticks: number };
}

export function buildFragmentedMp4(spec: Mp4Spec): Uint8Array {
  const asc = Array.from(spec.audioSpecificConfig);
  const decSpecific = [0x05, asc.length, ...asc];
  const decConfig = [0x04, 13 + decSpecific.length, spec.objectType ?? 0x40, 0x15, 0, 0, 0, ...u32(0), ...u32(0), ...decSpecific];
  const esDescriptor = [0x03, 3 + decConfig.length + 3, ...u16(1), 0, ...decConfig, 0x06, 1, 2];
  const esds = box("esds", u32(0), esDescriptor);
  const mp4a = box(
    "mp4a",
    [0, 0, 0, 0, 0, 0, ...u16(1)],
    [0, 0, 0, 0, 0, 0, 0, 0],
    u16(spec.channels),
    u16(16),
    u16(0),
    u16(0),
    u32(spec.sampleRate * 65536),
    esds,
  );
  const zeroTable = (type: string) => box(type, u32(0), u32(0));
  const stbl = box(
    "stbl",
    box("stsd", u32(0), u32(1), mp4a),
    zeroTable("stts"),
    zeroTable("stsc"),
    box("stsz", u32(0), u32(0), u32(0)),
    zeroTable("stco"),
  );
  const minf = box("minf", box("smhd", u32(0), u32(0)), box("dinf", box("dref", u32(0), u32(1), box("url ", u32(1)))), stbl);
  const mdia = box(
    "mdia",
    box("mdhd", u32(0), u32(0), u32(0), u32(spec.sampleRate), u32(0), u32(0)),
    box("hdlr", u32(0), u32(0), Array.from("soun", (c) => c.charCodeAt(0)), u32(0), u32(0), u32(0), [0]),
    minf,
  );
  const edts = spec.edits
    ? [box("edts", box("elst", u32(0), u32(spec.edits.length), spec.edits.flatMap((e) => [...u32(e.duration), ...u32(e.mediaTime >>> 0), ...u32(0x10000)])))]
    : [];
  const trak = box("trak", box("tkhd", u32(3), u32(0), u32(0), u32(1), u32(0), u32(0), new Array(60).fill(0)), ...edts, mdia);
  const moov = box(
    "moov",
    box("mvhd", u32(0), u32(0), u32(0), u32(1000), u32(0), new Array(80).fill(0)),
    trak,
    box(
      "mvex",
      box("trex", u32(0), u32(1), u32(1), u32(spec.frameTicks ?? 1024), u32(0), u32(0)),
      ...(spec.videoFirst ? [box("trex", u32(0), u32(2), u32(1), u32(1), u32(spec.videoFirst.defaultSize), u32(0))] : []),
    ),
  );
  const parts: Uint8Array[] = [box("ftyp", Array.from("iso5", (c) => c.charCodeAt(0)), u32(1), Array.from("iso5mp41", (c) => c.charCodeAt(0))), moov];
  const perFragment = spec.framesPerFragment ?? 47;
  for (let first = 0, sequence = 1; first < spec.frames.length; first += perFragment, sequence++) {
    const frames = spec.frames.slice(first, first + perFragment);
    const sizes = frames.flatMap((f) => u32(f.length));
    const mfhd = box("mfhd", u32(0), u32(sequence));
    const tfhd = box("tfhd", u32(0x020000), u32(1));
    const shift = spec.gap && sequence > spec.gap.fragment + 1 ? spec.gap.ticks : 0;
    const tfdt = box("tfdt", u32(0x01000000), u32(0), u32(first * (spec.frameTicks ?? 1024) + shift));
    if (spec.videoFirst) {
      // Video samples of the trex default size come first; the audio trun has no data offset,
      // so its data follows the video data (computed with the video track's own default).
      const videoCount = 3;
      const videoTraf = box("traf", box("tfhd", u32(0), u32(2)), box("trun", u32(0x000001), u32(videoCount), u32(0)));
      const audioTraf = box("traf", box("tfhd", u32(0), u32(1)), tfdt, box("trun", u32(0x000200), u32(frames.length), sizes));
      const moofLength = 8 + mfhd.length + videoTraf.length + audioTraf.length;
      // Patch the video trun's data offset: from the moof start to the mdat payload.
      const videoTrun = videoTraf.subarray(8 + 16);
      new DataView(videoTrun.buffer, videoTrun.byteOffset).setUint32(16, moofLength + 8);
      const video = new Uint8Array(videoCount * spec.videoFirst.defaultSize).fill(0xee);
      parts.push(box("moof", mfhd, videoTraf, audioTraf), box("mdat", video, concat(frames)));
      continue;
    }
    const trunLength = 8 + 4 + 4 + 4 + sizes.length;
    const trafLength = 8 + tfhd.length + tfdt.length + trunLength;
    const moofLength = 8 + mfhd.length + trafLength;
    const trun = box("trun", u32(0x000201), u32(frames.length), u32(moofLength + 8), sizes);
    parts.push(box("moof", mfhd, box("traf", tfhd, tfdt, trun)), box("mdat", concat(frames)));
  }
  return concat(parts);
}

/** Typed-array equality without vitest's element-by-element diffing, which is slow for millions of samples. */
export function sameSamples(a: Int16Array, b: Int16Array): boolean {
  return a.length === b.length && Buffer.from(a.buffer, a.byteOffset, a.byteLength).equals(Buffer.from(b.buffer, b.byteOffset, b.byteLength));
}

/** The fixture's packets sorted into speech and pause, by the time they cover. */
export function packetPools(
  packets: Uint8Array[],
  packetSeconds: number,
  firstPacketStart = 0,
): { speech: Uint8Array[]; quiet: Uint8Array[] } {
  const speech: Uint8Array[] = [];
  const quiet: Uint8Array[] = [];
  const pauses = pausesOf(FIXTURE_SPEECH, 6);
  packets.forEach((packet, i) => {
    const start = firstPacketStart + i * packetSeconds;
    const end = start + packetSeconds;
    if (FIXTURE_SPEECH.some(([s, e]) => start >= s + 0.1 && end <= e - 0.1)) speech.push(packet);
    else if (pauses.some(([s, e]) => start >= s + 0.15 && end <= e - 0.15)) quiet.push(packet);
  });
  return { speech, quiet };
}

/** A packet sequence that follows a speech schedule, cycling through the pools. */
export function scheduledPackets(
  pools: { speech: Uint8Array[]; quiet: Uint8Array[] },
  packetSeconds: number,
  speech: ReadonlyArray<readonly [number, number]>,
  durationSeconds: number,
): Uint8Array[] {
  const out: Uint8Array[] = [];
  let s = 0;
  let q = 0;
  for (let t = 0; t + packetSeconds <= durationSeconds; t += packetSeconds) {
    const middle = t + packetSeconds / 2;
    if (speech.some(([start, end]) => middle >= start && middle < end)) out.push(pools.speech[s++ % pools.speech.length]!);
    else out.push(pools.quiet[q++ % pools.quiet.length]!);
  }
  return out;
}

/** The 44-byte header of a 16-bit mono WAV of the given length, without its samples. */
export function encodeWavHeaderOnly(seconds: number, sampleRate: number): Uint8Array {
  const dataBytes = Math.round(seconds * sampleRate) * 2;
  const header = new Uint8Array(44 + dataBytes);
  const view = new DataView(header.buffer);
  header.set([0x52, 0x49, 0x46, 0x46], 0);
  view.setUint32(4, 36 + dataBytes, true);
  header.set([0x57, 0x41, 0x56, 0x45, 0x66, 0x6d, 0x74, 0x20], 8);
  view.setUint32(16, 16, true);
  view.setUint16(20, 1, true);
  view.setUint16(22, 1, true);
  view.setUint32(24, sampleRate, true);
  view.setUint32(28, sampleRate * 2, true);
  view.setUint16(32, 2, true);
  view.setUint16(34, 16, true);
  header.set([0x64, 0x61, 0x74, 0x61], 36);
  view.setUint32(40, dataBytes, true);
  return header;
}

/**
 * The same Opus packet made `extra` bytes longer with padding (RFC 6716,
 * section 3.2.5): codes 0-2 become the equivalent code 3 packet, which
 * decodes identically; an unpadded code 3 packet gets the padding flag.
 */
export function padOpusPacket(packet: Uint8Array, extra: number): Uint8Array {
  const toc = packet[0]!;
  const code = toc & 3;
  let count: number;
  let rest: Uint8Array;
  if (code === 3) {
    if (packet[1]! & 0x40) throw new Error("the packet is padded already");
    count = packet[1]! | 0x40;
    rest = packet.subarray(2);
  } else {
    count = code === 0 ? 0x41 : code === 1 ? 0x42 : 0xc2;
    rest = packet.subarray(1);
  }
  const lengthBytes: number[] = [];
  let padding = extra;
  // Each 255 adds 254 bytes of padding and one more length byte.
  while (padding > 254) {
    lengthBytes.push(255);
    padding -= 254;
  }
  lengthBytes.push(padding);
  const total = lengthBytes.reduce((sum, b) => sum + (b === 255 ? 254 : b), 0);
  return concat([Uint8Array.of((toc & 0xfc) | 3, count, ...lengthBytes), rest, new Uint8Array(total)]);
}
