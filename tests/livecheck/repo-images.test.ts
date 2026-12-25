// tools/repo-images.ts: the bb it may talk to (the --keep marker, the guard
// proxy, the preflight), the text preflight, the demo recording and gateway.

import { spawn, spawnSync } from "node:child_process";
import { chmod, mkdir, mkdtemp, readdir, readFile, rm, symlink, writeFile } from "node:fs/promises";
import { createServer, type IncomingMessage, type ServerResponse } from "node:http";
import { connect, type AddressInfo, type Socket } from "node:net";
import { tmpdir } from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

import { afterEach, beforeEach, describe, expect, it } from "vitest";

import {
  dataDirIdentity,
  holdsHost,
  holdsKeptProject,
  KEPT_MARKER,
  keptProjectName,
  parseKeptMarker,
  publishKeptMarker,
  readKeptMarker,
  stillServing,
  writeKeptMarker,
  type KeptMarker,
} from "../../tools/livecheck/kept-bb.js";
import { checkBase, demoWav, findPrivate, privateValues, proxyVariables, REFUSED_PORTS, remoteBrowserVariables } from "../../tools/repo-images/checks.js";
import { DEMO_REPLIES, promptKind, startDemoGateway } from "../../tools/repo-images/demo-gateway.js";
import { preflight, startGuardProxy } from "../../tools/repo-images/guard-proxy.js";
import { NO_FILE_MODES, NO_SYMLINKS, ON_WINDOWS, posixIt } from "../helpers/platform.js";
import { REGISTER_TS } from "../helpers/register-ts.js";

