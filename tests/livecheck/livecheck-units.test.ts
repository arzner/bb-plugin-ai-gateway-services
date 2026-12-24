// Pure parts of the live check: transcript and chunk verdicts, budgets,
// redaction, the report, port and environment isolation, live credentials.

import { spawn } from "node:child_process";
import { existsSync, readFileSync } from "node:fs";
import { chmod, mkdir, mkdtemp, rm, symlink, writeFile } from "node:fs/promises";
import net from "node:net";
import { homedir, tmpdir, userInfo } from "node:os";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

import { afterEach, beforeEach, describe, expect, it } from "vitest";

import { checkUpstream, liveCredentials } from "../../tools/livecheck/credentials.js";
import { checkChunks, parseTranscript, type Recording } from "../../tools/livecheck/recordings.js";
import { overBudget, Redactor, renderReport, type Check } from "../../tools/livecheck/report.js";
import { checkPort, isolatedEnv, portBindable, portInUse, touchesLivePorts, which } from "../../tools/livecheck/throwaway-bb.js";
import { NO_FILE_MODES, posixIt } from "../helpers/platform.js";
import { ephemeralRange, freePortPair, MAX_ATTEMPTS, pairCandidate, releasePortPair, reservationDir } from "../helpers/ports.js";
import { REGISTER_TS } from "../helpers/register-ts.js";

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..", "..");

function longRecording(overrides: Partial<Recording> = {}): Recording {
  return {
    id: "long",
    label: "Long",
    name: "long.webm",
    mimeType: "audio/webm",
    bytes: new Uint8Array(),
    long: true,
    seconds: 300,
    pauses: [
      [94, 95],
      [185, 186],
      [277, 278.5],
    ],
    tolerance: 0.05,
    ...overrides,
  };
}

describe("transcripts and chunks", () => {
  it("parses the mock's replies in order and rejects anything else", () => {
    expect(parseTranscript("[chunk-001.wav 94.80s] [chunk-002.wav 5.20s]")).toEqual([
      { name: "chunk-001.wav", seconds: 94.8 },
      { name: "chunk-002.wav", seconds: 5.2 },
    ]);
    expect(parseTranscript("[chunk-001.wav 94.80s] stray words")).toBeNull();
    expect(parseTranscript("")).toBeNull();
  });

  it("accepts contiguous chunks of at most 110 s with every cut in a pause", () => {
    const verdict = checkChunks(longRecording(), parseTranscript("[chunk-001.wav 94.50s] [chunk-002.wav 91.00s] [chunk-003.wav 92.30s] [chunk-004.wav 22.20s]")!);
    expect(verdict).toMatchObject({ ok: true, chunks: [94.5, 91, 92.3, 22.2] });
    expect(verdict.cuts.map((cut) => Number(cut.toFixed(2)))).toEqual([94.5, 185.5, 277.8]);
  });

  it("reports chunks out of order, too long, not covering the recording or cut outside a pause", () => {
    const swapped = checkChunks(longRecording(), parseTranscript("[chunk-002.wav 94.50s] [chunk-001.wav 91.00s] [chunk-003.wav 92.30s] [chunk-004.wav 22.20s]")!);
    expect(swapped.problems.join("\n")).toContain("part 1 is chunk-002.wav");
    const tooLong = checkChunks(longRecording({ pauses: null }), parseTranscript("[chunk-001.wav 111.00s] [chunk-002.wav 100.00s] [chunk-003.wav 89.00s]")!);
    expect(tooLong.problems.join("\n")).toContain("over 110 s");
    const short = checkChunks(longRecording({ pauses: null }), parseTranscript("[chunk-001.wav 100.00s] [chunk-002.wav 100.00s] [chunk-003.wav 99.00s]")!);
    expect(short.problems.join("\n")).toContain("cover 299.00 s of 300.00 s");
    const outside = checkChunks(longRecording(), parseTranscript("[chunk-001.wav 90.00s] [chunk-002.wav 95.50s] [chunk-003.wav 92.30s] [chunk-004.wav 22.20s]")!);
    expect(outside.problems.join("\n")).toContain("cut at 90.00 s is not in a pause");
  });
});

