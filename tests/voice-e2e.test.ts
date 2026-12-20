// End to end with the real audio pipeline: real recordings (tests/fixtures)
// and long recordings built from their packets go through the transcriber to
// a fake OmniRoute that decodes every upload like the real one, so its 120 s
// limit (413) applies to the true length.

import { afterEach, describe, expect, it } from "vitest";

import { decodeAudio, demuxAudio, encodeWav } from "../src/audio/index.js";
import { ebmlDocType, embeddedRecordingAudio } from "../src/recording.js";
import { GatewayTranscriptionError, Transcriber, VOICE_TASK_BUDGET_MS } from "../src/transcribe.js";
import { buildWebm, fixture, packetData, packetPools, pausedSchedule, scheduledPackets, speechLike, toInt16 } from "./audio/helpers.js";
import { startFakeGateway, type FakeGateway } from "./helpers/fake-gateway.js";
import { perfLimit, PROMPT_MS } from "./helpers/perf.js";
import { fakeOmniRoute, type FakeOmniRouteOptions } from "./helpers/fake-omniroute.js";

const SECRET = "sk-e2e-secret";
let gateway: FakeGateway | undefined;

afterEach(async () => {
  await gateway?.close();
  gateway = undefined;
});

async function setup(options: FakeOmniRouteOptions = {}) {
  const omni = fakeOmniRoute({
    apiKey: SECRET,
    realAudio: { transcript: ({ name, seconds }) => `[${name} ${seconds.toFixed(1)} s]` },
    ...options,
  });
  gateway = await startFakeGateway(omni.handler);
  // Real decoding is CPU work that a loaded machine stretches: no budget here is about speed.
  const transcriber = new Transcriber({ audio: embeddedRecordingAudio, retryDelaysMs: [10, 20, 40, 80], budgetMs: 600_000 });
  const target = { baseUrl: gateway.baseUrl, apiKey: SECRET, voiceModel: "codex/transcribe" };
  return { omni, gateway, transcriber, target };
}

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

function file(bytes: Uint8Array, name: string, type: string): File {
  return new File([bytes as Uint8Array<ArrayBuffer>], name, { type });
}

/** A 5-minute Chrome-style WebM/Opus recording built from the fixture's packets, with pauses. */
function longWebm(seconds = 300): Uint8Array {
  const track = demuxAudio(fixture("chrome-159-opus.webm"));
  const packets = scheduledPackets(packetPools(packetData(track), 0.06), 0.06, pausedSchedule(seconds, 41, 0.5), seconds);
  return buildWebm({ codecId: "A_OPUS", codecPrivate: track.codecPrivate, sampleRate: 48000, channels: 1, frameMs: 60, frames: packets });
}

/** The MP3 fixture's frames in a Matroska file whose EBML DocType is `matroska`. */
function mp3InMatroska(): Uint8Array {
  const frames = packetData(demuxAudio(fixture("mp3-44k-stereo.mp3")));
  const webm = buildWebm({ codecId: "A_MPEG/L3", sampleRate: 44100, channels: 2, frameMs: (1152 / 44100) * 1000, frames });
  // Replace buildWebm's EBML header (DocType "webm") with one declaring DocType "matroska".
  expect(ebmlDocType(webm)).toBe("webm");
  const sizeLength = Math.clz32(webm[4]!) - 23;
  let size = webm[4]! & (0xff >> sizeLength);
  for (let index = 1; index < sizeLength; index += 1) size = size * 256 + webm[4 + index]!;
  const headerEnd = 4 + sizeLength + size;
  const header = Uint8Array.of(0x1a, 0x45, 0xdf, 0xa3, 0x8b, 0x42, 0x82, 0x88, ...new TextEncoder().encode("matroska"));
  const out = new Uint8Array(header.byteLength + webm.byteLength - headerEnd);
  out.set(header);
  out.set(webm.subarray(headerEnd), header.byteLength);
  expect(ebmlDocType(out)).toBe("matroska");
  return out;
}

