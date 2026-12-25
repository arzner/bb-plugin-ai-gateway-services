import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";

import { createFakePluginHost } from "@get-bb/plugin-sdk/testing";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import type { FetchLike } from "../src/complete.js";
import { resolveGatewayConfig } from "../src/config.js";
import { createGatewayServicesPlugin, SETTINGS, type GatewayServicesDeps } from "../src/server.js";
import {
  responsesReply,
  sendJson,
  startFakeGateway,
  type FakeGateway,
} from "./helpers/fake-gateway.js";
import { fakeAudio, fakeOmniRoute, fakeRecording, holdRequests, inspectAudio, wavWithWords } from "./helpers/fake-omniroute.js";
import { eventually, track, useFakeTime, useRealTime, watchTimers, whileRunning } from "./helpers/fake-time.js";
import { PROMPT_MS } from "./helpers/perf.js";

const SECRET = "sk-server-test-secret";
let home: string;
let gateway: FakeGateway | undefined;

beforeEach(async () => {
  home = await mkdtemp(path.join(os.tmpdir(), "ai-gateway-services-server-"));
});

afterEach(async () => {
  useRealTime();
  await gateway?.close();
  gateway = undefined;
  await rm(home, { recursive: true, force: true });
});

/**
 * A configuration read that outlasts any test once the plugin has started
 * (the first read, at startup, answers at once): only an abort or a deadline
 * can end a call that waits for it.
 */
function slowResolveFactory(): typeof resolveGatewayConfig {
  let calls = 0;
  return (settings, options) => {
    calls += 1;
    if (calls === 1) return resolveGatewayConfig(settings, options);
    return new Promise((resolve) => setTimeout(() => resolve(resolveGatewayConfig(settings, options)), 30_000).unref());
  };
}

async function load(
  settings: Record<string, string> = {},
  env: NodeJS.ProcessEnv = {},
  deps: Omit<GatewayServicesDeps, "env" | "homeDir"> = {},
) {
  const host = createFakePluginHost({ pluginId: "ai-gateway-services", settings });
  // Budgets no loaded machine can exhaust, unless a test is about the budget.
  await createGatewayServicesPlugin({ env, homeDir: home, textBudgetMs: 300_000, voiceBudgetMs: 600_000, ...deps })(host.bb);
  return host;
}

