// The live check's key-leak scan over the files of a run. A verdict of
// "clean" needs every directory and file to have been read; anything that
// could not be read fails the scan.

import { lstatSync, readdirSync, readFileSync } from "node:fs";
import { join, relative } from "node:path";

import type { Redactor } from "./report.js";

export interface WalkResult {
  /** Regular files. */
  files: string[];
  /** Directories that could not be listed. */
  unreadable: string[];
  /** Entries that are neither directories nor regular files (symlinks, sockets, FIFOs): not followed, not read. */
  special: string[];
}

/** Every entry under `root`, without following symlinks. */
export function walkFiles(root: string): WalkResult {
  const result: WalkResult = { files: [], unreadable: [], special: [] };
  const walk = (dir: string) => {
    let entries;
    try {
      entries = readdirSync(dir, { withFileTypes: true });
    } catch {
      result.unreadable.push(dir);
      return;
    }
    for (const entry of entries) {
      const path = join(dir, entry.name);
      if (entry.isDirectory()) walk(path);
      else if (entry.isFile()) result.files.push(path);
      else result.special.push(path);
    }
  };
  walk(root);
  return result;
}

/** A file allowed to hold one secret: bb's store for a secret setting. */
export interface Exemption {
  /** Absolute path of exactly this file. */
  path: string;
  /** The placeholder of the one secret it may hold. */
  allowed: string;
  /** Required permission bits, e.g. 0o600. */
  mode: number;
}

export interface ScanResult {
  ok: boolean;
  /** Leaks and everything that could not be read, relative to the root. */
  problems: string[];
  /** Files read. */
  scanned: number;
  /** Exempt files that held their allowed secret, relative to the root. */
  stored: string[];
  /** Symlinks, sockets and FIFOs that were not followed or read. */
  special: number;
}

/**
 * Search every file under `root` for the redactor's secrets. An exemption
 * applies to exactly its path, only when that is a regular file (lstat, not a
 * symlink) with exactly the required mode, and only to its one allowed
 * secret; other secrets in it are leaks as anywhere else.
 */
export function scanFiles(root: string, redactor: Redactor, exemptions: readonly Exemption[] = []): ScanResult {
  const walked = walkFiles(root);
  const show = (path: string) => relative(root, path) || ".";
  const problems = walked.unreadable.map((dir) => `could not read the directory ${show(dir)}`);
  const stored: string[] = [];
  for (const exemption of exemptions) {
    if (walked.special.includes(exemption.path)) problems.push(`${show(exemption.path)} is not a regular file`);
  }
  for (const file of walked.files) {
    let bytes: Buffer;
    try {
      bytes = readFileSync(file);
    } catch {
      problems.push(`could not read ${show(file)}`);
      continue;
    }
    let found = redactor.findInBytes(bytes);
    const exemption = exemptions.find((candidate) => candidate.path === file);
    if (exemption !== undefined && found.includes(exemption.allowed)) {
      const stat = lstatSync(file);
      const mode = stat.mode & 0o7777;
      if (!stat.isFile()) {
        problems.push(`${show(file)} is not a regular file`);
      } else if (mode !== exemption.mode) {
        problems.push(`${show(file)} holds ${exemption.allowed} with mode ${mode.toString(8).padStart(4, "0")}, not ${exemption.mode.toString(8).padStart(4, "0")}`);
      } else {
        found = found.filter((name) => name !== exemption.allowed);
        stored.push(show(file));
      }
    }
    for (const name of found) problems.push(`${name} in ${show(file)}`);
  }
  return { ok: problems.length === 0, problems, scanned: walked.files.length, stored, special: walked.special.length };
}

export interface CommandResult {
  code: number;
}

/** The commands whose output the leak scan reads besides every other output of the run. */
export function leakOutputCommands(pluginId: string): string[][] {
  return [
    ["plugin", "config", pluginId, "--json"],
    ["plugin", "logs", pluginId],
    [pluginId, "status"],
    [pluginId, "status", "--json"],
    ["settings", "ai-services", "--json"],
  ];
}

/** Run them; every one must succeed, or the scan would call outputs clean that it never saw. */
export async function collectOutputs(cli: (args: string[]) => Promise<CommandResult>, pluginId: string): Promise<string[]> {
  const failures: string[] = [];
  for (const args of leakOutputCommands(pluginId)) {
    const result = await cli(args);
    if (result.code !== 0) failures.push(`bb ${args.join(" ")} exited with ${result.code}`);
  }
  return failures;
}