const FAST_FIXTURES: Array<[string, string]> = [
  ["chrome-159-opus.webm", "audio/webm;codecs=opus"],
  ["chrome-159-opus-fragmented.mp4", "audio/mp4;codecs=opus"],
  ["chrome-159-pcm.webm", "audio/webm;codecs=pcm"],
  ["opus-48k-mono.ogg", "audio/ogg;codecs=opus"],
  ["aac-lc-48k-mono.m4a", "audio/mp4"],
  ["aac-lc-48k-mono-fragmented.mp4", "audio/mp4"],
  ["aac-lc-44k-mono.aac", "audio/aac"],
  ["mp3-44k-stereo.mp3", "audio/mpeg"],
];

describe("real recordings, end to end", () => {
  it.each(FAST_FIXTURES)("sends %s whole, untouched, on the fast path", async (name, type) => {
    const { transcriber, target, gateway } = await setup();
    const bytes = fixture(name);
    const result = await transcriber.transcribe(target, file(bytes, name, type), { signal: signal() });
    expect(result).toMatchObject({ path: "whole", reason: "short", chunks: 1 });
    expect(gateway.requests).toHaveLength(1);
    const upload = gateway.requests[0]!.form!.get("file") as File;
    expect([upload.name, upload.type]).toEqual([name, type]);
    expect(Buffer.from(await upload.arrayBuffer()).equals(Buffer.from(bytes))).toBe(true);
    expect(result.text).toMatch(new RegExp(`^\\[${name.replace(/\./gu, "\\.")} \\d+\\.\\d s\\]$`, "u"));
  });

  it("splits a 5-minute WebM/Opus recording into ordered WAV chunks inside the budget", { timeout: 120_000 }, async () => {
    const { transcriber, target, gateway, omni } = await setup({ delayMs: 500 });
    const bytes = longWebm();
    const result = await transcriber.transcribe(target, file(bytes, "dictation.webm", "audio/webm;codecs=opus"), { signal: signal() });
    expect(result).toMatchObject({ path: "chunked", reason: "long" });
    expect(result.audioSeconds).toBeCloseTo(300, 0);
    const uploads = gateway.requests.map((request) => request.form!.get("file") as File);
    expect(uploads.length).toBeGreaterThanOrEqual(3);
    expect(uploads.map((upload) => upload.type)).toEqual(uploads.map(() => "audio/wav"));
    // Every chunk is under the gateway's 120 s limit, and the transcript keeps their order.
    expect(omni.statuses.every((status) => status === 200)).toBe(true);
    const parts = result.text.match(/\[chunk-\d{3}\.wav [\d.]+ s\]/gu)!;
    expect(parts.map((part) => part.slice(1, 14))).toEqual(uploads.map((upload) => upload.name).sort());
    for (const part of parts) expect(Number(/([\d.]+) s\]$/u.exec(part)![1])).toBeLessThanOrEqual(110);
    expect(omni.maxInFlight).toBeLessThanOrEqual(2);
    // Decoding takes CPU seconds that stretch under load: a speed measure, tight only on request.
    expect(result.durationMs).toBeLessThan(perfLimit(VOICE_TASK_BUDGET_MS / 3, VOICE_TASK_BUDGET_MS));
  });

  it("falls back to real chunks when the gateway answers 413", async () => {
    const { transcriber, target, gateway, omni } = await setup({
      inject: [{ status: 413, body: { error: { message: "Codex audio exceeds 120 seconds" } } }],
    });
    const result = await transcriber.transcribe(target, file(fixture("chrome-159-opus.webm"), "note.webm", "audio/webm"), {
      signal: signal(),
    });
    expect(result).toMatchObject({ path: "chunked", reason: "413 fallback", chunks: 1 });
    expect(omni.statuses).toEqual([413, 200]);
    const uploads = gateway.requests.map((request) => (request.form!.get("file") as File).name);
    expect(uploads).toEqual(["note.webm", "chunk-001.wav"]);
    expect(result.text).toMatch(/^\[chunk-001\.wav 6\.0 s\]$/u);
  });

  it.each([
    ["chrome-159-opus.webm", "audio/webm;codecs=opus"],
    ["opus-48k-mono.ogg", "audio/ogg;codecs=opus"],
    ["aac-lc-48k-mono-fragmented.mp4", "audio/mp4"],
  ])("sends %s as WAV to a gateway without FFmpeg, once refused", async (name, type) => {
    const { transcriber, target, gateway, omni } = await setup({ ffmpeg: false });
    const bytes = fixture(name);
    const first = await transcriber.transcribe(target, file(bytes, name, type), { signal: signal() });
    expect(first).toMatchObject({ path: "chunked", reason: "format fallback", chunks: 1 });
    const second = await transcriber.transcribe(target, file(bytes, name, type), { signal: signal() });
    expect(second).toMatchObject({ path: "chunked", reason: "wav only", chunks: 1 });
    expect(omni.statuses).toEqual([503, 200, 200]);
    const uploads = gateway.requests.map((request) => request.form!.get("file") as File);
    expect(uploads.map((upload) => [upload.name, upload.type])).toEqual([
      [name, type],
      ["chunk-001.wav", "audio/wav"],
      ["chunk-001.wav", "audio/wav"],
    ]);
    // The gateway hears the whole recording, as it would have from the original file.
    const { durationSeconds } = await decodeAudio(bytes, { mimeType: type });
    expect(first.text).toBe(`[chunk-001.wav ${durationSeconds.toFixed(1)} s]`);
    expect(second.text).toBe(first.text);
  });

  it.each([
    ["WAVE_FORMAT_EXTENSIBLE", extensibleWav],
    ["JUNK before fmt", junkWav],
  ])("converts a 16 kHz mono WAV with %s for a gateway without FFmpeg", async (_label, build) => {
    const { transcriber, target, gateway, omni } = await setup({ ffmpeg: false });
    const bytes = build(new Int16Array(16000 * 3).fill(700));
    const result = await transcriber.transcribe(target, file(bytes, "recorder.wav", "audio/wav"), { signal: signal() });
    expect(result).toMatchObject({ path: "chunked", reason: "format fallback", chunks: 1, text: "[chunk-001.wav 3.0 s]" });
    expect(omni.statuses).toEqual([503, 200]);
    expect(gateway.requests.map((request) => (request.form!.get("file") as File).name)).toEqual(["recorder.wav", "chunk-001.wav"]);
  });

  it("does not convert a canonical 16 kHz WAV refused by the gateway", async () => {
    const { transcriber, target, omni } = await setup({
      inject: [{ status: 415, body: { error: { message: "Only MP3 is accepted", code: "unsupported_audio_format" } } }],
    });
    await expect(
      transcriber.transcribe(target, file(encodeWav(new Int16Array(16000 * 3).fill(700)), "cli.wav", "audio/wav"), { signal: signal() }),
    ).rejects.toThrow("AI Gateway could not transcribe the recording: HTTP 415 (Only MP3 is accepted)");
    expect(omni.statuses).toEqual([415]);
  });

  it("enforces the 120 s limit on the true length: a long WAV sent whole would be refused", async () => {
    const { gateway } = await setup();
    const form = new FormData();
    form.append("file", file(encodeWav(new Int16Array(16000 * 130).fill(1000)), "long.wav", "audio/wav"));
    form.append("model", "codex/transcribe");
    const response = await fetch(`${gateway.baseUrl}/audio/transcriptions`, {
      method: "POST",
      headers: { authorization: `Bearer ${SECRET}` },
      body: form,
    });
    expect(response.status).toBe(413);
  });

  it("skips silent chunks of a long WAV", async () => {
    const { transcriber, target, gateway } = await setup();
    const samples = toInt16(speechLike(16000, 330, [[1, 100]], 7, false));
    const result = await transcriber.transcribe(target, file(encodeWav(samples), "cli.wav", "audio/wav"), { signal: signal() });
    expect(result.path).toBe("chunked");
    const uploads = gateway.requests.map((request) => (request.form!.get("file") as File).name);
    // The speech is uploaded and transcribed; only the silent tail is skipped.
    expect(uploads).toContain("chunk-001.wav");
    expect(uploads.length).toBeLessThan(3);
    expect(result.chunks).toBe(uploads.length);
    expect(result.text).toMatch(/^\[chunk-001\.wav \d+\.\d s\]/u);
  });

  it("never uploads a WAV whose header misstates its length: 90 s declaring 20 s goes out as fresh chunks", async () => {
    const { transcriber, target, gateway } = await setup();
    const bytes = encodeWav(toInt16(speechLike(16000, 90, [[0.5, 40], [41, 89.5]], 8)));
    // A writer killed before it updated the data size: the header still says 20 s.
    new DataView(bytes.buffer).setUint32(40, 16000 * 20 * 2, true);
    const result = await transcriber.transcribe(target, file(bytes, "stale.wav", "audio/wav"), { signal: signal() });
    expect(result).toMatchObject({ path: "chunked", reason: "inconsistent-header" });

    const uploads = await Promise.all(
      gateway.requests.map(async (request) => new Uint8Array(await (request.form!.get("file") as File).arrayBuffer())),
    );
    expect(uploads.length).toBeGreaterThan(0);
    // The original bytes are never selected for upload...
    for (const upload of uploads) expect(Buffer.from(upload).equals(Buffer.from(bytes))).toBe(false);
    // ...and every upload's header states the length it holds, so a gateway that trusts it hears all 90 s.
    let headerSeconds = 0;
    for (const upload of uploads) {
      const declared = new DataView(upload.buffer, upload.byteOffset).getUint32(40, true);
      expect(declared).toBe(upload.length - 44);
      headerSeconds += declared / 2 / 16000;
    }
    expect(headerSeconds).toBeCloseTo(90, 3);
    // The fake gateway decodes each upload: together they hold the whole recording.
    const decodedSeconds = [...result.text.matchAll(/ ([\d.]+) s\]/gu)].reduce((total, match) => total + Number(match[1]), 0);
    expect(decodedSeconds).toBeCloseTo(90, 0);
  });

  it("corrects a WAV that BB labelled audio/webm", async () => {
    const { transcriber, target, gateway } = await setup();
    await transcriber.transcribe(target, file(encodeWav(new Int16Array(16000 * 2).fill(800)), "speech.wav", "audio/webm"), {
      signal: signal(),
    });
    const upload = gateway.requests[0]!.form!.get("file") as File;
    expect([upload.name, upload.type]).toEqual(["speech.wav", "audio/wav"]);
  });

  it("keeps Matroska names and types for an MP3-in-Matroska recording, and names a mislabelled one Matroska", async () => {
    const { transcriber, target, gateway } = await setup();
    const bytes = mp3InMatroska();
    const first = await transcriber.transcribe(target, file(bytes, "speech.mka", "audio/x-matroska"), { signal: signal() });
    await transcriber.transcribe(target, file(bytes, "speech.mp3", "audio/mpeg"), { signal: signal() });
    expect(first).toMatchObject({ path: "whole", reason: "short" });
    const uploads = gateway.requests.map((request) => request.form!.get("file") as File);
    expect(uploads.map((upload) => [upload.name, upload.type])).toEqual([
      ["speech.mka", "audio/x-matroska"],
      ["speech.mka", "audio/x-matroska"],
    ]);
  });

  it("refuses an unsupported codec without uploading it", async () => {
    const { transcriber, target, gateway } = await setup();
    const error = await transcriber
      .transcribe(target, file(fixture("vorbis-22k-stereo.ogg"), "firefox.ogg", "audio/ogg"), { signal: signal() })
      .catch((caught: unknown) => caught);
    expect(error).toBeInstanceOf(GatewayTranscriptionError);
    expect((error as Error).message).toMatch(/^AI Gateway Services cannot read this recording \(.*vorbis.*\) and it may be longer/iu);
    expect(gateway.requests).toHaveLength(0);
  });

  it("stops decoding a long recording when the caller aborts", { timeout: 120_000 }, async () => {
    const { transcriber, target, gateway } = await setup();
    const bytes = longWebm(600);
    const controller = new AbortController();
    setTimeout(() => controller.abort("cancelled"), 100);
    const startedAt = Date.now();
    await expect(
      transcriber.transcribe(target, file(bytes, "long.webm", "audio/webm"), { signal: controller.signal }),
    ).rejects.toBe("cancelled");
    // How soon the event loop answers the abort is a speed measure: tight only with BB_PERF_STRICT=1.
    expect(Date.now() - startedAt).toBeLessThan(perfLimit(400, PROMPT_MS));
    expect(gateway.requests).toHaveLength(0);
  });
});
