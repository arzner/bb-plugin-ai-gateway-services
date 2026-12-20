import { afterEach, describe, expect, it, vi } from "vitest";

import type { FetchLike } from "../src/complete.js";
import {
  classifyPromptRejection,
  defaultFileName,
  GatewayTranscriptionError,
  isAudioFormatRefusal,
  isCodexTranscribeModel,
  parseRetryAfter,
  parseTranscript,
  Semaphore,
  Transcriber,
  VOICE_TASK_BUDGET_MS,
  type RecordingAudio,
  type RecordingPlan,
  type TranscriberOptions,
  uploadIdentity,
  type TranscriptionTarget,
} from "../src/transcribe.js";
import { hang, sendJson, startFakeGateway, type FakeGateway } from "./helpers/fake-gateway.js";
import { eventually, track, useFakeTime, useRealTime, watchTimers, whileRunning } from "./helpers/fake-time.js";
import { perfLimit, PROMPT_MS } from "./helpers/perf.js";
import {
  CODEX_FIELDS_MESSAGE,
  fakeAudio,
  fakeOmniRoute,
  fakeRecording,
  holdRequests,
  inspectAudio,
  isPlainWav,
  NO_FFMPEG_MESSAGE,
  wavWithWords,
  type FakeOmniRoute,
  type FakeOmniRouteOptions,
} from "./helpers/fake-omniroute.js";

const SECRET = "sk-voice-test-secret";
const FAST_RETRIES = [10, 20, 40, 80];

let gateway: FakeGateway | undefined;

afterEach(async () => {
  useRealTime();
  await gateway?.close();
  gateway = undefined;
});

async function setup(
  omniOptions: FakeOmniRouteOptions = {},
  transcriberOptions: Partial<TranscriberOptions> = {},
  target: Partial<TranscriptionTarget> & { maxConcurrency?: number } = {},
) {
  const omni = fakeOmniRoute({ apiKey: SECRET, ...omniOptions });
  gateway = await startFakeGateway(omni.handler);
  const audio = (transcriberOptions.audio ?? fakeAudio()) as ReturnType<typeof fakeAudio>;
  const { maxConcurrency, ...targetFields } = target;
  const transcriber = new Transcriber({
    // A budget no loaded machine can exhaust, unless a test is about the budget.
    budgetMs: 600_000,
    retryDelaysMs: FAST_RETRIES,
    random: () => 0,
    ...(maxConcurrency !== undefined ? { maxConcurrency } : {}),
    ...transcriberOptions,
    audio,
  });
  const fullTarget: TranscriptionTarget = {
    baseUrl: gateway.baseUrl,
    apiKey: SECRET,
    voiceModel: "codex/transcribe",
    ...targetFields,
  };
  return { omni, gateway, audio, transcriber, target: fullTarget };
}

const signal = () => new AbortController().signal;

function words(count: number): string {
  return Array.from({ length: count }, (_, index) => `w${index + 1}`).join(" ");
}

/**
 * A gate for `fakeOmniRoute` that keeps the first `count` requests in flight
 * until all of them have started, so a test can count on their overlapping.
 */
function overlapGate(): { gate: Promise<void>; open: (omni: FakeOmniRoute, count: number) => void } {
  let release: () => void = () => {};
  const gate = new Promise<void>((resolve) => {
    release = resolve;
  });
  return {
    gate,
    // A gateway that never sees them still lets the test fail on its own assertions.
    open: (omni, count) => void omni.until(() => omni.started >= count, `${count} requests in flight`).then(release, release),
  };
}

describe("request shape", () => {
  it("sends only file, model and response_format=json to codex/transcribe, even with a hint", async () => {
    const { transcriber, target, gateway, omni } = await setup();
    const result = await transcriber.transcribe(target, fakeRecording(30, "hello world"), {
      signal: signal(),
      hint: "BB, OmniRoute",
    });
    expect(result).toMatchObject({ text: "hello world", path: "whole", reason: "short", chunks: 1 });
    const request = gateway.requests[0]!;
    expect(request.path).toBe("/v1/audio/transcriptions");
    expect(request.headers.authorization).toBe(`Bearer ${SECRET}`);
    expect([...request.form!.keys()].sort()).toEqual(["file", "model", "response_format"]);
    expect(request.form!.get("model")).toBe("codex/transcribe");
    expect(request.form!.get("response_format")).toBe("json");
    const file = request.form!.get("file") as File;
    expect(file.name).toBe("recording.webm");
    expect(file.type).toBe("audio/webm;codecs=opus");
    expect(omni.statuses).toEqual([200]);
  });

  it("the fake gateway rejects extra fields on codex/transcribe like OmniRoute", async () => {
    const { gateway } = await setup();
    const form = new FormData();
    form.append("file", fakeRecording(5, "x"));
    form.append("model", "cx/transcribe");
    form.append("prompt", "hint");
    const response = await fetch(`${gateway.baseUrl}/audio/transcriptions`, {
      method: "POST",
      headers: { authorization: `Bearer ${SECRET}` },
      body: form,
    });
    expect(response.status).toBe(400);
    expect(await response.text()).toContain(CODEX_FIELDS_MESSAGE);
  });

  it("sends BB's hint as prompt to other models, and nothing when there is no hint", async () => {
    const { transcriber, target, gateway } = await setup({}, {}, { voiceModel: "whisper-1" });
    expect((await transcriber.transcribe(target, fakeRecording(10, "hi"), { signal: signal(), hint: " Kubernetes " })).text).toBe(
      "hi [prompt: Kubernetes]",
    );
    expect((await transcriber.transcribe(target, fakeRecording(10, "hi"), { signal: signal(), hint: null })).text).toBe("hi");
    expect([...gateway.requests[1]!.form!.keys()].sort()).toEqual(["file", "model", "response_format"]);
  });

  it("retries once without prompt on a 400 about prompt and remembers it", async () => {
    const { transcriber, target, gateway, omni } = await setup({ rejectPrompt: true }, {}, { voiceModel: "openai/whisper-1" });
    const first = await transcriber.transcribe(target, fakeRecording(10, "first"), { signal: signal(), hint: "names" });
    expect(first.text).toBe("first");
    expect(first.attempts.map((attempt) => [attempt.withPrompt, attempt.status])).toEqual([
      [true, 400],
      [false, 200],
    ]);
    const second = await transcriber.transcribe(target, fakeRecording(10, "second"), { signal: signal(), hint: "names" });
    expect(second.text).toBe("second");
    expect(second.attempts).toHaveLength(1);
    expect(gateway.requests[2]!.form!.has("prompt")).toBe(false);
    expect(omni.statuses).toEqual([400, 200, 200]);
  });

  it("does not drop the prompt for a 400 about something else", async () => {
    const { transcriber, target } = await setup(
      { inject: [{ status: 400, body: { error: { message: "Could not decode audio" } } }] },
      {},
      { voiceModel: "whisper-1" },
    );
    const error = await transcriber
      .transcribe(target, fakeRecording(10, "x"), { signal: signal(), hint: "names" })
      .catch((caught: unknown) => caught);
    expect(error).toBeInstanceOf(GatewayTranscriptionError);
    expect((error as Error).message).toBe("AI Gateway could not transcribe the recording: HTTP 400 (Could not decode audio)");
  });

  it("names files after their MIME type when BB passes an unnamed blob", async () => {
    const { transcriber, target, gateway } = await setup();
    const blob = new Blob([await fakeRecording(5, "blob").arrayBuffer()], { type: "audio/mp4" });
    expect((await transcriber.transcribe(target, blob, { signal: signal() })).text).toBe("blob");
    expect((gateway.requests[0]!.form!.get("file") as File).name).toBe("recording.m4a");
    expect(defaultFileName("audio/ogg;codecs=opus")).toBe("recording.ogg");
    expect(defaultFileName(null)).toBe("recording.webm");
  });
});

