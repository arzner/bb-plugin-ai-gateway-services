#!/usr/bin/env node
// Lists the npm packages whose code ends up in a built bundle, from its source
// map: a package counts only if generated code maps back to one of its files,
// so modules that esbuild tree-shook away (but still lists in `sources`) do not.
//
//   node scripts/bundle-inventory.mjs [dist/server.js.map] [--check THIRD_PARTY_NOTICES.md]
//
// With --check it fails when a bundled package is not named in the notices file.

import { readFileSync } from "node:fs";

const args = process.argv.slice(2);
const checkIndex = args.indexOf("--check");
const noticesPath = checkIndex >= 0 ? args[checkIndex + 1] : null;
if (checkIndex >= 0 && (!noticesPath || noticesPath.startsWith("--"))) {
  console.error("--check needs the notices file, for example --check THIRD_PARTY_NOTICES.md");
  process.exit(2);
}
const mapPath =
  args.find((arg, i) => !arg.startsWith("--") && (checkIndex < 0 || i !== checkIndex + 1)) ?? "dist/server.js.map";

const map = JSON.parse(readFileSync(mapPath, "utf8"));
const BASE64 = "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/";
const segmentsPerSource = new Array(map.sources.length).fill(0);
let source = 0;
for (const line of map.mappings.split(";")) {
  for (const segment of line.split(",")) {
    if (!segment) continue;
    const fields = [];
    let value = 0;
    let shift = 0;
    for (const char of segment) {
      const digit = BASE64.indexOf(char);
      value += (digit & 31) << shift;
      if (digit & 32) shift += 5;
      else {
        fields.push(value & 1 ? -(value >>> 1) : value >>> 1);
        value = 0;
        shift = 0;
      }
    }
    if (fields.length >= 4) {
      source += fields[1];
      segmentsPerSource[source] += 1;
    }
  }
}

const packages = new Map();
map.sources.forEach((path, i) => {
  // The package is the one after the last node_modules/ (a nested dependency
  // is its own package, not part of its parent).
  const match = /.*node_modules\/((?:@[^/]+\/)?[^/]+)\//.exec(path);
  if (!match || segmentsPerSource[i] === 0) return;
  packages.set(match[1], (packages.get(match[1]) ?? 0) + segmentsPerSource[i]);
});
const sorted = [...packages.entries()].sort(([a], [b]) => a.localeCompare(b));
for (const [name, segments] of sorted) console.log(`${name}\t${segments} mapped segments`);

if (noticesPath) {
  const notices = readFileSync(noticesPath, "utf8");
  const missing = sorted.map(([name]) => name).filter((name) => !notices.includes(`\`${name}\``));
  if (missing.length > 0) {
    console.error(`Bundled packages missing from ${noticesPath}: ${missing.join(", ")}`);
    process.exit(1);
  }
  console.log(`All ${sorted.length} bundled packages are named in ${noticesPath}.`);
}
