import { afterEach, describe, expect, it } from "vitest";

import {
  COMPLETION_INSTRUCTIONS,
  GatewayCompletionError,
  parseSse,
  TextCompleter,
  type CompletionTarget,
} from "../src/complete.js";
import {
  chatReply,
  hang,
  responsesReply,
  sendJson,
  sendSse,
  startFakeGateway,
  type FakeGateway,
  type GatewayHandler,
} from "./helpers/fake-gateway.js";

const API_KEY = "sk-test-virtual-key";
let gateway: FakeGateway | undefined;

afterEach(async () => {
  await gateway?.close();
  gateway = undefined;
});

async function start(handler: GatewayHandler): Promise<FakeGateway> {
  gateway = await startFakeGateway(handler);
  return gateway;
}

function target(baseUrl: string, overrides: Partial<CompletionTarget> = {}): CompletionTarget {
  return {
    baseUrl,
    apiKey: API_KEY,
    textModels: ["model/primary", "model/fallback"],
    textWireApi: "responses",
    ...overrides,
  };
}

const signal = () => new AbortController().signal;

describe("TextCompleter: wire formats", () => {
  it("posts the Responses request and reads output[].content[] text", async () => {
    const gw = await start((_req, res) => sendJson(res, 200, responsesReply("Add health check")));
    const result = await new TextCompleter().complete(target(gw.baseUrl), "Title this", signal());

    expect(result).toMatchObject({ text: "Add health check", model: "model/primary", wireApi: "responses" });
    expect(gw.requests).toHaveLength(1);
    const [request] = gw.requests;
    expect(request!.method).toBe("POST");
    expect(request!.path).toBe("/v1/responses");
    expect(request!.headers.authorization).toBe(`Bearer ${API_KEY}`);
    expect(request!.body).toEqual({
      model: "model/primary",
      instructions: COMPLETION_INSTRUCTIONS,
      reasoning: { effort: "none" },
      store: false,
      stream: false,
      input: [{ role: "user", content: [{ type: "input_text", text: "Title this" }] }],
    });
  });

  it("falls back to output_text when output has no message", async () => {
    const gw = await start((_req, res) => sendJson(res, 200, { output: [], output_text: "From output_text" }));
    const result = await new TextCompleter().complete(target(gw.baseUrl), "x", signal());
    expect(result.text).toBe("From output_text");
  });

  it("reads a Responses SSE stream from deltas", async () => {
    const gw = await start((_req, res) =>
      sendSse(res, [
        { event: "response.created", data: { type: "response.created", response: {} } },
        { event: "response.output_text.delta", data: { type: "response.output_text.delta", delta: "Fix " } },
        { event: "response.output_text.delta", data: { type: "response.output_text.delta", delta: "login bug" } },
        { event: "response.completed", data: { type: "response.completed", response: responsesReply("ignored") } },
        { data: "[DONE]" },
      ]),
    );
    const result = await new TextCompleter().complete(target(gw.baseUrl), "x", signal());
    expect(result.text).toBe("Fix login bug");
  });

  it("reads the text from response.completed when no deltas were sent", () => {
    const body = [
      "event: response.completed",
      `data: ${JSON.stringify({ type: "response.completed", response: responsesReply("Completed text") })}`,
      "",
      "",
    ].join("\n");
    expect(parseSse(body)).toBe("Completed text");
  });

  it("reads chat-completion SSE chunks", () => {
    const body = [
      `data: ${JSON.stringify({ choices: [{ delta: { content: "Hello " } }] })}`,
      "",
      `data: ${JSON.stringify({ choices: [{ delta: { content: "world" } }] })}`,
      "",
      "data: [DONE]",
      "",
    ].join("\n");
    expect(parseSse(body)).toBe("Hello world");
  });

  it("uses /chat/completions in chat-completions mode", async () => {
    const gw = await start((_req, res) => sendJson(res, 200, chatReply("chore: bump deps")));
    const result = await new TextCompleter().complete(
      target(gw.baseUrl, { textWireApi: "chat-completions" }),
      "Commit message",
      signal(),
    );
    expect(result).toMatchObject({ text: "chore: bump deps", wireApi: "chat-completions" });
    expect(gw.requests[0]!.path).toBe("/v1/chat/completions");
    expect(gw.requests[0]!.body).toEqual({
      model: "model/primary",
      temperature: 0.2,
      max_tokens: 256,
      stream: false,
      messages: [
        { role: "system", content: COMPLETION_INSTRUCTIONS },
        { role: "user", content: "Commit message" },
      ],
    });
  });
});

