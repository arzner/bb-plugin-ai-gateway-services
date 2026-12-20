import { describe, expect, it } from "vitest";
import { demuxAudio, FAST_PATH_MAX_COMPRESSED_BYTES, FAST_PATH_MAX_SECONDS, planTranscription } from "../../src/audio";
import { buildFragmentedMp4, buildWebm, encodeWavHeaderOnly, fixture, packetData, referenceLevels } from "./helpers";

describe("planTranscription", () => {
  it("uses the thresholds of the specification", () => {
    expect(FAST_PATH_MAX_SECONDS).toBe(105);
    expect(FAST_PATH_MAX_COMPRESSED_BYTES).toBe(380 * 1024);
  });

  it("sends every short recording straight to the gateway, knowing its length", async () => {
    const reference = referenceLevels();
    for (const [name, chrome] of Object.entries(reference.files)) {
      const plan = await planTranscription(fixture(name));
      expect(plan, name).toMatchObject({ path: "fast", reason: "short", canSplit: true });
      expect(plan.durationSeconds, name).toBeCloseTo(chrome.durationSeconds, 2);
    }
  });

  it("decides WAV recordings on the header's duration", async () => {
    expect(await planTranscription(encodeWavHeaderOnly(105, 16000))).toMatchObject({ path: "fast", reason: "short", container: "wav" });
    const long = await planTranscription(encodeWavHeaderOnly(105.5, 16000));
    expect(long).toMatchObject({ path: "chunked", reason: "long", container: "wav", codec: "pcm" });
    expect(long.durationSeconds).toBeCloseTo(105.5, 6);
  });

  it("sends a long compressed recording down the chunked path, even when the file is small", async () => {
    const track = demuxAudio(fixture("chrome-159-opus.webm"));
    // 30 s of speech, then 90 s of Opus DTX: one-byte 60 ms SILK packets, as WebRTC sends in silence.
    const speech = Array.from({ length: 5 }, () => packetData(track)).flat();
    const dtx = Array.from({ length: 1500 }, () => Uint8Array.of(0x18));
    const webm = buildWebm({ codecId: "A_OPUS", codecPrivate: track.codecPrivate, sampleRate: 48000, channels: 1, frameMs: 60, frames: [...speech, ...dtx] });
    expect(webm.length).toBeLessThan(FAST_PATH_MAX_COMPRESSED_BYTES);
    // The walk stops once the limit is passed, so the full length stays unknown.
    expect(await planTranscription(webm, { mimeType: "audio/webm;codecs=opus" })).toMatchObject({
      path: "chunked",
      reason: "long",
      container: "webm",
      codec: "opus",
      durationSeconds: null,
    });
  });

  it("falls back to the file size when packets do not reveal their length", async () => {
    // MP3 in fragmented MP4 without sample durations: nothing to add up without decoding.
    const mp3 = packetData(demuxAudio(fixture("mp3-44k-stereo.mp3")));
    const spec = { audioSpecificConfig: new Uint8Array(0), sampleRate: 44100, channels: 2, objectType: 0x6b, frameTicks: 0 };
    const small = buildFragmentedMp4({ ...spec, frames: mp3 });
    expect(await planTranscription(small)).toMatchObject({ path: "fast", reason: "small-file", codec: "mp3", durationSeconds: null });
    const big = buildFragmentedMp4({ ...spec, frames: Array.from({ length: 12 }, () => mp3).flat() });
    expect(big.length).toBeGreaterThan(FAST_PATH_MAX_COMPRESSED_BYTES);
    expect(await planTranscription(big)).toMatchObject({ path: "chunked", reason: "large-file", durationSeconds: null });
  });

  it("gives what it cannot read no fast path, whatever its size", async () => {
    const flac = new TextEncoder().encode("fLaC\0\0\0\x22 and more bytes");
    expect(await planTranscription(flac, { mimeType: "audio/flac" })).toEqual({
      path: "unsupported",
      reason: "unreadable",
      durationSeconds: null,
      container: null,
      codec: null,
      canSplit: false,
      error: { code: "unsupported_format", message: "Recordings of type audio/flac are not supported." },
    });
    // A 3-minute recording in a codec the plugin lacks would be uploaded whole and could not be split after a 413.
    const unknownCodec = buildWebm({ codecId: "A_FLAC", sampleRate: 48000, channels: 1, frameMs: 100, frames: Array.from({ length: 1800 }, () => new Uint8Array(100)) });
    expect(await planTranscription(unknownCodec)).toMatchObject({ path: "unsupported", canSplit: false, error: { code: "unsupported_codec" } });
  });

  it("can be cancelled", async () => {
    await expect(planTranscription(fixture("chrome-159-opus.webm"), { signal: AbortSignal.abort() })).rejects.toMatchObject({ name: "AbortError" });
  });
});