describe("server plugin", () => {
  it("declares the settings from the specification, with apiKey as a secret", async () => {
    const { harness } = await load();
    const descriptors = harness.inspection.registrations.settingsDescriptors;
    expect(Object.keys(descriptors)).toEqual([
      "baseUrl",
      "apiKey",
      "voiceModel",
      "textModels",
      "textWireApi",
      "maxConcurrency",
    ]);
    expect(descriptors.apiKey).toMatchObject({ type: "string", secret: true });
    expect(SETTINGS.textWireApi.options).toEqual(["auto", "responses", "chat-completions"]);
    await harness.lifecycle.dispose();
  });

  it.each(["linux", "darwin", "win32"] as const)("describes only the credential sources that work on %s in the baseUrl setting", async (platform) => {
    const { harness } = await load({}, {}, { platform });
    const start =
      "OpenAI-compatible API root, e.g. https://gateway.example.com/v1. Set it together with the API key, " +
      "or leave both empty to use AI_GATEWAY_BASE_URL and AI_GATEWAY_API_KEY (or OMNIROUTE_*)";
    // The marketplace screenshot shows the Linux and macOS text.
    const end = platform === "win32" ? "." : " or ~/.config/bb/omniroute-runtime.env.";
    const { baseUrl, ...others } = harness.inspection.registrations.settingsDescriptors;
    expect(baseUrl).toEqual({ ...SETTINGS.baseUrl, description: start + end });
    const { baseUrl: _baseUrl, ...sameEverywhere } = SETTINGS;
    expect(others).toEqual(sameEverywhere);
    await harness.lifecycle.dispose();
  });

  it("registers the ai-gateway service with complete, transcribe and status and the CLI", async () => {
    const { harness } = await load();
    const services = harness.inspection.registrations.aiServiceRegistrations;
    expect(services).toHaveLength(1);
    expect(services[0]).toMatchObject({ id: "ai-gateway", displayName: "AI Gateway" });
    expect(typeof services[0]!.complete).toBe("function");
    expect(typeof services[0]!.status).toBe("function");
    expect(typeof services[0]!.transcribe).toBe("function");
    expect(harness.inspection.registrations.cli?.name).toBe("ai-gateway-services");
    await harness.lifecycle.dispose();
  });

  it("reports needs-configuration and a not-ready status without a gateway", async () => {
    const { harness } = await load();
    expect(harness.inspection.needsConfigurationMessages).toHaveLength(1);
    const status = await harness.inspection.registrations.aiServiceRegistrations[0]!.status!();
    expect(status.ready).toBe(false);
    expect(status).toMatchObject({ message: expect.stringContaining("AI_GATEWAY_BASE_URL") });
    await harness.lifecycle.dispose();
  });

  it("says in the service status, bb's needs-configuration message and the CLI why a local file is ignored on Windows", async () => {
    await mkdir(path.join(home, ".config", "bb"), { recursive: true });
    await writeFile(path.join(home, ".config", "bb", "omniroute-runtime.env"), `AI_GATEWAY_BASE_URL=https://gateway.example.com/v1\nAI_GATEWAY_API_KEY=${SECRET}\n`, { mode: 0o600 });
    const { harness } = await load({}, {}, { platform: "win32" });
    const reason = "Ignored ~/.config/bb/omniroute-runtime.env: it cannot be checked on Windows";
    expect(harness.inspection.needsConfigurationMessages).toEqual([expect.stringContaining(reason)]);
    const status = await harness.inspection.registrations.aiServiceRegistrations[0]!.status!();
    expect(status).toMatchObject({ ready: false, message: expect.stringContaining(reason) });
    const text = await harness.behavior.runCli(["status"]);
    expect(text.stdout).toContain(`warning: ${reason}`);
    expect(text.stdout).not.toContain(SECRET);
    await harness.lifecycle.dispose();
  });

  it("completes through the gateway with settings and follows settings changes", async () => {
    gateway = await startFakeGateway((req, res) => sendJson(res, 200, responsesReply(`title from ${req.body.model as string}`)));
    const { harness } = await load({ baseUrl: gateway.baseUrl, apiKey: SECRET });
    expect(harness.inspection.needsConfigurationMessages).toEqual([]);
    const service = harness.inspection.registrations.aiServiceRegistrations[0]!;
    expect(await service.status!()).toEqual({ ready: true });

    const text = await service.complete!("Name this thread", { signal: new AbortController().signal });
    expect(text).toBe("title from codex/gpt-6-luna");
    expect(gateway.requests[0]!.headers.authorization).toBe(`Bearer ${SECRET}`);

    await harness.behavior.setSettings({ textModels: "openai/gpt-4.1-mini", textWireApi: "responses" });
    expect(await service.complete!("again", { signal: new AbortController().signal })).toBe(
      "title from openai/gpt-4.1-mini",
    );
    await harness.lifecycle.dispose();
  });

  it("uses environment credentials when settings are empty", async () => {
    gateway = await startFakeGateway((_req, res) => sendJson(res, 200, responsesReply("ok")));
    const { harness } = await load({}, { AI_GATEWAY_BASE_URL: gateway.baseUrl, AI_GATEWAY_API_KEY: SECRET });
    const service = harness.inspection.registrations.aiServiceRegistrations[0]!;
    expect(await service.complete!("x", { signal: new AbortController().signal })).toBe("ok");
    expect(gateway.requests[0]!.headers.authorization).toBe(`Bearer ${SECRET}`);
    await harness.lifecycle.dispose();
  });

  it("rejects complete with the configuration problem when not configured", async () => {
    const { harness } = await load();
    const service = harness.inspection.registrations.aiServiceRegistrations[0]!;
    await expect(service.complete!("x", { signal: new AbortController().signal })).rejects.toThrow(
      /no gateway base URL and API key/u,
    );
    await harness.lifecycle.dispose();
  });
});

