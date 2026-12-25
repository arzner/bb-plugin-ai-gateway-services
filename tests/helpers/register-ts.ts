/**
 * What `node --import` takes to run the repository's TypeScript
 * (tools/register-ts.mjs). A URL, not a path: on Windows Node reads the drive
 * letter of an absolute path as a URL scheme.
 */
export const REGISTER_TS = new URL("../../tools/register-ts.mjs", import.meta.url).href;
