// tools/repo-images.ts owns its cleanup: SIGINT in the middle of a bb CLI
// call leaves neither the CLI (nor what it started) nor the temporary
// directory behind, and a remote-browser variable stops the run before it
// talks to any bb. A fake kept bb stands in: an HTTP server, a data
// directory naming it, a marker, and a fake bb-app whose CLI starts a child
// and waits.

import { spawn } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { createServer, type Server } from "node:http";
import type { AddressInfo, Socket } from "node:net";
import { tmpdir } from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

import { afterEach, beforeEach, describe, expect, it } from "vitest";

import { KEPT_MARKER, keptProjectName, writeKeptMarker } from "../../tools/livecheck/kept-bb.js";
import { proxyVariables, remoteBrowserVariables } from "../../tools/repo-images/checks.js";
import { NO_PROCESS_GROUPS, posixIt } from "../helpers/platform.js";
import { REGISTER_TS } from "../helpers/register-ts.js";

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..", "..");

/** The fake CLI: starts a child in its group, records both pids, then waits. */
const FAKE_CLI = `
const { spawn } = require("node:child_process");
const fs = require("node:fs");
const path = require("node:path");
const child = spawn("sleep", ["600"], { stdio: "ignore" });
fs.writeFileSync(path.join(__dirname, "..", "cli.pids"), process.pid + " " + child.pid);
setInterval(() => {}, 1000);
`;

let dir: string;
let server: Server;
let requests = 0;
const sockets = new Set<Socket>();

