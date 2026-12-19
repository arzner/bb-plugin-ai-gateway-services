import { z } from "zod";

import type { TextWireApi } from "./config.js";

/** BB aborts `thread-title` and `commit-message` after 8000 ms. */
export const TEXT_TASK_BUDGET_MS = 8000;
/** Finish this long before BB's deadline so our own error reaches BB. */
export const BUDGET_SAFETY_MARGIN_MS = 250;
/** Do not start an attempt with less time than this. */
export const MIN_ATTEMPT_MS = 400;
/** Longest wait for the body of an error response; its status decides anyway. */
export const ERROR_BODY_TIMEOUT_MS = 1000;

const MAX_RESPONSE_BYTES = 1024 * 1024;
const MAX_ERROR_BODY_BYTES = 16 * 1024;
const MAX_ERROR_DETAIL_CHARS = 200;

export const COMPLETION_INSTRUCTIONS =
  "Follow the user prompt. Reply with only the requested text, without quotes or commentary.";

export type WireApi = "responses" | "chat-completions";

export interface CompletionTarget {
  baseUrl: string;
  apiKey: string;
  textModels: readonly string[];
  textWireApi: TextWireApi;
}

export interface CompleteCallOptions {
  signal: AbortSignal;
  /**
   * When BB's task started (same clock as `now`); the budget is counted from
   * here, so time spent before `complete` (credential resolution) counts too.
   */
  startedAt?: number;
}

export interface AttemptRecord {
  model: string;
  wireApi: WireApi;
  ok: boolean;
  /** HTTP status when the gateway answered. */
  status?: number;
  /** Short, secret-free reason for a failed attempt. */
  message?: string;
  durationMs: number;
}

export interface CompletionResult {
  text: string;
  model: string;
  wireApi: WireApi;
  durationMs: number;
  attempts: AttemptRecord[];
}

export class GatewayCompletionError extends Error {
  override readonly name = "GatewayCompletionError";
  constructor(
    message: string,
    readonly attempts: AttemptRecord[],
  ) {
    super(message);
  }
}

export type FetchLike = (input: string, init: RequestInit) => Promise<Response>;

export interface TextCompleterOptions {
  fetchImpl?: FetchLike;
  now?: () => number;
  /** Total time for one `complete` call; defaults to BB's 8000 ms budget. */
  budgetMs?: number;
  safetyMarginMs?: number;
  minAttemptMs?: number;
  errorBodyTimeoutMs?: number;
}

/**
 * `auto` mode: statuses on one protocol that make the same model try the
 * other protocol (endpoint missing or request shape not understood).
 */
const PROTOCOL_NEGOTIATION_STATUSES = new Set([400, 404, 405, 415, 422, 501]);
/** Statuses that show `/responses` does not exist for this gateway and model. */
const RESPONSES_MISSING_STATUSES = new Set([404, 405, 501]);
/** Statuses that are the same for every model. */
const AUTH_STATUSES = new Set([401, 403]);
/** A 400/422 that names the model or an unsupported parameter is model-specific. */
const MODEL_SPECIFIC_REJECTION =
  /\bmodels?\b|unsupported|not supported|unknown (?:parameter|field)|unrecognized|reasoning|effort/iu;

type FailureKind =
  /** The gateway answered with a non-2xx status. */
  | "http"
  /** 2xx with an empty, invalid, failed or oversized payload. */
  | "payload"
  /** The request did not reach the gateway or broke off. */
  | "network";

class AttemptFailure extends Error {
  constructor(
    readonly kind: FailureKind,
    message: string,
    readonly status?: number,
  ) {
    super(message);
  }
}

class AttemptTimeout extends Error {}

/**
 * Model retry policy: whether the next model may succeed where this one
 * failed. Retried: timeouts, 404, 408, 429, 5xx, empty or invalid payloads,
 * and 400/422 that name the model or an unsupported parameter. Not retried:
 * 401/403, redirects, 413 and other request errors, and network failures,
 * which are the same for every model.
 */
function isRetryableForNextModel(failure: AttemptFailure | AttemptTimeout): boolean {
  if (failure instanceof AttemptTimeout) return true;
  if (failure.kind === "payload") return true;
  if (failure.kind === "network" || failure.status === undefined) return false;
  const status = failure.status;
  if (status === 404 || status === 408 || status === 429 || (status >= 500 && status <= 599)) return true;
  if (status === 400 || status === 422) return MODEL_SPECIFIC_REJECTION.test(failure.message);
  return false;
}