describe("long recordings", () => {
  it("transcribes a 5-minute recording in ordered chunks well inside the 70 s budget", async () => {
    const overlap = overlapGate();
    // About 2.5 s per chunk at the gateway, as with the real upstream.
    const { transcriber, target, gateway, omni } = await setup({ delayMs: 2500, gate: overlap.gate });
    overlap.open(omni, 2);
    const text = words(90);
    const result = await transcriber.transcribe(target, fakeRecording(300, text), { signal: signal() });
    expect(result).toMatchObject({ text, path: "chunked", reason: "long", chunks: 3, audioSeconds: 300 });
    // Chunks 1 and 2 travel in parallel, so their arrival order is not fixed; the transcript above is ordered.
    expect(gateway.requests.map((request) => (request.form!.get("file") as File).name).sort()).toEqual([
      "chunk-001.wav",
      "chunk-002.wav",
      "chunk-003.wav",
    ]);
    for (const request of gateway.requests) {
      expect((request.form!.get("file") as File).type).toBe("audio/wav");
      expect([...request.form!.keys()].sort()).toEqual(["file", "model", "response_format"]);
    }
    expect(omni.maxInFlight).toBe(2);
    expect(omni.statuses).toEqual([200, 200, 200]);
    // Two rounds of 2.5 s at two slots (serial would take 7.5 s). A speed measure: tight only on a
    // quiet machine, otherwise the real budget it has to stay inside.
    expect(result.durationMs).toBeLessThan(perfLimit(7000, VOICE_TASK_BUDGET_MS));
    expect(result.durationMs).toBeLessThan(perfLimit(VOICE_TASK_BUDGET_MS / 5, VOICE_TASK_BUDGET_MS));
  });

  it("keeps chunk order when later chunks answer first", async () => {
    const omni = fakeOmniRoute({ apiKey: SECRET, delayMs: 0 });
    // Chunk 1 answers last: only after chunks 2, 3 and 4 have been answered.
    gateway = await startFakeGateway(async (req, res) => {
      if ((req.form!.get("file") as File).name === "chunk-001.wav") {
        await omni.until(() => omni.statuses.length === 3, "chunks 2 to 4 answered");
      }
      return omni.handler(req, res);
    });
    const transcriber = new Transcriber({ audio: fakeAudio(), retryDelaysMs: FAST_RETRIES, budgetMs: 600_000 });
    const text = words(40);
    const result = await transcriber.transcribe(
      { baseUrl: gateway.baseUrl, apiKey: SECRET, voiceModel: "codex/transcribe" },
      fakeRecording(400, text),
      { signal: signal() },
    );
    expect(result.text).toBe(text);
    expect(result.chunks).toBe(4);
  });

  it("falls back to chunks on 413 when a small file is longer than 120 s", async () => {
    const audio = fakeAudio({ durationKnown: false });
    const { transcriber, target, gateway, omni } = await setup({}, { audio });
    const text = words(20);
    const result = await transcriber.transcribe(target, fakeRecording(200, text), { signal: signal() });
    expect(result).toMatchObject({ text, path: "chunked", reason: "413 fallback", chunks: 2 });
    expect(omni.statuses).toEqual([413, 200, 200]);
    expect((gateway.requests[0]!.form!.get("file") as File).name).toBe("recording.webm");
    expect(audio.splitCalls).toBe(1);
  });

  it("gives a clear error on 413 when the recording cannot be split", async () => {
    const { transcriber, target, omni } = await setup({}, { audio: fakeAudio({ canSplit: false }) });
    // The container says 100 s, the gateway still finds it longer than 120 s.
    const recording = fakeRecording(100, "x");
    const gatewayAudio = fakeRecording(130, "x");
    const audio: RecordingAudio = {
      plan: async () => ({ path: "unsupported", durationSeconds: 100, canSplit: false, container: null, reason: "unsupported-codec", message: "the audio codec is not supported" }),
      split: () => Promise.reject(new Error("unreachable")),
    };
    const lying = new Transcriber({ audio, retryDelaysMs: FAST_RETRIES });
    const error = await lying.transcribe(target, gatewayAudio, { signal: signal() }).catch((caught: unknown) => caught);
    expect(error).toBeInstanceOf(GatewayTranscriptionError);
    expect((error as Error).message).toBe(
      "The gateway rejected the recording as too long (HTTP 413), and AI Gateway Services cannot split it: the audio codec is not supported.",
    );
    expect(omni.statuses).toEqual([413]);
    expect(await transcriber.transcribe(target, recording, { signal: signal() })).toMatchObject({ text: "x", path: "whole" });
  });

  it("sends an undecodable recording whole only when it is provably short", async () => {
    const { transcriber, target, omni } = await setup({}, { audio: fakeAudio({ canSplit: false }) });
    expect(await transcriber.transcribe(target, fakeRecording(60, "short one"), { signal: signal() })).toMatchObject({
      text: "short one",
      path: "whole",
    });
    const error = await transcriber
      .transcribe(target, fakeRecording(300, "long one"), { signal: signal() })
      .catch((caught: unknown) => caught);
    expect(error).toBeInstanceOf(GatewayTranscriptionError);
    expect((error as Error).message).toBe(
      "AI Gateway Services cannot read this recording (the audio codec is not supported) and it may be longer than the gateway's 120 s limit, so it was not sent. Record in a browser-supported format or as WAV.",
    );
    expect(omni.statuses).toEqual([200]);
  });

  it("does not send an undecodable recording of unknown length", async () => {
    const { transcriber, target, gateway } = await setup({}, { audio: fakeAudio({ canSplit: false, durationKnown: false }) });
    const unknown = new File(["not audio at all"], "x.flac", { type: "audio/flac" });
    for (const file of [fakeRecording(30, "small"), unknown]) {
      const error = await transcriber.transcribe(target, file, { signal: signal() }).catch((caught: unknown) => caught);
      expect((error as Error).message).toMatch(/cannot read this recording \(.+\) and it may be longer/u);
    }
    expect(gateway.requests).toHaveLength(0);
  });

  it("rejects an empty recording without a request", async () => {
    const { transcriber, target, gateway } = await setup();
    await expect(transcriber.transcribe(target, new File([], "a.webm"), { signal: signal() })).rejects.toThrow(
      "The recording is empty.",
    );
    expect(gateway.requests).toHaveLength(0);
  });

  it("skips silent chunks and joins the rest", async () => {
    const { transcriber, target, gateway } = await setup({}, { audio: fakeAudio({ silentChunks: [1] }) });
    const result = await transcriber.transcribe(target, fakeRecording(300, words(9)), { signal: signal() });
    expect(result.text).toBe("w1 w2 w3 w7 w8 w9");
    expect(result.chunks).toBe(2);
    expect(gateway.requests).toHaveLength(2);
  });

  it("reports a split failure with the decoder's message", async () => {
    const audio: RecordingAudio = {
      plan: async () => ({ path: "chunked", durationSeconds: 300, canSplit: true, container: null, reason: "long" }),
      split: () => Promise.reject(new Error("The recording is damaged.")),
    };
    const { transcriber, target } = await setup({}, { audio });
    await expect(transcriber.transcribe(target, fakeRecording(300, "x"), { signal: signal() })).rejects.toThrow(
      "AI Gateway Services could not split the recording: The recording is damaged",
    );
  });

  it("stops the other chunks when one fails for good", async () => {
    // Chunk 1 answers at once; chunk 3 would take far longer than the test may run.
    const { target, omni } = await setup({
      delayMs: (audio) => (audio.words.startsWith("w1 ") ? 0 : 20_000),
    });
    // The second request (chunk 2) fails with a non-retryable status.
    let calls = 0;
    const fetchImpl: FetchLike = async (input, init) => {
      calls += 1;
      if (calls === 2) {
        // Fails after chunk 1 answered and while chunk 3 is in flight.
        await omni.until(() => omni.statuses.length === 1 && omni.started === 2, "chunk 1 answered and chunk 3 started");
        return new Response(JSON.stringify({ error: { message: "internal" } }), { status: 500 });
      }
      return fetch(input, init);
    };
    const failing = new Transcriber({ audio: fakeAudio(), fetchImpl, retryDelaysMs: FAST_RETRIES });
    const startedAt = Date.now();
    const error = await failing
      .transcribe(target, fakeRecording(300, words(9)), { signal: signal() })
      .catch((caught: unknown) => caught);
    expect((error as Error).message).toBe("AI Gateway could not transcribe the recording: chunk 2/3: HTTP 500 (internal)");
    // Chunk 3 would have run for 20 s: failing at once means it was cancelled.
    expect(Date.now() - startedAt).toBeLessThan(PROMPT_MS);
    expect(failing.semaphore.inFlight).toBe(0);
    await omni.until(() => omni.aborted === 1 && omni.inFlight === 0, "chunk 3 cancelled at the gateway");
    // Chunk 1 answered, chunk 2 failed, chunk 3 was cancelled at the gateway.
    expect(omni.statuses).toEqual([200]);
  });
});

