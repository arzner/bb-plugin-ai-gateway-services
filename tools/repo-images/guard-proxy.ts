// The only way tools/repo-images.ts reaches bb: a loopback proxy that
// forwards to one verified port and refuses every redirect, so neither the
// bb CLI nor Chrome can be sent on to another bb (such as 38886), whatever
// the server answers.

import { createServer, request, type IncomingHttpHeaders, type OutgoingHttpHeaders } from "node:http";
import net, { type AddressInfo } from "node:net";

import { REFUSED_PORTS } from "./checks.js";

export interface GuardProxy {
  /** Origin the CLI and Chrome use, e.g. `http://127.0.0.1:41234`. */
  origin: string;
  /** Redirects and failed upgrades it refused, as "<method> <path>: <status>". */
  refused: string[];
  close(): Promise<void>;
}

const HOP_BY_HOP = new Set(["connection", "keep-alive", "proxy-connection", "transfer-encoding", "upgrade", "te", "trailer"]);

/** Request headers for the target: Host, Origin and Referer name the target, not the proxy. */
function targetHeaders(headers: IncomingHttpHeaders, proxyOrigin: string, targetOrigin: string, keepUpgrade: boolean): OutgoingHttpHeaders {
  const out: OutgoingHttpHeaders = {};
  for (const [name, value] of Object.entries(headers)) {
    if (value === undefined || (!keepUpgrade && HOP_BY_HOP.has(name))) continue;
    out[name] = value;
  }
  out.host = new URL(targetOrigin).host;
  for (const name of ["origin", "referer"]) {
    const value = out[name];
    if (typeof value === "string" && value.startsWith(proxyOrigin)) out[name] = targetOrigin + value.slice(proxyOrigin.length);
  }
  return out;
}

const isRedirect = (status: number) => status >= 300 && status < 400;

/** Starts the proxy in front of `127.0.0.1:<port>`; the port must not be one of `REFUSED_PORTS`. */
export async function startGuardProxy(port: number): Promise<GuardProxy> {
  if (!Number.isInteger(port) || port < 1 || port > 65535 || REFUSED_PORTS.has(port)) throw new Error(`the guard proxy refuses port ${port}`);
  const targetOrigin = `http://127.0.0.1:${port}`;
  const refused: string[] = [];
  let proxyOrigin = "";
  const sockets = new Set<net.Socket>();

  const server = createServer((req, res) => {
    const upstream = request(
      { host: "127.0.0.1", port, method: req.method, path: req.url, headers: targetHeaders(req.headers, proxyOrigin, targetOrigin, false) },
      (answer) => {
        const status = answer.statusCode ?? 502;
        if (isRedirect(status)) {
          refused.push(`${req.method} ${req.url}: ${status}`);
          answer.resume();
          res.writeHead(502, { "content-type": "text/plain" });
          res.end(`repo-images: bb answered ${status} (a redirect); redirects are refused`);
          return;
        }
        const headers: OutgoingHttpHeaders = {};
        for (const [name, value] of Object.entries(answer.headers)) if (value !== undefined && !HOP_BY_HOP.has(name)) headers[name] = value;
        res.writeHead(status, headers);
        answer.pipe(res);
      },
    );
    upstream.on("error", () => {
      if (!res.headersSent) res.writeHead(502, { "content-type": "text/plain" });
      res.end();
    });
    req.pipe(upstream);
  });

  // WebSocket and other upgrades: only a 101 from the target is passed on.
  server.on("upgrade", (req, client: net.Socket, head: Buffer) => {
    const upstream = net.connect(port, "127.0.0.1");
    sockets.add(upstream);
    upstream.on("close", () => sockets.delete(upstream));
    const fail = () => {
      client.destroy();
      upstream.destroy();
    };
    client.on("error", fail);
    upstream.on("error", fail);
    upstream.on("connect", () => {
      const headers = targetHeaders(req.headers, proxyOrigin, targetOrigin, true);
      const lines = [`${req.method} ${req.url} HTTP/1.1`];
      for (const [name, value] of Object.entries(headers)) for (const item of Array.isArray(value) ? value : [value]) lines.push(`${name}: ${String(item)}`);
      upstream.write(lines.join("\r\n") + "\r\n\r\n");
      if (head.length > 0) upstream.write(head);
    });
    let buffered = Buffer.alloc(0);
    const onData = (chunk: Buffer) => {
      buffered = Buffer.concat([buffered, chunk]);
      const end = buffered.indexOf("\r\n\r\n");
      if (end === -1) {
        if (buffered.length > 64 * 1024) fail();
        return;
      }
      upstream.off("data", onData);
      const status = Number(/^HTTP\/1\.[01] (\d{3})/u.exec(buffered.subarray(0, end).toString("latin1"))?.[1] ?? 0);
      if (status !== 101) {
        refused.push(`upgrade ${req.url}: ${status}`);
        client.end("HTTP/1.1 502 Bad Gateway\r\nconnection: close\r\ncontent-length: 0\r\n\r\n");
        upstream.destroy();
        return;
      }
      client.write(buffered);
      upstream.pipe(client);
      client.pipe(upstream);
    };
    upstream.on("data", onData);
  });
  server.on("connection", (socket) => {
    sockets.add(socket);
    socket.on("close", () => sockets.delete(socket));
  });

  await new Promise<void>((resolve, reject) => {
    server.once("error", reject);
    server.listen(0, "127.0.0.1", () => resolve());
  });
  proxyOrigin = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  return {
    origin: proxyOrigin,
    refused,
    close: () =>
      new Promise((resolve) => {
        for (const socket of sockets) socket.destroy();
        server.close(() => resolve());
      }),
  };
}

/**
 * A first look at the target without following anything: `GET /` must not
 * answer with a redirect. Our own HTTP calls never follow redirects.
 */
export async function preflight(origin: string, timeoutMs = 10_000): Promise<number> {
  const response = await fetch(`${origin}/`, { redirect: "manual", signal: AbortSignal.timeout(timeoutMs) });
  await response.body?.cancel();
  if (isRedirect(response.status) || response.type === "opaqueredirect") {
    throw new Error(`${origin} answers / with a redirect (${response.status}${response.headers.get("location") ? ` to ${response.headers.get("location")}` : ""}); refused`);
  }
  return response.status;
}
