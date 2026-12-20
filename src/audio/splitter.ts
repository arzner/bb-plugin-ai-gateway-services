// Silence-aware splitting of 16 kHz mono PCM into chunks the gateway accepts.
//
// OmniRoute rejects clips longer than 120 s, so chunks aim at 95 s and never
// exceed 110 s. Each cut is searched in [75 s, 110 s] after the previous one:
// the recording is measured in 50 ms RMS windows, windows close to the
// recording's own noise floor (its quietest 250 ms, digital silence aside)
// count as silence, and the cut goes in the middle of the quietest pause of
// at least 250 ms. A speaker who never
// pauses that long gets the cut in the quietest 150 ms of the search range.

import { encodeWav } from "./wav";

export interface SplitOptions {
  sampleRate?: number | undefined;
  /** Preferred chunk length; among equally quiet pauses the one nearest to it wins. */
  targetSeconds?: number | undefined;
  /** No chunk is longer than this. */
  maxSeconds?: number | undefined;
  /** No cut comes earlier than this after the previous one (the last chunk may be shorter). */
  minSeconds?: number | undefined;
  /** Shortest pause that counts as a silence. */
  minSilenceSeconds?: number | undefined;
  /** RMS analysis window. */
  windowSeconds?: number | undefined;
}

/** The gateway's 120 s limit, less a margin: no chunk may be longer, whatever the options say. */
export const SPLIT_MAX_SECONDS = 110;

type ResolvedSplitOptions = { [K in keyof SplitOptions]-?: Exclude<SplitOptions[K], undefined> };

export const SPLIT_DEFAULTS = {
  sampleRate: 16000,
  targetSeconds: 95,
  maxSeconds: 110,
  minSeconds: 75,
  minSilenceSeconds: 0.25,
  windowSeconds: 0.05,
} as const satisfies ResolvedSplitOptions;

/** How a chunk's end was chosen. */
export type CutKind = "silence" | "quietest" | "end";

export interface PcmChunk {
  index: number;
  /** First sample, inclusive. */
  start: number;
  /** Last sample, exclusive. Chunks are contiguous: each starts where the previous ends. */
  end: number;
  startSeconds: number;
  durationSeconds: number;
  cut: CutKind;
  /**
   * No window of the chunk rises above the silence threshold: a hint that
   * transcribing it would return nothing (or a speech model's hallucination).
   */
  silent: boolean;
  /** A view into the input samples. */
  samples: Int16Array;
}

export interface SilenceAnalysis {
  windowSize: number;
  /** RMS level of every window in dBFS. */
  levels: Float32Array;
  noiseFloorDb: number;
  speechLevelDb: number;
  thresholdDb: number;
}

const FLOOR_DB = -120;
const DIGITAL_SILENCE_DB = -100;
/** Speech must stand this far above the noise floor for pauses to be told apart from quiet words. */
const MIN_CONTRAST_DB = 15;
/** A pause's core: the windows within this much of its quietest one. */
const CORE_DB = 6;

function percentile(sorted: Float32Array, fraction: number): number {
  if (sorted.length === 0) return FLOOR_DB;
  return sorted[Math.min(sorted.length - 1, Math.floor(fraction * sorted.length))]!;
}

function windowLevels(samples: Int16Array, windowSize: number, levels: Float32Array, from: number, to: number): void {
  for (let w = from; w < to; w++) {
    const start = w * windowSize;
    const end = Math.min(samples.length, start + windowSize);
    let energy = 0;
    for (let i = start; i < end; i++) energy += samples[i]! * samples[i]!;
    const rms = Math.sqrt(energy / (end - start)) / 32768;
    levels[w] = rms > 0 ? Math.max(FLOOR_DB, 20 * Math.log10(rms)) : FLOOR_DB;
  }
}

function thresholds(levels: Float32Array, windowSize: number, windowSeconds: number): SilenceAnalysis {
  // Digital silence (exact zeros, common at the start of a recording) says nothing about the room.
  const audible = levels.filter((level) => level > DIGITAL_SILENCE_DB);
  const measured = audible.length > 0 ? audible : levels;
  const sorted = measured.slice().sort();
  // The noise floor is the quietest 250 ms: fluent dictation may pause for only a percent of the time.
  const span = Math.max(1, Math.round(0.25 / windowSeconds));
  let quietest = Infinity;
  let power = 0;
  for (let w = 0; w < measured.length; w++) {
    power += 10 ** (measured[w]! / 10);
    if (w >= span) power -= 10 ** (measured[w - span]! / 10);
    if (w >= span - 1) quietest = Math.min(quietest, power / Math.min(span, w + 1));
  }
  if (!Number.isFinite(quietest)) quietest = power / Math.max(1, measured.length);
  const noiseFloorDb = quietest > 0 ? Math.max(FLOOR_DB, 10 * Math.log10(quietest)) : FLOOR_DB;
  const speechLevelDb = percentile(sorted, 0.95);
  // Without clear contrast between floor and speech nothing above digital silence is a pause.
  const contrast = speechLevelDb - noiseFloorDb;
  // A quarter of the way from the noise floor to speech, but at least 6 dB and at most 15 dB above the floor.
  const margin = Math.min(15, Math.max(6, contrast * 0.25));
  const thresholdDb = contrast >= MIN_CONTRAST_DB ? noiseFloorDb + margin : DIGITAL_SILENCE_DB;
  return { windowSize, levels, noiseFloorDb, speechLevelDb, thresholdDb };
}

