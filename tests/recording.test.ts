import { describe, expect, it } from "vitest";

import { encodeWav } from "../src/audio/index.js";
import { ebmlDocType, embeddedRecordingAudio, isTargetWav } from "../src/recording.js";
import { fixture, speechLike, toInt16 } from "./audio/helpers.js";

const signal = () => new AbortController().signal;

/** A WAV with WAVE_FORMAT_EXTENSIBLE (PCM sub-format) instead of WAVE_FORMAT_PCM. */
function extensibleWav(samples: Int16Array, sampleRate = 16000): Uint8Array {
  const dataBytes = samples.byteLength;
  const out = new Uint8Array(68 + dataBytes);
  const view = new DataView(out.buffer);
  const ascii = (offset: number, text: string) => out.set(new TextEncoder().encode(text), offset);
  ascii(0, "RIFF");
  view.setUint32(4, out.byteLength - 8, true);
  ascii(8, "WAVE");
  ascii(12, "fmt ");
  view.setUint32(16, 40, true);
  view.setUint16(20, 0xfffe, true);
  view.setUint16(22, 1, true);
  view.setUint32(24, sampleRate, true);
  view.setUint32(28, sampleRate * 2, true);
  view.setUint16(32, 2, true);
  view.setUint16(34, 16, true);
  view.setUint16(36, 22, true);
  view.setUint16(38, 16, true);
  view.setUint32(40, 4, true);
  // KSDATAFORMAT_SUBTYPE_PCM: 00000001-0000-0010-8000-00aa00389b71
  out.set([0x01, 0, 0, 0, 0, 0, 0x10, 0, 0x80, 0, 0, 0xaa, 0, 0x38, 0x9b, 0x71], 44);
  ascii(60, "data");
  view.setUint32(64, dataBytes, true);
  out.set(new Uint8Array(samples.buffer, samples.byteOffset, dataBytes), 68);
  return out;
}

/** A canonical WAV with a `JUNK` chunk between `WAVE` and `fmt `, as some recorders write. */
function junkWav(samples: Int16Array): Uint8Array {
  const canonical = encodeWav(samples);
  const junk = new Uint8Array(8 + 28);
  junk.set(new TextEncoder().encode("JUNK"));
  new DataView(junk.buffer).setUint32(4, 28, true);
  const out = new Uint8Array(canonical.byteLength + junk.byteLength);
  out.set(canonical.subarray(0, 12));
  out.set(junk, 12);
  out.set(canonical.subarray(12), 12 + junk.byteLength);
  new DataView(out.buffer).setUint32(4, out.byteLength - 8, true);
  return out;
}

describe("embedded recording audio (adapter over src/audio)", () => {
  it("flags a WAV that already is what a conversion would send", async () => {
    const target = encodeWav(new Int16Array(16000).fill(500));
    expect(isTargetWav(target)).toBe(true);
    expect(await embeddedRecordingAudio.plan(target, { mimeType: "audio/wav", signal: signal() })).toMatchObject({ container: "wav", targetWav: true });
    expect(isTargetWav(encodeWav(new Int16Array(48000).fill(500), 48000))).toBe(false);
    expect(isTargetWav(encodeWav(new Int16Array(32000).fill(500), 16000, 2))).toBe(false);
    // A stale data size is recovered: its converted chunks differ from the original header.
    const stale = encodeWav(new Int16Array(32000).fill(500));
    new DataView(stale.buffer).setUint32(40, 1000, true);
    expect(isTargetWav(stale)).toBe(false);
    const webm = await embeddedRecordingAudio.plan(fixture("chrome-159-opus.webm"), { mimeType: "audio/webm", signal: signal() });
    expect(webm.targetWav).toBeUndefined();
  });

  it("flags only the canonical layout the splitter writes, not other 16 kHz mono PCM WAV files", async () => {
    const samples = new Int16Array(16000).fill(500);
    // The library reads them as 16 kHz mono 16-bit PCM...
    for (const bytes of [extensibleWav(samples), junkWav(samples)]) {
      const plan = await embeddedRecordingAudio.plan(bytes, { mimeType: "audio/wav", signal: signal() });
      expect(plan).toMatchObject({ path: "fast", container: "wav", canSplit: true });
      // ...but a gateway that only reads the canonical header may refuse them.
      expect(plan.targetWav).toBeUndefined();
      expect(isTargetWav(bytes)).toBe(false);
    }
    // Metadata after the data, or an odd trailing byte, is not the splitter's layout either.
    const canonical = encodeWav(samples);
    const withList = new Uint8Array(canonical.byteLength + 12);
    withList.set(canonical);
    withList.set(new TextEncoder().encode("LIST"), canonical.byteLength);
    new DataView(withList.buffer).setUint32(4, withList.byteLength - 8, true);
    expect(isTargetWav(withList)).toBe(false);
    expect(isTargetWav(canonical.subarray(0, canonical.byteLength - 1))).toBe(false);
  });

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
