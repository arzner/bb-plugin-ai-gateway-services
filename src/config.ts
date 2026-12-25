import { constants as fsConstants, type Stats } from "node:fs";
import { lstat, open, type FileHandle } from "node:fs/promises";
import os from "node:os";
import path from "node:path";

import { parse as parseToml } from "toml";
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
/**
 * Dedicated gateway variable prefixes, in priority order: `<PREFIX>_BASE_URL`
 * and `<PREFIX>_API_KEY` form a pair.
 */
const GATEWAY_ENV_PREFIXES = ["AI_GATEWAY", "OMNIROUTE"] as const;
/** Ambient vendor URLs of other tools; the OpenAI root is derived (+ `/v1`). */
const VENDOR_BASE_URL_ENV_KEYS = ["GOOGLE_GEMINI_BASE_URL", "ANTHROPIC_BASE_URL"] as const;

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
  /** Operating system; defaults to `process.platform`. On `win32` the local files are never used. */
  platform?: NodeJS.Platform;
}

/** The source that supplied the base URL and key pair. */
export type CredentialSource = "settings" | "env" | "runtime-env-file" | "none";

/** Where a resolved value came from. Never contains the value itself. */
export type ValueSource = string;

export interface ResolvedGatewayConfig {
  baseUrl: string | null;
  apiKey: string | null;
  voiceModel: string;
  textModels: string[];
  textWireApi: TextWireApi;
  maxConcurrency: 1 | 2;
  /**
   * Where the base URL and key pair came from. Both always come from the same
   * source, so a key is never sent to a URL from another source.
   */
  credentialSource: CredentialSource;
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
  /** Operating system; defaults to `process.platform`. On `win32` nothing is ever opened. */
  platform?: NodeJS.Platform;
}

/**
 * Windows has no POSIX modes or owners: libuv reports `0666` (`0444` for a
 * read-only file) whatever the file's ACL says, so no check of `statProblem`
 * could prove that a file is private.
 */
const WINDOWS_FILE_PROBLEM = "cannot be checked on Windows, where file modes do not show who has access";

/** Owner, mode and size rules shared by the `lstat` and the `fstat` check. */
function statProblem(stat: Stats, policy: LocalFilePolicy): string | null {
  if (stat.isSymbolicLink()) return "is a symlink";
  if (!stat.isFile()) return "is not a regular file";
  if (policy.expectedUid !== null && stat.uid !== policy.expectedUid) {
    return "is not owned by the current user";
  }
  const mode = stat.mode & 0o777;
  const octal = mode.toString(8).padStart(4, "0");
  if (policy.ownerOnly && (mode & 0o077) !== 0) return `has mode ${octal}; run chmod 600 on it`;
  if (!policy.ownerOnly && (mode & 0o022) !== 0) return `has mode ${octal} and is group- or world-writable`;
  if (stat.size > MAX_LOCAL_FILE_BYTES) return "is larger than 64 KiB";
  return null;
}

/**
 * Read a small local file that passes `lstat` checks: a regular file (never a
 * symlink), owned by the expected UID, and either owner-only (`0600`/`0400`)
 * or at least not group/world-writable. The file is opened with `O_NOFOLLOW`
 * and the open descriptor must be the same file and pass the same owner, mode
 * and size checks (`fstat`), so a swap or `chmod` in between is caught. The
 * read stops at the size limit even if the file grows.
 *
 * On Windows none of this can be checked, so whatever exists is rejected
 * without being opened: a regular file or a symlink because of that, anything
 * else for what it is.
 */
