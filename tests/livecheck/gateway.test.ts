// The live check's mock gateway must behave like OmniRoute, or the CI gate
// proves nothing; and its proxy mode must only forward what it should.

import { createServer } from "node:http";
import type { AddressInfo } from "node:net";

import { afterEach, describe, expect, it } from "vitest";

import { encodeWav } from "../../src/audio/index.js";
import { parseSse } from "../../src/complete.js";
import { CODEX_FIELDS_MESSAGE, NO_FFMPEG_MESSAGE, startGateway, type Gateway } from "../../tools/livecheck/gateway.js";
import { shortRecordings } from "../../tools/livecheck/recordings.js";

const KEY = "sk-test-gateway-0123456789";
let gateway: Gateway | null = null;
const servers: Array<{ close(): void; closeAllConnections(): void }> = [];

afterEach(async () => {
  await gateway?.close();
  gateway = null;
  for (const server of servers.splice(0)) {
    server.closeAllConnections();
    server.close();
  }
});

/** Resolves once `predicate` holds; the test timeout catches a hang. */
async function until(predicate: () => boolean): Promise<void> {
  while (!predicate()) await new Promise((resolve) => setImmediate(resolve));
}

function wav(seconds: number): Blob {
  return new Blob([encodeWav(new Int16Array(Math.round(seconds * 16000))) as Uint8Array<ArrayBuffer>], { type: "audio/wav" });
}

function transcribe(base: string, file: Blob, name: string, fields: Record<string, string> = {}, key = KEY, signal?: AbortSignal) {
  const form = new FormData();
  form.append("file", file, name);
  form.append("model", "codex/transcribe");
  form.append("response_format", "json");
  for (const [field, value] of Object.entries(fields)) form.append(field, value);
  return fetch(`${base}/audio/transcriptions`, {
    method: "POST",
    headers: { authorization: `Bearer ${key}` },
    body: form,
    ...(signal !== undefined ? { signal } : {}),
  });
}

function respond(base: string, model: string, text: string, signal?: AbortSignal) {
  return fetch(`${base}/responses`, {
    method: "POST",
    headers: { authorization: `Bearer ${KEY}`, "content-type": "application/json" },
    body: JSON.stringify({ model, stream: false, store: false, reasoning: { effort: "none" }, input: [{ role: "user", content: [{ type: "input_text", text }] }] }),
    ...(signal !== undefined ? { signal } : {}),
  });
}

