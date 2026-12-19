import { describe, expect, it } from "vitest";
import { demuxAudio, FAST_PATH_MAX_COMPRESSED_BYTES, FAST_PATH_MAX_SECONDS, planTranscription } from "../../src/audio";
import { buildWebm, encodeWavHeaderOnly, fixture, referenceLevels, xiphUnlace } from "./helpers";

describe("planTranscription", () => {
  it("uses the thresholds of the specification", () => {
    expect(FAST_PATH_MAX_SECONDS).toBe(105);
    expect(FAST_PATH_MAX_COMPRESSED_BYTES).toBe(380 * 1024);
  });

  it("sends every short recording straight to the gateway, knowing its length", () => {
    const reference = referenceLevels();
    for (const [name, chrome] of Object.entries(reference.files)) {
      const plan = planTranscription(fixture(name));
      expect(plan, name).toMatchObject({ path: "fast", reason: "short", canSplit: true });
      expect(plan.durationSeconds, name).toBeCloseTo(chrome.durationSeconds, 2);
    }
  });

  it("decides WAV recordings on the header's duration", () => {
    expect(planTranscription(encodeWavHeaderOnly(105, 16000))).toMatchObject({ path: "fast", reason: "short", container: "wav" });
    const long = planTranscription(encodeWavHeaderOnly(105.5, 16000));
    expect(long).toMatchObject({ path: "chunked", reason: "long", container: "wav", codec: "pcm" });
    expect(long.durationSeconds).toBeCloseTo(105.5, 6);
  });

  it("sends a long compressed recording down the chunked path, even when the file is small", () => {
    const track = demuxAudio(fixture("chrome-159-opus.webm"));
    // 30 s of speech, then 90 s of Opus DTX: one-byte 60 ms SILK packets, as WebRTC sends in silence.
    const speech = Array.from({ length: 5 }, () => track.packets).flat();
    const dtx = Array.from({ length: 1500 }, () => Uint8Array.of(0x18));
    const webm = buildWebm({ codecId: "A_OPUS", codecPrivate: track.codecPrivate, sampleRate: 48000, channels: 1, frameMs: 60, frames: [...speech, ...dtx] });
    expect(webm.length).toBeLessThan(FAST_PATH_MAX_COMPRESSED_BYTES);
    const plan = planTranscription(webm, "audio/webm;codecs=opus");
    expect(plan).toMatchObject({ path: "chunked", reason: "long", container: "webm", codec: "opus" });
    expect(plan.durationSeconds).toBeCloseTo(120, 6);
  });

  it("falls back to the file size when the container hides the duration", () => {
    // A WebM Vorbis track with a single block: no Duration, no timing to derive one from.
    const vorbis = demuxAudio(fixture("vorbis-22k-stereo.ogg"));
    expect(xiphUnlace(vorbis.codecPrivate as Uint8Array)).toHaveLength(3);
    const spec = { codecId: "A_VORBIS", codecPrivate: vorbis.codecPrivate, sampleRate: 22050, channels: 2, frameMs: 20, frames: [vorbis.packets[0]!] };
    expect(planTranscription(buildWebm(spec))).toMatchObject({ path: "fast", reason: "small-file", durationSeconds: null });
    const padding = new Uint8Array(FAST_PATH_MAX_COMPRESSED_BYTES);
    const big = buildWebm({ ...spec, extra: [voidElement(padding.length)] });
    expect(planTranscription(big)).toMatchObject({ path: "chunked", reason: "large-file", durationSeconds: null });
  });

  it("lets the gateway try what the plugin cannot read", () => {
    const flac = new TextEncoder().encode("fLaC\0\0\0\x22 and more bytes");
    expect(planTranscription(flac, "audio/flac")).toEqual({
      path: "fast",
      reason: "unreadable",
      durationSeconds: null,
      container: null,
      codec: null,
      canSplit: false,
    });
    expect(planTranscription(new Uint8Array(2_000_000), "audio/webm")).toMatchObject({ path: "fast", canSplit: false });
  });
});

/** An EBML Void element of the given payload size. */
function voidElement(size: number): Uint8Array {
  const out = new Uint8Array(9 + size);
  out[0] = 0xec;
  out[1] = 0x01;
  let n = size;
  for (let i = 8; i >= 2; i--) {
    out[i] = n & 255;
    n = Math.floor(n / 256);
  }
  return out;
}
