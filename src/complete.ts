import { z } from "zod";

import type { TextWireApi } from "./config.js";

/** BB aborts `thread-title` and `commit-message` after 8000 ms. */
export const TEXT_TASK_BUDGET_MS = 8000;
/** Finish this long before BB's deadline so our own error reaches BB. */
export const BUDGET_SAFETY_MARGIN_MS = 250;
/** Time kept back for the next model while the current one runs. */
export const FALLBACK_RESERVE_MS = 3000;
/** Do not start an attempt with less time than this. */
export const MIN_ATTEMPT_MS = 400;

const MAX_RESPONSE_BYTES = 1024 * 1024;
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
  fallbackReserveMs?: number;
  minAttemptMs?: number;
}

/** Statuses on `/responses` that make `auto` mode retry the same model on `/chat/completions`. */
const RESPONSES_FALLBACK_STATUSES = new Set([400, 404, 405, 415, 422, 501]);
/** Statuses that mean `/responses` does not exist on this gateway. */
const RESPONSES_MISSING_STATUSES = new Set([404, 405, 501]);
/** Statuses that are the same for every model: stop instead of failing over. */
const FATAL_STATUSES = new Set([401, 403]);

class AttemptFailure extends Error {
  constructor(
    message: string,
    readonly status?: number,
  ) {
    super(message);
  }
}

class AttemptTimeout extends Error {}

/**
 * Text completions for `thread-title` and `commit-message`. Tries each model
 * in order and fails over on any error except authentication (`401`/`403`)
 * and cancellation. While a model runs, time for the next one is held back,
 * so a slow first model never consumes the whole budget.
 */
export class TextCompleter {
  private readonly fetchImpl: FetchLike;
  private readonly now: () => number;
  private readonly budgetMs: number;
  private readonly safetyMarginMs: number;
  private readonly fallbackReserveMs: number;
  private readonly minAttemptMs: number;
  /** Gateways (by base URL) whose `/responses` endpoint is missing. */
  private readonly responsesMissing = new Set<string>();

  constructor(options: TextCompleterOptions = {}) {
    this.fetchImpl = options.fetchImpl ?? ((input, init) => fetch(input, init));
    this.now = options.now ?? Date.now;
    this.budgetMs = options.budgetMs ?? TEXT_TASK_BUDGET_MS;
    this.safetyMarginMs = options.safetyMarginMs ?? BUDGET_SAFETY_MARGIN_MS;
    this.fallbackReserveMs = options.fallbackReserveMs ?? FALLBACK_RESERVE_MS;
    this.minAttemptMs = options.minAttemptMs ?? MIN_ATTEMPT_MS;
  }

  async complete(
    target: CompletionTarget,
    prompt: string,
    signal: AbortSignal,
  ): Promise<CompletionResult> {
    const startedAt = this.now();
    const deadline = startedAt + Math.max(0, this.budgetMs - this.safetyMarginMs);
    const reserve = Math.min(this.fallbackReserveMs, (this.budgetMs - this.safetyMarginMs) / 2);
    const attempts: AttemptRecord[] = [];
    const models = target.textModels;
    throwIfAborted(signal);

    for (let index = 0; index < models.length; index += 1) {
      const model = models[index]!;
      const isLast = index === models.length - 1;
      if (deadline - this.now() < this.minAttemptMs) {
        attempts.push({
          model,
          wireApi: this.wireApisFor(target)[0]!,
          ok: false,
          message: "skipped: no time left",
          durationMs: 0,
        });
        continue;
      }
      // Hold time back for the next model unless too little is left for both.
      let modelDeadline = isLast ? deadline : deadline - reserve;
      if (modelDeadline - this.now() < this.minAttemptMs) modelDeadline = deadline;

      for (const wireApi of this.wireApisFor(target)) {
        const attemptStart = this.now();
        try {
          const text = await this.attempt(target, model, wireApi, prompt, signal, modelDeadline);
          attempts.push({ model, wireApi, ok: true, status: 200, durationMs: this.now() - attemptStart });
          if (wireApi === "chat-completions" && target.textWireApi === "auto") {
            const previous = attempts.at(-2);
            if (previous?.model === model && previous.status !== undefined && RESPONSES_MISSING_STATUSES.has(previous.status)) {
              this.responsesMissing.add(target.baseUrl);
            }
          }
          return { text, model, wireApi, durationMs: this.now() - startedAt, attempts };
        } catch (error) {
          throwIfAborted(signal);
          const durationMs = this.now() - attemptStart;
          if (error instanceof AttemptTimeout) {
            attempts.push({ model, wireApi, ok: false, message: `timed out after ${durationMs} ms`, durationMs });
            break;
          }
          const failure =
            error instanceof AttemptFailure ? error : new AttemptFailure(networkMessage(error));
          attempts.push({
            model,
            wireApi,
            ok: false,
            ...(failure.status !== undefined ? { status: failure.status } : {}),
            message: redact(failure.message, target.apiKey),
            durationMs,
          });
          if (failure.status !== undefined && FATAL_STATUSES.has(failure.status)) {
            throw new GatewayCompletionError(summarize(attempts), attempts);
          }
          const tryChatNext =
            wireApi === "responses" &&
            target.textWireApi === "auto" &&
            failure.status !== undefined &&
            RESPONSES_FALLBACK_STATUSES.has(failure.status);
          if (!tryChatNext) break;
        }
      }
    }
    throw new GatewayCompletionError(summarize(attempts), attempts);
  }