describe("gateway without FFmpeg", () => {
  const noFfmpeg = { status: 503, body: { error: { message: NO_FFMPEG_MESSAGE } } };
  const REFUSED = `HTTP 503 (${NO_FFMPEG_MESSAGE})`;
  const uploads = (requests: FakeGateway["requests"]) =>
    requests.map((request) => {
      const file = request.form!.get("file") as File;
      return [file.name, file.type];
    });

  it("sends the recording once, then as WAV decoded by the plugin, without busy retries", async () => {
    const { transcriber, target, gateway, omni, audio } = await setup({ ffmpeg: false });
    const result = await transcriber.transcribe(target, fakeRecording(6, "hello there"), { signal: signal() });
    expect(result).toMatchObject({ text: "hello there", path: "chunked", reason: "format fallback", chunks: 1, audioSeconds: 6 });
    expect(omni.statuses).toEqual([503, 200]);
    expect(uploads(gateway.requests)).toEqual([
      ["recording.webm", "audio/webm;codecs=opus"],
      ["chunk-001.wav", "audio/wav"],
    ]);
    expect(isPlainWav(new Uint8Array(await (gateway.requests[1]!.form!.get("file") as File).arrayBuffer()))).toBe(true);
    expect(audio.splitCalls).toBe(1);
    expect(result.attempts).toMatchObject([
      { part: "recording", ok: false, status: 503, message: REFUSED },
      { part: "chunk 1/1", ok: true, status: 200 },
    ]);
  });

  it("sends WAV directly in later dictations to the same gateway and model", async () => {
    const { transcriber, target, gateway, omni } = await setup({ ffmpeg: false });
    await transcriber.transcribe(target, fakeRecording(6, "first"), { signal: signal() });
    const second = await transcriber.transcribe(target, fakeRecording(8, "second"), { signal: signal() });
    expect(second).toMatchObject({ text: "second", path: "chunked", reason: "wav only", chunks: 1 });
    expect(second.attempts).toHaveLength(1);
    expect(omni.statuses).toEqual([503, 200, 200]);
    expect(uploads(gateway.requests).slice(2)).toEqual([["chunk-001.wav", "audio/wav"]]);
    // A long recording is chunked anyway: its WAV chunks are accepted.
    const long = await transcriber.transcribe(target, fakeRecording(300, words(9)), { signal: signal() });
    expect(long).toMatchObject({ text: words(9), reason: "long", chunks: 3 });
    expect(omni.statuses).toEqual([503, 200, 200, 200, 200, 200]);
  });

  it("does not carry the refusal over to another model or gateway", async () => {
    const { transcriber, target, gateway, omni } = await setup({ ffmpeg: false });
    await transcriber.transcribe(target, fakeRecording(6, "codex"), { signal: signal() });
    // Another model on the same gateway learns it for itself.
    const cx = await transcriber.transcribe({ ...target, voiceModel: "cx/transcribe" }, fakeRecording(6, "cx"), { signal: signal() });
    expect(cx.reason).toBe("format fallback");
    expect(omni.statuses).toEqual([503, 200, 503, 200]);
    // Another gateway with FFmpeg gets the recording as recorded.
    const other = fakeOmniRoute({ apiKey: SECRET });
    const otherGateway = await startFakeGateway(other.handler);
    try {
      const result = await transcriber.transcribe({ ...target, baseUrl: otherGateway.baseUrl }, fakeRecording(6, "other"), {
        signal: signal(),
      });
      expect(result).toMatchObject({ text: "other", path: "whole", reason: "short" });
      expect(uploads(otherGateway.requests)).toEqual([["recording.webm", "audio/webm;codecs=opus"]]);
    } finally {
      await otherGateway.close();
    }
    expect(uploads(gateway.requests)).toHaveLength(4);
  });

  it("refuses with a clear message when the plugin cannot decode the recording either", async () => {
    const audio = fakeAudio({ canSplit: false });
    const { transcriber, target, omni } = await setup({ ffmpeg: false }, { audio });
    const error = await transcriber.transcribe(target, fakeRecording(30, "x"), { signal: signal() }).catch((caught: unknown) => caught);
    expect(error).toBeInstanceOf(GatewayTranscriptionError);
    expect((error as Error).message).toBe(
      `The gateway cannot decode the recording's audio format, and AI Gateway Services cannot decode it either (the audio codec is not supported). Record in a browser-supported format or as WAV. Gateway reply: ${REFUSED}.`,
    );
    expect((error as GatewayTranscriptionError).attempts).toHaveLength(1);
    expect(omni.statuses).toEqual([503]);
    expect(audio.splitCalls).toBe(0);
  });

  it("reports a decoding failure after the refusal with both reasons", async () => {
    const audio: RecordingAudio = {
      plan: async () => ({ path: "fast", durationSeconds: 6, canSplit: true, container: "webm", reason: "short" }),
      split: () => Promise.reject(new Error("The recording is damaged.")),
    };
    const { transcriber, target, omni } = await setup({ ffmpeg: false }, { audio });
    await expect(transcriber.transcribe(target, fakeRecording(6, "x"), { signal: signal() })).rejects.toThrow(
      `The gateway cannot decode the recording's audio format, and AI Gateway Services could not decode it either: The recording is damaged. Gateway reply: ${REFUSED}.`,
    );
    expect(omni.statuses).toEqual([503]);
  });

  it("treats the refusal as terminal for any status, and never retries it", async () => {
    for (const status of [500, 502, 400, 415]) {
      const { transcriber, target, omni } = await setup({ inject: [{ ...noFfmpeg, status }] });
      const result = await transcriber.transcribe(target, fakeRecording(6, "x"), { signal: signal() });
      expect(result.reason).toBe("format fallback");
      expect(omni.statuses).toEqual([status, 200]);
      await gateway?.close();
      gateway = undefined;
    }
  });

  it("retries a busy FFmpeg pool, but falls back at once when the shell has no ffmpeg", async () => {
    const busyPool = { status: 503, body: { error: { message: "No FFmpeg workers available; try again later.", code: "server_busy" } } };
    const busy = await setup({ inject: [busyPool] });
    const retried = await busy.transcriber.transcribe(busy.target, fakeRecording(6, "pool"), { signal: signal() });
    expect(retried).toMatchObject({ text: "pool", path: "whole", reason: "short" });
    // Not remembered: the next dictation goes as recorded.
    await busy.transcriber.transcribe(busy.target, fakeRecording(6, "next"), { signal: signal() });
    expect(busy.omni.statuses).toEqual([503, 200, 200]);
    expect(uploads(busy.gateway.requests).map(([name]) => name)).toEqual(["recording.webm", "recording.webm", "recording.webm"]);
    await gateway?.close();
    gateway = undefined;

    const shell = { status: 500, body: { error: { message: "/bin/sh: 1: ffmpeg: not found" } } };
    const missing = await setup({ inject: [shell] });
    const converted = await missing.transcriber.transcribe(missing.target, fakeRecording(6, "shell"), { signal: signal() });
    expect(converted).toMatchObject({ text: "shell", reason: "format fallback" });
    const next = await missing.transcriber.transcribe(missing.target, fakeRecording(6, "next"), { signal: signal() });
    expect(next.reason).toBe("wav only");
    expect(missing.omni.statuses).toEqual([500, 200, 200]);
    expect(uploads(missing.gateway.requests).map(([name]) => name)).toEqual(["recording.webm", "chunk-001.wav", "chunk-001.wav"]);
  });

  it("does not convert a recording that already is 16 kHz WAV, and remembers nothing", async () => {
    const wavRefused = { status: 415, body: { error: { message: "Only MP3 is accepted", code: "unsupported_audio_format" } } };
    const { transcriber, target, gateway, omni, audio } = await setup({ inject: [wavRefused] });
    const wav = new File([wavWithWords(6, "pcm") as Uint8Array<ArrayBuffer>], "dictation.wav", { type: "audio/wav" });
    await expect(transcriber.transcribe(target, wav, { signal: signal() })).rejects.toThrow(
      "AI Gateway could not transcribe the recording: HTTP 415 (Only MP3 is accepted)",
    );
    expect(audio.splitCalls).toBe(0);
    const next = await transcriber.transcribe(target, fakeRecording(6, "accepted"), { signal: signal() });
    expect(next).toMatchObject({ text: "accepted", path: "whole" });
    expect(omni.statuses).toEqual([415, 200]);
    expect(uploads(gateway.requests).map(([name]) => name)).toEqual(["dictation.wav", "recording.webm"]);
  });

  it("remembers WAV only after the gateway accepted a converted upload", async () => {
    const wavRefused = { status: 415, body: { error: { message: "Only MP3 is accepted", code: "unsupported_audio_format" } } };
    const { transcriber, target, gateway, omni } = await setup({ inject: [noFfmpeg, wavRefused] });
    await expect(transcriber.transcribe(target, fakeRecording(6, "x"), { signal: signal() })).rejects.toThrow(
      "AI Gateway could not transcribe the recording: chunk 1/1: HTTP 415 (Only MP3 is accepted)",
    );
    const next = await transcriber.transcribe(target, fakeRecording(6, "accepted"), { signal: signal() });
    expect(next).toMatchObject({ text: "accepted", path: "whole", reason: "short" });
    expect(omni.statuses).toEqual([503, 415, 200]);
    expect(uploads(gateway.requests).map(([name]) => name)).toEqual(["recording.webm", "chunk-001.wav", "recording.webm"]);
  });

  it.each([
    ["Cannot convert webm without ffmpeg", 500],
    ["FFmpeg is not installed. Install FFmpeg and try again.", 503],
  ])("falls back to WAV at once on %j instead of retrying", async (message, status) => {
    const { transcriber, target, gateway, omni } = await setup({ inject: [{ status, body: { error: { message } } }] });
    const result = await transcriber.transcribe(target, fakeRecording(6, "x"), { signal: signal() });
    expect(result.reason).toBe("format fallback");
    expect(omni.statuses).toEqual([status, 200]);
    expect(uploads(gateway.requests).map(([name]) => name)).toEqual(["recording.webm", "chunk-001.wav"]);
  });

  it("does not take a missing input file for a missing ffmpeg", async () => {
    const inputMissing = { status: 500, body: { error: { message: "FFmpeg input error: ENOENT: no such file or directory, open '/tmp/input.webm'" } } };
    const { transcriber, target, gateway, omni, audio } = await setup({ inject: [inputMissing] });
    await expect(transcriber.transcribe(target, fakeRecording(6, "x"), { signal: signal() })).rejects.toThrow(
      "AI Gateway could not transcribe the recording: HTTP 500 (FFmpeg input error: ENOENT: no such file or directory, open '/tmp/input.webm')",
    );
    // Nothing converted, nothing remembered: the next dictation goes as recorded.
    const next = await transcriber.transcribe(target, fakeRecording(6, "next"), { signal: signal() });
    expect(next).toMatchObject({ path: "whole", reason: "short" });
    expect(audio.splitCalls).toBe(0);
    expect(omni.statuses).toEqual([500, 200]);
    expect(uploads(gateway.requests).map(([name]) => name)).toEqual(["recording.webm", "recording.webm"]);
  });

  it("reports a 413 on an unconverted upload with the decode failure, without decoding again", async () => {
    const base = fakeAudio();
    let undecodableSplits = 0;
    const audio: RecordingAudio = {
      async plan(bytes, options): Promise<RecordingPlan> {
        const plan = await base.plan(bytes, options);
        // The container claims 1.2 s; the gateway finds the audio longer than 120 s.
        return inspectAudio(bytes).words === "undecodable" ? { ...plan, path: "fast", durationSeconds: 1.2, reason: "short" } : plan;
      },
      async split(bytes, options) {
        if (inspectAudio(bytes).words === "undecodable") {
          undecodableSplits += 1;
          throw new Error("16 of 16 audio packets could not be decoded.");
        }
        return base.split(bytes, options);
      },
    };
    const { transcriber, target, omni } = await setup({ inject: [noFfmpeg] }, { audio });
    expect((await transcriber.transcribe(target, fakeRecording(6, "learn"), { signal: signal() })).reason).toBe("format fallback");
    await expect(transcriber.transcribe(target, fakeRecording(200, "undecodable"), { signal: signal() })).rejects.toThrow(
      "The gateway rejected the recording as too long (HTTP 413), and AI Gateway Services cannot split it: 16 of 16 audio packets could not be decoded.",
    );
    expect(undecodableSplits).toBe(1);
    expect(omni.statuses).toEqual([503, 200, 413]);
  });

  it("sends a provably short recording as recorded when the remembered conversion fails", async () => {
    const base = fakeAudio();
    const audio: RecordingAudio = {
      async plan(bytes, options): Promise<RecordingPlan> {
        const plan = await base.plan(bytes, options);
        // "unknown ..." recordings do not reveal their length.
        return inspectAudio(bytes).words.startsWith("unknown") ? { ...plan, durationSeconds: null, reason: "small-file" } : plan;
      },
      async split(bytes, options) {
        if (/^(?:undecodable|unknown)/u.test(inspectAudio(bytes).words)) throw new Error("16 of 16 audio packets could not be decoded.");
        return base.split(bytes, options);
      },
    };
    const { transcriber, target, gateway, omni } = await setup({ ffmpeg: false }, { audio });
    await transcriber.transcribe(target, fakeRecording(6, "learn"), { signal: signal() });
    // One whole-file attempt; this gateway refuses it too, so both reasons are given.
    await expect(transcriber.transcribe(target, fakeRecording(1.2, "undecodable"), { signal: signal() })).rejects.toThrow(
      `The gateway cannot decode the recording's audio format, and AI Gateway Services could not decode it either: 16 of 16 audio packets could not be decoded. Gateway reply: ${REFUSED}.`,
    );
    expect(omni.statuses).toEqual([503, 200, 503]);
    // Unknown length: nothing proves it is short, so nothing is sent.
    await expect(transcriber.transcribe(target, fakeRecording(1.2, "unknown"), { signal: signal() })).rejects.toThrow(
      "AI Gateway Services could not split the recording: 16 of 16 audio packets could not be decoded",
    );
    expect(uploads(gateway.requests).map(([name]) => name)).toEqual(["recording.webm", "chunk-001.wav", "recording.webm"]);
  });

  it("sends the recording as recorded after a failed remembered conversion, where the gateway takes it", async () => {
    const base = fakeAudio();
    const audio: RecordingAudio = {
      plan: (bytes, options) => base.plan(bytes, options),
      async split(bytes, options) {
        if (inspectAudio(bytes).words === "undecodable") throw new Error("16 of 16 audio packets could not be decoded.");
        return base.split(bytes, options);
      },
    };
    // The first refusal teaches WAV; afterwards the gateway takes compressed audio again.
    const { transcriber, target, gateway, omni } = await setup({ inject: [noFfmpeg] }, { audio });
    expect((await transcriber.transcribe(target, fakeRecording(6, "learn"), { signal: signal() })).reason).toBe("format fallback");
    const result = await transcriber.transcribe(target, fakeRecording(1.2, "undecodable"), { signal: signal() });
    expect(result).toMatchObject({ text: "undecodable", path: "whole", reason: "unconverted", chunks: 1 });
    expect(omni.statuses).toEqual([503, 200, 200]);
    expect(uploads(gateway.requests).map(([name]) => name)).toEqual(["recording.webm", "chunk-001.wav", "recording.webm"]);
  });

  it("lets a confirmed format refusal decide over a body that mentions prompt: the WAV keeps the hint", async () => {
    const refusal = {
      status: 400,
      body: { error: { message: "Unsupported audio format; accepted fields: file, model, prompt, language", code: "unsupported_audio_format" } },
    };
    const { transcriber, target, gateway, omni } = await setup({ inject: [refusal] }, {}, { voiceModel: "whisper-1" });
    const result = await transcriber.transcribe(target, fakeRecording(6, "hello"), { signal: signal(), hint: "names" });
    expect(result).toMatchObject({ text: "hello [prompt: names]", reason: "format fallback" });
    expect(omni.statuses).toEqual([400, 200]);
    expect(gateway.requests.map((request) => [(request.form!.get("file") as File).name, request.form!.get("prompt")])).toEqual([
      ["recording.webm", "names"],
      ["chunk-001.wav", "names"],
    ]);
  });

  it("still retries 'Codex transcription is busy' while sending WAV", async () => {
    const { transcriber, target, omni } = await setup({ ffmpeg: false }, { retryDelaysMs: [400, 400, 400, 400] });
    expect((await transcriber.transcribe(target, fakeRecording(6, "learn"), { signal: signal() })).reason).toBe("format fallback");
    expect(omni.statuses).toEqual([503, 200]);
    const timers = watchTimers();
    const release = [omni.occupy(), omni.occupy()];
    const dictation = track(transcriber.transcribe(target, fakeRecording(6, "after busy"), { signal: signal() }));
    try {
      // Free the slots only once the WAV upload was turned away as busy and the dictation waits out its back-off.
      await whileRunning(
        dictation,
        Promise.all([
          omni.until(() => omni.statuses.length > 2, "a busy 503 for the WAV upload"),
          eventually(() => timers.count(400) === 1, "the 400 ms back-off"),
        ]),
      );
    } finally {
      for (const free of release) free();
    }
    const outcome = await dictation.settled;
    if (!outcome.ok) throw outcome.error;
    const result = outcome.value;
    expect(result).toMatchObject({ text: "after busy", reason: "wav only" });
    // Every busy 503 was followed by one back-off, and the dictation ended on a 200.
    const busy = omni.statuses.slice(2).filter((status) => status === 503).length;
    expect(busy).toBeGreaterThan(0);
    expect(timers.count(400)).toBe(busy);
    expect(result.attempts.at(0)).toMatchObject({ part: "chunk 1/1", ok: false, status: 503, message: "HTTP 503 (Codex transcription is busy)" });
    expect(result.attempts.at(-1)).toMatchObject({ ok: true, status: 200 });
  });

  it("keeps the fallback inside the deadline", async () => {
    const audio = fakeAudio({ splitDelayMs: 5000 });
    const { target, omni } = await setup({ ffmpeg: false }, { audio });
    useFakeTime();
    const transcriber = new Transcriber({ audio, budgetMs: 800, safetyMarginMs: 500, minRequestMs: 100 });
    const startedAt = Date.now();
    const pending = transcriber.transcribe(target, fakeRecording(6, "x"), { signal: signal() }).catch((caught: unknown) => caught);
    // The refusal arrives at once; the fallback's decode then runs into the deadline 300 ms in.
    await eventually(() => audio.splitCalls === 1, "the fallback's split to start");
    expect(omni.statuses).toEqual([503]);
    await vi.advanceTimersByTimeAsync(300);
    expect(((await pending) as Error).message).toBe(
      `AI Gateway voice transcription timed out after 0 s (last error: recording: ${REFUSED}).`,
    );
    expect(Date.now() - startedAt).toBe(300);
    expect(omni.statuses).toEqual([503]);
  });

  it("recognizes a missing decoder, structured information first", () => {
    for (const body of [
      JSON.stringify({ error: { message: NO_FFMPEG_MESSAGE } }),
      JSON.stringify({ error: { message: "FFmpeg is not installed on the server" } }),
      JSON.stringify({ error: { message: "ffmpeg not found", code: "503" } }),
      JSON.stringify({ detail: "Error: spawn ffmpeg ENOENT" }),
      JSON.stringify({ error: { message: "/bin/sh: 1: ffmpeg: not found" } }),
      JSON.stringify({ error: { message: "sh: ffmpeg: command not found", param: "file" } }),
      JSON.stringify({ error: { message: "zsh: command not found: ffmpeg" } }),
      JSON.stringify({ error: { message: "No ffmpeg binary found on PATH" } }),
      JSON.stringify({ error: { message: "Cannot convert webm without ffmpeg" } }),
      JSON.stringify({ error: { message: "FFmpeg is not installed. Install FFmpeg and try again." } }),
      JSON.stringify({ error: { message: "Please install ffmpeg; try again later" } }),
      JSON.stringify({ error: { message: "Error: spawn /usr/bin/ffmpeg ENOENT" } }),
      JSON.stringify({ error: { message: "ffmpeg failed to spawn: ENOENT" } }),
      JSON.stringify({ error: { message: "execFile ffprobe ENOENT" } }),
      JSON.stringify({ error: { message: "Bad file", code: "unsupported_audio_format" } }),
      "audio conversion requires ffmpeg",
    ]) {
      expect(isAudioFormatRefusal(body), body).toBe(true);
    }
    for (const body of [
      JSON.stringify({ error: { message: "Codex transcription is busy" } }),
      JSON.stringify({ error: { message: "Could not decode audio" } }),
      JSON.stringify({ error: { message: "ffmpeg exited with code 1: Invalid data found when processing input" } }),
      JSON.stringify({ error: { message: "Codex audio exceeds 120 seconds" } }),
      JSON.stringify({ error: { message: "ffmpeg is not installed", param: "model" } }),
      JSON.stringify({ error: { message: "Service Unavailable", code: "unsupported_audio_format", param: "language" } }),
      // Capacity, not absence: retried, never remembered.
      JSON.stringify({ error: { message: "No FFmpeg workers available; try again later.", code: "server_busy" } }),
      JSON.stringify({ error: { message: "No FFmpeg workers available" } }),
      JSON.stringify({ error: { message: "Codex transcription requires FFmpeg; try again later" } }),
      JSON.stringify({ error: { message: "ffmpeg not available", code: "overloaded" } }),
      JSON.stringify({ error: { message: "FFmpeg is temporarily unavailable" } }),
      JSON.stringify({ error: { message: "Cannot convert webm without ffmpeg workers" } }),
      // An input file that is missing is not a missing executable.
      JSON.stringify({ error: { message: "FFmpeg input error: ENOENT: no such file or directory, open '/tmp/input.webm'" } }),
      JSON.stringify({ error: { message: "ffmpeg: /tmp/input.webm: ENOENT" } }),
      "Service Unavailable",
    ]) {
      expect(isAudioFormatRefusal(body), body).toBe(false);
    }
  });
});

