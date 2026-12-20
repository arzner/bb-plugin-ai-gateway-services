import { z } from "zod";

import { FAST_PATH_MAX_SECONDS, type AudioContainer } from "./audio/index.js";

import {
  abortReason,
  ERROR_BODY_TIMEOUT_MS,
  errorDetail,
  networkMessage,
  parseErrorBody,
  readErrorBody,
  redactSecret,
  throwIfAborted,
  type FetchLike,
} from "./complete.js";

/** BB aborts `voice` after 70000 ms. */
export const VOICE_TASK_BUDGET_MS = 70000;
/** Finish this long before BB's deadline so our own error reaches BB. */
export const VOICE_SAFETY_MARGIN_MS = 500;
/** Do not dispatch a request (first try or retry) with less time left than this. */
export const MIN_REQUEST_MS = 1000;
/**
 * Backoff before retry 1..4 on `429`, `502`, `503`, `504` and network errors
 * (`docs/ARCHITECTURE.md` section 3.1); jitter adds up to a quarter on top.
 */
export const RETRY_DELAYS_MS: readonly number[] = [750, 1500, 3000, 6000];
/**
 * A recording whose validated duration is at most this long goes to the
 * gateway whole even when the plugin cannot decode it: it cannot reach the
 * gateway's 120 s limit (OmniRoute `codex/transcribe`).
 */
export const PROVABLY_SHORT_SECONDS = FAST_PATH_MAX_SECONDS;
export const DEFAULT_TRANSCRIBE_CONCURRENCY = 2;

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

export type { AudioContainer };
/**
 * Container as uploaded: the library's, with Matroska files whose EBML
 * DocType is `matroska` told apart from WebM (DocType `webm`).
 */
export type UploadContainer = AudioContainer | "matroska";

export interface RecordingPlan {
  /**
   * `fast`: send the recording whole. `chunked`: decode and split it first.
   * `unsupported`: the plugin cannot read it.
   */
  path: "fast" | "chunked" | "unsupported";
  /**
   * Duration validated against the container structure (consistent header
   * fields and sizes), `null` when unknown or not trustworthy. Only a
   * validated duration lets an undecodable recording go whole.
   */
  durationSeconds: number | null;
  /** Whether `split` can decode and split this recording. */
  canSplit: boolean;
  /** Container detected from the bytes (they decide over BB's MIME type), `null` when unknown. */
  container: UploadContainer | null;
  /**
   * The recording already is what `split` produces: a 16 kHz mono 16-bit PCM
   * WAV. Converting it cannot help a gateway that refused its format.
   */
  targetWav?: boolean;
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
  /** Decide cheaply, without decoding audio, how the recording is sent. Rejects with the signal's reason when it aborts. */
  plan(bytes: Uint8Array, options: { mimeType: string | null; signal: AbortSignal }): Promise<RecordingPlan>;
  /**
   * Decode the recording and split it into WAV chunks of at most 110 s, in
   * order. Rejects with an error whose message is safe to show to users.
   */
  split(bytes: Uint8Array, options: { mimeType: string | null; signal: AbortSignal }): Promise<RecordingChunk[]>;
}

// ---------------------------------------------------------------------------
// Upload name and MIME type
// ---------------------------------------------------------------------------

/**
 * WebM is a Matroska profile, and browsers label loosely within the family:
 * Chrome's `MediaRecorder` writes DocType `matroska` for `audio/webm;codecs=pcm`.
 * So any WebM or Matroska label is kept for either DocType; only a label
 * from another family is replaced, by the type the DocType names.
 */
const EBML_TYPES = ["audio/webm", "video/webm", "audio/x-matroska", "video/x-matroska", "audio/matroska", "video/matroska"];

const CONTAINER_TYPES: Record<UploadContainer, { mimeType: string; aliases: readonly string[]; extensions: readonly string[] }> = {
  webm: { mimeType: "audio/webm", aliases: EBML_TYPES, extensions: ["webm", "mka", "mkv"] },
  matroska: { mimeType: "audio/x-matroska", aliases: EBML_TYPES, extensions: ["mka", "mkv", "webm"] },
  ogg: { mimeType: "audio/ogg", aliases: ["audio/ogg", "application/ogg", "audio/opus", "video/ogg"], extensions: ["ogg", "oga", "opus"] },
  mp4: { mimeType: "audio/mp4", aliases: ["audio/mp4", "audio/x-m4a", "audio/m4a", "video/mp4"], extensions: ["m4a", "mp4"] },
  wav: { mimeType: "audio/wav", aliases: ["audio/wav", "audio/wave", "audio/x-wav", "audio/vnd.wave"], extensions: ["wav", "wave"] },
  mp3: { mimeType: "audio/mpeg", aliases: ["audio/mpeg", "audio/mp3", "audio/x-mp3", "audio/mpeg3"], extensions: ["mp3"] },
  adts: { mimeType: "audio/aac", aliases: ["audio/aac", "audio/x-aac", "audio/aacp"], extensions: ["aac"] },
};

