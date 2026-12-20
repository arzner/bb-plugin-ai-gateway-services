// Damaged and hostile inputs: the work and memory a recording can cause are
// bounded by the length limit, and malformed structures fail with typed errors.

import { describe, expect, it } from "vitest";
import { perfLimit, PROMPT_MS } from "../helpers/perf";
import { AudioDecodeError, decodeAudio, demuxAudio, planTranscription, splitPcm, splitRecording } from "../../src/audio";
import {
  buildFragmentedMp4,
  buildOgg,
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
  // Hostile input must end quickly, not run away: `ms` is the quiet-machine bound, the loose one only catches a runaway.
  expect(elapsed).toBeLessThan(perfLimit(ms, Math.max(ms * 20, PROMPT_MS)));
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

describe("second review", () => {
  const frames = () => packetData(aacTrack());

  it("steps over a preceding track's huge runs without walking them (truncated fMP4)", async () => {
    const file = buildFragmentedMp4({ ...aac(), frames: frames(), videoFirst: { defaultSize: 333 } }).slice();
    const view = new DataView(file.buffer);
    const trun = Buffer.from(file).indexOf("trun");
    view.setUint32(trun + 8, 0x7fffffff); // the video trun's sample count
    const mdat = Buffer.from(file).indexOf("mdat");
    view.setUint32(mdat - 4, 0x7fffffff); // the media data claims 2 GB
    const cut = file.subarray(0, Math.floor(file.length * 0.6));
    await settles(planTranscription(cut), 200);
    await settles(decodeAudio(cut), 500);
    const controller = new AbortController();
    const pending = decodeAudio(cut, { signal: controller.signal });
    controller.abort();
    await expect(pending).rejects.toMatchObject({ name: "AbortError" });
  });

  it("refuses an edit list that holds only an empty edit", async () => {
    const file = buildProgressiveMp4({ ...aac(), frames: frames(), edits: [{ duration: 500, mediaTime: -1 }] });
    await expect(decodeAudio(file)).rejects.toMatchObject({ code: "unsupported_format" });
    expect(await planTranscription(file)).toMatchObject({ path: "unsupported" });
  });

  it("reads thousands of one-frame fragments behind an empty init table", async () => {
    const many = Array.from({ length: 15 }, () => frames()).flat().slice(0, 4245);
    const file = buildFragmentedMp4({ ...aac(), frames: many, framesPerFragment: 1 });
    const decoded = await decodeAudio(file);
    expect(decoded.durationSeconds).toBeCloseTo((4245 * 1024) / 48000, 2);
    const plan = await planTranscription(file);
    expect(plan).toMatchObject({ path: "fast", reason: "short" });
    expect(plan.durationSeconds).toBeCloseTo((4245 * 1024) / 48000, 2);
  });

  it("applies Ogg Opus end trimming from the last page's granule position", async () => {
    const track = demuxAudio(fixture("opus-48k-mono.ogg"));
    const tags = new TextEncoder().encode("OpusTags\x05\0\0\0tests\0\0\0\0");
    const packets = packetData(track);
    // One audio page with 6 s of packets, ending at granule 4 s.
    const trimmed = buildOgg([track.codecPrivate as Uint8Array, tags, ...packets], { finalGranule: 4 * 48000 });
    expect((await decodeAudio(trimmed)).durationSeconds).toBeCloseTo(4, 6);
    expect((await planTranscription(trimmed)).durationSeconds).toBeCloseTo(4, 6);
    // An end position before the previous page's cannot be a trim of the last page.
    const backwards = buildOgg([track.codecPrivate as Uint8Array, tags, ...packets], {
      maxSegmentsPerPage: 50,
      pageGranule: (completed) => completed * 2880,
      finalGranule: 100000,
    });
    await expect(decodeAudio(backwards)).rejects.toMatchObject({ code: "corrupt", message: "The Ogg Opus end position lies before its last page." });
  });

  it("spreads a laced block's DiscardPadding over its frames in planning and decoding alike", async () => {
    const samples = toInt16(speechLike(16000, 0.06, [[0, 0.06]], 4, false));
    const bytes = new Uint8Array(samples.buffer);
    const laced = [bytes.subarray(0, 640), bytes.subarray(640, 1280), bytes.subarray(1280, 1920)];
    const file = buildWebm({ codecId: "A_PCM/INT/LIT", sampleRate: 16000, channels: 1, bitDepth: 16, frameMs: 60, frames: laced, laced: "xiph", discardPaddingNs: { 0: 30_000_000 } });
    const decoded = await decodeAudio(file);
    expect(decoded.samples.length).toBe(480);
    expect(sameSamples(decoded.samples, samples.subarray(0, 480))).toBe(true);
    expect((await planTranscription(file)).durationSeconds).toBeCloseTo(0.03, 6);
  });

  it("normalises near-integral rates and refuses what the decoder would refuse, already when planning", async () => {
    const pcm = new Uint8Array(toInt16(speechLike(48000, 0.2, [[0.05, 0.15]])).buffer);
    const spec = { codecId: "A_PCM/INT/LIT", channels: 1, bitDepth: 16, frameMs: 200, frames: [pcm] };
    const nearly = buildWebm({ ...spec, sampleRate: 48000.001 });
    expect(await planTranscription(nearly)).toMatchObject({ path: "fast", canSplit: true });
    expect((await decodeAudio(nearly)).durationSeconds).toBeCloseTo(0.2, 6);
    for (const [name, asc] of [
      ["960-sample frames", Uint8Array.of(0x11, 0x8c)],
      ["AAC Main", Uint8Array.of(0x09, 0x88)],
    ] as const) {
      const file = buildProgressiveMp4({ audioSpecificConfig: asc, sampleRate: 48000, channels: 1, frames: frames() });
      expect(await planTranscription(file), name).toMatchObject({ path: "unsupported", canSplit: false, error: { code: "unsupported_codec" } });
      await expect(decodeAudio(file), name).rejects.toMatchObject({ code: "unsupported_codec" });
    }
  });

  it("counts the length limit on playable audio, and packets against a separate work budget", async () => {
    const edited = buildProgressiveMp4({ ...aac(), frames: frames(), edits: [{ duration: 2000, mediaTime: 1024 }] });
    expect((await decodeAudio(edited, { maxDurationSeconds: 4 })).durationSeconds).toBeCloseTo(2, 6);
    // 2.5 s of PCM in 0.5 ms blocks: 5000 packets.
    const samples = toInt16(speechLike(16000, 2.5, [[0.5, 2]], 5, false));
    const bytes = new Uint8Array(samples.buffer);
    const tiny = Array.from({ length: 5000 }, (_, i) => bytes.subarray(i * 16, i * 16 + 16));
    const file = buildWebm({ codecId: "A_PCM/INT/LIT", sampleRate: 16000, channels: 1, bitDepth: 16, frameMs: 0.5, frames: tiny });
    const decoded = await decodeAudio(file, { maxDurationSeconds: 3 });
    expect(sameSamples(decoded.samples, samples)).toBe(true);
  });

  it("honours an abort issued right after planning or decoding starts, also inside a long gap", async () => {
    const controller = new AbortController();
    const planning = planTranscription(fixture("chrome-159-opus.webm"), { signal: controller.signal });
    controller.abort();
    await expect(planning).rejects.toMatchObject({ name: "AbortError" });

    const wavController = new AbortController();
    const wavPlanning = planTranscription(fixture("chrome-159-pcm.webm"), { signal: wavController.signal });
    wavController.abort();
    await expect(wavPlanning).rejects.toMatchObject({ name: "AbortError" });

    // Two 48 kHz blocks 20 minutes apart: the gap is resampled silence, written in slices.
    const block = new Uint8Array(new Int16Array(4800).fill(1000).buffer);
    const gapped = buildWebm({ codecId: "A_PCM/INT/LIT", sampleRate: 48000, channels: 1, bitDepth: 16, frameMs: 100, frames: [block, block], timesMs: [0, 1_200_000] });
    const gapController = new AbortController();
    const decoding = decodeAudio(gapped, { signal: gapController.signal });
    setTimeout(() => gapController.abort(), 30);
    const { error } = await settles(decoding, 400);
    expect(error).toMatchObject({ name: "AbortError" });
  });
});

describe("third review", () => {
  const frames = () => packetData(aacTrack());

  it("refuses sample-to-chunk runs that do not move forward", async () => {
    const many = frames();
    for (const [name, stsc, code] of [
      ["empty run", [[1, 0, 1], [2, 1, 1]], "corrupt"],
      ["run going back", [[1, 1, 1], [5, 1, 1], [3, 1, 1]], "corrupt"],
      ["not starting at chunk 1", [[2, 1, 1]], "corrupt"],
      ["second sample description", [[1, 1, 2]], "unsupported_format"],
    ] as const) {
      const file = buildProgressiveMp4({ ...aac(), frames: many, stsc: stsc.map((r) => [...r] as [number, number, number]) });
      const { error } = await settles(decodeAudio(file), 300);
      expect(error, name).toMatchObject({ code });
      expect(await planTranscription(file), name).toMatchObject({ path: "unsupported" });
    }
  });

  it("refuses a huge codec identifier without converting it", async () => {
    const opus = demuxAudio(fixture("chrome-159-opus.webm"));
    const huge = "A_OPUS" + "X".repeat(5_000_000);
    const file = buildWebm({ codecId: huge, codecPrivate: opus.codecPrivate, sampleRate: 48000, channels: 1, frameMs: 60, frames: packetData(opus) });
    const { error } = await settles(decodeAudio(file), 300);
    expect(error).toMatchObject({ code: "corrupt", message: "The WebM codec identifier is too long." });
    // NUL padding after a real identifier is fine.
    const padded = buildWebm({ codecId: "A_OPUS\0\0\0", codecPrivate: opus.codecPrivate, sampleRate: 48000, channels: 1, frameMs: 60, frames: packetData(opus) });
    expect((await decodeAudio(padded)).durationSeconds).toBeCloseTo(6, 6);
  });

  it("decodes a recording exactly at the length limit", async () => {
    // A 2 s edit of a 6 s track, limit 2 s: the output is clipped at the edit, not refused.
    const edited = buildProgressiveMp4({ ...aac(), frames: frames(), edits: [{ duration: 2000, mediaTime: 1024 }] });
    expect((await decodeAudio(edited, { maxDurationSeconds: 2 })).durationSeconds).toBeCloseTo(2, 6);
    // 6 s of Ogg Opus trimmed to 4 s by its end granule, limit 4 s.
    const track = demuxAudio(fixture("opus-48k-mono.ogg"));
    const tags = new TextEncoder().encode("OpusTags\x05\0\0\0tests\0\0\0\0");
    const trimmed = buildOgg([track.codecPrivate as Uint8Array, tags, ...packetData(track)], { finalGranule: 4 * 48000 });
    expect((await decodeAudio(trimmed, { maxDurationSeconds: 4 })).durationSeconds).toBeCloseTo(4, 6);
    // The 6.016 s M4A fixture at a 6.016 s limit, and one sample less refused.
    const m4a = fixture("aac-lc-48k-mono.m4a");
    expect((await decodeAudio(m4a, { maxDurationSeconds: 6.016 })).samples.length).toBe(96256);
    await expect(decodeAudio(m4a, { maxDurationSeconds: 6.01 })).rejects.toMatchObject({ code: "too_long" });
  });

  it("does not take an empty data chunk followed by more chunks for a streaming placeholder", async () => {
    const chunk = (id: string, body: Uint8Array) => {
      const header = new Uint8Array(8);
      for (let i = 0; i < 4; i++) header[i] = id.charCodeAt(i);
      new DataView(header.buffer).setUint32(4, body.length, true);
      return concat([header, body]);
    };
    const fmt = (rate: number) => {
      const body = new Uint8Array(16);
      const view = new DataView(body.buffer);
      view.setUint16(0, 1, true);
      view.setUint16(2, 1, true);
      view.setUint32(4, rate, true);
      view.setUint32(8, rate * 2, true);
      view.setUint16(12, 2, true);
      view.setUint16(14, 16, true);
      return chunk("fmt ", body);
    };
    const body = concat([new TextEncoder().encode("WAVE"), fmt(48000), chunk("data", new Uint8Array(0)), fmt(8000), chunk("data", new Uint8Array(8000 * 2 * 150))]);
    const riff = concat([new TextEncoder().encode("RIFF"), new Uint8Array(new Uint32Array([body.length]).buffer), body]);
    await expect(decodeAudio(riff)).rejects.toMatchObject({ code: "unsupported_format" });
    expect(await planTranscription(riff)).toMatchObject({ path: "unsupported", canSplit: false });
  });

  it("flags a muted microphone as silent, but not steady audible input", () => {
    const muted = splitPcm(new Int16Array(16000 * 120));
    expect(muted.length).toBe(2);
    expect(muted.every((chunk) => chunk.silent)).toBe(true);
    const tone = splitPcm(Int16Array.from({ length: 16000 * 120 }, (_, i) => Math.round(3000 * Math.sin(i / 5))));
    expect(tone.every((chunk) => !chunk.silent)).toBe(true);
  });
});

describe("final check", () => {
  it("clips a gap that crosses the end of an MP4 edit before counting it against the limit", async () => {
    const frames = packetData(aacTrack());
    // 2 s edit; fragments of 47 frames (about 1 s); a 3 s gap after the first fragment crosses the edit end.
    const file = buildFragmentedMp4({ ...aac(), frames, framesPerFragment: 47, edits: [{ duration: 2000, mediaTime: 1024 }], gap: { fragment: 0, ticks: 3 * 48000 } });
    const decoded = await decodeAudio(file, { maxDurationSeconds: 2 });
    expect(decoded.samples.length).toBe(32000);
    // Media until the gap, then silence up to the edit end.
    const mediaEnd = Math.round(((47 - 1) * 1024 * 16000) / 48000);
    expect(Math.max(...decoded.samples.subarray(mediaEnd + 400).map(Math.abs))).toBe(0);
    expect(levelsDb(decoded.samples.subarray(0, mediaEnd), 1600).some((level) => level > -30)).toBe(true);
    expect((await planTranscription(file)).durationSeconds).toBeCloseTo(2, 6);
  });
});
