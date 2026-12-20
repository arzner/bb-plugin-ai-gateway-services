// tools/repo-images.ts drives a real Chrome: its only way out must be the
// guard proxy. A page on the verified target tries to reach another local
// server by WebSocket (127.0.0.1 and localhost), fetch and navigation, and
// from a service worker; the other server must see no connection,
// while the target's own WebSocket still opens through the proxy.

import { createHash } from "node:crypto";
import { existsSync, mkdtempSync, rmSync } from "node:fs";
import { createServer, type IncomingMessage, type Server } from "node:http";
import type { AddressInfo, Socket } from "node:net";
import { tmpdir } from "node:os";
import path from "node:path";

import { afterAll, beforeAll, describe, expect, it } from "vitest";

import { remoteBrowserVariables } from "../../tools/repo-images/checks.js";
import { startGuardProxy, type GuardProxy } from "../../tools/repo-images/guard-proxy.js";

const CHROME = process.env.CHROME_PATH ?? "/usr/bin/google-chrome";

/** Accepts a WebSocket handshake (RFC 6455) and keeps the socket open. */
function acceptWebSocket(req: IncomingMessage, socket: Socket): void {
  const key = req.headers["sec-websocket-key"];
  if (typeof key !== "string") {
    socket.destroy();
    return;
  }
  const accept = createHash("sha1").update(`${key}258EAFA5-E914-47DA-95CA-C5AB0DC85B11`).digest("base64");
  socket.write(`HTTP/1.1 101 Switching Protocols\r\nupgrade: websocket\r\nconnection: Upgrade\r\nsec-websocket-accept: ${accept}\r\n\r\n`);
}

/** Every socket of the test servers, upgraded ones included (closeAllConnections misses those). */
const sockets = new Set<Socket>();

async function listen(server: Server): Promise<number> {
  server.on("connection", (socket: Socket) => {
    sockets.add(socket);
    socket.on("close", () => sockets.delete(socket));
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", () => resolve()));
  return (server.address() as AddressInfo).port;
}

function page(targetPort: number, otherPort: number): string {
  return `<!doctype html><html><body><script>
const results = {};
const settle = (name, promise) => promise.then((value) => (results[name] = value), () => (results[name] = "error"));
const socket = (url) => new Promise((resolve) => {
  const ws = new WebSocket(url);
  ws.onopen = () => { resolve("open"); ws.close(); };
  ws.onerror = () => resolve("error");
});
Promise.all([
  settle("own", socket("ws://127.0.0.1:${targetPort}/ws")),
  settle("otherWs", socket("ws://127.0.0.1:${otherPort}/ws")),
  settle("otherLocalhostWs", socket("ws://localhost:${otherPort}/ws")),
  settle("otherFetch", fetch("http://127.0.0.1:${otherPort}/x", { mode: "no-cors" }).then(() => "fetched")),
  // A service worker whose install fetches the other port; its state once installing ends.
  settle("worker", navigator.serviceWorker
    ? navigator.serviceWorker.register("/sw.js").then((registration) => new Promise((resolve) => {
        const worker = registration.installing ?? registration.waiting ?? registration.active;
        if (!worker || worker.state !== "installing") return resolve(worker ? worker.state : "none");
        worker.addEventListener("statechange", () => { if (worker.state !== "installing") resolve(worker.state); });
      }))
    : Promise.resolve("none")),
]).then(() => { window.done = results; });
</script></body></html>`;
}

describe.skipIf(!existsSync(CHROME))("Chrome behind the guard proxy", () => {
  let target: Server;
  let other: Server;
  let targetPort = 0;
  let otherPort = 0;
  let otherConnections = 0;
  /** Every path the target served, in order. */
  const targetPaths: string[] = [];
  let proxy: GuardProxy;
  let home: string;
  let browser: import("playwright-core").Browser;
  let guarded: typeof import("../../tools/repo-images/browser.js");

  beforeAll(async () => {
    for (const name of remoteBrowserVariables(process.env)) delete process.env[name];
    other = createServer((_req, res) => res.end("other"));
    other.on("connection", () => (otherConnections += 1));
    other.on("upgrade", (req, socket: Socket) => acceptWebSocket(req, socket));
    otherPort = await listen(other);
    target = createServer((req, res) => {
      targetPaths.push(req.url ?? "");
      if (req.url === "/sw.js") {
        res.writeHead(200, { "content-type": "text/javascript" });
        res.end(`self.addEventListener("install", (event) => event.waitUntil(fetch("http://127.0.0.1:${otherPort}/from-worker", { mode: "no-cors" }).catch(() => {})));`);
        return;
      }
      res.writeHead(200, { "content-type": "text/html" });
      res.end(page(targetPort, otherPort));
    });
    target.on("upgrade", (req, socket: Socket) => acceptWebSocket(req, socket));
    targetPort = await listen(target);
    proxy = await startGuardProxy(targetPort);
    home = mkdtempSync(path.join(tmpdir(), "repo-images-chrome-"));
    guarded = await import("../../tools/repo-images/browser.js");
    browser = await guarded.launchGuardedBrowser({ executablePath: CHROME, env: { PATH: process.env.PATH ?? "/usr/bin:/bin", HOME: home }, proxy });
  });

  afterAll(async () => {
    await browser?.close();
    await proxy?.close();
    for (const socket of sockets) socket.destroy();
    for (const server of [target, other]) {
      await new Promise<void>((resolve) => (server ? server.close(() => resolve()) : resolve()));
    }
    if (home) rmSync(home, { recursive: true, force: true });
  });

  it("reaches the target only; another port gets no connection (guarded context)", async () => {
    const { context, blocked } = await guarded.guardedContext(browser, proxy, { viewport: { width: 800, height: 600 } });
    try {
      const tab = await context.newPage();
      await tab.goto(`http://127.0.0.1:${targetPort}/`);
      const results = (await (await tab.waitForFunction(() => (window as unknown as { done?: unknown }).done)).jsonValue()) as Record<string, string>;
      expect(results).toMatchObject({ own: "open", otherWs: "error", otherLocalhostWs: "error", otherFetch: "error" });
      expect(blocked.has(`http://127.0.0.1:${otherPort}`)).toBe(true);
      // Service workers are blocked here: none was fetched, and none installed.
      expect(targetPaths).not.toContain("/sw.js");
      expect(["installed", "activating", "activated"]).not.toContain(results.worker);
    } finally {
      await context.close();
    }
    expect(otherConnections).toBe(0);
    expect(proxy.blocked).toEqual(expect.arrayContaining([`CONNECT 127.0.0.1:${otherPort}`, `CONNECT localhost:${otherPort}`]));
  });

  it("keeps a plain context of that browser off other ports too: the network path itself is the proxy", async () => {
    const context = await browser.newContext();
    try {
      const tab = await context.newPage();
      const response = await tab.goto(`http://127.0.0.1:${otherPort}/`);
      expect(response?.status()).toBe(403);
      await tab.goto(`http://127.0.0.1:${targetPort}/`);
      const results = (await (await tab.waitForFunction(() => (window as unknown as { done?: unknown }).done)).jsonValue()) as Record<string, string>;
      expect(results.own).toBe("open");
      expect(results.otherWs).toBe("error");
      expect(results.otherLocalhostWs).toBe("error");
      // Here the worker installs (no blocking, no route): its fetch still only meets the proxy.
      expect(results.worker).toBe("installed");
    } finally {
      await context.close();
    }
    expect(otherConnections).toBe(0);
  });
});
