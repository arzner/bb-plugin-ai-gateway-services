// The live check installs a copy prepared like `bb plugin install git:...`:
// the committed tree only, bb's rc files removed, npm with bb's flags. A
// package that arrives only as an optional dependency must be missing, as it
// is in a real git install (issue #17).

import { execFileSync } from "node:child_process";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";

import { afterEach, beforeEach, describe, expect, it } from "vitest";

import { GIT_INSTALL_NPM_FLAGS, prepareGitInstallCopy } from "../../tools/livecheck/git-install.js";
import { allowListed } from "../../tools/livecheck/throwaway-bb.js";
import { NO_PROCESS_GROUPS, ON_WINDOWS, posixIt } from "../helpers/platform.js";

let dir: string;
let repo: string;

function git(...args: string[]): void {
  execFileSync("git", ["-c", "user.name=test", "-c", "user.email=test@example.invalid", "-c", "commit.gpgsign=false", ...args], {
    cwd: repo,
    env: { ...allowListed(process.env), HOME: dir, GIT_CONFIG_NOSYSTEM: "1" },
    stdio: "ignore",
  });
}

function write(file: string, content: string): void {
  mkdirSync(path.dirname(path.join(repo, file)), { recursive: true });
  writeFileSync(path.join(repo, file), content);
}

/** Environment for the helper: allow-listed, HOME and npm cache inside the test directory. */
function env(extraPath?: string): Record<string, string> {
  const base = allowListed(process.env);
  return {
    ...base,
    PATH: extraPath === undefined ? (base.PATH ?? "") : `${extraPath}${path.delimiter}${base.PATH ?? ""}`,
    HOME: path.join(dir, "home"),
    GIT_CONFIG_NOSYSTEM: "1",
    npm_config_cache: path.join(dir, "npm-cache"),
    npm_config_update_notifier: "false",
    npm_config_offline: "true",
  };
}

/** A fake npm that records its arguments and writes a marker into the prefix's node_modules. */
function fakeNpm(code = 0): { bin: string; calls: () => string[][] } {
  const bin = path.join(dir, "fake-npm-bin");
  mkdirSync(bin, { recursive: true });
  const log = path.join(dir, "npm-calls.jsonl");
  writeFileSync(
    path.join(bin, "npm"),
    `#!${process.execPath}
const fs = require("node:fs");
const path = require("node:path");
const args = process.argv.slice(2);
fs.appendFileSync(${JSON.stringify(log)}, JSON.stringify(args) + "\\n");
if (${code} !== 0) { console.error("npm ERR! fake failure"); process.exit(${code}); }
const prefix = args[args.indexOf("--prefix") + 1];
fs.mkdirSync(path.join(prefix, "node_modules"), { recursive: true });
fs.writeFileSync(path.join(prefix, "node_modules", ".installed"), "");
`,
  );
  chmodSync(path.join(bin, "npm"), 0o755);
  return {
    bin,
    calls: () => (existsSync(log) ? readFileSync(log, "utf8").trim().split("\n").map((line) => JSON.parse(line) as string[]) : []),
  };
}

beforeEach(() => {
  dir = mkdtempSync(path.join(tmpdir(), "aigws-git-install-"));
  mkdirSync(path.join(dir, "home"));
  repo = path.join(dir, "repo");
  mkdirSync(repo);
  if (!ON_WINDOWS) git("init", "-q");
});

afterEach(() => {
  rmSync(dir, { recursive: true, force: true });
});