function mediaType(value: string | null): string {
  return value?.split(";")[0]?.trim().toLowerCase() ?? "";
}

/** A file name whose extension matches the MIME type; gateways often look at it. */
export function defaultFileName(mimeType: string | null): string {
  const type = mediaType(mimeType);
  const infos = Object.values(CONTAINER_TYPES);
  // The container whose own type this is (Matroska, not the WebM profile), then any alias.
  const info = infos.find((entry) => entry.mimeType === type) ?? infos.find((entry) => entry.aliases.includes(type));
  return `recording.${info?.extensions[0] ?? "webm"}`;
}

/**
 * Name and MIME type to upload. The detected container decides: a MIME type
 * or extension that contradicts it (BB 0.52 labels `bb voice transcribe
 * speech.wav` as `audio/webm`) is corrected, a matching one is kept as-is
 * (including parameters such as `codecs=opus`).
 */
export function uploadIdentity(
  fileName: string | null,
  mimeType: string | null,
  container: UploadContainer | null,
): { name: string; type: string | null } {
  if (container === null) return { name: fileName || defaultFileName(mimeType), type: mimeType };
  const info = CONTAINER_TYPES[container];
  const type = mimeType !== null && info.aliases.includes(mediaType(mimeType)) ? mimeType : info.mimeType;
  if (!fileName) return { name: `recording.${info.extensions[0]!}`, type };
  const dot = fileName.lastIndexOf(".");
  const extension = dot > 0 ? fileName.slice(dot + 1).toLowerCase() : "";
  if (info.extensions.includes(extension)) return { name: fileName, type };
  return { name: `${dot > 0 ? fileName.slice(0, dot) : fileName}.${info.extensions[0]!}`, type };
}

// ---------------------------------------------------------------------------
// Public types
// ---------------------------------------------------------------------------

export interface TranscriptionTarget {
  baseUrl: string;
  apiKey: string;
  voiceModel: string;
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
  /** Requests in flight across all transcriptions; see `setMaxConcurrency`. */
  maxConcurrency?: number;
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

/**
 * FIFO semaphore shared by every transcription of the plugin, so parallel
 * dictations together never exceed the gateway's in-flight limit. There is
 * one current limit for every grant; lowering it lets requests in flight
 * finish and admits nobody until the count is below the new limit.
 */
export class Semaphore {
  private active = 0;
  private readonly waiters: Array<() => void> = [];

  constructor(private limit: number) {
    this.limit = Math.max(1, limit);
  }

  get inFlight(): number {
    return this.active;
  }

  get currentLimit(): number {
    return this.limit;
  }

  setLimit(limit: number): void {
    this.limit = Math.max(1, limit);
    this.pump();
  }

  acquire(signal: AbortSignal): Promise<() => void> {
    if (signal.aborted) return Promise.reject(abortReason(signal));
    return new Promise((resolve, reject) => {
      const grant = () => {
        signal.removeEventListener("abort", onAbort);
        this.active += 1;
        let released = false;
        resolve(() => {
          if (released) return;
          released = true;
          this.active -= 1;
          this.pump();
        });
      };
      const onAbort = () => {
        const index = this.waiters.indexOf(grant);
        if (index !== -1) this.waiters.splice(index, 1);
        reject(abortReason(signal));
      };
      signal.addEventListener("abort", onAbort, { once: true });
      this.waiters.push(grant);
      this.pump();
    });
  }

  private pump(): void {
    while (this.waiters.length > 0 && this.active < this.limit) this.waiters.shift()!();
  }
}

// ---------------------------------------------------------------------------
// Failures
// ---------------------------------------------------------------------------

type PromptRejection =
  /** Not a rejection of `prompt`. */
  | "none"
  /** The gateway does not take a `prompt` field at all: remembered. */
  | "unsupported"
  /** Something about this hint (too long, ...): this dictation goes without it. */
  | "hint";

interface FailureOptions {
  status?: number;
  part?: string;
  /** Worth another try after a pause (`429`, `502`..`504`, network). */
  retryable?: boolean;
  /** `Retry-After` in milliseconds. */
  retryAfterMs?: number;
  prompt?: PromptRejection;
  /** `401`/`403`: stops the whole dictation at once. */
  auth?: boolean;
  /** The gateway cannot decode this audio format (no FFmpeg): never retried as is. */
  format?: boolean;
}

class RequestFailure extends Error {
  readonly status: number | undefined;
  readonly part: string | undefined;
  readonly retryable: boolean;
  readonly retryAfterMs: number | undefined;
  readonly prompt: PromptRejection;
  readonly auth: boolean;
  readonly format: boolean;

