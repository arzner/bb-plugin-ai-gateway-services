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
  resolveGatewayConfig,
  TEXT_WIRE_APIS,
  textModelsSettingSchema,
  type ResolvedGatewayConfig,
  type ResolveOptions,
} from "./config.js";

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

export interface GatewayServicesDeps extends ResolveOptions {
  /** Replaces `resolveGatewayConfig` (tests). */
  resolveConfig?: typeof resolveGatewayConfig;
  fetchImpl?: FetchLike;
  now?: () => number;
  /** Time budget of one text completion; defaults to BB's 8000 ms. */
  textBudgetMs?: number;
}

export function createGatewayServicesPlugin(deps: GatewayServicesDeps = {}) {
  return async function plugin(bb: BbPluginApi): Promise<void> {
    const settings = bb.settings.define(SETTINGS);
    let currentSettings = await settings.get();
    settings.onChange((next) => {
      currentSettings = next;
    });

    const resolveOptions: ResolveOptions = {
      ...(deps.env !== undefined ? { env: deps.env } : {}),
      ...(deps.homeDir !== undefined ? { homeDir: deps.homeDir } : {}),
      ...(deps.expectedUid !== undefined ? { expectedUid: deps.expectedUid } : {}),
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
      // The budget and the caller's signal already apply while reading the configuration.
      const config = await waitWithin(
        resolve(),
        signal,
        completer.deadlineFor(startedAt) - completer.now(),
        "AI Gateway Services timed out while reading its configuration",
      );
      const problem = configProblem(config);
      if (problem !== null) throw new Error(problem);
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
                values: ["complete"],
                required: true,
                description: "What to test: complete (thread titles and commit messages).",
              },
              prompt: { type: "string", description: "Prompt to send instead of the built-in sample." },
              json: { type: "boolean", description: "Print JSON." },
            },
            async run({ options }, ctx) {
              const startedAt = completer.now();
              const signal = ctx.signal ?? new AbortController().signal;
              return runCompleteTest(
                () => completeWithDetails(options.prompt ?? DEFAULT_TEST_PROMPT, signal, startedAt),
                options.json,
              );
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

async function runCompleteTest(
  run: () => Promise<CompletionResult>,
  json: boolean,
): Promise<PluginCliResult> {
  try {
    const result = await run();
    if (json) {
      const payload = { ok: true, task: "complete", ...result };
      return { exitCode: 0, stdout: `${JSON.stringify(payload, null, 2)}\n` };
    }
    const lines = [
      `ok: ${result.model} via ${result.wireApi} in ${result.durationMs} ms`,
      ...result.attempts
        .filter((attempt) => !attempt.ok)
        .map((attempt) => `  failed over: ${attempt.model} via ${attempt.wireApi}: ${attempt.message ?? "failed"}`),
      "",
      result.text,
    ];
    return { exitCode: 0, stdout: `${lines.join("\n")}\n` };
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    if (json && error instanceof GatewayCompletionError) {
      const payload = { ok: false, task: "complete", error: { code: "completion_failed", message }, attempts: error.attempts };
      return { exitCode: 1, stdout: `${JSON.stringify(payload, null, 2)}\n`, stderr: `${message}\n` };
    }
    throw new PluginCliError(message, { code: "completion_failed" });
  }
}

export default createGatewayServicesPlugin();
