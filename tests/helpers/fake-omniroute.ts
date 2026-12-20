import type { ServerResponse } from "node:http";

import { decodeAudio } from "../../src/audio/index.js";
import type { RecordingAudio, RecordingChunk, RecordingPlan } from "../../src/transcribe.js";
import { sendJson, type GatewayHandler, type RecordedRequest } from "./fake-gateway.js";

// ---------------------------------------------------------------------------
// Fake audio: recordings whose duration and spoken words the fake gateway can
// read back, so tests check what reached it without real speech.
// ---------------------------------------------------------------------------

const FAKE_MAGIC = "FAKEAUDIO";
const SAMPLE_RATE = 16000;

/** A compressed-looking recording: `FAKEAUDIO <seconds>\n<words>`. */
export function fakeRecording(seconds: number, words: string, options: { type?: string; name?: string } = {}): File {
  return new File([`${FAKE_MAGIC} ${seconds}\n${words}`], options.name ?? "recording.webm", {
    type: options.type ?? "audio/webm;codecs=opus",
  });
}

/**
 * A real 16 kHz mono 16-bit WAV of `seconds`; its first PCM bytes hold
 * `words` (NUL-terminated) for the fake gateway to echo.
 */
export function wavWithWords(seconds: number, words: string): Uint8Array {
  const dataBytes = Math.round(seconds * SAMPLE_RATE) * 2;
  const bytes = new Uint8Array(44 + dataBytes);
  const view = new DataView(bytes.buffer);
  const ascii = (offset: number, text: string) => bytes.set(new TextEncoder().encode(text), offset);
  ascii(0, "RIFF");
  view.setUint32(4, 36 + dataBytes, true);
  ascii(8, "WAVE");
  ascii(12, "fmt ");
  view.setUint32(16, 16, true);
  view.setUint16(20, 1, true);
  view.setUint16(22, 1, true);
  view.setUint32(24, SAMPLE_RATE, true);
  view.setUint32(28, SAMPLE_RATE * 2, true);
  view.setUint16(32, 2, true);
  view.setUint16(34, 16, true);
  ascii(36, "data");
  view.setUint32(40, dataBytes, true);
  const encoded = new TextEncoder().encode(`${words}\0`);
  bytes.set(encoded.subarray(0, Math.max(0, dataBytes)), 44);
  return bytes;
}

/** Duration and words of a fake recording or WAV, as the fake gateway reads them. */
export function inspectAudio(bytes: Uint8Array): { seconds: number; words: string } {
  const head = new TextDecoder().decode(bytes.subarray(0, 4));
  if (head === "RIFF") {
    const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
    const byteRate = view.getUint32(28, true);
    const dataBytes = view.getUint32(40, true);
    const data = bytes.subarray(44);
    const end = data.indexOf(0);
    return { seconds: dataBytes / byteRate, words: new TextDecoder().decode(data.subarray(0, end === -1 ? 0 : end)) };
  }
  const text = new TextDecoder().decode(bytes);
  const match = /^FAKEAUDIO (\d+(?:\.\d+)?)\n([\s\S]*)$/u.exec(text);
  if (match === null) throw new Error("unreadable audio");
  return { seconds: Number(match[1]), words: match[2]! };
}

export interface FakeAudioOptions {
  /** Whether the container reveals the duration (else the plan relies on file size). */
  durationKnown?: boolean;
  /** Whether the plugin can decode the recording. */
  canSplit?: boolean;
  /** Seconds per chunk when splitting. */
  chunkSeconds?: number;
  /** Words of these chunk indexes become silent chunks. */
  silentChunks?: number[];
  /** Delay of `split`, in milliseconds. */
  splitDelayMs?: number;
}

export interface FakeAudio extends RecordingAudio {
  planCalls: number;
  splitCalls: number;
}

/**
 * A stand-in for the embedded decoder: plans by the fake duration and splits
 * the words evenly into WAV chunks of at most `chunkSeconds`.
 */
