// The gateway the throwaway bb talks to during the live check.
//
// Mock mode reproduces OmniRoute's behaviour on a random local port: strict
// codex-stt form fields, `413` above 120 s of audio, `503 busy` above two
// transcriptions in flight, injected `429` with `Retry-After`, SSE replies on
// `/v1/responses`, text models that hang until the client gives up, and on
// demand a host without FFmpeg (`503` for every upload that is not WAV).
// Voice replies describe what arrived (`[chunk-002.wav 94.85s]`), so the
// report can check cuts and order from the transcript bb returns.
//
// Proxy mode (live checks) forwards the same three endpoints to the real
// gateway and records the same metadata. The plugin only ever sees the local
// URL; the real URL stays in this process, and only the expected key is
// forwarded.

import { Agent as HttpAgent, createServer, request as httpRequest, type IncomingMessage, type ServerResponse } from "node:http";
import { Agent as HttpsAgent, request as httpsRequest } from "node:https";
import type { AddressInfo } from "node:net";

import { decodeAudio } from "../../src/audio/index.js";

export const CODEX_FIELDS_MESSAGE = "Codex transcription accepts only file, model and response_format (json or text)";
/** OmniRoute's answer to a compressed upload when its host has no FFmpeg. */
export const NO_FFMPEG_MESSAGE = "Codex transcription requires FFmpeg";
const MAX_SECONDS = 120;
const MAX_BODY_BYTES = 32 * 1024 * 1024;

export type RequestKind = "transcription" | "responses" | "chat" | "other";

/** What the gateway saw of one request. Never holds a key or audio. */
export interface GatewayRequest {
  id: number;
  kind: RequestKind;
  path: string;
  /** Index of the accepted key, or -1 when the key was wrong or missing. */
  keyIndex: number;
  model: string | null;
  /** Multipart field names (transcriptions). */
  fields: string[];
  /** Upload name and type, and its decoded length (transcriptions). */
  upload: { name: string; type: string; seconds: number | null } | null;
  /** Requests in flight when this one started, itself included (transcriptions). */
  inFlight: number;
  /** Text request details (responses / chat). */
  text: { stream: unknown; store: unknown; reasoningEffort: unknown; promptKind: "title" | "commit" | "other" } | null;
  startedAt: number;
  endedAt: number | null;
  status: number | null;
  /** Reply text (transcript, title or commit message), at most 200 characters. */
  reply: string | null;
  /** The client went away before the answer. */
  aborted: boolean;
  /** The reply came from `inject()`. */
  injected: boolean;
}

export interface InjectedReply {
  status: number;
  message: string;
  headers?: Record<string, string>;
}

export interface GatewayOptions {
  /** Keys the gateway accepts (index recorded per request). */
  apiKeys: string[];
  /** Forward to this API root (e.g. `https://gateway.example.com/v1`) instead of answering. */
  upstream?: string;
  /** Mock: transcription time for an upload. */
  voiceDelayMs?: (upload: { name: string; seconds: number }) => number;
}

export interface Gateway {
  /** API root the plugin is given, e.g. `http://127.0.0.1:41234/v1`. */
  baseUrl: string;
  requests: GatewayRequest[];
  /** Unexpected behaviour of the client (wrong key, extra codex fields, undecodable audio, ...). */
  problems: string[];
  /** Highest number of transcriptions in flight at once, occupied slots included. */
  maxInFlight: number;
  /** Highest number of transcription requests the client had open at once (from arrival to answer, refused ones included). */
  maxOpen: number;
  /** Mock: text models that never answer. */
  hangingModels: Set<string>;
  /** Mock: the gateway host has no FFmpeg, so only WAV uploads can be transcribed. */
  withoutFfmpeg: boolean;
  /**
   * Mock: hold the answer to `chunk-001.wav` until a later chunk has been
   * answered (at most 30 s), so a split recording is always answered out of
   * order and only a correct join yields an ordered transcript.
   */
  holdFirstChunk: boolean;
  /** Mock: the next transcription answers with this instead (after the form checks). */
  inject(reply: InjectedReply): void;
  /** Mock: when the next transcription arrives, another client takes one slot for `ms`. */
  occupyOnNextRequest(ms: number): void;
  close(): Promise<void>;
}

function promptKind(prompt: string): "title" | "commit" | "other" {
  if (/Write a concise git commit message/u.test(prompt)) return "commit";
  if (/titles? for coding tasks/iu.test(prompt)) return "title";
  return "other";
}