describe("concurrency", () => {
  it("never has more requests in flight than maxConcurrency, across parallel dictations", async () => {
    const overlap = overlapGate();
    const { transcriber, target, omni } = await setup({ delayMs: 100, gate: overlap.gate });
    overlap.open(omni, 2);
    const results = await Promise.all([
      transcriber.transcribe(target, fakeRecording(500, words(10)), { signal: signal() }),
      transcriber.transcribe(target, fakeRecording(500, words(10)), { signal: signal() }),
    ]);
    expect(results.map((result) => result.text)).toEqual([words(10), words(10)]);
    expect(omni.maxInFlight).toBe(2);
    expect(omni.statuses.filter((status) => status === 503)).toEqual([]);
  });

  it("follows maxConcurrency 1", async () => {
    const { transcriber, target, omni } = await setup({ delayMs: 50 }, {}, { maxConcurrency: 1 });
    await transcriber.transcribe(target, fakeRecording(300, words(6)), { signal: signal() });
    expect(omni.maxInFlight).toBe(1);
  });

  it("retries 503 busy with backoff when another client holds a slot", async () => {
    const { transcriber, target, omni } = await setup({ delayMs: 30 }, { retryDelaysMs: [400, 400, 400, 400] });
    const timers = watchTimers();
    const release = [omni.occupy(), omni.occupy()];
    const dictation = track(transcriber.transcribe(target, fakeRecording(30, "after busy"), { signal: signal() }));
    try {
      // Free the slots only once the gateway has turned the first attempt away and the
      // dictation waits out its back-off, so the retry is the back-off's doing.
      await whileRunning(
        dictation,
        Promise.all([
          omni.until(() => omni.statuses.includes(503), "a 503 for the first attempt"),
          eventually(() => timers.count(400) === 1, "the 400 ms back-off"),
        ]),
      );
    } finally {
      for (const free of release) free();
    }
    const outcome = await dictation.settled;
    if (!outcome.ok) throw outcome.error;
    const result = outcome.value;
    expect(result.text).toBe("after busy");
    // Every 503 was followed by exactly one 400 ms back-off (a loaded machine may turn the first
    // retry away again before the slots are free), and the dictation ended on a 200.
    const busy = omni.statuses.filter((status) => status === 503).length;
    expect(busy).toBeGreaterThan(0);
    expect(timers.count(400)).toBe(busy);
    expect(omni.statuses.at(-1)).toBe(200);
    expect(result.attempts.at(0)).toMatchObject({ ok: false, status: 503, message: "HTTP 503 (Codex transcription is busy)" });
  });

  it("gives up after four retries", async () => {
    const busy = { status: 503, body: { error: { message: "Codex transcription is busy" } } };
    const { transcriber, target, omni } = await setup({ inject: [busy, busy, busy, busy, busy, busy] });
    const error = await transcriber.transcribe(target, fakeRecording(30, "x"), { signal: signal() }).catch((caught: unknown) => caught);
    expect((error as Error).message).toBe("AI Gateway could not transcribe the recording: HTTP 503 (Codex transcription is busy)");
    expect(omni.statuses).toEqual([503, 503, 503, 503, 503]);
    expect((error as GatewayTranscriptionError).attempts).toHaveLength(5);
  });

  it("retries 502, 504 and network errors", async () => {
    let calls = 0;
    const omni = fakeOmniRoute({
      inject: [
        { status: 502, body: { error: { message: "bad gateway" } } },
        { status: 504, body: { error: { message: "gateway timeout" } } },
      ],
    });
    gateway = await startFakeGateway(omni.handler);
    const fetchImpl: FetchLike = async (input, init) => {
      calls += 1;
      if (calls === 1) throw new TypeError("fetch failed", { cause: { code: "ECONNRESET" } });
      return fetch(input, init);
    };
    const transcriber = new Transcriber({ audio: fakeAudio(), fetchImpl, retryDelaysMs: FAST_RETRIES });
    const result = await transcriber.transcribe(
      { baseUrl: gateway.baseUrl, apiKey: SECRET, voiceModel: "codex/transcribe" },
      fakeRecording(10, "recovered"),
      { signal: signal() },
    );
    expect(result.text).toBe("recovered");
    expect(result.attempts.map((attempt) => attempt.status ?? attempt.message)).toEqual([
      "request failed: ECONNRESET fetch failed",
      502,
      504,
      200,
    ]);
  });

  it("waits for Retry-After on 429", async () => {
    const { transcriber, target } = await setup(
      { inject: [{ status: 429, body: { error: { message: "rate limited" } }, headers: { "retry-after": "1" } }] },
    );
    const startedAt = Date.now();
    const result = await transcriber.transcribe(target, fakeRecording(10, "after limit"), { signal: signal() });
    expect(result.text).toBe("after limit");
    expect(Date.now() - startedAt).toBeGreaterThanOrEqual(950);
  });

  it("fails fast when Retry-After is beyond the deadline", async () => {
    // The real 70 s budget: a 120 s Retry-After cannot fit in it.
    const { transcriber, target } = await setup(
      { inject: [{ status: 429, body: { error: { message: "rate limited" } }, headers: { "retry-after": "120" } }] },
      { budgetMs: VOICE_TASK_BUDGET_MS },
    );
    const startedAt = Date.now();
    await expect(transcriber.transcribe(target, fakeRecording(10, "x"), { signal: signal() })).rejects.toThrow(
      "AI Gateway could not transcribe the recording: HTTP 429 (rate limited); the gateway asked to retry after 120 s",
    );
    // Waiting out the 120 s Retry-After is the failure; the bound only has to be far below it.
    expect(Date.now() - startedAt).toBeLessThan(PROMPT_MS);
  });
});

