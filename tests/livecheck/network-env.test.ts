// The live check's network environment: NODE_USE_ENV_PROXY and
// --use-env-proxy are refused before any network call, the other proxy
// variables removed; npm reads no config of this machine (installation-wide
// etc/npmrc, npm_config_*, ~/.npmrc, a project .npmrc above its working
// directory); the readiness probe and the live mode's recording proxy never
// go through Node's env proxy.

import { spawn, spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { createServer, type IncomingMessage, type ServerResponse } from "node:http";
import type { AddressInfo, Socket } from "node:net";
import { tmpdir } from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

import { afterEach, beforeEach, describe, expect, it } from "vitest";

import { guardEnvProxy, proxyVariables, usesEnvProxyOption } from "../../tools/livecheck/network-env.js";
import { npmSetup } from "../../tools/livecheck/throwaway-bb.js";
import { ON_WINDOWS } from "../helpers/platform.js";
import { REGISTER_TS } from "../helpers/register-ts.js";

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..", "..");
/** A proxy nobody listens on: npm config only, nothing connects to it. */
const PROXY = "http://127.0.0.1:9/";

let dir: string;
beforeEach(() => {
  dir = mkdtempSync(path.join(tmpdir(), "livecheck-network-env-"));
});
afterEach(() => {
  rmSync(dir, { recursive: true, force: true });
});

/** This process's environment without proxy variables and NODE_OPTIONS: only a test that is about them sets them. */
function baselineEnv(): Record<string, string> {
  const env: Record<string, string> = {};
  for (const [name, value] of Object.entries(process.env)) {
    if (value !== undefined && name !== "NODE_OPTIONS" && proxyVariables({ [name]: value }).length === 0) env[name] = value;
  }
  return env;
}

/** A local server; `hits` counts its connections, CONNECT is refused. */
async function server(handler: (req: IncomingMessage, res: ServerResponse) => void) {
  const http = createServer(handler);
  let hits = 0;
  http.on("connection", () => (hits += 1));
  http.on("connect", (_req, socket: Socket) => socket.end("HTTP/1.1 502 Bad Gateway\r\ncontent-length: 0\r\n\r\n"));
  await new Promise<void>((resolve) => http.listen(0, "127.0.0.1", () => resolve()));
  return {
    port: (http.address() as AddressInfo).port,
    hits: () => hits,
    reset: () => (hits = 0),
    close: () =>
      new Promise<void>((resolve) => {
        http.closeAllConnections();
        http.close(() => resolve());
      }),
  };
}

function runNode(args: string[], env: Record<string, string>): Promise<{ code: number | null; stdout: string; stderr: string }> {
  const child = spawn(process.execPath, args, { cwd: ROOT, env, stdio: ["ignore", "pipe", "pipe"] });
  let stdout = "";
  let stderr = "";
  child.stdout.on("data", (chunk: Buffer) => (stdout += chunk.toString()));
  child.stderr.on("data", (chunk: Buffer) => (stderr += chunk.toString()));
  return new Promise((resolve) => child.on("exit", (code) => resolve({ code, stdout, stderr })));
}

describe("guardEnvProxy", () => {
  it("removes proxy variables in any case and keeps everything else", () => {
    const env: NodeJS.ProcessEnv = { http_proxy: "x", HTTPS_PROXY: "y", All_Proxy: "z", no_proxy: "w", PATH: "/usr/bin" };
    expect(guardEnvProxy(env, [])).toEqual({ refused: null, removed: ["All_Proxy", "HTTPS_PROXY", "http_proxy", "no_proxy"] });
    expect(env).toEqual({ PATH: "/usr/bin" });
  });

  it("refuses NODE_USE_ENV_PROXY and --use-env-proxy on the command line or in NODE_OPTIONS, and removes nothing then", () => {
    expect(usesEnvProxyOption(["--use-env-proxy"], undefined)).toBe(true);
    expect(usesEnvProxyOption([], "--max-old-space-size=4096 --use-env-proxy")).toBe(true);
    expect(usesEnvProxyOption(["--no-warnings"], "--max-old-space-size=4096")).toBe(false);
    const env: NodeJS.ProcessEnv = { NODE_USE_ENV_PROXY: "1", HTTP_PROXY: "x" };
    expect(guardEnvProxy(env, []).refused).toMatch(/NODE_USE_ENV_PROXY set/u);
    expect(env).toEqual({ NODE_USE_ENV_PROXY: "1", HTTP_PROXY: "x" });
    expect(guardEnvProxy({ PATH: "/usr/bin" }, ["--use-env-proxy"]).refused).toMatch(/--use-env-proxy set/u);
    expect(guardEnvProxy({ NODE_OPTIONS: "--use-env-proxy" }, []).refused).toMatch(/--use-env-proxy set/u);
    expect(guardEnvProxy({ NODE_OPTIONS: "--no-warnings" }, []).refused).toBeNull();
  });
});

describe("npmSetup", () => {
  it("passes no npm_config_* or proxy of this machine and points every config file into the private cache", () => {
    const cache = path.join(dir, "cache");
    const { env, cwd } = npmSetup(
      { PATH: "/usr/bin", HOME: "/home/someone", npm_config_proxy: PROXY, npm_config_globalconfig: "/etc/npmrc", NPM_CONFIG_REGISTRY: PROXY, HTTPS_PROXY: PROXY },
      cache,
    );
    const home = path.join(cache, "npm-home");
    expect(env).toEqual({
      PATH: "/usr/bin",
      HOME: home,
      npm_config_userconfig: path.join(home, ".npmrc"),
      npm_config_globalconfig: path.join(home, "global-npmrc"),
      npm_config_cache: path.join(cache, "npm-cache"),
      npm_config_update_notifier: "false",
      npm_config_fund: "false",
      npm_config_audit: "false",
    });
    expect(cwd).toBe(path.join(home, "project"));
    for (const file of [env.npm_config_userconfig!, env.npm_config_globalconfig!, path.join(cwd, ".npmrc")]) expect(readFileSync(file, "utf8")).toBe("");
    expect(JSON.parse(readFileSync(path.join(cwd, "package.json"), "utf8"))).toEqual({ private: true });
  });

  it("empties config files a previous run left behind", () => {
    const cache = path.join(dir, "cache");
    const first = npmSetup({ PATH: "/usr/bin" }, cache);
    writeFileSync(first.env.npm_config_globalconfig!, `proxy=${PROXY}\n`);
    writeFileSync(path.join(first.cwd, ".npmrc"), `proxy=${PROXY}\n`);
    const again = npmSetup({ PATH: "/usr/bin" }, cache);
    expect(readFileSync(again.env.npm_config_globalconfig!, "utf8")).toBe("");
    expect(readFileSync(path.join(again.cwd, ".npmrc"), "utf8")).toBe("");
  });

  it("keeps npm away from a proxy in etc/npmrc, npm_config_*, ~/.npmrc and a project .npmrc above it", () => {
    // npm itself, not a version-manager shim that would install node again under a new HOME.
    const bin = path.dirname(process.execPath);
    const realHome = path.join(dir, "real-home");
    // A parent with node_modules and .npmrc: npm walking up from the cache would take this .npmrc as project config.
    mkdirSync(path.join(realHome, "node_modules"), { recursive: true });
    writeFileSync(path.join(realHome, ".npmrc"), `proxy=${PROXY}\n`);
    // npm's installation-wide config: PREFIX moves npm's global prefix, so its etc/npmrc, here.
    const prefix = path.join(dir, "prefix");
    mkdirSync(path.join(prefix, "etc"), { recursive: true });
    writeFileSync(path.join(prefix, "etc", "npmrc"), `https-proxy=${PROXY}\nregistry=${PROXY}\n`);
    const cache = path.join(realHome, ".cache", "livecheck");
    // On Windows npm is npm.cmd, which only a shell can start; its script is next to node.exe.
    const [command, ...script] = ON_WINDOWS ? [process.execPath, path.join(bin, "node_modules", "npm", "bin", "npm-cli.js")] : ["npm"];
    const get = (env: Record<string, string>, cwd: string, name: string) => {
      const result = spawnSync(command!, [...script, "config", "get", name], { env: { ...env, PREFIX: prefix }, cwd, encoding: "utf8" });
      expect(result.status, result.stderr).toBe(0);
      return result.stdout.trim();
    };
    const inherited = baselineEnv();
    // `npm test` sets npm_config_noproxy too, and on Windows, where names ignore case, vitest adds an upper-case copy that would win.
    for (const name of Object.keys(inherited)) if (/^(path|npm_config_.*)$/iu.test(name)) delete inherited[name];
    const source = { ...inherited, PATH: `${bin}${path.delimiter}${process.env.PATH ?? ""}`, HOME: realHome, npm_config_noproxy: "example.invalid" };
    const { env, cwd } = npmSetup(source, cache);

    // The controls: each would reach npm without the setup.
    expect(get(source, realHome, "proxy")).toBe(PROXY);
    expect(get(source, realHome, "noproxy")).toBe("example.invalid");
    // Outside its own project directory npm walks up to real-home and takes its .npmrc as project config.
    expect(get(env, path.join(cache, "npm-home"), "proxy")).toBe(PROXY);
    const { npm_config_globalconfig: _globalconfig, ...withoutGlobalconfig } = env;
    expect(get(withoutGlobalconfig, cwd, "https-proxy")).toBe(PROXY);

    // With it, none does.
    for (const name of ["proxy", "https-proxy", "noproxy"]) expect(get(env, cwd, name)).toMatch(/^(null|)$/u);
    expect(get(env, cwd, "registry")).toBe("https://registry.npmjs.org/");
    expect(get(env, cwd, "cache")).toBe(path.join(cache, "npm-cache"));
  });
});

describe("Node's env proxy in the live check", () => {
  const env = (proxyPort: number) => ({
    ...baselineEnv(),
    NODE_USE_ENV_PROXY: "1",
    HTTP_PROXY: `http://127.0.0.1:${proxyPort}`,
    http_proxy: `http://127.0.0.1:${proxyPort}`,
  });
  const child = (mode: string, port: number, proxyPort: number) =>
    runNode(["--import", REGISTER_TS, path.join(ROOT, "tests", "helpers", "env-proxy-child.ts"), mode, String(port)], env(proxyPort));

  it("never carries the readiness probe or the recording proxy's upstream: the env proxy gets 0 connections", async () => {
    const proxy = await server((_req, res) => {
      res.writeHead(502);
      res.end("env proxy");
    });
    const paths: string[] = [];
    const target = await server((req, res) => {
      paths.push(req.url ?? "");
      req.resume();
      req.on("end", () => {
        res.writeHead(200, { "content-type": "application/json" });
        res.end(JSON.stringify({ choices: [{ message: { role: "assistant", content: "A title" } }] }));
      });
    });
    try {
      // The control proves the env proxy is active in such a Node: a global fetch() goes there.
      expect((await child("control", target.port, proxy.port)).code).toBe(0);
      expect(proxy.hits()).toBeGreaterThan(0);
      expect(paths).toEqual([]);
      proxy.reset();
      for (const [mode, expected] of [
        ["probe", { probe: true }],
        ["upstream", { upstream: 200 }],
      ] as const) {
        const run = await child(mode, target.port, proxy.port);
        expect(run.code, run.stderr).toBe(0);
        expect(JSON.parse(run.stdout.trim().split("\n").at(-1) ?? "{}")).toEqual(expected);
      }
      expect(proxy.hits()).toBe(0);
      expect(paths).toEqual(["/", "/v1/chat/completions"]);
    } finally {
      await target.close();
      await proxy.close();
    }
  });

  it.each([
    [["NODE_USE_ENV_PROXY", "1"], [], "NODE_USE_ENV_PROXY"],
    [["NODE_OPTIONS", "--use-env-proxy"], [], "--use-env-proxy"],
    [null, ["--use-env-proxy"], "--use-env-proxy"],
  ] as const)("refuses to run with %j %j set, before any network call", async (variable, nodeArgs, named) => {
    const proxy = await server((_req, res) => res.end("env proxy"));
    try {
      // A missing bb-app on an unused port: even a broken guard could not start a bb here.
      const run = await runNode(
        [
          ...nodeArgs,
          "--import",
          REGISTER_TS,
          path.join(ROOT, "tools", "livecheck.ts"),
          "--port",
          "39970",
          "--bb-app",
          path.join(dir, "no-such-bb-app"),
          "--out",
          path.join(dir, "report"),
        ],
        { ...baselineEnv(), ...(variable === null ? {} : { [variable[0]]: variable[1] }), HTTP_PROXY: `http://127.0.0.1:${proxy.port}` },
      );
      expect(run.code).toBe(1);
      expect(run.stderr).toContain(`refusing to run with ${named} set`);
      expect(proxy.hits()).toBe(0);
      expect(readdirSync(dir)).toEqual([]);
    } finally {
      await proxy.close();
    }
  });
});
