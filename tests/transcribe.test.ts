import { afterEach, describe, expect, it } from "vitest";

import type { FetchLike } from "../src/complete.js";
import {
  defaultFileName,
  GatewayTranscriptionError,
  isCodexTranscribeModel,
  parseRetryAfter,
  parseTranscript,
  Semaphore,
  Transcriber,
  VOICE_TASK_BUDGET_MS,
  type RecordingAudio,
  type TranscriberOptions,
  type TranscriptionTarget,
} from "../src/transcribe.js";
import { hang, sendJson, startFakeGateway, type FakeGateway } from "./helpers/fake-gateway.js";
import {
  CODEX_FIELDS_MESSAGE,
  fakeAudio,
  fakeOmniRoute,
  fakeRecording,
  inspectAudio,
  type FakeOmniRouteOptions,
} from "./helpers/fake-omniroute.js";

const SECRET = "sk-voice-test-secret";
const FAST_RETRIES = [10, 20, 40, 80];

let gateway: FakeGateway | undefined;

afterEach(async () => {
  await gateway?.close();
  gateway = undefined;
});

async function setup(
  omniOptions: FakeOmniRouteOptions = {},
  transcriberOptions: Partial<TranscriberOptions> = {},
  target: Partial<TranscriptionTarget> = {},
) {
  const omni = fakeOmniRoute({ apiKey: SECRET, ...omniOptions });
  gateway = await startFakeGateway(omni.handler);
  const audio = (transcriberOptions.audio ?? fakeAudio()) as ReturnType<typeof fakeAudio>;
  const transcriber = new Transcriber({ retryDelaysMs: FAST_RETRIES, random: () => 0, ...transcriberOptions, audio });
  const fullTarget: TranscriptionTarget = {
    baseUrl: gateway.baseUrl,
    apiKey: SECRET,
    voiceModel: "codex/transcribe",
    maxConcurrency: 2,
    ...target,
  };
  return { omni, gateway, audio, transcriber, target: fullTarget };
}

const signal = () => new AbortController().signal;

function words(count: number): string {
  return Array.from({ length: count }, (_, index) => `w${index + 1}`).join(" ");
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
    expect((gateway.requests[0]!.form!.get("file") as File).name).toBe("recording.mp4");
    expect(defaultFileName("audio/ogg;codecs=opus")).toBe("recording.ogg");
    expect(defaultFileName(null)).toBe("recording.webm");
  });
});

