// The live check must never leave a bb behind: not after a startup timeout,
// not on a signal while it waits for bb, not when the report cannot be
// written. A fake bb-app stands in for bb: its launcher listens on the server
// port without ever answering, and a child in its process group holds the
// host daemon port, so only a stop of the whole group frees both.

import { spawn } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import net from "node:net";
import { tmpdir } from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

import { afterEach, beforeEach, describe, expect, it } from "vitest";

import { chmodSync } from "node:fs";

import { KEPT_MARKER, keptProjectName, writeKeptMarker } from "../../tools/livecheck/kept-bb.js";
import { findBbApp, portInUse, stopChildren, ThrowawayBb } from "../../tools/livecheck/throwaway-bb.js";
import { freePortPair } from "../helpers/ports.js";

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..", "..");

const FAKE_LAUNCHER = `
const { spawn } = require("node:child_process");
const fs = require("node:fs");
const net = require("node:net");
const path = require("node:path");
const args = process.argv.slice(2);
const arg = (name) => args[args.indexOf(name) + 1];
if (args[0] === "--child") {
  // The "host daemon": holds its port until killed.
  net.createServer(() => {}).listen(Number(args[1]), "127.0.0.1");
} else if (args[0] === "stop") {
  // A stop command that stops nothing: only the process-group kill can.
  process.exit(0);
} else {
  const server = net.createServer(() => {}); // accepts, never answers
  server.listen(Number(arg("--server-port")), "127.0.0.1", () => {
    const child = spawn(process.execPath, [__filename, "--child", arg("--host-daemon-port")], { stdio: "ignore" });
    fs.writeFileSync(path.join(__dirname, "..", "state.json"), JSON.stringify({
      launcher: process.pid,
      child: child.pid,
      dataDir: arg("--data-dir"),
      home: process.env.HOME,
      env: Object.keys(process.env),
    }));
  });
}
`;

interface FakeState {
  launcher: number;
  child: number;
  dataDir: string;
  home: string;
  env: string[];
}

let dir: string;
let fakeApp: string;

beforeEach(() => {
  dir = mkdtempSync(path.join(tmpdir(), "aigws-lifecycle-"));
  fakeApp = path.join(dir, "bb-app");
  mkdirSync(path.join(fakeApp, "dist"), { recursive: true });
  writeFileSync(path.join(fakeApp, "package.json"), JSON.stringify({ name: "bb-app", version: "0.0.0-fake" }));
  writeFileSync(path.join(fakeApp, "dist", "bb-app.js"), FAKE_LAUNCHER);
  writeFileSync(path.join(fakeApp, "dist", "bb.js"), "process.exit(1);\n");
});

afterEach(() => {
  // Never leave a fake behind, whatever the test did.
  const state = readState();
  for (const pid of [state?.launcher, state?.child]) {
    if (pid === undefined) continue;
    try {
      process.kill(pid, "SIGKILL");
    } catch {}
  }
  rmSync(dir, { recursive: true, force: true });
});

function readState(): FakeState | null {
  const file = path.join(fakeApp, "state.json");
  return existsSync(file) ? (JSON.parse(readFileSync(file, "utf8")) as FakeState) : null;
}

function alive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
}

/** Resolves once `predicate` holds; the test timeout catches a hang. */
async function until(predicate: () => boolean | Promise<boolean>): Promise<void> {
  while (!(await predicate())) await new Promise((resolve) => setTimeout(resolve, 20));
}

async function nothingLeft(state: FakeState, port: number): Promise<void> {
  await until(() => !alive(state.launcher) && !alive(state.child));
  expect(await portInUse(port)).toBe(false);
  expect(await portInUse(port + 1)).toBe(false);
}

