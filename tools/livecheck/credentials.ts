// Gateway credentials for `--mode live`: from an explicit --env-file or from
// the caller's AI_GATEWAY_* / OMNIROUTE_* variables, resolved with the
// plugin's own rules. Nothing is read from the real HOME's discovery files.

import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";

import { configProblem, parseDotenv, readLocalFile, resolveGatewayConfig } from "../../src/config.js";
import { LIVE_PORTS } from "./throwaway-bb.js";

export interface LiveCredentials {
  baseUrl: string;
  apiKey: string;
  /** Where they came from, without values: `--env-file` or `environment`. */
  origin: string;
}

const GATEWAY_VARIABLE = /^(AI_GATEWAY|OMNIROUTE)_/u;

export async function liveCredentials(envFile: string | undefined, source: NodeJS.ProcessEnv = process.env): Promise<LiveCredentials> {
  let env: Record<string, string> = {};
  if (envFile !== undefined) {
    // The same checks as the plugin's runtime env file: a regular file owned by you, mode 0600 or 0400, no symlink.
    const file = await readLocalFile(resolve(envFile), { ownerOnly: true, expectedUid: process.getuid?.() ?? null });
    if (!file.ok) throw new Error(file.missing ? `--env-file ${envFile} does not exist` : `--env-file ${envFile} is refused: it ${file.reason}`);
    env = Object.fromEntries(parseDotenv(file.content));
  } else {
    for (const [key, value] of Object.entries(source)) if (value !== undefined && GATEWAY_VARIABLE.test(key)) env[key] = value;
  }
  // An empty HOME: the resolver must not fall back to this machine's ~/.codex/config.toml or runtime env file.
  const emptyHome = mkdtempSync(join(tmpdir(), "bb-aigws-livecheck-home-"));
  try {
    const config = await resolveGatewayConfig({}, { env, homeDir: emptyHome });
    const problem = configProblem(config);
    if (problem !== null || config.baseUrl === null || config.apiKey === null) {
      throw new Error(
        `live mode needs a gateway URL and key (${envFile !== undefined ? "from --env-file" : "AI_GATEWAY_* or OMNIROUTE_* in the environment"}): ${problem ?? "incomplete"}`,
      );
    }
    return { baseUrl: config.baseUrl, apiKey: config.apiKey, origin: envFile !== undefined ? "--env-file" : "environment" };
  } finally {
    rmSync(emptyHome, { recursive: true, force: true });
  }
}

/** The live gateway must not be a bb on this machine (the working one or the throwaway one). */
export function checkUpstream(baseUrl: string, testPort: number): void {
  const url = new URL(baseUrl);
  const port = Number(url.port || (url.protocol === "https:" ? 443 : 80));
  if (LIVE_PORTS.has(port) || port === testPort || port === testPort + 1) {
    throw new Error(`the gateway URL uses port ${port}, a bb on this machine; refusing`);
  }
}
