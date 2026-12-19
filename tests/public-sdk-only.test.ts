import path from "node:path";
import { fileURLToPath } from "node:url";

import { experimental_scanPublicSdkOnly } from "@get-bb/plugin-sdk/testing";
import { describe, expect, it } from "vitest";

const packageRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");

describe("public SDK surface", () => {
  it("imports only public @get-bb/plugin-sdk entry points and no private @bb/* packages", () => {
    const report = experimental_scanPublicSdkOnly(packageRoot, {
      allow: [/^zod$/u, /^toml$/u, /^vitest(\/config)?$/u, /^@get-bb\/plugin-sdk\/testing$/u],
    });
    expect(report.privateDependencies).toEqual([]);
    expect(report.violations).toEqual([]);
  });

  it("keeps test-only entry points out of the plugin source", () => {
    const report = experimental_scanPublicSdkOnly(packageRoot, { allow: [/^zod$/u, /^toml$/u] });
    const sourceViolations = report.violations.filter((violation) => violation.file.startsWith("src/"));
    expect(sourceViolations).toEqual([]);
  });
});
