import path from "node:path";
import { fileURLToPath } from "node:url";

import { experimental_scanPublicSdkOnly } from "@get-bb/plugin-sdk/testing";
import { describe, expect, it } from "vitest";

const packageRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
/** The embedded audio decoders (docs/ARCHITECTURE.md, section 4.3). */
const AUDIO_DECODERS = [/^opus-decoder$/u, /^@ts-audio\/(aac|core|mp3)$/u];
/** Headless Chrome for tools/repo-images.ts, a development dependency; the second test keeps it out of src/. */
const SCREENSHOT_TOOL = /^playwright-core$/u;

describe("public SDK surface", () => {
  it("imports only public @get-bb/plugin-sdk entry points and no private @bb/* packages", () => {
    const report = experimental_scanPublicSdkOnly(packageRoot, {
      allow: [/^zod$/u, /^toml$/u, /^vitest(\/config)?$/u, /^@get-bb\/plugin-sdk\/testing$/u, SCREENSHOT_TOOL, ...AUDIO_DECODERS],
    });
    expect(report.privateDependencies).toEqual([]);
    expect(report.violations).toEqual([]);
  });

  it("keeps test-only entry points out of the plugin source", () => {
    const report = experimental_scanPublicSdkOnly(packageRoot, { allow: [/^zod$/u, /^toml$/u, ...AUDIO_DECODERS] });
    const sourceViolations = report.violations.filter((violation) => violation.file.replaceAll("\\", "/").startsWith("src/"));
    expect(sourceViolations).toEqual([]);
  });
});
