import { createServer, type IncomingMessage, type ServerResponse } from "node:http";
import type { AddressInfo } from "node:net";

export interface RecordedRequest {
  method: string;
  path: string;
  headers: IncomingMessage["headers"];
  /** Parsed JSON body (`{}` for other content types). */
  body: Record<string, unknown>;
  /** Parsed `multipart/form-data` body, when the request has one. */
  form?: FormData;
}

export type GatewayHandler = (
  request: RecordedRequest,
  response: ServerResponse,
) => void | Promise<void>;

export interface FakeGateway {
  /** API root including `/v1`, e.g. `http://127.0.0.1:12345/v1`. */
  baseUrl: string;
  requests: RecordedRequest[];
  close(): Promise<void>;
}

/** A local OpenAI-compatible gateway stand-in; `handler` answers each request. */
export async function startFakeGateway(handler: GatewayHandler): Promise<FakeGateway> {
  const requests: RecordedRequest[] = [];
  const server = createServer((req, res) => {
    const chunks: Buffer[] = [];
    req.on("data", (chunk: Buffer) => chunks.push(chunk));
    req.on("end", () => {
      const buffer = Buffer.concat(chunks);
      const contentType = req.headers["content-type"] ?? "";
      const parse = async (): Promise<RecordedRequest> => {
        const base = { method: req.method ?? "", path: req.url ?? "", headers: req.headers };
        if (contentType.startsWith("multipart/form-data")) {
          const form = await new Request("http://fake.invalid/", {
            method: "POST",
            headers: { "content-type": contentType },
            body: buffer,
          }).formData();
          return { ...base, body: {}, form };
        }
        const raw = buffer.toString("utf8");
        return { ...base, body: raw === "" ? {} : (JSON.parse(raw) as Record<string, unknown>) };
      };
      parse()
        .then((request) => {
          requests.push(request);
          return handler(request, res);
        })
        .catch((error: unknown) => {
          res.statusCode = 599;
          res.end(String(error));
        });
    });
  });
  // Never close an idle keep-alive connection from this side: a client that reuses
  // it at that very moment would see a reset, which is noise on a loaded machine.
  server.keepAliveTimeout = 0;
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const { port } = server.address() as AddressInfo;
  return {
    baseUrl: `http://127.0.0.1:${port}/v1`,
    requests,
    close: () =>
      new Promise<void>((resolve) => {
        server.closeAllConnections();
        server.close(() => resolve());
      }),
  };
}

export function sendJson(res: ServerResponse, status: number, body: unknown): void {
  res.writeHead(status, { "content-type": "application/json" });
  res.end(JSON.stringify(body));
}

export function sendSse(res: ServerResponse, events: Array<{ event?: string; data: unknown }>): void {
  res.writeHead(200, { "content-type": "text/event-stream" });
  for (const { event, data } of events) {
    if (event !== undefined) res.write(`event: ${event}\n`);
    res.write(`data: ${typeof data === "string" ? data : JSON.stringify(data)}\n\n`);
  }
  res.end();
}

/** A Responses API reply with `text` in `output[].content[]`. */
export function responsesReply(text: string, model = "test-model") {
  return {
    id: "resp_1",
    object: "response",
    model,
    output: [
      { type: "reasoning", content: [{ type: "reasoning_text", text: "thinking" }] },
      { type: "message", role: "assistant", content: [{ type: "output_text", text }] },
    ],
  };
}

export function chatReply(text: string) {
  return { id: "chatcmpl_1", object: "chat.completion", choices: [{ index: 0, message: { role: "assistant", content: text } }] };
}

/** Never answers; the request stays open until the client aborts. */
export function hang(): void {}