/**
 * Text completions for `thread-title` and `commit-message`. Tries each model
 * in order under the retry policy above. The time left is split evenly
 * between the models still to try, so slow or hanging models never starve
 * the later ones, and everything ends before BB's deadline.
 */
export class TextCompleter {
  private readonly fetchImpl: FetchLike;
  readonly now: () => number;
  private readonly budgetMs: number;
  private readonly safetyMarginMs: number;
  private readonly minAttemptMs: number;
  private readonly errorBodyTimeoutMs: number;
  /** `auto` mode: gateway + model pairs whose `/responses` endpoint is missing. */
  private readonly preferChat = new Set<string>();

  constructor(options: TextCompleterOptions = {}) {
    this.fetchImpl = options.fetchImpl ?? ((input, init) => fetch(input, init));
    this.now = options.now ?? Date.now;
    this.budgetMs = options.budgetMs ?? TEXT_TASK_BUDGET_MS;
    this.safetyMarginMs = options.safetyMarginMs ?? BUDGET_SAFETY_MARGIN_MS;
    this.minAttemptMs = options.minAttemptMs ?? MIN_ATTEMPT_MS;
    this.errorBodyTimeoutMs = options.errorBodyTimeoutMs ?? ERROR_BODY_TIMEOUT_MS;
  }

  async complete(target: CompletionTarget, prompt: string, options: CompleteCallOptions): Promise<CompletionResult> {
    const { signal } = options;
    const startedAt = options.startedAt ?? this.now();
    const deadline = startedAt + Math.max(0, this.budgetMs - this.safetyMarginMs);
    const attempts: AttemptRecord[] = [];
    const models = target.textModels;
    const fail = () => new GatewayCompletionError(summarize(attempts), attempts);
    throwIfAborted(signal);

    for (let index = 0; index < models.length; index += 1) {
      const model = models[index]!;
      const protocols = this.protocolsFor(target, model);
      const remaining = deadline - this.now();
      if (remaining < this.minAttemptMs) {
        attempts.push({ model, wireApi: protocols[0]!, ok: false, message: "skipped: no time left", durationMs: 0 });
        continue;
      }
      const share = Math.max(this.minAttemptMs, remaining / (models.length - index));
      const modelDeadline = Math.min(deadline, this.now() + share);

      let lastFailure: AttemptFailure | AttemptTimeout | undefined;
      for (let step = 0; step < protocols.length; step += 1) {
        const wireApi = protocols[step]!;
        const attemptStart = this.now();
        try {
          const text = await this.attempt(target, model, wireApi, prompt, signal, modelDeadline);
          attempts.push({ model, wireApi, ok: true, status: 200, durationMs: this.now() - attemptStart });
          this.rememberProtocol(target, model, wireApi, lastFailure);
          return { text, model, wireApi, durationMs: this.now() - startedAt, attempts };
        } catch (error) {
          throwIfAborted(signal);
          const durationMs = this.now() - attemptStart;
          if (error instanceof AttemptTimeout) {
            attempts.push({ model, wireApi, ok: false, message: `timed out after ${durationMs} ms`, durationMs });
            lastFailure = error;
            break;
          }
          const failure =
            error instanceof AttemptFailure ? error : new AttemptFailure("network", networkMessage(error));
          attempts.push({
            model,
            wireApi,
            ok: false,
            ...(failure.status !== undefined ? { status: failure.status } : {}),
            message: redactSecret(failure.message, target.apiKey),
            durationMs,
          });
          lastFailure = failure;
          if (failure.status !== undefined && AUTH_STATUSES.has(failure.status)) throw fail();
          const negotiate =
            step < protocols.length - 1 &&
            failure.kind === "http" &&
            failure.status !== undefined &&
            PROTOCOL_NEGOTIATION_STATUSES.has(failure.status);
          if (!negotiate) break;
        }
      }
      if (lastFailure !== undefined && !isRetryableForNextModel(lastFailure)) throw fail();
    }
    throw fail();
  }

  private cacheKey(target: CompletionTarget, model: string): string {
    return `${target.baseUrl}\n${model}`;
  }

  private protocolsFor(target: CompletionTarget, model: string): WireApi[] {
    if (target.textWireApi === "responses") return ["responses"];
    if (target.textWireApi === "chat-completions") return ["chat-completions"];
    return this.preferChat.has(this.cacheKey(target, model))
      ? ["chat-completions", "responses"]
      : ["responses", "chat-completions"];
  }

