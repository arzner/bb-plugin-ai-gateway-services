import {
  cliCommand,
  defineCli,
  PluginCliError,
  type BbPluginApi,
  type PluginCliResult,
  type PluginSettingDescriptors,
} from "@get-bb/plugin-sdk";

import {
  GatewayCompletionError,
  TextCompleter,
  waitWithin,
  type CompletionResult,
  type FetchLike,
} from "./complete.js";
import {
  baseUrlSettingSchema,
  configProblem,
  DEFAULT_MAX_CONCURRENCY,
  DEFAULT_TEXT_MODELS,
  DEFAULT_TEXT_WIRE_API,
  DEFAULT_VOICE_MODEL,
  describeConfig,
  MAX_CONCURRENCY_OPTIONS,
  maxConcurrencySchema,
  resolveGatewayConfig,
  TEXT_WIRE_APIS,
  textModelsSettingSchema,
  type ResolvedGatewayConfig,
  type ResolveOptions,
} from "./config.js";
import { embeddedRecordingAudio } from "./recording.js";
import {
  GatewayTranscriptionError,
  Transcriber,
  type RecordingAudio,
  type TranscriptionResult,
} from "./transcribe.js";
import { sampleRecording } from "./voice-sample.js";

export const AI_SERVICE_ID = "ai-gateway";
export const AI_SERVICE_DISPLAY_NAME = "AI Gateway";
export const CLI_NAME = "ai-gateway-services";

const DEFAULT_TEST_PROMPT =
  "Write a short title (at most six words) for a conversation that starts with: Add a health check endpoint to the API server.";

export const SETTINGS = {
  baseUrl: {
    type: "string",
    label: "Gateway base URL",
    description:
      "OpenAI-compatible API root, e.g. https://gateway.example.com/v1. Set it together with the API key, or leave both empty to use AI_GATEWAY_BASE_URL and AI_GATEWAY_API_KEY (or OMNIROUTE_*) or ~/.config/bb/omniroute-runtime.env.",
    default: "",
    experimental_schema: baseUrlSettingSchema,
  },
  apiKey: {
    type: "string",
    label: "Virtual API key",
    description:
      "Least-privilege virtual key for the gateway (never an admin or master key). Only sent to the base URL above; set both or neither.",
    secret: true,
  },
  voiceModel: {
    type: "string",
    label: "Voice model",
    description: "Transcription model for voice input.",
    default: DEFAULT_VOICE_MODEL,
  },
  textModels: {
    type: "string",
    label: "Text models",
    description:
      "Comma-separated models for thread titles and commit messages, tried in order; the next one is used on 404, 429, 5xx, timeouts, empty replies or a model-specific 400.",
    default: DEFAULT_TEXT_MODELS,
    experimental_schema: textModelsSettingSchema,
  },
  textWireApi: {
    type: "select",
    label: "Text API",
    description:
      "Auto tries POST /responses and falls back to POST /chat/completions when the gateway does not offer it.",
    options: [...TEXT_WIRE_APIS],
    experimental_optionLabels: {
      auto: "Auto",
      responses: "Responses (/responses)",
      "chat-completions": "Chat Completions (/chat/completions)",
    },
    default: DEFAULT_TEXT_WIRE_API,
  },
  maxConcurrency: {
    type: "select",
    label: "Parallel transcription requests",
    description: "How many audio chunks are transcribed at once (OmniRoute allows 2).",
    options: [...MAX_CONCURRENCY_OPTIONS],
    default: DEFAULT_MAX_CONCURRENCY,
  },
} satisfies PluginSettingDescriptors;

/** The settings as described on `platform`: Windows never uses the runtime env file, so its text does not offer it. */
function settingsFor(platform: NodeJS.Platform): typeof SETTINGS {
  if (platform !== "win32") return SETTINGS;
  return {
    ...SETTINGS,
    baseUrl: {
      ...SETTINGS.baseUrl,
      description:
        "OpenAI-compatible API root, e.g. https://gateway.example.com/v1. Set it together with the API key, or leave both empty to use AI_GATEWAY_BASE_URL and AI_GATEWAY_API_KEY (or OMNIROUTE_*).",
    },
  };
}