describe("budgets, redaction and the report", () => {
  it("fails a task above 80 % of its budget", () => {
    expect(overBudget({ ms: 6400, budgetMs: 8000 })).toBe(false);
    expect(overBudget({ ms: 6401, budgetMs: 8000 })).toBe(true);
    expect(overBudget({ ms: 9000 })).toBe(false);
  });

  it("redacts the longest secret first and names what it finds", () => {
    const redactor = new Redactor();
    redactor.add("gateway.example.com", "<host>");
    redactor.add("https://gateway.example.com/v1", "<gateway>");
    redactor.addKey("sk-secret-123", "<key>");
    expect(redactor.add("gw", "<short>")).toBe(false);
    expect(redactor.redact("POST https://gateway.example.com/v1/x on gateway.example.com with sk-secret-123")).toBe("POST <gateway>/x on <host> with <key>");
    expect(redactor.find("Bearer sk-secret-123")).toEqual(["<key>"]);
  });

  it("finds a key JSON-escaped, URL-encoded and in raw bytes", () => {
    const key = 'sk-a"b\\c/d+e=f&g';
    const redactor = new Redactor();
    redactor.addKey(key, "<key>");
    expect(redactor.find(JSON.stringify({ token: key }))).toEqual(["<key>"]);
    expect(redactor.find(`https://x.invalid/?key=${encodeURIComponent(key)}`)).toEqual(["<key>"]);
    expect(redactor.findInBytes(Buffer.concat([Buffer.from([0, 255, 1]), Buffer.from(`Authorization: Bearer ${key}`)]))).toEqual(["<key>"]);
    expect(redactor.redact(JSON.stringify({ token: key }))).toBe('{"token":"<key>"}');
    expect(redactor.find("sk-a b c")).toEqual([]);
  });

  it("finds a key form-encoded, strictly percent-encoded and with lower-case hex digits", () => {
    const key = "sk-live key~with!quote'and*star";
    const redactor = new Redactor();
    redactor.addKey(key, "<key>");
    const form = new URLSearchParams([["api_key", key]]).toString();
    expect(form).toContain("+key%7Ewith%21");
    expect(redactor.find(`grant_type=x&${form}`)).toEqual(["<key>"]);
    expect(redactor.find(form.toLowerCase().replace("api_key=", ""))).toEqual(["<key>"]);
    const strict = encodeURIComponent(key).replace(/[!'()*]/gu, (char) => `%${char.charCodeAt(0).toString(16).toUpperCase()}`);
    expect(redactor.find(`?k=${strict}`)).toEqual(["<key>"]);
    expect(redactor.redact(form)).toBe("api_key=<key>");
  });

  it("refuses a key too short to be found reliably instead of skipping it", () => {
    expect(() => new Redactor().addKey("sk-1234", "<api key>")).toThrow(/at least 8/u);
    expect(() => new Redactor().addKey("sk-12345", "<api key>")).not.toThrow();
  });

  it("renders a table and fails when a check failed or something was not checked", () => {
    const checks: Check[] = [
      { area: "Voice", name: "WebM", trigger: "bb voice transcribe", ok: true, details: "4 chunks | in order", ms: 3000, budgetMs: 70000 },
      { area: "Text", name: "Title", trigger: "bb thread spawn", ok: false, details: "no title" },
    ];
    const base = { mode: "mock" as const, bbVersion: "0.52.0", pluginVersion: "0.1.0", notes: [], gateway: null, startedAt: Date.now(), options: { longVoice: false } };
    const failed = renderReport({ ...base, checks, problems: [] });
    expect(failed.json.passed).toBe(false);
    expect(failed.markdown).toContain("**Failed**: 1 of 2 checks passed");
    expect(failed.markdown).toContain("4 chunks \\| in order");
    expect(failed.markdown).toContain("3.0 s (4 % of 70 s)");
    const passed = renderReport({ ...base, checks: [checks[0]!], problems: [] });
    expect(passed.json.passed).toBe(true);
    const notChecked = renderReport({ ...base, checks: [checks[0]!], problems: ["aborted: bb did not start"] });
    expect(notChecked.json.passed).toBe(false);
    expect(notChecked.markdown).toContain("### Not checked");
  });
});

/** Runs `freePortPair()` in a separate Node process on `dir`, offered `offered`; holds the pair until its stdin closes. */
function pickerProcess(dir: string, offered: number[]) {
  const code = `
    const { freePortPair } = await import(process.env.PORTS_HELPER);
    const offered = JSON.parse(process.env.OFFERED);
    process.stdout.write(String(await freePortPair(async () => offered.shift(), async () => true, process.env.PORTS_DIR)) + "\\n");
    process.stdin.on("end", () => process.exit(0)).resume();
  `;
  const child = spawn(process.execPath, ["--import", REGISTER_TS, "--input-type=module", "-e", code], {
    env: { ...process.env, PORTS_HELPER: pathToFileURL(path.join(ROOT, "tests", "helpers", "ports.ts")).href, OFFERED: JSON.stringify(offered), PORTS_DIR: dir },
    stdio: ["pipe", "pipe", "inherit"],
  });
  let out = "";
  const port = new Promise<number>((resolve, reject) => {
    child.stdout.on("data", (chunk: Buffer) => {
      out += chunk.toString();
      if (out.includes("\n")) resolve(Number(out.trim()));
    });
    child.once("exit", (exit) => reject(new Error(`the picker process exited (${exit}) before it picked`)));
  });
  const exited = new Promise<void>((resolve) => child.once("exit", () => resolve()));
  return { child, port, exited };
}

describe("the throwaway bb's isolation", () => {
  // Synthetic candidates reserve in a directory of their own: never against the run's real pairs.
  let portsDir: string;
  beforeEach(async () => {
    portsDir = await mkdtemp(path.join(tmpdir(), "aigws-ports-"));
  });
  afterEach(async () => {
    releasePortPair();
    await rm(portsDir, { recursive: true, force: true });
  });

  it("never probes the working bb's ports when picking a free pair for tests", async () => {
    expect([38884, 38885, 38886, 38887, 38888].map(touchesLivePorts)).toEqual([false, true, true, true, false]);
    const offered = [38885, 38886, 38887, 41000];
    const probed: number[] = [];
    const port = await freePortPair(
      async () => offered.shift()!,
      async (candidate) => {
        probed.push(candidate);
        return true;
      },
      portsDir,
    );
    expect(port).toBe(41000);
    expect(probed).toEqual([41000, 41001]);
  });

  it("picks a test pair only when both ports can be bound", async () => {
    const offered = [30000, 30010, 30020];
    const busy = new Set([30000, 30011]);
    expect(await freePortPair(async () => offered.shift()!, async (candidate) => !busy.has(candidate), portsDir)).toBe(30020);
  });

  it("never hands overlapping pairs to concurrent callers, and frees a pair on release", async () => {
    // Both callers are offered the same candidates; 30101 is also the host daemon port of 30100.
    const offers = () => {
      const offered = [30100, 30101, 30102, 30103];
      return async () => offered.shift()!;
    };
    let release!: () => void;
    const gate = new Promise<void>((resolve) => (release = resolve));
    // The first caller holds its reservation while the second one picks.
    const first = freePortPair(offers(), async () => (await gate, true), portsDir);
    const second = await freePortPair(offers(), async () => true, portsDir);
    release();
    expect(await first).toBe(30100);
    expect(second).toBe(30102);
    releasePortPair(30100);
    expect(await freePortPair(offers(), async () => true, portsDir)).toBe(30100);
  });

  it("never hands overlapping pairs to two processes racing for the same candidates", async () => {
    const offered = [30500, 30501, 30502, 30503, 30504, 30505];
    const pickers = [pickerProcess(portsDir, offered), pickerProcess(portsDir, offered)];
    try {
      const ports = await Promise.all(pickers.map((picker) => picker.port));
      expect(ports.sort()).toEqual([30500, 30502]);
    } finally {
      for (const picker of pickers) picker.child.stdin.end();
      await Promise.all(pickers.map((picker) => picker.exited));
    }
    // Released on exit: both pairs are free again.
    expect(await freePortPair(async () => 30500, async () => true, portsDir)).toBe(30500);
  });

  it("skips the reservation of a process that died without releasing it, and never removes it", async () => {
    const holder = pickerProcess(portsDir, [30600]);
    expect(await holder.port).toBe(30600);
    const lockFile = path.join(portsDir, "30601.lock");
    expect(readFileSync(lockFile, "utf8")).toBe(String(holder.child.pid));
    holder.child.kill("SIGKILL");
    await holder.exited;
    // The stale pair is skipped: the next candidate is taken instead.
    const offered = [30600, 30601, 30602];
    expect(await freePortPair(async () => offered.shift()!, async () => true, portsDir)).toBe(30602);
    expect(readFileSync(lockFile, "utf8")).toBe(String(holder.child.pid));
    expect(readFileSync(path.join(portsDir, "30600.lock"), "utf8")).toBe(String(holder.child.pid));
    // Releasing this process's pairs leaves the dead process's locks alone.
    releasePortPair();
    expect(existsSync(lockFile)).toBe(true);
    expect(existsSync(path.join(portsDir, "30602.lock"))).toBe(false);
  });

  it("keeps reservations in one directory per user, shared by every vitest run", () => {
    expect(reservationDir({ AIGWS_TEST_PORTS_DIR: "/somewhere/ports" })).toBe("/somewhere/ports");
    expect(reservationDir({})).toBe(path.join(tmpdir(), `aigws-test-ports-${userInfo().uid}`));
    // Outside the run's sandbox (vitest.config.ts resolves it before TMPDIR moves).
    expect(path.dirname(reservationDir())).not.toBe(tmpdir());
  });

  posixIt(NO_FILE_MODES)("reserves only in a private directory of this user", async () => {
    const open = path.join(portsDir, "open");
    await mkdir(open, { mode: 0o755 });
    await chmod(open, 0o755);
    await expect(freePortPair(async () => 30700, async () => true, open)).rejects.toThrow(/not a private directory/u);
    const link = path.join(portsDir, "link");
    await symlink(portsDir, link);
    await expect(freePortPair(async () => 30700, async () => true, link)).rejects.toThrow(/not a private directory/u);
  });

  it("gives up after a bounded number of candidates, and passes on errors other than a busy port", async () => {
    await expect(freePortPair(async () => 38886, async () => true, portsDir)).rejects.toThrow(`no free port pair after ${MAX_ATTEMPTS} attempts`);
    await expect(freePortPair(async () => 30200, async () => false, portsDir)).rejects.toThrow(/no free port pair/u);
    const emfile = Object.assign(new Error("too many open files"), { code: "EMFILE" });
    await expect(
      freePortPair(
        async () => 30300,
        async () => {
          throw emfile;
        },
        portsDir,
      ),
    ).rejects.toBe(emfile);
    // The failed pick left no reservation behind.
    expect(await freePortPair(async () => 30300, async () => true, portsDir)).toBe(30300);
  });

  it("picks test pairs outside the range the kernel hands out for outgoing connections", () => {
    expect(ephemeralRange(() => "32768\t60999\n")).toEqual([32768, 60999]);
    expect(ephemeralRange(() => "garbage")).toEqual([49152, 65535]);
    expect(
      ephemeralRange(() => {
        throw new Error("no /proc");
      }),
    ).toEqual([49152, 65535]);
    // 32767 would put the host daemon on 32768; 40000 lies inside.
    const offered = [32767, 40000, 60999, 32766];
    expect(pairCandidate([32768, 60999], () => offered.shift()!)).toBe(32766);
    const above = [40000, 61000];
    expect(pairCandidate([32768, 60999], () => above.shift()!)).toBe(61000);
    expect(() => pairCandidate([1024, 65535])).toThrow(/no port pair/u);
    const [low, high] = ephemeralRange();
    for (let i = 0; i < 200; i += 1) {
      const port = pairCandidate();
      expect(port + 1 < low || port > high).toBe(true);
    }
  });

  // Linux only: there a connected socket without SO_REUSEADDR blocks a bind of its local port. On
  // macOS libuv's SO_REUSEADDR lets the same user bind over an established connection.
  it.skipIf(process.platform !== "linux")("counts a port held by a connection's local end as not bindable, though nothing listens there (Linux)", async () => {
    const server = net.createServer((socket) => socket.on("error", () => {}));
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", () => resolve()));
    const client = net.connect({ host: "127.0.0.1", port: (server.address() as net.AddressInfo).port });
    try {
      await new Promise<void>((resolve, reject) => client.once("connect", () => resolve()).once("error", reject));
      const local = client.localPort!;
      expect(await portInUse(local)).toBe(false);
      expect(await portBindable(local)).toBe(false);
    } finally {
      client.destroy();
      await new Promise<void>((resolve) => server.close(() => resolve()));
    }
    const port = await freePortPair();
    expect(await portBindable(port)).toBe(true);
  });

  it("refuses the working bb's ports and the host daemon port next to them", () => {
    expect(checkPort("39926")).toBe(39926);
    expect(() => checkPort("38886")).toThrow(/bb you work in/u);
    expect(() => checkPort("38885")).toThrow(/bb you work in/u);
    expect(() => checkPort("80")).toThrow(/invalid/u);
  });

  posixIt(NO_FILE_MODES)("finds an executable on a PATH, as the title check's preflight for pi does", async () => {
    const dir = await mkdtemp(path.join(tmpdir(), "aigws-which-"));
    try {
      await writeFile(path.join(dir, "pi"), "#!/bin/sh\n");
      expect(which("pi", dir)).toBeNull();
      await chmod(path.join(dir, "pi"), 0o755);
      expect(which("pi", ["/nonexistent", dir].join(path.delimiter))).toBe(path.join(dir, "pi"));
      expect(which("pi", "/nonexistent")).toBeNull();
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });

  it("passes only an allow-list of variables and points everything at the fake HOME", () => {
    const realBb = path.join(homedir(), ".bb", "app-versions", "0.52.0", "bin");
    const env = isolatedEnv(
      {
        PATH: ["/usr/bin", realBb, "/opt/tools"].join(path.delimiter),
        LANG: "C.UTF-8",
        BB_CLI: "/somewhere/bb",
        BB_THREAD_ID: "thr_x",
        AI_GATEWAY_API_KEY: "sk-real",
        OMNIROUTE_API_KEY: "sk-real",
        OPENAI_API_KEY: "sk-real",
        CODEX_HOME: "/home/me/.codex",
        GIT_DIR: "/repo/.git",
        SSH_AUTH_SOCK: "/tmp/agent",
        NODE_OPTIONS: "--require /x.js",
        HOME: "/home/me",
      },
      { home: "/tmp/fake", base: "http://127.0.0.1:39926", dataDir: "/tmp/data", hostDaemonPort: 39927, extra: { AI_GATEWAY_BASE_URL: "http://127.0.0.1:1/v1" } },
    );
    expect(env).toEqual({
      PATH: ["/usr/bin", "/opt/tools"].join(path.delimiter),
      LANG: "C.UTF-8",
      HOME: "/tmp/fake",
      XDG_CONFIG_HOME: path.join("/tmp/fake", ".config"),
      XDG_DATA_HOME: path.join("/tmp/fake", ".local", "share"),
      XDG_STATE_HOME: path.join("/tmp/fake", ".local", "state"),
      XDG_CACHE_HOME: path.join("/tmp/fake", ".cache"),
      GIT_CONFIG_NOSYSTEM: "1",
      BB_SERVER_URL: "http://127.0.0.1:39926",
      BB_DATA_DIR: "/tmp/data",
      BB_HOST_DAEMON_PORT: "39927",
      BB_CLI_ERROR_LOG: "0",
      AI_GATEWAY_BASE_URL: "http://127.0.0.1:1/v1",
    });
  });
});

describe("live credentials", () => {
  let dir: string;
  beforeEach(async () => {
    dir = await mkdtemp(path.join(tmpdir(), "aigws-live-"));
  });
  afterEach(async () => {
    await rm(dir, { recursive: true, force: true });
  });

  posixIt(NO_FILE_MODES)("resolves an env file with the plugin's rules (a key and the one gateway origin it names)", async () => {
    const file = path.join(dir, "gateway.env");
    await writeFile(file, "OMNIROUTE_API_KEY=sk-live-0123456789\nGOOGLE_GEMINI_BASE_URL=https://gateway.example.com/v1beta\n");
    await chmod(file, 0o600);
    await expect(liveCredentials(file, {})).resolves.toEqual({ baseUrl: "https://gateway.example.com/v1", apiKey: "sk-live-0123456789", origin: "--env-file" });
  });

  posixIt(NO_FILE_MODES)("refuses a permissive or symlinked env file", async () => {
    const file = path.join(dir, "gateway.env");
    await writeFile(file, "AI_GATEWAY_API_KEY=sk-live-0123456789\nAI_GATEWAY_BASE_URL=https://gateway.example.com/v1\n");
    await chmod(file, 0o644);
    await expect(liveCredentials(file, {})).rejects.toThrow(/has mode 0644/u);
    await chmod(file, 0o600);
    const link = path.join(dir, "link.env");
    await symlink(file, link);
    await expect(liveCredentials(link, {})).rejects.toThrow(/is a symlink/u);
  });

  it("takes only AI_GATEWAY_* and OMNIROUTE_* from the environment", async () => {
    await expect(
      liveCredentials(undefined, { AI_GATEWAY_API_KEY: "sk-live-0123456789", AI_GATEWAY_BASE_URL: "https://gateway.example.com", ANTHROPIC_BASE_URL: "https://other.example.com" }),
    ).resolves.toMatchObject({ baseUrl: "https://gateway.example.com/v1", origin: "environment" });
    // A vendor URL from the caller's environment is not a gateway the key may go to.
    await expect(liveCredentials(undefined, { OMNIROUTE_API_KEY: "sk-live-0123456789", ANTHROPIC_BASE_URL: "https://gateway.example.com" })).rejects.toThrow(
      /live mode needs a gateway URL and key/u,
    );
  });

  it("refuses a gateway on a bb port of this machine", () => {
    expect(() => checkUpstream("http://127.0.0.1:38886/v1", 39926)).toThrow(/a bb on this machine/u);
    expect(() => checkUpstream("http://localhost:39927/v1", 39926)).toThrow(/a bb on this machine/u);
    expect(() => checkUpstream("https://gateway.example.com/v1", 39926)).not.toThrow();
  });
});