describe("TextCompleter: model failover", () => {
  for (const status of [404, 429, 500, 502, 503, 504]) {
    it(`fails over to the next model on HTTP ${status}`, async () => {
      const gw = await start((req, res) =>
        req.body.model === "model/primary"
          ? sendJson(res, status, { error: { message: `primary ${status}` } })
          : sendJson(res, 200, responsesReply("from fallback")),
      );
      const result = await new TextCompleter().complete(target(gw.baseUrl), "x", signal());
      expect(result.text).toBe("from fallback");
      expect(result.model).toBe("model/fallback");
      expect(result.attempts[0]).toMatchObject({ model: "model/primary", ok: false, status });
      expect(result.attempts[0]!.message).toContain(`primary ${status}`);
    });
  }

  it("fails over on an empty payload", async () => {
    const gw = await start((req, res) =>
      req.body.model === "model/primary"
        ? sendJson(res, 200, { output: [{ type: "message", content: [{ type: "output_text", text: "  " }] }] })
        : sendJson(res, 200, responsesReply("from fallback")),
    );
    const result = await new TextCompleter().complete(target(gw.baseUrl), "x", signal());
    expect(result.model).toBe("model/fallback");
    expect(result.attempts[0]!.message).toBe("empty reply");
  });

  it("stops a hanging first model in time for the fallback inside the budget", async () => {
    const gw = await start((req, res) =>
      req.body.model === "model/primary" ? hang() : sendJson(res, 200, responsesReply("from fallback")),
    );
    const completer = new TextCompleter({ budgetMs: 1500, safetyMarginMs: 50, fallbackReserveMs: 600, minAttemptMs: 100 });
    const startedAt = Date.now();
    const result = await completer.complete(target(gw.baseUrl), "x", signal());
    const elapsed = Date.now() - startedAt;

    expect(result.model).toBe("model/fallback");
    expect(result.attempts[0]!.message).toMatch(/^timed out after \d+ ms$/u);
    // The first model got at most budget - margin - reserve = 850 ms.
    expect(result.attempts[0]!.durationMs).toBeLessThan(1000);
    expect(elapsed).toBeLessThan(1500);
  });

  it("gives up within the budget when every model hangs", async () => {
    const gw = await start(() => hang());
    const completer = new TextCompleter({ budgetMs: 1200, safetyMarginMs: 50, fallbackReserveMs: 500, minAttemptMs: 100 });
    const startedAt = Date.now();
    await expect(completer.complete(target(gw.baseUrl), "x", signal())).rejects.toBeInstanceOf(GatewayCompletionError);
    expect(Date.now() - startedAt).toBeLessThan(1300);
    expect(gw.requests.map((request) => request.body.model)).toEqual(["model/primary", "model/fallback"]);
  });

  it("does not fail over on 401 and never echoes the key", async () => {
    const gw = await start((_req, res) => sendJson(res, 401, { error: { message: `invalid key ${API_KEY}` } }));
    const error = await new TextCompleter()
      .complete(target(gw.baseUrl), "x", signal())
      .catch((caught: unknown) => caught);
    expect(error).toBeInstanceOf(GatewayCompletionError);
    expect((error as GatewayCompletionError).message).toContain("HTTP 401");
    expect((error as GatewayCompletionError).message).not.toContain(API_KEY);
    expect(gw.requests).toHaveLength(1);
  });

  it("reports every failed model when all fail", async () => {
    const gw = await start((_req, res) => sendJson(res, 503, { error: "busy" }));
    const error = (await new TextCompleter()
      .complete(target(gw.baseUrl), "x", signal())
      .catch((caught: unknown) => caught)) as GatewayCompletionError;
    expect(error.message).toContain("model/primary via responses: HTTP 503 (busy)");
    expect(error.message).toContain("model/fallback via responses: HTTP 503 (busy)");
    expect(error.attempts).toHaveLength(2);
  });

  it("reports a connection failure and fails over", async () => {
    const result = await new TextCompleter({
      fetchImpl: async (input, init) => {
        const body = JSON.parse(String(init.body)) as { model: string };
        if (body.model === "model/primary") throw new TypeError("fetch failed");
        return new Response(JSON.stringify(responsesReply("ok")), { headers: { "content-type": "application/json" } });
      },
    }).complete(target("https://gateway.example.com/v1"), "x", signal());
    expect(result.model).toBe("model/fallback");
    expect(result.attempts[0]!.message).toContain("fetch failed");
  });

  it("does not follow redirects with the key", async () => {
    const gw = await start((_req, res) => {
      res.writeHead(307, { location: "https://elsewhere.example.com/v1/responses" });
      res.end();
    });
    const error = (await new TextCompleter()
      .complete(target(gw.baseUrl, { textModels: ["model/primary"] }), "x", signal())
      .catch((caught: unknown) => caught)) as GatewayCompletionError;
    expect(error.message).toContain("HTTP 307 redirect");
    expect(gw.requests).toHaveLength(1);
  });
});