/** Measures the recording in RMS windows and derives its silence threshold. */
export function analyzeSilence(samples: Int16Array, sampleRate = 16000, windowSeconds = 0.05): SilenceAnalysis {
  const windowSize = Math.max(1, Math.round(sampleRate * windowSeconds));
  const levels = new Float32Array(Math.ceil(samples.length / windowSize));
  windowLevels(samples, windowSize, levels, 0, levels.length);
  return thresholds(levels, windowSize, windowSeconds);
}

/** `analyzeSilence` in slices of 10 s of audio, yielding to the event loop between them. */
async function analyzeSilenceInSlices(
  samples: Int16Array,
  sampleRate: number,
  windowSeconds: number,
  between: () => Promise<void>,
): Promise<SilenceAnalysis> {
  const windowSize = Math.max(1, Math.round(sampleRate * windowSeconds));
  const levels = new Float32Array(Math.ceil(samples.length / windowSize));
  const step = Math.max(1, Math.round(10 / windowSeconds));
  for (let w = 0; w < levels.length; w += step) {
    windowLevels(samples, windowSize, levels, w, Math.min(levels.length, w + step));
    await between();
  }
  return thresholds(levels, windowSize, windowSeconds);
}

interface Cut {
  position: number;
  kind: CutKind;
}

/**
 * The core of a run of quiet windows [start, end): the stretch around its
 * quietest window that stays within CORE_DB of it. A run can begin or end in
 * soft speech just under the threshold; the cut goes in the middle of the
 * core, and the core's level ranks the run against other pauses.
 */
function pauseCore(
  levels: Float32Array,
  start: number,
  end: number,
  windowSize: number,
): { level: number; position: number; length: number } {
  let quietest = start;
  for (let w = start + 1; w < end; w++) if (levels[w]! < levels[quietest]!) quietest = w;
  const limit = levels[quietest]! + CORE_DB;
  let first = quietest;
  let last = quietest + 1;
  while (first > start && levels[first - 1]! <= limit) first--;
  while (last < end && levels[last]! <= limit) last++;
  let power = 0;
  for (let w = first; w < last; w++) power += 10 ** (levels[w]! / 10);
  return {
    level: 10 * Math.log10(power / (last - first)),
    position: Math.round(((first + last) / 2) * windowSize),
    length: last - first,
  };
}

function findCut(analysis: SilenceAnalysis, cursor: number, options: ResolvedSplitOptions): Cut {
  const { windowSize, levels, thresholdDb } = analysis;
  const rate = options.sampleRate;
  const earliest = cursor + Math.round(options.minSeconds * rate);
  const latest = cursor + Math.round(options.maxSeconds * rate);
  const target = cursor + Math.round(options.targetSeconds * rate);
  // Windows lying entirely inside [earliest, latest].
  const firstWindow = Math.ceil(earliest / windowSize);
  const lastWindow = Math.min(levels.length, Math.floor(latest / windowSize)); // exclusive
  if (lastWindow <= firstWindow) return { position: latest, kind: "quietest" };

  const minRun = Math.max(1, Math.round(options.minSilenceSeconds / options.windowSeconds));
  let best: { level: number; position: number; length: number } | null = null;
  const candidates: Array<{ level: number; position: number; length: number }> = [];
  let runStart = -1;
  for (let w = firstWindow; w <= lastWindow; w++) {
    const silent = w < lastWindow && levels[w]! <= thresholdDb;
    if (silent) {
      if (runStart < 0) runStart = w;
      continue;
    }
    if (runStart >= 0) {
      // The whole quiet run must last 250 ms; its core only ranks it and places the cut.
      if (w - runStart >= minRun) {
        const candidate = pauseCore(levels, runStart, w, windowSize);
        candidates.push(candidate);
        if (!best || candidate.level < best.level) best = candidate;
      }
      runStart = -1;
    }
  }
  if (best) {
    // Pauses within 3 dB of the quietest are equally good; prefer the one nearest the target length.
    const quietest = best.level;
    let chosen = best;
    for (const candidate of candidates) {
      if (candidate.level > quietest + 3) continue;
      const distance = Math.abs(candidate.position - target);
      const chosenDistance = Math.abs(chosen.position - target);
      if (distance < chosenDistance || (distance === chosenDistance && candidate.length > chosen.length)) {
        chosen = candidate;
      }
    }
    return { position: Math.min(latest, Math.max(earliest, chosen.position)), kind: "silence" };
  }

  // No pause: the quietest 150 ms (three windows) of the range.
  let quietestWindow = firstWindow;
  let quietestLevel = Infinity;
  for (let w = firstWindow; w < lastWindow; w++) {
    let sum = 0;
    let n = 0;
    for (let k = Math.max(firstWindow, w - 1); k <= Math.min(lastWindow - 1, w + 1); k++) {
      sum += 10 ** (levels[k]! / 10);
      n++;
    }
    const level = sum / n;
    if (level < quietestLevel) {
      quietestLevel = level;
      quietestWindow = w;
    }
  }
  const position = Math.min(latest, quietestWindow * windowSize + Math.floor(windowSize / 2));
  return { position, kind: "quietest" };
}