function readBody(req: IncomingMessage): Promise<Buffer> {
  return new Promise((resolve, reject) => {
    const chunks: Buffer[] = [];
    let total = 0;
    req.on("data", (chunk: Buffer) => {
      total += chunk.length;
      if (total > MAX_BODY_BYTES) {
        reject(new Error("request body too large"));
        req.destroy();
        return;
      }
      chunks.push(chunk);
    });
    req.on("end", () => resolve(Buffer.concat(chunks)));
    req.on("error", reject);
  });
}

/** A RIFF/WAVE file, which OmniRoute reads without FFmpeg. */
function isWav(bytes: Uint8Array): boolean {
  const ascii = (offset: number) => String.fromCharCode(...bytes.subarray(offset, offset + 4));
  return bytes.length >= 12 && ascii(0) === "RIFF" && ascii(8) === "WAVE";
}

function sendJson(res: ServerResponse, status: number, body: unknown, headers: Record<string, string> = {}): void {
  res.writeHead(status, { "content-type": "application/json", ...headers });
  res.end(JSON.stringify(body));
}

/** Resolves after `ms`, or early (to `true`) when the client goes away. */
function waitOrClose(res: ServerResponse, ms: number): Promise<boolean> {
  return new Promise((resolve) => {
    const timer = ms === Infinity ? null : setTimeout(() => resolve(false), ms);
    res.on("close", () => {
      if (res.writableEnded) return;
      if (timer !== null) clearTimeout(timer);
      resolve(true);
    });
  });
}

function textOf(body: Record<string, unknown>): string {
  const input = body.input;
  const messages = body.messages;
  const parts: string[] = [];
  const collect = (value: unknown) => {
    if (typeof value === "string") parts.push(value);
    else if (Array.isArray(value)) value.forEach(collect);
    else if (typeof value === "object" && value !== null) {
      const record = value as Record<string, unknown>;
      collect(record.content);
      if (typeof record.text === "string") parts.push(record.text);
    }
  };
  collect(input);
  collect(messages);
  return parts.join("\n");
}

