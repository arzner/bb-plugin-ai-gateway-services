import { describe, expect, it } from "vitest";
import { analyzeSilence, chunkToWav, parseWavHeader, splitPcm, SPLIT_DEFAULTS, type PcmChunk } from "../../src/audio";
import { pausedSchedule, pausesOf, sameSamples, speechLike, toInt16 } from "./helpers";

const RATE = 16000;

function expectContiguous(chunks: PcmChunk[], samples: Int16Array): void {
  expect(chunks[0]!.start).toBe(0);
  for (let i = 1; i < chunks.length; i++) expect(chunks[i]!.start).toBe(chunks[i - 1]!.end);
  expect(chunks.at(-1)!.end).toBe(samples.length);
  // Nothing lost, nothing duplicated: the chunks are the recording.
  const joined = new Int16Array(chunks.reduce((n, c) => n + c.samples.length, 0));
  let offset = 0;
  for (const chunk of chunks) {
    joined.set(chunk.samples, offset);
    offset += chunk.samples.length;
  }
  expect(sameSamples(joined, samples)).toBe(true);
}

function expectWithinLimits(chunks: PcmChunk[]): void {
  chunks.forEach((chunk, i) => {
    expect(chunk.durationSeconds, `chunk ${i}`).toBeLessThanOrEqual(110);
    if (i < chunks.length - 1) expect(chunk.durationSeconds, `chunk ${i}`).toBeGreaterThanOrEqual(75);
  });
}

