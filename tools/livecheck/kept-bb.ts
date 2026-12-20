// The marker of a throwaway bb that `npm run livecheck -- --keep` left
// running. tools/repo-images.ts writes to a bb only after this marker and
// the bb itself agree: the marker names the bb's port, work and data
// directories and a random nonce, and the bb must hold a project named after
// that nonce whose checkout is the marker's demo directory.

import { randomBytes } from "node:crypto";
import { closeSync, constants, fstatSync, lstatSync, openSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { Agent, request } from "node:http";
import { basename, dirname, isAbsolute, join, relative } from "node:path";

import { z } from "zod";

/** File name of the marker inside the live check's report directory. */
export const KEPT_MARKER = "kept-bb.json";

const NONCE = /^[0-9a-f]{16}$/u;

/** The demo project's name in a kept bb: the nonce is how repo-images recognises it. */
export function keptProjectName(nonce: string): string {
  return `livecheck-demo-${nonce}`;
}

const markerSchema = z
  .object({
    version: z.literal(1),
    base: z.string(),
    port: z.number().int().min(1024).max(65534),
    work: z.string(),
    dataDir: z.string(),
    home: z.string(),
    app: z.string(),
    nonce: z.string().regex(NONCE),
    project: z.object({ name: z.string(), path: z.string() }).strict(),
  })
  .strict();

export type KeptMarker = z.infer<typeof markerSchema>;

const inside = (parent: string, child: string) => {
  const path = relative(parent, child);
  return path !== "" && !path.startsWith("..") && !isAbsolute(path);
};

/** Checks the marker's own consistency: loopback base on its port, data and demo directories inside the work directory, the nonce's project name. */
export function parseKeptMarker(value: unknown): KeptMarker {
  const marker = markerSchema.parse(value);
  if (marker.base !== `http://127.0.0.1:${marker.port}`) throw new Error(`the marker's base ${marker.base} is not http://127.0.0.1:${marker.port}`);
  for (const [name, path] of [["work", marker.work], ["dataDir", marker.dataDir], ["home", marker.home], ["project.path", marker.project.path]] as const) {
    if (!isAbsolute(path)) throw new Error(`the marker's ${name} is not an absolute path`);
  }
  if (marker.dataDir !== join(marker.work, "data")) throw new Error("the marker's dataDir is not <work>/data");
  if (marker.home !== join(marker.work, "home")) throw new Error("the marker's home is not <work>/home");
  if (!inside(marker.work, marker.project.path)) throw new Error("the marker's demo project is not inside its work directory");
  if (marker.project.name !== keptProjectName(marker.nonce)) throw new Error("the marker's project name does not carry its nonce");
  return marker;
}

/**
 * Writes the marker atomically and owner-only: a new file (mode 0600,
 * `wx`, so never through an existing file or symlink) next to it, then a
 * rename over `path`, which replaces a symlink there instead of following it.
 */
export function writeKeptMarker(path: string, marker: KeptMarker, beforeRename: () => string | null = () => null): string | null {
  const text = JSON.stringify(parseKeptMarker(marker), null, 2) + "\n";
  const temporary = join(dirname(path), `.${basename(path)}.${randomBytes(6).toString("hex")}.tmp`);
  writeFileSync(temporary, text, { mode: 0o600, flag: "wx" });
  try {
    // The last word before the marker replaces anything: `path` stays untouched when it objects.
    const objection = beforeRename();
    if (objection !== null) {
      rmSync(temporary, { force: true });
      return objection;
    }
    renameSync(temporary, path);
    return null;
  } catch (error) {
    rmSync(temporary, { force: true });
    throw error;
  }
}

/**
 * Reads a marker: a regular file (not a symlink) owned by this user with
 * mode 0600, checked with lstat and again on the open descriptor.
 */
export function readKeptMarker(path: string): KeptMarker {
  const owner = process.getuid?.();
  const check = (stat: { isFile(): boolean; uid: number; mode: number }, what: string) => {
    if (!stat.isFile()) throw new Error(`${path} is not a regular file (${what})`);
    if (owner !== undefined && stat.uid !== owner) throw new Error(`${path} is not owned by you`);
    if ((stat.mode & 0o777) !== 0o600) throw new Error(`${path} has mode ${(stat.mode & 0o777).toString(8).padStart(4, "0")}; the live check writes it with 0600`);
  };
  check(lstatSync(path), "lstat");
  const fd = openSync(path, constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0));
  try {
    check(fstatSync(fd), "fstat");
    return parseKeptMarker(JSON.parse(readFileSync(fd, "utf8")) as unknown);
  } finally {
    closeSync(fd);
  }
}

/** A directory that exists, is not a symlink and is owned by this user. */
export function ownDirectory(path: string): boolean {
  try {
    const stat = lstatSync(path);
    const owner = process.getuid?.();
    return stat.isDirectory() && (owner === undefined || stat.uid === owner);
  } catch {
    return false;
  }
}

/**
 * What the data directory says about the server that uses it:
 * `bb-app-runtime.json` must name `base` with a running pid, and `host-id`
 * is the id the server gives its own machine. Read only (no symlinks).
 */
