import { it } from "vitest";

/** The runner's own platform, not the one a test injects. */
export const ON_WINDOWS = process.platform === "win32";

/**
 * `it` for a test about POSIX semantics (file modes, symlinks, signals,
 * process groups), which native Windows does not have: skipped there, with
 * the reason in the reported test name. Runs everywhere else.
 */
export function posixIt(reason: string): (name: string, fn: () => void | Promise<void>) => void {
  return (name, fn) => {
    if (ON_WINDOWS) it.skip(`${name} [skipped on Windows: ${reason}]`, fn);
    else it(name, fn);
  };
}

/** Why most of them are skipped: libuv makes up the mode bits (0666, or 0444 for a read-only file). */
export const NO_FILE_MODES = "chmod cannot set POSIX file modes there";
export const NO_FILE_OWNERS = "files have no POSIX owner there";
/** The Windows rule comes before the check that the test is about. */
export const NO_LOCAL_FILES = "no existing local file is read there, whatever its type or size";
export const NO_EXECUTABLE_SCRIPTS = "a script with a shebang and an executable bit, such as npm, cannot be started there";
export const NO_SYMLINKS = "creating a symlink needs a privilege there";
export const NO_PROCESS_GROUPS = "no POSIX signals or process groups";