describe("credential origins", () => {
  it("sends an environment key only to the URL of its own prefix", async () => {
    const staging = await startFakeGateway((_req, res) => sendJson(res, 200, responsesReply("staging")));
    const production = await startFakeGateway((_req, res) => sendJson(res, 200, responsesReply("production")));
    try {
      const { harness } = await load(
        {},
        {
          AI_GATEWAY_BASE_URL: staging.baseUrl,
          OMNIROUTE_BASE_URL: production.baseUrl,
          OMNIROUTE_API_KEY: "sk-production-key",
        },
      );
      const service = harness.inspection.registrations.aiServiceRegistrations[0]!;
      expect(await service.complete!("x", { signal: new AbortController().signal })).toBe("production");
      expect(production.requests.map((request) => request.headers.authorization)).toEqual(["Bearer sk-production-key"]);
      expect(staging.requests).toHaveLength(0);
      const status = await harness.behavior.runCli(["status"]);
      expect(status.stdout).toContain("warning: Ignored env AI_GATEWAY_BASE_URL: AI_GATEWAY_API_KEY is not set next to it");
      await harness.lifecycle.dispose();

      // A key without its own URL and two candidate origins is a configuration error.
      const ambiguous = await load(
        {},
        { OMNIROUTE_API_KEY: "sk-production-key", AI_GATEWAY_BASE_URL: staging.baseUrl, ANTHROPIC_BASE_URL: production.baseUrl },
      );
      const ambiguousService = ambiguous.harness.inspection.registrations.aiServiceRegistrations[0]!;
      expect(await ambiguousService.status!()).toMatchObject({ ready: false, message: expect.stringContaining("Ambiguous gateway") });
      await expect(ambiguousService.complete!("x", { signal: new AbortController().signal })).rejects.toThrow(/Ambiguous gateway/u);
      expect(staging.requests).toHaveLength(0);
      expect(production.requests).toHaveLength(1);
      await ambiguous.harness.lifecycle.dispose();
    } finally {
      await staging.close();
      await production.close();
    }
  });

  it("never sends an environment key to a staging URL from settings", async () => {
    const staging = await startFakeGateway((_req, res) => sendJson(res, 200, responsesReply("staging")));
    const production = await startFakeGateway((_req, res) => sendJson(res, 200, responsesReply("production")));
    try {
      const { harness } = await load(
        { baseUrl: staging.baseUrl },
        { AI_GATEWAY_BASE_URL: production.baseUrl, AI_GATEWAY_API_KEY: "sk-production-key" },
      );
      const service = harness.inspection.registrations.aiServiceRegistrations[0]!;
      const status = await service.status!();
      expect(status.ready).toBe(false);
      expect(status).toMatchObject({ message: expect.stringContaining("Setting apiKey is empty") });
      await expect(service.complete!("x", { signal: new AbortController().signal })).rejects.toThrow(
        /Setting apiKey is empty/u,
      );
      const cli = await harness.behavior.runCli(["test", "--task", "complete"]);
      expect(cli.exitCode).not.toBe(0);
      expect(staging.requests).toHaveLength(0);
      expect(production.requests).toHaveLength(0);

      // With a complete settings pair, each key goes only to its own origin.
      await harness.behavior.setSettings({ apiKey: "sk-staging-key" });
      expect(await service.complete!("x", { signal: new AbortController().signal })).toBe("staging");
      expect(staging.requests.map((request) => request.headers.authorization)).toEqual(["Bearer sk-staging-key"]);
      expect(production.requests).toHaveLength(0);
      await harness.lifecycle.dispose();
    } finally {
      await staging.close();
      await production.close();
    }
  });
});