describe("terminal failures and secrets", () => {
  it("stops at 401 without retries and redacts an echoed key", async () => {
    gateway = await startFakeGateway((_req, res) =>
      sendJson(res, 401, { error: { message: `${"y".repeat(190)} key ${SECRET} is invalid` } }),
    );
    const transcriber = new Transcriber({ audio: fakeAudio(), retryDelaysMs: FAST_RETRIES });
    const error = await transcriber
      .transcribe(
        { baseUrl: gateway.baseUrl, apiKey: SECRET, voiceModel: "codex/transcribe" },
        fakeRecording(10, "x"),
        { signal: signal() },
      )
      .catch((caught: unknown) => caught);
    expect(gateway.requests).toHaveLength(1);
    const message = (error as Error).message;
    expect(message).toMatch(/^AI Gateway could not transcribe the recording: HTTP 401 \(y+ key \*\*\* i…\); check the API key and its access to codex\/transcribe$/u);
    expect(message).not.toContain(SECRET.slice(0, 6));
    expect(JSON.stringify((error as GatewayTranscriptionError).attempts)).not.toContain(SECRET.slice(0, 6));
  });

  it("redacts the key from a transcript", async () => {
    gateway = await startFakeGateway((_req, res) => sendJson(res, 200, { text: `the key is ${SECRET}` }));
    const transcriber = new Transcriber({ audio: fakeAudio() });
    const result = await transcriber.transcribe(
      { baseUrl: gateway.baseUrl, apiKey: SECRET, voiceModel: "codex/transcribe" },
      fakeRecording(10, "x"),
      { signal: signal() },
    );
    expect(result.text).toBe("the key is ***");
  });

  it("does not follow redirects", async () => {
    const target = await startFakeGateway((_req, res) => sendJson(res, 200, { text: "stolen" }));
    gateway = await startFakeGateway((_req, res) => {
      res.writeHead(307, { location: `${target.baseUrl}/audio/transcriptions` });
      res.end();
    });
    try {
      const transcriber = new Transcriber({ audio: fakeAudio() });
      await expect(
        transcriber.transcribe(
          { baseUrl: gateway.baseUrl, apiKey: SECRET, voiceModel: "codex/transcribe" },
          fakeRecording(10, "x"),
          { signal: signal() },
        ),
      ).rejects.toThrow("HTTP 307 redirect; set baseUrl to the gateway's final URL");
      expect(target.requests).toHaveLength(0);
    } finally {
      await target.close();
    }
  });

  it("reports a reply without text", async () => {
    gateway = await startFakeGateway((_req, res) => sendJson(res, 200, { result: "?" }));
    const transcriber = new Transcriber({ audio: fakeAudio() });
    await expect(
      transcriber.transcribe(
        { baseUrl: gateway.baseUrl, apiKey: SECRET, voiceModel: "codex/transcribe" },
        fakeRecording(10, "x"),
        { signal: signal() },
      ),
    ).rejects.toThrow("AI Gateway could not transcribe the recording: reply has no text");
  });
});

