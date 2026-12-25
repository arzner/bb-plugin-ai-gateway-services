// The key-leak scan: one exact exemption for bb's secret store in mock mode,
// nothing exempt in live mode, and no "clean" verdict without having read
// every directory and every collection command.

import { chmodSync, mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";

import { afterEach, beforeEach, describe, expect, it } from "vitest";

import { collectOutputs, leakOutputCommands, scanFiles, type Exemption } from "../../tools/livecheck/leaks.js";
import { Redactor } from "../../tools/livecheck/report.js";
import { NO_FILE_MODES, NO_SYMLINKS, posixIt } from "../helpers/platform.js";

const SETTINGS_KEY = "sk-livecheck-settings-0123456789abcdef";
const FILE_KEY = "sk-livecheck-file-0123456789abcdef";
/** Root reads a file or directory of mode 0000 anyway. */
const unlessRoot = process.getuid?.() === 0 ? it.skip : posixIt(NO_FILE_MODES);

let root: string;
let store: string;
let redactor: Redactor;
let exemption: Exemption;

beforeEach(() => {
  root = mkdtempSync(path.join(tmpdir(), "aigws-leaks-"));
  store = path.join(root, "data", "plugins", "ai-gateway-services", "secrets", "apiKey");
  mkdirSync(path.dirname(store), { recursive: true });
  writeFileSync(path.join(root, "bb.log"), "server ready\n");
  redactor = new Redactor();
  redactor.addKey(SETTINGS_KEY, "<settings key>");
  redactor.addKey(FILE_KEY, "<file key>");
  exemption = { path: store, allowed: "<settings key>", mode: 0o600 };
});

afterEach(() => {
  chmodSync(root, 0o700);
  rmSync(root, { recursive: true, force: true });
});

function writeStore(content: string, mode: number, file = store): void {
  mkdirSync(path.dirname(file), { recursive: true });
  writeFileSync(file, content);
  chmodSync(file, mode);
}

describe("bb's secret store", () => {
  posixIt(NO_FILE_MODES)("allows the settings key in exactly the 0600 store file in mock mode", () => {
    writeStore(SETTINGS_KEY, 0o600);
    const scan = scanFiles(root, redactor, [exemption]);
    expect(scan).toMatchObject({ ok: true, stored: [path.join("data", "plugins", "ai-gateway-services", "secrets", "apiKey")], scanned: 2 });
  });

  posixIt(NO_FILE_MODES)("fails a store file with any other mode, 0700 included", () => {
    writeStore(SETTINGS_KEY, 0o700);
    const scan = scanFiles(root, redactor, [exemption]);
    expect(scan.ok).toBe(false);
    expect(scan.problems.join("\n")).toContain("with mode 0700, not 0600");
  });

  posixIt(NO_FILE_MODES)("does not exempt look-alike paths: a backup next to the store or a copy elsewhere", () => {
    writeStore(SETTINGS_KEY, 0o600);
    writeStore(SETTINGS_KEY, 0o600, `${store}.bak`);
    writeStore(SETTINGS_KEY, 0o600, path.join(root, "home", "backup", "data", "plugins", "ai-gateway-services", "secrets", "apiKey"));
    const scan = scanFiles(root, redactor, [exemption]);
    expect(scan.problems.sort()).toEqual([
      `<settings key> in ${path.join("data", "plugins", "ai-gateway-services", "secrets", "apiKey.bak")}`,
      `<settings key> in ${path.join("home", "backup", "data", "plugins", "ai-gateway-services", "secrets", "apiKey")}`,
    ]);
  });

  posixIt(NO_SYMLINKS)("does not exempt a symlink at the store's path, even to a 0600 file", () => {
    const outside = mkdtempSync(path.join(tmpdir(), "aigws-leaks-target-"));
    try {
      writeStore(SETTINGS_KEY, 0o600, path.join(outside, "apiKey"));
      symlinkSync(path.join(outside, "apiKey"), store);
      const scan = scanFiles(root, redactor, [exemption]);
      expect(scan.ok).toBe(false);
      expect(scan.problems).toContain(`${path.join("data", "plugins", "ai-gateway-services", "secrets", "apiKey")} is not a regular file`);
    } finally {
      rmSync(outside, { recursive: true, force: true });
    }
  });

  posixIt(NO_FILE_MODES)("finds another key in the store file", () => {
    writeStore(`${SETTINGS_KEY}\n${FILE_KEY}`, 0o600);
    const scan = scanFiles(root, redactor, [exemption]);
    expect(scan.problems).toEqual([`<file key> in ${path.join("data", "plugins", "ai-gateway-services", "secrets", "apiKey")}`]);
  });

  it("exempts nothing in live mode", () => {
    writeStore(SETTINGS_KEY, 0o600);
    const scan = scanFiles(root, redactor, []);
    expect(scan.problems).toEqual([`<settings key> in ${path.join("data", "plugins", "ai-gateway-services", "secrets", "apiKey")}`]);
  });
});

describe("no clean verdict without reading everything", () => {
  unlessRoot("fails on a directory it cannot read", () => {
    const locked = path.join(root, "home", ".cache", "locked");
    mkdirSync(locked, { recursive: true });
    writeFileSync(path.join(locked, "log"), FILE_KEY);
    chmodSync(locked, 0o000);
    try {
      const scan = scanFiles(root, redactor, []);
      expect(scan.ok).toBe(false);
      expect(scan.problems).toContain(`could not read the directory ${path.join("home", ".cache", "locked")}`);
    } finally {
      chmodSync(locked, 0o700);
    }
  });

  unlessRoot("fails on a file it cannot read", () => {
    writeFileSync(path.join(root, "secret.log"), "x");
    chmodSync(path.join(root, "secret.log"), 0o000);
    const scan = scanFiles(root, redactor, []);
    expect(scan.problems).toContain("could not read secret.log");
  });

  it("reports every collection command that failed", async () => {
    const seen: string[] = [];
    const failures = await collectOutputs(async (args) => {
      seen.push(args.join(" "));
      return { code: args[1] === "logs" ? 2 : 0 };
    }, "ai-gateway-services");
    expect(seen).toEqual(leakOutputCommands("ai-gateway-services").map((args) => args.join(" ")));
    expect(failures).toEqual(["bb plugin logs ai-gateway-services exited with 2"]);
  });
});
