// Lets Node run this repository's TypeScript (the live check in tools/, and
// the plugin's audio library and test helpers it reuses) without a build
// step: `node --import ./tools/register-ts.mjs tools/livecheck.ts`.
//
// Node's own type stripping cannot load these files: they use `.js` and
// extensionless relative imports and constructor parameter properties. So
// every `.ts` file inside the repository (never node_modules) is transpiled
// with the TypeScript compiler the project already uses for type checking.

import { existsSync, readFileSync, statSync } from "node:fs";
import { createRequire, registerHooks } from "node:module";
import { dirname, join, sep } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

const ROOT = join(dirname(fileURLToPath(import.meta.url)), "..");
const ts = createRequire(import.meta.url)("typescript");

function inRepository(path) {
  return path.startsWith(ROOT + sep) && !path.includes(`${sep}node_modules${sep}`);
}

/** `./x.js` or `./x` -> `./x.ts` (or `./x/index.ts`) when that file exists in the repository. */
function typescriptFile(specifier, parentURL) {
  if (!parentURL?.startsWith("file:") || !(specifier.startsWith("./") || specifier.startsWith("../"))) return null;
  const parent = fileURLToPath(parentURL);
  if (!inRepository(parent)) return null;
  const target = join(dirname(parent), specifier);
  const candidates = target.endsWith(".js")
    ? [target.slice(0, -3) + ".ts"]
    : target.endsWith(".ts")
      ? [target]
      : [target + ".ts", join(target, "index.ts")];
  for (const candidate of candidates) {
    if (existsSync(candidate) && statSync(candidate).isFile()) return pathToFileURL(candidate).href;
  }
  return null;
}

registerHooks({
  resolve(specifier, context, nextResolve) {
    const url = typescriptFile(specifier, context.parentURL);
    return url === null ? nextResolve(specifier, context) : { url, format: "module", shortCircuit: true };
  },
  load(url, context, nextLoad) {
    if (!url.startsWith("file:") || !url.endsWith(".ts")) return nextLoad(url, context);
    const path = fileURLToPath(url);
    if (!inRepository(path)) return nextLoad(url, context);
    const { outputText } = ts.transpileModule(readFileSync(path, "utf8"), {
      fileName: path,
      compilerOptions: {
        module: ts.ModuleKind.ESNext,
        target: ts.ScriptTarget.ES2022,
        sourceMap: false,
        inlineSourceMap: true,
        inlineSources: true,
      },
    });
    return { format: "module", source: outputText, shortCircuit: true };
  },
});