  private rememberProtocol(
    target: CompletionTarget,
    model: string,
    wireApi: WireApi,
    previous: AttemptFailure | AttemptTimeout | undefined,
  ): void {
    if (target.textWireApi !== "auto") return;
    const key = this.cacheKey(target, model);
    if (wireApi === "responses") {
      this.preferChat.delete(key);
    } else if (
      previous instanceof AttemptFailure &&
      previous.status !== undefined &&
      RESPONSES_MISSING_STATUSES.has(previous.status)
    ) {
      this.preferChat.add(key);
    }
  }

  private async attempt(
    target: CompletionTarget,
    model: string,
    wireApi: WireApi,
    prompt: string,
    signal: AbortSignal,
    deadline: number,
  ): Promise<string> {
    const remaining = deadline - this.now();
    if (remaining < this.minAttemptMs) throw new AttemptTimeout();
    const timeout = new AbortController();
    const timer = setTimeout(() => timeout.abort(new AttemptTimeout()), remaining);
    const attemptSignal = AbortSignal.any([signal, timeout.signal]);
    try {
      const url = `${target.baseUrl}/${wireApi === "responses" ? "responses" : "chat/completions"}`;
      const response = await this.fetchImpl(url, {
        method: "POST",
        headers: {
          authorization: `Bearer ${target.apiKey}`,
          "content-type": "application/json",
          accept: "application/json, text/event-stream",
        },
        body: JSON.stringify(
          wireApi === "responses" ? responsesBody(model, prompt) : chatCompletionsBody(model, prompt),
        ),
        signal: attemptSignal,
        // Never replay the key to another location; report the redirect instead.
        redirect: "manual",
      });
      // The status alone classifies a failure; the error body only adds detail,
      // so a stalled or oversized error body cannot turn it into something else.
      if (response.status >= 300 && response.status < 400) {
        await response.body?.cancel().catch(() => {});
        throw new AttemptFailure(
          "http",
          `HTTP ${response.status} redirect; set baseUrl to the gateway's final URL`,
          response.status,
        );
      }
      if (!response.ok) {
        const detail = await this.readErrorDetail(response, target.apiKey);
        throw new AttemptFailure("http", `HTTP ${response.status}${detail}`, response.status);
      }
      const body = await readBody(response, MAX_RESPONSE_BYTES);
      const contentType = response.headers.get("content-type") ?? "";
      const head = body.trimStart();
      const isSse =
        contentType.includes("text/event-stream") || head.startsWith("event:") || head.startsWith("data:");
      const text = isSse ? parseSse(body, target.apiKey) : parseJsonCompletion(body, wireApi, target.apiKey);
      if (text.trim() === "") throw new AttemptFailure("payload", "empty reply", response.status);
      return text.split(target.apiKey).join("***");
    } catch (error) {
      if (error instanceof AttemptFailure) throw error;
      if (timeout.signal.aborted && !signal.aborted) throw new AttemptTimeout();
      throw error;
    } finally {
      clearTimeout(timer);
    }
  }

  /** Best-effort, bounded read of an error body; never throws. */
  private async readErrorDetail(response: Response, secret: string): Promise<string> {
    if (response.body === null) return "";
    const reader = response.body.getReader();
    const chunks: Uint8Array[] = [];
    let total = 0;
    let timer: ReturnType<typeof setTimeout> | undefined;
    const expired = new Promise<"timeout">((resolve) => {
      timer = setTimeout(() => resolve("timeout"), this.errorBodyTimeoutMs);
    });
    try {
      while (total < MAX_ERROR_BODY_BYTES) {
        const next = await Promise.race([reader.read(), expired]);
        if (next === "timeout" || next.done) break;
        chunks.push(next.value);
        total += next.value.byteLength;
      }
    } catch {
      // Keep whatever arrived before the failure.
    } finally {
      clearTimeout(timer);
      reader.cancel().catch(() => {});
    }
    const text = new TextDecoder().decode(Buffer.concat(chunks)).slice(0, MAX_ERROR_BODY_BYTES);
    return errorDetail(text, secret);
  }
}

export function responsesBody(model: string, prompt: string) {
  return {
    model,
    instructions: COMPLETION_INSTRUCTIONS,
    reasoning: { effort: "none" },
    store: false,
    stream: false,
    input: [{ role: "user", content: [{ type: "input_text", text: prompt }] }],
  };
}

export function chatCompletionsBody(model: string, prompt: string) {
  return {
    model,
    temperature: 0.2,
    max_tokens: 256,
    stream: false,
    messages: [
      { role: "system", content: COMPLETION_INSTRUCTIONS },
      { role: "user", content: prompt },
    ],
  };
}

// ---------------------------------------------------------------------------
// Response parsing
// ---------------------------------------------------------------------------

const contentPartSchema = z.looseObject({ type: z.string().optional(), text: z.string().optional() });

