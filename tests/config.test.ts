import { chmod, mkdir, mkdtemp, rm, symlink, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";

import { afterEach, beforeEach, describe, expect, it } from "vitest";

import {
  configProblem,
  deriveBaseUrl,
  describeConfig,
  normalizeBaseUrl,
  parseCodexBaseUrl,
  parseDotenv,
  resolveGatewayConfig,
} from "../src/config.js";

let home: string;

beforeEach(async () => {
  home = await mkdtemp(path.join(os.tmpdir(), "ai-gateway-services-config-"));
});

afterEach(async () => {
  await rm(home, { recursive: true, force: true });
});

async function writeRuntimeEnv(content: string, mode = 0o600): Promise<string> {
  const dir = path.join(home, ".config", "bb");
  await mkdir(dir, { recursive: true });
  const file = path.join(dir, "omniroute-runtime.env");
  await writeFile(file, content);
  await chmod(file, mode);
  return file;
}

async function writeCodexConfig(content: string, mode = 0o644): Promise<string> {
  const dir = path.join(home, ".codex");
  await mkdir(dir, { recursive: true });
  const file = path.join(dir, "config.toml");
  await writeFile(file, content);
  await chmod(file, mode);
  return file;
}

describe("normalizeBaseUrl", () => {
  it("adds /v1 to a bare origin and strips trailing slashes", () => {
    expect(normalizeBaseUrl("https://gateway.example.com")).toBe("https://gateway.example.com/v1");
    expect(normalizeBaseUrl("https://gateway.example.com/v1/")).toBe("https://gateway.example.com/v1");
    expect(normalizeBaseUrl(" https://gateway.example.com/api/v1 ")).toBe("https://gateway.example.com/api/v1");
  });

  it("rejects other schemes, credentials, query and fragment", () => {
    expect(normalizeBaseUrl("ftp://gateway.example.com")).toBeNull();
    expect(normalizeBaseUrl("https://user:pass@gateway.example.com/v1")).toBeNull();
    expect(normalizeBaseUrl("https://gateway.example.com/v1?x=1")).toBeNull();
    expect(normalizeBaseUrl("https://gateway.example.com/v1#x")).toBeNull();
    expect(normalizeBaseUrl("not a url")).toBeNull();
  });

  it("derives the OpenAI root from vendor-specific URLs", () => {
    expect(deriveBaseUrl("https://gateway.example.com/v1beta")).toBe("https://gateway.example.com/v1");
    expect(deriveBaseUrl("https://gateway.example.com")).toBe("https://gateway.example.com/v1");
    expect(deriveBaseUrl("https://gateway.example.com/v1")).toBe("https://gateway.example.com/v1");
  });
});

describe("parsers", () => {
  it("parses dotenv lines with export, quotes and comments", () => {
    const values = parseDotenv(
      [
        "# comment",
        "export OMNIROUTE_API_KEY='sk-quoted'",
        'OMNIROUTE_BASE_URL="https://gateway.example.com/v1" # trailing',
        "PLAIN=value # comment",
        "not a line",
      ].join("\n"),
    );
    expect(values.get("OMNIROUTE_API_KEY")).toBe("sk-quoted");
    expect(values.get("OMNIROUTE_BASE_URL")).toBe("https://gateway.example.com/v1");
    expect(values.get("PLAIN")).toBe("value");
  });

  it("reads only model_providers.omniroute.base_url from Codex config.toml", () => {
    expect(
      parseCodexBaseUrl(
        [
          'model = "gpt-5"',
          'model_provider = "team"',
          "",
          "[model_providers.omniroute]",
          'base_url = "https://gateway.example.com/v1" # comment',
          "",
          '[model_providers."team"]',
          "base_url = 'https://other.example.com/v1'",
        ].join("\n"),
      ),
    ).toEqual({ ok: true, baseUrl: "https://gateway.example.com/v1" });
    expect(parseCodexBaseUrl('model_provider = "team"\n[model_providers.team]\nbase_url = "https://other.example.com/v1"\n')).toEqual({
      ok: false,
      reason: "absent",
    });
    expect(parseCodexBaseUrl('model = "gpt-5"\n')).toEqual({ ok: false, reason: "absent" });
  });

  it("does not treat headers or assignments inside multiline strings as config", () => {
    const content = [
      'notes = """',
      "[model_providers.omniroute]",
      'base_url = "https://injected.example.com/v1"',
      '"""',
      "literal = '''",
      "[model_providers.omniroute]",
      "base_url = 'https://injected2.example.com/v1'",
      "'''",
    ].join("\n");
    expect(parseCodexBaseUrl(content)).toEqual({ ok: false, reason: "absent" });
    expect(
      parseCodexBaseUrl(`${content}\n[model_providers.omniroute]\nbase_url = "https://gateway.example.com/v1"\n`),
    ).toEqual({ ok: true, baseUrl: "https://gateway.example.com/v1" });
  });

  it("rejects invalid TOML and a non-string base_url", () => {
    expect(parseCodexBaseUrl("[model_providers.omniroute\nbase_url = ")).toMatchObject({ ok: false, reason: "invalid" });
    expect(parseCodexBaseUrl("[model_providers.omniroute]\nbase_url = 42\n")).toMatchObject({
      ok: false,
      reason: "invalid",
    });
  });
});

describe("resolveGatewayConfig", () => {
  it("uses defaults and reports nothing configured", async () => {
    const config = await resolveGatewayConfig({}, { env: {}, homeDir: home });
    expect(config.baseUrl).toBeNull();
    expect(config.apiKey).toBeNull();
    expect(config.textModels).toEqual(["codex/gpt-6-luna", "codex/gpt-5.6-luna"]);
    expect(config.voiceModel).toBe("codex/transcribe");
    expect(config.textWireApi).toBe("auto");
    expect(config.maxConcurrency).toBe(2);
    expect(config.sources).toMatchObject({ baseUrl: "none", apiKey: "none", textModels: "default" });
    expect(config.credentialSource).toBe("none");
    expect(configProblem(config)).toContain("no gateway base URL and API key");
  });

  it("prefers plugin settings over environment and files", async () => {
    await writeRuntimeEnv("OMNIROUTE_API_KEY=sk-file\nOMNIROUTE_BASE_URL=https://file.example.com/v1\n");
    const config = await resolveGatewayConfig(
      {
        baseUrl: "https://settings.example.com/v1",
        apiKey: "sk-settings",
        textModels: "a/one, b/two, a/one",
        textWireApi: "chat-completions",
        maxConcurrency: "1",
      },
      {
        env: { AI_GATEWAY_API_KEY: "sk-env", AI_GATEWAY_BASE_URL: "https://env.example.com/v1" },
        homeDir: home,
      },
    );
    expect(config.baseUrl).toBe("https://settings.example.com/v1");
    expect(config.apiKey).toBe("sk-settings");
    expect(config.textModels).toEqual(["a/one", "b/two"]);
    expect(config.textWireApi).toBe("chat-completions");
    expect(config.maxConcurrency).toBe(1);
    expect(config.sources).toMatchObject({
      baseUrl: "settings",
      apiKey: "settings",
      textModels: "settings",
      textWireApi: "settings",
      maxConcurrency: "settings",
    });
    expect(configProblem(config)).toBeNull();
  });

  it("prefers the AI_GATEWAY_* pair over the OMNIROUTE_* pair", async () => {
    await writeRuntimeEnv("OMNIROUTE_API_KEY=sk-file\nOMNIROUTE_BASE_URL=https://file.example.com/v1\n");
    const config = await resolveGatewayConfig(
      {},
      {
        env: {
          OMNIROUTE_API_KEY: "sk-omniroute",
          OMNIROUTE_BASE_URL: "https://omniroute.example.com",
          AI_GATEWAY_API_KEY: "sk-gateway",
          AI_GATEWAY_BASE_URL: "https://gateway.example.com",
        },
        homeDir: home,
      },
    );
    expect(config.credentialSource).toBe("env");
    expect(config.apiKey).toBe("sk-gateway");
    expect(config.baseUrl).toBe("https://gateway.example.com/v1");
    expect(config.sources).toMatchObject({ apiKey: "env AI_GATEWAY_API_KEY", baseUrl: "env AI_GATEWAY_BASE_URL" });
    expect(config.warnings).toEqual([]);
  });

  it("never pairs a key with a URL of the other prefix when its own prefix is half set", async () => {
    const config = await resolveGatewayConfig(
      {},
      {
        env: {
          OMNIROUTE_API_KEY: "sk-production",
          OMNIROUTE_BASE_URL: "https://production.example.com/v1",
          AI_GATEWAY_BASE_URL: "https://staging.example.com/v1",
        },
        homeDir: home,
      },
    );
    expect(config.baseUrl).toBe("https://production.example.com/v1");
    expect(config.apiKey).toBe("sk-production");
    expect(config.warnings).toEqual([
      "Ignored env AI_GATEWAY_BASE_URL: AI_GATEWAY_API_KEY is not set next to it; using the OMNIROUTE_* pair",
    ]);
  });

  it("reports an ambiguous source when a key without its own URL could go to several origins", async () => {
    const config = await resolveGatewayConfig(
      {},
      {
        env: {
          OMNIROUTE_API_KEY: "sk-production",
          AI_GATEWAY_BASE_URL: "https://staging.example.com/v1",
          ANTHROPIC_BASE_URL: "https://production.example.com",
        },
        homeDir: home,
      },
    );
    expect(config.baseUrl).toBeNull();
    expect(config.apiKey).toBeNull();
    expect(configProblem(config)).toContain("Ambiguous gateway in the environment: OMNIROUTE_API_KEY is set without OMNIROUTE_BASE_URL");
    expect(configProblem(config)).not.toContain("sk-production");
  });

  it("pairs a key with the single gateway origin its source names", async () => {
    const config = await resolveGatewayConfig(
      {},
      {
        env: {
          OMNIROUTE_API_KEY: "sk-env",
          GOOGLE_GEMINI_BASE_URL: "https://gateway.example.com/v1beta",
          ANTHROPIC_BASE_URL: "https://gateway.example.com",
        },
        homeDir: home,
      },
    );
    expect(config.baseUrl).toBe("https://gateway.example.com/v1");
    expect(config.sources.baseUrl).toBe("env GOOGLE_GEMINI_BASE_URL (+/v1)");
  });

  it("warns about a dedicated gateway variable that is set alone, but not about vendor URLs", async () => {
    const config = await resolveGatewayConfig(
      {},
      { env: { AI_GATEWAY_BASE_URL: "https://gateway.example.com/v1", ANTHROPIC_BASE_URL: "https://vendor.example.com" }, homeDir: home },
    );
    expect(config.baseUrl).toBeNull();
    expect(config.warnings).toEqual(["Ignored env AI_GATEWAY_BASE_URL: AI_GATEWAY_API_KEY is not set next to it"]);

    const vendorOnly = await resolveGatewayConfig({}, { env: { ANTHROPIC_BASE_URL: "https://vendor.example.com" }, homeDir: home });
    expect(vendorOnly.warnings).toEqual([]);
  });

  it("derives the base URL from GOOGLE_GEMINI_BASE_URL", async () => {
    const config = await resolveGatewayConfig(
      {},
      { env: { GOOGLE_GEMINI_BASE_URL: "https://gateway.example.com/v1beta", OMNIROUTE_API_KEY: "sk-env" }, homeDir: home },
    );
    expect(config.baseUrl).toBe("https://gateway.example.com/v1");
    expect(config.sources.baseUrl).toBe("env GOOGLE_GEMINI_BASE_URL (+/v1)");
  });

  it("reads the 0600 runtime env file when settings and environment are empty", async () => {
    await writeRuntimeEnv("export OMNIROUTE_API_KEY=sk-file\nOMNIROUTE_BASE_URL=https://file.example.com\n");
    const config = await resolveGatewayConfig({}, { env: {}, homeDir: home });
    expect(config.apiKey).toBe("sk-file");
    expect(config.baseUrl).toBe("https://file.example.com/v1");
    expect(config.sources.apiKey).toBe("~/.config/bb/omniroute-runtime.env OMNIROUTE_API_KEY");
    expect(config.warnings).toEqual([]);
  });

  it("rejects a runtime env file with mode 0644", async () => {
    await writeRuntimeEnv("OMNIROUTE_API_KEY=sk-file\n", 0o644);
    const config = await resolveGatewayConfig({}, { env: {}, homeDir: home });
    expect(config.apiKey).toBeNull();
    expect(config.warnings.join("\n")).toContain("has mode 0644");
    // The reason reaches the error BB shows for a failed task, not only `status`.
    expect(configProblem(config)).toBe(
      "AI Gateway Services has no gateway base URL and API key. " +
        "Ignored ~/.config/bb/omniroute-runtime.env: it has mode 0644; run chmod 600 on it. " +
        "Set baseUrl and apiKey in Settings → Installed plugins → AI Gateway Services, " +
        "or provide AI_GATEWAY_BASE_URL and AI_GATEWAY_API_KEY to the BB server.",
    );
  });

  it("rejects a runtime env file that is a symlink, even to a 0600 file", async () => {
    const target = path.join(home, "real.env");
    await writeFile(target, "OMNIROUTE_API_KEY=sk-file\n");
    await chmod(target, 0o600);
    await mkdir(path.join(home, ".config", "bb"), { recursive: true });
    await symlink(target, path.join(home, ".config", "bb", "omniroute-runtime.env"));
    const config = await resolveGatewayConfig({}, { env: {}, homeDir: home });
    expect(config.apiKey).toBeNull();
    expect(config.warnings.join("\n")).toContain("is a symlink");
    expect(configProblem(config)).toContain("Ignored ~/.config/bb/omniroute-runtime.env: it is a symlink.");
  });

  it("rejects a runtime env file owned by another user", async () => {
    await writeRuntimeEnv("OMNIROUTE_API_KEY=sk-file\n");
    const uid = typeof process.getuid === "function" ? process.getuid() : 0;
    const config = await resolveGatewayConfig({}, { env: {}, homeDir: home, expectedUid: uid + 1 });
    expect(config.apiKey).toBeNull();
    expect(config.warnings.join("\n")).toContain("is not owned by the current user");
  });

  it("rejects a runtime env file that is a directory", async () => {
    await mkdir(path.join(home, ".config", "bb", "omniroute-runtime.env"), { recursive: true });
    const config = await resolveGatewayConfig({}, { env: {}, homeDir: home });
    expect(config.warnings.join("\n")).toContain("is not a regular file");
  });

  it("completes an environment key with the Codex config.toml URL when no URL variable is set", async () => {
    await writeCodexConfig('[model_providers.omniroute]\nbase_url = "https://codex.example.com/v1"\n');
    const config = await resolveGatewayConfig({}, { env: { OMNIROUTE_API_KEY: "sk-env" }, homeDir: home });
    expect(config.credentialSource).toBe("env");
    expect(config.baseUrl).toBe("https://codex.example.com/v1");
    expect(config.sources.baseUrl).toBe("~/.codex/config.toml model_providers.omniroute.base_url");

    const withEnv = await resolveGatewayConfig(
      {},
      { env: { OMNIROUTE_BASE_URL: "https://env.example.com/v1", OMNIROUTE_API_KEY: "sk-env" }, homeDir: home },
    );
    expect(withEnv.baseUrl).toBe("https://env.example.com/v1");

    const urlOnly = await resolveGatewayConfig({}, { env: {}, homeDir: home });
    expect(urlOnly.baseUrl).toBeNull();
    expect(urlOnly.credentialSource).toBe("none");
  });

  it("does not complete an invalid URL variable with the Codex URL", async () => {
    await writeCodexConfig('[model_providers.omniroute]\nbase_url = "https://codex.example.com/v1"\n');
    const config = await resolveGatewayConfig(
      {},
      { env: { AI_GATEWAY_BASE_URL: "ftp://bad", AI_GATEWAY_API_KEY: "sk-env" }, homeDir: home },
    );
    expect(config.baseUrl).toBeNull();
    expect(config.apiKey).toBeNull();
    expect(config.warnings.join("\n")).toContain("Ignored the environment: its base URL is invalid");
  });

  it("never falls back to the Codex URL when the source supplies only unusable URLs", async () => {
    await writeCodexConfig('[model_providers.omniroute]\nbase_url = "https://codex.example.com/v1"\n');
    const config = await resolveGatewayConfig(
      {},
      { env: { OMNIROUTE_API_KEY: "sk-env", ANTHROPIC_BASE_URL: "gateway.example.com" }, homeDir: home },
    );
    expect(config.baseUrl).toBeNull();
    expect(config.apiKey).toBeNull();
    expect(config.warnings).toContain(
      "Ignored the environment: it has OMNIROUTE_API_KEY, but none of its URL variables (ANTHROPIC_BASE_URL) is a valid URL",
    );
  });

  it("ignores a world-writable or symlinked Codex config.toml", async () => {
    await writeCodexConfig('[model_providers.omniroute]\nbase_url = "https://codex.example.com/v1"\n', 0o666);
    const env = { OMNIROUTE_API_KEY: "sk-env" };
    const writable = await resolveGatewayConfig({}, { env, homeDir: home });
    expect(writable.baseUrl).toBeNull();
    expect(writable.warnings.join("\n")).toContain("group- or world-writable");

    const real = path.join(home, "config.toml");
    await writeFile(real, '[model_providers.omniroute]\nbase_url = "https://codex.example.com/v1"\n');
    await rm(path.join(home, ".codex", "config.toml"));
    await symlink(real, path.join(home, ".codex", "config.toml"));
    const linked = await resolveGatewayConfig({}, { env, homeDir: home });
    expect(linked.baseUrl).toBeNull();
    expect(linked.warnings.join("\n")).toContain("is a symlink");
  });

  it("skips invalid environment values with a warning but reports invalid settings as errors", async () => {
    const config = await resolveGatewayConfig(
      { textModels: "a b", textWireApi: "graphql" },
      {
        env: { AI_GATEWAY_BASE_URL: "ftp://bad", OMNIROUTE_BASE_URL: "https://gateway.example.com/v1", OMNIROUTE_API_KEY: "sk-ok" },
        homeDir: home,
      },
    );
    expect(config.baseUrl).toBe("https://gateway.example.com/v1");
    expect(config.warnings.join("\n")).toContain("Ignored env AI_GATEWAY_BASE_URL: must be an http(s) URL");
    expect(config.errors.join("\n")).toContain("Setting textModels is invalid");
    expect(config.errors.join("\n")).toContain("Setting textWireApi is invalid");
    expect(configProblem(config)).toContain("Setting textModels is invalid");
  });

  it("never combines a settings URL with a key from another source", async () => {
    await writeRuntimeEnv("OMNIROUTE_API_KEY=sk-file\nOMNIROUTE_BASE_URL=https://prod.example.com/v1\n");
    const config = await resolveGatewayConfig(
      { baseUrl: "https://staging.example.com/v1" },
      { env: { AI_GATEWAY_API_KEY: "sk-prod", AI_GATEWAY_BASE_URL: "https://prod.example.com/v1" }, homeDir: home },
    );
    expect(config.baseUrl).toBeNull();
    expect(config.apiKey).toBeNull();
    expect(config.credentialSource).toBe("none");
    expect(configProblem(config)).toContain("Setting apiKey is empty");

    const keyOnly = await resolveGatewayConfig(
      { apiKey: "sk-settings" },
      { env: { AI_GATEWAY_BASE_URL: "https://prod.example.com/v1" }, homeDir: home },
    );
    expect(keyOnly.baseUrl).toBeNull();
    expect(configProblem(keyOnly)).toContain("Setting baseUrl is empty");
  });

  it("skips an environment key without a URL instead of pairing it with the file URL", async () => {
    await writeRuntimeEnv("OMNIROUTE_API_KEY=sk-file\nOMNIROUTE_BASE_URL=https://file.example.com/v1\n");
    const config = await resolveGatewayConfig({}, { env: { AI_GATEWAY_API_KEY: "sk-env" }, homeDir: home });
    expect(config.credentialSource).toBe("runtime-env-file");
    expect(config.apiKey).toBe("sk-file");
    expect(config.baseUrl).toBe("https://file.example.com/v1");
    expect(config.warnings.join("\n")).toContain("Ignored the environment: it has AI_GATEWAY_API_KEY but no base URL");
  });

  it("skips a runtime env file with a key but no URL", async () => {
    await writeRuntimeEnv("OMNIROUTE_API_KEY=sk-file\n");
    const config = await resolveGatewayConfig({}, { env: { OMNIROUTE_BASE_URL: "https://env.example.com/v1" }, homeDir: home });
    expect(config.baseUrl).toBeNull();
    expect(config.apiKey).toBeNull();
    expect(config.warnings.join("\n")).toContain("Ignored ~/.config/bb/omniroute-runtime.env: it has OMNIROUTE_API_KEY but no base URL");
  });

  it("never exposes the key in the described configuration", async () => {
    const config = await resolveGatewayConfig(
      { baseUrl: "https://gateway.example.com/v1", apiKey: "sk-very-secret-value" },
      { env: {}, homeDir: home },
    );
    const described = JSON.stringify(describeConfig(config));
    expect(described).not.toContain("sk-very-secret-value");
    expect(describeConfig(config).apiKey).toEqual({ configured: true, source: "settings" });
  });
});