export function fakeAudio(options: FakeAudioOptions = {}): FakeAudio {
  const { durationKnown = true, canSplit = true, chunkSeconds = 100, silentChunks = [], splitDelayMs = 0 } = options;
  const audio: FakeAudio = {
    planCalls: 0,
    splitCalls: 0,
    async plan(bytes): Promise<RecordingPlan> {
      audio.planCalls += 1;
      let seconds: number;
      try {
        seconds = inspectAudio(bytes).seconds;
      } catch {
        return { path: "unsupported", durationSeconds: null, canSplit: false, container: null, reason: "unreadable", message: "unknown format" };
      }
      // Fake recordings have no known container; real WAV bytes are WAV.
      const container = new TextDecoder().decode(bytes.subarray(0, 4)) === "RIFF" ? "wav" : null;
      const targetWav = isPlainWav(bytes);
      if (!canSplit) {
        return {
          path: "unsupported",
          durationSeconds: durationKnown ? seconds : null,
          canSplit: false,
          container,
          reason: "unsupported-codec",
          message: "the audio codec is not supported",
        };
      }
      if (!durationKnown) {
        const small = bytes.byteLength <= 380 * 1024;
        return { path: small ? "fast" : "chunked", durationSeconds: null, canSplit, container, targetWav, reason: small ? "small-file" : "large-file" };
      }
      return seconds <= 105
        ? { path: "fast", durationSeconds: seconds, canSplit, container, targetWav, reason: "short" }
        : { path: "chunked", durationSeconds: seconds, canSplit, container, targetWav, reason: "long" };
    },
    async split(bytes, { signal }) {
      audio.splitCalls += 1;
      if (splitDelayMs > 0) {
        await new Promise<void>((resolve, reject) => {
          const timer = setTimeout(resolve, splitDelayMs);
          signal.addEventListener("abort", () => {
            clearTimeout(timer);
            reject(signal.reason);
          });
        });
      }
      const { seconds, words } = inspectAudio(bytes);
      const count = Math.max(1, Math.ceil(seconds / chunkSeconds));
      const list = words.split(/\s+/u).filter((word) => word !== "");
      const perChunk = Math.ceil(list.length / count);
      const chunks: RecordingChunk[] = [];
      for (let index = 0; index < count; index += 1) {
        const duration = Math.min(chunkSeconds, seconds - index * chunkSeconds);
        const silent = silentChunks.includes(index);
        const text = silent ? "" : list.slice(index * perChunk, (index + 1) * perChunk).join(" ");
        chunks.push({
          name: `chunk-${String(index + 1).padStart(3, "0")}.wav`,
          wav: wavWithWords(duration, text),
          durationSeconds: duration,
          silent,
        });
      }
      return chunks;
    },
  };
  return audio;
}

// ---------------------------------------------------------------------------
// Fake OmniRoute `/v1/audio/transcriptions` (codex-stt adapter behavior)
// ---------------------------------------------------------------------------

export const CODEX_FIELDS_MESSAGE = "Codex transcription accepts only file, model and response_format (json or text)";
/** OmniRoute's `codex-stt` reply to compressed audio on a host without FFmpeg. */
export const NO_FFMPEG_MESSAGE = "Codex transcription requires FFmpeg";

/** Whether `bytes` are a plain 16 kHz mono 16-bit PCM WAV, which needs no FFmpeg to read. */
export function isPlainWav(bytes: Uint8Array): boolean {
  if (bytes.byteLength < 44) return false;
  const ascii = (offset: number) => new TextDecoder().decode(bytes.subarray(offset, offset + 4));
  if (ascii(0) !== "RIFF" || ascii(8) !== "WAVE" || ascii(12) !== "fmt ") return false;
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  return view.getUint16(20, true) === 1 && view.getUint16(22, true) === 1 && view.getUint32(24, true) === SAMPLE_RATE && view.getUint16(34, true) === 16;
}

export interface InjectedReply {
  status: number;
  body?: unknown;
  headers?: Record<string, string>;
}

