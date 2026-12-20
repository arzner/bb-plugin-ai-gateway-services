import { z } from "zod";

import {
  abortReason,
  ERROR_BODY_TIMEOUT_MS,
  errorDetail,
  networkMessage,
  readErrorBody,
  redactSecret,
  throwIfAborted,
  waitWithin,
  type FetchLike,
} from "./complete.js";

/** BB aborts `voice` after 70000 ms. */
export const VOICE_TASK_BUDGET_MS = 70000;
/** Finish this long before BB's deadline so our own error reaches BB. */
export const VOICE_SAFETY_MARGIN_MS = 500;
/** Do not start or retry a request with less time left than this. */
export const MIN_REQUEST_MS = 1000;
/**
 * Backoff before retry 1..4 on `429`, `502`, `503`, `504` and network errors
 * (`docs/ARCHITECTURE.md` section 3.1); jitter adds up to a quarter on top.
 */
export const RETRY_DELAYS_MS: readonly number[] = [750, 1500, 3000, 6000];
/**
 * A recording whose container states a duration up to this long goes to the
 * gateway whole even when the plugin cannot decode it: it cannot reach the
 * gateway's 120 s limit (OmniRoute `codex/transcribe`).
 */
export const PROVABLY_SHORT_SECONDS = 105;

const MAX_TRANSCRIPT_BYTES = 1024 * 1024;
const RETRYABLE_STATUSES = new Set([429, 502, 503, 504]);
const AUTH_STATUSES = new Set([401, 403]);

/**
 * Models served by OmniRoute's `codex-stt` adapter accept only `file`,
 * `model` and `response_format`; any other field is a `400`.
 */
const CODEX_TRANSCRIBE_MODEL = /^(?:codex|cx)\/(?:.+\/)?transcribe$/iu;

export function isCodexTranscribeModel(model: string): boolean {
  return CODEX_TRANSCRIBE_MODEL.test(model.trim());
}

// ---------------------------------------------------------------------------
// Audio seam: the embedded decoder and splitter (issue #3) behind a narrow
// interface, so the transfer logic is tested on its own.
// ---------------------------------------------------------------------------

export interface RecordingPlan {
  /**
   * `fast`: send the recording whole. `chunked`: decode and split it first.
   * `unsupported`: the plugin cannot read it.
   */
  path: "fast" | "chunked" | "unsupported";
  /** Duration stated by the container, `null` when unknown. */
  durationSeconds: number | null;
  /** Whether `split` can decode and split this recording. */
  canSplit: boolean;
  /** Short reason for logs and the CLI (`short`, `long`, `small-file`, ...). */
  reason: string;
  /** User-facing reason when the recording cannot be read. */
  message?: string;
}

export interface RecordingChunk {
  /** File name sent to the gateway, e.g. `chunk-001.wav`. */
  name: string;
  /** A WAV file (16 kHz mono 16-bit PCM). */
  wav: Uint8Array;
  durationSeconds: number;
  /** No speech in the chunk: it is not sent. */
  silent?: boolean;
}

export interface RecordingAudio {
  /** Decide cheaply, without decoding audio, how the recording is sent. */
  plan(bytes: Uint8Array, mimeType: string | null): RecordingPlan;
  /**
   * Decode the recording and split it into WAV chunks of at most 110 s, in
   * order. Rejects with an error whose message is safe to show to users.
   */
  split(bytes: Uint8Array, options: { mimeType: string | null; signal: AbortSignal }): Promise<RecordingChunk[]>;
}

// ---------------------------------------------------------------------------
// Public types
// ---------------------------------------------------------------------------

export interface TranscriptionTarget {
  baseUrl: string;
  apiKey: string;
  voiceModel: string;
  maxConcurrency: number;
}

export interface TranscribeCallOptions {
  signal: AbortSignal;
  hint?: string | null;
  /**
   * When BB's task started (same clock as `now`); the budget is counted from
   * here, so time spent before `transcribe` (credential resolution) counts too.
   */
  startedAt?: number;
}

export interface TranscriptionAttempt {
  /** `recording` or `chunk 2/3`. */
  part: string;
  ok: boolean;
  status?: number;
  /** Short, secret-free reason for a failed attempt. */
  message?: string;
  /** Whether BB's hint was sent as `prompt`. */
  withPrompt: boolean;
  durationMs: number;
}

export interface TranscriptionResult {
  text: string;
  model: string;
  /** `whole`: one request. `chunked`: decoded, split and sent in parts. */
  path: "whole" | "chunked";
  /** Why this path was taken (`short`, `long`, `413 fallback`, ...). */
  reason: string;
  /** Requests that carried audio (silent chunks are skipped). */
  chunks: number;
  audioSeconds: number | null;
  durationMs: number;
  attempts: TranscriptionAttempt[];
}