beforeEach(async () => {
  dir = mkdtempSync(path.join(tmpdir(), "repo-images-lifecycle-"));
  requests = 0;
  server = createServer((_req, res) => {
    requests += 1;
    res.end("bb");
  });
  server.on("connection", (socket: Socket) => {
    sockets.add(socket);
    socket.on("close", () => sockets.delete(socket));
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", () => resolve()));
});

afterEach(async () => {
  const pids = cliPids();
  for (const pid of pids ?? []) {
    try {
      process.kill(pid, "SIGKILL");
    } catch {}
  }
  for (const socket of sockets) socket.destroy();
  await new Promise<void>((resolve) => server.close(() => resolve()));
  rmSync(dir, { recursive: true, force: true });
});

function cliPids(): number[] | null {
  const file = path.join(dir, "bb-app", "cli.pids");
  if (!existsSync(file)) return null;
  const text = readFileSync(file, "utf8").trim();
  return text === "" ? null : text.split(" ").map(Number);
}

function alive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
}

async function until(predicate: () => boolean): Promise<void> {
  while (!predicate()) await new Promise((resolve) => setTimeout(resolve, 20));
}

/** A fake kept bb: marker, work/data/demo directories, a fake bb-app. Returns the marker path and the run's TMPDIR. */
function fakeKeptBb(): { marker: string; runTmp: string } {
  const port = (server.address() as AddressInfo).port;
  const work = path.join(dir, "work");
  const dataDir = path.join(work, "data");
  for (const sub of [dataDir, path.join(work, "home"), path.join(work, "demo")]) mkdirSync(sub, { recursive: true });
  writeFileSync(path.join(dataDir, "bb-app-runtime.json"), JSON.stringify({ serverUrl: `http://127.0.0.1:${port}`, pid: process.pid }));
  writeFileSync(path.join(dataDir, "host-id"), "host_fake1\n");
  const app = path.join(dir, "bb-app");
  mkdirSync(path.join(app, "dist"), { recursive: true });
  writeFileSync(path.join(app, "dist", "bb.js"), FAKE_CLI);
  const out = path.join(dir, "out");
  mkdirSync(out);
  const marker = path.join(out, KEPT_MARKER);
  const nonce = "fedcba9876543210";
  writeKeptMarker(marker, {
    version: 1,
    base: `http://127.0.0.1:${port}`,
    port,
    work,
    dataDir,
    home: path.join(work, "home"),
    app,
    nonce,
    project: { name: keptProjectName(nonce), path: path.join(work, "demo") },
  });
  const runTmp = path.join(dir, "tmp");
  mkdirSync(runTmp);
  return { marker, runTmp };
}

/** This process's environment without remote-browser and proxy variables: only a test that is about them sets them. */
function baselineEnv(): Record<string, string> {
  const env: Record<string, string> = {};
  for (const [name, value] of Object.entries(process.env)) {
    if (value === undefined || remoteBrowserVariables({ [name]: value }).length > 0 || proxyVariables({ [name]: value }).length > 0) continue;
    env[name] = value;
  }
  return env;
}

function runRepoImages(args: string[], env: Record<string, string>) {
  const child = spawn(process.execPath, ["--import", REGISTER_TS, path.join(ROOT, "tools", "repo-images.ts"), ...args], {
    cwd: ROOT,
    env: { ...baselineEnv(), ...env },
    stdio: ["ignore", "pipe", "pipe"],
  });
  let stdout = "";
  let stderr = "";
  child.stdout.on("data", (chunk: Buffer) => (stdout += chunk.toString()));
  child.stderr.on("data", (chunk: Buffer) => (stderr += chunk.toString()));
  let exitCode: number | null | undefined;
  const exited = new Promise<number | null>((resolve) =>
    child.on("exit", (code, signal) => {
      exitCode = code ?? (signal === null ? null : -1);
      resolve(exitCode);
    }),
  );
  /** Resolves once `predicate` holds; fails as soon as the script exits first. */
  const until = async (predicate: () => boolean): Promise<void> => {
    while (!predicate()) {
      if (exitCode !== undefined) throw new Error(`repo-images exited (${exitCode}) first: ${stderr.trim().split("\n").slice(-3).join(" ")}`);
      await new Promise((resolve) => setTimeout(resolve, 20));
    }
  };
  return { child, exited, until, output: () => ({ stdout, stderr }) };
}

describe("repo-images lifecycle", () => {
  posixIt(NO_PROCESS_GROUPS)("on SIGINT during a bb CLI call stops the CLI and its child and deletes its temporary directory", async () => {
    const { marker, runTmp } = fakeKeptBb();
    const run = runRepoImages(["--marker", marker, "--shots", path.join(dir, "shots"), "--docs", path.join(dir, "docs")], { TMPDIR: runTmp });
    await run.until(() => cliPids() !== null);
    const [cli, child] = cliPids()!;
    expect(alive(cli!) && alive(child!)).toBe(true);
    expect(readdirSync(runTmp).filter((name) => name.startsWith("bb-aigws-repo-images-"))).toHaveLength(1);
    run.child.kill("SIGINT");
    expect(await run.exited).toBe(130);
    await until(() => !alive(cli!) && !alive(child!));
    expect(readdirSync(runTmp).filter((name) => name.startsWith("bb-aigws-repo-images-"))).toEqual([]);
    expect(existsSync(path.join(dir, "shots"))).toBe(false);
    expect(run.output().stdout).toContain("SIGINT: stopping");
  });

  it.each([
    ["SELENIUM_REMOTE_URL", "http://127.0.0.1:1/wd/hub"],
    ["PW_TEST_CONNECT_WS_ENDPOINT", "ws://127.0.0.1:1/"],
    ["NODE_USE_ENV_PROXY", "1"],
  ])("refuses to run with %s set, before it talks to any bb", async (name, value) => {
    const { marker, runTmp } = fakeKeptBb();
    const run = runRepoImages(["--marker", marker], { TMPDIR: runTmp, [name]: value });
    expect(await run.exited).toBe(1);
    expect(run.output().stderr).toContain(`refusing to run with ${name} set`);
    expect(requests).toBe(0);
    expect(cliPids()).toBeNull();
    expect(readdirSync(runTmp)).toEqual([]);
  });
});
