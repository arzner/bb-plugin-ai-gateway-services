/**
 * Wall-clock thresholds that measure speed, not correctness.
 *
 * A machine under load can stretch any measurement by an order of magnitude,
 * so by default these only catch gross regressions (a hang, an algorithm that
 * stopped yielding). Set `BB_PERF_STRICT=1` on a quiet machine for the tight
 * limits that guard the real performance goals.
 *
 * Prefer the thread's CPU time (`process.threadCpuUsage()`) for the strict
 * bound: load does not stretch it. It does not see a thread that blocks
 * without computing (synchronous I/O, `Atomics.wait`, a sync child process),
 * so keep a loose wall-clock bound beside it for those.
 */
export const PERF_STRICT = process.env.BB_PERF_STRICT === "1";

/** `strict` when `BB_PERF_STRICT=1`, otherwise `loose`. */
export function perfLimit(strict: number, loose: number): number {
  return PERF_STRICT ? strict : loose;
}

/**
 * A bound for "must not wait for X": X is long (a gateway delay, a retry
 * back-off) and the bound is far below it yet far above any scheduling lag.
 */
export const PROMPT_MS = 10_000;