describe("secret redaction", () => {
  it("keeps an echoed key out of logs, CLI stdout and stderr", async () => {
    let succeed = false;
    gateway = await startFakeGateway((_req, res) =>
      succeed
        ? sendJson(res, 200, responsesReply(`Title ${SECRET}`))
        : sendJson(res, 503, { error: { message: `${"x".repeat(185)} key ${SECRET} rejected` } }),
    );
    const { harness } = await load({ baseUrl: gateway.baseUrl, apiKey: SECRET, textWireApi: "responses" });
    const service = harness.inspection.registrations.aiServiceRegistrations[0]!;
    const prefix = SECRET.slice(0, 6);

    const error = await service.complete!("x", { signal: new AbortController().signal }).catch((caught: unknown) => caught);
    expect(String((error as Error).message)).not.toContain(prefix);
    const text = await harness.behavior.runCli(["test", "--task", "complete"]);
    const json = await harness.behavior.runCli(["test", "--task", "complete", "--json"]);
    for (const output of [text.stdout, text.stderr, json.stdout, json.stderr]) expect(output).not.toContain(prefix);
    expect(text.stderr).toContain("HTTP 503");

    succeed = true;
    expect(await service.complete!("x", { signal: new AbortController().signal })).toBe("Title ***");
    const ok = await harness.behavior.runCli(["test", "--task", "complete", "--json"]);
    expect(ok.stdout).not.toContain(prefix);
    expect(JSON.parse(ok.stdout)).toMatchObject({ ok: true, text: "Title ***" });

    expect(harness.inspection.logEntries.length).toBeGreaterThan(0);
    expect(JSON.stringify(harness.inspection.logEntries)).not.toContain(prefix);
    await harness.lifecycle.dispose();
  });
});

describe("time budget at service entry", () => {
  it("propagates the caller's abort while the configuration is still being read", async () => {
    const { harness } = await load(
      { baseUrl: "https://gateway.example.com/v1", apiKey: SECRET },
      {},
      { resolveConfig: slowResolveFactory() },
    );
    const service = harness.inspection.registrations.aiServiceRegistrations[0]!;
    const controller = new AbortController();
    const reason = new Error("Timed out after 8000ms");
    setTimeout(() => controller.abort(reason), 25);
    const startedAt = Date.now();
    await expect(service.complete!("x", { signal: controller.signal })).rejects.toBe(reason);
    expect(Date.now() - startedAt).toBeLessThan(PROMPT_MS);
    await harness.lifecycle.dispose();
  });

  it("does not start reading the configuration for an already-aborted call", async () => {
    let calls = 0;
    const failingResolve: typeof resolveGatewayConfig = async (settings, options) => {
      calls += 1;
      if (calls > 1) throw new Error("configuration read failed");
      return resolveGatewayConfig(settings, options);
    };
    const unhandled: unknown[] = [];
    const onUnhandled = (reason: unknown) => unhandled.push(reason);
    process.on("unhandledRejection", onUnhandled);
    try {
      const { harness } = await load(
        { baseUrl: "https://gateway.example.com/v1", apiKey: SECRET },
        {},
        { resolveConfig: failingResolve },
      );
      const service = harness.inspection.registrations.aiServiceRegistrations[0]!;
      const controller = new AbortController();
      controller.abort("cancelled by the composer");
      await expect(service.complete!("x", { signal: controller.signal })).rejects.toBe("cancelled by the composer");
      expect(calls).toBe(1);
      await new Promise((resolve) => setTimeout(resolve, 50));
      expect(unhandled).toEqual([]);
      await harness.lifecycle.dispose();
    } finally {
      process.off("unhandledRejection", onUnhandled);
    }
  });

  it("gives up at the deadline while the configuration is still being read", async () => {
    // Time is moved by hand. The deadline is the 400 ms budget less the 250 ms safety margin.
    const { harness } = await load(
      { baseUrl: "https://gateway.example.com/v1", apiKey: SECRET },
      {},
      { resolveConfig: slowResolveFactory(), textBudgetMs: 400, now: () => Date.now() },
    );
    const service = harness.inspection.registrations.aiServiceRegistrations[0]!;
    useFakeTime();
    const timers = watchTimers();
    // The read takes 30 s: only the deadline can end this call.
    const call = track(service.complete!("x", { signal: new AbortController().signal }));
    await eventually(() => timers.count(150) === 1, "the call to wait for its configuration (150 ms left)");
    await vi.advanceTimersByTimeAsync(149);
    expect(call.outcome().done).toBe(false);
    await vi.advanceTimersByTimeAsync(1);
    const outcome = await call.settled;
    expect(outcome).toMatchObject({ ok: false });
    expect(String((outcome as { error: Error }).error.message)).toMatch(/timed out while reading its configuration/u);
    await harness.lifecycle.dispose();
  });
});

