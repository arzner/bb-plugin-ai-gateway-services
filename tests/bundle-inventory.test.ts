import { execFileSync, spawnSync } from "node:child_process";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { afterEach, describe, expect, it } from "vitest";

const SCRIPT = join(__dirname, "..", "scripts", "bundle-inventory.mjs");
const dirs: string[] = [];

afterEach(() => {
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

/** A source map in which every source has one mapped segment. */
function mapOf(sources: string[]): string {
  const dir = mkdtempSync(join(tmpdir(), "bundle-inventory-"));
  dirs.push(dir);
  const file = join(dir, "server.js.map");
  const mappings = ["AAAA", ...sources.slice(1).map(() => "CCAA")].join(",");
  writeFileSync(file, JSON.stringify({ version: 3, sources, mappings }));
  writeFileSync(join(dir, "NOTICES.md"), "| `zod` | 4 | MIT |\n");
  return file;
}

function inventory(sources: string[]): string[] {
  return execFileSync(process.execPath, [SCRIPT, mapOf(sources)], { encoding: "utf8" })
    .trim()
    .split("\n")
    .filter(Boolean)
    .map((line) => line.split("\t")[0]!);
}

describe("bundle inventory", () => {
  it.each([
    ["a plain package", "../node_modules/zod/index.js", "zod"],
    ["a scoped package", "node_modules/@ts-audio/core/dist/index.js", "@ts-audio/core"],
    ["a nested package", "node_modules/zod/node_modules/toml/index.js", "toml"],
    ["a nested scoped package", "node_modules/zod/node_modules/@x/y/index.js", "@x/y"],
    ["a directory whose name ends in node_modules", "node_modules/foo-node_modules/zod/file.js", "foo-node_modules"],
    ["a scope named @node_modules", "node_modules/@node_modules/zod/index.js", "@node_modules/zod"],
    ["a scoped package named node_modules", "../node_modules/@demo/node_modules/zod/index.js", "@demo/node_modules"],
    ["a dependency nested in a package named node_modules", "node_modules/node_modules/node_modules/zod/a.js", "zod"],
    ["node_modules inside another name deeper down", "node_modules/not-listed/lib/my_node_modules/zod/file.js", "not-listed"],
  ])("attributes %s to the right package", (_name, source, expected) => {
    expect(inventory([source])).toEqual([expected]);
  });

  it("ignores the plugin's own sources", () => {
    expect(inventory(["../src/server.ts", "../node_modules/zod/index.js"])).toEqual(["zod"]);
  });

  it("fails --check for a package missing from the notices, and without a notices file", () => {
    const map = mapOf(["node_modules/zod/index.js", "node_modules/foo-node_modules/zod/file.js"]);
    const notices = join(map, "..", "NOTICES.md");
    const missing = spawnSync(process.execPath, [SCRIPT, map, "--check", notices], { encoding: "utf8" });
    expect(missing.status).toBe(1);
    expect(missing.stderr).toContain("foo-node_modules");
    const noFile = spawnSync(process.execPath, [SCRIPT, map, "--check"], { encoding: "utf8" });
    expect(noFile.status).toBe(2);
  });
});