function isSilent(analysis: SilenceAnalysis, start: number, end: number): boolean {
  const first = Math.floor(start / analysis.windowSize);
  const last = Math.min(analysis.levels.length, Math.ceil(end / analysis.windowSize));
  let loudest = FLOOR_DB;
  for (let w = first; w < last; w++) loudest = Math.max(loudest, analysis.levels[w]!);
  // Digital silence (a muted microphone) is silent whatever the rest of the recording does.
  if (loudest <= DIGITAL_SILENCE_DB) return true;
  // Otherwise silence needs clear contrast between floor and speech; steady audible input is never silent.
  return analysis.speechLevelDb - analysis.noiseFloorDb >= MIN_CONTRAST_DB && loudest <= analysis.thresholdDb;
}

function resolveOptions(options: SplitOptions): ResolvedSplitOptions {
  const defined = Object.fromEntries(Object.entries(options).filter(([, value]) => value !== undefined));
  const resolved: ResolvedSplitOptions = { ...SPLIT_DEFAULTS, ...defined };
  const { sampleRate, minSeconds, targetSeconds, maxSeconds, windowSeconds, minSilenceSeconds } = resolved;
  if (!(sampleRate > 0 && windowSeconds > 0 && minSilenceSeconds > 0)) throw new RangeError("Invalid split options.");
  if (!(minSeconds > 0 && minSeconds <= targetSeconds && targetSeconds <= maxSeconds)) {
    throw new RangeError("Split options need 0 < minSeconds <= targetSeconds <= maxSeconds.");
  }
  if (maxSeconds > SPLIT_MAX_SECONDS) throw new RangeError(`maxSeconds may not exceed ${SPLIT_MAX_SECONDS} s.`);
  if (maxSeconds * sampleRate < 2 * windowSeconds * sampleRate) throw new RangeError("maxSeconds is too short.");
  return resolved;
}

function cutChunks(samples: Int16Array, analysis: SilenceAnalysis, resolved: ResolvedSplitOptions): PcmChunk[] {
  const rate = resolved.sampleRate;
  const maxSamples = Math.floor(resolved.maxSeconds * rate);
  const chunks: PcmChunk[] = [];
  let cursor = 0;
  while (cursor < samples.length) {
    let cut: Cut;
    if (samples.length - cursor <= maxSamples) cut = { position: samples.length, kind: "end" };
    else cut = findCut(analysis, cursor, resolved);
    // Never stall, never exceed the maximum.
    const end = Math.min(samples.length, Math.max(cursor + 1, Math.min(cut.position, cursor + maxSamples)));
    chunks.push({
      index: chunks.length,
      start: cursor,
      end,
      startSeconds: cursor / rate,
      durationSeconds: (end - cursor) / rate,
      cut: cut.kind,
      silent: isSilent(analysis, cursor, end),
      samples: samples.subarray(cursor, end),
    });
    cursor = end;
  }
  return chunks;
}

/**
 * Splits 16 kHz mono PCM into contiguous chunks of at most `maxSeconds`
 * (110 s, also the most it may be set to), cut in pauses. The chunks cover
 * every sample exactly once.
 */
export function splitPcm(samples: Int16Array, options: SplitOptions = {}): PcmChunk[] {
  const resolved = resolveOptions(options);
  return cutChunks(samples, analyzeSilence(samples, resolved.sampleRate, resolved.windowSeconds), resolved);
}

/** `splitPcm` with the silence analysis done in slices; `between` runs between them (yield, check a signal). */
export async function splitPcmInSlices(
  samples: Int16Array,
  options: SplitOptions,
  between: () => Promise<void>,
): Promise<PcmChunk[]> {
  const resolved = resolveOptions(options);
  const analysis = await analyzeSilenceInSlices(samples, resolved.sampleRate, resolved.windowSeconds, between);
  return cutChunks(samples, analysis, resolved);
}

export interface WavChunk {
  index: number;
  /** `chunk-001.wav`, `chunk-002.wav`, ... */
  name: string;
  startSeconds: number;
  durationSeconds: number;
  cut: CutKind;
  silent: boolean;
  /** A 44-byte RIFF header followed by 16 kHz mono 16-bit PCM. */
  wav: Uint8Array;
}

/** Wraps a chunk in a WAV file named after its position. */
export function chunkToWav(chunk: PcmChunk, sampleRate = 16000): WavChunk {
  return {
    index: chunk.index,
    name: `chunk-${String(chunk.index + 1).padStart(3, "0")}.wav`,
    startSeconds: chunk.startSeconds,
    durationSeconds: chunk.durationSeconds,
    cut: chunk.cut,
    silent: chunk.silent,
    wav: encodeWav(chunk.samples, sampleRate),
  };
}
