import { describe, expect, it } from "vitest";
import {
  AudioDecodeError,
  decodeAudio,
  demuxAudio,
  encodeWav,
  type AudioCodec,
  type AudioContainer,
  type DecodedAudio,
} from "../../src/audio";
import {
  buildOgg,
  buildWebm,
  concat,
  fixture,
  FIXTURE_SPEECH,
  levelsDb,
  referenceLevels,
  speechLike,
  packetData,
  padOpusPacket,
  sameSamples,
  toInt16,
} from "./helpers";

interface FixtureCase {
  name: string;
  container: AudioContainer;
  codec: AudioCodec;
  sampleRate: number;
  channels: number;
  origin: string;
}

const FIXTURES: FixtureCase[] = [
  { name: "chrome-159-opus.webm", container: "webm", codec: "opus", sampleRate: 48000, channels: 1, origin: "Chrome MediaRecorder audio/webm;codecs=opus" },
  { name: "chrome-159-opus-fragmented.mp4", container: "mp4", codec: "opus", sampleRate: 48000, channels: 1, origin: "Chrome MediaRecorder audio/mp4 (fragmented)" },
  { name: "chrome-159-pcm.webm", container: "webm", codec: "pcm", sampleRate: 48000, channels: 1, origin: "Chrome MediaRecorder audio/webm;codecs=pcm" },
  { name: "opus-48k-mono.ogg", container: "ogg", codec: "opus", sampleRate: 48000, channels: 1, origin: "Ogg Opus as Firefox writes it" },
  { name: "aac-lc-48k-mono.m4a", container: "mp4", codec: "aac", sampleRate: 48000, channels: 1, origin: "progressive M4A, AAC-LC" },
  { name: "aac-lc-48k-mono-fragmented.mp4", container: "mp4", codec: "aac", sampleRate: 48000, channels: 1, origin: "fragmented MP4 (Safari layout), AAC-LC" },
  { name: "aac-lc-44k-mono.aac", container: "adts", codec: "aac", sampleRate: 44100, channels: 1, origin: "ADTS AAC-LC" },
  { name: "mp3-44k-stereo.mp3", container: "mp3", codec: "mp3", sampleRate: 44100, channels: 2, origin: "LAME MP3 with gapless tag" },
];

const reference = referenceLevels();

describe("decodeAudio on recorded fixtures", () => {
  for (const c of FIXTURES) {
    it(`decodes ${c.name} (${c.origin}) like Chrome does`, async () => {
      const decoded = await decodeAudio(fixture(c.name));
      expect(decoded.sampleRate).toBe(16000);
      expect(decoded.source).toEqual({ container: c.container, codec: c.codec, sampleRate: c.sampleRate, channels: c.channels });

      const chrome = reference.files[c.name]!;
      // Same length as Chrome's own decode, encoder priming and padding handled alike.
      expect(decoded.durationSeconds).toBeCloseTo(chrome.durationSeconds, 3);
      expect(Math.abs(decoded.samples.length - chrome.durationSeconds * 16000)).toBeLessThanOrEqual(1);

      // The same loudness in every 20 ms window, without any time shift: within 0.5 dB where
      // Chrome's level is above -40 dBFS (speech), 1 dB between -60 and -40 dBFS, and 3 dB in
      // room noise below -60 dBFS (measured: 0.23, 0.07 and 1.24 dB at most).
      const ours = levelsDb(decoded.samples, 320);
      expect(ours.length).toBeGreaterThanOrEqual(chrome.levelsDb.length);
      for (let i = 0; i < chrome.levelsDb.length; i++) {
        const level = chrome.levelsDb[i]!;
        const tolerance = level > -40 ? 0.5 : level >= -60 ? 1 : 3;
        expect(Math.abs(ours[i]! - level), `window ${i} at ${level} dBFS`).toBeLessThan(tolerance);
      }
    });
  }

  it("puts speech and pauses where the recording has them", async () => {
    const decoded = await decodeAudio(fixture("chrome-159-opus.webm"));
    const levels = levelsDb(decoded.samples, 800);
    const at = (t: number) => levels[Math.floor((t * 16000) / 800)];
    for (const [start, end] of FIXTURE_SPEECH) {
      for (let t = start + 0.1; t < end - 0.1; t += 0.05) expect(at(t), `speech at ${t.toFixed(2)} s`).toBeGreaterThan(-35);
    }
    for (const t of [0.1, 0.25, 2.2, 2.4, 4.6, 4.8, 5.8]) expect(at(t), `pause at ${t} s`).toBeLessThan(-60);
  });

  it("decodes every fixture concurrently with the same result", async () => {
    const sequential: DecodedAudio[] = [];
    for (const c of FIXTURES) sequential.push(await decodeAudio(fixture(c.name)));
    const concurrent = await Promise.all(FIXTURES.map((c) => decodeAudio(fixture(c.name))));
    concurrent.forEach((decoded, i) => expect(sameSamples(decoded.samples, sequential[i]!.samples)).toBe(true));
  });
});