describe("long recordings", () => {
  it("transcribes a 5-minute recording in ordered chunks well inside the 70 s budget", async () => {
    // About 2.5 s per chunk at the gateway, as with the real upstream.
    const { transcriber, target, gateway, omni } = await setup({ delayMs: 2500 });
    const text = words(90);
    const result = await transcriber.transcribe(target, fakeRecording(300, text), { signal: signal() });
    expect(result).toMatchObject({ text, path: "chunked", reason: "long", chunks: 3, audioSeconds: 300 });
    expect(gateway.requests.map((request) => (request.form!.get("file") as File).name)).toEqual([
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
    // Two rounds of 2.5 s at two slots.
    expect(result.durationMs).toBeLessThan(7000);
    expect(result.durationMs).toBeLessThan(VOICE_TASK_BUDGET_MS / 5);
  }, 15000);

  it("keeps chunk order when later chunks answer first", async () => {
    const { transcriber, target } = await setup({
      delayMs: (audio) => (audio.words.startsWith("w1 ") ? 300 : 10),
    });
    const text = words(40);
    const result = await transcriber.transcribe(target, fakeRecording(400, text), { signal: signal() });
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
      plan: () => ({ path: "unsupported", durationSeconds: 100, canSplit: false, reason: "unsupported-codec", message: "the audio codec is not supported" }),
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
      plan: () => ({ path: "chunked", durationSeconds: 300, canSplit: true, reason: "long" }),
      split: () => Promise.reject(new Error("The recording is damaged.")),
    };
    const { transcriber, target } = await setup({}, { audio });
    await expect(transcriber.transcribe(target, fakeRecording(300, "x"), { signal: signal() })).rejects.toThrow(
      "AI Gateway Services could not split the recording: The recording is damaged",
    );
  });

  it("stops the other chunks when one fails for good", async () => {
    const { target, omni } = await setup({
      delayMs: (audio) => (audio.words.startsWith("w1 ") ? 50 : 2000),
    });
    // The second request (chunk 2) fails with a non-retryable status.
    let calls = 0;
    const fetchImpl: FetchLike = async (input, init) => {
      calls += 1;
      if (calls === 2) {
        // Fails after chunk 1 answered and while chunk 3 is in flight.
        await new Promise((resolve) => setTimeout(resolve, 300));
        return new Response(JSON.stringify({ error: { message: "internal" } }), { status: 500 });
      }
      return fetch(input, init);
    };
    const failing = new Transcriber({ audio: fakeAudio(), fetchImpl, retryDelaysMs: FAST_RETRIES });
    const startedAt = Date.now();
    const error = await failing
      .transcribe({ ...target, maxConcurrency: 2 }, fakeRecording(300, words(9)), { signal: signal() })
      .catch((caught: unknown) => caught);
    expect((error as Error).message).toBe("AI Gateway could not transcribe the recording: chunk 2/3: HTTP 500 (internal)");
    expect(Date.now() - startedAt).toBeLessThan(1500);
    expect(failing.semaphore.inFlight).toBe(0);
    await new Promise((resolve) => setTimeout(resolve, 100));
    // Chunk 1 answered, chunk 2 failed, chunk 3 was cancelled at the gateway.
    expect(omni.statuses).toEqual([200]);
    expect(omni.aborted).toBe(1);
    expect(omni.inFlight).toBe(0);
  });
});

describe("concurrency", () => {
  it("never has more requests in flight than maxConcurrency, across parallel dictations", async () => {
    const { transcriber, target, omni } = await setup({ delayMs: 100 });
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
    const { transcriber, target, omni } = await setup({ delayMs: 30 });
    omni.occupy(60);
    omni.occupy(60);
    const result = await transcriber.transcribe(target, fakeRecording(30, "after busy"), { signal: signal() });
    expect(result.text).toBe("after busy");
    expect(omni.statuses.at(-1)).toBe(200);
    expect(omni.statuses.filter((status) => status === 503).length).toBeGreaterThan(0);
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
      { baseUrl: gateway.baseUrl, apiKey: SECRET, voiceModel: "codex/transcribe", maxConcurrency: 2 },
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
    const { transcriber, target } = await setup({
      inject: [{ status: 429, body: { error: { message: "rate limited" } }, headers: { "retry-after": "120" } }],
    });
    const startedAt = Date.now();
    await expect(transcriber.transcribe(target, fakeRecording(10, "x"), { signal: signal() })).rejects.toThrow(
      "AI Gateway could not transcribe the recording: HTTP 429 (rate limited); the gateway asked to retry after 120 s",
    );
    expect(Date.now() - startedAt).toBeLessThan(1000);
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
        { baseUrl: gateway.baseUrl, apiKey: SECRET, voiceModel: "codex/transcribe", maxConcurrency: 2 },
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
      { baseUrl: gateway.baseUrl, apiKey: SECRET, voiceModel: "codex/transcribe", maxConcurrency: 2 },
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
          { baseUrl: gateway.baseUrl, apiKey: SECRET, voiceModel: "codex/transcribe", maxConcurrency: 2 },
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
        { baseUrl: gateway.baseUrl, apiKey: SECRET, voiceModel: "codex/transcribe", maxConcurrency: 2 },
        fakeRecording(10, "x"),
        { signal: signal() },
      ),
    ).rejects.toThrow("AI Gateway could not transcribe the recording: reply has no text");
  });
});