export interface GatewayServicesDeps extends ResolveOptions {
  /** Replaces `resolveGatewayConfig` (tests). */
  resolveConfig?: typeof resolveGatewayConfig;
  fetchImpl?: FetchLike;
  now?: () => number;
  /** Time budget of one text completion; defaults to BB's 8000 ms. */
  textBudgetMs?: number;
  /** Decoder and splitter for long recordings (tests). */
  audio?: RecordingAudio;
  /** Time budget of one transcription; defaults to BB's 70000 ms. */
  voiceBudgetMs?: number;
  /** Backoff before each transcription retry (tests). */
  voiceRetryDelaysMs?: readonly number[];
}

export const TEST_TASKS = ["complete", "voice", "all"] as const;

/**
 * The `maxConcurrency` setting. BB 0.52 rejects invalid select values on save
 * and returns the default on read, so the fallback to 1 is only defensive.
 */
function maxConcurrencyOf(settings: { maxConcurrency?: string | undefined }): 1 | 2 {
  const parsed = maxConcurrencySchema.safeParse(settings.maxConcurrency ?? DEFAULT_MAX_CONCURRENCY);
  return parsed.success ? parsed.data : 1;
}

export function createGatewayServicesPlugin(deps: GatewayServicesDeps = {}) {
  return async function plugin(bb: BbPluginApi): Promise<void> {
    const settings = bb.settings.define(settingsFor(deps.platform ?? process.platform));
    let currentSettings = await settings.get();
    const transcriber = new Transcriber({
      audio: deps.audio ?? embeddedRecordingAudio,
      maxConcurrency: maxConcurrencyOf(currentSettings),
      ...(deps.fetchImpl !== undefined ? { fetchImpl: deps.fetchImpl } : {}),
      ...(deps.now !== undefined ? { now: deps.now } : {}),
      ...(deps.voiceBudgetMs !== undefined ? { budgetMs: deps.voiceBudgetMs } : {}),
      ...(deps.voiceRetryDelaysMs !== undefined ? { retryDelaysMs: deps.voiceRetryDelaysMs } : {}),
    });
    settings.onChange((next) => {
      currentSettings = next;
      // One live limit for every queued and future request, across dictations.
      transcriber.setMaxConcurrency(maxConcurrencyOf(next));
    });

    const resolveOptions: ResolveOptions = {
      ...(deps.env !== undefined ? { env: deps.env } : {}),
      ...(deps.homeDir !== undefined ? { homeDir: deps.homeDir } : {}),
      ...(deps.expectedUid !== undefined ? { expectedUid: deps.expectedUid } : {}),
      ...(deps.platform !== undefined ? { platform: deps.platform } : {}),
    };
    const resolveConfig = deps.resolveConfig ?? resolveGatewayConfig;
    const resolve = () => resolveConfig(currentSettings, resolveOptions);
    const completer = new TextCompleter({
      ...(deps.fetchImpl !== undefined ? { fetchImpl: deps.fetchImpl } : {}),
      ...(deps.now !== undefined ? { now: deps.now } : {}),
      ...(deps.textBudgetMs !== undefined ? { budgetMs: deps.textBudgetMs } : {}),
    });

    const initial = await resolve();
    for (const warning of initial.warnings) bb.log.warn(warning);
    const initialProblem = configProblem(initial);
    if (initialProblem !== null) bb.status.needsConfiguration(initialProblem);

    /** `startedAt` is taken when BB calls in, so credential resolution counts against the budget. */
    async function completeWithDetails(
      prompt: string,
      signal: AbortSignal,
      startedAt: number,
    ): Promise<CompletionResult> {
      const config = await resolveWithin(signal, completer.deadlineFor(startedAt) - completer.now());
      return completer.complete(
        {
          baseUrl: config.baseUrl!,
          apiKey: config.apiKey!,
          textModels: config.textModels,
          textWireApi: config.textWireApi,
        },
        prompt,
        { signal, startedAt },
      );
    }

    /** Resolve a usable configuration; the task's budget and the caller's signal already apply. */
    async function resolveWithin(signal: AbortSignal, timeoutMs: number) {
      const config = await waitWithin(
        resolve,
        signal,
        timeoutMs,
        "AI Gateway Services timed out while reading its configuration",
      );
      const problem = configProblem(config);
      if (problem !== null) throw new Error(problem);
      return config;
    }

    async function transcribeWithDetails(
      file: Blob,
      signal: AbortSignal,
      hint: string | null,
      startedAt: number,
    ): Promise<TranscriptionResult> {
      const config = await resolveWithin(signal, transcriber.deadlineFor(startedAt) - transcriber.now());
      return transcriber.transcribe(
        {
          baseUrl: config.baseUrl!,
          apiKey: config.apiKey!,
          voiceModel: config.voiceModel,
        },
        file,
        { signal, hint, startedAt },
      );
    }

    bb.experimental_aiServices.register({
      id: AI_SERVICE_ID,
      displayName: AI_SERVICE_DISPLAY_NAME,
      async complete(prompt, options) {
        try {
          const result = await completeWithDetails(prompt, options.signal, completer.now());
          if (result.attempts.length > 1) {
            bb.log.info(`Text completion answered by ${result.model} after ${result.attempts.length} attempts`);
          }
          return result.text;
        } catch (error) {
          if (error instanceof GatewayCompletionError) bb.log.warn(error.message);
          throw error;
        }
      },
      async transcribe(file, options) {
        try {
          const result = await transcribeWithDetails(file, options.signal, options.hint, transcriber.now());
          const retries = result.attempts.filter((attempt) => !attempt.ok).length;
          if (result.path === "chunked" || retries > 0) {
            bb.log.info(
              `Transcribed ${describeVoicePath(result)} in ${result.durationMs} ms` +
                (retries > 0 ? ` after ${retries} failed attempt${retries === 1 ? "" : "s"}` : ""),
            );
          }
          return result.text;
        } catch (error) {
          if (error instanceof GatewayTranscriptionError) bb.log.warn(error.message);
          throw error;
        }
      },
      async status() {
        const problem = configProblem(await resolve());
        return problem === null ? { ready: true } : { ready: false, message: problem };
      },
    });

    bb.cli.register(
      defineCli({
        name: CLI_NAME,
        summary: "Inspect and test the AI Gateway service for BB's helper tasks.",
        commands: {
          status: cliCommand({
            summary: "Show the resolved gateway configuration and where each value came from.",
            description: "The API key is never printed; only whether it is configured and its source.",
            options: { json: { type: "boolean", description: "Print JSON." } },
            async run({ options }) {
              const config = await resolve();
              return renderStatus(config, options.json);
            },
          }),
          test: cliCommand({
            summary: "Send one real request through the gateway with BB's time budget.",
            options: {
              task: {
                type: "enum",
                values: [...TEST_TASKS],
                required: true,
                description:
                  "What to test: complete (thread titles and commit messages), voice (a short WAV generated in memory), or all.",
              },
              prompt: { type: "string", description: "Prompt to send instead of the built-in sample." },
              json: { type: "boolean", description: "Print JSON." },
            },
            async run({ options }, ctx) {
              const signal = ctx.signal ?? new AbortController().signal;
              const outcomes: TaskOutcome[] = [];
              if (options.task === "complete" || options.task === "all") {
                const startedAt = completer.now();
                outcomes.push(
                  await completeOutcome(() =>
                    completeWithDetails(options.prompt ?? DEFAULT_TEST_PROMPT, signal, startedAt),
                  ),
                );
              }
              if (options.task === "voice" || options.task === "all") {
                const startedAt = transcriber.now();
                outcomes.push(
                  await voiceOutcome(() => transcribeWithDetails(sampleRecording(), signal, null, startedAt)),
                );
              }
              return renderTestResults(outcomes, options.task, options.json);
            },
          }),
        },
      }),
    );
  };
}