/** A failed transcription. The message is shown in BB's composer banner. */
export class GatewayTranscriptionError extends Error {
  override readonly name = "GatewayTranscriptionError";
  constructor(
    message: string,
    readonly attempts: TranscriptionAttempt[],
  ) {
    super(message);
  }
}

export interface TranscriberOptions {
  audio: RecordingAudio;
  fetchImpl?: FetchLike;
  now?: () => number;
  /** Total time for one `transcribe` call; defaults to BB's 70000 ms budget. */
  budgetMs?: number;
  safetyMarginMs?: number;
  minRequestMs?: number;
  retryDelaysMs?: readonly number[];
  errorBodyTimeoutMs?: number;
  /** `[0, 1)`; jitter source. */
  random?: () => number;
}

// ---------------------------------------------------------------------------
// Semaphore
// ---------------------------------------------------------------------------

interface Waiter {
  limit: number;
  grant: () => void;
}

/**
 * FIFO semaphore shared by every transcription of the plugin, so parallel
 * dictations together never exceed the gateway's in-flight limit. The limit
 * is passed per acquire because it follows the `maxConcurrency` setting.
 */
export class Semaphore {
  private active = 0;
  private readonly waiters: Waiter[] = [];

  get inFlight(): number {
    return this.active;
  }

  acquire(limit: number, signal: AbortSignal): Promise<() => void> {
    throwIfAborted(signal);
    return new Promise((resolve, reject) => {
      const waiter: Waiter = {
        limit: Math.max(1, limit),
        grant: () => {
          signal.removeEventListener("abort", onAbort);
          this.active += 1;
          let released = false;
          resolve(() => {
            if (released) return;
            released = true;
            this.active -= 1;
            this.pump();
          });
        },
      };
      const onAbort = () => {
        const index = this.waiters.indexOf(waiter);
        if (index !== -1) this.waiters.splice(index, 1);
        reject(abortReason(signal));
        this.pump();
      };
      signal.addEventListener("abort", onAbort, { once: true });
      this.waiters.push(waiter);
      this.pump();
    });
  }

  private pump(): void {
    while (this.waiters.length > 0 && this.active < this.waiters[0]!.limit) {
      this.waiters.shift()!.grant();
    }
  }
}

// ---------------------------------------------------------------------------
// Request failures
// ---------------------------------------------------------------------------

class RequestFailure extends Error {
  constructor(
    message: string,
    readonly status?: number,
    /** Worth another try after a pause (`429`, `502`..`504`, network). */
    readonly retryable = false,
    /** `Retry-After` in milliseconds. */
    readonly retryAfterMs?: number,
    /** A `400` that rejects the `prompt` field. */
    readonly rejectsPrompt = false,
  ) {
    super(message);
  }
}

/** The run's own deadline (not the caller's abort). */
class DeadlineReached extends Error {}

/** `Retry-After` as seconds or an HTTP date, in milliseconds. */
export function parseRetryAfter(value: string | null, now: number = Date.now()): number | undefined {
  if (value === null) return undefined;
  const trimmed = value.trim();
  if (/^\d+(?:\.\d+)?$/u.test(trimmed)) return Math.round(Number(trimmed) * 1000);
  const date = Date.parse(trimmed);
  if (Number.isNaN(date)) return undefined;
  return Math.max(0, date - now);
}

const transcriptSchema = z.looseObject({ text: z.string() });

/** Text of an OpenAI-compatible transcription reply (`json`, or plain `text`). */
export function parseTranscript(body: string, contentType: string): string {
  let value: unknown;
  try {
    value = JSON.parse(body);
  } catch {
    if (!contentType.includes("json") && body.trim() !== "") return body;
    throw new RequestFailure("invalid JSON reply");
  }
  const parsed = transcriptSchema.safeParse(value);
  if (parsed.success) return parsed.data.text;
  if (typeof value === "object" && value !== null && "error" in value) {
    throw new RequestFailure(`error in reply${errorDetail(body)}`);
  }
  if (typeof value === "string") return value;
  throw new RequestFailure("reply has no text");
}

// ---------------------------------------------------------------------------
// Transcriber
// ---------------------------------------------------------------------------

interface Run {
  target: TranscriptionTarget;
  /** Aborted by the caller or the deadline. */
  signal: AbortSignal;
  deadline: number;
  hint: string | null;
  attempts: TranscriptionAttempt[];
}