describe("prepareGitInstallCopy", () => {
  posixIt(NO_PROCESS_GROUPS)("copies only the committed tree, removes bb's rc files and runs npm with bb's flags", async () => {
    write("package.json", JSON.stringify({ name: "demo", version: "1.0.0", dependencies: { x: "1.0.0" } }));
    write("src/index.ts", "export const committed = true;\n");
    write(".npmrc", "registry=https://registry.example.invalid/\n");
    write(".yarnrc.yml", "nodeLinker: node-modules\n");
    write(".gitignore", "node_modules/\ndist/\n");
    git("add", ".");
    git("commit", "-qm", "init");
    // What a checkout has and a git clone does not.
    write("src/index.ts", "export const committed = false;\n");
    write("src/untracked.ts", "export {};\n");
    write("node_modules/stale/index.js", "");
    write("dist/server.js", "");
    const npm = fakeNpm();
    const dest = path.join(dir, "copy");

    const copy = await prepareGitInstallCopy({ root: repo, dest, env: env(npm.bin) });

    expect(copy.dir).toBe(dest);
    expect(copy.commit).toMatch(/^[0-9a-f]{40}$/u);
    expect(copy.uncommitted).toBe(true);
    expect(readFileSync(path.join(dest, "src", "index.ts"), "utf8")).toBe("export const committed = true;\n");
    expect(existsSync(path.join(dest, ".gitignore"))).toBe(true);
    for (const absent of ["src/untracked.ts", "node_modules/stale", "dist", ".npmrc", ".yarnrc.yml"]) {
      expect(existsSync(path.join(dest, absent)), absent).toBe(false);
    }
    expect(npm.calls()).toEqual([["install", "--prefix", dest, ...GIT_INSTALL_NPM_FLAGS]]);
    expect(existsSync(path.join(dest, "node_modules", ".installed"))).toBe(true);
    expect(existsSync(`${dest}.tar`)).toBe(false);
  });

  it("uses bb's npm flags: no dev, no optional dependencies, no lifecycle scripts", () => {
    expect([...GIT_INSTALL_NPM_FLAGS].sort()).toEqual(["--ignore-scripts", "--no-audit", "--no-fund", "--omit=dev", "--omit=optional"]);
  });

  posixIt(NO_PROCESS_GROUPS)("reports a clean checkout as such", async () => {
    write("package.json", JSON.stringify({ name: "demo", version: "1.0.0" }));
    git("add", ".");
    git("commit", "-qm", "init");
    write("untracked.txt", "untracked files are not changes to the committed tree\n");
    const npm = fakeNpm();
    const copy = await prepareGitInstallCopy({ root: repo, dest: path.join(dir, "copy"), env: env(npm.bin) });
    expect(copy.uncommitted).toBe(false);
  });

  posixIt(NO_PROCESS_GROUPS)("fails with npm's message when npm fails", async () => {
    write("package.json", JSON.stringify({ name: "demo", version: "1.0.0" }));
    git("add", ".");
    git("commit", "-qm", "init");
    const npm = fakeNpm(1);
    await expect(prepareGitInstallCopy({ root: repo, dest: path.join(dir, "copy"), env: env(npm.bin) })).rejects.toThrow(/npm install .*failed \(1\): npm ERR! fake failure/u);
  });

  posixIt(NO_PROCESS_GROUPS)("refuses a destination that already exists", async () => {
    write("package.json", JSON.stringify({ name: "demo", version: "1.0.0" }));
    git("add", ".");
    git("commit", "-qm", "init");
    const dest = path.join(dir, "copy");
    mkdirSync(dest);
    await expect(prepareGitInstallCopy({ root: repo, dest, env: env(fakeNpm().bin) })).rejects.toThrow(/EEXIST/u);
  });

  posixIt(NO_PROCESS_GROUPS)("with the real npm, leaves out a package that is only an optional dependency (issue #17)", async () => {
    write("vendor/required/package.json", JSON.stringify({ name: "required", version: "1.0.0" }));
    write("vendor/optional/package.json", JSON.stringify({ name: "optional", version: "1.0.0" }));
    write("vendor/dev/package.json", JSON.stringify({ name: "dev", version: "1.0.0" }));
    write(
      "package.json",
      JSON.stringify({
        name: "demo",
        version: "1.0.0",
        dependencies: { required: "file:./vendor/required" },
        optionalDependencies: { optional: "file:./vendor/optional" },
        devDependencies: { dev: "file:./vendor/dev" },
      }),
    );
    git("add", ".");
    git("commit", "-qm", "init");
    const dest = path.join(dir, "copy");
    await prepareGitInstallCopy({ root: repo, dest, env: env() });
    expect(existsSync(path.join(dest, "node_modules", "required", "package.json"))).toBe(true);
    expect(existsSync(path.join(dest, "node_modules", "optional"))).toBe(false);
    expect(existsSync(path.join(dest, "node_modules", "dev"))).toBe(false);
  });
});
