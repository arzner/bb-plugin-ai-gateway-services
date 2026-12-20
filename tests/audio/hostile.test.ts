// Damaged and hostile inputs: the work and memory a recording can cause are
// bounded by the length limit, and malformed structures fail with typed errors.

import { describe, expect, it } from "vitest";
import { AudioDecodeError, decodeAudio, demuxAudio, planTranscription, splitPcm, splitRecording } from "../../src/audio";
import {
  buildFragmentedMp4,
  buildProgressiveMp4,
  buildWebm,
  concat,
  fixture,
  levelsDb,
  packetData,
  sameSamples,
  speechLike,
  toInt16,
} from "./helpers";

const aacTrack = () => demuxAudio(fixture("aac-lc-48k-mono.m4a"));
const aac = () => ({ audioSpecificConfig: aacTrack().codecPrivate as Uint8Array, sampleRate: 48000, channels: 1 });

async function settles(promise: Promise<unknown>, ms: number): Promise<{ error: unknown; elapsed: number }> {
  const started = performance.now();
  let error: unknown = null;
  try {
    await promise;
  } catch (caught) {
    error = caught;
  }
  const elapsed = performance.now() - started;
  expect(elapsed).toBeLessThan(ms);
  return { error, elapsed };
}

describe("MP4 sample tables and fragments", () => {
  it("decodes a well-formed progressive file written by the test writer", async () => {
    const frames = packetData(aacTrack());
    const decoded = await decodeAudio(buildProgressiveMp4({ ...aac(), frames }));
    const reference = await decodeAudio(buildFragmentedMp4({ ...aac(), frames }));
    expect(sameSamples(decoded.samples, reference.samples)).toBe(true);
  });

  it("does not expand a sample table that claims four billion samples", async () => {
    const frames = packetData(aacTrack());
    const hostile = buildProgressiveMp4({ ...aac(), frames, tables: { constantSize: 1, sampleCount: 0xffffffff, samplesPerChunk: 0xffffffff, chunkOffsets: [0] } });
    const { error } = await settles(decodeAudio(hostile), 3000);
    expect(error).toBeInstanceOf(AudioDecodeError);
    await settles(planTranscription(hostile), 1000);
  });

  it("refuses chunk offsets that read the same data again and again", async () => {
    const frames = packetData(aacTrack());
    const all = concat(frames).length;
    // 2000 chunks, each one sample spanning the whole media data.
    const hostile = buildProgressiveMp4({ ...aac(), frames, tables: { constantSize: all, sampleCount: 2000, chunkOffsets: new Array(2000).fill(0) } });
    const { error } = await settles(decodeAudio(hostile), 3000);
    expect(error).toMatchObject({ code: "corrupt", message: "The MP4 sample tables point at the same data more than once." });
  });

  it("refuses chunk offsets outside the media data", async () => {
    const frames = packetData(aacTrack());
    const hostile = buildProgressiveMp4({ ...aac(), frames, tables: { chunkOffsets: [-200], samplesPerChunk: frames.length } });
    await expect(decodeAudio(hostile)).rejects.toMatchObject({ code: "corrupt", message: "An MP4 sample lies outside the media data." });
  });

  it("refuses fragment data outside the fragment's media data", async () => {
    const good = buildFragmentedMp4({ ...aac(), frames: packetData(aacTrack()) });
    const bad = good.slice();
    // The first trun's data offset (after its flags and count) pointing before the moof.
    const trun = Buffer.from(bad).indexOf("trun");
    new DataView(bad.buffer).setInt32(trun + 4 + 8, -5000);
    await expect(decodeAudio(bad)).rejects.toMatchObject({ code: "corrupt", message: "An MP4 fragment's sample lies outside its media data." });
  });

  it("uses each track's own defaults to step over a preceding video track's data", async () => {
    const frames = packetData(aacTrack());
    const plain = await decodeAudio(buildFragmentedMp4({ ...aac(), frames }));
    const withVideo = await decodeAudio(buildFragmentedMp4({ ...aac(), frames, videoFirst: { defaultSize: 333 } }));
    expect(sameSamples(withVideo.samples, plain.samples)).toBe(true);
  });

  it("applies the edit list: delay, priming and duration", async () => {
    const frames = packetData(aacTrack());
    const full = await decodeAudio(buildProgressiveMp4({ ...aac(), frames, edits: [{ duration: 6000, mediaTime: 1024 }] }));
    const cut = buildProgressiveMp4({ ...aac(), frames, edits: [{ duration: 2000, mediaTime: 1024 }] });
    const short = await decodeAudio(cut);
    expect(short.durationSeconds).toBeCloseTo(2, 6);
    expect(sameSamples(short.samples, full.samples.subarray(0, 32000))).toBe(true);
    expect((await planTranscription(cut)).durationSeconds).toBeCloseTo(2, 6);

    const delayed = await decodeAudio(buildProgressiveMp4({ ...aac(), frames, edits: [{ duration: 500, mediaTime: -1 }, { duration: 6000, mediaTime: 1024 }] }));
    expect(delayed.durationSeconds).toBeCloseTo(6.5, 6);
    expect(Math.max(...delayed.samples.subarray(0, 8000).map(Math.abs))).toBe(0);
    expect(sameSamples(delayed.samples.subarray(8000), full.samples)).toBe(true);
  });

  it("refuses edit lists it would play differently from browsers", async () => {
    const frames = packetData(aacTrack());
    const twoEdits = buildProgressiveMp4({ ...aac(), frames, edits: [{ duration: 1000, mediaTime: 1024 }, { duration: 1000, mediaTime: 96000 }] });
    const slow = buildProgressiveMp4({ ...aac(), frames, edits: [{ duration: 6000, mediaTime: 1024, rate: 0x8000 }] });
    for (const file of [twoEdits, slow]) {
      await expect(decodeAudio(file)).rejects.toMatchObject({ code: "unsupported_format" });
      expect(await planTranscription(file)).toMatchObject({ path: "unsupported", canSplit: false });
    }
  });
});