export async function startGateway(options: GatewayOptions): Promise<Gateway> {
  const voiceDelayMs = options.voiceDelayMs ?? (() => 50);
  const injected: InjectedReply[] = [];
  let inFlight = 0;
  let open = 0;
  let occupyNext: number | null = null;
  let holding = false;
  /** A later chunk was answered since holding began: chunk-001 need not wait (it may come late, after a 503). */
  let laterChunkSeen = false;
  /** Wakes held first chunks once a later chunk was answered. */
  let laterChunkAnswered: Array<() => void> = [];
  let nextId = 1;
  const replies = { title: 0, commit: 0, other: 0 };

  const gateway: Gateway = {
    baseUrl: "",
    requests: [],
    problems: [],
    maxInFlight: 0,
    maxOpen: 0,
    hangingModels: new Set(),
    withoutFfmpeg: false,
    get holdFirstChunk() {
      return holding;
    },
    set holdFirstChunk(on: boolean) {
      holding = on;
      laterChunkSeen = false;
    },
    inject(reply) {
      injected.push(reply);
    },
    occupyOnNextRequest(ms) {
      occupyNext = ms;
    },
    close: async () => {},
  };

  async function handle(req: IncomingMessage, res: ServerResponse): Promise<void> {
    const path = new URL(req.url ?? "/", "http://gateway.invalid").pathname;
    const kind: RequestKind =
      path === "/v1/audio/transcriptions" ? "transcription" : path === "/v1/responses" ? "responses" : path === "/v1/chat/completions" ? "chat" : "other";
    const record: GatewayRequest = {
      id: nextId++,
      kind,
      path,
      keyIndex: -1,
      model: null,
      fields: [],
      upload: null,
      inFlight: 0,
      text: null,
      startedAt: Date.now(),
      endedAt: null,
      status: null,
      reply: null,
      aborted: false,
      injected: false,
    };
    gateway.requests.push(record);
    if (kind === "transcription") {
      if (occupyNext !== null) {
        // Another client starts a transcription just before this request.
        const ms = occupyNext;
        occupyNext = null;
        inFlight += 1;
        gateway.maxInFlight = Math.max(gateway.maxInFlight, inFlight);
        setTimeout(() => {
          inFlight -= 1;
        }, ms).unref();
      }
      open += 1;
      gateway.maxOpen = Math.max(gateway.maxOpen, open);
      res.once("close", () => {
        open -= 1;
      });
    }
    const finish = (status: number, reply: string | null = null) => {
      record.status = status;
      record.endedAt = Date.now();
      if (reply !== null) record.reply = reply.slice(0, 200);
    };
    const fail = (status: number, message: string, headers: Record<string, string> = {}) => {
      finish(status, message);
      sendJson(res, status, { error: { message, type: "invalid_request_error" } }, headers);
    };

    if (kind === "other" || req.method !== "POST") {
      gateway.problems.push(`unexpected request: ${req.method} ${path}`);
      return fail(404, "Not found");
    }
    const authorization = req.headers.authorization ?? "";
    record.keyIndex = options.apiKeys.findIndex((key) => authorization === `Bearer ${key}`);
    if (record.keyIndex === -1) {
      gateway.problems.push(`request ${record.id} (${path}) without a known API key`);
      return fail(401, "Invalid API key");
    }
    const body = await readBody(req);
    const contentType = req.headers["content-type"] ?? "";

    if (kind === "transcription") {
      if (!contentType.startsWith("multipart/form-data")) {
        gateway.problems.push(`request ${record.id}: transcription without multipart/form-data`);
        return fail(400, "Expected multipart/form-data");
      }
      const form = await new Request("http://gateway.invalid/", { method: "POST", headers: { "content-type": contentType }, body: new Uint8Array(body) }).formData();
      record.fields = [...new Set(form.keys())];
      record.model = String(form.get("model") ?? "");
      const codex = /^(?:codex|cx)\//u.test(record.model);
      const format = form.get("response_format");
      if (codex && (record.fields.some((field) => !["file", "model", "response_format"].includes(field)) || (format !== null && format !== "json" && format !== "text"))) {
        gateway.problems.push(`request ${record.id}: codex transcription with fields ${record.fields.join(", ")}`);
        return fail(400, CODEX_FIELDS_MESSAGE);
      }
      const file = form.get("file");
      if (!(file instanceof File)) {
        gateway.problems.push(`request ${record.id}: transcription without a file`);
        return fail(400, "file is required");
      }
      const bytes = new Uint8Array(await file.arrayBuffer());
      let seconds: number | null = null;
      try {
        seconds = (await decodeAudio(bytes, { mimeType: file.type })).durationSeconds;
      } catch (error) {
        if (options.upstream === undefined) {
          gateway.problems.push(`request ${record.id}: undecodable upload ${file.name} (${file.type}): ${String(error)}`);
          record.upload = { name: file.name, type: file.type, seconds };
          return fail(400, "Could not decode audio");
        }
      }
      record.upload = { name: file.name, type: file.type, seconds };
      if (options.upstream !== undefined) return forward(record, req, res, body);

      const next = injected.shift();
      if (next !== undefined) {
        record.injected = true;
        return fail(next.status, next.message, next.headers);
      }
      if (codex && gateway.withoutFfmpeg && !isWav(bytes)) return fail(503, NO_FFMPEG_MESSAGE);
      if (codex && seconds !== null && seconds > MAX_SECONDS) return fail(413, "Codex audio exceeds 120 seconds");
      if (codex && inFlight >= 2) return fail(503, "Codex transcription is busy");
      inFlight += 1;
      record.inFlight = inFlight;
      gateway.maxInFlight = Math.max(gateway.maxInFlight, inFlight);
      let closed: boolean;
      try {
        closed = false;
        if (file.name === "chunk-001.wav" && holding && !laterChunkSeen) {
          closed = await new Promise<boolean>((resolve) => {
            const timer = setTimeout(() => resolve(false), 30_000);
            laterChunkAnswered.push(() => {
              clearTimeout(timer);
              resolve(false);
            });
            res.on("close", () => {
              if (res.writableEnded) return;
              clearTimeout(timer);
              resolve(true);
            });
          });
        }
        if (!closed) closed = await waitOrClose(res, voiceDelayMs({ name: file.name, seconds: seconds ?? 0 }));
      } finally {
        inFlight -= 1;
      }
      if (closed) {
        record.aborted = true;
        return finish(499);
      }
      const text = `[${file.name} ${(seconds ?? 0).toFixed(2)}s]`;
      finish(200, text);
      if (/^chunk-\d{3}\.wav$/u.test(file.name) && file.name !== "chunk-001.wav") {
        if (holding) laterChunkSeen = true;
        const waiting = laterChunkAnswered;
        laterChunkAnswered = [];
        for (const wake of waiting) wake();
      }
      if (format === "text") {
        res.writeHead(200, { "content-type": "text/plain" });
        res.end(text);
        return;
      }
      return sendJson(res, 200, { text });
    }

    // Text: /v1/responses and /v1/chat/completions
    let json: Record<string, unknown>;
    try {
      json = JSON.parse(body.toString("utf8")) as Record<string, unknown>;
    } catch {
      gateway.problems.push(`request ${record.id}: ${path} without a JSON body`);
      return fail(400, "Invalid JSON");
    }
    record.model = typeof json.model === "string" ? json.model : null;
    const reasoning = json.reasoning as { effort?: unknown } | undefined;
    record.text = { stream: json.stream, store: json.store, reasoningEffort: reasoning?.effort, promptKind: promptKind(textOf(json)) };
    if (options.upstream !== undefined) return forward(record, req, res, body);

    if (record.model !== null && gateway.hangingModels.has(record.model)) {
      await waitOrClose(res, Infinity);
      record.aborted = true;
      return finish(499);
    }
    const kindOfPrompt = record.text.promptKind;
    replies[kindOfPrompt] += 1;
    const reply =
      kindOfPrompt === "commit" ? `docs: add livecheck notes ${replies.commit}` : kindOfPrompt === "title" ? `Livecheck title ${replies.title}` : `Livecheck reply ${replies.other}`;
    finish(200, reply);
    if (kind === "responses") {
      // OmniRoute streams /v1/responses for codex models even when asked not to.
      const events: Array<[string, unknown]> = [
        ["response.created", { type: "response.created", response: { id: `resp_${record.id}`, status: "in_progress" } }],
        ...reply.split(/(?<= )/u).map((delta): [string, unknown] => ["response.output_text.delta", { type: "response.output_text.delta", delta }]),
        ["response.output_text.done", { type: "response.output_text.done", text: reply }],
        [
          "response.completed",
          {
            type: "response.completed",
            response: { id: `resp_${record.id}`, status: "completed", output: [{ type: "message", role: "assistant", content: [{ type: "output_text", text: reply }] }] },
          },
        ],
      ];
      res.writeHead(200, { "content-type": "text/event-stream", "cache-control": "no-cache" });
      for (const [event, data] of events) res.write(`event: ${event}\ndata: ${JSON.stringify(data)}\n\n`);
      res.end();
      return;
    }
    return sendJson(res, 200, {
      id: `chatcmpl_${record.id}`,
      object: "chat.completion",
      model: record.model,
      choices: [{ index: 0, finish_reason: "stop", message: { role: "assistant", content: reply } }],
    });
  }

  /** Proxy mode: forward to the real gateway with the same key; redirects are refused, nothing else is sent. */
  async function forward(record: GatewayRequest, req: IncomingMessage, res: ServerResponse, body: Buffer): Promise<void> {
    const upstream = options.upstream!;
    const target = `${upstream.replace(/\/+$/u, "")}${record.path.slice("/v1".length)}`;
    const headers: Record<string, string> = { authorization: req.headers.authorization ?? "" };
    for (const name of ["content-type", "accept"]) {
      const value = req.headers[name];
      if (typeof value === "string") headers[name] = value;
    }
    if (record.kind === "transcription") {
      inFlight += 1;
      record.inFlight = inFlight;
      gateway.maxInFlight = Math.max(gateway.maxInFlight, inFlight);
    }
    const controller = new AbortController();
    res.on("close", () => {
      if (!res.writableEnded) {
        record.aborted = true;
        controller.abort();
      }
    });
    try {
      const response = await directPost(target, headers, body, controller.signal);
      if (response.status >= 300 && response.status < 400) {
        gateway.problems.push(`request ${record.id}: the gateway redirected (${response.status}); not followed`);
        return fail502(`gateway redirect ${response.status} refused by the live check proxy`);
      }
      const reply = response.body;
      const out: Record<string, string> = {};
      for (const name of ["content-type", "retry-after"]) {
        const value = response.headers[name];
        if (typeof value === "string") out[name] = value;
      }
      record.status = response.status;
      record.endedAt = Date.now();
      record.reply = summarizeReply(reply.toString("utf8"), out["content-type"] ?? "");
      res.writeHead(response.status, out);
      res.end(reply);
    } catch (error) {
      if (record.aborted) {
        record.status = 499;
        record.endedAt = Date.now();
        return;
      }
      fail502(`the live check proxy could not reach the gateway (${error instanceof Error ? error.name : "error"})`);
    } finally {
      if (record.kind === "transcription") inFlight -= 1;
    }

    function fail502(message: string) {
      record.status = 502;
      record.endedAt = Date.now();
      record.reply = message;
      if (!res.headersSent) sendJson(res, 502, { error: { message } });
      else res.end();
    }
  }

  const server = createServer((req, res) => {
    handle(req, res).catch((error: unknown) => {
      gateway.problems.push(`gateway error: ${error instanceof Error ? error.message : String(error)}`);
      if (!res.headersSent) sendJson(res, 500, { error: { message: "mock gateway error" } });
      else res.end();
    });
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const { port } = server.address() as AddressInfo;
  gateway.baseUrl = `http://127.0.0.1:${port}/v1`;
  gateway.close = () =>
    new Promise<void>((resolve) => {
      server.closeAllConnections();
      server.close(() => resolve());
    });
  return gateway;
}

/** The text of a gateway reply (JSON `text`, chat or Responses output, or SSE deltas), shortened. */
function summarizeReply(body: string, contentType: string): string {
  try {
    if (contentType.includes("text/event-stream") || /^(event|data):/mu.test(body.slice(0, 200))) {
      let text = "";
      for (const line of body.split(/\r?\n/u)) {
        if (!line.startsWith("data:")) continue;
        try {
          const data = JSON.parse(line.slice(5)) as { type?: string; delta?: unknown; choices?: Array<{ delta?: { content?: unknown } }> };
          if (data.type === "response.output_text.delta" && typeof data.delta === "string") text += data.delta;
          const content = data.choices?.[0]?.delta?.content;
          if (typeof content === "string") text += content;
        } catch {}
      }
      return text.slice(0, 200);
    }
    const json = JSON.parse(body) as {
      text?: unknown;
      error?: { message?: unknown };
      choices?: Array<{ message?: { content?: unknown } }>;
      output?: Array<{ content?: Array<{ text?: unknown }> }>;
    };
    if (typeof json.text === "string") return json.text.slice(0, 200);
    if (typeof json.error?.message === "string") return `error: ${json.error.message}`.slice(0, 200);
    const chat = json.choices?.[0]?.message?.content;
    if (typeof chat === "string") return chat.slice(0, 200);
    const output = json.output?.flatMap((item) => item.content ?? []).map((part) => (typeof part.text === "string" ? part.text : "")).join("");
    return (output ?? "").slice(0, 200);
  } catch {
    return contentType.startsWith("text/plain") ? body.slice(0, 200) : `(${contentType || "unknown"} reply)`;
  }
}

/**
 * `POST <target>` over a connection of its own: an explicit agent, never the
 * global agent or global fetch(), which Node 24 sends through HTTP(S)_PROXY
 * with NODE_USE_ENV_PROXY. Follows nothing; the whole reply is read.
 */
function directPost(
  target: string,
  headers: Record<string, string>,
  body: Buffer,
  signal: AbortSignal,
): Promise<{ status: number; headers: IncomingMessage["headers"]; body: Buffer }> {
  const url = new URL(target);
  const secure = url.protocol === "https:";
  if (!secure && url.protocol !== "http:") return Promise.reject(new Error(`unsupported gateway protocol ${url.protocol}`));
  const agent = secure ? new HttpsAgent({ keepAlive: false }) : new HttpAgent({ keepAlive: false });
  const send = secure ? httpsRequest : httpRequest;
  return new Promise<{ status: number; headers: IncomingMessage["headers"]; body: Buffer }>((resolve, reject) => {
    const req = send(url, { method: "POST", headers: { ...headers, "content-length": String(body.length) }, agent, signal }, (answer) => {
      const chunks: Buffer[] = [];
      answer.on("data", (chunk: Buffer) => chunks.push(chunk));
      answer.on("end", () => resolve({ status: answer.statusCode ?? 0, headers: answer.headers, body: Buffer.concat(chunks) }));
      answer.on("error", reject);
    });
    req.on("error", reject);
    req.end(body);
  }).finally(() => agent.destroy());
}