describe("CLI", () => {
  it("prints status with sources and without the key", async () => {
    const { harness } = await load({}, { OMNIROUTE_BASE_URL: "https://gateway.example.com/v1", OMNIROUTE_API_KEY: SECRET });
    const text = await harness.behavior.runCli(["status"]);
    expect(text.exitCode).toBe(0);
    expect(text.stdout).toContain("ready");
    expect(text.stdout).toContain("credentials     from env");
    expect(text.stdout).toContain("https://gateway.example.com/v1  [env OMNIROUTE_BASE_URL]");
    expect(text.stdout).toContain("configured  [env OMNIROUTE_API_KEY]");
    expect(text.stdout).not.toContain(SECRET);

    const json = await harness.behavior.runCli(["status", "--json"]);
    expect(json.exitCode).toBe(0);
    expect(json.stdout).not.toContain(SECRET);
    expect(JSON.parse(json.stdout)).toMatchObject({
      ok: true,
      ready: true,
      config: {
        credentialSource: "env",
        baseUrl: { value: "https://gateway.example.com/v1", source: "env OMNIROUTE_BASE_URL" },
        apiKey: { configured: true, source: "env OMNIROUTE_API_KEY" },
        textModels: { value: ["codex/gpt-6-luna", "codex/gpt-5.6-luna"], source: "default" },
      },
    });
    await harness.lifecycle.dispose();
  });

  it("runs test --task complete against the gateway", async () => {
    gateway = await startFakeGateway((req, res) =>
      req.body.model === "codex/gpt-6-luna"
        ? sendJson(res, 404, { error: { message: "model not found" } })
        : sendJson(res, 200, responsesReply("Health check endpoint")),
    );
    const { harness } = await load({ baseUrl: gateway.baseUrl, apiKey: SECRET, textWireApi: "responses" });

    const json = await harness.behavior.runCli(["test", "--task", "complete", "--json"]);
    expect(json.exitCode).toBe(0);
    expect(json.stdout).not.toContain(SECRET);
    expect(JSON.parse(json.stdout)).toMatchObject({
      ok: true,
      task: "complete",
      text: "Health check endpoint",
      model: "codex/gpt-5.6-luna",
      wireApi: "responses",
    });

    const text = await harness.behavior.runCli(["test", "--task", "complete", "--prompt", "Say hi"]);
    expect(text.exitCode).toBe(0);
    expect(text.stdout).toContain("ok: codex/gpt-5.6-luna via responses");
    expect(text.stdout).toContain("failed over: codex/gpt-6-luna via responses: HTTP 404 (model not found)");
    expect(gateway.requests.at(-1)!.body.input).toEqual([
      { role: "user", content: [{ type: "input_text", text: "Say hi" }] },
    ]);
    await harness.lifecycle.dispose();
  });

  it("fails test --task complete with a non-zero exit code when the gateway fails", async () => {
    gateway = await startFakeGateway((_req, res) => sendJson(res, 401, { error: { message: "bad key" } }));
    const { harness } = await load({ baseUrl: gateway.baseUrl, apiKey: SECRET });
    const json = await harness.behavior.runCli(["test", "--task", "complete", "--json"]);
    expect(json.exitCode).toBe(1);
    expect(JSON.parse(json.stdout)).toMatchObject({ ok: false, error: { code: "completion_failed" } });

    const text = await harness.behavior.runCli(["test", "--task", "complete"]);
    expect(text.exitCode).not.toBe(0);
    expect(text.stderr).toContain("HTTP 401 (bad key)");
    await harness.lifecycle.dispose();
  });

  it("requires --task", async () => {
    const { harness } = await load();
    const result = await harness.behavior.runCli(["test"]);
    expect(result.exitCode).not.toBe(0);
    expect(result.stderr).toContain("--task");
    await harness.lifecycle.dispose();
  });
});

