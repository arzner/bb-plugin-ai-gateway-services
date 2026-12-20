// Pure parts of tools/repo-images.ts: which bb it may talk to, what may not
// appear on an image, and the small demo recording it dictates.

/** Ports of the bb you work in (38886 server, 38887 host daemon) and the one below them. Never captured. */
export const REFUSED_PORTS: ReadonlySet<number> = new Set([38885, 38886, 38887]);

const LOOPBACK = new Set(["127.0.0.1", "localhost", "[::1]"]);

/**
 * The origin of the throwaway bb to capture: a loopback `http://` URL with an
 * explicit port that is not one of `REFUSED_PORTS`.
 */
export function checkBase(raw: string | undefined): { origin: string; port: number } {
  if (raw === undefined || raw === "") throw new Error("--base <url> of a running throwaway bb is required (npm run livecheck -- --keep)");
  let url: URL;
  try {
    url = new URL(raw);
  } catch {
    throw new Error(`--base is not a URL: ${raw}`);
  }
  if (url.protocol !== "http:") throw new Error(`--base must be an http:// URL of a throwaway bb, not ${url.protocol}`);
  if (!LOOPBACK.has(url.hostname)) throw new Error(`--base must be a loopback address (127.0.0.1, localhost or [::1]), not ${url.hostname}`);
  const port = Number(url.port);
  if (url.port === "" || !Number.isInteger(port)) throw new Error("--base needs an explicit port, e.g. http://127.0.0.1:39926");
  if (REFUSED_PORTS.has(port)) {
    throw new Error(`port ${port} belongs to the bb you work in (38885-38887 are refused); start a throwaway bb with npm run livecheck -- --keep`);
  }
  return { origin: url.origin, port };
}

/**
 * Values that must never be on an image: the machine's name, the user's
 * name, home directory and git identity, the demo gateway's address and key,
 * and temporary paths. Short or empty values are dropped: a two-letter user
 * name would match ordinary words.
 */
export function privateValues(values: ReadonlyArray<string | undefined>): string[] {
  const kept = values.map((value) => value?.trim() ?? "").filter((value) => value.length >= 4);
  return [...new Set(kept)];
}

/** The private values found in `text` (case-insensitive), in the order of `needles`. */
export function findPrivate(text: string, needles: readonly string[]): string[] {
  const haystack = text.toLowerCase();
  return needles.filter((needle) => haystack.includes(needle.toLowerCase()));
}

/**
 * A short 16 kHz mono 16-bit WAV that sounds like speech (tones in syllables
 * and pauses) for Chrome's fake microphone; Chrome loops it while recording.
 */
export function demoWav(seconds = 3, sampleRate = 16_000): Buffer {
  const samples = Math.round(seconds * sampleRate);
  const buffer = Buffer.alloc(44 + samples * 2);
  buffer.write("RIFF", 0, "ascii");
  buffer.writeUInt32LE(36 + samples * 2, 4);
  buffer.write("WAVE", 8, "ascii");
  buffer.write("fmt ", 12, "ascii");
  buffer.writeUInt32LE(16, 16);
  buffer.writeUInt16LE(1, 20);
  buffer.writeUInt16LE(1, 22);
  buffer.writeUInt32LE(sampleRate, 24);
  buffer.writeUInt32LE(sampleRate * 2, 28);
  buffer.writeUInt16LE(2, 32);
  buffer.writeUInt16LE(16, 34);
  buffer.write("data", 36, "ascii");
  buffer.writeUInt32LE(samples * 2, 40);
  for (let i = 0; i < samples; i += 1) {
    const t = i / sampleRate;
    // 0.25 s syllables with a 0.1 s gap, each at its own pitch.
    const syllable = Math.floor(t / 0.35);
    const inside = t % 0.35;
    const envelope = inside < 0.25 ? Math.sin((Math.PI * inside) / 0.25) : 0;
    const pitch = 140 + (syllable % 5) * 25;
    const value = envelope * 0.4 * (Math.sin(2 * Math.PI * pitch * t) + 0.5 * Math.sin(4 * Math.PI * pitch * t));
    buffer.writeInt16LE(Math.max(-32768, Math.min(32767, Math.round(value * 32767))), 44 + i * 2);
  }
  return buffer;
}

/**
 * Variables that make Playwright drive a browser somewhere else (a Selenium
 * grid, a remote endpoint, another Chrome) instead of the local one it
 * launches with our isolation.
 */
export const REMOTE_BROWSER_ENV = /^(SELENIUM_REMOTE_[A-Z0-9_]*|PW_TEST_CONNECT_[A-Z0-9_]*|PW_TEST_REUSE_CONTEXT|PLAYWRIGHT_SERVICE_[A-Z0-9_]*|PLAYWRIGHT_CONNECT_[A-Z0-9_]*|PLAYWRIGHT_WS_ENDPOINT|PW_CHROMIUM_ATTACH_TO_OTHER)$/u;

/** The names of remote-browser variables that are set in `env`. */
export function remoteBrowserVariables(env: NodeJS.ProcessEnv): string[] {
  return Object.keys(env)
    .filter((name) => REMOTE_BROWSER_ENV.test(name) && env[name] !== undefined)
    .sort();
}

/** Proxy variables of Node's env proxy (Node 24) and of the tools it starts, in any case. */
export const PROXY_ENV = /^(NODE_USE_ENV_PROXY|HTTPS?_PROXY|ALL_PROXY|NO_PROXY)$/iu;

/** The names of proxy variables that are set in `env`. */
export function proxyVariables(env: NodeJS.ProcessEnv): string[] {
  return Object.keys(env)
    .filter((name) => PROXY_ENV.test(name) && env[name] !== undefined)
    .sort();
}
