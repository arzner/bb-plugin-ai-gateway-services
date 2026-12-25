import { chmod, mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";

import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { NO_FILE_MODES, NO_LOCAL_FILES, posixIt } from "./helpers/platform.js";

/**
 * Simulates a file that changes between the `lstat` check and `open`: `lstat`
 * reports the state given here, while the open descriptor sees the real file.
 */
const lstatOverride = vi.hoisted(() => ({
  mode: undefined as number | undefined,
  size: undefined as number | undefined,
  /** Makes `lstat` fail with this error code. */
  errorCode: undefined as string | undefined,
  /** Reports a symlink, which not every Windows user may create. */
  symlink: false,
}));
/** Every path that was opened. */
const opened = vi.hoisted(() => ({ paths: [] as string[] }));

vi.mock("node:fs/promises", async (importOriginal) => {
  const actual = await importOriginal<typeof import("node:fs/promises")>();
  return {
    ...actual,
    open: async (...args: Parameters<typeof actual.open>) => {
      opened.paths.push(String(args[0]));
      return actual.open(...args);
    },
    lstat: async (target: string) => {
      if (lstatOverride.errorCode !== undefined) throw Object.assign(new Error("lstat failed"), { code: lstatOverride.errorCode });
      const stat = await actual.lstat(target);
      if (lstatOverride.symlink) Object.assign(stat, { isSymbolicLink: () => true, isFile: () => false });
      if (lstatOverride.mode !== undefined) stat.mode = (stat.mode & ~0o777) | lstatOverride.mode;
      if (lstatOverride.size !== undefined) stat.size = lstatOverride.size;
      return stat;
    },
  };
});

const { readLocalFile, resolveGatewayConfig } = await import("../src/config.js");

let dir: string;
const policy = { ownerOnly: true, expectedUid: typeof process.getuid === "function" ? process.getuid() : null };

beforeEach(async () => {
  dir = await mkdtemp(path.join(os.tmpdir(), "ai-gateway-services-file-"));
  lstatOverride.mode = undefined;
  lstatOverride.size = undefined;
  lstatOverride.errorCode = undefined;
  lstatOverride.symlink = false;
  opened.paths = [];
});

afterEach(async () => {
  await rm(dir, { recursive: true, force: true });
});

describe("readLocalFile descriptor checks", () => {
  posixIt(NO_FILE_MODES)("rejects a file whose mode was widened between lstat and open", async () => {
    const file = path.join(dir, "runtime.env");
    await writeFile(file, "OMNIROUTE_API_KEY=sk-file\n");
    await chmod(file, 0o644);
    lstatOverride.mode = 0o600;
    expect(await readLocalFile(file, policy)).toEqual({ ok: false, missing: false, reason: "has mode 0644; run chmod 600 on it" });
  });

  posixIt(NO_LOCAL_FILES)("rejects a file that grew past the limit between lstat and open", async () => {
    const file = path.join(dir, "runtime.env");
    await writeFile(file, "X".repeat(70 * 1024));
    await chmod(file, 0o600);
    lstatOverride.size = 10;
    expect(await readLocalFile(file, policy)).toEqual({ ok: false, missing: false, reason: "is larger than 64 KiB" });
  });

  posixIt(NO_FILE_MODES)("reads a file that passes both checks", async () => {
    const file = path.join(dir, "runtime.env");
    await writeFile(file, "\uFEFFOMNIROUTE_API_KEY=sk-file\n");
    await chmod(file, 0o600);
    expect(await readLocalFile(file, policy)).toEqual({ ok: true, content: "OMNIROUTE_API_KEY=sk-file\n" });
  });
});

describe("readLocalFile on Windows (injected platform)", () => {
  it.each([true, false])("never opens an existing file, even one whose mode and owner would pass (ownerOnly: %s)", async (ownerOnly) => {
    const file = path.join(dir, "runtime.env");
    await writeFile(file, "OMNIROUTE_API_KEY=sk-file\n");
    lstatOverride.mode = 0o600;
    expect(await readLocalFile(file, { ownerOnly, expectedUid: null, platform: "win32" })).toEqual({
      ok: false,
      missing: false,
      reason: "cannot be checked on Windows, where file modes do not show who has access",
    });
    expect(opened.paths).toEqual([]);
  });

  it("gives the same reason for a symlink", async () => {
    const file = path.join(dir, "runtime.env");
    await writeFile(file, "OMNIROUTE_API_KEY=sk-file\n");
    lstatOverride.symlink = true;
    expect(await readLocalFile(file, { ownerOnly: true, expectedUid: null, platform: "win32" })).toMatchObject({
      missing: false,
      reason: expect.stringContaining("on Windows"),
    });
    expect(opened.paths).toEqual([]);
  });

  it("keeps the generic reason for a directory", async () => {
    const file = path.join(dir, "runtime.env");
    await mkdir(file);
    expect(await readLocalFile(file, { ownerOnly: true, expectedUid: null, platform: "win32" })).toEqual({
      ok: false,
      missing: false,
      reason: "is not a regular file",
    });
    expect(opened.paths).toEqual([]);
  });

  it("keeps the generic reason, without advice, for paths that cannot be inspected", async () => {
    lstatOverride.errorCode = "EPERM";
    const config = await resolveGatewayConfig({}, { env: { OMNIROUTE_API_KEY: "sk-env" }, homeDir: dir, platform: "win32" });
    expect(config).toMatchObject({ baseUrl: null, apiKey: null, credentialSource: "none" });
    expect(config.warnings).toEqual([
      "Ignored ~/.codex/config.toml: it cannot be inspected",
      "Ignored the environment: it has OMNIROUTE_API_KEY but no base URL",
      "Ignored ~/.config/bb/omniroute-runtime.env: it cannot be inspected",
    ]);
    expect(opened.paths).toEqual([]);
  });

  it("reports a missing file as missing", async () => {
    expect(await readLocalFile(path.join(dir, "absent.env"), { ownerOnly: true, expectedUid: null, platform: "win32" })).toEqual({ ok: false, missing: true });
  });
});

describe("readLocalFile without an injected platform", () => {
  it.runIf(process.platform === "win32")("applies the Windows rule on Windows", async () => {
    const file = path.join(dir, "runtime.env");
    await writeFile(file, "OMNIROUTE_API_KEY=sk-file\n");
    expect(await readLocalFile(file, policy)).toMatchObject({ ok: false, missing: false, reason: expect.stringContaining("on Windows") });
  });
});