export async function readLocalFile(filePath: string, policy: LocalFilePolicy): Promise<LocalFileResult> {
  const reject = (reason: string): LocalFileResult => ({ ok: false, missing: false, reason });
  let before: Stats;
  try {
    before = await lstat(filePath);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return { ok: false, missing: true };
    return reject("cannot be inspected");
  }
  if ((policy.platform ?? process.platform) === "win32") {
    return reject(before.isFile() || before.isSymbolicLink() ? WINDOWS_FILE_PROBLEM : "is not a regular file");
  }
  const problem = statProblem(before, policy);
  if (problem !== null) return reject(problem);

  let handle: FileHandle;
  try {
    handle = await open(
      filePath,
      fsConstants.O_RDONLY | (fsConstants.O_NOFOLLOW ?? 0) | (fsConstants.O_NONBLOCK ?? 0),
    );
  } catch {
    return reject("cannot be opened");
  }
  try {
    const opened = await handle.stat();
    if (opened.ino !== before.ino || opened.dev !== before.dev) return reject("changed while it was being read");
    const openedProblem = statProblem(opened, policy);
    if (openedProblem !== null) return reject(openedProblem);

    const buffer = Buffer.alloc(MAX_LOCAL_FILE_BYTES + 1);
    let length = 0;
    while (length < buffer.length) {
      const { bytesRead } = await handle.read(buffer, length, buffer.length - length, length);
      if (bytesRead === 0) break;
      length += bytesRead;
    }
    if (length > MAX_LOCAL_FILE_BYTES) return reject("is larger than 64 KiB");
    let content: string;
    try {
      content = new TextDecoder("utf-8", { fatal: true }).decode(buffer.subarray(0, length));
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

/** The gateway provider whose `base_url` is read from Codex `config.toml`. */
export const CODEX_GATEWAY_PROVIDER = "omniroute";

const codexConfigSchema = z.looseObject({
  model_providers: z
    .record(z.string(), z.unknown())
    .optional(),
});
const codexProviderSchema = z.looseObject({ base_url: z.string() });

export type CodexBaseUrlResult =
  | { ok: true; baseUrl: string }
  | { ok: false; reason: "absent" }
  | { ok: false; reason: "invalid"; message: string };

/**
 * Read `model_providers.omniroute.base_url` from a Codex `config.toml` with a
 * full TOML parser. Only the documented gateway provider is used, never the
 * URL of another (possibly unrelated) provider.
 */
export function parseCodexBaseUrl(content: string): CodexBaseUrlResult {
  let document: unknown;
  try {
    document = parseToml(content);
  } catch {
    return { ok: false, reason: "invalid", message: "is not valid TOML" };
  }
  const config = codexConfigSchema.safeParse(document);
  if (!config.success) return { ok: false, reason: "invalid", message: "has an unexpected structure" };
  const providers = config.data.model_providers;
  if (providers === undefined || !Object.hasOwn(providers, CODEX_GATEWAY_PROVIDER)) {
    return { ok: false, reason: "absent" };
  }
  const provider = codexProviderSchema.safeParse(providers[CODEX_GATEWAY_PROVIDER]);
  if (!provider.success) {
    return {
      ok: false,
      reason: "invalid",
      message: `has no string model_providers.${CODEX_GATEWAY_PROVIDER}.base_url`,
    };
  }
  return { ok: true, baseUrl: provider.data.base_url };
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

interface Resolved<T> {
  value: T;
  source: ValueSource;
}

function pickFirstValid<T>(
  candidates: Candidate[],
  schema: z.ZodType<T, string>,
  field: string,
  warnings: string[],
): Resolved<T> | null {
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
): Resolved<T> {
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

interface CredentialPair {
  baseUrl: Resolved<string>;
  apiKey: Resolved<string>;
  source: Exclude<CredentialSource, "none">;
}

/**
 * Resolve the gateway configuration (`docs/ARCHITECTURE.md` section 5).
 *
 * The base URL and API key are resolved as a pair from the first complete
 * source, so a key is only ever sent to the URL that came with it:
 *
 * 1. plugin settings (`baseUrl` and `apiKey`; setting only one is an error);
 * 2. the process environment;
 * 3. `~/.config/bb/omniroute-runtime.env` (owner-only, checked with `lstat`).
 *
 * Inside 2 and 3 a complete same-prefix pair wins (`AI_GATEWAY_*`, then
 * `OMNIROUTE_*`). A key without its own URL may only use the single gateway
 * origin the source names (the other prefix's URL or a vendor URL + `/v1`),
 * or, when it names none, `model_providers.omniroute.base_url` from
 * `~/.codex/config.toml`. Several origins make the source ambiguous, which is
 * a configuration error. Dedicated variables that end up unused produce a
 * warning; ambient vendor URLs do not.
 *
 * On Windows neither local file is ever used (see `readLocalFile`); one that
 * exists and would have been read produces a warning that says what to do.
 *
 * The other values come from plugin settings or their defaults.
 */
export async function resolveGatewayConfig(
  settings: GatewaySettings,
  options: ResolveOptions = {},
): Promise<ResolvedGatewayConfig> {
  const env = options.env ?? process.env;
  const homeDir = options.homeDir ?? os.homedir();
  const uid = currentUid(options.expectedUid);
  const platform = options.platform ?? process.platform;
  const errors: string[] = [];
  const warnings: string[] = [];
  /** `windowsAdvice` says what to do instead with a file that is only ignored because this is Windows. */
  const warnIgnoredFile = (file: string, reason: string, windowsAdvice: string) => {
    warnings.push(`Ignored ${file}: it ${reason}${reason === WINDOWS_FILE_PROBLEM ? `; ${windowsAdvice}` : ""}`);
  };

  let codexBaseUrl: Resolved<string> | null | undefined;
  const readCodexBaseUrl = async (keyPrefix: string): Promise<Resolved<string> | null> => {
    if (codexBaseUrl !== undefined) return codexBaseUrl;
    codexBaseUrl = null;
    const file = await readLocalFile(path.join(homeDir, ".codex", "config.toml"), {
      ownerOnly: false,
      expectedUid: uid,
      platform,
    });
    if (!file.ok) {
      if (!file.missing) warnIgnoredFile(CODEX_CONFIG_FILE, file.reason, `set ${keyPrefix}_BASE_URL next to ${keyPrefix}_API_KEY`);
      return codexBaseUrl;
    }
    const found = parseCodexBaseUrl(file.content);
    if (found.ok) {
      codexBaseUrl = pickFirstValid(
        [{ value: found.baseUrl, source: `${CODEX_CONFIG_FILE} model_providers.${CODEX_GATEWAY_PROVIDER}.base_url` }],
        baseUrlSchema,
        "baseUrl",
        warnings,
      );
    } else if (found.reason === "invalid") {
      warnings.push(`Ignored ${CODEX_CONFIG_FILE}: it ${found.message}`);
    }
    return codexBaseUrl;
  };

  /**
   * Find the credential pair inside one source (environment or runtime env
   * file); see `docs/ARCHITECTURE.md` section 5 for the rules.
   */
  const pairFrom = async (
    values: { get(key: string): string | undefined },
    origin: string,
    source: CredentialPair["source"],
    label: string,
  ): Promise<CredentialPair | "ambiguous" | null> => {
    const read = <T>(key: string, schema: z.ZodType<T, string>): Resolved<T> | "invalid" | null => {
      const raw = values.get(key)?.trim();
      if (!raw) return null;
      const parsed = schema.safeParse(raw);
      if (parsed.success) return { value: parsed.data, source: `${origin} ${key}` };
      warnings.push(`Ignored ${origin} ${key}: ${issueText(parsed.error)}`);
      return "invalid";
    };
    const valid = <T>(value: Resolved<T> | "invalid" | null): value is Resolved<T> =>
      value !== null && value !== "invalid";

    const dedicated = GATEWAY_ENV_PREFIXES.map((prefix) => ({
      prefix,
      baseUrl: read(`${prefix}_BASE_URL`, baseUrlSchema),
      apiKey: read(`${prefix}_API_KEY`, apiKeySchema),
    }));
    const warnUnused = (chosen: string | null) => {
      for (const entry of dedicated) {
        if (entry.prefix === chosen) continue;
        const hasUrl = entry.baseUrl !== null;
        const hasKey = entry.apiKey !== null;
        if (hasUrl !== hasKey) {
          const [set, missing] = hasUrl ? ["BASE_URL", "API_KEY"] : ["API_KEY", "BASE_URL"];
          warnings.push(
            `Ignored ${origin} ${entry.prefix}_${set}: ${entry.prefix}_${missing} is not set next to it` +
              (chosen === null ? "" : `; using the ${chosen}_* pair`),
          );
        }
      }
    };

    // 1. A complete same-prefix pair, AI_GATEWAY_* before OMNIROUTE_*.
    for (const entry of dedicated) {
      if (valid(entry.baseUrl) && valid(entry.apiKey)) {
        warnUnused(entry.prefix);
        return { baseUrl: entry.baseUrl, apiKey: entry.apiKey, source };
      }
    }

    // 2. A key without a URL of its own prefix: it may only go to the one
    //    gateway this source points at.
    const keyed = dedicated.find((entry) => valid(entry.apiKey));
    if (keyed === undefined || !valid(keyed.apiKey)) {
      warnUnused(null);
      return null;
    }
    if (dedicated.some((entry) => entry.baseUrl === "invalid")) {
      warnings.push(`Ignored ${label}: its base URL is invalid`);
      return null;
    }
    const urls: Resolved<string>[] = dedicated
      .map((entry) => entry.baseUrl)
      .filter((value): value is Resolved<string> => valid(value));
    /** Every URL variable this source supplies, usable or not. */
    const supplied = dedicated.filter((entry) => entry.baseUrl !== null).map((entry) => `${entry.prefix}_BASE_URL`);
    for (const key of VENDOR_BASE_URL_ENV_KEYS) {
      const raw = values.get(key)?.trim();
      if (!raw) continue;
      supplied.push(key);
      const derived = deriveBaseUrl(raw);
      if (derived !== null) urls.push({ value: derived, source: `${origin} ${key} (+/v1)` });
    }
    // The source names a destination; if none of it is usable, never fall back
    // to the Codex URL, which may point elsewhere.
    if (supplied.length > 0 && urls.length === 0) {
      warnings.push(
        `Ignored ${label}: it has ${keyed.prefix}_API_KEY, but none of its URL variables (${supplied.join(", ")}) is a valid URL`,
      );
      return null;
    }
    const origins = new Set(urls.map((url) => new URL(url.value).origin));
    if (origins.size > 1) {
      errors.push(
        `Ambiguous gateway in ${label}: ${keyed.prefix}_API_KEY is set without ${keyed.prefix}_BASE_URL, and the gateway URLs point at ` +
          `different origins (${urls.map((url) => url.source).join(", ")}). Set ${keyed.prefix}_BASE_URL next to the key, ` +
          "or set baseUrl and apiKey in the plugin settings.",
      );
      return "ambiguous";
    }
    // Codex config.toml only completes a source that supplies no URL variable at all.
    const baseUrl = urls[0] ?? (await readCodexBaseUrl(keyed.prefix));
    if (baseUrl === null) {
      warnings.push(`Ignored ${label}: it has ${keyed.prefix}_API_KEY but no base URL`);
      return null;
    }
    return { baseUrl, apiKey: keyed.apiKey, source };
  };

  let pair: CredentialPair | null = null;
  const settingsBaseUrl = settings.baseUrl?.trim() ?? "";
  const settingsApiKey = settings.apiKey?.trim() ?? "";
  if (settingsBaseUrl !== "" || settingsApiKey !== "") {
    // Explicit settings never fall through to, or mix with, other sources.
    if (settingsBaseUrl === "" || settingsApiKey === "") {
      errors.push(
        `Setting ${settingsBaseUrl === "" ? "baseUrl" : "apiKey"} is empty: set both baseUrl and apiKey in the plugin settings, ` +
          `or leave both empty to use the environment${platform === "win32" ? "" : " or local files"}. ` +
          "A key is never combined with a URL from another source.",
      );
    } else {
      const baseUrl = baseUrlSchema.safeParse(settingsBaseUrl);
      const apiKey = apiKeySchema.safeParse(settingsApiKey);
      if (!baseUrl.success) errors.push(`Setting baseUrl is invalid: ${issueText(baseUrl.error)}`);
      if (!apiKey.success) errors.push(`Setting apiKey is invalid: ${issueText(apiKey.error)}`);
      if (baseUrl.success && apiKey.success) {
        pair = {
          baseUrl: { value: baseUrl.data, source: "settings" },
          apiKey: { value: apiKey.data, source: "settings" },
          source: "settings",
        };
      }
    }
  } else {
    const fromEnv = await pairFrom({ get: (key) => env[key] }, "env", "env", "the environment");
    if (fromEnv !== "ambiguous") pair = fromEnv;
    if (fromEnv === null) {
      const file = await readLocalFile(path.join(homeDir, ".config", "bb", "omniroute-runtime.env"), {
        ownerOnly: true,
        expectedUid: uid,
        platform,
      });
      if (file.ok) {
        const fromFile = await pairFrom(parseDotenv(file.content), RUNTIME_ENV_FILE, "runtime-env-file", RUNTIME_ENV_FILE);
        if (fromFile !== "ambiguous") pair = fromFile;
      } else if (!file.missing) {
        warnIgnoredFile(RUNTIME_ENV_FILE, file.reason, "move its URL and key to the plugin settings or the BB server's environment");
      }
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
    baseUrl: pair?.baseUrl.value ?? null,
    apiKey: pair?.apiKey.value ?? null,
    voiceModel: voiceModel.value,
    textModels: textModels.value,
    textWireApi: textWireApi.value,
    maxConcurrency: maxConcurrency.value,
    credentialSource: pair?.source ?? "none",
    sources: {
      baseUrl: pair?.baseUrl.source ?? "none",
      apiKey: pair?.apiKey.source ?? "none",
      voiceModel: voiceModel.source,
      textModels: textModels.source,
      textWireApi: textWireApi.source,
      maxConcurrency: maxConcurrency.source,
    },
    errors,
    warnings,
  };
}

/**
 * Why the service cannot run with this configuration, or `null` when it can.
 * Without credentials the warnings say why a source was skipped (an unsafe
 * runtime env file, a key without a URL), so they join the message that BB
 * shows for a failed task, not only `status`.
 */
export function configProblem(config: ResolvedGatewayConfig): string | null {
  if (config.errors.length > 0) return config.errors.join(" ");
  if (config.baseUrl !== null && config.apiKey !== null) return null;
  const skipped = config.warnings.map((warning) => (/[.!?]$/u.test(warning) ? warning : `${warning}.`));
  return [
    "AI Gateway Services has no gateway base URL and API key.",
    ...skipped,
    "Set baseUrl and apiKey in Settings → Installed plugins → AI Gateway Services, " +
      "or provide AI_GATEWAY_BASE_URL and AI_GATEWAY_API_KEY to the BB server.",
  ].join(" ");
}

/** A secret-free view of the configuration for status output. */
export function describeConfig(config: ResolvedGatewayConfig) {
  return {
    credentialSource: config.credentialSource,
    baseUrl: { value: config.baseUrl, source: config.sources.baseUrl },
    apiKey: { configured: config.apiKey !== null, source: config.sources.apiKey },
    voiceModel: { value: config.voiceModel, source: config.sources.voiceModel },
    textModels: { value: config.textModels, source: config.sources.textModels },
    textWireApi: { value: config.textWireApi, source: config.sources.textWireApi },
    maxConcurrency: { value: config.maxConcurrency, source: config.sources.maxConcurrency },
  };
}