describe("TextCompleter: auto wire API", () => {
  it("retries the same model on /chat/completions when /responses is missing and remembers it", async () => {
    const gw = await start((req, res) =>
      req.path === "/v1/responses"
        ? sendJson(res, 404, { error: { message: "Not Found" } })
        : sendJson(res, 200, chatReply("via chat")),
    );
    const completer = new TextCompleter();
    const first = await completer.complete(target(gw.baseUrl, { textWireApi: "auto" }), "x", signal());
    expect(first).toMatchObject({ text: "via chat", model: "model/primary", wireApi: "chat-completions" });
    expect(gw.requests.map((request) => request.path)).toEqual(["/v1/responses", "/v1/chat/completions"]);

    const second = await completer.complete(target(gw.baseUrl, { textWireApi: "auto" }), "x", signal());
    expect(second.wireApi).toBe("chat-completions");
    expect(gw.requests.map((request) => request.path)).toEqual([
      "/v1/responses",
      "/v1/chat/completions",
      "/v1/chat/completions",
    ]);
  });

  it("moves to the next model when both endpoints reject the first one", async () => {
    const gw = await start((req, res) =>
      req.body.model === "model/primary"
        ? sendJson(res, 404, { error: { message: "unknown model" } })
        : sendJson(res, 200, responsesReply("second model")),
    );
    const result = await new TextCompleter().complete(target(gw.baseUrl, { textWireApi: "auto" }), "x", signal());
    expect(result).toMatchObject({ model: "model/fallback", wireApi: "responses" });
    expect(gw.requests.map((request) => `${request.body.model as string} ${request.path}`)).toEqual([
      "model/primary /v1/responses",
      "model/primary /v1/chat/completions",
      "model/fallback /v1/responses",
    ]);
  });

  it("does not try /chat/completions on 429 in auto mode", async () => {
    const gw = await start((req, res) =>
      req.body.model === "model/primary"
        ? sendJson(res, 429, { error: "rate limited" })
        : sendJson(res, 200, responsesReply("second model")),
    );
    const result = await new TextCompleter().complete(target(gw.baseUrl, { textWireApi: "auto" }), "x", signal());
    expect(result.model).toBe("model/fallback");
    expect(gw.requests.map((request) => request.path)).toEqual(["/v1/responses", "/v1/responses"]);
  });
});

describe("TextCompleter: abort", () => {
  it("rejects with the abort reason and does not fail over", async () => {
    const gw = await start(() => hang());
    const controller = new AbortController();
    const reason = new Error("Timed out after 8000ms");
    setTimeout(() => controller.abort(reason), 100);
    const startedAt = Date.now();
    await expect(new TextCompleter().complete(target(gw.baseUrl), "x", controller.signal)).rejects.toBe(reason);
    expect(Date.now() - startedAt).toBeLessThan(1000);
    expect(gw.requests).toHaveLength(1);
  });

  it("does not send a request when the signal is already aborted", async () => {
    const gw = await start((_req, res) => sendJson(res, 200, responsesReply("x")));
    const controller = new AbortController();
    controller.abort();
    await expect(new TextCompleter().complete(target(gw.baseUrl), "x", controller.signal)).rejects.toThrow();
    expect(gw.requests).toHaveLength(0);
  });
});