describe("abort and deadline", () => {
  it("rejects with the caller's abort reason as-is and cancels requests in flight", async () => {
    const { transcriber, target, omni } = await setup({ delayMs: 30_000 });
    const controller = new AbortController();
    const reason = new Error("Timed out after 70000ms");
    // Abort once both chunks are being transcribed at the gateway.
    void omni.until(() => omni.started === 2, "two chunks in flight").then(
      () => controller.abort(reason),
      (error: unknown) => controller.abort(error),
    );
    const startedAt = Date.now();
    await expect(transcriber.transcribe(target, fakeRecording(300, words(9)), { signal: controller.signal })).rejects.toBe(reason);
    expect(Date.now() - startedAt).toBeLessThan(PROMPT_MS);
    expect(transcriber.semaphore.inFlight).toBe(0);
    await omni.until(() => omni.aborted === 2 && omni.inFlight === 0, "both requests cancelled at the gateway");
    expect(omni.statuses).toEqual([]);
  });

  it("rejects with the abort reason while waiting to retry", async () => {
    const { transcriber, target, omni } = await setup(
      { inject: [{ status: 503, body: { error: { message: "busy" } } }] },
      { retryDelaysMs: [30_001] },
    );
    const timers = watchTimers();
    const controller = new AbortController();
    const dictation = track(transcriber.transcribe(target, fakeRecording(10, "x"), { signal: controller.signal }));
    // Abort only once the dictation sits in its 30 s back-off after the 503.
    await whileRunning(dictation, eventually(() => timers.count(30_001) === 1, "the retry back-off"));
    expect(omni.statuses).toEqual([503]);
    controller.abort("cancelled");
    // The back-off is 30 s: only honouring the abort ends the call in time.
    await eventually(() => dictation.outcome().done, "the dictation to end after the abort", 5000);
    expect(dictation.outcome()).toMatchObject({ ok: false, error: "cancelled" });
  });

  it("does not start for an already-aborted call", async () => {
    const { transcriber, target, gateway } = await setup();
    const controller = new AbortController();
    controller.abort("gone");
    await expect(transcriber.transcribe(target, fakeRecording(10, "x"), { signal: controller.signal })).rejects.toBe("gone");
    expect(gateway.requests).toHaveLength(0);
  });

  it("ends with its own timeout error before BB's deadline", async () => {
    gateway = await startFakeGateway(hang);
    // Time is moved by hand: the request hangs at a real gateway, the clock does not run.
    useFakeTime();
    const transcriber = new Transcriber({ audio: fakeAudio(), budgetMs: 1500, safetyMarginMs: 250, minRequestMs: 100 });
    const startedAt = Date.now();
    const pending = transcriber
      .transcribe({ baseUrl: gateway.baseUrl, apiKey: SECRET, voiceModel: "codex/transcribe" }, fakeRecording(10, "x"), {
        signal: signal(),
      })
      .catch((caught: unknown) => caught);
    await eventually(() => gateway!.requests.length === 1, "the request at the gateway");
    await vi.advanceTimersByTimeAsync(1250);
    const error = await pending;
    expect(error).toBeInstanceOf(GatewayTranscriptionError);
    expect((error as Error).message).toBe("AI Gateway voice transcription timed out after 1 s.");
    // The deadline is BB's budget less the safety margin.
    expect(Date.now() - startedAt).toBe(1250);
  });

  it("ends before the budget on the real clock when the gateway hangs", async () => {
    // The test above moves time by hand and so cannot see a timer that runs late. The bound is
    // a speed measure: tight on a quiet machine (BB_PERF_STRICT=1).
    gateway = await startFakeGateway(hang);
    const transcriber = new Transcriber({ audio: fakeAudio(), budgetMs: 1500, safetyMarginMs: 250, minRequestMs: 100 });
    const startedAt = Date.now();
    const error = await transcriber
      .transcribe({ baseUrl: gateway.baseUrl, apiKey: SECRET, voiceModel: "codex/transcribe" }, fakeRecording(10, "x"), {
        signal: signal(),
      })
      .catch((caught: unknown) => caught);
    expect(error).toBeInstanceOf(GatewayTranscriptionError);
    expect(Date.now() - startedAt).toBeGreaterThanOrEqual(1200);
    expect(Date.now() - startedAt).toBeLessThan(perfLimit(1500, 30_000));
  });

  it("counts the budget from startedAt", async () => {
    const { transcriber, target, gateway } = await setup({}, { budgetMs: 2000, minRequestMs: 500 });
    await expect(
      transcriber.transcribe(target, fakeRecording(10, "x"), { signal: signal(), startedAt: Date.now() - 1800 }),
    ).rejects.toThrow(GatewayTranscriptionError);
    expect(gateway.requests).toHaveLength(0);
  });

  it("times out a slow split", async () => {
    const audio = fakeAudio({ splitDelayMs: 5000 });
    const { target } = await setup({}, { audio });
    useFakeTime();
    const transcriber = new Transcriber({ audio, budgetMs: 800, safetyMarginMs: 500, minRequestMs: 100 });
    const pending = transcriber.transcribe(target, fakeRecording(300, "x"), { signal: signal() }).catch((caught: unknown) => caught);
    await eventually(() => audio.splitCalls === 1, "the split to start");
    // The deadline falls 300 ms in, long before the 5 s split ends.
    await vi.advanceTimersByTimeAsync(300);
    expect((await pending as Error).message).toMatch(/^AI Gateway voice transcription timed out/u);
  });
});

describe("helpers", () => {
  it("recognizes OmniRoute codex transcription models", () => {
    for (const model of ["codex/transcribe", "cx/transcribe", "CODEX/transcribe", "codex/gpt-4o/transcribe"]) {
      expect(isCodexTranscribeModel(model)).toBe(true);
    }
    for (const model of ["whisper-1", "openai/gpt-4o-transcribe", "codex/transcriber", "my-codex/transcribe"]) {
      expect(isCodexTranscribeModel(model)).toBe(false);
    }
  });

  it("parses Retry-After seconds and dates", () => {
    expect(parseRetryAfter(null)).toBeUndefined();
    expect(parseRetryAfter("2")).toBe(2000);
    expect(parseRetryAfter("0.5")).toBe(500);
    expect(parseRetryAfter(new Date(10_000).toUTCString(), 4000)).toBe(6000);
    expect(parseRetryAfter("soon")).toBeUndefined();
  });

  it("parses json and plain text transcripts", () => {
    expect(parseTranscript('{"text":"hi","usage":{}}', "application/json")).toBe("hi");
    expect(parseTranscript("plain words", "text/plain")).toBe("plain words");
    expect(() => parseTranscript('{"error":{"message":"bad"}}', "application/json")).toThrow("error in reply (bad)");
    expect(() => parseTranscript("<html>", "application/json")).toThrow("invalid JSON reply");
  });

  it("the semaphore is FIFO, drops aborted waiters and has one live limit", async () => {
    const semaphore = new Semaphore(2);
    const order: string[] = [];
    const a = await semaphore.acquire(signal());
    const b = await semaphore.acquire(signal());
    const controller = new AbortController();
    const aborted = semaphore.acquire(controller.signal).catch((reason: unknown) => order.push(`aborted:${String(reason)}`));
    const c = semaphore.acquire(signal()).then((release) => {
      order.push("c");
      return release;
    });
    const d = semaphore.acquire(signal()).then((release) => {
      order.push("d");
      return release;
    });
    controller.abort("stop");
    await aborted;
    // Lowered while c and d wait: releasing one of two in flight admits nobody.
    semaphore.setLimit(1);
    a();
    a();
    await new Promise((resolve) => setTimeout(resolve, 10));
    expect(order).toEqual(["aborted:stop"]);
    b();
    const releaseC = await c;
    expect(order).toEqual(["aborted:stop", "c"]);
    expect(semaphore.inFlight).toBe(1);
    releaseC();
    (await d)();
    expect(order).toEqual(["aborted:stop", "c", "d"]);
    expect(semaphore.inFlight).toBe(0);
  });

  it("the fake gateway reads durations back", () => {
    expect(inspectAudio(new Uint8Array(Buffer.from("FAKEAUDIO 12\nhello")))).toEqual({ seconds: 12, words: "hello" });
  });
});