const responsesOutputSchema = z.looseObject({
  status: z.string().nullish(),
  output_text: z.string().optional(),
  output: z
    .array(
      z.looseObject({
        type: z.string().optional(),
        content: z.array(contentPartSchema).nullish(),
      }),
    )
    .nullish(),
});

const chatCompletionSchema = z.looseObject({
  choices: z
    .array(
      z.looseObject({
        finish_reason: z.string().nullish(),
        message: z
          .looseObject({ content: z.union([z.string(), z.array(contentPartSchema)]).nullish() })
          .nullish(),
      }),
    )
    .nullish(),
});

const chatChunkSchema = z.looseObject({
  choices: z
    .array(
      z.looseObject({
        finish_reason: z.string().nullish(),
        delta: z.looseObject({ content: z.string().nullish() }).nullish(),
      }),
    )
    .nullish(),
});

const sseEventSchema = z.looseObject({
  type: z.string().optional(),
  delta: z.unknown().optional(),
  text: z.string().optional(),
  response: z.unknown().optional(),
  error: z.unknown().optional(),
});

/** Responses statuses and SSE events that end a response without a usable answer. */
const FAILED_RESPONSE_STATUSES = new Set(["failed", "incomplete", "cancelled"]);
const TERMINAL_FAILURE_EVENTS = new Set([
  "response.failed",
  "response.incomplete",
  "response.cancelled",
  "response.error",
  "error",
]);

/** Text of a Responses API object: `output[].content[]` text parts, else `output_text`. */
export function extractResponsesText(value: unknown): string {
  const parsed = responsesOutputSchema.safeParse(value);
  if (!parsed.success) return "";
  if (parsed.data.status != null && FAILED_RESPONSE_STATUSES.has(parsed.data.status)) {
    throw new AttemptFailure("payload", `response ${parsed.data.status}`);
  }
  const parts: string[] = [];
  for (const item of parsed.data.output ?? []) {
    if (item.type !== undefined && item.type !== "message") continue;
    for (const part of item.content ?? []) {
      if ((part.type === undefined || part.type === "output_text" || part.type === "text") && part.text) {
        parts.push(part.text);
      }
    }
  }
  if (parts.length > 0) return parts.join("");
  return parsed.data.output_text ?? "";
}

function extractChatText(value: unknown): string {
  const parsed = chatCompletionSchema.safeParse(value);
  if (!parsed.success) return "";
  const choice = parsed.data.choices?.[0];
  if (choice?.finish_reason === "error") throw new AttemptFailure("payload", "completion finished with an error");
  const content = choice?.message?.content;
  if (typeof content === "string") return content;
  return (content ?? []).map((part) => part.text ?? "").join("");
}

function hasErrorField(value: unknown): boolean {
  return typeof value === "object" && value !== null && "error" in value && (value as { error: unknown }).error != null;
}

export function parseJsonCompletion(body: string, wireApi: WireApi, secret = ""): string {
  let value: unknown;
  try {
    value = JSON.parse(body);
  } catch {
    throw new AttemptFailure("payload", "invalid JSON reply");
  }
  if (hasErrorField(value)) throw new AttemptFailure("payload", `error in reply${errorDetail(body, secret)}`);
  const primary = wireApi === "responses" ? extractResponsesText(value) : extractChatText(value);
  // Some gateways answer either endpoint in the other shape.
  return primary !== "" ? primary : wireApi === "responses" ? extractChatText(value) : extractResponsesText(value);
}

/**
 * Collect text from a Server-Sent Events body: Responses events
 * (`response.output_text.delta`, `.done`, `response.completed`) and
 * chat-completions chunks (`choices[].delta.content`). A terminal failure
 * (`response.failed`, `response.incomplete`, `error`, a chunk with an
 * `error` field or `finish_reason: "error"`) discards any partial text.
 */
