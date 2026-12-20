import { describe, expect, it } from "vitest";

import { encodeWav } from "../src/audio/index.js";
import { ebmlDocType, embeddedRecordingAudio } from "../src/recording.js";
import { fixture, speechLike, toInt16 } from "./audio/helpers.js";

const signal = () => new AbortController().signal;

describe("embedded recording audio (adapter over src/audio)", () => {
  it("passes the plan through: path, validated duration, container and reason", async () => {
    const plan = await embeddedRecordingAudio.plan(fixture("chrome-159-opus.webm"), { mimeType: "audio/webm;codecs=opus", signal: signal() });
    expect(plan).toMatchObject({ path: "fast", reason: "short", canSplit: true, container: "webm" });
    expect(plan.durationSeconds).toBeCloseTo(6, 1);
    expect(plan.message).toBeUndefined();
  });

  it("reports an unreadable recording as unsupported with the library's message", async () => {
    const plan = await embeddedRecordingAudio.plan(fixture("vorbis-22k-stereo.ogg"), { mimeType: "audio/ogg", signal: signal() });
    expect(plan).toMatchObject({ path: "unsupported", canSplit: false, durationSeconds: null, container: null });
    expect(plan.message).toMatch(/vorbis/iu);
  });

  it("detects the container from the bytes, not the MIME type", async () => {
    const wav = encodeWav(new Int16Array(16000));
    expect(await embeddedRecordingAudio.plan(wav, { mimeType: "audio/webm", signal: signal() })).toMatchObject({
      container: "wav",
      path: "fast",
      durationSeconds: 1,
    });
  });

  it("splits into named WAV chunks of at most 110 s and marks silent ones", async () => {
    // Speech only in the first 100 s of 330 s.
    const samples = toInt16(speechLike(16000, 330, [[1, 100]], 7, false));
    const chunks = await embeddedRecordingAudio.split(encodeWav(samples), { mimeType: "audio/wav", signal: signal() });
    expect(chunks.length).toBeGreaterThanOrEqual(3);
    expect(chunks.map((chunk) => chunk.name)).toEqual(chunks.map((_, index) => `chunk-${String(index + 1).padStart(3, "0")}.wav`));
    for (const chunk of chunks) expect(chunk.durationSeconds).toBeLessThanOrEqual(110);
    expect(chunks[0]!.silent).toBe(false);
    expect(chunks.at(-1)!.silent).toBe(true);
  });

  it("reads the EBML DocType from the header only", () => {
    expect(ebmlDocType(fixture("chrome-159-opus.webm"))).toBe("webm");
    expect(ebmlDocType(Uint8Array.of(0x1a, 0x45, 0xdf, 0xa3, 0x8b, 0x42, 0x82, 0x88, ...new TextEncoder().encode("matroska")))).toBe("matroska");
    expect(ebmlDocType(Uint8Array.of(0x1a, 0x45, 0xdf, 0xa3, 0x8b, 0x42, 0x82, 0x88, 0x6d))).toBeNull();
    expect(ebmlDocType(fixture("opus-48k-mono.ogg"))).toBeNull();
  });

  it("stops planning and splitting when the signal aborts", async () => {
    const controller = new AbortController();
    controller.abort("stop");
    const wav = encodeWav(new Int16Array(16000 * 200));
    await expect(embeddedRecordingAudio.plan(wav, { mimeType: "audio/wav", signal: controller.signal })).rejects.toBe("stop");
    await expect(embeddedRecordingAudio.split(wav, { mimeType: "audio/wav", signal: controller.signal })).rejects.toBe("stop");
  });
});
