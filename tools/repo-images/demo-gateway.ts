// A tiny OpenAI-compatible gateway for tools/repo-images.ts: it answers bb's
// sample prompts and one dictation with fixed, neutral text, so the images
// show real results that went through the plugin.

import { createServer, type IncomingMessage, type ServerResponse } from "node:http";
import type { AddressInfo } from "node:net";

/** What the demo gateway answers. */
export const DEMO_REPLIES = {
  /** bb's thread-title sample asks for a title of a dark mode task. */
  title: "Dark mode toggle in settings",
  /** bb's commit-message sample is a diff that adds a dark mode toggle. */
  commit: "feat: add a dark mode toggle that remembers the choice",
  transcript: "Add a health check endpoint to the API server and document it in the README.",
} as const;

const MAX_BODY_BYTES = 8 * 1024 * 1024;

export interface DemoGateway {
  /** API root for the plugin's `baseUrl`, e.g. `http://127.0.0.1:41234/v1`. */
  baseUrl: string;
  /** Requests answered, by kind. */
  served: { title: number; commit: number; transcript: number };
  /** Requests it refused (wrong key, unknown path or prompt). */
  refused: string[];
  close(): Promise<void>;
}

/** The kind of a text prompt, from bb's sample prompts. */
export function promptKind(body: string): "title" | "commit" | null {
  if (/Write a concise git commit message/u.test(body)) return "commit";
  if (/titles? for coding tasks/iu.test(body)) return "title";
  return null;
}

function readBody(req: IncomingMessage): Promise<Buffer | null> {
  return new Promise((resolve) => {
    const chunks: Buffer[] = [];
    let total = 0;
    req.on("data", (chunk: Buffer) => {
      total += chunk.length;
      if (total <= MAX_BODY_BYTES) chunks.push(chunk);
    });
    req.on("end", () => resolve(total > MAX_BODY_BYTES ? null : Buffer.concat(chunks)));
    req.on("error", () => resolve(null));
  });
}

function json(res: ServerResponse, status: number, value: unknown): void {
  res.writeHead(status, { "content-type": "application/json" });
  res.end(JSON.stringify(value));
}

/** Starts the demo gateway on a random loopback port; it accepts only `apiKey`. */
export async function startDemoGateway(apiKey: string): Promise<DemoGateway> {
  const served = { title: 0, commit: 0, transcript: 0 };
  const refused: string[] = [];
  const server = createServer((req, res) => {
    void (async () => {
      const path = (req.url ?? "").split("?")[0] ?? "";
      const body = await readBody(req);
      const refuse = (status: number, message: string) => {
        refused.push(`${req.method} ${path}: ${message}`);
        json(res, status, { error: { message } });
      };
      if (req.headers.authorization !== `Bearer ${apiKey}`) return refuse(401, "unknown key");
      if (req.method !== "POST" || body === null) return refuse(400, "expected a POST with a body");
      if (path === "/v1/audio/transcriptions") {
        served.transcript += 1;
        return json(res, 200, { text: DEMO_REPLIES.transcript });
      }
      if (path !== "/v1/responses" && path !== "/v1/chat/completions") return refuse(404, "unknown path");
      const kind = promptKind(body.toString("utf8"));
      if (kind === null) return refuse(400, "not one of bb's sample prompts");
      served[kind] += 1;
      const text = DEMO_REPLIES[kind];
      if (path === "/v1/responses") {
        return json(res, 200, {
          id: `resp_demo_${served[kind]}`,
          object: "response",
          status: "completed",
          output: [{ type: "message", role: "assistant", content: [{ type: "output_text", text }] }],
        });
      }
      return json(res, 200, {
        id: `chatcmpl_demo_${served[kind]}`,
        object: "chat.completion",
        choices: [{ index: 0, finish_reason: "stop", message: { role: "assistant", content: text } }],
      });
    })();
  });
  await new Promise<void>((resolve, reject) => {
    server.once("error", reject);
    server.listen(0, "127.0.0.1", () => resolve());
  });
  const { port } = server.address() as AddressInfo;
  return {
    baseUrl: `http://127.0.0.1:${port}/v1`,
    served,
    refused,
    close: () =>
      new Promise((resolve) => {
        server.closeAllConnections();
        server.close(() => resolve());
      }),
  };
}
