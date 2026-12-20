import { randomInt } from "node:crypto";
import { closeSync, mkdirSync, openSync, readFileSync, rmSync, writeSync } from "node:fs";
import { tmpdir } from "node:os";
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

/**
 * Where reservations live: the run's temporary directory, shared by all
 * workers of one vitest run (the SDK's global setup points TMPDIR at it and
 * removes it after the run).
 */
export function reservationDir(): string {
  return join(tmpdir(), "aigws-test-ports");
}

/** Lock files this process holds, by pair port. */
const held = new Map<number, string[]>();

/**
 * Reserve both ports of a pair with one lock file each, created with O_EXCL:
 * exactly one caller of the run gets a port, and overlapping pairs
 * (port + 1 of one is the port of another) exclude each other. No stale
 * locks are reclaimed: a worker that dies keeps its ports for the rest of
 * the run, and the run's directory goes with it.
 */
function reserve(port: number, dir: string): boolean {
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  const files: string[] = [];
  for (const candidate of [port, port + 1]) {
    const file = join(dir, `${candidate}.lock`);
    let fd: number;
    try {
      fd = openSync(file, "wx", 0o600);
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw error;
      for (const own of files) rmSync(own, { force: true });
      return false;
    }
    writeSync(fd, String(process.pid));
    closeSync(fd);
    files.push(file);
  }
  held.set(port, files);
  return true;
}

/** Release a pair from `freePortPair()`, or every pair this process holds. */
export function releasePortPair(port?: number): void {
  for (const [pair, files] of [...held]) {
    if (port !== undefined && pair !== port) continue;
    for (const file of files) rmSync(file, { force: true });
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
 * with lock files first, so concurrent workers of one run never get
 * overlapping pairs; then both ports are checked by binding them (a listener
 * of anything else, also of another run), not by connecting. A pair that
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
