// Contract tests for every `RecordingAudio` implementation in SEAMS.

import { afterEach, describe, expect, it } from "vitest";

import { embeddedRecordingAudio } from "../src/recording.js";
import { Transcriber, type RecordingAudio } from "../src/transcribe.js";
import { startFakeGateway, type FakeGateway } from "./helpers/fake-gateway.js";
import { fakeOmniRoute } from "./helpers/fake-omniroute.js";

const SEAMS: Array<[string, RecordingAudio]> = [["embedded", embeddedRecordingAudio]];

const SAMPLE_RATE = 16000;

function riffChunk(id: string, body: Uint8Array): Uint8Array {
  const chunk = new Uint8Array(8 + body.byteLength + (body.byteLength % 2));
  chunk.set(new TextEncoder().encode(id), 0);
  new DataView(chunk.buffer).setUint32(4, body.byteLength, true);
  chunk.set(body, 8);
  return chunk;
}

function fmt(sampleRate: number, channels: number, bits: number, byteRate?: number): Uint8Array {
  const body = new Uint8Array(16);
  const view = new DataView(body.buffer);
  const blockAlign = channels * (bits / 8);
  view.setUint16(0, 1, true);
  view.setUint16(2, channels, true);
  view.setUint32(4, sampleRate, true);
  view.setUint32(8, byteRate ?? sampleRate * blockAlign, true);
  view.setUint16(12, blockAlign, true);
  view.setUint16(14, bits, true);
  return body;
}

/** 16 kHz mono 16-bit PCM of `seconds`, a quiet tone so it is not silence. */
function pcm(seconds: number): Uint8Array {
  const samples = Math.round(seconds * SAMPLE_RATE);
  const body = new Uint8Array(samples * 2);
  const view = new DataView(body.buffer);
  for (let index = 0; index < samples; index += 1) {
    view.setInt16(index * 2, Math.round(Math.sin((2 * Math.PI * 220 * index) / SAMPLE_RATE) * 3000), true);
  }
  return body;
}

function wav(...chunks: Uint8Array[]): File {
  const length = chunks.reduce((total, chunk) => total + chunk.byteLength, 0);
  const bytes = new Uint8Array(12 + length);
  bytes.set(new TextEncoder().encode("RIFF"), 0);
  new DataView(bytes.buffer).setUint32(4, 4 + length, true);
  bytes.set(new TextEncoder().encode("WAVE"), 8);
  let offset = 12;
  for (const chunk of chunks) {
    bytes.set(chunk, offset);
    offset += chunk.byteLength;
  }
  return new File([bytes], "speech.wav", { type: "audio/wav" });
}

/**
 * WAV layouts whose header could make 150 s or more of audio look short. A
 * recording the seam cannot split must never be planned short or uploaded;
 * one it can split must never go out whole when it is long.
 */
const AMBIGUOUS: Array<[string, () => File]> = [
  ["150 s in a first data chunk, 1 s in a second", () => wav(riffChunk("fmt ", fmt(16000, 1, 16)), riffChunk("data", pcm(150)), riffChunk("data", pcm(1)))],
  [
    "a second fmt chunk that raises the byte rate",
    () => wav(riffChunk("fmt ", fmt(16000, 1, 16)), riffChunk("fmt ", fmt(48000, 2, 32)), riffChunk("data", pcm(150))),
  ],
  [
    "a fmt chunk after the data",
    () => wav(riffChunk("fmt ", fmt(16000, 1, 16)), riffChunk("data", pcm(150)), riffChunk("fmt ", fmt(48000, 2, 32))),
  ],
  ["a stale byte rate that claims a quarter of the length", () => wav(riffChunk("fmt ", fmt(16000, 1, 16, 128000)), riffChunk("data", pcm(200)))],
];

let gateway: FakeGateway | undefined;

afterEach(async () => {
  await gateway?.close();
  gateway = undefined;
});

describe.each(SEAMS)("audio seam contract: %s", (_name, audio) => {
  it.each(AMBIGUOUS)("never plans an undecodable recording with %s as provably short", async (_layout, make) => {
    const file = make();
    const plan = await audio.plan(new Uint8Array(await file.arrayBuffer()), { mimeType: file.type, signal: new AbortController().signal });
    if (!plan.canSplit) expect(plan.durationSeconds === null || plan.durationSeconds > 105).toBe(true);
  });

  it.each(AMBIGUOUS)("never uploads a recording with %s whole without a fallback", async (_layout, make) => {
    const omni = fakeOmniRoute();
    gateway = await startFakeGateway(omni.handler);
    const file = make();
    const plan = await audio.plan(new Uint8Array(await file.arrayBuffer()), { mimeType: file.type, signal: new AbortController().signal });
    const transcriber = new Transcriber({ audio });
    await transcriber
      .transcribe({ baseUrl: gateway.baseUrl, apiKey: "sk-test", voiceModel: "codex/transcribe" }, file, {
        signal: new AbortController().signal,
      })
      .catch(() => {});
    const uploads = gateway.requests.map((request) => (request.form!.get("file") as File).size);
    // A seam that cannot split uploads nothing; a long recording never goes out whole.
    if (!plan.canSplit) expect(uploads).toEqual([]);
    expect(uploads).not.toContain(file.size);
  });
});
