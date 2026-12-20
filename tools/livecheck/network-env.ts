// Node's env proxy, for the live check and repo-images. Node 24 sends global
// fetch() and the global agents through HTTP(S)_PROXY when NODE_USE_ENV_PROXY
// or --use-env-proxy is set; both take effect when Node starts and cannot be
// undone, so they are refused. The other proxy variables are removed before
// any network call, and our own connections use explicit direct agents anyway.

/** Proxy variables of Node's env proxy (Node 24) and of the tools it starts, in any case. */
export const PROXY_ENV = /^(NODE_USE_ENV_PROXY|HTTPS?_PROXY|ALL_PROXY|NO_PROXY)$/iu;

/** The names of proxy variables that are set in `env`. */
export function proxyVariables(env: NodeJS.ProcessEnv): string[] {
  return Object.keys(env)
    .filter((name) => PROXY_ENV.test(name) && env[name] !== undefined)
    .sort();
}

/** True when Node's `--use-env-proxy` option is in `execArgv` or in `NODE_OPTIONS`. */
export function usesEnvProxyOption(execArgv: readonly string[], nodeOptions: string | undefined): boolean {
  const option = (arg: string) => arg === "--use-env-proxy" || arg.startsWith("--use-env-proxy=");
  return execArgv.some(option) || (nodeOptions ?? "").split(/\s+/u).some(option);
}

/**
 * Run first, before any network call. `refused` is the reason to stop when
 * NODE_USE_ENV_PROXY or `--use-env-proxy` (command line or NODE_OPTIONS) is
 * set; otherwise the other proxy variables are removed from `env` and named
 * in `removed`.
 */
export function guardEnvProxy(env: NodeJS.ProcessEnv = process.env, execArgv: readonly string[] = process.execArgv): { refused: string | null; removed: string[] } {
  if (env.NODE_USE_ENV_PROXY !== undefined) {
    return { refused: "refusing to run with NODE_USE_ENV_PROXY set: Node would send its requests through a proxy", removed: [] };
  }
  if (usesEnvProxyOption(execArgv, env.NODE_OPTIONS)) {
    return { refused: "refusing to run with --use-env-proxy set: Node would send its requests through a proxy", removed: [] };
  }
  const removed = proxyVariables(env);
  for (const name of removed) delete env[name];
  return { refused: null, removed };
}