describe("voice", () => {
  it("transcribes through the registered service with settings", async () => {
    const omni = fakeOmniRoute({ apiKey: SECRET, delayMs: 10 });
    gateway = await startFakeGateway(omni.handler);
    const { harness } = await load(
      { baseUrl: gateway.baseUrl, apiKey: SECRET, maxConcurrency: "1" },
      {},
      { audio: fakeAudio() },
    );
    const service = harness.inspection.registrations.aiServiceRegistrations[0]!;
    const text = await service.transcribe!(fakeRecording(250, "one two three"), { signal: new AbortController().signal, hint: "BB" });
    expect(text).toBe("one two three");
    expect(omni.maxInFlight).toBe(1);
    expect(gateway.requests.map((request) => [...request.form!.keys()].sort())).toEqual(
      Array.from({ length: 3 }, () => ["file", "model", "response_format"]),
    );
    expect(JSON.stringify(harness.inspection.logEntries)).toContain("Transcribed 3 chunks (long)");

    await harness.behavior.setSettings({ voiceModel: "whisper-1" });
    expect(await service.transcribe!(fakeRecording(5, "short"), { signal: new AbortController().signal, hint: "BB" })).toBe(
      "short [prompt: BB]",
    );
    await harness.lifecycle.dispose();
  });

  it("rejects transcribe with the configuration problem when not configured", async () => {
    const { harness } = await load();
    const service = harness.inspection.registrations.aiServiceRegistrations[0]!;
    await expect(
      service.transcribe!(fakeRecording(5, "x"), { signal: new AbortController().signal, hint: null }),
    ).rejects.toThrow(/no gateway base URL and API key/u);
    await harness.lifecycle.dispose();
  });

  it("propagates the caller's abort while the configuration is still being read", async () => {
    const { harness } = await load(
      { baseUrl: "https://gateway.example.com/v1", apiKey: SECRET },
      {},
      { resolveConfig: slowResolveFactory() },
    );
    const service = harness.inspection.registrations.aiServiceRegistrations[0]!;
    const controller = new AbortController();
    const reason = new Error("Timed out after 70000ms");
    setTimeout(() => controller.abort(reason), 25);
    const startedAt = Date.now();
    await expect(service.transcribe!(fakeRecording(5, "x"), { signal: controller.signal, hint: null })).rejects.toBe(reason);
    expect(Date.now() - startedAt).toBeLessThan(PROMPT_MS);
    await harness.lifecycle.dispose();
  });

  it("keeps an echoed key out of transcribe errors, logs and CLI output", async () => {
    gateway = await startFakeGateway((_req, res) =>
      sendJson(res, 400, { error: { message: `${"z".repeat(185)} key ${SECRET} rejected` } }),
    );
    const { harness } = await load({ baseUrl: gateway.baseUrl, apiKey: SECRET }, {}, { audio: fakeAudio() });
    const service = harness.inspection.registrations.aiServiceRegistrations[0]!;
    const prefix = SECRET.slice(0, 6);
    const error = await service
      .transcribe!(fakeRecording(5, "x"), { signal: new AbortController().signal, hint: null })
      .catch((caught: unknown) => caught);
    expect((error as Error).message).toContain("HTTP 400");
    expect((error as Error).message).not.toContain(prefix);
    const text = await harness.behavior.runCli(["test", "--task", "voice"]);
    const json = await harness.behavior.runCli(["test", "--task", "voice", "--json"]);
    for (const output of [text.stdout, text.stderr, json.stdout, json.stderr]) expect(output).not.toContain(prefix);
    expect(text.exitCode).not.toBe(0);
    expect(text.stderr).toContain("HTTP 400");
    expect(json.exitCode).toBe(1);
    expect(JSON.parse(json.stdout)).toMatchObject({ ok: false, task: "voice", error: { code: "transcription_failed" } });
    expect(JSON.stringify(harness.inspection.logEntries)).not.toContain(prefix);
    await harness.lifecycle.dispose();
  });
});

