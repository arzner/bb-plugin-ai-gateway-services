import { constants as fsConstants } from "node:fs";
import { lstat, open } from "node:fs/promises";
import os from "node:os";
import path from "node:path";

import { z } from "zod";

/** Defaults from `docs/ARCHITECTURE.md` section 5. */
export const DEFAULT_VOICE_MODEL = "codex/transcribe";
export const DEFAULT_TEXT_MODELS = "codex/gpt-6-luna, codex/gpt-5.6-luna";
export const DEFAULT_TEXT_WIRE_API = "auto";
export const DEFAULT_MAX_CONCURRENCY = "2";

export const TEXT_WIRE_APIS = ["auto", "responses", "chat-completions"] as const;
export type TextWireApi = (typeof TEXT_WIRE_APIS)[number];

export const MAX_CONCURRENCY_OPTIONS = ["2", "1"] as const;

/** Home-relative locations of the optional local files (display form). */
export const RUNTIME_ENV_FILE = "~/.config/bb/omniroute-runtime.env";
export const CODEX_CONFIG_FILE = "~/.codex/config.toml";

const MAX_LOCAL_FILE_BYTES = 64 * 1024;
const MAX_TEXT_MODELS = 8;

/** Environment variables, in priority order. */
const BASE_URL_ENV_KEYS = ["AI_GATEWAY_BASE_URL", "OMNIROUTE_BASE_URL"] as const;
const DERIVED_BASE_URL_ENV_KEYS = ["GOOGLE_GEMINI_BASE_URL", "ANTHROPIC_BASE_URL"] as const;
const API_KEY_ENV_KEYS = ["AI_GATEWAY_API_KEY", "OMNIROUTE_API_KEY"] as const;

/** Raw plugin settings as BB hands them to the plugin. */
export interface GatewaySettings {
  baseUrl?: string | undefined;
  apiKey?: string | undefined;
  voiceModel?: string | undefined;
  textModels?: string | undefined;
  textWireApi?: string | undefined;
  maxConcurrency?: string | undefined;
}

export interface ResolveOptions {
  /** Process environment; defaults to `process.env`. */
  env?: NodeJS.ProcessEnv;
  /** Home directory; defaults to `os.homedir()`. */
  homeDir?: string;
  /** Expected owner of the runtime env file; defaults to `process.getuid()`. */
  expectedUid?: number;
}

/** Where a resolved value came from. Never contains the value itself. */
export type ValueSource = string;

export interface ResolvedGatewayConfig {
  baseUrl: string | null;
  apiKey: string | null;
  voiceModel: string;
  textModels: string[];
  textWireApi: TextWireApi;
  maxConcurrency: 1 | 2;
  sources: {
    baseUrl: ValueSource;
    apiKey: ValueSource;
    voiceModel: ValueSource;
    textModels: ValueSource;
    textWireApi: ValueSource;
    maxConcurrency: ValueSource;
  };
  /** Problems that make the service unusable until fixed. */
  errors: string[];
  /** Ignored sources (rejected files, invalid environment values). */
  warnings: string[];
}

// ---------------------------------------------------------------------------
// Value schemas
// ---------------------------------------------------------------------------

/**
 * Normalize an OpenAI-compatible API root. `http:`/`https:` only, no embedded
 * credentials, query or fragment. Trailing slashes are removed and a bare
 * origin gets `/v1`, so `https://gateway.example.com` and
 * `https://gateway.example.com/v1/` both become `https://gateway.example.com/v1`.
 */
export function normalizeBaseUrl(raw: string): string | null {
  const trimmed = raw.trim();
  if (trimmed === "") return null;
  let url: URL;
  try {
    url = new URL(trimmed);
  } catch {
    return null;
  }
  if (url.protocol !== "http:" && url.protocol !== "https:") return null;
  if (url.username !== "" || url.password !== "") return null;
  if (url.search !== "" || url.hash !== "") return null;
  const pathname = url.pathname.replace(/\/+$/u, "");
  return `${url.origin}${pathname === "" ? "/v1" : pathname}`;
}

/**
 * Derive the OpenAI-compatible root from a vendor-specific gateway URL
 * (`GOOGLE_GEMINI_BASE_URL`, `ANTHROPIC_BASE_URL`): strip a trailing
 * `/v1beta`, `/v1` or `/api/v1` and append `/v1`.
 */