/**
 * Voice transcription through `POST {baseUrl}/audio/transcriptions`.
 *
 * A recording that is provably short goes whole in one request; a long one is
 * decoded and split into WAV chunks inside the plugin, sent with bounded
 * concurrency and joined in order. A `413` on a whole recording falls back to
 * the chunked path. Everything ends before BB's deadline.
 */
export class Transcriber {
  private readonly audio: RecordingAudio;
  private readonly fetchImpl: FetchLike;
  readonly now: () => number;
  private readonly budgetMs: number;
  private readonly safetyMarginMs: number;
  private readonly minRequestMs: number;
  private readonly retryDelaysMs: readonly number[];
  private readonly errorBodyTimeoutMs: number;
  private readonly random: () => number;
  readonly semaphore = new Semaphore();
  /** Gateway + model pairs that rejected the `prompt` field. */
  private readonly promptRejected = new Set<string>();

  constructor(options: TranscriberOptions) {
    this.audio = options.audio;
    this.fetchImpl = options.fetchImpl ?? ((input, init) => fetch(input, init));
    this.now = options.now ?? Date.now;
    this.budgetMs = options.budgetMs ?? VOICE_TASK_BUDGET_MS;
    this.safetyMarginMs = options.safetyMarginMs ?? VOICE_SAFETY_MARGIN_MS;
    this.minRequestMs = options.minRequestMs ?? MIN_REQUEST_MS;
    this.retryDelaysMs = options.retryDelaysMs ?? RETRY_DELAYS_MS;
    this.errorBodyTimeoutMs = options.errorBodyTimeoutMs ?? ERROR_BODY_TIMEOUT_MS;
    this.random = options.random ?? Math.random;
  }

  /** The time by which a call that started at `startedAt` must have answered. */
  deadlineFor(startedAt: number): number {
    return startedAt + Math.max(0, this.budgetMs - this.safetyMarginMs);
  }

  async transcribe(target: TranscriptionTarget, file: Blob, options: TranscribeCallOptions): Promise<TranscriptionResult> {
    const { signal } = options;
    const startedAt = options.startedAt ?? this.now();
    const deadline = this.deadlineFor(startedAt);
    throwIfAborted(signal);

    const deadlineController = new AbortController();
    const timer = setTimeout(
      () => deadlineController.abort(new DeadlineReached()),
      Math.max(0, deadline - this.now()),
    );
    const run: Run = {
      target,
      signal: AbortSignal.any([signal, deadlineController.signal]),
      deadline,
      hint: options.hint?.trim() ? options.hint.trim() : null,
      attempts: [],
    };
    const finish = (text: string, path: TranscriptionResult["path"], reason: string, chunks: number, audioSeconds: number | null) => ({
      text: text.split(target.apiKey).join("***"),
      model: target.voiceModel,
      path,
      reason,
      chunks,
      audioSeconds,
      durationMs: this.now() - startedAt,
      attempts: run.attempts,
    });

    try {
      const bytes = new Uint8Array(await file.arrayBuffer());
      const mimeType = file.type === "" ? null : file.type;
      const fileName = file instanceof File && file.name !== "" ? file.name : defaultFileName(mimeType);
      if (bytes.byteLength === 0) throw this.fail(run, "The recording is empty.");

      let plan: RecordingPlan;
      try {
        plan = this.audio.plan(bytes, mimeType);
      } catch (error) {
        plan = { path: "unsupported", durationSeconds: null, canSplit: false, reason: "unreadable", message: errorMessage(error) };
      }
      const provablyShort = plan.durationSeconds !== null && plan.durationSeconds <= PROVABLY_SHORT_SECONDS;

      if ((plan.path === "fast" && (plan.canSplit || provablyShort)) || (!plan.canSplit && provablyShort)) {
        try {
          const text = await this.send(run, new Blob([bytes], mimeType === null ? {} : { type: mimeType }), fileName, "recording");
          return finish(text.trim(), "whole", plan.reason, 1, plan.durationSeconds);
        } catch (error) {
          if (!(error instanceof RequestFailure) || error.status !== 413) throw error;
          if (!plan.canSplit) {
            throw this.fail(
              run,
              `The gateway rejected the recording as too long (HTTP 413), and AI Gateway Services cannot split it: ${plan.message ?? "its audio format is not supported"}.`,
            );
          }
          const chunked = await this.sendChunks(run, bytes, mimeType);
          return finish(chunked.text, "chunked", "413 fallback", chunked.sent, chunked.seconds);
        }
      }
      if (!plan.canSplit) {
        throw this.fail(
          run,
          `AI Gateway Services cannot read this recording (${plan.message ?? "unsupported audio format"}) and it may be longer than the gateway's 120 s limit, so it was not sent. Record in a browser-supported format or as WAV.`,
        );
      }
      const chunked = await this.sendChunks(run, bytes, mimeType);
      return finish(chunked.text, "chunked", plan.reason, chunked.sent, chunked.seconds);
    } catch (error) {
      if (signal.aborted) throw abortReason(signal);
      if (deadlineController.signal.aborted) {
        throw new GatewayTranscriptionError(
          `AI Gateway voice transcription timed out after ${Math.round((this.now() - startedAt) / 1000)} s${lastFailure(run.attempts)}.`,
          run.attempts,
        );
      }
      if (error instanceof GatewayTranscriptionError) throw error;
      if (error instanceof RequestFailure) {
        throw new GatewayTranscriptionError(
          `AI Gateway could not transcribe the recording: ${redactSecret(error.message, target.apiKey)}`,
          run.attempts,
        );
      }
      throw error;
    } finally {
      clearTimeout(timer);
    }
  }

