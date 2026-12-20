// The only way tools/repo-images.ts reaches bb: a loopback proxy that
// forwards to one verified port and refuses every redirect, so neither the
// bb CLI nor Chrome can be sent on to another bb (such as 38886), whatever
// the server answers.
//
// Two ways in, one way out:
// - as the bb CLI's server (`BB_SERVER_URL=<origin>`): origin-form requests;
// - as Chrome's only proxy (`--proxy-server=<origin>`, loopback included):
//   absolute-form requests and CONNECT tunnels (WebSockets), accepted only
//   for `http://127.0.0.1:<port>`; anything else gets 403 and never leaves.
// Whatever comes in goes out to 127.0.0.1:<port> only.

import { Agent, createServer, request, type IncomingHttpHeaders, type IncomingMessage, type OutgoingHttpHeaders } from "node:http";
import net, { type AddressInfo } from "node:net";

import { REFUSED_PORTS } from "./checks.js";

export interface GuardProxy {
  /** Origin for `BB_SERVER_URL` and Chrome's `--proxy-server`, e.g. `http://127.0.0.1:41234`. */
  origin: string;
  /** The one origin it forwards to, `http://127.0.0.1:<port>`. */
  target: string;
  /** Redirects and failed upgrades it refused, as "<method> <path>: <status>". */
  refused: string[];
  /** Destinations it would not proxy (another host or port), as "<method> <destination>". */
  blocked: string[];
  close(): Promise<void>;
}

const HOP_BY_HOP = new Set(["connection", "keep-alive", "proxy-connection", "proxy-authorization", "transfer-encoding", "upgrade", "te", "trailer"]);

/** Request headers for the target: Host, Origin and Referer name the target, not the proxy. */
function targetHeaders(headers: IncomingHttpHeaders, proxyOrigin: string, targetOrigin: string, keepUpgrade: boolean): OutgoingHttpHeaders {
  const out: OutgoingHttpHeaders = {};
  for (const [name, value] of Object.entries(headers)) {
    if (value === undefined || name === "proxy-connection" || name === "proxy-authorization" || (!keepUpgrade && HOP_BY_HOP.has(name))) continue;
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

/**
 * Our own connections are direct: never the global agent or global fetch(),
 * which Node 24 routes through HTTP_PROXY when NODE_USE_ENV_PROXY is set.
 */
const direct = () => new Agent({ keepAlive: false });

/** Starts the proxy in front of `127.0.0.1:<port>`; the port must not be one of `REFUSED_PORTS`. */
export async function startGuardProxy(port: number): Promise<GuardProxy> {
  if (!Number.isInteger(port) || port < 1 || port > 65535 || REFUSED_PORTS.has(port)) throw new Error(`the guard proxy refuses port ${port}`);
  const targetOrigin = `http://127.0.0.1:${port}`;
  const targetAuthority = `127.0.0.1:${port}`;
  const refused: string[] = [];
  const blocked: string[] = [];
  let proxyOrigin = "";
  const sockets = new Set<net.Socket>();
  const agent = direct();

  /**
   * The origin-form path of a request, or null when it names another
   * destination. Absolute-form (Chrome as a proxy client) must be the target.
   */
  const pathOf = (req: IncomingMessage): string | null => {
    const raw = req.url ?? "/";
    if (raw.startsWith("/")) return raw;
    let url: URL;
    try {
      url = new URL(raw);
    } catch {
      return null;
    }
    if (url.protocol !== "http:" || url.host !== targetAuthority || url.username !== "" || url.password !== "") return null;
    return `${url.pathname}${url.search}`;
  };
  const block = (req: IncomingMessage) => {
    let destination = req.url ?? "";
    try {
      destination = new URL(destination).origin;
    } catch {}
    blocked.push(`${req.method} ${destination}`);
  };

  const server = createServer((req, res) => {
    const path = pathOf(req);
    if (path === null) {
      block(req);
      res.writeHead(403, { "content-type": "text/plain" });
      res.end("repo-images: this proxy only reaches the verified throwaway bb");
      req.resume();
      return;
    }
    const upstream = request(
      { host: "127.0.0.1", port, agent, method: req.method, path, headers: targetHeaders(req.headers, proxyOrigin, targetOrigin, false) },
      (answer) => {
        const status = answer.statusCode ?? 502;
        if (isRedirect(status)) {
          refused.push(`${req.method} ${path}: ${status}`);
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
  server.on("upgrade", (req: IncomingMessage, client: net.Socket, head: Buffer) => {
    const path = pathOf(req);
    if (path === null) {
      block(req);
      client.end("HTTP/1.1 403 Forbidden\r\nconnection: close\r\ncontent-length: 0\r\n\r\n");
      return;
    }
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
      const lines = [`${req.method} ${path} HTTP/1.1`];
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
        refused.push(`upgrade ${path}: ${status}`);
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

  // CONNECT (Chrome opens WebSockets through a proxy this way): only to the
  // target, and the tunnel is served by this same server, so what runs inside
  // it gets the same checks (no redirects, 101 for upgrades).
  server.on("connect", (req: IncomingMessage, client: net.Socket, head: Buffer) => {
    if (req.url !== targetAuthority) {
      blocked.push(`CONNECT ${req.url ?? ""}`);
      client.end("HTTP/1.1 403 Forbidden\r\nconnection: close\r\ncontent-length: 0\r\n\r\n");
      return;
    }
    client.write("HTTP/1.1 200 Connection Established\r\n\r\n");
    if (head.length > 0) client.unshift(head);
    server.emit("connection", client);
  });

  server.on("connection", (socket: net.Socket) => {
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
    target: targetOrigin,
    refused,
    blocked,
    close: () =>
      new Promise((resolve) => {
        for (const socket of sockets) socket.destroy();
        agent.destroy();
        server.close(() => resolve());
      }),
  };
}

/**
 * A first look at the target without following anything: `GET /` must not
 * answer with a redirect. Our own HTTP calls never follow redirects.
 */
export function preflight(origin: string, timeoutMs = 10_000): Promise<number> {
  const url = new URL(origin);
  const agent = direct();
  return new Promise<number>((resolve, reject) => {
    const req = request({ host: url.hostname, port: url.port, path: "/", method: "GET", agent, timeout: timeoutMs }, (answer) => {
      answer.resume();
      const status = answer.statusCode ?? 0;
      const location = answer.headers.location;
      if (isRedirect(status)) reject(new Error(`${origin} answers / with a redirect (${status}${location ? ` to ${location}` : ""}); refused`));
      else resolve(status);
    });
    req.on("timeout", () => req.destroy(new Error(`${origin} did not answer / within ${timeoutMs} ms`)));
    req.on("error", reject);
    req.end();
  }).finally(() => agent.destroy());
}
