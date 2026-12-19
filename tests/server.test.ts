import { mkdtemp, rm } from "node:fs/promises";
import os from "node:os";
import path from "node:path";

import { createFakePluginHost } from "@get-bb/plugin-sdk/testing";
import { afterEach, beforeEach, describe, expect, it } from "vitest";

import { createGatewayServicesPlugin, SETTINGS } from "../src/server.js";
import {
  responsesReply,
  sendJson,
  startFakeGateway,
  type FakeGateway,
} from "./helpers/fake-gateway.js";

const SECRET = "sk-server-test-secret";
let home: string;
let gateway: FakeGateway | undefined;

beforeEach(async () => {
  home = await mkdtemp(path.join(os.tmpdir(), "ai-gateway-services-server-"));
});

afterEach(async () => {
  await gateway?.close();
  gateway = undefined;
  await rm(home, { recursive: true, force: true });
});

async function load(settings: Record<string, string> = {}, env: NodeJS.ProcessEnv = {}) {
  const host = createFakePluginHost({ pluginId: "ai-gateway-services", settings });
  await createGatewayServicesPlugin({ env, homeDir: home })(host.bb);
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

  it("registers the ai-gateway service with complete and status and the CLI", async () => {
    const { harness } = await load();
    const services = harness.inspection.registrations.aiServiceRegistrations;
    expect(services).toHaveLength(1);
    expect(services[0]).toMatchObject({ id: "ai-gateway", displayName: "AI Gateway" });
    expect(typeof services[0]!.complete).toBe("function");
    expect(typeof services[0]!.status).toBe("function");
    expect(services[0]!.transcribe).toBeFalsy();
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
      /no gateway base URL or API key/u,
    );
    await harness.lifecycle.dispose();
  });
});

describe("CLI", () => {
  it("prints status with sources and without the key", async () => {
    const { harness } = await load(
      { baseUrl: "https://gateway.example.com/v1" },
      { OMNIROUTE_API_KEY: SECRET },
    );
    const text = await harness.behavior.runCli(["status"]);
    expect(text.exitCode).toBe(0);
    expect(text.stdout).toContain("ready");
    expect(text.stdout).toContain("https://gateway.example.com/v1  [settings]");
    expect(text.stdout).toContain("configured  [env OMNIROUTE_API_KEY]");
    expect(text.stdout).not.toContain(SECRET);

    const json = await harness.behavior.runCli(["status", "--json"]);
    expect(json.exitCode).toBe(0);
    expect(json.stdout).not.toContain(SECRET);
    expect(JSON.parse(json.stdout)).toMatchObject({
      ok: true,
      ready: true,
      config: {
        baseUrl: { value: "https://gateway.example.com/v1", source: "settings" },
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