export interface FakeOmniRouteOptions {
  /** OmniRoute's in-process `codex-stt` limit. */
  busyLimit?: number;
  /** Time to "transcribe" one request, or a function of the audio. */
  delayMs?: number | ((audio: { seconds: number; words: string }) => number);
  /** Non-codex models: reject a `prompt` field like an unfamiliar gateway. */
  rejectPrompt?: boolean;
  /** Replies returned (in order) before normal handling. */
  inject?: InjectedReply[];
  /**
   * `false`: a gateway host without FFmpeg, where codex models answer every
   * upload but plain 16 kHz mono 16-bit WAV with `503 NO_FFMPEG_MESSAGE`.
   */
  ffmpeg?: boolean;
  apiKey?: string;
  /**
   * Requests are answered only after this settles (and after their delay):
   * holds them in flight on demand. A function gets the 1-based number of the
   * request that started "transcribing" and returns what that one waits for.
   */
  gate?: Promise<unknown> | ((started: number) => Promise<unknown> | undefined);
  /** Called when a request starts "transcribing" (counted in flight). */
  onStart?: (request: RecordedRequest) => void;
  /**
   * Decode uploads with the embedded decoder, as OmniRoute decodes them, and
   * answer with `transcript` instead of reading fake words.
   */
  realAudio?: { transcript: (upload: { name: string; type: string; seconds: number }) => string };
}

export interface FakeOmniRoute {
  handler: GatewayHandler;
  /** Highest number of requests in flight at once. */
  maxInFlight: number;
  /** Requests in flight (including itself) when each request started transcribing. */
  startedInFlight: number[];
  inFlight: number;
  /** Status of every answered request, in order. */
  statuses: number[];
  /** Requests whose client went away before the answer. */
  aborted: number;
  /** Requests that have started "transcribing" so far. */
  started: number;
  /**
   * Occupy a slot as another client would, until the returned function is
   * called (or after `ms`, when given).
   */
  occupy(ms?: number): () => void;
  /**
   * Resolves once `condition` holds; it is rechecked whenever the fake
   * gateway changes state. Tests wait on gateway events with this instead of
   * sleeping, so they do not depend on how fast the machine is.
   */
  until(condition: () => boolean, what: string): Promise<void>;
}

/** Upper bound for `until`: a hang detector, never a pacing device. */
const UNTIL_TIMEOUT_MS = 30_000;