  constructor(message: string, options: FailureOptions = {}) {
    super(message);
    this.status = options.status;
    this.part = options.part;
    this.retryable = options.retryable ?? false;
    this.retryAfterMs = options.retryAfterMs;
    this.prompt = options.prompt ?? "none";
    this.auth = options.auth ?? false;
    this.format = options.format ?? false;
  }

  /** The message with the part it concerns, for the user. */
  describe(): string {
    return this.part !== undefined && this.part !== "recording" ? `${this.part}: ${this.message}` : this.message;
  }
}

/** A chunk stopped because another chunk of the same dictation failed. */
class Cancelled extends Error {}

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

/** Structured codes that say a field is not accepted at all. */
const UNSUPPORTED_FIELD_CODES = new Set(["unsupported_parameter", "unknown_parameter", "unrecognized_parameter", "extra_forbidden"]);
/** Structured codes that reject a field's value (length, type, range): about this hint only. */
const VALUE_ERROR_CODES = new Set([
  "invalid_value",
  "invalid_parameter_value",
  "unsupported_value",
  "value_error",
  "invalid_type",
  "string_too_long",
  "too_long",
  "out_of_range",
  "max_length_exceeded",
  "context_length_exceeded",
]);
/**
 * Messages that say the gateway has no `prompt` field at all. Invalid values
 * and length limits ("Invalid parameter: prompt must be shorter than 224
 * tokens", "Unsupported parameter value for 'prompt'", "prompt is not
 * allowed to exceed ...") are about this hint and deliberately do not match.
 */
const PROMPT_UNSUPPORTED_MESSAGE =
  /\b(?:unrecognized|unknown|unsupported|unexpected|extra) (?:request )?(?:argument|parameter|field|key|input)s?\b(?!\s+values?\b)[^.]{0,60}\bprompt\b|\bprompt\b["'`]?\s*(?:(?:field|parameter|argument)\s+)?(?:is\s+)?(?:not\s+(?:supported|allowed|permitted|accepted|recognized)|unsupported|unrecognized|unknown)\b(?!\s+(?:to|when|if|above|beyond|longer|more|exceed)\b)/iu;

/**
 * How a `400` body that may concern the `prompt` field is to be read.
 * Structured information decides first: a `param` other than `prompt` is
 * about another field; a value error is about this hint; only an
 * unsupported-field code for `prompt` (or no `param`) says the field itself
 * is not accepted. The message is read only without a specific code.
 */
export function classifyPromptRejection(body: string): PromptRejection {
  if (!/\bprompt\b/iu.test(body)) return "none";
  const parsed = parseErrorBody(body);
  const param = parsed.param?.trim();
  if (param !== undefined && param !== "" && param !== "prompt") return "none";
  // A numeric code only repeats the HTTP status.
  const code = parsed.code !== undefined && !/^\d+$/u.test(parsed.code) ? parsed.code.toLowerCase() : undefined;
  if (code !== undefined && UNSUPPORTED_FIELD_CODES.has(code)) return "unsupported";
  if (code !== undefined && VALUE_ERROR_CODES.has(code)) return "hint";
  const message = parsed.message !== "" ? parsed.message : body;
  return PROMPT_UNSUPPORTED_MESSAGE.test(message) ? "unsupported" : "hint";
}

/** Structured codes that say the gateway does not take the uploaded audio format. */
const AUDIO_FORMAT_CODES = new Set(["unsupported_audio_format", "unsupported_file_format", "invalid_file_format"]);
/** Structured codes for a lack of capacity: worth a retry, whatever the message says. */
const CAPACITY_CODES = new Set([
  "busy",
  "server_busy",
  "overloaded",
  "server_overloaded",
  "overloaded_error",
  "rate_limit_exceeded",
  "rate_limited",
  "too_many_requests",
  "capacity_exceeded",
  "insufficient_capacity",
  "temporarily_unavailable",
]);
/** Messages about a lack of capacity ("No FFmpeg workers available; try again later."). */
/**
 * Messages that say the decoder is not installed: an absence, whatever else
 * the message suggests ("FFmpeg is not installed. Install FFmpeg and try again.").
 */
const DECODER_NOT_INSTALLED_MESSAGE =
  /\b(?:ffmpeg|ffprobe|avconv)\b[^.;]{0,30}\bnot\s+installed\b|\binstall(?:ing)?\s+(?:the\s+)?(?:ffmpeg|ffprobe|avconv)\b/iu;
/** Messages about a lack of capacity: busy, queued or out of workers or slots. */
const CAPACITY_MESSAGE =
  /\b(?:busy|try\s+again|retry\s+(?:later|after|in)|temporar(?:y|ily)|overloaded|capacity|queue\s+(?:is\s+)?full|too\s+many|rate[\s-]limit(?:ed)?)\b|\b(?:workers?|slots?|instances?|processes)\b[^.;]{0,30}\bavailable\b/iu;

/**
 * Messages that say the gateway host has no decoder executable: OmniRoute's
 * `codex-stt` without FFmpeg answers `503 "Codex transcription requires FFmpeg"`;
 * a shell or Node reports `ffmpeg: not found`, `command not found: ffmpeg` or
 * `spawn ffmpeg ENOENT`; a converter says it "cannot convert webm without
 * ffmpeg". A decoder that ran and failed on this file ("ffmpeg exited with
 * code 1", "Could not decode audio", an `ENOENT` for its input file) does not
 * match.
 */
const DECODER = String.raw`(?:ffmpeg|ffprobe|avconv)`;
const NOT_A_POOL = String.raw`(?!\s+(?:workers?|slots?|instances?|process))`;
const DECODER_MISSING_MESSAGE = new RegExp(
  [
    String.raw`\brequires?\b[^.;]{0,40}\b${DECODER}\b${NOT_A_POOL}`,
    String.raw`\b${DECODER}\b["'\x60]?:?\s*(?:(?:binary|executable|command|program)\s+)?(?:is\s+|was\s+)?(?:required|missing|not\s+(?:installed|found|available|present|on\s+(?:the\s+)?path|in\s+(?:the\s+)?path))\b`,
    String.raw`\b(?:missing|cannot\s+find|could\s+not\s+find|unable\s+to\s+(?:find|locate)|command\s+not\s+found:?)\s+(?:the\s+)?${DECODER}\b${NOT_A_POOL}`,
    String.raw`\bno\s+${DECODER}\s+(?:binary|executable|installation|install)\b`,
    String.raw`\b(?:convert\w*|decod\w*|transcod\w*)\b[^.;]{0,40}\bwithout\s+(?:the\s+)?${DECODER}\b${NOT_A_POOL}`,
    // ENOENT of the executable lookup only, not of an input file.
    String.raw`\b(?:spawn|exec)\w*\s+(?:\S*/)?${DECODER}\b[^.;:]{0,20}\bENOENT\b`,
    String.raw`\b${DECODER}\b[^.;]{0,20}\b(?:spawn|exec)\w*\b[^.;]{0,20}\bENOENT\b`,
  ].join("|"),
  "iu",
);

/**
 * Whether an error reply says the gateway cannot decode the uploaded audio
 * format at all, so a plain 16 kHz WAV of the same audio may work where a
 * retry of the same bytes cannot. Structured information decides first: a
 * `param` other than `file` is about another field, a format code is a
 * refusal, a capacity code is not. Then a decoder that is "not installed" is
 * a refusal; a message about capacity ("try again", "busy", "workers
 * available") is not; otherwise only the narrow missing-executable message is.
 */
export function isAudioFormatRefusal(body: string): boolean {
  const parsed = parseErrorBody(body);
  const param = parsed.param?.trim();
  if (param !== undefined && param !== "" && param !== "file") return false;
  // A numeric code only repeats the HTTP status.
  const code = parsed.code !== undefined && !/^\d+$/u.test(parsed.code) ? parsed.code.toLowerCase() : undefined;
  if (code !== undefined && AUDIO_FORMAT_CODES.has(code)) return true;
  // Capacity comes first: a busy decoder pool is retried, never remembered as a refusal.
  if (code !== undefined && CAPACITY_CODES.has(code)) return false;
  const message = parsed.message !== "" ? parsed.message : body;
  // "Not installed" is an absence even when the text also says "try again".
  if (DECODER_NOT_INSTALLED_MESSAGE.test(message)) return true;
  return !CAPACITY_MESSAGE.test(message) && DECODER_MISSING_MESSAGE.test(message);
}

const transcriptSchema = z.looseObject({ text: z.string() });

/**
 * Text of an OpenAI-compatible transcription reply, by media type: JSON
 * (`{ "text": ... }`, an `error` envelope always fails) or `text/plain`
 * taken literally. Other types (an HTML sign-in page) are rejected. The key
 * is redacted from error detail before it is shortened.
 */
export function parseTranscript(body: string, contentType: string, secret = ""): string {
  const type = mediaType(contentType);
  if (type === "text/plain") return body;
  if (type !== "" && type !== "application/json" && !type.endsWith("+json")) {
    throw new RequestFailure(`unexpected ${type} reply; check that baseUrl is the gateway's API root`);
  }
  let value: unknown;
  try {
    value = JSON.parse(body);
  } catch {
    throw new RequestFailure("invalid JSON reply");
  }
  if (typeof value === "object" && value !== null && "error" in value && (value as { error: unknown }).error != null) {
    throw new RequestFailure(`error in reply${errorDetail(body, secret)}`);
  }
  const parsed = transcriptSchema.safeParse(value);
  if (parsed.success) return parsed.data.text;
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
  /** The hint was rejected for this dictation (not remembered beyond it). */
  hintDropped: boolean;
  attempts: TranscriptionAttempt[];
  /** A `401`/`403`: reported instead of a later timeout. */
  fatal?: RequestFailure;
}

/** The chunks of one dictation: the first terminal failure cancels the rest. */
class ChunkGroup {
  private readonly controller = new AbortController();
  failure: RequestFailure | undefined;

  get signal(): AbortSignal {
    return this.controller.signal;
  }

  fail(failure: RequestFailure): void {
    if (this.failure !== undefined) return;
    this.failure = failure;
    this.controller.abort(new Cancelled());
  }

  /** Replace the failure with a more detailed version of itself. */
  refine(previous: RequestFailure, next: RequestFailure): void {
    if (this.failure === previous) this.failure = next;
  }
}

interface Upload {
  /** Called once a slot is granted, so nothing is copied while queued. */
  blob: () => Blob;
  name: string;
  part: string;
}

type Decision = { kind: "retry"; delayMs: number } | { kind: "again" } | { kind: "fail"; failure: RequestFailure };

/**
 * Voice transcription through `POST {baseUrl}/audio/transcriptions`.
 *
 * A recording that is provably short goes whole in one request; a long one is
 * decoded and split into WAV chunks inside the plugin, sent with bounded
 * concurrency and joined in order. A `413` on a whole recording falls back to
 * the chunked path; so does a gateway that cannot decode compressed audio (no
 * FFmpeg), which is remembered so later dictations go as WAV directly.
 * Everything ends before BB's deadline.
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
  readonly semaphore: Semaphore;
  /** Gateway + model pairs that do not take a `prompt` field. */
  private readonly promptUnsupported = new Set<string>();
  /**
   * Gateway + model pairs that refused compressed audio (no FFmpeg on the
   * gateway): later dictations the plugin can decode go as WAV directly.
   */
  private readonly wavOnly = new Set<string>();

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
    this.semaphore = new Semaphore(options.maxConcurrency ?? DEFAULT_TRANSCRIBE_CONCURRENCY);
  }