describe("WebM tracks and timing", () => {
  const opus = () => demuxAudio(fixture("chrome-159-opus.webm"));
  const opusSpec = () => ({ codecId: "A_OPUS", codecPrivate: opus().codecPrivate, sampleRate: 48000, channels: 1, frameMs: 60, frames: packetData(opus()) });

  it("reads only the selected track among many", async () => {
    const plain = await decodeAudio(buildWebm(opusSpec()));
    const crowded = await decodeAudio(buildWebm({ ...opusSpec(), decoyTracks: 40 }));
    expect(sameSamples(crowded.samples, plain.samples)).toBe(true);
    await expect(decodeAudio(buildWebm({ ...opusSpec(), decoyTracks: 100 }))).rejects.toMatchObject({ code: "corrupt", message: "The WebM file declares too many tracks." });
  });

  it("fills a real gap between blocks with silence, but not capture jitter", async () => {
    const spec = opusSpec();
    const jitter = spec.frames.map((_, i) => i * 60 + (i % 2 === 0 ? 3 : -3));
    const jittered = await decodeAudio(buildWebm({ ...spec, timesMs: jitter }));
    expect(jittered.durationSeconds).toBeCloseTo(6, 6);
    const gapped = spec.frames.map((_, i) => i * 60 + (i >= 50 ? 2000 : 0));
    const decoded = await decodeAudio(buildWebm({ ...spec, timesMs: gapped }));
    expect(decoded.durationSeconds).toBeCloseTo(8, 6);
    const levels = levelsDb(decoded.samples, 1600);
    for (let t = 3.05; t < 4.95; t += 0.1) expect(levels[Math.floor(t * 10)], `${t.toFixed(2)} s`).toBe(-100);
  });

  it("drops DiscardPadding at the end and, when negative, at the start of a block", async () => {
    const spec = opusSpec();
    const last = spec.frames.length - 1;
    const plain = await decodeAudio(buildWebm(spec));
    const endTrimmed = await decodeAudio(buildWebm({ ...spec, discardPaddingNs: { [last]: 20_000_000 } }));
    expect(endTrimmed.samples.length).toBe(plain.samples.length - 320);
    expect(sameSamples(endTrimmed.samples, plain.samples.subarray(0, plain.samples.length - 320))).toBe(true);
    const startTrimmed = await decodeAudio(buildWebm({ ...spec, discardPaddingNs: { 0: -10_000_000 } }));
    expect(sameSamples(startTrimmed.samples, plain.samples.subarray(160))).toBe(true);
  });

  it("refuses sample rates and channel layouts it must not size buffers from", async () => {
    const pcm = new Uint8Array(toInt16(speechLike(16000, 0.2, [[0.05, 0.15]])).buffer);
    const spec = { codecId: "A_PCM/INT/LIT", sampleRate: 16000, channels: 1, bitDepth: 16, frameMs: 200, frames: [pcm] };
    for (const bad of [{ sampleRate: 1e9 }, { sampleRate: 1000 }, { sampleRate: 44100.5 }, { channels: 300 }]) {
      const file = buildWebm({ ...spec, ...bad });
      const { error } = await settles(decodeAudio(file), 500);
      expect(error, JSON.stringify(bad)).toMatchObject({ code: "unsupported_codec" });
      expect(await planTranscription(file)).toMatchObject({ path: "unsupported" });
    }
  });
});