function renderStatus(config: ResolvedGatewayConfig, json: boolean): PluginCliResult {
  const problem = configProblem(config);
  const view = describeConfig(config);
  if (json) {
    const payload = {
      ok: true,
      service: { id: AI_SERVICE_ID, displayName: AI_SERVICE_DISPLAY_NAME },
      ready: problem === null,
      ...(problem !== null ? { message: problem } : {}),
      config: view,
      errors: config.errors,
      warnings: config.warnings,
    };
    return { exitCode: 0, stdout: `${JSON.stringify(payload, null, 2)}\n` };
  }
  const lines = [
    `AI Gateway Services (service "${AI_SERVICE_ID}"): ${problem === null ? "ready" : "not ready"}`,
    ...(problem !== null ? [`  ${problem}`] : []),
    "",
    `credentials     ${view.credentialSource === "none" ? "(none)" : `from ${view.credentialSource} (base URL and key always come from one source)`}`,
    `baseUrl         ${view.baseUrl.value ?? "(not set)"}  [${view.baseUrl.source}]`,
    `apiKey          ${view.apiKey.configured ? "configured" : "(not set)"}  [${view.apiKey.source}]`,
    `voiceModel      ${view.voiceModel.value}  [${view.voiceModel.source}]`,
    `textModels      ${view.textModels.value.join(", ")}  [${view.textModels.source}]`,
    `textWireApi     ${view.textWireApi.value}  [${view.textWireApi.source}]`,
    `maxConcurrency  ${view.maxConcurrency.value}  [${view.maxConcurrency.source}]`,
    ...config.warnings.map((warning) => `warning: ${warning}`),
  ];
  return { exitCode: 0, stdout: `${lines.join("\n")}\n` };
}