describe("decodeAudio on unusual input", () => {
  it("trusts the bytes over a wrong MIME type", async () => {
    const decoded = await decodeAudio(fixture("chrome-159-opus.webm"), { mimeType: "audio/mp4" });
    expect(decoded.source.container).toBe("webm");
  });

  it("rejects bytes it cannot read with a message naming the type", async () => {
    const flac = new TextEncoder().encode("fLaC\0\0\0\x22 not really audio");
    await expect(decodeAudio(flac, { mimeType: "audio/flac" })).rejects.toMatchObject({
      code: "unsupported_format",
      message: "Recordings of type audio/flac are not supported.",
    });
    await expect(decodeAudio(new Uint8Array(64))).rejects.toBeInstanceOf(AudioDecodeError);
    await expect(decodeAudio(new Uint8Array(64), { mimeType: "audio/webm" })).rejects.toMatchObject({
      code: "unsupported_format",
    });
  });

  it("keeps the audio before the cut of a truncated recording", async () => {
    for (const name of ["chrome-159-opus.webm", "chrome-159-opus-fragmented.mp4", "aac-lc-48k-mono.m4a", "opus-48k-mono.ogg", "mp3-44k-stereo.mp3"]) {
      const whole = fixture(name);
      const decoded = await decodeAudio(whole.subarray(0, Math.floor(whole.length * 0.6)));
      expect(decoded.durationSeconds, name).toBeGreaterThan(2.5);
      expect(decoded.durationSeconds, name).toBeLessThan(4.5);
    }
  });

  it("skips junk between Ogg pages and survives a damaged page", async () => {
    const whole = fixture("opus-48k-mono.ogg");
    const clean = await decodeAudio(whole);
    // A page boundary near the middle: junk there loses nothing.
    let boundary = Math.floor(whole.length / 2);
    while (String.fromCharCode(...whole.subarray(boundary, boundary + 4)) !== "OggS") boundary++;
    const junk = new Uint8Array(500).fill(0x4f);
    const between = await decodeAudio(concat([whole.subarray(0, boundary), junk, whole.subarray(boundary)]));
    expect(between.samples).toEqual(clean.samples);
    // Junk inside a page fails its CRC: that page (about 1.5 s here) is lost, nothing else.
    const inside = await decodeAudio(concat([whole.subarray(0, boundary + 100), junk, whole.subarray(boundary + 100)]));
    expect(inside.durationSeconds).toBeGreaterThan(4);
    expect(inside.durationSeconds).toBeLessThan(clean.durationSeconds);
  });

  it("reassembles Ogg packets that span pages", async () => {
    const original = demuxAudio(fixture("opus-48k-mono.ogg"));
    const head = original.codecPrivate as Uint8Array;
    // A 1000-byte OpusTags packet and audio packets padded past 255 bytes (RFC 6716, 3.2.5):
    // with one lacing value per page, every one of them spans pages.
    const tags = concat([new TextEncoder().encode("OpusTags\x05\0\0\0tests\0\0\0\0"), new Uint8Array(1000)]);
    const packets = packetData(original).map((packet) => padOpusPacket(packet, 300));
    const repaged = buildOgg([head, tags, ...packets], { maxSegmentsPerPage: 1 });
    const a = await decodeAudio(fixture("opus-48k-mono.ogg"));
    const b = await decodeAudio(repaged);
    expect(sameSamples(b.samples, a.samples)).toBe(true);
  });

  it("refuses Vorbis, which no browser records", async () => {
    await expect(decodeAudio(fixture("vorbis-22k-stereo.ogg"))).rejects.toMatchObject({
      code: "unsupported_codec",
      message: "Ogg Vorbis recordings are not supported; use Opus.",
    });
    const webm = buildWebm({ codecId: "A_VORBIS", codecPrivate: new Uint8Array(3), sampleRate: 22050, channels: 2, frameMs: 20, frames: [new Uint8Array(10)] });
    await expect(decodeAudio(webm)).rejects.toMatchObject({ code: "unsupported_codec", message: "WebM Vorbis recordings are not supported; use Opus." });
  });

  it("reads Matroska written with known sizes, block groups and a duration", async () => {
    const samples = toInt16(speechLike(16000, 2, [[0.2, 1.8]], 9));
    const bytes = new Uint8Array(samples.buffer);
    const frames = Array.from({ length: 20 }, (_, i) => bytes.subarray(i * 3200, (i + 1) * 3200));
    const webm = buildWebm({ codecId: "A_PCM/INT/LIT", sampleRate: 16000, channels: 1, bitDepth: 16, frameMs: 100, frames, knownSizes: true, blockGroups: true, durationMs: 2000 });
    const decoded = await decodeAudio(webm);
    expect(decoded.samples).toEqual(samples);
  });

  it("reads Xiph, EBML and fixed-size laced Matroska blocks", async () => {
    const samples = toInt16(speechLike(16000, 0.6, [[0.1, 0.5]], 10));
    const bytes = new Uint8Array(samples.buffer);
    const frames = [bytes.subarray(0, 6400), bytes.subarray(6400, 12800), bytes.subarray(12800, 19200)];
    for (const lacing of ["xiph", "ebml", "fixed"] as const) {
      const webm = buildWebm({ codecId: "A_PCM/INT/LIT", sampleRate: 16000, channels: 1, bitDepth: 16, frameMs: 600, frames, laced: lacing });
      const decoded = await decodeAudio(webm);
      expect(decoded.samples, lacing).toEqual(samples);
    }
  });

  it("reports a recording without audio packets as empty", async () => {
    const webm = buildWebm({ codecId: "A_OPUS", codecPrivate: demuxAudio(fixture("opus-48k-mono.ogg")).codecPrivate, sampleRate: 48000, channels: 1, frameMs: 20, frames: [] });
    await expect(decodeAudio(webm)).rejects.toMatchObject({ code: "empty" });
    await expect(decodeAudio(encodeWav(new Int16Array(0)))).rejects.toMatchObject({ code: "empty" });
  });

  it("refuses recordings over the length limit, before or while decoding", async () => {
    await expect(decodeAudio(fixture("chrome-159-opus.webm"), { maxDurationSeconds: 2 })).rejects.toMatchObject({
      code: "too_long",
      message: "The recording is longer than 2 seconds.",
    });
    // Within a second of the limit the container check lets it through; the sink stops it.
    await expect(decodeAudio(fixture("chrome-159-opus.webm"), { maxDurationSeconds: 5.5 })).rejects.toMatchObject({ code: "too_long" });
    await expect(decodeAudio(fixture("chrome-159-opus.webm"), { maxDurationSeconds: 6 })).resolves.toMatchObject({ durationSeconds: 6 });
  });

  it("stops when the signal aborts", async () => {
    const already = AbortSignal.abort();
    await expect(decodeAudio(fixture("mp3-44k-stereo.mp3"), { signal: already })).rejects.toMatchObject({ name: "AbortError" });

    const tone = Int16Array.from({ length: 48000 * 120 }, (_, i) => Math.round(8000 * Math.sin(i / 7)));
    const long = encodeWav(tone, 48000);
    const controller = new AbortController();
    const pending = decodeAudio(long, { signal: controller.signal });
    setImmediate(() => controller.abort());
    await expect(pending).rejects.toMatchObject({ name: "AbortError" });
  });
});