export function deriveBaseUrl(raw: string): string | null {
  const normalized = normalizeBaseUrl(raw);
  if (normalized === null) return null;
  const url = new URL(normalized);
  let pathname = url.pathname.replace(/\/+$/u, "");
  for (const suffix of ["/v1beta", "/api/v1", "/v1"]) {
    if (pathname.toLowerCase().endsWith(suffix)) {
      pathname = pathname.slice(0, -suffix.length);
      break;
    }
  }
  return `${url.origin}${pathname.replace(/\/+$/u, "")}/v1`;
}

export const baseUrlSchema = z
  .string()
  .transform((value, ctx) => {
    const normalized = normalizeBaseUrl(value);
    if (normalized === null) {
      ctx.addIssue({
        code: "custom",
        message:
          "must be an http(s) URL without credentials, query or fragment, e.g. https://gateway.example.com/v1",
      });
      return z.NEVER;
    }
    return normalized;
  });

export const apiKeySchema = z
  .string()
  .trim()
  .min(1, "must not be empty")
  .max(4096, "is too long")
  .regex(/^[\x21-\x7e]+$/u, "must be printable ASCII without spaces");

const modelIdSchema = z
  .string()
  .min(1)
  .max(200)
  .regex(/^[\x21-\x7e]+$/u, "model ids must be printable ASCII without spaces");

export function splitModelList(raw: string): string[] {
  const seen = new Set<string>();
  for (const item of raw.split(/[,\n]/u)) {
    const trimmed = item.trim();
    if (trimmed !== "") seen.add(trimmed);
  }
  return [...seen];
}

export const textModelsSchema = z
  .string()
  .transform(splitModelList)
  .pipe(
    z
      .array(modelIdSchema)
      .min(1, "list at least one model")
      .max(MAX_TEXT_MODELS, `list at most ${MAX_TEXT_MODELS} models`),
  );

export const voiceModelSchema = z.string().trim().pipe(modelIdSchema);
export const textWireApiSchema = z.enum(TEXT_WIRE_APIS);
export const maxConcurrencySchema = z
  .enum(MAX_CONCURRENCY_OPTIONS)
  .transform((value) => (value === "1" ? 1 : 2) as 1 | 2);

/** Settings-save validators: accept an empty value (meaning "not set"). */
export const baseUrlSettingSchema = z
  .string()
  .refine((value) => value.trim() === "" || normalizeBaseUrl(value) !== null, {
    message:
      "Enter an http(s) URL without credentials, query or fragment, e.g. https://gateway.example.com/v1",
  });
export const textModelsSettingSchema = z
  .string()
  .refine((value) => value.trim() === "" || textModelsSchema.safeParse(value).success, {
    message: `Enter 1-${MAX_TEXT_MODELS} comma-separated model ids without spaces inside an id`,
  });

function issueText(error: z.ZodError): string {
  return error.issues.map((issue) => issue.message).join("; ");
}

// ---------------------------------------------------------------------------
// Local files
// ---------------------------------------------------------------------------

export type LocalFileResult =
  | { ok: true; content: string }
  | { ok: false; missing: true }
  | { ok: false; missing: false; reason: string };

export interface LocalFilePolicy {
  /** Reject any group/other permission bit (`(mode & 0o077) !== 0`). */
  ownerOnly: boolean;
  expectedUid: number | null;
}

/**
 * Read a small local file after `lstat` checks: a regular file (never a
 * symlink), owned by the expected UID, and either owner-only (`0600`/`0400`)
 * or at least not group/world-writable. The file is opened with
 * `O_NOFOLLOW` and re-checked with `fstat` so a swap between the check and
 * the read is detected.
 */