describe("CLI voice test", () => {
  it("runs test --task voice with a WAV generated in memory", async () => {
    const omni = fakeOmniRoute({ apiKey: SECRET });
    gateway = await startFakeGateway(omni.handler);
    const { harness } = await load({ baseUrl: gateway.baseUrl, apiKey: SECRET });

    const text = await harness.behavior.runCli(["test", "--task", "voice"]);
    expect(text.exitCode).toBe(0);
    expect(text.stdout).toMatch(/^ok: codex\/transcribe, whole recording \(short\) in \d+ ms/u);
    expect(text.stdout).toContain("(no speech recognized; the test recording is a chime)");
    const request = gateway.requests[0]!;
    expect([...request.form!.keys()].sort()).toEqual(["file", "model", "response_format"]);
    const file = request.form!.get("file") as File;
    expect(file.type).toBe("audio/wav");
    expect(inspectAudio(new Uint8Array(await file.arrayBuffer())).seconds).toBe(1.5);

    const json = await harness.behavior.runCli(["test", "--task", "voice", "--json"]);
    expect(JSON.parse(json.stdout)).toMatchObject({ ok: true, task: "voice", path: "whole", chunks: 1, model: "codex/transcribe" });
    await harness.lifecycle.dispose();
  });

  it("runs test --task all and fails when one task fails", async () => {
    const omni = fakeOmniRoute({ apiKey: SECRET });
    gateway = await startFakeGateway((req, res) =>
      req.path === "/v1/responses" ? sendJson(res, 200, responsesReply("A title")) : omni.handler(req, res),
    );
    const { harness } = await load({ baseUrl: gateway.baseUrl, apiKey: SECRET, textWireApi: "responses" });
    const ok = await harness.behavior.runCli(["test", "--task", "all"]);
    expect(ok.exitCode).toBe(0);
    expect(ok.stdout).toContain("[complete]\nok: codex/gpt-6-luna via responses");
    expect(ok.stdout).toContain("[voice]\nok: codex/transcribe, whole recording");
    const json = await harness.behavior.runCli(["test", "--task", "all", "--json"]);
    expect(JSON.parse(json.stdout)).toMatchObject({ ok: true, results: [{ task: "complete", ok: true }, { task: "voice", ok: true }] });

    await harness.behavior.setSettings({ voiceModel: "codex/missing" });
    await gateway.close();
    gateway = await startFakeGateway((req, res) =>
      req.path === "/v1/responses"
        ? sendJson(res, 200, responsesReply("A title"))
        : sendJson(res, 404, { error: { message: "model codex/missing not found" } }),
    );
    await harness.behavior.setSettings({ baseUrl: gateway.baseUrl });
    const failed = await harness.behavior.runCli(["test", "--task", "all"]);
    expect(failed.exitCode).toBe(1);
    expect(failed.stdout).toContain("[complete]\nok:");
    expect(failed.stdout).toContain("[voice]\nfailed: AI Gateway could not transcribe the recording: HTTP 404 (model codex/missing not found)");
    expect(failed.stderr).toContain("HTTP 404");
    await harness.lifecycle.dispose();
  });
});

