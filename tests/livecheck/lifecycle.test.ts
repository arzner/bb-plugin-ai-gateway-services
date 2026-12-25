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

import { answers, keepOrStop, KEPT_MARKER, keptProjectName, publishKeptMarker, stillServing, writeKeptMarker, type KeptMarker } from "../../tools/livecheck/kept-bb.js";
import { findBbApp, portBindable, portInUse, stopChildren, ThrowawayBb, touchesLivePorts } from "../../tools/livecheck/throwaway-bb.js";
import { NO_FILE_MODES, NO_PROCESS_GROUPS, ON_WINDOWS, posixIt } from "../helpers/platform.js";
import { freePortPair, releasePortPair } from "../helpers/ports.js";
import { REGISTER_TS } from "../helpers/register-ts.js";

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..", "..");

const FAKE_LAUNCHER = `
const { spawn } = require("node:child_process");
const fs = require("node:fs");
const net = require("node:net");
const path = require("node:path");
const args = process.argv.slice(2);
const arg = (name) => args[args.indexOf(name) + 1];
if (args[0] === "--child") {
  // The "host daemon": holds its port until killed, and says so once it is bound.
  net.createServer(() => {}).listen(Number(args[1]), "127.0.0.1", () => process.send("bound", () => process.disconnect()));
} else if (args[0] === "stop") {
  // A stop command that stops nothing: only the process-group kill can.
  process.exit(0);
} else {
  const server = net.createServer(() => {}); // accepts, never answers
  server.listen(Number(arg("--server-port")), "127.0.0.1", () => {
    // Its stderr goes where the launcher's does: bb.log. A child that fails (EADDRINUSE) takes the launcher along.
    const child = spawn(process.execPath, [__filename, "--child", arg("--host-daemon-port")], { stdio: ["inherit", "inherit", "inherit", "ipc"] });
    child.on("exit", (code) => code !== null && code !== 0 && process.exit(code));
    // Written at once, so a test can always clean up both pids; again with hostDaemonBound once the child listens.
    const publish = (hostDaemonBound) => {
      const file = path.join(__dirname, "..", "state.json");
      fs.writeFileSync(file + ".tmp", JSON.stringify({
        launcher: process.pid,
        child: child.pid,
        hostDaemonBound,
        dataDir: arg("--data-dir"),
        home: process.env.HOME,
        env: Object.keys(process.env),
      }));
      fs.renameSync(file + ".tmp", file);
    };
    publish(false);
    child.on("message", (message) => message === "bound" && publish(true));
  });
}
`;

/**
 * A fake bb that serves: the launcher writes bb-app-runtime.json (its own
 * pid) and host-id, and a child in its process group answers HTTP on the
 * server port and holds the host daemon port, so the server outlives a
 * launcher that dies.
 */
const SERVING_LAUNCHER = `
const { spawn } = require("node:child_process");
const fs = require("node:fs");
const http = require("node:http");
const net = require("node:net");
const path = require("node:path");
const args = process.argv.slice(2);
const arg = (name) => args[args.indexOf(name) + 1];
if (args[0] === "--child") {
  http.createServer((_req, res) => res.end("bb")).listen(Number(args[1]), "127.0.0.1");
  net.createServer(() => {}).listen(Number(args[2]), "127.0.0.1");
} else if (args[0] === "stop") {
  process.exit(0);
} else {
  const dataDir = arg("--data-dir");
  const port = arg("--server-port");
  fs.writeFileSync(path.join(dataDir, "bb-app-runtime.json"), JSON.stringify({ serverUrl: "http://127.0.0.1:" + port, pid: process.pid }));
  fs.writeFileSync(path.join(dataDir, "host-id"), "host_fake1\\n");
  const child = spawn(process.execPath, [__filename, "--child", port, arg("--host-daemon-port")], { stdio: "inherit" });
  // A child that fails (EADDRINUSE) takes the launcher along, so the start fails at once.
  child.on("exit", (code) => code !== null && code !== 0 && process.exit(code));
  fs.writeFileSync(path.join(__dirname, "..", "state.json"), JSON.stringify({ launcher: process.pid, child: child.pid, dataDir, home: process.env.HOME, env: [] }));
  setInterval(() => {}, 1000);
}
`;