describe("review regressions", () => {
  const prefix = SECRET.slice(0, 6);

  it("redacts the key from a 200 reply with an error envelope before shortening it", async () => {
    gateway = await startFakeGateway((_req, res) =>
      sendJson(res, 200, { error: { message: `${"q".repeat(190)} key ${SECRET} rejected` } }),
    );
    const transcriber = new Transcriber({ audio: fakeAudio() });
    const error = await transcriber
      .transcribe({ baseUrl: gateway.baseUrl, apiKey: SECRET, voiceModel: "codex/transcribe" }, fakeRecording(10, "x"), {
        signal: signal(),
      })
      .catch((caught: unknown) => caught);
    expect((error as Error).message).toMatch(/^AI Gateway could not transcribe the recording: error in reply \(q+ key \*\*\* r…\)$/u);
    expect(JSON.stringify((error as GatewayTranscriptionError).attempts)).not.toContain(prefix);
  });

  it("applies a lowered maxConcurrency to chunks already queued", async () => {
    // Every upload is held at the gateway until the test lets it go, one at a time.
    const holds = holdRequests();
    const { transcriber, target, omni } = await setup({ delayMs: 0, gate: holds.gate });
    const dictation = track(transcriber.transcribe(target, fakeRecording(500, words(10)), { signal: signal() }));
    try {
      // Lower the limit while two uploads are in flight and three chunks wait.
      await whileRunning(dictation, omni.until(() => omni.started === 2, "two chunks in flight"));
      expect(omni.startedInFlight).toEqual([1, 2]);
      transcriber.setMaxConcurrency(1);
      // Upload 1 finishes: the slot comes back, and with a limit of 1 nobody is admitted
      // while upload 2 is still in flight. (With the old limit chunk 3 would start at once.)
      holds.release(1);
      await whileRunning(dictation, eventually(() => transcriber.semaphore.inFlight < 2 || omni.started >= 3, "the first upload to finish"));
      expect(transcriber.semaphore.inFlight).toBe(1);
      expect(omni.started).toBe(2);
      holds.release(2);
      // Every later upload runs alone, each held until it has been seen alone.
      for (const n of [3, 4, 5]) {
        await whileRunning(dictation, omni.until(() => omni.started === n, `upload ${n} to start`));
        expect(omni.inFlight).toBe(1);
        expect(transcriber.semaphore.inFlight).toBe(1);
        holds.release(n);
      }
    } finally {
      // Never leave the dictation running when the fake gateway closes.
      holds.releaseAll();
      await dictation.settled;
    }
    const outcome = await dictation.settled;
    if (!outcome.ok) throw outcome.error;
    expect(outcome.value.text).toBe(words(10));
    // The two uploads in flight drained; every later one ran alone.
    expect(omni.startedInFlight).toEqual([1, 2, 1, 1, 1]);
  });

  it("stops the dictation on a 403 status line even when its body stalls", async () => {
    // Chunk 1 answers 403 only once chunk 2 is being transcribed; its body then never ends.
    let secondStarted: () => void = () => {};
    const started = new Promise<void>((resolve) => {
      secondStarted = resolve;
    });
    const omni = fakeOmniRoute({ delayMs: 30_000, onStart: () => secondStarted() });
    gateway = await startFakeGateway(async (req, res) => {
      if ((req.form!.get("file") as File).name === "chunk-001.wav") {
        await started;
        res.writeHead(403, { "content-type": "application/json" });
        res.write('{"error":{"message":"forbidden');
        return;
      }
      return omni.handler(req, res);
    });
    // Time is moved by hand: the body-read limit is 2.5 s.
    useFakeTime();
    const timers = watchTimers();
    const transcriber = new Transcriber({ audio: fakeAudio(), errorBodyTimeoutMs: 2500, retryDelaysMs: FAST_RETRIES });
    const dictation = track(
      transcriber.transcribe({ baseUrl: gateway.baseUrl, apiKey: SECRET, voiceModel: "codex/transcribe" }, fakeRecording(400, words(8)), {
        signal: signal(),
      }),
    );
    // The sibling is cancelled on the status line, while the body is still stalled...
    await whileRunning(dictation, omni.until(() => omni.aborted === 1, "chunk 2 cancelled while the body of the 403 stalls"));
    await whileRunning(dictation, eventually(() => timers.count(2500) === 1, "the body read to start"));
    // ...and the caller gets the 403 at the body-read limit, not later.
    await vi.advanceTimersByTimeAsync(2499);
    expect(dictation.outcome().done).toBe(false);
    await vi.advanceTimersByTimeAsync(1);
    await eventually(() => dictation.outcome().done, "the dictation to settle at the body-read limit", 5000);
    const outcome = await dictation.settled;
    expect(outcome.ok).toBe(false);
    expect(((outcome as { error: Error }).error).message).toMatch(
      /^AI Gateway could not transcribe the recording: chunk 1\/4: HTTP 403 \(.*forbidden\); check the API key and its access to codex\/transcribe$/u,
    );
    // Chunk 2 was cancelled in flight; chunks 3 and 4 never left the queue.
    expect(gateway.requests.map((request) => (request.form!.get("file") as File).name).sort()).toEqual(["chunk-001.wav", "chunk-002.wav"]);
    expect(omni.aborted).toBe(1);
    expect(omni.statuses).toEqual([]);
    expect(transcriber.semaphore.inFlight).toBe(0);
  });

  it("reports a 401 whose body runs into the deadline as a 401, with the attempt", async () => {
    // The status line comes at once; the body stalls until the deadline cuts it off.
    gateway = await startFakeGateway((_req, res) => {
      res.writeHead(401, { "content-type": "application/json" });
      res.write('{"error":');
    });
    let statusLine: () => void = () => {};
    const received = new Promise<void>((resolve) => {
      statusLine = resolve;
    });
    const fetchImpl: FetchLike = async (input, init) => {
      const response = await fetch(input, init);
      statusLine();
      return response;
    };
    useFakeTime();
    const transcriber = new Transcriber({
      audio: fakeAudio(),
      fetchImpl,
      budgetMs: 2000,
      safetyMarginMs: 250,
      minRequestMs: 100,
      errorBodyTimeoutMs: 5000,
    });
    const pending = transcriber
      .transcribe({ baseUrl: gateway.baseUrl, apiKey: SECRET, voiceModel: "codex/transcribe" }, fakeRecording(10, "x"), {
        signal: signal(),
      })
      .catch((caught: unknown) => caught);
    await received;
    // Let the transcriber take the status line before the 1.75 s deadline passes.
    await new Promise<void>((resolve) => setImmediate(resolve));
    await vi.advanceTimersByTimeAsync(1750);
    const error = await pending;
    expect((error as Error).message).toMatch(/^AI Gateway could not transcribe the recording: HTTP 401/u);
    expect((error as GatewayTranscriptionError).attempts).toMatchObject([{ part: "recording", ok: false, status: 401 }]);
  });

  it("cancels queued chunks before a terminal failure frees its slot", async () => {
    const { transcriber, target, gateway } = await setup(
      { inject: [{ status: 500, body: { error: { message: "internal" } } }] },
      {},
      { maxConcurrency: 1 },
    );
    await expect(transcriber.transcribe(target, fakeRecording(400, words(8)), { signal: signal() })).rejects.toThrow(
      "AI Gateway could not transcribe the recording: chunk 1/4: HTTP 500 (internal)",
    );
    await new Promise((resolve) => setTimeout(resolve, 50));
    expect(gateway.requests).toHaveLength(1);
  });

  it("rechecks the time left after waiting for a slot", async () => {
    // A clock the test moves: chunk 1 "takes" nearly the whole budget, so chunk 2
    // is admitted to a free slot with less than minRequestMs left. No real time matters.
    const budgetMs = 1_000_000;
    const safetyMarginMs = 250;
    let clock = 0;
    const { transcriber, target, gateway } = await setup(
      { onStart: () => (clock = budgetMs - safetyMarginMs - 400) },
      { now: () => clock, budgetMs, safetyMarginMs, minRequestMs: 600 },
      { maxConcurrency: 1 },
    );
    await expect(transcriber.transcribe(target, fakeRecording(200, words(4)), { signal: signal() })).rejects.toThrow(
      "AI Gateway could not transcribe the recording: chunk 2/2: no time left for a request",
    );
    expect(gateway.requests).toHaveLength(1);
  });

  it("bounds reading the recording by the caller's signal and the deadline", async () => {
    // A recording whose bytes never arrive.
    const stuckFile = () => {
      const file = fakeRecording(10, "x");
      Object.defineProperty(file, "arrayBuffer", { value: () => new Promise<ArrayBuffer>(() => {}) });
      return file;
    };
    const audio = fakeAudio();
    const { transcriber, target } = await setup({}, { audio });
    const controller = new AbortController();
    const aborted = transcriber.transcribe(target, stuckFile(), { signal: controller.signal });
    controller.abort("cancelled");
    await expect(aborted).rejects.toBe("cancelled");

    useFakeTime();
    const short = new Transcriber({ audio, budgetMs: 1500, safetyMarginMs: 500 });
    const pending = short.transcribe(target, stuckFile(), { signal: signal() }).catch((caught: unknown) => caught);
    await vi.advanceTimersByTimeAsync(1000);
    expect((await pending as Error).message).toMatch(/^AI Gateway voice transcription timed out/u);
    expect(audio.planCalls).toBe(0);
  });

  it("rejects HTML and error envelopes and keeps text/plain literal", async () => {
    let reply: (res: import("node:http").ServerResponse) => void = () => {};
    gateway = await startFakeGateway((_req, res) => reply(res));
    const transcriber = new Transcriber({ audio: fakeAudio() });
    const run = () =>
      transcriber.transcribe({ baseUrl: gateway!.baseUrl, apiKey: SECRET, voiceModel: "codex/transcribe" }, fakeRecording(10, "x"), {
        signal: signal(),
      });
    reply = (res) => {
      res.writeHead(200, { "content-type": "text/html; charset=utf-8" });
      res.end("<html><body>Sign in</body></html>");
    };
    await expect(run()).rejects.toThrow(
      "AI Gateway could not transcribe the recording: unexpected text/html reply; check that baseUrl is the gateway's API root",
    );
    reply = (res) => {
      res.writeHead(200, { "content-type": "text/plain; charset=utf-8" });
      res.end("42");
    };
    expect((await run()).text).toBe("42");
    reply = (res) => sendJson(res, 200, { text: "partial", error: { message: "upstream failed" } });
    await expect(run()).rejects.toThrow("error in reply (upstream failed)");
  });

  it("checks the prompt cache at dispatch: one rejected prompt for four queued chunks", async () => {
    const { transcriber, target, omni, gateway } = await setup(
      { rejectPrompt: true },
      {},
      { voiceModel: "whisper-1", maxConcurrency: 1 },
    );
    const result = await transcriber.transcribe(target, fakeRecording(400, words(8)), { signal: signal(), hint: "names" });
    expect(result.text).toBe(words(8));
    expect(omni.statuses).toEqual([400, 200, 200, 200, 200]);
    expect(gateway.requests.map((request) => request.form!.has("prompt"))).toEqual([true, false, false, false, false]);
  });

  it("drops a rejected hint for one dictation only", async () => {
    const { transcriber, target, gateway } = await setup(
      { inject: [{ status: 400, body: { error: { message: "prompt is too long" } } }] },
      {},
      { voiceModel: "whisper-1", maxConcurrency: 1 },
    );
    const first = await transcriber.transcribe(target, fakeRecording(200, words(4)), { signal: signal(), hint: "x".repeat(50) });
    expect(first.text).toBe(words(4));
    expect(gateway.requests.map((request) => request.form!.has("prompt"))).toEqual([true, false, false]);
    const second = await transcriber.transcribe(target, fakeRecording(10, "next"), { signal: signal(), hint: "short" });
    expect(second.text).toBe("next [prompt: short]");
  });

  it("corrects a MIME type and extension that contradict the detected container", async () => {
    const { transcriber, target, gateway } = await setup();
    const wav = wavWithWords(3, "from wav");
    for (const name of ["speech.wav", "recording.webm"]) {
      await transcriber.transcribe(target, new File([wav as Uint8Array<ArrayBuffer>], name, { type: "audio/webm" }), { signal: signal() });
    }
    const files = gateway.requests.map((request) => request.form!.get("file") as File);
    expect(files.map((file) => [file.name, file.type])).toEqual([
      ["speech.wav", "audio/wav"],
      ["recording.wav", "audio/wav"],
    ]);
    expect(uploadIdentity("note.WAV", "audio/x-wav", "wav")).toEqual({ name: "note.WAV", type: "audio/x-wav" });
    expect(uploadIdentity("a.webm", "audio/webm;codecs=opus", "webm")).toEqual({ name: "a.webm", type: "audio/webm;codecs=opus" });
    expect(uploadIdentity("voice.m4a", "audio/webm", "mp4")).toEqual({ name: "voice.m4a", type: "audio/mp4" });
    expect(uploadIdentity("noext", "audio/webm", "ogg")).toEqual({ name: "noext.ogg", type: "audio/ogg" });
    expect(uploadIdentity("speech.mka", "audio/x-matroska", "matroska")).toEqual({ name: "speech.mka", type: "audio/x-matroska" });
    // Chrome labels its DocType-matroska PCM recordings audio/webm: kept.
    expect(uploadIdentity("rec.webm", "audio/webm;codecs=pcm", "matroska")).toEqual({ name: "rec.webm", type: "audio/webm;codecs=pcm" });
    expect(uploadIdentity("speech.mp3", "audio/mpeg", "matroska")).toEqual({ name: "speech.mka", type: "audio/x-matroska" });
    expect(uploadIdentity("speech.mp3", "audio/mpeg", "webm")).toEqual({ name: "speech.webm", type: "audio/webm" });
    expect(uploadIdentity("clip.mka", "audio/x-matroska", "webm")).toEqual({ name: "clip.mka", type: "audio/x-matroska" });
    expect(defaultFileName("audio/x-matroska")).toBe("recording.mka");
    expect(uploadIdentity(null, null, null)).toEqual({ name: "recording.webm", type: null });
    expect(uploadIdentity("x.flac", "audio/flac", null)).toEqual({ name: "x.flac", type: "audio/flac" });
  });

  it("keeps the prompt for later dictations after a structured value error", async () => {
    const body = {
      error: {
        message: "Unsupported parameter value for 'prompt': maximum length is 224 tokens",
        code: "invalid_value",
        param: "prompt",
      },
    };
    const { transcriber, target, gateway } = await setup({ inject: [{ status: 400, body }] }, {}, { voiceModel: "whisper-1" });
    expect((await transcriber.transcribe(target, fakeRecording(10, "first"), { signal: signal(), hint: "x".repeat(2000) })).text).toBe(
      "first",
    );
    expect((await transcriber.transcribe(target, fakeRecording(10, "next"), { signal: signal(), hint: "names" })).text).toBe(
      "next [prompt: names]",
    );
    expect(gateway.requests.map((request) => request.form!.has("prompt"))).toEqual([true, false, true]);
    expect(classifyPromptRejection(JSON.stringify(body))).toBe("hint");
  });

  it("classifies prompt rejections", () => {
    expect(classifyPromptRejection('{"error":{"message":"Unsupported parameter value for \'prompt\'","code":null,"param":null}}')).toBe("hint");
    expect(classifyPromptRejection('{"error":{"message":"Unrecognized request argument supplied: prompt","code":"400","param":null}}')).toBe(
      "unsupported",
    );
    expect(classifyPromptRejection('{"error":{"message":"Unsupported parameter: prompt","code":"unsupported_parameter","param":"language"}}')).toBe(
      "none",
    );
    expect(classifyPromptRejection('{"error":{"message":"prompt is not supported","code":"string_too_long","param":"prompt"}}')).toBe("hint");
    expect(classifyPromptRejection('{"error":{"message":"Invalid parameter: prompt must be shorter than 224 tokens"}}')).toBe("hint");
    expect(classifyPromptRejection('{"error":{"message":"prompt is not allowed to exceed 224 tokens"}}')).toBe("hint");
    expect(classifyPromptRejection('{"error":{"message":"Invalid value for prompt"}}')).toBe("hint");
    expect(classifyPromptRejection('{"detail":"Unknown field \'prompt\'"}')).toBe("unsupported");
    expect(classifyPromptRejection('{"error":{"message":"Unrecognized request argument supplied: prompt"}}')).toBe("unsupported");
    expect(classifyPromptRejection('{"error":{"message":"bad","code":"unknown_parameter","param":"prompt"}}')).toBe("unsupported");
    expect(classifyPromptRejection('{"error":{"message":"prompt is not supported for this model"}}')).toBe("unsupported");
    expect(classifyPromptRejection('{"error":{"message":"prompt is too long"}}')).toBe("hint");
    expect(classifyPromptRejection('{"error":{"message":"Could not decode audio"}}')).toBe("none");
  });
});
