// A throwaway bb for the live check: its own ports, data directory, HOME and
// environment, so it can never reach the bb an agent works in, nor read this
// machine's real keys (~/.config/bb/omniroute-runtime.env, ~/.codex, ...).

import { execFile, execFileSync, spawn } from "node:child_process";
import { closeSync, existsSync, mkdirSync, mkdtempSync, openSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import net from "node:net";
import { homedir, tmpdir } from "node:os";
import { delimiter, join, resolve, sep } from "node:path";
import { setTimeout as sleep } from "node:timers/promises";

/** Server and host daemon ports of the bb you work in. Nothing here may touch them. */
export const LIVE_PORTS: ReadonlySet<number> = new Set([38886, 38887]);
/**
 * Default server port; the host daemon gets the next one. Other live checks
 * on the same machine: `bb-plugin-i18n` 39886/39887 (and 39890),
 * `bb-plugin-ai-gateway-usage` 39906/39907.
 */
export const DEFAULT_PORT = 39926;
const CACHE_NAME = "bb-plugin-ai-gateway-services";

/** Refuses ports of the working bb and anything outside 1024..65534 (the host daemon takes port + 1). */
export function checkPort(raw: string): number {
  const port = Number(raw);
  if (!Number.isInteger(port) || port < 1024 || port > 65534) throw new Error(`invalid --port: ${raw}`);
  if (LIVE_PORTS.has(port) || LIVE_PORTS.has(port + 1)) {
    throw new Error(`ports ${[...LIVE_PORTS].join("/")} belong to the bb you work in; pass another --port`);
  }
  return port;
}

/** Variables passed through to the throwaway bb; everything else (BB_*, provider keys, XDG_*, GIT_*, ...) is dropped. */
const KEPT_ENV = /^(PATH|LANG|LANGUAGE|LC_[A-Z_]+|TZ|TMPDIR|TEMP|TMP|SHELL|USER|LOGNAME|TERM|CI)$/u;

/** The environment of every process of the throwaway bb: allow-listed, then pointed at the fake HOME. */
export function isolatedEnv(
  source: NodeJS.ProcessEnv,
  setup: { home: string; base: string; dataDir: string; hostDaemonPort: number; extra?: Record<string, string> },
): Record<string, string> {
  const env: Record<string, string> = {};
  for (const [key, value] of Object.entries(source)) {
    if (value !== undefined && KEPT_ENV.test(key)) env[key] = value;
  }
  // No directory of the real ~/.bb on PATH: nothing may find the working bb's CLI.
  const realBb = join(homedir(), ".bb");
  if (env.PATH !== undefined) {
    env.PATH = env.PATH.split(delimiter)
      .filter((entry) => entry !== "" && resolve(entry) !== realBb && !resolve(entry).startsWith(realBb + sep))
      .join(delimiter);
  }
  Object.assign(env, {
    HOME: setup.home,
    XDG_CONFIG_HOME: join(setup.home, ".config"),
    XDG_DATA_HOME: join(setup.home, ".local", "share"),
    XDG_STATE_HOME: join(setup.home, ".local", "state"),
    XDG_CACHE_HOME: join(setup.home, ".cache"),
    GIT_CONFIG_NOSYSTEM: "1",
    BB_SERVER_URL: setup.base,
    BB_DATA_DIR: setup.dataDir,
    BB_HOST_DAEMON_PORT: String(setup.hostDaemonPort),
    BB_CLI_ERROR_LOG: "0",
    ...setup.extra,
  });
  return env;
}

/** True when something accepts TCP connections on 127.0.0.1:<port>. No HTTP is sent. */
export function portInUse(port: number): Promise<boolean> {
  return new Promise((done) => {
    const socket = net.connect({ host: "127.0.0.1", port });
    const finish = (inUse: boolean) => {
      socket.destroy();
      done(inUse);
    };
    socket.setTimeout(1000, () => finish(false));
    socket.once("connect", () => finish(true));
    socket.once("error", () => finish(false));
  });
}

/** The unpacked `bb-app` package of `version`: --bb-app, the global install when it matches, or a private npm cache. */
export function findBbApp(version: string, explicit: string | undefined, log: (line: string) => void): string {
  if (explicit !== undefined) return resolve(explicit);
  try {
    const global = join(execFileSync("npm", ["root", "-g"], { encoding: "utf8" }).trim(), "bb-app");
    if ((JSON.parse(readFileSync(join(global, "package.json"), "utf8")) as { version?: string }).version === version) return global;
  } catch {}
  const cache = join(process.env.XDG_CACHE_HOME ?? join(homedir(), ".cache"), CACHE_NAME, `bb-app-${version}`);
  const pkg = join(cache, "node_modules", "bb-app");
  if (!existsSync(join(pkg, "package.json"))) {
    log(`installing bb-app@${version} into ${cache}`);
    mkdirSync(cache, { recursive: true });
    execFileSync("npm", ["install", "--prefix", cache, `bb-app@${version}`, "--no-audit", "--no-fund", "--loglevel=error"], {
      stdio: "inherit",
    });
  }
  return pkg;
}

export interface CliResult {
  code: number;
  stdout: string;
  stderr: string;
  /** Wall-clock time of the command, CLI start-up included. */
  ms: number;
}

export interface StartOptions {
  port: number;
  version: string;
  appDir?: string | undefined;
  /** Extra variables for the bb server (live mode: the gateway URL and key, nothing else). */
  serverEnv?: Record<string, string>;
  log: (line: string) => void;
}

export class ThrowawayBb {
  readonly base: string;
  readonly home: string;
  readonly dataDir: string;
  readonly logPath: string;
  private pid: number | null = null;
  private exited: string | null = null;
  private shutdown: Promise<boolean> | null = null;

  private constructor(
    readonly app: string,
    readonly version: string,
    readonly port: number,
    readonly work: string,
    private readonly serverEnv: Record<string, string>,
    private readonly log: (line: string) => void,
  ) {
    this.base = `http://127.0.0.1:${port}`;
    this.home = join(work, "home");
    this.dataDir = join(work, "data");
    this.logPath = join(work, "bb.log");
  }

  static async start(options: StartOptions): Promise<ThrowawayBb> {
    const { port } = options;
    if ((await portInUse(port)) || (await portInUse(port + 1))) {
      throw new Error(
        `port ${port} or ${port + 1} is in use (a bb left over from an earlier live check?); stop it or pass another --port`,
      );
    }
    const app = findBbApp(options.version, options.appDir, options.log);
    const work = mkdtempSync(join(tmpdir(), "bb-aigws-livecheck-"));
    const bb = new ThrowawayBb(app, options.version, port, work, options.serverEnv ?? {}, options.log);
    await bb.launch();
    return bb;
  }

  /** Environment for the bb CLI: the isolated one, without the server-only gateway variables. */
  env(): Record<string, string> {
    return isolatedEnv(process.env, { home: this.home, base: this.base, dataDir: this.dataDir, hostDaemonPort: this.port + 1 });
  }

  private async launch(): Promise<void> {
    // Key-file checks refuse group- or world-writable ancestors: keep the fake HOME private.
    mkdirSync(this.home, { mode: 0o700 });
    mkdirSync(join(this.home, ".config", "bb"), { recursive: true, mode: 0o700 });
    mkdirSync(this.dataDir, { mode: 0o700 });
    // Commits made by `bb environment commit` need an identity; never the real one, never signed.
    writeFileSync(
      join(this.home, ".gitconfig"),
      "[user]\n\tname = bb live check\n\temail = livecheck@example.invalid\n[commit]\n\tgpgsign = false\n[tag]\n\tgpgsign = false\n[init]\n\tdefaultBranch = main\n",
      { mode: 0o600 },
    );
    const logFile = openSync(this.logPath, "a", 0o600);
    const child = spawn(
      process.execPath,
      [
        join(this.app, "dist", "bb-app.js"),
        "--data-dir", this.dataDir,
        "--server-port", String(this.port),
        "--host-daemon-port", String(this.port + 1),
        "--no-in-app-updates",
        "--bundled",
      ],
      {
        stdio: ["ignore", logFile, logFile],
        detached: true,
        env: isolatedEnv(process.env, {
          home: this.home,
          base: this.base,
          dataDir: this.dataDir,
          hostDaemonPort: this.port + 1,
          extra: this.serverEnv,
        }),
      },
    );
    closeSync(logFile);
    this.pid = child.pid ?? null;
    child.on("exit", (code, signal) => {
      this.exited = code !== null ? String(code) : (signal ?? "unknown");
    });
    child.unref();
    this.log(`bb ${this.version} starting on ${this.base}`);
    for (let second = 0; second < 120; second += 1) {
      if (this.exited !== null) throw new Error(`bb exited during start (${this.exited}); see ${this.logPath}`);
      if (await portInUse(this.port)) {
        try {
          // Own port only, and never follow a redirect elsewhere.
          await fetch(`${this.base}/`, { redirect: "manual", signal: AbortSignal.timeout(2000) });
          return;
        } catch {}
      }
      await sleep(1000);
    }
    throw new Error(`bb did not answer on ${this.base} within 120 s`);
  }

  get launcherExited(): string | null {
    return this.exited;
  }

  /** Waits until the server answers again (after a restart under load); false on timeout. */
  async waitUntilAnswering(timeoutMs: number): Promise<boolean> {
    const deadline = Date.now() + timeoutMs;
    while (Date.now() < deadline) {
      if (this.exited !== null) return false;
      try {
        await fetch(`${this.base}/`, { redirect: "manual", signal: AbortSignal.timeout(2000) });
        return true;
      } catch {}
      await sleep(1000);
    }
    return false;
  }

  /** The last lines of the launcher's, server's, host daemon's and this plugin's logs, for a failed run. */
  logTails(lines: number, pluginId: string): string {
    const wanted = this.logFiles().filter((file) => {
      const relative = file.slice(this.work.length + 1);
      return relative === "bb.log" || /^data\/logs\//u.test(relative) || relative.includes(`/plugins/${pluginId}/`);
    });
    return wanted
      .map((file) => `==> ${file.slice(this.work.length + 1)} <==\n${readFileSync(file, "utf8").split("\n").slice(-lines).join("\n")}`)
      .join("\n\n");
  }

  /** Run the throwaway bb's own CLI (never the one on PATH). Asynchronous: the mock gateway lives in this process. */
  cli(args: string[], options: { timeoutMs?: number } = {}): Promise<CliResult> {
    const started = performance.now();
    return new Promise((done) => {
      execFile(
        process.execPath,
        [join(this.app, "dist", "bb.js"), ...args],
        { encoding: "utf8", env: this.env(), maxBuffer: 64 * 1024 * 1024, timeout: options.timeoutMs ?? 120_000 },
        (error, stdout, stderr) => {
          const code = error === null ? 0 : typeof error.code === "number" ? error.code : 1;
          done({ code, stdout, stderr, ms: performance.now() - started });
        },
      );
    });
  }

  /** Run a CLI command with `--json` and parse its output; throws with stderr on failure. */
  async json<T = unknown>(args: string[], options: { timeoutMs?: number } = {}): Promise<T> {
    const result = await this.cli([...args, "--json"], options);
    if (result.code !== 0) throw new Error(`bb ${args.slice(0, 3).join(" ")} failed (${result.code}): ${(result.stderr || result.stdout).trim().slice(0, 400)}`);
    return JSON.parse(result.stdout) as T;
  }

  /** Every log bb wrote: launcher output, server, host daemon, plugins. */
  logFiles(): string[] {
    const files = existsSync(this.logPath) ? [this.logPath] : [];
    const walk = (dir: string) => {
      if (!existsSync(dir)) return;
      for (const entry of readdirSync(dir, { withFileTypes: true })) {
        const path = join(dir, entry.name);
        if (entry.isDirectory()) walk(path);
        else if (entry.isFile() && (/\.(log|jsonl)(\.\d+)?$/u.test(entry.name) || path.includes(`${sep}logs${sep}`))) files.push(path);
      }
    };
    walk(this.dataDir);
    return files;
  }

  private alive(): boolean {
    if (this.pid === null) return false;
    for (const target of [this.pid, -this.pid]) {
      try {
        process.kill(target, 0);
        return true;
      } catch {}
    }
    return false;
  }

  private async remains(): Promise<boolean> {
    return this.alive() || (await portInUse(this.port)) || (await portInUse(this.port + 1));
  }

  /**
   * Stop bb and delete its files. Idempotent: every exit path, signals
   * included, awaits the same promise. The fake HOME (which may hold a key)
   * is always deleted; the rest only once bb is gone, unless `keepData`.
   */
  stop(options: { keepData?: boolean } = {}): Promise<boolean> {
    this.shutdown ??= (async () => {
      try {
        execFileSync(process.execPath, [join(this.app, "dist", "bb-app.js"), "stop", "--data-dir", this.dataDir], {
          stdio: "ignore",
          timeout: 60_000,
          env: this.env(),
        });
      } catch {}
      for (const signal of ["SIGTERM", "SIGKILL"] as const) {
        if (!(await this.remains())) break;
        if (this.pid !== null) {
          try {
            process.kill(-this.pid, signal);
          } catch {}
        }
        for (let i = 0; i < 20 && (await this.remains()); i += 1) await sleep(500);
      }
      rmSync(this.home, { recursive: true, force: true });
      if (await this.remains()) {
        this.log(`bb did not stop (ports ${this.port}/${this.port + 1}); its data stays in ${this.work}`);
        return false;
      }
      if (!options.keepData) rmSync(this.work, { recursive: true, force: true });
      return true;
    })();
    return this.shutdown;
  }
}