function runLivecheck(args: string[], env: Record<string, string> = {}) {
  const child = spawn(process.execPath, ["--import", path.join(ROOT, "tools", "register-ts.mjs"), path.join(ROOT, "tools", "livecheck.ts"), ...args], {
    cwd: ROOT,
    env: { ...process.env, BB_CLI: "/nonexistent/bb", ...env },
    stdio: ["ignore", "pipe", "pipe"],
  });
  let stdout = "";
  let stderr = "";
  child.stdout.on("data", (chunk: Buffer) => (stdout += chunk.toString()));
  child.stderr.on("data", (chunk: Buffer) => (stderr += chunk.toString()));
  const exited = new Promise<number | null>((resolve) => child.on("exit", (code, signal) => resolve(code ?? (signal === null ? null : -1))));
  return { child, exited, output: () => ({ stdout, stderr }) };
}

/** A fake npm: `root -g` names an empty directory, `install` starts a child and waits, recording both pids. */
const FAKE_NPM = `#!/bin/sh
dir=$(dirname "$0")
if [ "$1" = "root" ]; then echo "$dir/no-global-modules"; exit 0; fi
sleep 600 &
echo "$$ $!" > "$dir/npm.pids"
wait
`;

function fakeNpm(): { bin: string; pids: () => number[] | null } {
  const bin = path.join(dir, "fake-npm-bin");
  mkdirSync(bin);
  writeFileSync(path.join(bin, "npm"), FAKE_NPM);
  chmodSync(path.join(bin, "npm"), 0o755);
  const file = path.join(bin, "npm.pids");
  return { bin, pids: () => (existsSync(file) && readFileSync(file, "utf8").trim() !== "" ? readFileSync(file, "utf8").trim().split(" ").map(Number) : null) };
}

