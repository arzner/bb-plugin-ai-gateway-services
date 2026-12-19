import { chmod, mkdtemp, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";

import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

/**
 * Simulates a file that changes between the `lstat` check and `open`: `lstat`
 * reports the state given here, while the open descriptor sees the real file.
 */
const lstatOverride = vi.hoisted(() => ({ mode: undefined as number | undefined, size: undefined as number | undefined }));

vi.mock("node:fs/promises", async (importOriginal) => {
  const actual = await importOriginal<typeof import("node:fs/promises")>();
  return {
    ...actual,
    lstat: async (target: string) => {
      const stat = await actual.lstat(target);
      if (lstatOverride.mode !== undefined) stat.mode = (stat.mode & ~0o777) | lstatOverride.mode;
      if (lstatOverride.size !== undefined) stat.size = lstatOverride.size;
      return stat;
    },
  };
});

const { readLocalFile } = await import("../src/config.js");

let dir: string;
const policy = { ownerOnly: true, expectedUid: typeof process.getuid === "function" ? process.getuid() : null };

beforeEach(async () => {
  dir = await mkdtemp(path.join(os.tmpdir(), "ai-gateway-services-file-"));
  lstatOverride.mode = undefined;
  lstatOverride.size = undefined;
});

afterEach(async () => {
  await rm(dir, { recursive: true, force: true });
});

describe("readLocalFile descriptor checks", () => {
  it("rejects a file whose mode was widened between lstat and open", async () => {
    const file = path.join(dir, "runtime.env");
    await writeFile(file, "OMNIROUTE_API_KEY=sk-file\n");
    await chmod(file, 0o644);
    lstatOverride.mode = 0o600;
    expect(await readLocalFile(file, policy)).toEqual({ ok: false, missing: false, reason: "has mode 0644; run chmod 600 on it" });
  });

  it("rejects a file that grew past the limit between lstat and open", async () => {
    const file = path.join(dir, "runtime.env");
    await writeFile(file, "X".repeat(70 * 1024));
    await chmod(file, 0o600);
    lstatOverride.size = 10;
    expect(await readLocalFile(file, policy)).toEqual({ ok: false, missing: false, reason: "is larger than 64 KiB" });
  });

  it("reads a file that passes both checks", async () => {
    const file = path.join(dir, "runtime.env");
    await writeFile(file, "\uFEFFOMNIROUTE_API_KEY=sk-file\n");
    await chmod(file, 0o600);
    expect(await readLocalFile(file, policy)).toEqual({ ok: true, content: "OMNIROUTE_API_KEY=sk-file\n" });
  });
});
