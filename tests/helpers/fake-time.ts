import { vi } from "vitest";

/**
 * Take over `setTimeout` and `Date` so a test moves time by hand with
 * `vi.advanceTimersByTimeAsync`. Sockets, microtasks and `setImmediate` stay
 * real, so a real fake gateway keeps working. Call `useRealTime()` (an
 * `afterEach` does) before closing servers.
 */
export function useFakeTime(): void {
  vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "setInterval", "clearInterval", "Date"] });
}

export function useRealTime(): void {
  vi.restoreAllMocks();
  vi.useRealTimers();
}

/**
 * Wait until `condition` holds, polling on real `setImmediate` ticks so it
 * also works while timers are faked. The limit is a hang detector, in real
 * time (`performance.now` is not faked).
 */
export async function eventually(condition: () => boolean, what: string, limitMs = 30_000): Promise<void> {
  const started = performance.now();
  while (!condition()) {
    if (performance.now() - started > limitMs) throw new Error(`gave up waiting for ${what}`);
    await new Promise<void>((resolve) => setImmediate(resolve));
  }
}

/**
 * Records every `setTimeout` delay, so a test can tell that the code under
 * test has reached a wait (a back-off, a body-read limit) and what it asked
 * for. Works with real and fake timers; undone by `useRealTime()`.
 */
export function watchTimers(): { count(ms: number): number } {
  const spy = vi.spyOn(globalThis, "setTimeout");
  return { count: (ms) => spy.mock.calls.filter((call) => call[1] === ms).length };
}

/** `promise`'s outcome as a value, so it can be raced and drained without an unhandled rejection. */
export type Settled<T> = { done: true; ok: true; value: T } | { done: true; ok: false; error: unknown };
export type Outcome<T> = { done: false } | Settled<T>;

export function track<T>(promise: Promise<T>): { outcome: () => Outcome<T>; settled: Promise<Settled<T>> } {
  let current: Outcome<T> = { done: false };
  const settled = promise.then(
    (value): Settled<T> => {
      const result: Settled<T> = { done: true, ok: true, value };
      current = result;
      return result;
    },
    (error: unknown): Settled<T> => {
      const result: Settled<T> = { done: true, ok: false, error };
      current = result;
      return result;
    },
  );
  return { outcome: () => current, settled };
}

/**
 * Wait for `wait` while `dictation` runs. If it ends first, throw what it
 * ended with (its own error, not a hang-detector timeout later), so a failure
 * of the code under test is the failure the test reports.
 */
export async function whileRunning<T>(dictation: { outcome: () => Outcome<T>; settled: Promise<unknown> }, wait: Promise<unknown>): Promise<void> {
  // `wait` may reject after the race is decided: observe it either way.
  const waiting = wait.then(() => undefined);
  waiting.catch(() => {});
  await Promise.race([waiting, dictation.settled]);
  const ended = dictation.outcome();
  if (!ended.done) return;
  if (!ended.ok) throw ended.error;
  throw new Error("the dictation ended before the test expected it to");
}
