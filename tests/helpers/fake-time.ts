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