interface FakeState {
  launcher: number;
  child: number;
  /** The never-answering fake: its child listens on the host daemon port. */
  hostDaemonBound?: boolean;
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
  releasePortPair();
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

/** Resolves once `predicate` holds, or once `signal` aborts (it lost a race); the test timeout catches a hang. */
async function until(predicate: () => boolean | Promise<boolean>, signal?: AbortSignal): Promise<void> {
  while (signal?.aborted !== true && !(await predicate())) await new Promise((resolve) => setTimeout(resolve, 20));
}

/**
 * A start of a fake bb that lost a port to another process after its pair was checked: bb's
 * preflight refused it, or the fake's listen failed (the launcher then exits during the start).
 */
class LostPortRace extends Error {}
const LOST_PORT_RACE = /is in use|EADDRINUSE|bb exited during start/u;

/** bb.log of a throwaway bb: the fakes' processes write their errors there. */
function bbLog(bb: ThrowawayBb): string {
  return existsSync(bb.logPath) ? readFileSync(bb.logPath, "utf8").trim() : "";
}

/** Runs `start` on a freshly reserved pair; once more on a new pair when it lost a port race. */
async function onFreshPair<T>(start: (port: number) => Promise<T>): Promise<T> {
  for (let attempt = 1; ; attempt += 1) {
    const port = await freePortPair();
    try {
      return await start(port);
    } catch (error) {
      if (!(error instanceof LostPortRace) || attempt > 1) throw error;
      releasePortPair(port);
      rmSync(path.join(fakeApp, "state.json"), { force: true });
    }
  }
}

async function nothingLeft(state: FakeState, port: number): Promise<void> {
  await until(() => !alive(state.launcher) && !alive(state.child));
  expect(await portInUse(port)).toBe(false);
  expect(await portInUse(port + 1)).toBe(false);
}

function runLivecheck(args: string[], env: Record<string, string> = {}) {
  const child = spawn(process.execPath, ["--import", REGISTER_TS, path.join(ROOT, "tools", "livecheck.ts"), ...args], {
    cwd: ROOT,
    env: { ...process.env, BB_CLI: "/nonexistent/bb", ...env },
    stdio: ["ignore", "pipe", "pipe"],
  });
  let stdout = "";
  let stderr = "";
  child.stdout.on("data", (chunk: Buffer) => (stdout += chunk.toString()));
  child.stderr.on("data", (chunk: Buffer) => (stderr += chunk.toString()));
  const exited = new Promise<number | null>((resolve) => child.on("exit", (code, signal) => resolve(code ?? (signal === null ? null : -1))));
  const output = () => ({ stdout, stderr });
  /** Waits for the end; a run that lost a port race at the start throws LostPortRace. */
  const finished = async (): Promise<number | null> => {
    const code = await exited;
    if (code === 1 && LOST_PORT_RACE.test(stdout + stderr)) throw new LostPortRace(`the live check lost a port race: ${JSON.stringify(output())}`);
    return code;
  };
  return { child, exited, finished, output };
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
  posixIt(NO_PROCESS_GROUPS)("stops the whole process group after a startup timeout and deletes its files", async () => {
    const saved = { BB_CLI: process.env.BB_CLI, OMNIROUTE_API_KEY: process.env.OMNIROUTE_API_KEY };
    process.env.BB_CLI = "/nonexistent/bb";
    process.env.OMNIROUTE_API_KEY = "sk-must-not-reach-bb";
    let bb: ThrowawayBb;
    let port: number;
    try {
      ({ bb, port } = await onFreshPair(async (port) => {
        const bb = await ThrowawayBb.prepare({ port, version: "0.0.0-fake", appDir: fakeApp, startTimeoutMs: 1500, log: () => {} });
        const failure = await bb.launch().then(
          () => new Error("bb answered"),
          (error: Error) => error,
        );
        if (LOST_PORT_RACE.test(`${failure.message}\n${bbLog(bb)}`)) {
          await bb.stop();
          bb.remove();
          throw new LostPortRace(failure.message);
        }
        expect(failure.message).toMatch(/did not answer/u);
        return { bb, port };
      }));
      await until(() => readState() !== null);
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

  // Linux only: there a connected socket without SO_REUSEADDR blocks a bind of its local port. On
  // macOS libuv's SO_REUSEADDR lets the same user bind over an established connection.
  it.skipIf(process.platform !== "linux")("refuses to start when a connection holds the host daemon port, though nothing listens there (Linux)", async () => {
    const server = net.createServer((socket) => socket.on("error", () => {}));
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", () => resolve()));
    const clients: net.Socket[] = [];
    try {
      // An outgoing connection whose local port the kernel picked (no bind of ours, so no SO_REUSEADDR),
      // as any client on the machine may get; that port becomes the host daemon's.
      let port = 0;
      while (port === 0) {
        const client = net.connect({ host: "127.0.0.1", port: (server.address() as net.AddressInfo).port });
        clients.push(client);
        await new Promise<void>((resolve, reject) => client.once("connect", () => resolve()).once("error", reject));
        const candidate = client.localPort! - 1;
        if (!touchesLivePorts(candidate) && (await portBindable(candidate))) port = candidate;
      }
      expect(await portInUse(port + 1)).toBe(false);
      const bb = await ThrowawayBb.prepare({ port, version: "0.0.0-fake", appDir: fakeApp, startTimeoutMs: 1500, log: () => {} });
      try {
        await expect(bb.launch()).rejects.toThrow(new RegExp(`port ${port} or ${port + 1} is in use`, "u"));
        expect(readState()).toBeNull();
      } finally {
        await bb.stop();
        bb.remove();
      }
    } finally {
      for (const client of clients) client.destroy();
      await new Promise<void>((resolve) => server.close(() => resolve()));
    }
  });

  posixIt(NO_PROCESS_GROUPS)("stops bb and deletes its files on SIGTERM while waiting for bb to answer", async () => {
    const { run, port } = await onFreshPair(async (port) => {
      const run = runLivecheck(["--bb-app", fakeApp, "--port", String(port), "--start-timeout", "60", "--out", path.join(dir, "out")]);
      // Until the host daemon port is really bound; a live check that ends first fails the test at once.
      const raced = new AbortController();
      try {
        await Promise.race([
          until(() => readState()?.hostDaemonBound === true && run.output().stdout.includes("starting on"), raced.signal),
          run.finished().then((code) => {
            if (!raced.signal.aborted) throw new Error(`the live check ended (${code}) before bb started: ${JSON.stringify(run.output())}`);
          }),
        ]);
      } finally {
        raced.abort();
      }
      return { run, port };
    });
    expect(await portInUse(port + 1)).toBe(true);
    const state = readState()!;
    run.child.kill("SIGTERM");
    expect(await run.exited).toBe(143);
    await nothingLeft(state, port);
    expect(existsSync(path.dirname(state.dataDir))).toBe(false);
  });

  posixIt(NO_FILE_MODES)("reports the run directory when it cannot be removed", async () => {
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

  posixIt(NO_PROCESS_GROUPS)("stops an npm install of bb-app and everything it started on teardown", async () => {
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

  posixIt(NO_PROCESS_GROUPS)("stops an npm install of bb-app on SIGTERM", async () => {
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

  posixIt(NO_PROCESS_GROUPS)("still stops bb and fails when the start times out and the report cannot be written", async () => {
    const out = path.join(dir, "not-a-directory");
    writeFileSync(out, "");
    const { run, port, code } = await onFreshPair(async (port) => {
      const run = runLivecheck(["--bb-app", fakeApp, "--port", String(port), "--start-timeout", "2", "--out", out]);
      return { run, port, code: await run.finished() };
    });
    expect(code).toBe(1);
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
      if (!ON_WINDOWS) expect(statSync(marker).mode & 0o777).toBe(0o600);
    } finally {
      await new Promise<void>((resolve) => busy.close(() => resolve()));
    }
  });

  posixIt(NO_PROCESS_GROUPS)("--keep with a bb that never answers stops it and writes no marker", async () => {
    const out = path.join(dir, "out");
    const { run, port, code } = await onFreshPair(async (port) => {
      const run = runLivecheck(["--keep", "--bb-app", fakeApp, "--port", String(port), "--start-timeout", "2", "--out", out]);
      return { run, port, code: await run.finished() };
    });
    expect(code).toBe(1);
    expect(run.output().stdout).toContain("--keep: bb has no demo project");
    const state = readState()!;
    await nothingLeft(state, port);
    expect(existsSync(path.join(out, KEPT_MARKER))).toBe(false);
    expect(existsSync(path.dirname(state.dataDir))).toBe(false);
  });

  /** A ThrowawayBb of the serving fake, started (on a new pair once, after a lost port race); its marker as --keep would write it. */
  async function servingBb(): Promise<{ bb: ThrowawayBb; port: number; marker: KeptMarker }> {
    writeFileSync(path.join(fakeApp, "dist", "bb-app.js"), SERVING_LAUNCHER);
    return onFreshPair(async (port) => {
      const bb = await ThrowawayBb.prepare({ port, version: "0.0.0-fake", appDir: fakeApp, startTimeoutMs: 30_000, log: () => {} });
      try {
        await bb.launch();
      } catch (error) {
        // The fake's processes write to bb.log: a crash of the one that serves shows there.
        const log = bbLog(bb);
        await bb.stop();
        bb.remove();
        const message = `${(error as Error).message}; bb.log: ${log === "" ? "(empty)" : log}`;
        throw LOST_PORT_RACE.test(message) ? new LostPortRace(message) : new Error(message);
      }
      const nonce = "0a1b2c3d4e5f6789";
      return {
        bb,
        port,
        marker: { version: 1, base: bb.base, port, work: bb.work, dataDir: bb.dataDir, home: bb.home, app: fakeApp, nonce, project: { name: keptProjectName(nonce), path: path.join(bb.work, "demo") } },
      };
    });
  }

  posixIt(NO_PROCESS_GROUPS)("does not count a bb as serving when only its launcher died and the server still answers", async () => {
    const { bb, port } = await servingBb();
    try {
      expect(await stillServing(bb)).toBeNull();
      const state = readState()!;
      process.kill(state.launcher, "SIGKILL");
      await until(() => !alive(state.launcher) && bb.launcherExited !== null);
      expect(await answers(bb.base)).toBe(true);
      expect(await stillServing(bb)).toMatch(/launcher exited|is not running/u);
      expect(await portInUse(port + 1)).toBe(true);
    } finally {
      await bb.stop();
      bb.remove();
    }
  });

  posixIt(NO_PROCESS_GROUPS)("checks the processes again right before the rename: a launcher that died after the serving check leaves the earlier marker", async () => {
    const { bb, marker } = await servingBb();
    const out = path.join(dir, "out");
    const file = earlierMarker(out);
    const before = readFileSync(file, "utf8");
    try {
      const state = readState()!;
      // The serving check passes, then the launcher dies before the rename.
      const reason = await publishKeptMarker(file, marker, bb, async () => {
        process.kill(state.launcher, "SIGKILL");
        await until(() => !alive(state.launcher) && bb.launcherExited !== null);
        return null;
      });
      expect(reason).toMatch(/launcher exited|is not running/u);
      expect(readFileSync(file, "utf8")).toBe(before);
    } finally {
      await bb.stop();
      bb.remove();
    }
  });

  posixIt(NO_PROCESS_GROUPS)("after a failed publication stops the whole group: no listener on the server or host daemon port, no run directory, earlier marker kept", async () => {
    const { bb, port, marker } = await servingBb();
    const out = path.join(dir, "out");
    const file = earlierMarker(out);
    const before = readFileSync(file, "utf8");
    const state = readState()!;
    process.kill(state.launcher, "SIGKILL");
    await until(() => !alive(state.launcher) && bb.launcherExited !== null);
    expect(await portInUse(port)).toBe(true);
    expect(await portInUse(port + 1)).toBe(true);

    const result = await keepOrStop(bb, file, marker);
    expect(result.kept).toBe(false);
    expect(result.problems[0]).toMatch(/^--keep: no marker for bb \(/u);
    expect(result.problems).toHaveLength(1);
    await nothingLeft(state, port);
    expect(existsSync(bb.work)).toBe(false);
    expect(readFileSync(file, "utf8")).toBe(before);
  });

  posixIt(NO_PROCESS_GROUPS)("keeps a serving bb and publishes its marker", async () => {
    const { bb, port, marker } = await servingBb();
    const file = path.join(dir, "out", KEPT_MARKER);
    mkdirSync(path.dirname(file), { recursive: true });
    try {
      expect(await keepOrStop(bb, file, marker)).toEqual({ kept: true, problems: [] });
      expect(JSON.parse(readFileSync(file, "utf8"))).toEqual(marker);
      expect(await portInUse(port)).toBe(true);
    } finally {
      await bb.stop();
      bb.remove();
    }
  });
});