  private fail(run: Run, message: string): GatewayTranscriptionError {
    return new GatewayTranscriptionError(redactSecret(message, run.target.apiKey), run.attempts);
  }

  /** Decode, split, transcribe every chunk with bounded concurrency, join in order. */
  private async sendChunks(
    run: Run,
    bytes: Uint8Array,
    mimeType: string | null,
  ): Promise<{ text: string; sent: number; seconds: number }> {
    let chunks: RecordingChunk[];
    try {
      chunks = await waitWithin(
        () => this.audio.split(bytes, { mimeType, signal: run.signal }),
        run.signal,
        run.deadline - this.now(),
        "AI Gateway Services ran out of time while splitting the recording.",
      );
    } catch (error) {
      if (run.signal.aborted) throw error;
      throw this.fail(run, `AI Gateway Services could not split the recording: ${errorMessage(error)}`);
    }
    const seconds = chunks.reduce((total, chunk) => total + chunk.durationSeconds, 0);
    const audible = chunks.filter((chunk) => chunk.silent !== true);
    if (audible.length === 0) return { text: "", sent: 0, seconds };

    // The first failure stops the other chunks.
    const failed = new AbortController();
    const chunkRun: Run = { ...run, signal: AbortSignal.any([run.signal, failed.signal]) };
    const texts = await Promise.all(
      audible.map(async (chunk, index) => {
        const part = `chunk ${index + 1}/${audible.length}`;
        try {
          return await this.send(chunkRun, new Blob([chunk.wav as Uint8Array<ArrayBuffer>], { type: "audio/wav" }), chunk.name, part);
        } catch (error) {
          // Stopped because another chunk failed (or the run was aborted): that error decides.
          if (chunkRun.signal.aborted) throw error;
          const labelled =
            error instanceof RequestFailure
              ? new RequestFailure(`${part}: ${error.message}`, error.status)
              : error;
          failed.abort(labelled);
          throw labelled;
        }
      }),
    );
    return {
      text: texts
        .map((text) => text.trim())
        .filter((text) => text !== "")
        .join(" "),
      sent: audible.length,
      seconds,
    };
  }

  /** One file to the gateway, with retries; resolves with its transcript. */
  private async send(run: Run, blob: Blob, fileName: string, part: string): Promise<string> {
    const { target } = run;
    const promptKey = `${target.baseUrl}\n${target.voiceModel}`;
    let withPrompt =
      run.hint !== null && !isCodexTranscribeModel(target.voiceModel) && !this.promptRejected.has(promptKey);
    let retries = 0;
    for (;;) {
      if (run.deadline - this.now() < this.minRequestMs) {
        throw new RequestFailure(`${part}: no time left for a request`);
      }
      const release = await this.semaphore.acquire(target.maxConcurrency, run.signal);
      const attemptStart = this.now();
      let failure: RequestFailure;
      try {
        const text = await this.request(run, blob, fileName, withPrompt);
        run.attempts.push({ part, ok: true, status: 200, withPrompt, durationMs: this.now() - attemptStart });
        return text;
      } catch (error) {
        if (run.signal.aborted) throw abortReason(run.signal);
        failure =
          error instanceof RequestFailure
            ? error
            : new RequestFailure(networkMessage(error), undefined, true);
        run.attempts.push({
          part,
          ok: false,
          ...(failure.status !== undefined ? { status: failure.status } : {}),
          message: redactSecret(failure.message, target.apiKey),
          withPrompt,
          durationMs: this.now() - attemptStart,
        });
      } finally {
        release();
      }

      if (withPrompt && failure.rejectsPrompt) {
        // An unfamiliar gateway does not take `prompt`: once more without it.
        this.promptRejected.add(promptKey);
        withPrompt = false;
        continue;
      }
      if (!failure.retryable || retries >= this.retryDelaysMs.length) throw failure;
      const base = this.retryDelaysMs[retries]!;
      const backoff = base + base * 0.25 * this.random();
      const delay = Math.max(backoff, failure.retryAfterMs ?? 0);
      if (this.now() + delay + this.minRequestMs > run.deadline) {
        const wait =
          failure.retryAfterMs !== undefined && failure.retryAfterMs >= backoff
            ? `the gateway asked to retry after ${Math.ceil(failure.retryAfterMs / 1000)} s`
            : "no time left to retry";
        throw new RequestFailure(`${failure.message}; ${wait}`, failure.status);
      }
      retries += 1;
      await sleep(delay, run.signal);
    }
  }

