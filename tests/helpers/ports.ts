import { readFileSync } from "node:fs";
import { randomInt } from "node:crypto";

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

/** A random port of PAIR_MIN..PAIR_MAX whose pair (port, port + 1) lies outside `ephemeral`. */
export function pairCandidate(ephemeral: [number, number] = ephemeralRange(), random: (min: number, max: number) => number = randomInt): number {
  const [low, high] = ephemeral;
  if (low - 2 < PAIR_MIN && high + 1 > PAIR_MAX - 1) throw new Error(`the ephemeral range ${low}-${high} leaves no port pair in ${PAIR_MIN}-${PAIR_MAX}`);
  for (;;) {
    const port = random(PAIR_MIN, PAIR_MAX);
    if (port + 1 < low || port > high) return port;
  }
}

/**
 * A server port whose successor (the host daemon) is free too, for a fake
 * bb that listens on both.
 *
 * Picked outside the ephemeral range: a port the kernel may hand out can be
 * taken at any moment by some process's outgoing connection, and a listen on
 * it then fails with EADDRINUSE, although nothing listens there. Both ports
 * are checked by binding them, which also catches such a connection, not by
 * connecting. A pair that touches the working bb's ports (38885-38887) is
 * skipped before anything is done with it.
 */
export async function freePortPair(
  next: () => number | Promise<number> = () => pairCandidate(),
  bindable: (port: number) => Promise<boolean> = portBindable,
): Promise<number> {
  for (;;) {
    const port = await next();
    if (port < 1024 || port > 65534 || touchesLivePorts(port)) continue;
    if ((await bindable(port)) && (await bindable(port + 1))) return port;
  }
}
