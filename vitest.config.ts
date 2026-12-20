import { defineConfig } from "vitest/config";

export default defineConfig({
  test: {
    globalSetup: ["@get-bb/plugin-sdk/testing/vitest-global-setup"],
    include: ["tests/**/*.test.ts"],
    // The timeouts only detect hangs. Decoding a 5-minute recording takes
    // seconds of CPU, which stretches several-fold on a loaded machine; a
    // tight limit would fail correct code.
    testTimeout: 60_000,
    hookTimeout: 60_000,
  },
});
