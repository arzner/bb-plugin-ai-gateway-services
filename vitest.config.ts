import { tmpdir, userInfo } from "node:os";
import { join } from "node:path";

import { defineConfig } from "vitest/config";

// Resolved before the SDK's global setup points TMPDIR at a per-run sandbox:
// port reservations (tests/helpers/ports.ts) must be shared by every run.
const portsDir = process.env.AIGWS_TEST_PORTS_DIR ?? join(tmpdir(), `aigws-test-ports-${userInfo().uid}`);

export default defineConfig({
  test: {
    globalSetup: ["@get-bb/plugin-sdk/testing/vitest-global-setup"],
    include: ["tests/**/*.test.ts"],
    // The timeouts only detect hangs. Decoding a 5-minute recording takes
    // seconds of CPU, which stretches several-fold on a loaded machine; a
    // tight limit would fail correct code.
    testTimeout: 60_000,
    hookTimeout: 60_000,
    env: { AIGWS_TEST_PORTS_DIR: portsDir },
  },
});