export function parseSse(body: string, secret = ""): string {
  let deltas = "";
  let doneText = "";
  let completedText = "";
  for (const block of body.split(/\r?\n\r?\n/u)) {
    let eventName: string | undefined;
    const data: string[] = [];
    for (const line of block.split(/\r?\n/u)) {
      if (line.startsWith("event:")) eventName = line.slice(6).trim();
      else if (line.startsWith("data:")) data.push(line.slice(5).replace(/^ /u, ""));
    }
    if (data.length === 0) {
      if (eventName !== undefined && TERMINAL_FAILURE_EVENTS.has(eventName)) {
        throw new AttemptFailure("payload", `stream ended with ${eventName}`);
      }
      continue;
    }
    const payload = data.join("\n");
    if (payload.trim() === "[DONE]") continue;
    let json: unknown;
    try {
      json = JSON.parse(payload);
    } catch {
      if (eventName !== undefined && TERMINAL_FAILURE_EVENTS.has(eventName)) {
        throw new AttemptFailure("payload", `stream ended with ${eventName}`);
      }
      continue;
    }
    const event = sseEventSchema.safeParse(json);
    if (!event.success) continue;
    const type = event.data.type ?? eventName;
    if (type !== undefined && TERMINAL_FAILURE_EVENTS.has(type)) {
      throw new AttemptFailure("payload", `stream ended with ${type}${errorDetail(payload, secret)}`);
    }
    if (hasErrorField(json)) {
      throw new AttemptFailure("payload", `stream error${errorDetail(payload, secret)}`);
    }
    if (type === "response.output_text.delta" && typeof event.data.delta === "string") {
      deltas += event.data.delta;
    } else if (type === "response.output_text.done" && event.data.text !== undefined) {
      doneText += event.data.text;
    } else if (type === "response.completed") {
      completedText = extractResponsesText(event.data.response);
    } else {
      const chunk = chatChunkSchema.safeParse(json);
      const choice = chunk.success ? chunk.data.choices?.[0] : undefined;
      if (choice?.finish_reason === "error") throw new AttemptFailure("payload", "stream finished with an error");
      if (typeof choice?.delta?.content === "string") deltas += choice.delta.content;
    }
  }
  return deltas !== "" ? deltas : doneText !== "" ? doneText : completedText;
}

// ---------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------

async function readBody(response: Response, maxBytes: number): Promise<string> {
  if (response.body === null) return "";
  const reader = response.body.getReader();
  const chunks: Uint8Array[] = [];
  let total = 0;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    total += value.byteLength;
    if (total > maxBytes) {
      await reader.cancel().catch(() => {});
      throw new AttemptFailure("payload", "reply is larger than 1 MiB");
    }
    chunks.push(value);
  }
  return new TextDecoder().decode(Buffer.concat(chunks));
}

const errorBodySchema = z.looseObject({
  error: z.union([z.string(), z.looseObject({ message: z.string().optional() })]).optional(),
  message: z.string().optional(),
});

/**
 * A short ` (detail)` suffix from an error body. The secret is redacted from
 * the whole text before it is shortened, so no part of it can survive the cut.
 */
export function errorDetail(body: string, secret = ""): string {
  let detail = body;
  try {
    const parsed = errorBodySchema.safeParse(JSON.parse(body));
    if (parsed.success) {
      const { error, message } = parsed.data;
      detail = (typeof error === "string" ? error : error?.message) ?? message ?? "";
    }
  } catch {
    // Not JSON: use the raw text.
  }
  detail = redactSecret(detail, secret).replace(/\s+/gu, " ").trim();
  if (detail === "") return "";
  if (detail.length > MAX_ERROR_DETAIL_CHARS) detail = `${detail.slice(0, MAX_ERROR_DETAIL_CHARS)}…`;
  return ` (${detail})`;
}

const MIN_REDACTED_PREFIX = 4;

/**
 * Replace every occurrence of `secret` with `***`, and a trailing fragment
 * that starts the secret (a body cut off in the middle of it).
 */
export function redactSecret(text: string, secret: string): string {
  if (secret === "") return text;
  let result = text.split(secret).join("***");
  for (let length = Math.min(secret.length - 1, result.length); length >= MIN_REDACTED_PREFIX; length -= 1) {
    if (result.endsWith(secret.slice(0, length))) {
      result = `${result.slice(0, -length)}***`;
      break;
    }
  }
  return result;
}

function networkMessage(error: unknown): string {
  if (error instanceof Error) {
    const cause = (error as { cause?: { code?: unknown } }).cause;
    const code = typeof cause?.code === "string" ? ` ${cause.code}` : "";
    return `request failed:${code} ${error.message}`.replace(/\s+/gu, " ").trim();
  }
  return "request failed";
}

function throwIfAborted(signal: AbortSignal): void {
  if (!signal.aborted) return;
  const reason: unknown = signal.reason;
  throw reason instanceof Error ? reason : new DOMException("The request was cancelled", "AbortError");
}

function summarize(attempts: AttemptRecord[]): string {
  const failures = attempts
    .filter((attempt) => !attempt.ok)
    .map((attempt) => `${attempt.model} via ${attempt.wireApi}: ${attempt.message ?? "failed"}`);
  return `AI Gateway could not complete the prompt. ${failures.join("; ")}`;
}