describe("abort and deadline", () => {
  it("rejects with the caller's abort reason as-is and cancels requests in flight", async () => {
    const { transcriber, target, omni } = await setup({ delayMs: 5000 });
    const controller = new AbortController();
    const reason = new Error("Timed out after 70000ms");
    setTimeout(() => controller.abort(reason), 100);
    const startedAt = Date.now();
    await expect(transcriber.transcribe(target, fakeRecording(300, words(9)), { signal: controller.signal })).rejects.toBe(reason);
    expect(Date.now() - startedAt).toBeLessThan(500);
    expect(transcriber.semaphore.inFlight).toBe(0);
    await new Promise((resolve) => setTimeout(resolve, 100));
    expect(omni.aborted).toBe(2);
    expect(omni.inFlight).toBe(0);
    expect(omni.statuses).toEqual([]);
  });

  it("rejects with the abort reason while waiting to retry", async () => {
    const { transcriber, target } = await setup(
      { inject: [{ status: 503, body: { error: { message: "busy" } } }] },
      { retryDelaysMs: [5000] },
    );
    const controller = new AbortController();
    setTimeout(() => controller.abort("cancelled"), 100);
    const startedAt = Date.now();
    await expect(transcriber.transcribe(target, fakeRecording(10, "x"), { signal: controller.signal })).rejects.toBe("cancelled");
    expect(Date.now() - startedAt).toBeLessThan(500);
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
    const transcriber = new Transcriber({ audio: fakeAudio(), budgetMs: 1500, safetyMarginMs: 250, minRequestMs: 100 });
    const startedAt = Date.now();
    const error = await transcriber
      .transcribe(
        { baseUrl: gateway.baseUrl, apiKey: SECRET, voiceModel: "codex/transcribe", maxConcurrency: 2 },
        fakeRecording(10, "x"),
        { signal: signal() },
      )
      .catch((caught: unknown) => caught);
    expect(error).toBeInstanceOf(GatewayTranscriptionError);
    expect((error as Error).message).toBe("AI Gateway voice transcription timed out after 1 s.");
    expect(Date.now() - startedAt).toBeLessThan(1500);
  });

  it("counts the budget from startedAt", async () => {
    const { transcriber, target, gateway } = await setup({}, { budgetMs: 2000, minRequestMs: 500 });
    await expect(
      transcriber.transcribe(target, fakeRecording(10, "x"), { signal: signal(), startedAt: Date.now() - 1800 }),
    ).rejects.toThrow(GatewayTranscriptionError);
    expect(gateway.requests).toHaveLength(0);
  });

  it("times out a slow split", async () => {
    const { transcriber, target } = await setup({}, { audio: fakeAudio({ splitDelayMs: 5000 }), budgetMs: 800, minRequestMs: 100 });
    await expect(transcriber.transcribe(target, fakeRecording(300, "x"), { signal: signal() })).rejects.toThrow(
      /^AI Gateway voice transcription timed out/u,
    );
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

  it("the semaphore is FIFO, follows the limit per acquire and drops aborted waiters", async () => {
    const semaphore = new Semaphore();
    const order: string[] = [];
    const a = await semaphore.acquire(2, signal());
    const b = await semaphore.acquire(2, signal());
    const controller = new AbortController();
    const aborted = semaphore.acquire(2, controller.signal).catch((reason: unknown) => order.push(`aborted:${String(reason)}`));
    const c = semaphore.acquire(2, signal()).then((release) => {
      order.push("c");
      return release;
    });
    controller.abort("stop");
    await aborted;
    a();
    a();
    const releaseC = await c;
    expect(order).toEqual(["aborted:stop", "c"]);
    expect(semaphore.inFlight).toBe(2);
    b();
    releaseC();
    expect(semaphore.inFlight).toBe(0);
  });

  it("the fake gateway reads durations back", () => {
    expect(inspectAudio(new Uint8Array(Buffer.from("FAKEAUDIO 12\nhello")))).toEqual({ seconds: 12, words: "hello" });
  });
});