describe("Opus output gain", () => {
  it("applies the header gain of OpusHead (WebM, Ogg) and dOps (MP4)", async () => {
    // -6.02 dB in Q7.8: OpusHead stores it little-endian, dOps big-endian.
    const track = demuxAudio(fixture("chrome-159-opus.webm"));
    const headBytes = (track.codecPrivate as Uint8Array).slice();
    new DataView(headBytes.buffer).setInt16(16, Math.round(-6.0206 * 256), true);
    const spec = { codecId: "A_OPUS", sampleRate: 48000, channels: 1, frameMs: 60, frames: packetData(track) };
    const webmPlain = await decodeAudio(buildWebm({ ...spec, codecPrivate: track.codecPrivate }));
    const webmQuiet = await decodeAudio(buildWebm({ ...spec, codecPrivate: headBytes }));
    expect(ratio(webmQuiet.samples, webmPlain.samples)).toBeCloseTo(0.5, 2);

    const mp4 = fixture("chrome-159-opus-fragmented.mp4").slice();
    const dOps = Buffer.from(mp4).indexOf("dOps");
    new DataView(mp4.buffer).setInt16(dOps + 4 + 8, Math.round(-6.0206 * 256));
    const mp4Plain = await decodeAudio(fixture("chrome-159-opus-fragmented.mp4"));
    expect(ratio((await decodeAudio(mp4)).samples, mp4Plain.samples)).toBeCloseTo(0.5, 2);
  });
});

function ratio(quiet: Int16Array, loud: Int16Array): number {
  let a = 0;
  let b = 0;
  for (let i = 0; i < loud.length; i++) {
    a += quiet[i]! * quiet[i]!;
    b += loud[i]! * loud[i]!;
  }
  return Math.sqrt(a / b);
}

describe("Ogg chains", () => {
  it("refuses a chained file instead of decoding only its first link", async () => {
    const chained = concat([fixture("opus-48k-mono.ogg"), fixture("vorbis-22k-stereo.ogg")]);
    await expect(decodeAudio(chained)).rejects.toMatchObject({ code: "unsupported_format", message: "Chained Ogg files (several recordings in a row) are not supported." });
    expect(await planTranscription(chained)).toMatchObject({ path: "unsupported", canSplit: false });
  });
});

describe("chunk limits", () => {
  it("never makes chunks longer than 110 s, whatever the options", async () => {
    const samples = toInt16(speechLike(16000, 140, [[0, 140]], 3, false));
    expect(() => splitPcm(samples, { maxSeconds: 135 })).toThrow(RangeError);
    await expect(splitRecording(buildWebm({ codecId: "A_PCM/INT/LIT", sampleRate: 16000, channels: 1, bitDepth: 16, frameMs: 1000, frames: [new Uint8Array(samples.buffer)] }), { maxSeconds: 135 })).rejects.toThrow(RangeError);
  });
});