  /** Follow the `maxConcurrency` setting; applies to every queued request at once. */
  setMaxConcurrency(limit: number): void {
    this.semaphore.setLimit(limit);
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
      hintDropped: false,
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
      // Bounded by the caller and the deadline; nothing is planned after a cancellation.
      const bytes = new Uint8Array(await untilAborted(() => file.arrayBuffer(), run.signal));
      throwIfAborted(run.signal);
      const mimeType = file.type === "" ? null : file.type;
      if (bytes.byteLength === 0) throw this.fail(run, "The recording is empty.");

      let plan: RecordingPlan;
      try {
        plan = await untilAborted(() => this.audio.plan(bytes, { mimeType, signal: run.signal }), run.signal);
      } catch (error) {
        if (run.signal.aborted) throw error;
        plan = { path: "unsupported", durationSeconds: null, canSplit: false, container: null, reason: "unreadable", message: errorMessage(error) };
      }
      const provablyShort = plan.durationSeconds !== null && plan.durationSeconds <= PROVABLY_SHORT_SECONDS;
      const key = gatewayModelKey(target);
      const wholeAllowed = (plan.path === "fast" && (plan.canSplit || provablyShort)) || (!plan.canSplit && provablyShort);
      // This gateway refused compressed audio and took the plugin's WAV: convert first.
      const wavOnly = wholeAllowed && plan.canSplit && plan.targetWav !== true && this.wavOnly.has(key);
      /** Why the plugin could not convert this recording, once it tried. */
      let conversionFailure: string | undefined;

      if (wavOnly) {
        const split = await this.trySplit(run, bytes, mimeType);
        if (split.ok) {
          const chunked = await this.sendChunks(run, split.chunks);
          return finish(chunked.text, "chunked", "wav only", chunked.sent, chunked.seconds);
        }
        // Nothing was sent: a provably short recording may still go as recorded (and the gateway decide).
        if (!provablyShort) throw this.fail(run, `AI Gateway Services could not split the recording: ${split.message}`);
        conversionFailure = split.message;
      }

      if (wholeAllowed) {
        const identity = uploadIdentity(file instanceof File ? file.name : null, mimeType, plan.container);
        // The original File is sent; a corrected type is a slice, which copies nothing.
        const upload = identity.type === mimeType ? file : file.slice(0, file.size, identity.type ?? "");
        try {
          const text = await this.send(run, null, { blob: () => upload, name: identity.name, part: "recording" });
          return finish(text.trim(), "whole", conversionFailure !== undefined ? "unconverted" : plan.reason, 1, plan.durationSeconds);
        } catch (error) {
          if (!(error instanceof RequestFailure)) throw error;
          // Converting a recording that already is 16 kHz WAV would send the same audio again.
          if (error.format && plan.targetWav !== true) {
            const reply = `Gateway reply: ${error.message}.`;
            const neither = "The gateway cannot decode the recording's audio format, and AI Gateway Services";
            if (!plan.canSplit) {
              throw this.fail(
                run,
                `${neither} cannot decode it either (${plan.message ?? "unsupported audio format"}). Record in a browser-supported format or as WAV. ${reply}`,
              );
            }
            const split = conversionFailure === undefined ? await this.trySplit(run, bytes, mimeType) : { ok: false as const, message: conversionFailure };
            if (!split.ok) throw this.fail(run, `${neither} could not decode it either: ${split.message}. ${reply}`);
            const chunked = await this.sendChunks(run, split.chunks);
            // Only a converted upload the gateway accepted proves that WAV works here.
            if (chunked.sent > 0) this.wavOnly.add(key);
            return finish(chunked.text, "chunked", "format fallback", chunked.sent, chunked.seconds);
          }
          if (error.status !== 413) throw error;
          if (!plan.canSplit || conversionFailure !== undefined) {
            // The decode already failed on the remembered WAV path: report it, do not repeat it.
            throw this.fail(
              run,
              `The gateway rejected the recording as too long (HTTP 413), and AI Gateway Services cannot split it: ${conversionFailure ?? plan.message ?? "its audio format is not supported"}.`,
            );
          }
          const chunked = await this.splitAndSend(run, bytes, mimeType);
          return finish(chunked.text, "chunked", "413 fallback", chunked.sent, chunked.seconds);
        }
      }
      if (!plan.canSplit) {
        throw this.fail(
          run,
          `AI Gateway Services cannot read this recording (${plan.message ?? "unsupported audio format"}) and it may be longer than the gateway's 120 s limit, so it was not sent. Record in a browser-supported format or as WAV.`,
        );
      }
      const chunked = await this.splitAndSend(run, bytes, mimeType);
      return finish(chunked.text, "chunked", plan.reason, chunked.sent, chunked.seconds);
    } catch (error) {
      if (signal.aborted) throw abortReason(signal);
      // An authentication failure decides even when its body ran into the deadline.
      if (run.fatal !== undefined) throw this.gatewayError(run, run.fatal);
      if (deadlineController.signal.aborted) {
        throw new GatewayTranscriptionError(
          `AI Gateway voice transcription timed out after ${Math.round((this.now() - startedAt) / 1000)} s${lastFailure(run.attempts)}.`,
          run.attempts,
        );
      }
      if (error instanceof GatewayTranscriptionError) throw error;
      if (error instanceof RequestFailure) throw this.gatewayError(run, error);
      throw error;
    } finally {
      clearTimeout(timer);
    }
  }

  private gatewayError(run: Run, failure: RequestFailure): GatewayTranscriptionError {
    return new GatewayTranscriptionError(
      `AI Gateway could not transcribe the recording: ${redactSecret(failure.describe(), run.target.apiKey)}`,
      run.attempts,
    );
  }

  private fail(run: Run, message: string): GatewayTranscriptionError {
    return new GatewayTranscriptionError(redactSecret(message, run.target.apiKey), run.attempts);
  }

  /** Decode and split; a failure is returned with its user-facing message, an abort rethrown. */
  private async trySplit(
    run: Run,
    bytes: Uint8Array,
    mimeType: string | null,
  ): Promise<{ ok: true; chunks: RecordingChunk[] } | { ok: false; message: string }> {
    try {
      return { ok: true, chunks: await untilAborted(() => this.audio.split(bytes, { mimeType, signal: run.signal }), run.signal) };
    } catch (error) {
      if (run.signal.aborted) throw error;
      return { ok: false, message: errorMessage(error) };
    }
  }

  private async splitAndSend(run: Run, bytes: Uint8Array, mimeType: string | null): Promise<{ text: string; sent: number; seconds: number }> {
    const split = await this.trySplit(run, bytes, mimeType);
    if (!split.ok) throw this.fail(run, `AI Gateway Services could not split the recording: ${split.message}`);
    return this.sendChunks(run, split.chunks);
  }

  /** Transcribe every chunk with bounded concurrency, join in order. */
  private async sendChunks(run: Run, chunks: RecordingChunk[]): Promise<{ text: string; sent: number; seconds: number }> {
    const seconds = chunks.reduce((total, chunk) => total + chunk.durationSeconds, 0);
    const audible = chunks.filter((chunk) => chunk.silent !== true);
    if (audible.length === 0) return { text: "", sent: 0, seconds };

    const group = new ChunkGroup();
    const settled = await Promise.allSettled(
      audible.map((chunk, index) =>
        this.send(run, group, {
          blob: () => new Blob([chunk.wav as Uint8Array<ArrayBuffer>], { type: "audio/wav" }),
          name: chunk.name,
          part: `chunk ${index + 1}/${audible.length}`,
        }),
      ),
    );
    // The first terminal failure in time decides; the others were cancelled by it.
    if (group.failure !== undefined) throw group.failure;
    throwIfAborted(run.signal);
    const texts = settled.map((result) => {
      if (result.status === "rejected") throw result.reason;
      return result.value.trim();
    });
    return { text: texts.filter((text) => text !== "").join(" "), sent: audible.length, seconds };
  }

  /** One file to the gateway, with retries; resolves with its transcript. */
  private async send(run: Run, group: ChunkGroup | null, upload: Upload): Promise<string> {
    const { target } = run;
    const signal = group === null ? run.signal : AbortSignal.any([run.signal, group.signal]);
    const stopped = () => (run.signal.aborted ? abortReason(run.signal) : new Cancelled());
    let retries = 0;
    for (;;) {
      let release: () => void;
      try {
        release = await this.semaphore.acquire(signal);
      } catch {
        throw stopped();
      }
      let decision: Decision;
      let withPrompt = false;
      const attemptStart = this.now();
      try {
        // Admission can take long: check cancellation and the time left right before dispatch.
        if (signal.aborted) throw stopped();
        if (run.deadline - this.now() < this.minRequestMs) {
          throw new RequestFailure("no time left for a request", { part: upload.part });
        }
        withPrompt = this.promptAllowed(run);
        const text = await this.request(run, group, upload, withPrompt);
        run.attempts.push({ part: upload.part, ok: true, status: 200, withPrompt, durationMs: this.now() - attemptStart });
        return text;
      } catch (error) {
        if (error instanceof RequestFailure) {
          run.attempts.push({
            part: upload.part,
            ok: false,
            ...(error.status !== undefined ? { status: error.status } : {}),
            message: redactSecret(error.message, target.apiKey),
            withPrompt,
            durationMs: this.now() - attemptStart,
          });
        }
        if (run.signal.aborted) throw abortReason(run.signal);
        // Cancelled by a sibling's failure, or an unexpected error.
        if (!(error instanceof RequestFailure)) throw error;
        // `request` already cancelled the siblings on the status line.
        if (error.auth) throw error;
        if (group?.signal.aborted) throw new Cancelled();
        decision = this.decide(run, error, withPrompt, retries);
        // Cancel the siblings before `release()` can hand this slot to one of them.
        if (decision.kind === "fail") {
          group?.fail(decision.failure);
          throw decision.failure;
        }
      } finally {
        release();
      }
      if (decision.kind === "retry") {
        retries += 1;
        try {
          await sleep(decision.delayMs, signal);
        } catch {
          throw stopped();
        }
      }
    }
  }

  private promptAllowed(run: Run): boolean {
    return (
      run.hint !== null &&
      !run.hintDropped &&
      !isCodexTranscribeModel(run.target.voiceModel) &&
      !this.promptUnsupported.has(gatewayModelKey(run.target))
    );
  }

  private decide(run: Run, failure: RequestFailure, withPrompt: boolean, retries: number): Decision {
    if (withPrompt && failure.prompt !== "none") {
      // Once more without the hint: for good when the gateway has no `prompt`
      // field, for this dictation only when it rejected this hint.
      if (failure.prompt === "unsupported") this.promptUnsupported.add(gatewayModelKey(run.target));
      else run.hintDropped = true;
      return { kind: "again" };
    }
    if (!failure.retryable || retries >= this.retryDelaysMs.length) return { kind: "fail", failure };
    const base = this.retryDelaysMs[retries]!;
    const backoff = base + base * 0.25 * this.random();
    const delayMs = Math.max(backoff, failure.retryAfterMs ?? 0);
    if (this.now() + delayMs + this.minRequestMs > run.deadline) {
      const wait =
        failure.retryAfterMs !== undefined && failure.retryAfterMs >= backoff
          ? `the gateway asked to retry after ${Math.ceil(failure.retryAfterMs / 1000)} s`
          : "no time left to retry";
      return {
        kind: "fail",
        failure: new RequestFailure(`${failure.message}; ${wait}`, {
          ...(failure.status !== undefined ? { status: failure.status } : {}),
          ...(failure.part !== undefined ? { part: failure.part } : {}),
        }),
      };
    }
    return { kind: "retry", delayMs };
  }

  private async request(run: Run, group: ChunkGroup | null, upload: Upload, withPrompt: boolean): Promise<string> {
    const { target } = run;
    const { part } = upload;
    // Own controller: an authentication failure detaches it from the group
    // it cancels, so its own (bounded) error body can still be read.
    const own = new AbortController();
    const onRunAbort = () => own.abort(abortReason(run.signal));
    const onGroupAbort = () => own.abort(new Cancelled());
    if (run.signal.aborted) onRunAbort();
    else run.signal.addEventListener("abort", onRunAbort, { once: true });
    group?.signal.addEventListener("abort", onGroupAbort, { once: true });
    try {
      const form = new FormData();
      form.append("file", upload.blob(), upload.name);
      form.append("model", target.voiceModel);
      form.append("response_format", "json");
      if (withPrompt && run.hint !== null) form.append("prompt", run.hint);

      const response = await this.fetchImpl(`${target.baseUrl}/audio/transcriptions`, {
        method: "POST",
        headers: { authorization: `Bearer ${target.apiKey}`, accept: "application/json" },
        body: form,
        signal: own.signal,
        // Never replay the key to another location; report the redirect instead.
        redirect: "manual",
      });
      const status = response.status;
      if (status >= 300 && status < 400) {
        await response.body?.cancel().catch(() => {});
        throw new RequestFailure(`HTTP ${status} redirect; set baseUrl to the gateway's final URL`, { status, part });
      }
      if (AUTH_STATUSES.has(status)) {
        // Terminal on the status line: stop the other chunks before reading the body.
        const hint = `check the API key and its access to ${target.voiceModel}`;
        const early = new RequestFailure(`HTTP ${status}; ${hint}`, { status, part, auth: true });
        run.fatal ??= early;
        group?.signal.removeEventListener("abort", onGroupAbort);
        group?.fail(early);
        const body = await readErrorBody(response, target.apiKey, this.errorBodyTimeoutMs);
        const detailed = new RequestFailure(`HTTP ${status}${errorDetail(body, target.apiKey)}; ${hint}`, { status, part, auth: true });
        if (run.fatal === early) run.fatal = detailed;
        group?.refine(early, detailed);
        throw detailed;
      }
      if (!response.ok) {
        const body = await readErrorBody(response, target.apiKey, this.errorBodyTimeoutMs);
        const retryAfterMs = parseRetryAfter(response.headers.get("retry-after"), this.now());
        // `413` has its own fallback; a format refusal is not "busy", whatever its status.
        const format = status !== 413 && isAudioFormatRefusal(body);
        throw new RequestFailure(`HTTP ${status}${errorDetail(body, target.apiKey)}`, {
          status,
          part,
          retryable: RETRYABLE_STATUSES.has(status) && !format,
          format,
          ...(retryAfterMs !== undefined ? { retryAfterMs } : {}),
          // A format refusal decides over a body that merely mentions `prompt`: the WAV keeps the hint.
          prompt: status === 400 && withPrompt && !format ? classifyPromptRejection(body) : "none",
        });
      }
      let body: string;
      try {
        body = await readBody(response, MAX_TRANSCRIPT_BYTES);
      } catch (error) {
        if (error instanceof RequestFailure) throw new RequestFailure(error.message, { status, part });
        if (own.signal.aborted) throw error;
        // The reply broke off: the same request may work again.
        throw new RequestFailure(`reply was interrupted: ${networkMessage(error)}`, { status, part, retryable: true });
      }
      try {
        return parseTranscript(body, response.headers.get("content-type") ?? "", target.apiKey);
      } catch (error) {
        if (error instanceof RequestFailure) {
          throw new RequestFailure(redactSecret(error.message, target.apiKey), { status, part });
        }
        throw error;
      }
    } catch (error) {
      if (error instanceof RequestFailure) throw error;
      if (own.signal.aborted && !run.signal.aborted) throw new Cancelled();
      if (run.signal.aborted) throw abortReason(run.signal);
      throw new RequestFailure(networkMessage(error), { part, retryable: true });
    } finally {
      run.signal.removeEventListener("abort", onRunAbort);
      group?.signal.removeEventListener("abort", onGroupAbort);
    }
  }
}