describe("splitPcm", () => {
  it("cuts a 5-minute recording inside its pauses into chunks of at most 110 s", () => {
    const speech = pausedSchedule(300);
    const pauses = pausesOf(speech, 300);
    const samples = toInt16(speechLike(RATE, 300, speech, 21));
    const chunks = splitPcm(samples);
    expect(chunks.length).toBeGreaterThanOrEqual(3);
    expect(chunks.length).toBeLessThanOrEqual(4);
    expectContiguous(chunks, samples);
    expectWithinLimits(chunks);
    for (const chunk of chunks.slice(0, -1)) {
      const cut = chunk.end / RATE;
      expect(chunk.cut).toBe("silence");
      const pause = pauses.find(([start, end]) => cut > start && cut < end);
      expect(pause, `cut at ${cut.toFixed(2)} s`).toBeDefined();
      // In the middle of the pause, away from the words on either side.
      const [start, end] = pause as [number, number];
      expect(cut - start).toBeGreaterThan(0.1);
      expect(end - cut).toBeGreaterThan(0.1);
    }
    expect(chunks.at(-1)!.cut).toBe("end");
    expect(chunks.every((chunk) => !chunk.silent)).toBe(true);
  });

  it("falls back to the quietest moment when the speaker never pauses", () => {
    const samples = toInt16(speechLike(RATE, 300, [[0, 300]], 22));
    const chunks = splitPcm(samples);
    expectContiguous(chunks, samples);
    expectWithinLimits(chunks);
    for (const chunk of chunks.slice(0, -1)) expect(chunk.cut).toBe("quietest");
    // The syllable envelope is quietest every 250 ms; the cut lands in such a trough.
    const levels = analyzeSilence(samples).levels;
    for (const chunk of chunks.slice(0, -1)) {
      const window = Math.floor(chunk.end / 800);
      const around = levels.slice(window - 10, window + 10);
      expect(levels[window]).toBeLessThanOrEqual(Math.min(...around) + 1);
    }
  });

  it("keeps a recording of up to 110 s whole", () => {
    for (const seconds of [0.5, 30, 110]) {
      const samples = toInt16(speechLike(RATE, seconds, [[0.1, seconds - 0.1]], 23));
      const chunks = splitPcm(samples);
      expect(chunks).toHaveLength(1);
      expect(chunks[0]).toMatchObject({ start: 0, end: samples.length, cut: "end", startSeconds: 0 });
    }
    const justOver = toInt16(speechLike(RATE, 110.001, [[0.1, 110]], 23));
    expect(splitPcm(justOver)).toHaveLength(2);
    expect(splitPcm(new Int16Array(0))).toEqual([]);
  });

  it("prefers the pause nearest 95 s among equally quiet ones", () => {
    const speech: Array<[number, number]> = [
      [0, 80],
      [80.6, 96],
      [96.6, 108],
      [108.6, 200],
    ];
    const samples = toInt16(speechLike(RATE, 200, speech, 24));
    const first = splitPcm(samples)[0]!;
    expect(first.end / RATE).toBeGreaterThan(96);
    expect(first.end / RATE).toBeLessThan(96.6);
  });

  it("prefers a clearly quieter pause over one nearer the target", () => {
    const speech: Array<[number, number]> = [
      [0, 80],
      [80.6, 95],
      [95.6, 200],
    ];
    const clean = speechLike(RATE, 200, speech, 25);
    // Fill the pause at 95 s with a hum 30 dB above the room noise.
    for (let i = Math.round(95 * RATE); i < Math.round(95.6 * RATE); i++) clean[i]! += 0.016 * Math.sin(i * 0.3);
    const first = splitPcm(toInt16(clean))[0]!;
    expect(first.end / RATE).toBeGreaterThan(80);
    expect(first.end / RATE).toBeLessThan(80.6);
  });

  it("ignores pauses shorter than 250 ms", () => {
    const speech: Array<[number, number]> = [];
    // 150 ms gaps every 5 s, and one 400 ms gap at 100 s.
    for (let t = 0; t < 200; t += 5) speech.push([t, t + 4.85]);
    speech.splice(20, 1, [100, 104.85]);
    speech[19] = [95, 99.6];
    const samples = toInt16(speechLike(RATE, 200, speech, 26));
    const first = splitPcm(samples)[0]!;
    expect(first.cut).toBe("silence");
    expect(first.end / RATE).toBeGreaterThan(99.6);
    expect(first.end / RATE).toBeLessThan(100);
  });

  it("qualifies a pause by its whole length, not by its quietest core", () => {
    // A 1 s pause whose quietest part is one 50 ms window of digital silence, and a 150 ms dip later.
    const signal = speechLike(RATE, 200, [[0, 85], [86, 100], [100.15, 200]], 32);
    signal.fill(0, Math.round(85.5 * RATE), Math.round(85.55 * RATE));
    const first = splitPcm(toInt16(signal))[0]!;
    expect(first.cut).toBe("silence");
    expect(first.end / RATE).toBeGreaterThan(85);
    expect(first.end / RATE).toBeLessThan(86);
  });

  it("flags chunks that hold nothing but room noise", () => {
    const samples = toInt16(speechLike(RATE, 330, [[1, 100], [260, 329]], 27));
    const chunks = splitPcm(samples);
    expectContiguous(chunks, samples);
    const silent = chunks.filter((chunk) => chunk.silent);
    expect(silent.length).toBeGreaterThanOrEqual(1);
    for (const chunk of silent) {
      expect(chunk.startSeconds).toBeGreaterThanOrEqual(100);
      expect(chunk.startSeconds + chunk.durationSeconds).toBeLessThanOrEqual(260);
    }
    expect(chunks[0]!.silent).toBe(false);
    expect(chunks.at(-1)!.silent).toBe(false);
  });

  it("is not thrown off by digital silence at the start", () => {
    const speech = pausedSchedule(240, 31).map(([s, e]) => [s + 20, Math.min(e + 20, 259)] as [number, number]);
    const signal = speechLike(RATE, 260, speech, 28);
    signal.fill(0, 0, 20 * RATE);
    const samples = toInt16(signal);
    const pauses = pausesOf(speech, 260);
    const chunks = splitPcm(samples);
    expectWithinLimits(chunks);
    for (const chunk of chunks.slice(0, -1)) {
      const cut = chunk.end / RATE;
      expect(chunk.cut).toBe("silence");
      expect(pauses.some(([start, end]) => cut > start && cut < end), `cut at ${cut.toFixed(2)} s`).toBe(true);
    }
  });

  it("measures a noise floor and threshold that separate pauses from speech", () => {
    const samples = toInt16(speechLike(RATE, 300, pausedSchedule(300), 29));
    const analysis = analyzeSilence(samples);
    expect(analysis.windowSize).toBe(800);
    expect(analysis.noiseFloorDb).toBeLessThan(-65);
    expect(analysis.speechLevelDb).toBeGreaterThan(-20);
    expect(analysis.thresholdDb).toBeGreaterThan(analysis.noiseFloorDb + 5);
    expect(analysis.thresholdDb).toBeLessThan(-45);
  });

  it("honours custom limits and rejects inconsistent ones", () => {
    const samples = toInt16(speechLike(RATE, 120, pausedSchedule(120, 5), 30));
    const chunks = splitPcm(samples, { minSeconds: 20, targetSeconds: 25, maxSeconds: 30 });
    expectContiguous(chunks, samples);
    for (const chunk of chunks) expect(chunk.durationSeconds).toBeLessThanOrEqual(30);
    expect(() => splitPcm(samples, { minSeconds: 100, maxSeconds: 90 })).toThrow(RangeError);
    expect(() => splitPcm(samples, { windowSeconds: 0 })).toThrow(RangeError);
    const defaults = splitPcm(samples).map((c) => c.end);
    expect(splitPcm(samples, { targetSeconds: undefined }).map((c) => c.end)).toEqual(defaults);
    expect(SPLIT_DEFAULTS).toMatchObject({ targetSeconds: 95, maxSeconds: 110, minSeconds: 75, minSilenceSeconds: 0.25 });
  });
});

describe("chunkToWav", () => {
  it("wraps each chunk in a 44-byte WAV header named after its position", () => {
    const samples = toInt16(speechLike(RATE, 250, pausedSchedule(250, 7), 31));
    const wavs = splitPcm(samples).map((chunk) => chunkToWav(chunk));
    expect(wavs.map((w) => w.name)).toEqual(wavs.map((_, i) => `chunk-00${i + 1}.wav`));
    let offset = 0;
    for (const wav of wavs) {
      const info = parseWavHeader(wav.wav);
      expect(info).toMatchObject({ dataOffset: 44, channels: 1, sampleRate: 16000, bitsPerSample: 16 });
      expect(info.durationSeconds).toBeCloseTo(wav.durationSeconds, 9);
      expect(wav.wav.length).toBeLessThanOrEqual(44 + 110 * 16000 * 2);
      const body = new Int16Array(wav.wav.slice(44).buffer);
      expect(sameSamples(body, samples.subarray(offset, offset + body.length))).toBe(true);
      offset += body.length;
    }
    expect(offset).toBe(samples.length);
  });
});