export async function readLocalFile(
  filePath: string,
  policy: LocalFilePolicy,
): Promise<LocalFileResult> {
  let stat;
  try {
    stat = await lstat(filePath);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return { ok: false, missing: true };
    return { ok: false, missing: false, reason: "cannot be inspected" };
  }
  const reject = (reason: string): LocalFileResult => ({ ok: false, missing: false, reason });
  if (stat.isSymbolicLink()) return reject("is a symlink");
  if (!stat.isFile()) return reject("is not a regular file");
  if (policy.expectedUid !== null && stat.uid !== policy.expectedUid) {
    return reject("is not owned by the current user");
  }
  const mode = stat.mode & 0o777;
  const octal = mode.toString(8).padStart(4, "0");
  if (policy.ownerOnly && (mode & 0o077) !== 0) {
    return reject(`has mode ${octal}; run chmod 600 on it`);
  }
  if (!policy.ownerOnly && (mode & 0o022) !== 0) {
    return reject(`has mode ${octal} and is group- or world-writable`);
  }
  if (stat.size > MAX_LOCAL_FILE_BYTES) return reject("is larger than 64 KiB");

  let handle;
  try {
    handle = await open(filePath, fsConstants.O_RDONLY | (fsConstants.O_NOFOLLOW ?? 0));
  } catch {
    return reject("cannot be opened");
  }
  try {
    const opened = await handle.stat();
    if (opened.ino !== stat.ino || opened.dev !== stat.dev || !opened.isFile()) {
      return reject("changed while it was being read");
    }
    const buffer = await handle.readFile();
    if (buffer.byteLength > MAX_LOCAL_FILE_BYTES) return reject("is larger than 64 KiB");
    let content: string;
    try {
      content = new TextDecoder("utf-8", { fatal: true }).decode(buffer);
    } catch {
      return reject("is not valid UTF-8");
    }
    return { ok: true, content: content.replace(/^\uFEFF/u, "") };
  } catch {
    return reject("cannot be read");
  } finally {
    await handle.close();
  }
}

/** Parse `KEY=value` lines (optional `export`, quotes and `#` comments). */
export function parseDotenv(content: string): Map<string, string> {
  const values = new Map<string, string>();
  for (const rawLine of content.split(/\r?\n/u)) {
    const line = rawLine.trim();
    if (line === "" || line.startsWith("#")) continue;
    const match = /^(?:export\s+)?([A-Za-z_][A-Za-z0-9_]*)\s*=\s*(.*)$/u.exec(line);
    if (match === null) continue;
    const key = match[1]!;
    let value = match[2]!;
    const quote = value[0];
    if ((quote === '"' || quote === "'") && value.length >= 2) {
      const end = value.indexOf(quote, 1);
      value = end === -1 ? value.slice(1) : value.slice(1, end);
    } else {
      value = value.replace(/\s+#.*$/u, "").trim();
    }
    values.set(key, value);
  }
  return values;
}

function parseTomlString(raw: string): string | null {
  const value = raw.trim();
  const basic = /^"((?:[^"\\]|\\.)*)"/u.exec(value);
  if (basic !== null) {
    try {
      return JSON.parse(`"${basic[1]}"`) as string;
    } catch {
      return null;
    }
  }
  const literal = /^'([^']*)'/u.exec(value);
  return literal === null ? null : literal[1]!;
}

function parseTomlKeyPath(raw: string): string[] {
  return raw
    .split(".")
    .map((part) => part.trim())
    .map((part) => (/^".*"$|^'.*'$/u.test(part) ? part.slice(1, -1) : part));
}

/**
 * Read the gateway URL from a Codex `config.toml`: the `base_url` of the
 * active `model_provider` (default `omniroute`) under `[model_providers.<id>]`.
 * A deliberately small reader for the two keys it needs, not a TOML parser.
 */
