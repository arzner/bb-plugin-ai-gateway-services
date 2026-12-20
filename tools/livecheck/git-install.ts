// A copy of the plugin prepared the way `bb plugin install git:...` prepares
// one (bb 0.52.0, `installGitDependencies`): only the committed tree
// (`git archive HEAD`: no node_modules, no dist, no uncommitted change),
// without `.npmrc`, `.yarnrc` and `.yarnrc.yml`, then npm with bb's flags: no
// dev and no optional dependencies, no lifecycle scripts. A package that only
// arrives as an optional dependency is missing here as it is in a git install
// (issue #17), so the live check installs this copy instead of the checkout.

import { mkdirSync, rmSync } from "node:fs";
import { join } from "node:path";

import { run } from "./throwaway-bb.js";

/** bb's own flags for `npm install` in a git install. */
export const GIT_INSTALL_NPM_FLAGS: readonly string[] = ["--ignore-scripts", "--omit=dev", "--omit=optional", "--no-audit", "--no-fund"];
/** Files bb deletes from a git clone before npm runs. */
export const GIT_INSTALL_REMOVED_FILES: readonly string[] = [".npmrc", ".yarnrc", ".yarnrc.yml"];

export interface GitInstallCopy {
  /** The prepared plugin directory, ready for `bb plugin install <dir>`. */
  dir: string;
  /** The commit the copy was taken from. */
  commit: string;
  /** Tracked files of the checkout differ from that commit: those changes are not in the copy. */
  uncommitted: boolean;
}

export interface GitInstallOptions {
  /** The git checkout to copy (its HEAD). */
  root: string;
  /** Directory to create for the copy; must not exist yet. */
  dest: string;
  /** Environment of git, tar and npm. */
  env: Record<string, string>;
  /** The npm command (default `npm` on the environment's PATH). */
  npm?: string;
  /** npm's working directory (`npmSetup().cwd`: no project .npmrc above it). */
  npmCwd?: string;
  timeoutMs?: number;
}

function failure(what: string, result: { code: number; stdout: string; stderr: string }): Error {
  const text = (result.stderr || result.stdout).trim().split("\n").slice(-5).join(" ");
  return new Error(`${what} failed (${result.code}): ${text}`);
}

/** Prepares a git-install copy of `root`'s HEAD in `dest`. Every command runs in its own process group (`run`). */
export async function prepareGitInstallCopy(options: GitInstallOptions): Promise<GitInstallCopy> {
  const { root, dest, env } = options;
  const timeoutMs = options.timeoutMs ?? 300_000;
  const head = await run("git", ["-C", root, "rev-parse", "--verify", "HEAD"], env, 30_000);
  if (head.code !== 0) throw failure("git rev-parse HEAD", head);
  const commit = head.stdout.trim();
  const status = await run("git", ["-C", root, "status", "--porcelain", "--untracked-files=no"], env, 30_000);
  if (status.code !== 0) throw failure("git status", status);

  mkdirSync(dest);
  const archive = `${dest}.tar`;
  try {
    const archived = await run("git", ["-C", root, "archive", "--format=tar", "-o", archive, commit], env, timeoutMs);
    if (archived.code !== 0) throw failure("git archive HEAD", archived);
    const extracted = await run("tar", ["-xf", archive, "-C", dest], env, timeoutMs);
    if (extracted.code !== 0) throw failure("tar -x", extracted);
  } finally {
    rmSync(archive, { force: true });
  }
  for (const name of GIT_INSTALL_REMOVED_FILES) rmSync(join(dest, name), { force: true });

  const installed = await run(options.npm ?? "npm", ["install", "--prefix", dest, ...GIT_INSTALL_NPM_FLAGS], env, timeoutMs, options.npmCwd);
  if (installed.code !== 0) throw failure(`npm install ${GIT_INSTALL_NPM_FLAGS.join(" ")}`, installed);
  return { dir: dest, commit, uncommitted: status.stdout.trim() !== "" };
}
