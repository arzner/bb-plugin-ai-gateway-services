import type { ServerResponse } from "node:http";

import { afterEach, describe, expect, it, vi } from "vitest";

import {
  COMPLETION_INSTRUCTIONS,
  errorDetail,
  GatewayCompletionError,
  isModelSpecificRejection,
  parseSse,
  redactSecret,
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
import { perfLimit } from "./helpers/perf.js";
import { eventually, track, useFakeTime, useRealTime, watchTimers, whileRunning } from "./helpers/fake-time.js";

const API_KEY = "sk-test-virtual-key-0123456789abcdef";
let gateway: FakeGateway | undefined;

afterEach(async () => {
  useRealTime();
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

const call = () => ({ signal: new AbortController().signal });
// Tests that are not about the budget get one a loaded machine cannot exhaust.
const roomy = { budgetMs: 300_000 };

// The deadline falls 2 s after the start; the 1 s margin to the budget is what a
// loaded machine may add in timer lag before a bound on the budget fails.
const fast = { budgetMs: 3000, safetyMarginMs: 1000, minAttemptMs: 100 };

/** The value a tracked call ended with, or its error. */
async function settledValue<T>(call: { settled: Promise<{ done: true; ok: true; value: T } | { done: true; ok: false; error: unknown }> }): Promise<T> {
  const outcome = await call.settled;
  if (!outcome.ok) throw outcome.error;
  return outcome.value;
}

async function failure(promise: Promise<unknown>): Promise<GatewayCompletionError> {
  const error = await promise.then(
    () => undefined,
    (caught: unknown) => caught,
  );
  expect(error).toBeInstanceOf(GatewayCompletionError);
  return error as GatewayCompletionError;
}

describe("TextCompleter: wire formats", () => {
  it("posts the Responses request and reads output[].content[] text", async () => {
    const gw = await start((_req, res) => sendJson(res, 200, responsesReply("Add health check")));
    const result = await new TextCompleter(roomy).complete(target(gw.baseUrl), "Title this", call());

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
    const result = await new TextCompleter(roomy).complete(target(gw.baseUrl), "x", call());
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
    const result = await new TextCompleter(roomy).complete(target(gw.baseUrl), "x", call());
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
    const result = await new TextCompleter(roomy).complete(
      target(gw.baseUrl, { textWireApi: "chat-completions" }),
      "Commit message",
      call(),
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

describe("TextCompleter: terminal stream failures", () => {
  it("discards a Responses delta followed by response.incomplete and fails over", async () => {
    const gw = await start((req, res) =>
      req.body.model === "model/primary"
        ? sendSse(res, [
            { event: "response.output_text.delta", data: { type: "response.output_text.delta", delta: "Partial ti" } },
            {
              event: "response.incomplete",
              data: { type: "response.incomplete", response: { status: "incomplete", incomplete_details: { reason: "max_output_tokens" } } },
            },
          ])
        : sendJson(res, 200, responsesReply("Full title")),
    );
    const result = await new TextCompleter(roomy).complete(target(gw.baseUrl), "x", call());
    expect(result).toMatchObject({ text: "Full title", model: "model/fallback" });
    expect(result.attempts[0]!.message).toContain("stream ended with response.incomplete");
  });

  it("discards a chat delta followed by an error chunk and fails over", async () => {
    const gw = await start((req, res) =>
      req.body.model === "model/primary"
        ? sendSse(res, [
            { data: { choices: [{ delta: { content: "Partial" } }] } },
            { data: { error: { message: "upstream disconnected" } } },
            { data: "[DONE]" },
          ])
        : sendJson(res, 200, chatReply("Full title")),
    );
    const result = await new TextCompleter(roomy).complete(
      target(gw.baseUrl, { textWireApi: "chat-completions" }),
      "x",
      call(),
    );
    expect(result).toMatchObject({ text: "Full title", model: "model/fallback" });
    expect(result.attempts[0]!.message).toContain("stream error (upstream disconnected)");
  });

  it("recognises response.failed, error events and failed JSON responses", () => {
    expect(() => parseSse(`event: response.failed\ndata: {"type":"response.failed"}\n\n`)).toThrow(/response.failed/u);
    expect(() =>
      parseSse(`data: {"type":"response.output_text.delta","delta":"a"}\n\nevent: error\ndata: {"type":"error","message":"boom"}\n\n`),
    ).toThrow(/error/u);
    expect(() =>
      parseSse(`data: ${JSON.stringify({ choices: [{ delta: { content: "a" }, finish_reason: "error" }] })}\n\n`),
    ).toThrow(/finished with an error/u);
  });

  it("fails over on a JSON response with status incomplete", async () => {
    const gw = await start((req, res) =>
      req.body.model === "model/primary"
        ? sendJson(res, 200, { ...responsesReply("Partial"), status: "incomplete" })
        : sendJson(res, 200, responsesReply("Full title")),
    );
    const result = await new TextCompleter(roomy).complete(target(gw.baseUrl), "x", call());
    expect(result).toMatchObject({ text: "Full title", model: "model/fallback" });
    expect(result.attempts[0]!.message).toBe("response incomplete");
  });
});

describe("TextCompleter: unfinished replies", () => {
  it("fails over when a Responses stream closes after a delta without response.completed", async () => {
    const gw = await start((req, res) =>
      req.body.model === "model/primary"
        ? sendSse(res, [{ event: "response.output_text.delta", data: { type: "response.output_text.delta", delta: "Partial" } }])
        : sendJson(res, 200, responsesReply("Full title")),
    );
    const result = await new TextCompleter(roomy).complete(target(gw.baseUrl), "x", call());
    expect(result).toMatchObject({ text: "Full title", model: "model/fallback" });
    expect(result.attempts[0]!.message).toBe("stream ended before response.completed");
  });

  it("fails over when a chat stream stops after a delta without [DONE] or finish_reason", async () => {
    const gw = await start((req, res) =>
      req.body.model === "model/primary"
        ? sendSse(res, [{ data: { choices: [{ delta: { content: "Partial" }, finish_reason: null }] } }])
        : sendJson(res, 200, chatReply("Full title")),
    );
    const result = await new TextCompleter(roomy).complete(target(gw.baseUrl, { textWireApi: "chat-completions" }), "x", call());
    expect(result).toMatchObject({ text: "Full title", model: "model/fallback" });
    expect(result.attempts[0]!.message).toBe("stream ended before [DONE]");
  });

  it("accepts a chat stream that ends with a stop finish_reason but no [DONE]", () => {
    const body = `data: ${JSON.stringify({ choices: [{ delta: { content: "Done" }, finish_reason: "stop" }] })}\n\n`;
    expect(parseSse(body)).toBe("Done");
  });

  it("fails over on chat JSON and SSE replies truncated by finish_reason length", async () => {
    const gw = await start((req, res) =>
      req.body.model === "model/primary"
        ? sendJson(res, 200, { choices: [{ message: { content: "Cut off" }, finish_reason: "length" }] })
        : sendJson(res, 200, chatReply("Full title")),
    );
    const result = await new TextCompleter(roomy).complete(target(gw.baseUrl, { textWireApi: "chat-completions" }), "x", call());
    expect(result).toMatchObject({ text: "Full title", model: "model/fallback" });
    expect(result.attempts[0]!.message).toBe("reply incomplete (finish_reason length)");
    expect(() =>
      parseSse(`data: ${JSON.stringify({ choices: [{ delta: { content: "Cut" }, finish_reason: "length" }] })}\n\ndata: [DONE]\n\n`),
    ).toThrow(/finish_reason length/u);
  });

  it("stops on a content-filtered reply instead of asking the next model", async () => {
    const replies = [
      (res: Parameters<GatewayHandler>[1]) =>
        sendJson(res, 200, { choices: [{ message: { content: "Partial" }, finish_reason: "content_filter" }] }),
      (res: Parameters<GatewayHandler>[1]) =>
        sendSse(res, [
          { data: { choices: [{ delta: { content: "Partial" }, finish_reason: null }] } },
          { data: { choices: [{ delta: {}, finish_reason: "content_filter" }] } },
          { data: "[DONE]" },
        ]),
      (res: Parameters<GatewayHandler>[1]) =>
        sendJson(res, 200, { ...responsesReply("Partial"), status: "incomplete", incomplete_details: { reason: "content_filter" } }),
      (res: Parameters<GatewayHandler>[1]) =>
        sendSse(res, [
          { event: "response.output_text.delta", data: { type: "response.output_text.delta", delta: "Partial" } },
          {
            event: "response.incomplete",
            data: { type: "response.incomplete", response: { status: "incomplete", incomplete_details: { reason: "content_filter" } } },
          },
        ]),
    ];
    for (const reply of replies) {
      const gw = await start((_req, res) => reply(res));
      const error = await failure(
        new TextCompleter(roomy).complete(target(gw.baseUrl, { textModels: ["a", "b", "c"] }), "x", call()),
      );
      expect(gw.requests).toHaveLength(1);
      expect(error.message).toContain("reply blocked by the content filter");
      expect(error.message).not.toContain("Partial");
      await gw.close();
      gateway = undefined;
    }
  });

  it("fails over when a 200 reply breaks off mid-body", async () => {
    const gw = await start((req, res) => {
      if (req.body.model !== "model/primary") return sendJson(res, 200, responsesReply("Full title"));
      res.writeHead(200, { "content-type": "application/json" });
      // Cut the connection once the partial body has left the server.
      res.write('{"output":[{"type":"message","content":[{"type":"output_text","text":"Par', () => res.destroy());
    });
    const result = await new TextCompleter(roomy).complete(target(gw.baseUrl), "x", call());
    expect(result).toMatchObject({ text: "Full title", model: "model/fallback" });
    expect(result.attempts[0]!.message).toMatch(/^reply was interrupted/u);
  });
});

describe("isModelSpecificRejection", () => {
  it("uses structured code and param before the message", () => {
    expect(
      isModelSpecificRejection(
        JSON.stringify({ error: { message: "Deployment is unavailable", code: "model_not_found", param: "model" } }),
      ),
    ).toBe(true);
    expect(isModelSpecificRejection(JSON.stringify({ error: { message: "Bad value", code: "unsupported_value", param: "reasoning.effort" } }))).toBe(true);
    expect(isModelSpecificRejection(JSON.stringify({ error: { message: "model is unsupported here", param: "messages" } }))).toBe(false);
    expect(isModelSpecificRejection(JSON.stringify({ error: { message: "unknown model", code: "invalid_json" } }))).toBe(false);
    // Numeric codes only repeat the status and fall through to the message check.
    expect(
      isModelSpecificRejection(JSON.stringify({ error: { message: "Unsupported parameter: reasoning.effort", code: 400 } })),
    ).toBe(true);
    expect(isModelSpecificRejection(JSON.stringify({ error: { message: "Unsupported parameter: reasoning.effort", code: "422" } }))).toBe(true);
    expect(isModelSpecificRejection(JSON.stringify({ error: { message: "Malformed JSON body", code: 400 } }))).toBe(false);
  });

  it("uses a narrow message heuristic without structured fields", () => {
    expect(isModelSpecificRejection(JSON.stringify({ error: { message: "Unsupported charset for Content-Type" } }))).toBe(false);
    expect(isModelSpecificRejection(JSON.stringify({ error: { message: "Malformed JSON body" } }))).toBe(false);
    expect(isModelSpecificRejection(JSON.stringify({ error: { message: "Unsupported parameter: 'reasoning.effort'" } }))).toBe(true);
    expect(isModelSpecificRejection(JSON.stringify({ error: { message: "The model `x` does not exist" } }))).toBe(true);
    expect(isModelSpecificRejection(`${"y".repeat(300)} model codex/x is not supported`)).toBe(true);
  });
});

describe("TextCompleter: model retry policy", () => {
  for (const status of [404, 429, 500, 502, 503, 504]) {
    it(`fails over to the next model on HTTP ${status}`, async () => {
      const gw = await start((req, res) =>
        req.body.model === "model/primary"
          ? sendJson(res, status, { error: { message: `primary ${status}` } })
          : sendJson(res, 200, responsesReply("from fallback")),
      );
      const result = await new TextCompleter(roomy).complete(target(gw.baseUrl), "x", call());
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
    const result = await new TextCompleter(roomy).complete(target(gw.baseUrl), "x", call());
    expect(result.model).toBe("model/fallback");
    expect(result.attempts[0]!.message).toBe("empty reply");
  });

  it("fails over on a model-specific unsupported-parameter 400", async () => {
    const gw = await start((req, res) =>
      req.body.model === "model/primary"
        ? sendJson(res, 400, { error: { message: "Unsupported parameter: 'reasoning.effort'" } })
        : sendJson(res, 200, responsesReply("from fallback")),
    );
    const result = await new TextCompleter(roomy).complete(target(gw.baseUrl), "x", call());
    expect(result.model).toBe("model/fallback");
  });

  it("stops on a content-filtered prompt (HTTP 400, code content_filter) without negotiation or failover", async () => {
    const gw = await start((_req, res) =>
      sendJson(res, 400, { error: { code: "content_filter", message: "The prompt was filtered", param: "prompt" } }),
    );
    const error = await failure(
      new TextCompleter(roomy).complete(target(gw.baseUrl, { textWireApi: "auto", textModels: ["a", "b", "c"] }), "x", call()),
    );
    expect(gw.requests).toHaveLength(1);
    expect(error.message).toContain("HTTP 400 prompt blocked by the content filter (The prompt was filtered)");
  });

  it("fails over on 501 with a fixed protocol", async () => {
    const gw = await start((req, res) =>
      req.body.model === "model/primary"
        ? sendJson(res, 501, { error: "Not Implemented" })
        : sendJson(res, 200, responsesReply("from fallback")),
    );
    const result = await new TextCompleter(roomy).complete(target(gw.baseUrl, { textWireApi: "responses" }), "x", call());
    expect(result).toMatchObject({ text: "from fallback", model: "model/fallback" });
    expect(gw.requests).toHaveLength(2);
  });

  it("fails over on a 400 with a numeric code and an unsupported-parameter message", async () => {
    const gw = await start((req, res) =>
      req.body.model === "model/primary"
        ? sendJson(res, 400, { error: { message: "Unsupported parameter: reasoning.effort", code: 400 } })
        : sendJson(res, 200, responsesReply("from fallback")),
    );
    const result = await new TextCompleter(roomy).complete(target(gw.baseUrl), "x", call());
    expect(result.model).toBe("model/fallback");
  });

  it("fails over on a 422 whose structured code names the model", async () => {
    const gw = await start((req, res) =>
      req.body.model === "model/primary"
        ? sendJson(res, 422, { error: { message: "Deployment is unavailable", code: "model_not_found", param: "model" } })
        : sendJson(res, 200, responsesReply("from fallback")),
    );
    const result = await new TextCompleter(roomy).complete(target(gw.baseUrl), "x", call());
    expect(result.model).toBe("model/fallback");
  });

  for (const [status, body] of [
    [413, { error: { message: "Request too large" } }],
    [400, { error: { message: "Malformed JSON body" } }],
    [400, { error: { message: "Unsupported charset for Content-Type" } }],
    [410, { error: "gone" }],
  ] as const) {
    it(`does not resend a permanent HTTP ${status} to the other models`, async () => {
      const gw = await start((_req, res) => sendJson(res, status, body));
      const error = await failure(
        new TextCompleter(roomy).complete(target(gw.baseUrl, { textModels: ["a", "b", "c"] }), "x", call()),
      );
      expect(gw.requests).toHaveLength(1);
      expect(error.attempts).toHaveLength(1);
      expect(error.message).toContain(`HTTP ${status}`);
    });
  }

  it("does not resend after a redirect", async () => {
    const gw = await start((_req, res) => {
      res.writeHead(307, { location: "https://elsewhere.example.com/v1/responses" });
      res.end();
    });
    const error = await failure(new TextCompleter(roomy).complete(target(gw.baseUrl, { textModels: ["a", "b", "c"] }), "x", call()));
    expect(error.message).toContain("HTTP 307 redirect");
    expect(gw.requests).toHaveLength(1);
  });

  it("stops on a connection failure instead of trying every model", async () => {
    let calls = 0;
    const error = await failure(
      new TextCompleter({
        fetchImpl: async () => {
          calls += 1;
          throw new TypeError("fetch failed");
        },
      }).complete(target("https://gateway.example.com/v1"), "x", call()),
    );
    expect(calls).toBe(1);
    expect(error.message).toContain("fetch failed");
  });

  it("reports every failed model when all fail with retryable errors", async () => {
    const gw = await start((_req, res) => sendJson(res, 503, { error: "busy" }));
    const error = await failure(new TextCompleter(roomy).complete(target(gw.baseUrl), "x", call()));
    expect(error.message).toContain("model/primary via responses: HTTP 503 (busy)");
    expect(error.message).toContain("model/fallback via responses: HTTP 503 (busy)");
    expect(error.attempts).toHaveLength(2);
  });
});

describe("TextCompleter: authentication failures", () => {
  it("stops on 401 without failing over", async () => {
    const gw = await start((_req, res) => sendJson(res, 401, { error: { message: "invalid key" } }));
    const error = await failure(new TextCompleter(roomy).complete(target(gw.baseUrl), "x", call()));
    expect(error.message).toContain("HTTP 401 (invalid key)");
    expect(gw.requests).toHaveLength(1);
  });

  it("stops on 403 with a stalled body after the headers arrive", async () => {
    const gw = await start((_req, res) => {
      res.writeHead(403, { "content-type": "application/json" });
      res.write('{"error":{"message":"forbi');
    });
    // The body never ends: the call must settle at the body-read limit (2.5 s, moved by hand), not wait for more.
    useFakeTime();
    const timers = watchTimers();
    const pending = track(
      new TextCompleter({ ...roomy, errorBodyTimeoutMs: 2500 }).complete(target(gw.baseUrl, { textModels: ["a", "b", "c"] }), "x", call()),
    );
    await whileRunning(pending, eventually(() => timers.count(2500) === 1, "the body read to start"));
    await vi.advanceTimersByTimeAsync(2499);
    expect(pending.outcome().done).toBe(false);
    await vi.advanceTimersByTimeAsync(1);
    await eventually(() => pending.outcome().done, "the call to settle at the body-read limit", 5000);
    const outcome = await pending.settled;
    expect(outcome.ok).toBe(false);
    const error = (outcome as { error: GatewayCompletionError }).error;
    expect(error).toBeInstanceOf(GatewayCompletionError);
    expect(error.attempts).toHaveLength(1);
    expect(error.attempts[0]).toMatchObject({ status: 403, ok: false });
    expect(gw.requests).toHaveLength(1);
  });

  it("stops on 401 with an oversized body", async () => {
    const gw = await start((_req, res) => {
      res.writeHead(401, { "content-type": "text/plain" });
      res.end("x".repeat(2 * 1024 * 1024));
    });
    const error = await failure(new TextCompleter(roomy).complete(target(gw.baseUrl, { textModels: ["a", "b", "c"] }), "x", call()));
    expect(error.attempts).toHaveLength(1);
    expect(error.attempts[0]!.status).toBe(401);
    expect(gw.requests).toHaveLength(1);
  });
});

describe("TextCompleter: secret redaction", () => {
  it("redacts the key before shortening an error detail", () => {
    for (let offset = 150; offset <= 200; offset += 1) {
      const body = JSON.stringify({ error: { message: `${"e".repeat(offset)}${API_KEY} tail` } });
      const detail = errorDetail(body, API_KEY);
      expect(detail).not.toContain(API_KEY.slice(0, 8));
    }
  });

  it("redacts a key that is cut off at the end of the text", () => {
    expect(redactSecret(`token ${API_KEY.slice(0, 12)}`, API_KEY)).toBe("token ***");
    expect(redactSecret(`a ${API_KEY} b ${API_KEY}`, API_KEY)).toBe("a *** b ***");
  });

  it("redacts an echoed key in error messages and successful text", async () => {
    const gw = await start((req, res) =>
      req.body.model === "model/primary"
        ? sendJson(res, 500, { error: { message: `${"x".repeat(190)} key=${API_KEY}` } })
        : sendJson(res, 200, responsesReply(`Title with ${API_KEY} inside`)),
    );
    const result = await new TextCompleter(roomy).complete(target(gw.baseUrl), "x", call());
    expect(result.text).toBe("Title with *** inside");
    expect(JSON.stringify(result)).not.toContain(API_KEY.slice(0, 8));
  });
});

describe("TextCompleter: time budget", () => {
  // Time is moved by hand: the hanging requests are real, the clock is not, so
  // the shares of the budget are exact whatever the machine is doing.
  const hangingRequests = (reply: (model: string, res: ServerResponse) => boolean = () => false) => {
    const seen: string[] = [];
    const handler: GatewayHandler = (req, res) => {
      const model = String(req.body.model);
      seen.push(model);
      if (!reply(model, res)) hang();
    };
    return { seen, handler };
  };

  it("stops a hanging first model in time for the fallback", async () => {
    const { seen, handler } = hangingRequests((model, res) => {
      if (model === "model/primary") return false;
      sendJson(res, 200, responsesReply("from fallback"));
      return true;
    });
    const gw = await start(handler);
    useFakeTime();
    const started = Date.now();
    const pending = track(new TextCompleter(fast).complete(target(gw.baseUrl), "x", call()));
    await whileRunning(pending, eventually(() => seen.length === 1, "the first model's request"));
    // The first model gets half of budget - margin = 1000 ms, not all 2000 ms.
    await vi.advanceTimersByTimeAsync(1000);
    const result = await settledValue(pending);
    expect(result.model).toBe("model/fallback");
    expect(result.attempts[0]).toMatchObject({ ok: false, message: "timed out after 1000 ms", durationMs: 1000 });
    expect(Date.now() - started).toBe(1000);
  });

  it("reaches a healthy third model after two hanging ones", async () => {
    const { seen, handler } = hangingRequests((model, res) => {
      if (model !== "model/third") return false;
      sendJson(res, 200, responsesReply("from third"));
      return true;
    });
    const gw = await start(handler);
    useFakeTime();
    const pending = track(
      new TextCompleter(fast).complete(
        target(gw.baseUrl, { textModels: ["model/one", "model/two", "model/third"] }),
        "x",
        call(),
      ),
    );
    // Each hanging model gets a third, then half, of what is left of the 2000 ms.
    await whileRunning(pending, eventually(() => seen.length === 1, "the first request"));
    await vi.advanceTimersByTimeAsync(667);
    await whileRunning(pending, eventually(() => seen.length === 2, "the second request"));
    await vi.advanceTimersByTimeAsync(667);
    const result = await settledValue(pending);
    expect(result).toMatchObject({ text: "from third", model: "model/third" });
    expect(seen).toEqual(["model/one", "model/two", "model/third"]);
    expect(result.attempts.map((attempt) => attempt.ok)).toEqual([false, false, true]);
  });

  it("gives up within the budget when every model hangs", async () => {
    const { seen, handler } = hangingRequests();
    const gw = await start(handler);
    useFakeTime();
    const started = Date.now();
    const pending = track(failure(new TextCompleter(fast).complete(target(gw.baseUrl), "x", call())));
    await whileRunning(pending, eventually(() => seen.length === 1, "the first request"));
    await vi.advanceTimersByTimeAsync(1000);
    await whileRunning(pending, eventually(() => seen.length === 2, "the second request"));
    await vi.advanceTimersByTimeAsync(1000);
    await settledValue(pending);
    expect(seen).toEqual(["model/primary", "model/fallback"]);
    // Everything ended at the deadline, a full margin ahead of the budget.
    expect(Date.now() - started).toBe(2000);
    expect(Date.now() - started).toBeLessThan(fast.budgetMs);
  });

  it("ends before the budget on the real clock when every model hangs", async () => {
    // The tests above move time by hand and so cannot see a timer that runs late; this one runs
    // on the real clock. Its bound is a speed measure: tight on a quiet machine (BB_PERF_STRICT=1).
    const { handler } = hangingRequests();
    const gw = await start(handler);
    const startedAt = Date.now();
    await failure(new TextCompleter(fast).complete(target(gw.baseUrl), "x", call()));
    expect(Date.now() - startedAt).toBeGreaterThanOrEqual(1900);
    expect(Date.now() - startedAt).toBeLessThan(perfLimit(fast.budgetMs, 30_000));
  });

  it("counts the budget from startedAt, not from the call", async () => {
    const { seen, handler } = hangingRequests();
    const gw = await start(handler);
    useFakeTime();
    const callAt = Date.now();
    const pending = track(
      failure(new TextCompleter(fast).complete(target(gw.baseUrl), "x", { ...call(), startedAt: callAt - 1000 })),
    );
    // Only 2000 - 1000 = 1000 ms were left when complete() was called: 500 ms per model.
    await whileRunning(pending, eventually(() => seen.length === 1, "the first request"));
    await vi.advanceTimersByTimeAsync(500);
    await whileRunning(pending, eventually(() => seen.length === 2, "the second request"));
    await vi.advanceTimersByTimeAsync(500);
    await settledValue(pending);
    expect(Date.now() - callAt).toBe(1000);
  });
});

describe("TextCompleter: auto wire API", () => {
  it("retries the same model on /chat/completions when /responses is missing and remembers it for that model", async () => {
    const gw = await start((req, res) =>
      req.path === "/v1/responses"
        ? sendJson(res, 404, { error: { message: "Not Found" } })
        : sendJson(res, 200, chatReply("via chat")),
    );
    const completer = new TextCompleter(roomy);
    const first = await completer.complete(target(gw.baseUrl, { textWireApi: "auto" }), "x", call());
    expect(first).toMatchObject({ text: "via chat", model: "model/primary", wireApi: "chat-completions" });
    expect(gw.requests.map((request) => request.path)).toEqual(["/v1/responses", "/v1/chat/completions"]);

    const second = await completer.complete(target(gw.baseUrl, { textWireApi: "auto" }), "x", call());
    expect(second.wireApi).toBe("chat-completions");
    expect(gw.requests.map((request) => request.path)).toEqual([
      "/v1/responses",
      "/v1/chat/completions",
      "/v1/chat/completions",
    ]);
  });

  it("keeps the preference per model, so a Responses-only model still gets /responses", async () => {
    const gw = await start((req, res) => {
      const chatOnly = req.body.model === "chat-only";
      if (req.path === "/v1/responses") {
        return chatOnly ? sendJson(res, 404, { error: "no responses for this model" }) : sendJson(res, 200, responsesReply("via responses"));
      }
      return chatOnly ? sendJson(res, 200, chatReply("via chat")) : sendJson(res, 404, { error: "no chat for this model" });
    });
    const completer = new TextCompleter(roomy);
    await completer.complete(target(gw.baseUrl, { textWireApi: "auto", textModels: ["chat-only"] }), "x", call());
    const result = await completer.complete(
      target(gw.baseUrl, { textWireApi: "auto", textModels: ["responses-only"] }),
      "x",
      call(),
    );
    expect(result).toMatchObject({ text: "via responses", wireApi: "responses" });
    expect(gw.requests.at(-1)!.path).toBe("/v1/responses");
  });

  it("tries /responses again when the remembered /chat/completions fails, and forgets the preference", async () => {
    let responsesAvailable = false;
    const gw = await start((req, res) => {
      if (req.path === "/v1/responses") {
        return responsesAvailable ? sendJson(res, 200, responsesReply("via responses")) : sendJson(res, 404, { error: "Not Found" });
      }
      return responsesAvailable ? sendJson(res, 404, { error: "Not Found" }) : sendJson(res, 200, chatReply("via chat"));
    });
    const completer = new TextCompleter(roomy);
    const auto = target(gw.baseUrl, { textWireApi: "auto", textModels: ["model/primary"] });
    expect((await completer.complete(auto, "x", call())).wireApi).toBe("chat-completions");

    responsesAvailable = true;
    const recovered = await completer.complete(auto, "x", call());
    expect(recovered).toMatchObject({ text: "via responses", wireApi: "responses" });
    expect(gw.requests.slice(2).map((request) => request.path)).toEqual(["/v1/chat/completions", "/v1/responses"]);

    await completer.complete(auto, "x", call());
    expect(gw.requests.at(-1)!.path).toBe("/v1/responses");
  });

  it("moves to the next model when both endpoints reject the first one", async () => {
    const gw = await start((req, res) =>
      req.body.model === "model/primary"
        ? sendJson(res, 404, { error: { message: "unknown model" } })
        : sendJson(res, 200, responsesReply("second model")),
    );
    const result = await new TextCompleter(roomy).complete(target(gw.baseUrl, { textWireApi: "auto" }), "x", call());
    expect(result).toMatchObject({ model: "model/fallback", wireApi: "responses" });
    expect(gw.requests.map((request) => `${request.body.model as string} ${request.path}`)).toEqual([
      "model/primary /v1/responses",
      "model/primary /v1/chat/completions",
      "model/fallback /v1/responses",
    ]);
  });

  it("keeps the retryable 404 when the alternate endpoint is only unavailable (405)", async () => {
    const gw = await start((req, res) => {
      if (req.body.model !== "model/primary") return sendJson(res, 200, responsesReply("from fallback"));
      return req.path === "/v1/responses"
        ? sendJson(res, 404, { error: { message: "model not found" } })
        : sendJson(res, 405, { error: "Method Not Allowed" });
    });
    const result = await new TextCompleter(roomy).complete(target(gw.baseUrl, { textWireApi: "auto" }), "x", call());
    expect(result).toMatchObject({ text: "from fallback", model: "model/fallback" });
    expect(gw.requests.map((request) => `${request.body.model as string} ${request.path}`)).toEqual([
      "model/primary /v1/responses",
      "model/primary /v1/chat/completions",
      "model/fallback /v1/responses",
    ]);
  });

  for (const unavailable of [404, 405, 501]) {
    it(`keeps a permanent 400 terminal when the alternate endpoint answers ${unavailable}`, async () => {
      const gw = await start((req, res) =>
        req.path === "/v1/responses"
          ? sendJson(res, 400, { error: { message: "Unsupported charset for Content-Type" } })
          : sendJson(res, unavailable, { error: "Route not found" }),
      );
      const error = await failure(
        new TextCompleter(roomy).complete(target(gw.baseUrl, { textWireApi: "auto", textModels: ["a", "b", "c"] }), "x", call()),
      );
      expect(gw.requests.map((request) => `${request.body.model as string} ${request.path}`)).toEqual([
        "a /v1/responses",
        "a /v1/chat/completions",
      ]);
      expect(error.message).toContain("HTTP 400 (Unsupported charset for Content-Type)");
    });
  }

  it("moves on when /responses is missing (405) and /chat/completions does not know the model (404)", async () => {
    const gw = await start((req, res) => {
      if (req.path === "/v1/responses") return sendJson(res, 405, { error: "Method Not Allowed" });
      return req.body.model === "model/primary"
        ? sendJson(res, 404, { error: "model not found" })
        : sendJson(res, 200, chatReply("from fallback"));
    });
    const result = await new TextCompleter(roomy).complete(target(gw.baseUrl, { textWireApi: "auto" }), "x", call());
    expect(result).toMatchObject({ text: "from fallback", model: "model/fallback" });
  });

  it("moves on when /responses answers 501 for the model (param model) and /chat/completions is 405", async () => {
    const gw = await start((req, res) => {
      if (req.body.model !== "model/primary") return sendJson(res, 200, responsesReply("from fallback"));
      return req.path === "/v1/responses"
        ? sendJson(res, 501, { error: { message: "Backend for this model is not implemented", param: "model" } })
        : sendJson(res, 405, { error: "Method Not Allowed" });
    });
    const result = await new TextCompleter(roomy).complete(target(gw.baseUrl, { textWireApi: "auto" }), "x", call());
    expect(result).toMatchObject({ text: "from fallback", model: "model/fallback" });
    expect(gw.requests.map((request) => `${request.body.model as string} ${request.path}`)).toEqual([
      "model/primary /v1/responses",
      "model/primary /v1/chat/completions",
      "model/fallback /v1/responses",
    ]);
  });

  it("stops when neither endpoint exists (405 and 501)", async () => {
    const gw = await start((req, res) =>
      req.path === "/v1/responses" ? sendJson(res, 405, { error: "Method Not Allowed" }) : sendJson(res, 501, { error: "Not Implemented" }),
    );
    await failure(new TextCompleter(roomy).complete(target(gw.baseUrl, { textWireApi: "auto" }), "x", call()));
    expect(gw.requests).toHaveLength(2);
  });

  it("stops when the alternate endpoint redirects", async () => {
    const gw = await start((req, res) => {
      if (req.path === "/v1/responses") return sendJson(res, 404, { error: "model not found" });
      res.writeHead(302, { location: "https://elsewhere.example.com/" });
      res.end();
    });
    await failure(new TextCompleter(roomy).complete(target(gw.baseUrl, { textWireApi: "auto" }), "x", call()));
    expect(gw.requests).toHaveLength(2);
  });

  it("does not try /chat/completions on 429 in auto mode", async () => {
    const gw = await start((req, res) =>
      req.body.model === "model/primary"
        ? sendJson(res, 429, { error: "rate limited" })
        : sendJson(res, 200, responsesReply("second model")),
    );
    const result = await new TextCompleter(roomy).complete(target(gw.baseUrl, { textWireApi: "auto" }), "x", call());
    expect(result.model).toBe("model/fallback");
    expect(gw.requests.map((request) => request.path)).toEqual(["/v1/responses", "/v1/responses"]);
  });
});

describe("TextCompleter: abort", () => {
  it("rejects with the abort reason and does not fail over", async () => {
    let requestSeen: () => void = () => {};
    const seen = new Promise<void>((resolve) => {
      requestSeen = resolve;
    });
    const gw = await start(() => requestSeen());
    const controller = new AbortController();
    const reason = new Error("Timed out after 8000ms");
    // Abort once the first model's request is hanging at the gateway.
    void seen.then(() => controller.abort(reason));
    await expect(new TextCompleter(roomy).complete(target(gw.baseUrl), "x", { signal: controller.signal })).rejects.toBe(reason);
    expect(gw.requests).toHaveLength(1);
  });

  it("rejects with a non-Error abort reason as-is", async () => {
    const gw = await start((_req, res) => sendJson(res, 200, responsesReply("x")));
    const controller = new AbortController();
    controller.abort("stopped by user");
    await expect(new TextCompleter(roomy).complete(target(gw.baseUrl), "x", { signal: controller.signal })).rejects.toBe(
      "stopped by user",
    );
    expect(gw.requests).toHaveLength(0);
  });

  it("does not send a request when the signal is already aborted", async () => {
    const gw = await start((_req, res) => sendJson(res, 200, responsesReply("x")));
    const controller = new AbortController();
    controller.abort();
    await expect(new TextCompleter(roomy).complete(target(gw.baseUrl), "x", { signal: controller.signal })).rejects.toThrow();
    expect(gw.requests).toHaveLength(0);
  });
});
