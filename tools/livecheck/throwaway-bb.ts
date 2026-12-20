// A throwaway bb for the live check: its own ports, data directory, HOME and
// environment, so it can never reach the bb an agent works in, nor read this
// machine's real keys (~/.config/bb/omniroute-runtime.env, ~/.codex, ...).
//
// Lifecycle: `prepare()` finds bb-app and creates the work directory and
// returns the instance, so the caller owns it before anything runs;
// `launch()` starts bb; `stop()` stops every process of it and deletes
// nothing, so its files can be inspected; `remove()` deletes them.

import { spawn } from "node:child_process";
import { accessSync, closeSync, constants, existsSync, mkdirSync, mkdtempSync, openSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import net from "node:net";
import { homedir, tmpdir } from "node:os";
import { delimiter, join, resolve, sep } from "node:path";
import { setTimeout as sleep } from "node:timers/promises";

import { answers } from "./kept-bb.js";
import { walkFiles } from "./leaks.js";

/** Server and host daemon ports of the bb you work in. Nothing here may touch them. */
export const LIVE_PORTS: ReadonlySet<number> = new Set([38886, 38887]);
/**
 * Default server port; the host daemon gets the next one. Other live checks
 * on the same machine: `bb-plugin-i18n` 39886/39887 (and 39890),
 * `bb-plugin-ai-gateway-usage` 39906/39907.
 */
export const DEFAULT_PORT = 39926;
const CACHE_NAME = "bb-plugin-ai-gateway-services";

/** True when a server port or its host daemon port (port + 1) is one of the working bb's. */
export function touchesLivePorts(port: number): boolean {
  return LIVE_PORTS.has(port) || LIVE_PORTS.has(port + 1);
}

/** Refuses ports of the working bb and anything outside 1024..65534 (the host daemon takes port + 1). */
export function checkPort(raw: string): number {
  const port = Number(raw);
  if (!Number.isInteger(port) || port < 1024 || port > 65534) throw new Error(`invalid --port: ${raw}`);
  if (touchesLivePorts(port)) {
    throw new Error(`ports ${[...LIVE_PORTS].join("/")} belong to the bb you work in; pass another --port`);
  }
  return port;
}

/** Variables passed through to the throwaway bb; everything else (BB_*, provider keys, XDG_*, GIT_*, ...) is dropped. */
const KEPT_ENV = /^(PATH|LANG|LANGUAGE|LC_[A-Z_]+|TZ|TMPDIR|TEMP|TMP|SHELL|USER|LOGNAME|TERM|CI)$/u;

/** The allow-listed variables, with every directory of the real ~/.bb removed from PATH. */
export function allowListed(source: NodeJS.ProcessEnv): Record<string, string> {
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
  return env;
}

/** The environment of every process of the throwaway bb: allow-listed, then pointed at the fake HOME. */
export function isolatedEnv(
  source: NodeJS.ProcessEnv,
  setup: { home: string; base: string; dataDir: string; hostDaemonPort: number; extra?: Record<string, string> },
): Record<string, string> {
  return {
    ...allowListed(source),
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
  };
}

/** The first executable called `name` on `path`, or null. */
export function which(name: string, path: string | undefined): string | null {
  for (const dir of (path ?? "").split(delimiter)) {
    if (dir === "") continue;
    const candidate = join(dir, name);
    try {
      if (statSync(candidate).isFile()) {
        accessSync(candidate, constants.X_OK);
        return candidate;
      }
    } catch {}
  }
  return null;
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

/**
 * True when a server could listen on 127.0.0.1:<port> right now. Stricter
 * than `!portInUse()`: a connection whose local end holds the port (any
 * outgoing connection the kernel gave that ephemeral port) accepts nothing,
 * yet makes `listen` fail with EADDRINUSE (on Linux; macOS lets the same
 * user bind over it). Sends nothing to anyone. EADDRINUSE and EACCES mean
 * "not bindable"; any other error (EMFILE, ...) is thrown, not taken for a
 * busy port.
 */
export function portBindable(port: number): Promise<boolean> {
  return new Promise((done, fail) => {
    const server = net.createServer();
    server.once("error", (error: NodeJS.ErrnoException) => {
      if (error.code === "EADDRINUSE" || error.code === "EACCES") done(false);
      else fail(error);
    });
    server.listen({ port, host: "127.0.0.1", exclusive: true }, () => server.close(() => done(true)));
  });
}

/** Every process the live check started besides bb (npm, the bb CLI), each in its own process group. */
const children = new Map<number, Promise<void>>();

function killGroup(pid: number, signal: NodeJS.Signals): void {
  try {
    process.kill(-pid, signal);
  } catch {}
}

/**
 * Run a helper command in its own process group, owned until it ends:
 * `stopChildren()` kills it (and whatever it started) on teardown, so a
 * signal during an npm install or a CLI call leaves nothing running.
 */
export function run(
  command: string,
  args: string[],
  env: Record<string, string>,
  timeoutMs: number,
  cwd?: string,
): Promise<{ code: number; stdout: string; stderr: string }> {
  return new Promise((done) => {
    const child = spawn(command, args, { env, cwd, detached: true, stdio: ["ignore", "pipe", "pipe"] });
    let stdout = "";
    let stderr = "";
    child.stdout.setEncoding("utf8").on("data", (chunk: string) => (stdout += chunk));
    child.stderr.setEncoding("utf8").on("data", (chunk: string) => (stderr += chunk));
    const timer = setTimeout(() => {
      if (child.pid !== undefined) killGroup(child.pid, "SIGKILL");
    }, timeoutMs);
    let finished!: () => void;
    const ended = new Promise<void>((resolve) => (finished = resolve));
    if (child.pid !== undefined) children.set(child.pid, ended);
    const end = (code: number) => {
      clearTimeout(timer);
      if (child.pid !== undefined) {
        children.delete(child.pid);
        // Whatever it started in its group goes with it.
        killGroup(child.pid, "SIGKILL");
      }
      finished();
      done({ code, stdout, stderr });
    };
    child.on("error", (error) => {
      stderr += String(error);
      end(127);
    });
    child.on("close", (code, signal) => end(code ?? (signal !== null ? 128 : 1)));
  });
}

/** Stop every helper process still running (SIGTERM, then SIGKILL); resolves when all have ended. */
export async function stopChildren(): Promise<void> {
  const running = [...children.entries()];
  for (const [pid] of running) killGroup(pid, "SIGTERM");
  const all = Promise.all(running.map(([, ended]) => ended));
  const grace = await Promise.race([all.then(() => true), sleep(3000).then(() => false)]);
  if (!grace) {
    for (const [pid] of running) killGroup(pid, "SIGKILL");
    await all;
  }
}

/** The live check's private cache directory (bb-app downloads, npm's HOME and cache). */
function cacheDir(): string {
  return join(process.env.XDG_CACHE_HOME ?? join(homedir(), ".cache"), CACHE_NAME);
}

/** How npm runs: its environment and its working directory. */
export interface NpmSetup {
  env: Record<string, string>;
  cwd: string;
}

/**
 * npm's environment and working directory, all inside the private cache.
 * The allow-listed variables only (no npm_config_* or proxy of this
 * machine), its own HOME and npm cache, and empty user and global config
 * files written for the run, so neither the real ~/.npmrc nor npm's
 * installation-wide etc/npmrc applies. The working directory holds its own
 * package.json and an empty .npmrc: npm looks no further up for a project
 * .npmrc.
 */
export function npmSetup(source: NodeJS.ProcessEnv = process.env, cache: string = cacheDir()): NpmSetup {
  const npmHome = join(cache, "npm-home");
  const cwd = join(npmHome, "project");
  mkdirSync(cwd, { recursive: true, mode: 0o700 });
  const userconfig = join(npmHome, ".npmrc");
  const globalconfig = join(npmHome, "global-npmrc");
  for (const file of [userconfig, globalconfig, join(cwd, ".npmrc")]) writeFileSync(file, "", { mode: 0o600 });
  writeFileSync(join(cwd, "package.json"), '{ "private": true }\n', { mode: 0o600 });
  return {
    env: {
      ...allowListed(source),
      HOME: npmHome,
      npm_config_userconfig: userconfig,
      npm_config_globalconfig: globalconfig,
      npm_config_cache: join(cache, "npm-cache"),
      npm_config_update_notifier: "false",
      npm_config_fund: "false",
      npm_config_audit: "false",
    },
    cwd,
  };
}

/**
 * The unpacked `bb-app` package of `version`: --bb-app, the global install
 * when it matches, or a private cache. npm runs as `npmSetup()` sets it up,
 * with piped output: no BB_* variable, no key, no npm config of this machine.
 */
export async function findBbApp(version: string, explicit: string | undefined, log: (line: string) => void): Promise<string> {
  if (explicit !== undefined) return resolve(explicit);
  const cache = cacheDir();
  const npm = npmSetup();
  const root = await run("npm", ["root", "-g"], npm.env, 60_000, npm.cwd);
  if (root.code === 0) {
    const global = join(root.stdout.trim(), "bb-app");
    try {
      if ((JSON.parse(readFileSync(join(global, "package.json"), "utf8")) as { version?: string }).version === version) return global;
    } catch {}
  }
  const dir = join(cache, `bb-app-${version}`);
  const pkg = join(dir, "node_modules", "bb-app");
  if (!existsSync(join(pkg, "package.json"))) {
    log(`installing bb-app@${version} into ${dir}`);
    mkdirSync(dir, { recursive: true });
    const installed = await run("npm", ["install", "--prefix", dir, `bb-app@${version}`, "--loglevel=error"], npm.env, 600_000, npm.cwd);
    if (installed.code !== 0) {
      throw new Error(`npm install bb-app@${version} failed (${installed.code}): ${(installed.stderr || installed.stdout).trim().split("\n").slice(-5).join(" ")}`);
    }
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

export interface BbOptions {
  port: number;
  version: string;
  appDir?: string | undefined;
  /** Extra variables for the bb server (live mode: the gateway URL and key, nothing else). */
  serverEnv?: Record<string, string>;
  /** How long bb may take to answer after the launch (default 120 s). */
  startTimeoutMs?: number;
  log: (line: string) => void;
}

export class ThrowawayBb {
  readonly base: string;
  readonly home: string;
  readonly dataDir: string;
  readonly logPath: string;
  private pid: number | null = null;
  private exited: string | null = null;
  private stopping: Promise<boolean> | null = null;
  private stoppedCleanly = false;

  private constructor(
    readonly app: string,
    readonly port: number,
    readonly work: string,
    private readonly options: BbOptions,
  ) {
    this.base = `http://127.0.0.1:${port}`;
    this.home = join(work, "home");
    this.dataDir = join(work, "data");
    this.logPath = join(work, "bb.log");
  }

  /** Finds bb-app and creates the work directory; nothing runs yet, so the caller owns the instance before `launch()`. */
  static async prepare(options: BbOptions): Promise<ThrowawayBb> {
    const app = await findBbApp(options.version, options.appDir, options.log);
    // No await between creating the directory and handing the instance over.
    return new ThrowawayBb(app, options.port, mkdtempSync(join(tmpdir(), "bb-aigws-livecheck-")), options);
  }

  /** Environment for the bb CLI: the isolated one, without the server-only gateway variables. */
  env(): Record<string, string> {
    return isolatedEnv(process.env, { home: this.home, base: this.base, dataDir: this.dataDir, hostDaemonPort: this.port + 1 });
  }

  async launch(): Promise<void> {
    // Not only a listener: a connection holding either port as its local end would make bb's listen fail too.
    if (!(await portBindable(this.port)) || !(await portBindable(this.port + 1))) {
      throw new Error(`port ${this.port} or ${this.port + 1} is in use (a bb left over from an earlier live check?); stop it or pass another --port`);
    }
    // Key-file checks refuse group- or world-writable ancestors: keep the fake HOME private.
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
          extra: this.options.serverEnv ?? {},
        }),
      },
    );
    closeSync(logFile);
    this.pid = child.pid ?? null;
    child.on("exit", (code, signal) => {
      this.exited = code !== null ? String(code) : (signal ?? "unknown");
    });
    child.unref();
    const timeoutMs = this.options.startTimeoutMs ?? 120_000;
    this.options.log(`bb ${this.options.version} starting on ${this.base}`);
    const deadline = Date.now() + timeoutMs;
    while (Date.now() < deadline) {
      if (this.exited !== null) throw new Error(`bb exited during start (${this.exited}); see bb-log-tail.txt`);
      if (this.stopping !== null) throw new Error("stopped while starting");
      // Own port only, over a direct connection that follows nothing.
      if ((await portInUse(this.port)) && (await answers(this.base, 2000))) return;
      await sleep(500);
    }
    throw new Error(`bb did not answer on ${this.base} within ${Math.round(timeoutMs / 1000)} s`);
  }

  get launcherExited(): string | null {
    return this.exited;
  }

  /** Waits until the server answers again (after a restart under load); false on timeout. */
  async waitUntilAnswering(timeoutMs: number): Promise<boolean> {
    const deadline = Date.now() + timeoutMs;
    while (Date.now() < deadline) {
      if (this.exited !== null || this.stopping !== null) return false;
      if (await answers(this.base, 2000)) return true;
      await sleep(1000);
    }
    return false;
  }

  /** The last lines of the launcher's, server's, host daemon's and this plugin's logs, for a failed run. */
  logTails(lines: number, pluginId: string): string {
    const wanted = walkFiles(this.work).files.filter((file) => {
      const relative = file.slice(this.work.length + 1);
      return relative === "bb.log" || /^data\/logs\//u.test(relative) || (relative.includes(`/plugins/${pluginId}/`) && relative.includes("/logs/"));
    });
    return wanted
      .map((file) => `==> ${file.slice(this.work.length + 1)} <==\n${readFileSync(file, "utf8").split("\n").slice(-lines).join("\n")}`)
      .join("\n\n");
  }

  /** Run the throwaway bb's own CLI (never the one on PATH). Asynchronous: the mock gateway lives in this process. */
  cli(args: string[], options: { timeoutMs?: number } = {}): Promise<CliResult> {
    const started = performance.now();
    return run(process.execPath, [join(this.app, "dist", "bb.js"), ...args], this.env(), options.timeoutMs ?? 120_000).then((result) => ({
      ...result,
      ms: performance.now() - started,
    }));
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
   * Stop every process of this bb: `bb-app stop`, then SIGTERM and SIGKILL
   * to its process group. Deletes nothing. Idempotent: every exit path,
   * signals included, awaits the same promise. True when nothing is left.
   */
  stop(): Promise<boolean> {
    this.stopping ??= (async () => {
      if (this.pid === null) return (this.stoppedCleanly = true);
      await run(process.execPath, [join(this.app, "dist", "bb-app.js"), "stop", "--data-dir", this.dataDir], this.env(), 60_000);
      for (const signal of ["SIGTERM", "SIGKILL"] as const) {
        if (!(await this.remains())) break;
        try {
          process.kill(-this.pid, signal);
        } catch {}
        for (let i = 0; i < 20 && (await this.remains()); i += 1) await sleep(250);
      }
      this.stoppedCleanly = !(await this.remains());
      if (!this.stoppedCleanly) this.options.log(`bb did not stop (ports ${this.port}/${this.port + 1}); its data stays in ${this.work}`);
      return this.stoppedCleanly;
    })();
    return this.stopping;
  }

  /**
   * Delete the fake HOME (it may hold a key) always, the rest once bb has
   * stopped. Returns the run directory when anything of it is left (a
   * failed deletion, or bb did not stop), else null.
   */
  remove(): string | null {
    try {
      rmSync(this.home, { recursive: true, force: true });
    } catch {}
    if (this.stoppedCleanly || this.pid === null) {
      try {
        rmSync(this.work, { recursive: true, force: true });
      } catch {}
    }
    return existsSync(this.work) ? this.work : null;
  }
}