describe("mock gateway", () => {
  it("answers a transcription with the upload's name and decoded length", async () => {
    gateway = await startGateway({ apiKeys: [KEY], voiceDelayMs: () => 0 });
    const response = await transcribe(gateway.baseUrl, wav(6), "chunk-002.wav");
    expect(response.status).toBe(200);
    expect(await response.json()).toEqual({ text: "[chunk-002.wav 6.00s]" });
    expect(gateway.requests[0]).toMatchObject({ kind: "transcription", keyIndex: 0, fields: ["file", "model", "response_format"], status: 200 });
    expect(gateway.problems).toEqual([]);
  });

  it("refuses an unknown key, extra codex fields and audio over 120 s like OmniRoute", async () => {
    gateway = await startGateway({ apiKeys: [KEY], voiceDelayMs: () => 0 });
    expect((await transcribe(gateway.baseUrl, wav(1), "a.wav", {}, "sk-wrong-key-000")).status).toBe(401);
    const withPrompt = await transcribe(gateway.baseUrl, wav(1), "a.wav", { prompt: "hint" });
    expect(withPrompt.status).toBe(400);
    expect(((await withPrompt.json()) as { error: { message: string } }).error.message).toBe(CODEX_FIELDS_MESSAGE);
    const long = await transcribe(gateway.baseUrl, wav(121), "long.wav");
    expect(long.status).toBe(413);
    expect(gateway.problems).toHaveLength(2);
  });

  it("answers 503 above two transcriptions in flight, counting another client's slot", async () => {
    gateway = await startGateway({ apiKeys: [KEY], voiceDelayMs: ({ name }) => (name === "slow.wav" ? 60_000 : 0) });
    gateway.occupyOnNextRequest(60_000);
    const slow = transcribe(gateway.baseUrl, wav(1), "slow.wav").catch(() => null);
    await until(() => gateway!.requests.some((request) => request.upload?.name === "slow.wav" && request.inFlight === 2));
    const busy = await transcribe(gateway.baseUrl, wav(1), "busy.wav");
    expect(busy.status).toBe(503);
    expect(((await busy.json()) as { error: { message: string } }).error.message).toBe("Codex transcription is busy");
    expect(gateway.maxOpen).toBe(2);
    await gateway.close();
    await slow;
  });

  it("answers chunk-001 only after a later chunk when holding the first chunk", async () => {
    gateway = await startGateway({ apiKeys: [KEY], voiceDelayMs: () => 0 });
    gateway.holdFirstChunk = true;
    const order: string[] = [];
    const send = (name: string) => transcribe(gateway!.baseUrl, wav(1), name).then(() => order.push(name));
    const first = send("chunk-001.wav");
    await until(() => gateway!.requests.some((request) => request.upload?.name === "chunk-001.wav" && request.inFlight > 0));
    await send("chunk-002.wav");
    await first;
    expect(order).toEqual(["chunk-002.wav", "chunk-001.wav"]);
  });

  it("does not hold chunk-001 when a later chunk was answered before it arrived (a 503 retry)", async () => {
    gateway = await startGateway({ apiKeys: [KEY], voiceDelayMs: () => 0 });
    gateway.holdFirstChunk = true;
    expect((await transcribe(gateway.baseUrl, wav(1), "chunk-002.wav")).status).toBe(200);
    // Held, it would wait 30 s for another later chunk.
    const answered = await Promise.race([
      transcribe(gateway.baseUrl, wav(1), "chunk-001.wav").then((response) => response.status),
      new Promise<string>((resolve) => setTimeout(() => resolve("held"), 15_000).unref()),
    ]);
    expect(answered).toBe(200);
  });

  it("injects a reply once, with its headers", async () => {
    gateway = await startGateway({ apiKeys: [KEY], voiceDelayMs: () => 0 });
    gateway.inject({ status: 429, message: "Rate limit reached", headers: { "retry-after": "1" } });
    const limited = await transcribe(gateway.baseUrl, wav(1), "a.wav");
    expect(limited.status).toBe(429);
    expect(limited.headers.get("retry-after")).toBe("1");
    expect((await transcribe(gateway.baseUrl, wav(1), "a.wav")).status).toBe(200);
    expect(gateway.requests.map((request) => request.injected)).toEqual([true, false]);
  });

  it("without FFmpeg, refuses every upload that is not WAV with OmniRoute's 503", async () => {
    gateway = await startGateway({ apiKeys: [KEY], voiceDelayMs: () => 0 });
    gateway.withoutFfmpeg = true;
    const webm = shortRecordings().find((recording) => recording.id === "short-webm-opus")!;
    const compressed = await transcribe(gateway.baseUrl, new Blob([webm.bytes as Uint8Array<ArrayBuffer>], { type: webm.mimeType }), webm.name);
    expect(compressed.status).toBe(503);
    expect(((await compressed.json()) as { error: { message: string } }).error.message).toBe(NO_FFMPEG_MESSAGE);
    expect((await transcribe(gateway.baseUrl, wav(6), "chunk-001.wav")).status).toBe(200);
    gateway.withoutFfmpeg = false;
    expect((await transcribe(gateway.baseUrl, new Blob([webm.bytes as Uint8Array<ArrayBuffer>], { type: webm.mimeType }), webm.name)).status).toBe(200);
    expect(gateway.problems).toEqual([]);
  });

  it("streams /responses as SSE the plugin parses, and recognizes BB's prompts", async () => {
    gateway = await startGateway({ apiKeys: [KEY] });
    const response = await respond(gateway.baseUrl, "codex/gpt-6-luna", "Write a concise git commit message for the working tree.");
    expect(response.headers.get("content-type")).toBe("text/event-stream");
    expect(parseSse(await response.text())).toBe("docs: add livecheck notes 1");
    expect(gateway.requests[0]!.text).toEqual({ stream: false, store: false, reasoningEffort: "none", promptKind: "commit" });
  });

  it("lets a hanging model wait until the client gives up", async () => {
    gateway = await startGateway({ apiKeys: [KEY] });
    gateway.hangingModels.add("codex/gpt-6-luna");
    const controller = new AbortController();
    const reply = respond(gateway.baseUrl, "codex/gpt-6-luna", "x", controller.signal);
    await until(() => gateway!.requests[0]?.text !== null && gateway!.requests[0]?.text !== undefined);
    controller.abort();
    await expect(reply).rejects.toThrow();
    await until(() => gateway!.requests[0]!.aborted);
    expect(gateway.requests[0]).toMatchObject({ aborted: true, status: 499 });
  });
});

describe("proxy mode", () => {
  async function upstream(handler: Parameters<typeof createServer>[1]): Promise<string> {
    const server = createServer(handler);
    servers.push(server);
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
    return `http://127.0.0.1:${(server.address() as AddressInfo).port}/v1`;
  }

  it("forwards the three endpoints with the same key and records what came back", async () => {
    const seen: Array<{ url: string | undefined; authorization: string | undefined }> = [];
    const base = await upstream((req, res) => {
      seen.push({ url: req.url, authorization: req.headers.authorization });
      req.resume();
      req.on("end", () => {
        res.writeHead(429, { "content-type": "application/json", "retry-after": "2" });
        res.end(JSON.stringify({ error: { message: "slow down" } }));
      });
    });
    gateway = await startGateway({ apiKeys: [KEY], upstream: base });
    const response = await transcribe(gateway.baseUrl, wav(1), "a.wav");
    expect(response.status).toBe(429);
    expect(response.headers.get("retry-after")).toBe("2");
    expect(seen).toEqual([{ url: "/v1/audio/transcriptions", authorization: `Bearer ${KEY}` }]);
    expect(gateway.requests[0]).toMatchObject({ status: 429, reply: "error: slow down", upload: { name: "a.wav", seconds: 1 } });
  });

  it("never forwards an unknown key and never follows a redirect", async () => {
    let calls = 0;
    const base = await upstream((req, res) => {
      calls += 1;
      req.resume();
      res.writeHead(302, { location: "http://elsewhere.invalid/" });
      res.end();
    });
    gateway = await startGateway({ apiKeys: [KEY], upstream: base });
    expect((await transcribe(gateway.baseUrl, wav(1), "a.wav", {}, "sk-other-key-000")).status).toBe(401);
    expect(calls).toBe(0);
    expect((await respond(gateway.baseUrl, "codex/gpt-6-luna", "x")).status).toBe(502);
    expect(calls).toBe(1);
    expect(gateway.problems.join("\n")).toContain("redirected");
  });
});