export function dataDirIdentity(dataDir: string, base: string): { hostId: string; pid: number } {
  const read = (name: string) => {
    const path = join(dataDir, name);
    if (!lstatSync(path).isFile()) throw new Error(`${path} is not a regular file`);
    return readFileSync(path, "utf8");
  };
  const runtime = z.object({ serverUrl: z.string(), pid: z.number().int().positive() }).parse(JSON.parse(read("bb-app-runtime.json")) as unknown);
  if (runtime.serverUrl.replace(/\/+$/u, "") !== base) throw new Error(`the data directory belongs to a bb on ${runtime.serverUrl}, not ${base}`);
  try {
    process.kill(runtime.pid, 0);
  } catch {
    throw new Error(`the bb of the data directory (pid ${runtime.pid}) is not running`);
  }
  const hostId = read("host-id").trim();
  if (!/^host_[0-9a-z]+$/u.test(hostId)) throw new Error("the data directory's host-id is not a bb host id");
  return { hostId, pid: runtime.pid };
}

/** True when `origin` answers `GET /` at all (any status), over a direct connection. */
export function answers(origin: string, timeoutMs = 5000): Promise<boolean> {
  const url = new URL(origin);
  const agent = new Agent({ keepAlive: false });
  return new Promise<boolean>((resolve) => {
    const req = request({ host: url.hostname, port: url.port, path: "/", method: "GET", agent, timeout: timeoutMs }, (answer) => {
      answer.resume();
      resolve(true);
    });
    req.on("timeout", () => req.destroy());
    req.on("error", () => resolve(false));
    req.end();
  }).finally(() => agent.destroy());
}

/**
 * Why a bb that --keep would leave running is not serving any more, or null
 * when it is: its launcher is still running, its data directory's
 * `bb-app-runtime.json` names its base with a live pid, and it answers.
 */
export async function stillServing(bb: ServingBb, timeoutMs = 5000): Promise<string | null> {
  const before = processesAlive(bb);
  if (before !== null) return before;
  if (!(await answers(bb.base, timeoutMs))) return `${bb.base} does not answer`;
  // The server can outlive its launcher: the processes again, after the answer.
  return processesAlive(bb);
}

export interface ServingBb {
  base: string;
  dataDir: string;
  /** Live value: set once the launcher process has exited. */
  readonly launcherExited: string | null;
}

/** Why the launcher or the data directory's runtime pid is gone, or null while both run. Synchronous. */
export function processesAlive(bb: ServingBb): string | null {
  if (bb.launcherExited !== null) return `the bb launcher exited (${bb.launcherExited})`;
  try {
    dataDirIdentity(bb.dataDir, bb.base);
    return null;
  } catch (error) {
    return error instanceof Error ? error.message : String(error);
  }
}

/**
 * Publishes the marker of a kept bb only if it is still serving right now:
 * `stillServing()` again (an earlier verdict may be stale: bb can stop
 * during the final scan), and its processes once more immediately before
 * the atomic replacement. Returns why it did not, with `path` untouched,
 * or null once written.
 */
export async function publishKeptMarker(path: string, marker: KeptMarker, bb: ServingBb, check: typeof stillServing = stillServing): Promise<string | null> {
  const reason = await check(bb);
  if (reason !== null) return reason;
  return writeKeptMarker(path, marker, () => processesAlive(bb));
}

export interface KeepableBb extends ServingBb {
  stop(): Promise<boolean>;
  remove(): string | null;
}

/**
 * The end of a --keep run: publish the marker, or, when that fails, stop bb
 * like any other run (its whole process group, host daemon included) and
 * remove its run directory. `problems` are what made the run fail.
 */
export async function keepOrStop(bb: KeepableBb, path: string, marker: KeptMarker): Promise<{ kept: boolean; problems: string[] }> {
  let reason: string | null;
  try {
    reason = await publishKeptMarker(path, marker, bb);
  } catch (error) {
    reason = `could not write it: ${error instanceof Error ? error.message : String(error)}`;
  }
  if (reason === null) return { kept: true, problems: [] };
  const problems = [`--keep: no marker for bb (${reason}); an earlier one is left as it was, and bb is stopped`];
  if (!(await bb.stop())) problems.push("the throwaway bb did not stop");
  const left = bb.remove();
  if (left !== null) problems.push(`the run directory was not removed: ${left}`);
  return { kept: false, problems };
}

/** True when the machines a bb returned (`bb machine list --json`) include `hostId`. */
export function holdsHost(machines: unknown, hostId: string): boolean {
  return Array.isArray(machines) && machines.some((machine: { id?: unknown }) => machine?.id === hostId);
}

/** A project as `bb project list --json` returns it (only the fields this check reads). */
export interface ListedProject {
  name?: unknown;
  sources?: Array<{ path?: unknown }> | unknown;
}

/**
 * True when the projects a bb returned hold the marker's demo project: its
 * nonce name with the marker's demo directory as a source path.
 */
export function holdsKeptProject(projects: unknown, marker: KeptMarker): boolean {
  if (!Array.isArray(projects)) return false;
  return projects.some((project: ListedProject) => {
    if (project?.name !== marker.project.name || !Array.isArray(project.sources)) return false;
    return (project.sources as Array<{ path?: unknown }>).some((source) => source?.path === marker.project.path);
  });
}