/** Reproduces OmniRoute's codex-stt rules: form whitelist, 120 s ceiling, 2 slots. */
export function fakeOmniRoute(options: FakeOmniRouteOptions = {}): FakeOmniRoute {
  const { busyLimit = 2, delayMs = 20, rejectPrompt = false, inject = [], ffmpeg = true, apiKey, onStart, realAudio, gate } = options;
  const waiters = new Set<() => boolean>();
  const changed = () => {
    for (const check of [...waiters]) if (check()) waiters.delete(check);
  };
  const fake: FakeOmniRoute = {
    maxInFlight: 0,
    startedInFlight: [],
    inFlight: 0,
    statuses: [],
    aborted: 0,
    started: 0,
    occupy(ms) {
      fake.inFlight += 1;
      fake.maxInFlight = Math.max(fake.maxInFlight, fake.inFlight);
      let released = false;
      const release = () => {
        if (released) return;
        released = true;
        fake.inFlight -= 1;
        changed();
      };
      if (ms !== undefined) setTimeout(release, ms);
      changed();
      return release;
    },
    until(condition, what) {
      return new Promise<void>((resolve, reject) => {
        const check = () => {
          if (!condition()) return false;
          clearTimeout(timer);
          resolve();
          return true;
        };
        const timer = setTimeout(() => {
          waiters.delete(check);
          reject(new Error(`fake gateway: gave up waiting for ${what}`));
        }, UNTIL_TIMEOUT_MS);
        if (!check()) waiters.add(check);
      });
    },
    async handler(request: RecordedRequest, res: ServerResponse) {
      const reply = (status: number, body: unknown, headers: Record<string, string> = {}) => {
        fake.statuses.push(status);
        changed();
        for (const [name, value] of Object.entries(headers)) res.setHeader(name, value);
        sendJson(res, status, body);
      };
      if (request.path !== "/v1/audio/transcriptions" || request.method !== "POST") {
        return reply(404, { error: { message: "not found" } });
      }
      if (apiKey !== undefined && request.headers.authorization !== `Bearer ${apiKey}`) {
        return reply(401, { error: { message: "invalid API key" } });
      }
      const injected = inject.shift();
      if (injected !== undefined) return reply(injected.status, injected.body ?? {}, injected.headers);
      const form = request.form;
      if (form === undefined) return reply(400, { error: { message: "expected multipart/form-data" } });
      const model = String(form.get("model") ?? "");
      const codex = /^(?:codex|cx)\//u.test(model);
      if (codex) {
        const keys = [...form.keys()];
        const format = form.get("response_format");
        if (keys.some((key) => !["file", "model", "response_format"].includes(key)) || (format !== null && format !== "json" && format !== "text")) {
          return reply(400, { error: { message: CODEX_FIELDS_MESSAGE } });
        }
      } else if (rejectPrompt && form.has("prompt")) {
        return reply(400, { error: { message: "Unrecognized request argument supplied: prompt", type: "invalid_request_error" } });
      }
      const file = form.get("file");
      if (!(file instanceof Blob)) return reply(400, { error: { message: "file is required" } });
      const bytes = new Uint8Array(await file.arrayBuffer());
      // OmniRoute converts compressed uploads with FFmpeg before it can measure or send them.
      if (codex && !ffmpeg && !isPlainWav(bytes)) return reply(503, { error: { message: NO_FFMPEG_MESSAGE } });
      let audio: { seconds: number; words: string };
      try {
        if (realAudio === undefined) {
          audio = inspectAudio(bytes);
        } else {
          const { durationSeconds } = await decodeAudio(bytes, { mimeType: file.type });
          const name = file instanceof File ? file.name : "";
          audio = { seconds: durationSeconds, words: realAudio.transcript({ name, type: file.type, seconds: durationSeconds }) };
        }
      } catch {
        return reply(400, { error: { message: "Could not decode audio" } });
      }
      if (codex && audio.seconds > 120) return reply(413, { error: { message: "Codex audio exceeds 120 seconds" } });
      if (codex && fake.inFlight >= busyLimit) return reply(503, { error: { message: "Codex transcription is busy" } });
      fake.inFlight += 1;
      fake.maxInFlight = Math.max(fake.maxInFlight, fake.inFlight);
      fake.startedInFlight.push(fake.inFlight);
      fake.started += 1;
      const startNumber = fake.started;
      onStart?.(request);
      changed();
      let closed = false;
      try {
        const wait = typeof delayMs === "function" ? delayMs(audio) : delayMs;
        await new Promise<void>((resolve) => {
          const timer = setTimeout(() => {
            const held = typeof gate === "function" ? gate(startNumber) : gate;
            if (held === undefined) resolve();
            else void held.then(() => resolve(), () => resolve());
          }, wait);
          // The client went away: stop "transcribing", as the upstream call would be cancelled.
          res.on("close", () => {
            if (res.writableEnded) return;
            closed = true;
            clearTimeout(timer);
            resolve();
          });
        });
      } finally {
        fake.inFlight -= 1;
      }
      if (closed || res.destroyed) {
        fake.aborted += 1;
        changed();
        return;
      }
      const prompt = form.get("prompt");
      return reply(200, { text: prompt === null ? audio.words : `${audio.words} [prompt: ${String(prompt)}]` });
    },
  };
  return fake;
}

/**
 * Holds on individual requests: request number `n` (1-based, in the order they
 * start "transcribing") is answered only after `release(n)`. Requests nobody
 * released can all be let go with `releaseAll()` (also for requests that start
 * later), so a failing test never leaves one hanging.
 */
export function holdRequests() {
  const holds = new Map<number, { promise: Promise<void>; release: () => void }>();
  let all = false;
  const holdOf = (n: number) => {
    let hold = holds.get(n);
    if (hold === undefined) {
      let release: () => void = () => {};
      const promise = new Promise<void>((resolve) => {
        release = resolve;
      });
      hold = { promise, release };
      holds.set(n, hold);
      if (all) release();
    }
    return hold;
  };
  return {
    gate: (n: number): Promise<void> => holdOf(n).promise,
    release: (n: number): void => holdOf(n).release(),
    releaseAll(): void {
      all = true;
      for (const hold of holds.values()) hold.release();
    },
  };
}