interface TaskOutcome {
  task: "complete" | "voice";
  ok: boolean;
  /** JSON payload for `--json`. */
  json: Record<string, unknown>;
  /** Text output; the error message on failure. */
  lines: string[];
  code: string;
}

async function completeOutcome(run: () => Promise<CompletionResult>): Promise<TaskOutcome> {
  try {
    const result = await run();
    return {
      task: "complete",
      ok: true,
      code: "ok",
      json: { ok: true, task: "complete", ...result },
      lines: [
        `ok: ${result.model} via ${result.wireApi} in ${result.durationMs} ms`,
        ...result.attempts
          .filter((attempt) => !attempt.ok)
          .map((attempt) => `  failed over: ${attempt.model} via ${attempt.wireApi}: ${attempt.message ?? "failed"}`),
        "",
        result.text,
      ],
    };
  } catch (error) {
    return failedOutcome("complete", "completion_failed", error, error instanceof GatewayCompletionError ? error.attempts : undefined);
  }
}

async function voiceOutcome(run: () => Promise<TranscriptionResult>): Promise<TaskOutcome> {
  try {
    const result = await run();
    return {
      task: "voice",
      ok: true,
      code: "ok",
      json: { ok: true, task: "voice", ...result },
      lines: [
        `ok: ${result.model}, ${describeVoicePath(result)} in ${result.durationMs} ms`,
        ...result.attempts
          .filter((attempt) => !attempt.ok)
          .map((attempt) => `  retried: ${attempt.part}: ${attempt.message ?? "failed"}`),
        "",
        result.text === "" ? "(no speech recognized; the test recording is a chime)" : result.text,
      ],
    };
  } catch (error) {
    return failedOutcome("voice", "transcription_failed", error, error instanceof GatewayTranscriptionError ? error.attempts : undefined);
  }
}

function failedOutcome(task: TaskOutcome["task"], code: string, error: unknown, attempts: unknown[] | undefined): TaskOutcome {
  const message = error instanceof Error ? error.message : String(error);
  return {
    task,
    ok: false,
    code,
    json: { ok: false, task, error: { code, message }, ...(attempts !== undefined ? { attempts } : {}) },
    lines: [message],
  };
}

function describeVoicePath(result: TranscriptionResult): string {
  return result.path === "whole"
    ? `whole recording (${result.reason})`
    : `${result.chunks} chunk${result.chunks === 1 ? "" : "s"} (${result.reason})`;
}

function renderTestResults(outcomes: TaskOutcome[], task: (typeof TEST_TASKS)[number], json: boolean): PluginCliResult {
  const failures = outcomes.filter((outcome) => !outcome.ok);
  const stderr = failures.map((outcome) => `${outcome.lines[0]}\n`).join("");
  if (json) {
    const payload = task === "all" ? { ok: failures.length === 0, results: outcomes.map((outcome) => outcome.json) } : outcomes[0]!.json;
    return { exitCode: failures.length === 0 ? 0 : 1, stdout: `${JSON.stringify(payload, null, 2)}\n`, ...(stderr !== "" ? { stderr } : {}) };
  }
  if (task !== "all") {
    const outcome = outcomes[0]!;
    if (!outcome.ok) throw new PluginCliError(outcome.lines[0]!, { code: outcome.code });
    return { exitCode: 0, stdout: `${outcome.lines.join("\n")}\n` };
  }
  const sections = outcomes.map((outcome) =>
    [`[${outcome.task}]`, ...(outcome.ok ? outcome.lines : [`failed: ${outcome.lines[0]!}`])].join("\n"),
  );
  return {
    exitCode: failures.length === 0 ? 0 : 1,
    stdout: `${sections.join("\n\n")}\n`,
    ...(stderr !== "" ? { stderr } : {}),
  };
}

export default createGatewayServicesPlugin();