describe("voice review regressions", () => {
  it("keeps the key out of a 200 error envelope in the banner, logs and CLI", async () => {
    gateway = await startFakeGateway((_req, res) =>
      sendJson(res, 200, { error: { message: `${"q".repeat(190)} key ${SECRET} rejected` } }),
    );
    const { harness } = await load({ baseUrl: gateway.baseUrl, apiKey: SECRET });
    const service = harness.inspection.registrations.aiServiceRegistrations[0]!;
    const prefix = SECRET.slice(0, 6);
    const error = await service
      .transcribe!(new File([sampleWav()], "speech.wav", { type: "audio/wav" }), { signal: new AbortController().signal, hint: null })
      .catch((caught: unknown) => caught);
    expect((error as Error).message).toContain("error in reply");
    expect((error as Error).message).not.toContain(prefix);
    const text = await harness.behavior.runCli(["test", "--task", "voice"]);
    const json = await harness.behavior.runCli(["test", "--task", "all", "--json"]);
    for (const output of [text.stdout, text.stderr, json.stdout, json.stderr]) expect(output).not.toContain(prefix);
    expect(text.stderr).toContain("error in reply");
    expect(JSON.stringify(harness.inspection.logEntries)).not.toContain(prefix);
    await harness.lifecycle.dispose();
  });

  it("follows a maxConcurrency change for chunks already queued", async () => {
    // Every upload is held at the gateway until the test lets it go, one at a time.
    const holds = holdRequests();
    const omni = fakeOmniRoute({ apiKey: SECRET, delayMs: 0, gate: holds.gate });
    gateway = await startFakeGateway(omni.handler);
    // Count the requests the plugin sends and the replies it has fully received.
    let sent = 0;
    let received = 0;
    const fetchImpl: FetchLike = async (input, init) => {
      sent += 1;
      const response = await fetch(input, init);
      await response.clone().text();
      received += 1;
      return response;
    };
    const { harness } = await load({ baseUrl: gateway.baseUrl, apiKey: SECRET }, {}, { audio: fakeAudio(), fetchImpl });
    const service = harness.inspection.registrations.aiServiceRegistrations[0]!;
    const dictation = track(
      service.transcribe!(fakeRecording(500, "a b c d e"), { signal: new AbortController().signal, hint: null }),
    );
    try {
      await whileRunning(dictation, omni.until(() => omni.started === 2, "two chunks in flight"));
      await harness.behavior.setSettings({ maxConcurrency: "1" });
      // Upload 1 finishes while upload 2 is held: with a limit of 1 the plugin must not send chunk 3.
      holds.release(1);
      await whileRunning(dictation, eventually(() => received === 1, "the first reply"));
      for (let turn = 0; turn < 3; turn += 1) await new Promise<void>((resolve) => setImmediate(resolve));
      expect(sent).toBe(2);
      expect(omni.started).toBe(2);
      holds.release(2);
      // Every later upload runs alone, each held until it has been seen alone.
      for (const n of [3, 4, 5]) {
        await whileRunning(dictation, omni.until(() => omni.started === n, `upload ${n} to start`));
        expect(omni.inFlight).toBe(1);
        expect(sent).toBe(n);
        holds.release(n);
      }
    } finally {
      holds.releaseAll();
      await dictation.settled;
    }
    const outcome = await dictation.settled;
    if (!outcome.ok) throw outcome.error;
    expect(outcome.value).toBe("a b c d e");
    expect(omni.startedInFlight).toEqual([1, 2, 1, 1, 1]);
    await harness.lifecycle.dispose();
  });

  it("uploads a WAV that BB labelled audio/webm as audio/wav", async () => {
    const omni = fakeOmniRoute({ apiKey: SECRET });
    gateway = await startFakeGateway(omni.handler);
    const { harness } = await load({ baseUrl: gateway.baseUrl, apiKey: SECRET });
    const service = harness.inspection.registrations.aiServiceRegistrations[0]!;
    await service.transcribe!(new File([sampleWav()], "speech.wav", { type: "audio/webm" }), {
      signal: new AbortController().signal,
      hint: null,
    });
    const file = gateway.requests[0]!.form!.get("file") as File;
    expect([file.name, file.type]).toEqual(["speech.wav", "audio/wav"]);
    await harness.lifecycle.dispose();
  });

  it("fails test --task voice on an HTML page instead of a transcript", async () => {
    gateway = await startFakeGateway((_req, res) => {
      res.writeHead(200, { "content-type": "text/html" });
      res.end("<html>Sign in</html>");
    });
    const { harness } = await load({ baseUrl: gateway.baseUrl, apiKey: SECRET });
    const result = await harness.behavior.runCli(["test", "--task", "voice"]);
    expect(result.exitCode).not.toBe(0);
    expect(result.stderr).toContain("unexpected text/html reply");
    await harness.lifecycle.dispose();
  });
});

function sampleWav(): Uint8Array<ArrayBuffer> {
  return wavWithWords(2, "") as Uint8Array<ArrayBuffer>;
}