describe("checkBase", () => {
  it("accepts a loopback throwaway bb", () => {
    expect(checkBase("http://127.0.0.1:39926")).toEqual({ origin: "http://127.0.0.1:39926", port: 39926 });
    expect(checkBase("http://localhost:39926/settings").origin).toBe("http://localhost:39926");
  });

  it.each([...REFUSED_PORTS])("refuses port %i of the bb you work in", (port) => {
    expect(() => checkBase(`http://127.0.0.1:${port}`)).toThrow(/belongs to the bb you work in/u);
    expect(() => checkBase(`http://localhost:${port}/`)).toThrow(/belongs to the bb you work in/u);
  });

  it("refuses a missing URL, another host, https and an implicit port", () => {
    expect(() => checkBase(undefined)).toThrow(/--base/u);
    expect(() => checkBase("not a url")).toThrow(/not a URL/u);
    expect(() => checkBase("http://gateway.example.com:39926")).toThrow(/loopback/u);
    expect(() => checkBase("https://127.0.0.1:39926")).toThrow(/http:\/\//u);
    expect(() => checkBase("http://127.0.0.1")).toThrow(/explicit port/u);
  });
});

describe("private values", () => {
  it("drops short and empty values and duplicates", () => {
    expect(privateValues(["bb", "", undefined, "  ", "workstation-7", "workstation-7", "/home/someone"])).toEqual(["workstation-7", "/home/someone"]);
  });

  it("finds them case-insensitively", () => {
    expect(findPrivate("On Workstation-7 in /HOME/someone/x", ["workstation-7", "/home/someone", "sk-demo-1234"])).toEqual(["workstation-7", "/home/someone"]);
    expect(findPrivate("https://gateway.example.com/v1 [set]", ["sk-demo-1234", "127.0.0.1:41234"])).toEqual([]);
  });
});

describe("remote-browser variables", () => {
  it("names the ones that would make Playwright use another browser", () => {
    expect(
      remoteBrowserVariables({
        SELENIUM_REMOTE_URL: "http://grid",
        SELENIUM_REMOTE_CAPABILITIES: "{}",
        PW_TEST_CONNECT_WS_ENDPOINT: "ws://x",
        PLAYWRIGHT_SERVICE_URL: "wss://y",
        PATH: "/usr/bin",
        CHROME_PATH: "/usr/bin/google-chrome",
      }),
    ).toEqual(["PLAYWRIGHT_SERVICE_URL", "PW_TEST_CONNECT_WS_ENDPOINT", "SELENIUM_REMOTE_CAPABILITIES", "SELENIUM_REMOTE_URL"]);
    expect(remoteBrowserVariables({ PATH: "/usr/bin" })).toEqual([]);
  });
});

describe("demoWav", () => {
  it("is a 16 kHz mono 16-bit WAV of the given length with sound in it", () => {
    const wav = demoWav(1);
    expect(wav.toString("ascii", 0, 4)).toBe("RIFF");
    expect(wav.toString("ascii", 8, 12)).toBe("WAVE");
    expect(wav.readUInt32LE(24)).toBe(16_000);
    expect(wav.readUInt16LE(22)).toBe(1);
    expect(wav.readUInt16LE(34)).toBe(16);
    expect(wav.readUInt32LE(40)).toBe(32_000);
    expect(wav.length).toBe(44 + 32_000);
    let peak = 0;
    for (let offset = 44; offset < wav.length; offset += 2) peak = Math.max(peak, Math.abs(wav.readInt16LE(offset)));
    expect(peak).toBeGreaterThan(10_000);
  });
});

describe("demo gateway", () => {
  it("tells bb's sample prompts apart", () => {
    expect(promptKind("You create concise titles for coding tasks.")).toBe("title");
    expect(promptKind("Write a concise git commit message for the working tree.")).toBe("commit");
    expect(promptKind("Hello")).toBeNull();
  });

  it("answers only its key, with the fixed replies", async () => {
    const gateway = await startDemoGateway("sk-demo-test");
    try {
      const post = (path: string, body: BodyInit, key = "sk-demo-test") =>
        fetch(`${gateway.baseUrl}${path}`, { method: "POST", headers: { authorization: `Bearer ${key}` }, body });
      const title = (await (await post("/responses", JSON.stringify({ input: "titles for coding tasks" }))).json()) as {
        output: Array<{ content: Array<{ text: string }> }>;
      };
      expect(title.output[0]?.content[0]?.text).toBe(DEMO_REPLIES.title);
      const commit = (await (await post("/chat/completions", JSON.stringify({ messages: "Write a concise git commit message" }))).json()) as {
        choices: Array<{ message: { content: string } }>;
      };
      expect(commit.choices[0]?.message.content).toBe(DEMO_REPLIES.commit);
      const form = new FormData();
      form.set("model", "codex/transcribe");
      form.set("file", new Blob([new Uint8Array(demoWav(0.1))], { type: "audio/wav" }), "dictation.wav");
      expect(await (await post("/audio/transcriptions", form)).json()).toEqual({ text: DEMO_REPLIES.transcript });
      expect(gateway.served).toEqual({ title: 1, commit: 1, transcript: 1 });

      expect((await post("/responses", "{}", "sk-other")).status).toBe(401);
      expect((await post("/responses", JSON.stringify({ input: "Hello" }))).status).toBe(400);
      expect((await post("/models", "{}")).status).toBe(404);
      expect(gateway.refused).toHaveLength(3);
    } finally {
      await gateway.close();
    }
  });
});

describe("guard proxy and preflight", () => {
  /** A local server; `hits` counts its connections. */
  async function server(handler: (req: IncomingMessage, res: ServerResponse) => void) {
    const http = createServer(handler);
    let hits = 0;
    http.on("connection", () => (hits += 1));
    await new Promise<void>((resolve) => http.listen(0, "127.0.0.1", () => resolve()));
    const port = (http.address() as AddressInfo).port;
    return {
      port,
      hits: () => hits,
      close: () => new Promise<void>((resolve) => {
        http.closeAllConnections();
        http.close(() => resolve());
      }),
    };
  }

  it.each([...REFUSED_PORTS])("refuses to stand in front of port %i", async (port) => {
    await expect(startGuardProxy(port)).rejects.toThrow(/refuses port/u);
  });

  it("forwards to its one port with Host and Origin naming the target", async () => {
    let seen: IncomingMessage["headers"] = {};
    const target = await server((req, res) => {
      seen = req.headers;
      res.writeHead(200, { "content-type": "text/plain" });
      res.end("ok");
    });
    const proxy = await startGuardProxy(target.port);
    try {
      const response = await fetch(`${proxy.origin}/api/x`, { headers: { origin: proxy.origin } });
      expect(await response.text()).toBe("ok");
      expect(seen.host).toBe(`127.0.0.1:${target.port}`);
      expect(seen.origin).toBe(`http://127.0.0.1:${target.port}`);
      expect(proxy.refused).toEqual([]);
    } finally {
      await proxy.close();
      await target.close();
    }
  });

  it("refuses a redirect to another port, so a client that follows redirects never gets there", async () => {
    const elsewhere = await server((_req, res) => res.end("elsewhere"));
    const target = await server((req, res) => {
      res.writeHead(302, { location: req.url === "/live" ? "http://127.0.0.1:38886/" : `http://127.0.0.1:${elsewhere.port}/` });
      res.end();
    });
    const proxy = await startGuardProxy(target.port);
    try {
      // fetch follows redirects by default, as the bb CLI may.
      const followed = await fetch(`${proxy.origin}/settings`);
      expect(followed.status).toBe(502);
      expect(await followed.text()).toMatch(/redirects are refused/u);
      expect(elsewhere.hits()).toBe(0);
      // The literal protected port: never followed, even by accident.
      const live = await fetch(`${proxy.origin}/live`, { redirect: "manual" });
      expect(live.status).toBe(502);
      expect(live.headers.get("location")).toBeNull();
      expect(proxy.refused).toEqual(["GET /settings: 302", "GET /live: 302"]);
    } finally {
      await proxy.close();
      await target.close();
      await elsewhere.close();
    }
  });

  it("passes an upgrade on only when the target answers 101", async () => {
    const raw = createServer();
    await new Promise<void>((resolve) => raw.listen(0, "127.0.0.1", () => resolve()));
    raw.on("upgrade", (_req, socket: Socket) => socket.end("HTTP/1.1 302 Found\r\nlocation: http://127.0.0.1:38886/\r\ncontent-length: 0\r\n\r\n"));
    const proxy = await startGuardProxy((raw.address() as AddressInfo).port);
    try {
      const reply = await new Promise<string>((resolve, reject) => {
        const socket = connect(Number(new URL(proxy.origin).port), "127.0.0.1", () => {
          socket.write("GET /ws HTTP/1.1\r\nhost: x\r\nconnection: Upgrade\r\nupgrade: websocket\r\n\r\n");
        });
        let data = "";
        socket.on("data", (chunk) => (data += chunk.toString("latin1")));
        socket.on("end", () => resolve(data));
        socket.on("error", reject);
      });
      expect(reply).toMatch(/^HTTP\/1\.1 502/u);
      expect(reply).not.toMatch(/38886/u);
      expect(proxy.refused).toEqual(["upgrade /ws: 302"]);
    } finally {
      await proxy.close();
      raw.closeAllConnections();
      await new Promise<void>((resolve) => raw.close(() => resolve()));
    }
  });

  it("preflight refuses a base that redirects (here to 38886) without following it", async () => {
    const target = await server((_req, res) => {
      res.writeHead(307, { location: "http://127.0.0.1:38886/" });
      res.end();
    });
    try {
      await expect(preflight(`http://127.0.0.1:${target.port}`)).rejects.toThrow(/redirect \(307 to http:\/\/127\.0\.0\.1:38886\/\); refused/u);
    } finally {
      await target.close();
    }
    const plain = await server((_req, res) => res.end("app"));
    try {
      expect(await preflight(`http://127.0.0.1:${plain.port}`)).toBe(200);
    } finally {
      await plain.close();
    }
  });
});

describe("Node's env proxy", () => {
  const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..", "..");

  it("names the proxy variables in any case", () => {
    expect(proxyVariables({ NODE_USE_ENV_PROXY: "1", http_proxy: "x", HTTPS_PROXY: "y", all_proxy: "z", No_Proxy: "w", PATH: "/usr/bin" })).toEqual([
      "HTTPS_PROXY",
      "NODE_USE_ENV_PROXY",
      "No_Proxy",
      "all_proxy",
      "http_proxy",
    ]);
  });

  /** Runs tests/helpers/env-proxy-child.ts with NODE_USE_ENV_PROXY=1 and HTTP_PROXY=<listener>. */
  function child(mode: "control" | "guard", targetPort: number, proxyPort: number): Promise<Record<string, unknown>> {
    const env: Record<string, string> = {};
    for (const [name, value] of Object.entries(process.env)) if (value !== undefined && proxyVariables({ [name]: value }).length === 0) env[name] = value;
    Object.assign(env, { NODE_USE_ENV_PROXY: "1", HTTP_PROXY: `http://127.0.0.1:${proxyPort}`, http_proxy: `http://127.0.0.1:${proxyPort}` });
    const run = spawn(process.execPath, ["--import", REGISTER_TS, path.join(ROOT, "tests", "helpers", "env-proxy-child.ts"), mode, String(targetPort)], {
      cwd: ROOT,
      env,
      stdio: ["ignore", "pipe", "pipe"],
    });
    let stdout = "";
    let stderr = "";
    run.stdout.on("data", (chunk: Buffer) => (stdout += chunk.toString()));
    run.stderr.on("data", (chunk: Buffer) => (stderr += chunk.toString()));
    return new Promise((resolve, reject) =>
      run.on("exit", (code) => (code === 0 ? resolve(JSON.parse(stdout.trim().split("\n").at(-1) ?? "{}") as Record<string, unknown>) : reject(new Error(`child exited ${code}: ${stderr}`)))),
    );
  }

  it("never carries the preflight or the guard's upstream: the env proxy gets 0 connections", async () => {
    const listener = createServer((_req, res) => {
      res.writeHead(502);
      res.end("env proxy");
    });
    let proxyConnections = 0;
    listener.on("connection", () => (proxyConnections += 1));
    listener.on("connect", (_req, socket: Socket) => socket.end("HTTP/1.1 502 Bad Gateway\r\ncontent-length: 0\r\n\r\n"));
    await new Promise<void>((resolve) => listener.listen(0, "127.0.0.1", () => resolve()));
    const paths: string[] = [];
    const target = createServer((req, res) => {
      paths.push(req.url ?? "");
      res.end("bb");
    });
    await new Promise<void>((resolve) => target.listen(0, "127.0.0.1", () => resolve()));
    const proxyPort = (listener.address() as AddressInfo).port;
    const targetPort = (target.address() as AddressInfo).port;
    try {
      // The control proves the env proxy is active in such a Node: a global fetch() goes there.
      // (undici tunnels through the proxy with CONNECT, which the listener refuses: the fetch fails.)
      await child("control", targetPort, proxyPort);
      expect(proxyConnections).toBeGreaterThan(0);
      expect(paths).toEqual([]);
      proxyConnections = 0;
      expect(await child("guard", targetPort, proxyPort)).toEqual({ preflight: 200, viaGuard: 200 });
      expect(proxyConnections).toBe(0);
      expect(paths).toEqual(["/", "/via-guard"]);
    } finally {
      for (const server of [listener, target]) {
        server.closeAllConnections();
        await new Promise<void>((resolve) => server.close(() => resolve()));
      }
    }
  });
});

describe("the --keep marker", () => {
  const nonce = "0123456789abcdef";
  const marker = (work: string): KeptMarker => ({
    version: 1,
    base: "http://127.0.0.1:39926",
    port: 39926,
    work,
    dataDir: path.join(work, "data"),
    home: path.join(work, "home"),
    app: "/opt/bb-app",
    nonce,
    project: { name: keptProjectName(nonce), path: path.join(work, "demo") },
  });
  let dir = "";
  beforeEach(async () => {
    dir = await mkdtemp(path.join(tmpdir(), "repo-images-marker-"));
  });
  afterEach(async () => {
    await rm(dir, { recursive: true, force: true });
  });

  posixIt(NO_FILE_MODES)("round-trips owner-only and is refused with another mode or as a symlink", async () => {
    const file = path.join(dir, KEPT_MARKER);
    writeKeptMarker(file, marker(dir));
    expect(readKeptMarker(file)).toEqual(marker(dir));
    await chmod(file, 0o644);
    expect(() => readKeptMarker(file)).toThrow(/mode 0644/u);
    await chmod(file, 0o600);
    const link = path.join(dir, "link.json");
    await symlink(file, link);
    expect(() => readKeptMarker(link)).toThrow(/not a regular file/u);
  });

  posixIt(NO_SYMLINKS)("is replaced atomically: a symlink in its place is replaced, never followed, and no temporary file stays", async () => {
    const elsewhere = path.join(dir, "elsewhere.json");
    await writeFile(elsewhere, "keep me");
    const file = path.join(dir, KEPT_MARKER);
    await symlink(elsewhere, file);
    writeKeptMarker(file, marker(dir));
    expect(await readFile(elsewhere, "utf8")).toBe("keep me");
    expect(readKeptMarker(file)).toEqual(marker(dir));
    expect((await readdir(dir)).sort()).toEqual(["elsewhere.json", KEPT_MARKER].sort());
  });

  it("must agree with itself", () => {
    expect(() => parseKeptMarker({ ...marker(dir), base: "http://127.0.0.1:38886" })).toThrow(/is not http:\/\/127\.0\.0\.1:39926/u);
    expect(() => parseKeptMarker({ ...marker(dir), dataDir: "/elsewhere/data" })).toThrow(/dataDir/u);
    expect(() => parseKeptMarker({ ...marker(dir), project: { name: "livecheck-demo", path: path.join(dir, "demo") } })).toThrow(/nonce/u);
    expect(() => parseKeptMarker({ ...marker(dir), project: { name: keptProjectName(nonce), path: "/elsewhere/demo" } })).toThrow(/inside/u);
    expect(() => parseKeptMarker({ ...marker(dir), nonce: "short" })).toThrow();
    expect(() => parseKeptMarker({ ...marker(dir), extra: true })).toThrow();
  });

  it("is recognised only in a bb with the nonce project at the demo path and the data directory's host", async () => {
    const m = marker(dir);
    const listed = [{ name: m.project.name, sources: [{ path: m.project.path }] }];
    expect(holdsKeptProject(listed, m)).toBe(true);
    expect(holdsKeptProject([{ name: m.project.name, sources: [{ path: "/other" }] }], m)).toBe(false);
    expect(holdsKeptProject([{ name: "livecheck-demo", sources: [{ path: m.project.path }] }], m)).toBe(false);
    expect(holdsKeptProject([], m)).toBe(false);
    expect(holdsKeptProject({ error: "x" }, m)).toBe(false);

    await mkdir(m.dataDir);
    await writeFile(path.join(m.dataDir, "host-id"), "host_abc123\n");
    await writeFile(path.join(m.dataDir, "bb-app-runtime.json"), JSON.stringify({ serverUrl: "http://127.0.0.1:39926", pid: process.pid }));
    expect(dataDirIdentity(m.dataDir, m.base)).toEqual({ hostId: "host_abc123", pid: process.pid });
    expect(holdsHost([{ id: "host_abc123" }], "host_abc123")).toBe(true);
    expect(holdsHost([{ id: "host_other" }], "host_abc123")).toBe(false);
    expect(() => dataDirIdentity(m.dataDir, "http://127.0.0.1:39906")).toThrow(/not http:\/\/127\.0\.0\.1:39906/u);
    await writeFile(path.join(m.dataDir, "bb-app-runtime.json"), JSON.stringify({ serverUrl: "http://127.0.0.1:38886", pid: process.pid }));
    expect(() => dataDirIdentity(m.dataDir, m.base)).toThrow(/38886/u);
  });

  it("keeps bb only while it is still serving: launcher running, runtime pid alive, server answering", async () => {
    const m = marker(dir);
    await mkdir(m.dataDir);
    await writeFile(path.join(m.dataDir, "host-id"), "host_abc123\n");
    const http = createServer((_req, res) => res.end("bb"));
    await new Promise<void>((resolve) => http.listen(0, "127.0.0.1", () => resolve()));
    const base = `http://127.0.0.1:${(http.address() as AddressInfo).port}`;
    const runtime = (pid: number) => writeFile(path.join(m.dataDir, "bb-app-runtime.json"), JSON.stringify({ serverUrl: base, pid }));
    try {
      await runtime(process.pid);
      expect(await stillServing({ base, dataDir: m.dataDir, launcherExited: null })).toBeNull();
      expect(await stillServing({ base, dataDir: m.dataDir, launcherExited: "code 1" })).toMatch(/launcher exited \(code 1\)/u);
      const gone = spawnSync(process.execPath, ["-e", ""]).pid;
      await runtime(gone);
      expect(await stillServing({ base, dataDir: m.dataDir, launcherExited: null })).toMatch(/is not running/u);
      await runtime(process.pid);
    } finally {
      http.closeAllConnections();
      await new Promise<void>((resolve) => http.close(() => resolve()));
    }
    expect(await stillServing({ base, dataDir: m.dataDir, launcherExited: null })).toMatch(/does not answer/u);
  });

  it("publishes the marker only if bb still serves at that moment: a bb that died after the first check leaves the earlier marker", async () => {
    const m = marker(dir);
    await mkdir(m.dataDir);
    await writeFile(path.join(m.dataDir, "host-id"), "host_abc123\n");
    const http = createServer((_req, res) => res.end("bb"));
    await new Promise<void>((resolve) => http.listen(0, "127.0.0.1", () => resolve()));
    const base = `http://127.0.0.1:${(http.address() as AddressInfo).port}`;
    await writeFile(path.join(m.dataDir, "bb-app-runtime.json"), JSON.stringify({ serverUrl: base, pid: process.pid }));
    const bb = { base, dataDir: m.dataDir, launcherExited: null };
    const file = path.join(dir, KEPT_MARKER);
    const earlier = { ...m, nonce: "aaaaaaaaaaaaaaaa", project: { ...m.project, name: keptProjectName("aaaaaaaaaaaaaaaa") } };
    writeKeptMarker(file, earlier);
    const before = await readFile(file, "utf8");

    // The first verdict (as at the start of teardown): serving.
    expect(await stillServing(bb)).toBeNull();
    // bb stops (as during the final file scan), then the marker is published.
    http.closeAllConnections();
    await new Promise<void>((resolve) => http.close(() => resolve()));
    expect(await publishKeptMarker(file, m, bb)).toMatch(/does not answer/u);
    expect(await readFile(file, "utf8")).toBe(before);
    expect((await readdir(dir)).filter((name) => name.endsWith(".tmp"))).toEqual([]);

    // While it serves, the marker is replaced.
    expect(await publishKeptMarker(file, m, bb, async () => null)).toBeNull();
    expect(JSON.parse(await readFile(file, "utf8"))).toEqual(m);
    // It accepts only mode 0600, which Windows does not have.
    if (!ON_WINDOWS) expect(readKeptMarker(file)).toEqual(m);
  });
});