  private async request(run: Run, blob: Blob, fileName: string, withPrompt: boolean): Promise<string> {
    const { target } = run;
    const form = new FormData();
    form.append("file", blob, fileName);
    form.append("model", target.voiceModel);
    form.append("response_format", "json");
    if (withPrompt && run.hint !== null) form.append("prompt", run.hint);

    const response = await this.fetchImpl(`${target.baseUrl}/audio/transcriptions`, {
      method: "POST",
      headers: { authorization: `Bearer ${target.apiKey}`, accept: "application/json" },
      body: form,
      signal: run.signal,
      // Never replay the key to another location; report the redirect instead.
      redirect: "manual",
    });
    if (response.status >= 300 && response.status < 400) {
      await response.body?.cancel().catch(() => {});
      throw new RequestFailure(`HTTP ${response.status} redirect; set baseUrl to the gateway's final URL`, response.status);
    }
    if (!response.ok) {
      const body = await readErrorBody(response, target.apiKey, this.errorBodyTimeoutMs);
      const status = response.status;
      const detail = errorDetail(body, target.apiKey);
      if (AUTH_STATUSES.has(status)) {
        throw new RequestFailure(`HTTP ${status}${detail}; check the API key and its access to ${target.voiceModel}`, status);
      }
      const retryAfter = parseRetryAfter(response.headers.get("retry-after"), this.now());
      throw new RequestFailure(
        `HTTP ${status}${detail}`,
        status,
        RETRYABLE_STATUSES.has(status),
        retryAfter,
        status === 400 && withPrompt && /\bprompt\b/iu.test(body),
      );
    }
    let body: string;
    try {
      body = await readBody(response, MAX_TRANSCRIPT_BYTES);
    } catch (error) {
      if (error instanceof RequestFailure || run.signal.aborted) throw error;
      // The reply broke off: the same request may work again.
      throw new RequestFailure(`reply was interrupted: ${networkMessage(error)}`, response.status, true);
    }
    try {
      return parseTranscript(body, response.headers.get("content-type") ?? "");
    } catch (error) {
      if (error instanceof RequestFailure) {
        throw new RequestFailure(redactSecret(error.message, target.apiKey), response.status);
      }
      throw error;
    }
  }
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
      throw new RequestFailure("reply is larger than 1 MiB");
    }
    chunks.push(value);
  }
  return new TextDecoder().decode(Buffer.concat(chunks));
}

function sleep(ms: number, signal: AbortSignal): Promise<void> {
  throwIfAborted(signal);
  return new Promise((resolve, reject) => {
    const onAbort = () => {
      clearTimeout(timer);
      reject(abortReason(signal));
    };
    const timer = setTimeout(() => {
      signal.removeEventListener("abort", onAbort);
      resolve();
    }, ms);
    signal.addEventListener("abort", onAbort, { once: true });
  });
}

const EXTENSIONS: Record<string, string> = {
  "audio/webm": "webm",
  "audio/ogg": "ogg",
  "audio/mp4": "mp4",
  "audio/x-m4a": "m4a",
  "audio/mpeg": "mp3",
  "audio/wav": "wav",
  "audio/wave": "wav",
  "audio/x-wav": "wav",
};

/** A file name whose extension matches the MIME type; gateways often look at it. */
export function defaultFileName(mimeType: string | null): string {
  const essence = mimeType?.split(";")[0]?.trim().toLowerCase() ?? "";
  return `recording.${EXTENSIONS[essence] ?? "webm"}`;
}

function errorMessage(error: unknown): string {
  const message = error instanceof Error ? error.message : String(error);
  return message.replace(/\.+$/u, "");
}

function lastFailure(attempts: TranscriptionAttempt[]): string {
  const last = attempts.filter((attempt) => !attempt.ok).at(-1);
  return last?.message !== undefined ? ` (last error: ${last.part}: ${last.message})` : "";
}
