import { randomBytes, randomInt } from "node:crypto";
import { linkSync, lstatSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir, userInfo } from "node:os";
import { join } from "node:path";

import { portBindable, touchesLivePorts } from "../../tools/livecheck/throwaway-bb.js";

/** Lowest port a test pair is picked from: above the usual fixed ports of services. */
export const PAIR_MIN = 20_000;
/** Highest port a test pair is picked from (the host daemon takes port + 1). */
export const PAIR_MAX = 65_000;

/**
 * The range the kernel picks ports from by itself: the local end of every
 * outgoing connection, and `listen(0)`. Linux's from /proc, else the IANA
 * range that macOS and Windows use.
 */
export function ephemeralRange(read: () => string = () => readFileSync("/proc/sys/net/ipv4/ip_local_port_range", "utf8")): [number, number] {
  try {
    const [low, high] = read().trim().split(/\s+/u).map(Number);
    if (Number.isInteger(low) && Number.isInteger(high) && low! > 0 && low! <= high!) return [low!, high!];
  } catch {}
  return [49152, 65535];
}

/** How many candidates the picker tries before it gives up. */
export const MAX_ATTEMPTS = 1000;

/** A random port of PAIR_MIN..PAIR_MAX whose pair (port, port + 1) lies outside `ephemeral`. */
export function pairCandidate(ephemeral: [number, number] = ephemeralRange(), random: (min: number, max: number) => number = randomInt): number {
  const [low, high] = ephemeral;
  if (low - 2 < PAIR_MIN && high + 1 > PAIR_MAX - 1) throw new Error(`the ephemeral range ${low}-${high} leaves no port pair in ${PAIR_MIN}-${PAIR_MAX}`);
  for (let attempt = 0; attempt < MAX_ATTEMPTS; attempt += 1) {
    const port = random(PAIR_MIN, PAIR_MAX);
    if (port + 1 < low || port > high) return port;
  }
  throw new Error(`no port outside the ephemeral range ${low}-${high} after ${MAX_ATTEMPTS} attempts`);
}

/** The environment variable that names the reservation directory (set in vitest.config.ts). */
export const PORTS_DIR_ENV = "AIGWS_TEST_PORTS_DIR";

/**
 * Where reservations live: one directory per user under the machine's
 * temporary directory, shared by every vitest invocation of that user (the
 * repro runs several at once). Inside vitest, TMPDIR points at a per-run
 * sandbox, so vitest.config.ts resolves the path before the sandbox exists
 * and hands it to the workers in PORTS_DIR_ENV.
 */
export function reservationDir(source: NodeJS.ProcessEnv = process.env): string {
  return source[PORTS_DIR_ENV] ?? join(tmpdir(), `aigws-test-ports-${userInfo().uid}`);
}

/** Creates `dir` (0700) or accepts it only as this user's private directory: no symlink, nobody else's, no group or world access. */
function privateDir(dir: string): void {
  try {
    mkdirSync(dir, { mode: 0o700 });
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw error;
  }
  const stat = lstatSync(dir);
  const uid = process.getuid?.();
  // Windows reports 0666 for every directory; its temporary directory belongs to the user already.
  const shared = process.platform !== "win32" && (stat.mode & 0o077) !== 0;
  if (!stat.isDirectory() || (uid !== undefined && stat.uid !== uid) || shared) {
    throw new Error(`${dir} is not a private directory of this user (a symlink, someone else's, or group/world accessible)`);
  }
}

/** The pid written into a lock (for diagnostics and for releasing only one's own), or null when the lock is gone. */
function lockPid(file: string): number | null {
  try {
    return Number(readFileSync(file, "utf8"));
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return null;
    throw error;
  }
}

/**
 * Creates `file` holding this process's pid, complete from the first moment
 * (written aside, then hard-linked into place: link fails when the lock
 * exists). An existing lock means "taken", whether its owner runs or not:
 * nothing ever removes another process's lock.
 */
function lock(file: string): boolean {
  const temp = `${file}.${process.pid}.${randomBytes(6).toString("hex")}.tmp`;
  writeFileSync(temp, String(process.pid), { mode: 0o600, flag: "wx" });
  try {
    linkSync(temp, file);
    return true;
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "EEXIST") return false;
    throw error;
  } finally {
    rmSync(temp, { force: true });
  }
}

/** Lock files this process holds, by pair port. */
const held = new Map<number, string[]>();

/**
 * Reserve both ports of a pair with one lock file each: exactly one process
 * of this user gets a port, and overlapping pairs (port + 1 of one is the
 * port of another) exclude each other. A process that dies without
 * releasing leaves its locks behind, and its ports stay taken: that wastes
 * a few of some 22000 candidates, which is cheaper than any reclaim that
 * could hand a live reservation to a second process.
 */
function reserve(port: number, dir: string): boolean {
  privateDir(dir);
  const files: string[] = [];
  for (const candidate of [port, port + 1]) {
    const file = join(dir, `${candidate}.lock`);
    if (!lock(file)) {
      for (const own of files) rmSync(own, { force: true });
      return false;
    }
    files.push(file);
  }
  held.set(port, files);
  return true;
}

/** Release a pair from `freePortPair()`, or every pair this process holds. */
export function releasePortPair(port?: number): void {
  for (const [pair, files] of [...held]) {
    if (port !== undefined && pair !== port) continue;
    for (const file of files) {
      // Only a lock that is still this process's.
      if (lockPid(file) === process.pid) rmSync(file, { force: true });
    }
    held.delete(pair);
  }
}

process.once("exit", () => releasePortPair());

/**
 * A server port whose successor (the host daemon) is free too, for a fake
 * bb that listens on both. Release it with `releasePortPair()`.
 *
 * Picked outside the ephemeral range: a port the kernel may hand out can be
 * taken at any moment by some process's outgoing connection, and a listen on
 * it then fails with EADDRINUSE, although nothing listens there. Reserved
 * with lock files first (`reservationDir()`), so no two test processes of
 * this user get overlapping pairs, whichever vitest run they belong to; then
 * both ports are checked by binding them (a listener of anything else), not
 * by connecting. A pair that
 * touches the working bb's ports (38885-38887) is skipped before anything is
 * done with it. Gives up after MAX_ATTEMPTS candidates.
 */
export async function freePortPair(
  next: () => number | Promise<number> = () => pairCandidate(),
  bindable: (port: number) => Promise<boolean> = portBindable,
  dir: string = reservationDir(),
): Promise<number> {
  for (let attempt = 0; attempt < MAX_ATTEMPTS; attempt += 1) {
    const port = await next();
    if (port < 1024 || port > 65534 || touchesLivePorts(port)) continue;
    if (!reserve(port, dir)) continue;
    let free = false;
    try {
      free = (await bindable(port)) && (await bindable(port + 1));
    } finally {
      if (!free) releasePortPair(port);
    }
    if (free) return port;
  }
  throw new Error(`no free port pair after ${MAX_ATTEMPTS} attempts`);
}