  private wireApisFor(target: CompletionTarget): WireApi[] {
    if (target.textWireApi === "responses") return ["responses"];
    if (target.textWireApi === "chat-completions") return ["chat-completions"];
    return this.responsesMissing.has(target.baseUrl) ? ["chat-completions"] : ["responses", "chat-completions"];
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
      if (response.status >= 300 && response.status < 400) {
        await response.body?.cancel();
        throw new AttemptFailure(
          `HTTP ${response.status} redirect; set baseUrl to the gateway's final URL`,
          response.status,
        );
      }
      const body = await readBody(response, MAX_RESPONSE_BYTES);
      if (!response.ok) {
        throw new AttemptFailure(`HTTP ${response.status}${errorDetail(body)}`, response.status);
      }
      const contentType = response.headers.get("content-type") ?? "";
      const head = body.trimStart();
      const isSse =
        contentType.includes("text/event-stream") || head.startsWith("event:") || head.startsWith("data:");
      const text = isSse ? parseSse(body) : parseJsonCompletion(body, wireApi);
      if (text.trim() === "") throw new AttemptFailure("empty reply", response.status);
      return text;
    } catch (error) {
      if (timeout.signal.aborted && !signal.aborted) throw new AttemptTimeout();
      throw error;
    } finally {
      clearTimeout(timer);
    }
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
        message: z
          .looseObject({ content: z.union([z.string(), z.array(contentPartSchema)]).nullish() })
          .nullish(),
      }),
    )
    .nullish(),
});

const chatChunkSchema = z.looseObject({
  choices: z
    .array(z.looseObject({ delta: z.looseObject({ content: z.string().nullish() }).nullish() }))
    .nullish(),
});

const sseEventSchema = z.looseObject({
  type: z.string().optional(),
  delta: z.unknown().optional(),
  text: z.string().optional(),
  response: z.unknown().optional(),
  error: z.unknown().optional(),
  message: z.string().optional(),
});

/** Text of a Responses API object: `output[].content[]` text parts, else `output_text`. */
export function extractResponsesText(value: unknown): string {
  const parsed = responsesOutputSchema.safeParse(value);
  if (!parsed.success) return "";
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
  const content = parsed.data.choices?.[0]?.message?.content;
  if (typeof content === "string") return content;
  return (content ?? []).map((part) => part.text ?? "").join("");
}

export function parseJsonCompletion(body: string, wireApi: WireApi): string {
  let value: unknown;
  try {
    value = JSON.parse(body);
  } catch {
    throw new AttemptFailure("invalid JSON reply");
  }
  const primary = wireApi === "responses" ? extractResponsesText(value) : extractChatText(value);
  // Some gateways answer either endpoint in the other shape.
  return primary !== "" ? primary : wireApi === "responses" ? extractChatText(value) : extractResponsesText(value);
}

/**
 * Collect text from a Server-Sent Events body: Responses events
 * (`response.output_text.delta`, `.done`, `response.completed`) and
 * chat-completions chunks (`choices[].delta.content`).
 */
export function parseSse(body: string): string {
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
    if (data.length === 0) continue;
    const payload = data.join("\n");
    if (payload.trim() === "[DONE]") continue;
    let json: unknown;
    try {
      json = JSON.parse(payload);
    } catch {
      continue;
    }
    const event = sseEventSchema.safeParse(json);
    if (!event.success) continue;
    const type = event.data.type ?? eventName;
    if (type === "response.output_text.delta" && typeof event.data.delta === "string") {
      deltas += event.data.delta;
    } else if (type === "response.output_text.done" && event.data.text !== undefined) {
      doneText += event.data.text;
    } else if (type === "response.completed") {
      completedText = extractResponsesText(event.data.response);
    } else if (type === "response.failed" || type === "error" || type === "response.error") {
      throw new AttemptFailure(`stream error${errorDetail(payload)}`);
    } else {
      const chunk = chatChunkSchema.safeParse(json);
      const content = chunk.success ? chunk.data.choices?.[0]?.delta?.content : undefined;
      if (typeof content === "string") deltas += content;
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
      await reader.cancel();
      throw new AttemptFailure("reply is larger than 1 MiB");
    }
    chunks.push(value);
  }
  return new TextDecoder().decode(Buffer.concat(chunks));
}

const errorBodySchema = z.looseObject({
  error: z.union([z.string(), z.looseObject({ message: z.string().optional() })]).optional(),
  message: z.string().optional(),
});

function errorDetail(body: string): string {
  let detail = "";
  try {
    const parsed = errorBodySchema.safeParse(JSON.parse(body));
    if (parsed.success) {
      const { error, message } = parsed.data;
      detail = (typeof error === "string" ? error : error?.message) ?? message ?? "";
    }
  } catch {
    detail = body;
  }
  detail = detail.replace(/\s+/gu, " ").trim();
  if (detail === "") return "";
  if (detail.length > MAX_ERROR_DETAIL_CHARS) detail = `${detail.slice(0, MAX_ERROR_DETAIL_CHARS)}…`;
  return ` (${detail})`;
}

function networkMessage(error: unknown): string {
  if (error instanceof Error) {
    const cause = (error as { cause?: { code?: unknown } }).cause;
    const code = typeof cause?.code === "string" ? ` ${cause.code}` : "";
    return `request failed:${code} ${error.message}`.replace(/\s+/gu, " ").trim();
  }
  return "request failed";
}

function redact(message: string, secret: string): string {
  return secret === "" ? message : message.split(secret).join("***");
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