// ---------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------

/** What the plugin learns about a gateway is kept per base URL and model, never across them. */
function gatewayModelKey(target: TranscriptionTarget): string {
  return `${target.baseUrl}\n${target.voiceModel}`;
}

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

/**
 * Wait for `start()`, but reject with the signal's reason as soon as it
 * aborts. An aborted signal never starts the work; a late result is ignored.
 */
function untilAborted<T>(start: () => Promise<T>, signal: AbortSignal): Promise<T> {
  if (signal.aborted) return Promise.reject(abortReason(signal));
  return new Promise<T>((resolve, reject) => {
    const onAbort = () => reject(abortReason(signal));
    signal.addEventListener("abort", onAbort, { once: true });
    const done = () => signal.removeEventListener("abort", onAbort);
    let promise: Promise<T>;
    try {
      promise = start();
    } catch (error) {
      done();
      reject(error);
      return;
    }
    promise.then(
      (value) => {
        done();
        resolve(value);
      },
      (error: unknown) => {
        done();
        reject(error);
      },
    );
  });
}

function sleep(ms: number, signal: AbortSignal): Promise<void> {
  if (signal.aborted) return Promise.reject(abortReason(signal));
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

function errorMessage(error: unknown): string {
  const message = error instanceof Error ? error.message : String(error);
  return message.replace(/\.+$/u, "");
}

function lastFailure(attempts: TranscriptionAttempt[]): string {
  const last = attempts.filter((attempt) => !attempt.ok).at(-1);
  return last?.message !== undefined ? ` (last error: ${last.part}: ${last.message})` : "";
}