describe("the throwaway bb's lifecycle", () => {
  it("stops the whole process group after a startup timeout and deletes its files", async () => {
    const port = await freePortPair();
    const saved = { BB_CLI: process.env.BB_CLI, OMNIROUTE_API_KEY: process.env.OMNIROUTE_API_KEY };
    process.env.BB_CLI = "/nonexistent/bb";
    process.env.OMNIROUTE_API_KEY = "sk-must-not-reach-bb";
    const bb = await ThrowawayBb.prepare({ port, version: "0.0.0-fake", appDir: fakeApp, startTimeoutMs: 1500, log: () => {} });
    try {
      await expect(bb.launch()).rejects.toThrow(/did not answer/u);
    } finally {
      for (const [key, value] of Object.entries(saved)) {
        if (value === undefined) delete process.env[key];
        else process.env[key] = value;
      }
    }
    const state = readState()!;
    expect(state.home).toBe(path.join(bb.work, "home"));
    expect(state.env).not.toContain("BB_CLI");
    expect(state.env).not.toContain("OMNIROUTE_API_KEY");
    expect(await bb.stop()).toBe(true);
    bb.remove();
    await nothingLeft(state, port);
    expect(existsSync(bb.work)).toBe(false);
  });

  it("stops bb and deletes its files on SIGTERM while waiting for bb to answer", async () => {
    const port = await freePortPair();
    const run = runLivecheck(["--bb-app", fakeApp, "--port", String(port), "--start-timeout", "60", "--out", path.join(dir, "out")]);
    await until(() => readState() !== null && run.output().stdout.includes("starting on"));
    const state = readState()!;
    run.child.kill("SIGTERM");
    expect(await run.exited).toBe(143);
    await nothingLeft(state, port);
    expect(existsSync(path.dirname(state.dataDir))).toBe(false);
  });

  it("reports the run directory when it cannot be removed", async () => {
    const bb = await ThrowawayBb.prepare({ port: 40000, version: "0.0.0-fake", appDir: fakeApp, log: () => {} });
    const locked = path.join(bb.work, "data", "locked");
    mkdirSync(locked, { recursive: true });
    writeFileSync(path.join(locked, "file"), "x");
    chmodSync(locked, 0o500);
    try {
      expect(bb.remove()).toBe(bb.work);
    } finally {
      chmodSync(locked, 0o700);
    }
    expect(bb.remove()).toBeNull();
    expect(existsSync(bb.work)).toBe(false);
  });

  it("stops an npm install of bb-app and everything it started on teardown", async () => {
    const npm = fakeNpm();
    const saved = { PATH: process.env.PATH, XDG_CACHE_HOME: process.env.XDG_CACHE_HOME };
    process.env.PATH = `${npm.bin}${path.delimiter}${process.env.PATH ?? ""}`;
    process.env.XDG_CACHE_HOME = path.join(dir, "cache");
    let install: Promise<string>;
    try {
      install = findBbApp("9.9.9-fake", undefined, () => {});
      await until(() => npm.pids() !== null);
    } finally {
      process.env.PATH = saved.PATH;
      if (saved.XDG_CACHE_HOME === undefined) delete process.env.XDG_CACHE_HOME;
      else process.env.XDG_CACHE_HOME = saved.XDG_CACHE_HOME;
    }
    const [shell, child] = npm.pids()!;
    expect(alive(shell!) && alive(child!)).toBe(true);
    await stopChildren();
    await expect(install!).rejects.toThrow(/npm install bb-app@9\.9\.9-fake failed/u);
    await until(() => !alive(shell!) && !alive(child!));
  });

  it("stops an npm install of bb-app on SIGTERM", async () => {
    const npm = fakeNpm();
    const port = await freePortPair();
    const run = runLivecheck(["--port", String(port), "--out", path.join(dir, "out")], {
      PATH: `${npm.bin}${path.delimiter}${process.env.PATH ?? ""}`,
      XDG_CACHE_HOME: path.join(dir, "cache"),
    });
    await until(() => npm.pids() !== null);
    const [shell, child] = npm.pids()!;
    run.child.kill("SIGTERM");
    expect(await run.exited).toBe(143);
    await until(() => !alive(shell!) && !alive(child!));
  });

  it("still stops bb and fails when the start times out and the report cannot be written", async () => {
    const port = await freePortPair();
    const out = path.join(dir, "not-a-directory");
    writeFileSync(out, "");
    const run = runLivecheck(["--bb-app", fakeApp, "--port", String(port), "--start-timeout", "2", "--out", out]);
    expect(await run.exited).toBe(1);
    expect(run.output().stderr).toContain("could not write the report");
    const state = readState()!;
    await nothingLeft(state, port);
    expect(existsSync(path.dirname(state.dataDir))).toBe(false);
  });

  /** A valid marker of an earlier kept run in `out`. */
  function earlierMarker(out: string): string {
    mkdirSync(out, { recursive: true });
    const nonce = "00112233445566aa";
    const work = path.join(dir, "earlier");
    const file = path.join(out, KEPT_MARKER);
    writeKeptMarker(file, {
      version: 1,
      base: "http://127.0.0.1:41000",
      port: 41000,
      work,
      dataDir: path.join(work, "data"),
      home: path.join(work, "home"),
      app: fakeApp,
      nonce,
      project: { name: keptProjectName(nonce), path: path.join(work, "demo") },
    });
    return file;
  }

  it("--keep on a busy port fails and leaves an earlier marker as it was", async () => {
    const port = await freePortPair();
    const busy = net.createServer(() => {});
    await new Promise<void>((resolve) => busy.listen(port, "127.0.0.1", () => resolve()));
    try {
      const out = path.join(dir, "out");
      const marker = earlierMarker(out);
      const before = readFileSync(marker, "utf8");
      const run = runLivecheck(["--keep", "--bb-app", fakeApp, "--port", String(port), "--out", out]);
      expect(await run.exited).toBe(1);
      expect(run.output().stdout).toMatch(/is in use/u);
      expect(readFileSync(marker, "utf8")).toBe(before);
      expect(statSync(marker).mode & 0o777).toBe(0o600);
    } finally {
      await new Promise<void>((resolve) => busy.close(() => resolve()));
    }
  });

  it("--keep with a bb that never answers stops it and writes no marker", async () => {
    const port = await freePortPair();
    const out = path.join(dir, "out");
    const run = runLivecheck(["--keep", "--bb-app", fakeApp, "--port", String(port), "--start-timeout", "2", "--out", out]);
    expect(await run.exited).toBe(1);
    expect(run.output().stdout).toContain("--keep: bb has no demo project");
    const state = readState()!;
    await nothingLeft(state, port);
    expect(existsSync(path.join(out, KEPT_MARKER))).toBe(false);
    expect(existsSync(path.dirname(state.dataDir))).toBe(false);
  });
});