export function parseCodexBaseUrl(content: string): { provider: string; baseUrl: string } | null {
  let table: string[] = [];
  let activeProvider: string | null = null;
  const baseUrls = new Map<string, string>();
  for (const rawLine of content.split(/\r?\n/u)) {
    const line = rawLine.trim();
    if (line === "" || line.startsWith("#")) continue;
    const header = /^\[([^[\]]+)\]\s*(?:#.*)?$/u.exec(line);
    if (header !== null) {
      table = parseTomlKeyPath(header[1]!);
      continue;
    }
    if (line.startsWith("[[")) {
      table = ["<array>"];
      continue;
    }
    const assignment = /^([A-Za-z0-9_.\-"' ]+?)\s*=\s*(.+)$/u.exec(line);
    if (assignment === null) continue;
    const keyPath = [...table, ...parseTomlKeyPath(assignment[1]!)];
    const value = parseTomlString(assignment[2]!);
    if (value === null) continue;
    if (keyPath.length === 1 && keyPath[0] === "model_provider") {
      activeProvider = value;
    } else if (keyPath.length === 3 && keyPath[0] === "model_providers" && keyPath[2] === "base_url") {
      baseUrls.set(keyPath[1]!, value);
    }
  }
  const provider = activeProvider ?? "omniroute";
  const baseUrl = baseUrls.get(provider);
  return baseUrl === undefined ? null : { provider, baseUrl };
}

// ---------------------------------------------------------------------------
// Resolution
// ---------------------------------------------------------------------------

function currentUid(override: number | undefined): number | null {
  if (override !== undefined) return override;
  return typeof process.getuid === "function" ? process.getuid() : null;
}

interface Candidate {
  value: string;
  source: ValueSource;
}

function envCandidates(
  values: { get(key: string): string | undefined },
  origin: string,
): { baseUrl: Candidate[]; apiKey: Candidate[] } {
  const baseUrl: Candidate[] = [];
  for (const key of BASE_URL_ENV_KEYS) {
    const value = values.get(key)?.trim();
    if (value) baseUrl.push({ value, source: `${origin} ${key}` });
  }
  for (const key of DERIVED_BASE_URL_ENV_KEYS) {
    const value = values.get(key)?.trim();
    if (!value) continue;
    const derived = deriveBaseUrl(value);
    baseUrl.push({ value: derived ?? value, source: `${origin} ${key} (+/v1)` });
  }
  const apiKey: Candidate[] = [];
  for (const key of API_KEY_ENV_KEYS) {
    const value = values.get(key)?.trim();
    if (value) apiKey.push({ value, source: `${origin} ${key}` });
  }
  return { baseUrl, apiKey };
}

function pickFirstValid<T>(
  candidates: Candidate[],
  schema: z.ZodType<T, string>,
  field: string,
  warnings: string[],
): { value: T; source: ValueSource } | null {
  for (const candidate of candidates) {
    const parsed = schema.safeParse(candidate.value);
    if (parsed.success) return { value: parsed.data, source: candidate.source };
    warnings.push(`Ignored ${field} from ${candidate.source}: ${issueText(parsed.error)}`);
  }
  return null;
}

function resolveSetting<T>(
  raw: string | undefined,
  fallback: string,
  schema: z.ZodType<T, string>,
  field: string,
  errors: string[],
): { value: T; source: ValueSource } {
  const trimmed = raw?.trim() ?? "";
  if (trimmed !== "") {
    const parsed = schema.safeParse(trimmed);
    if (parsed.success) {
      return { value: parsed.data, source: trimmed === fallback ? "default" : "settings" };
    }
    errors.push(`Setting ${field} is invalid: ${issueText(parsed.error)}`);
  }
  return { value: schema.parse(fallback), source: "default" };
}

/**
 * Resolve the gateway configuration (`docs/ARCHITECTURE.md` section 5).
 * `baseUrl` and `apiKey` each take the first valid value from: plugin
 * settings → process environment → `~/.config/bb/omniroute-runtime.env`
 * (owner-only, checked with `lstat`) → `~/.codex/config.toml` (base URL only).
 * The other values come from plugin settings or their defaults.
 */
export async function resolveGatewayConfig(
  settings: GatewaySettings,
  options: ResolveOptions = {},
): Promise<ResolvedGatewayConfig> {
  const env = options.env ?? process.env;
  const homeDir = options.homeDir ?? os.homedir();
  const uid = currentUid(options.expectedUid);
  const errors: string[] = [];
  const warnings: string[] = [];

  let baseUrl: { value: string; source: ValueSource } | null = null;
  let apiKey: { value: string; source: ValueSource } | null = null;

  const settingsBaseUrl = settings.baseUrl?.trim() ?? "";
  if (settingsBaseUrl !== "") {
    const parsed = baseUrlSchema.safeParse(settingsBaseUrl);
    if (parsed.success) baseUrl = { value: parsed.data, source: "settings" };
    else errors.push(`Setting baseUrl is invalid: ${issueText(parsed.error)}`);
  }
  const settingsApiKey = settings.apiKey?.trim() ?? "";
  if (settingsApiKey !== "") {
    const parsed = apiKeySchema.safeParse(settingsApiKey);
    if (parsed.success) apiKey = { value: parsed.data, source: "settings" };
    else errors.push(`Setting apiKey is invalid: ${issueText(parsed.error)}`);
  }

  const fromEnv = envCandidates({ get: (key) => env[key] }, "env");
  baseUrl ??= pickFirstValid(fromEnv.baseUrl, baseUrlSchema, "baseUrl", warnings);
  apiKey ??= pickFirstValid(fromEnv.apiKey, apiKeySchema, "apiKey", warnings);

  if (baseUrl === null || apiKey === null) {
    const file = await readLocalFile(path.join(homeDir, ".config", "bb", "omniroute-runtime.env"), {
      ownerOnly: true,
      expectedUid: uid,
    });
    if (file.ok) {
      const fromFile = envCandidates(parseDotenv(file.content), RUNTIME_ENV_FILE);
      baseUrl ??= pickFirstValid(fromFile.baseUrl, baseUrlSchema, "baseUrl", warnings);
      apiKey ??= pickFirstValid(fromFile.apiKey, apiKeySchema, "apiKey", warnings);
    } else if (!file.missing) {
      warnings.push(`Ignored ${RUNTIME_ENV_FILE}: it ${file.reason}`);
    }
  }

  if (baseUrl === null) {
    const file = await readLocalFile(path.join(homeDir, ".codex", "config.toml"), {
      ownerOnly: false,
      expectedUid: uid,
    });
    if (file.ok) {
      const found = parseCodexBaseUrl(file.content);
      if (found !== null) {
        baseUrl = pickFirstValid(
          [
            {
              value: found.baseUrl,
              source: `${CODEX_CONFIG_FILE} model_providers.${found.provider}.base_url`,
            },
          ],
          baseUrlSchema,
          "baseUrl",
          warnings,
        );
      }
    } else if (!file.missing) {
      warnings.push(`Ignored ${CODEX_CONFIG_FILE}: it ${file.reason}`);
    }
  }

  const voiceModel = resolveSetting(settings.voiceModel, DEFAULT_VOICE_MODEL, voiceModelSchema, "voiceModel", errors);
  const textModels = resolveSetting(settings.textModels, DEFAULT_TEXT_MODELS, textModelsSchema, "textModels", errors);
  const textWireApi = resolveSetting(
    settings.textWireApi,
    DEFAULT_TEXT_WIRE_API,
    textWireApiSchema,
    "textWireApi",
    errors,
  );
  const maxConcurrency = resolveSetting(
    settings.maxConcurrency,
    DEFAULT_MAX_CONCURRENCY,
    maxConcurrencySchema,
    "maxConcurrency",
    errors,
  );

  return {
    baseUrl: baseUrl?.value ?? null,
    apiKey: apiKey?.value ?? null,
    voiceModel: voiceModel.value,
    textModels: textModels.value,
    textWireApi: textWireApi.value,
    maxConcurrency: maxConcurrency.value,
    sources: {
      baseUrl: baseUrl?.source ?? "none",
      apiKey: apiKey?.source ?? "none",
      voiceModel: voiceModel.source,
      textModels: textModels.source,
      textWireApi: textWireApi.source,
      maxConcurrency: maxConcurrency.source,
    },
    errors,
    warnings,
  };
}

/** Why the service cannot run with this configuration, or `null` when it can. */
export function configProblem(config: ResolvedGatewayConfig): string | null {
  if (config.errors.length > 0) return config.errors.join(" ");
  const missing: string[] = [];
  if (config.baseUrl === null) missing.push("base URL");
  if (config.apiKey === null) missing.push("API key");
  if (missing.length === 0) return null;
  return (
    `AI Gateway Services has no gateway ${missing.join(" or ")}. ` +
    "Set baseUrl and apiKey in Settings → Installed plugins → AI Gateway Services, " +
    "or provide AI_GATEWAY_BASE_URL and AI_GATEWAY_API_KEY to the BB server."
  );
}

/** A secret-free view of the configuration for status output. */
export function describeConfig(config: ResolvedGatewayConfig) {
  return {
    baseUrl: { value: config.baseUrl, source: config.sources.baseUrl },
    apiKey: { configured: config.apiKey !== null, source: config.sources.apiKey },
    voiceModel: { value: config.voiceModel, source: config.sources.voiceModel },
    textModels: { value: config.textModels, source: config.sources.textModels },
    textWireApi: { value: config.textWireApi, source: config.sources.textWireApi },
    maxConcurrency: { value: config.maxConcurrency, source: config.sources.maxConcurrency },
  };
}
