// Live check: the plugin inside a running bb, without touching the bb you
// work in. Run with `npm run livecheck -- [options]` (docs/LIVECHECK.md).
//
//   --mode mock|live    mock (default, CI): a local OmniRoute mock.
//                       live: the real gateway, through a local recording proxy.
//   --env-file <path>   live: 0600 dotenv file with the gateway URL and key
//                       (AI_GATEWAY_* / OMNIROUTE_*); default: those variables
//                       from the environment
//   --long-voice        live: also send one 5-minute recording
//   --port <n>          server port of the throwaway bb (default 39926; the host
//                       daemon gets the next one). 38886/38887 are refused.
//   --bb-version <v>    bb-app version (default: engines.bb of package.json)
//   --bb-app <dir>      use this unpacked bb-app package instead of npm
//   --out <dir>         report directory (default: livecheck-report)
//   --keep              mock: leave the throwaway bb running afterwards
//   --start-timeout <s> how long bb may take to answer after the launch (120)
//
// Writes <out>/report.md and <out>/report.json. Exit code 0: every check
// passed; 1: a check failed or something could not be checked.

import { execFileSync } from "node:child_process";
import { randomBytes } from "node:crypto";
import { appendFileSync, chmodSync, mkdirSync, readFileSync, renameSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { hostname } from "node:os";
import { dirname, join } from "node:path";
import { setTimeout as sleep } from "node:timers/promises";
import { fileURLToPath } from "node:url";
import { parseArgs } from "node:util";

import { checkUpstream, liveCredentials } from "./livecheck/credentials.js";
import { NO_FFMPEG_MESSAGE, startGateway, type Gateway, type GatewayRequest } from "./livecheck/gateway.js";
import { checkChunks, longRecordings, parseTranscript, shortRecordings, writeRecording, type Recording } from "./livecheck/recordings.js";
import { BUDGET_MS, BUDGET_SHARE, overBudget, Redactor, renderReport, writeReport, type Area, type Check } from "./livecheck/report.js";
import { collectOutputs, scanFiles, type Exemption } from "./livecheck/leaks.js";
import { keepOrStop, KEPT_MARKER, keptProjectName, stillServing } from "./livecheck/kept-bb.js";
import { prepareGitInstallCopy } from "./livecheck/git-install.js";
import { guardEnvProxy } from "./livecheck/network-env.js";
import { checkPort, DEFAULT_PORT, npmSetup, stopChildren, ThrowawayBb, which, type CliResult } from "./livecheck/throwaway-bb.js";

// NODE_USE_ENV_PROXY and --use-env-proxy are refused, the other proxy
// variables removed, before anything else runs (tools/livecheck/network-env.ts).
const envProxy = guardEnvProxy();
if (envProxy.refused !== null) {
  console.error(`[livecheck] ${envProxy.refused}`);
  process.exit(1);
}
if (envProxy.removed.length > 0) console.log(`[livecheck] ignoring ${envProxy.removed.join(", ")}: the live check connects directly`);

const ROOT = join(dirname(fileURLToPath(import.meta.url)), "..");
const PLUGIN_ID = "ai-gateway-services";
const SERVICE_ID = "ai-gateway";
const TASKS = ["voice", "thread-title", "commit-message"] as const;
const PRIMARY_TEXT_MODEL = "codex/gpt-6-luna";
/** Placeholder of the mock settings key, the one secret bb's secret store may hold. */
const SETTINGS_KEY = "<settings key>";
const FALLBACK_TEXT_MODEL = "codex/gpt-5.6-luna";
const COMMIT_FALLBACK = "bb: automated commit";
const TITLE_PROMPT = "Add a health check endpoint to the demo API server and document it in the README";
/** Live mode: short recordings sent to the real gateway (one per browser family and the CLI). */
const LIVE_SHORT = new Set(["short-webm-opus", "short-mp4-aac", "short-ogg-opus", "short-wav"]);

const { values } = parseArgs({
  options: {
    mode: { type: "string", default: "mock" },
    "env-file": { type: "string" },
    "long-voice": { type: "boolean", default: false },
    port: { type: "string", default: String(DEFAULT_PORT) },
    "bb-version": { type: "string" },
    "bb-app": { type: "string" },
    out: { type: "string", default: "livecheck-report" },
    keep: { type: "boolean", default: false },
    "start-timeout": { type: "string", default: "120" },
  },
});

const mode = values.mode;
if (mode !== "mock" && mode !== "live") throw new Error(`--mode must be mock or live, not ${mode}`);
const port = checkPort(values.port);
if (mode === "mock" && (values["env-file"] !== undefined || values["long-voice"])) {
  throw new Error("--env-file and --long-voice belong to --mode live (mock mode always runs every recording)");
}
if (mode === "live" && values.keep) throw new Error("--keep cannot be combined with --mode live: the proxy holding the key ends with this process");

/**
 * --keep: a random nonce in the demo project's name and in <out>/kept-bb.json,
 * so tools/repo-images.ts can tell this bb from any other before it writes.
 */
const keepNonce = randomBytes(8).toString("hex");
const DEMO_PROJECT = values.keep && mode === "mock" ? keptProjectName(keepNonce) : "livecheck-demo";
/** Set once bb started and the demo project exists: only then does --keep keep bb and write its marker. */
let demoProjectCreated = false;

const startTimeoutSeconds = Number(values["start-timeout"]);
if (!Number.isFinite(startTimeoutSeconds) || startTimeoutSeconds <= 0) throw new Error(`invalid --start-timeout: ${values["start-timeout"]}`);

const pkg = JSON.parse(readFileSync(join(ROOT, "package.json"), "utf8")) as { version: string; engines: { bb: string } };
const bbVersion = values["bb-version"] ?? /(\d+\.\d+\.\d+)/u.exec(pkg.engines.bb)?.[1];
if (bbVersion === undefined) throw new Error("package.json engines.bb names no version; pass --bb-version");

const redactor = new Redactor();
const log = (line: string) => console.log(`[livecheck] ${redactor.redact(line)}`);
const startedAt = Date.now();
const checks: Check[] = [];
const problems: string[] = [];
/** Things worth knowing that did not fail a check. */
const notes: string[] = [];
/** What bb printed for every CLI command of the run (not the arguments), scanned for keys at the end. */
const outputs: Array<{ command: string; text: string }> = [];

let bb: ThrowawayBb | null = null;
let gateway: Gateway | null = null;
let work: string | null = null;

function record(check: Check): Check {
  if (overBudget(check)) {
    check.ok = false;
    check.details += ` (over ${BUDGET_SHARE * 100} % of the budget)`;
  }
  check.details = redactor.redact(check.details);
  checks.push(check);
  log(`${check.ok ? "ok  " : "FAIL"} ${check.area}: ${check.name}: ${check.details}`);
  return check;
}

type Timing = Pick<Check, "ms" | "budgetMs" | "measured">;

/**
 * Run one check; an exception becomes a failed check with its message. A
 * check stores its time in `timing` as soon as it is known, so a failed
 * check still shows how long the task took.
 */
async function check(area: Area, name: string, trigger: string, run: (timing: Timing) => Promise<Omit<Check, "area" | "name" | "trigger">>): Promise<boolean> {
  const timing: Timing = {};
  try {
    return record({ area, name, trigger, ...timing, ...(await run(timing)) }).ok;
  } catch (error) {
    record({ area, name, trigger, ...timing, ok: false, details: error instanceof Error ? error.message : String(error) });
    return false;
  }
}

function assert(condition: unknown, message: string): asserts condition {
  if (!condition) throw new Error(message);
}

/** The CLI could not reach the server, or the plugin's command was not registered yet. */
const UNREACHABLE = /Cannot connect to BB server|bb is not running at|ECONNREFUSED|unknown command 'ai-gateway-services'/u;

async function cli(args: string[], timeoutMs?: number): Promise<CliResult> {
  let result = await bb!.cli(args, timeoutMs === undefined ? {} : { timeoutMs });
  outputs.push({ command: `bb ${args.slice(0, 3).join(" ")}`, text: `${result.stdout}\n${result.stderr}` });
  if (result.code !== 0 && UNREACHABLE.test(result.stdout + result.stderr)) {
    // A loaded machine can make bb restart its server; that is not the plugin's doing. Wait and retry once.
    notes.push(`the throwaway bb server was unreachable during \`bb ${args.slice(0, 3).join(" ")}\`; retried once it answered`);
    log(`bb did not answer for bb ${args.slice(0, 3).join(" ")}; waiting for it`);
    if (await bb!.waitUntilAnswering(90_000)) {
      await sleep(3000);
      result = await bb!.cli(args, timeoutMs === undefined ? {} : { timeoutMs });
      outputs.push({ command: `bb ${args.slice(0, 3).join(" ")}`, text: `${result.stdout}\n${result.stderr}` });
    }
  }
  return result;
}

async function cliJson<T>(args: string[], timeoutMs?: number): Promise<T> {
  const result = await cli([...args, "--json"], timeoutMs);
  if (result.code !== 0) throw new Error(`bb ${args.slice(0, 3).join(" ")} failed: ${errorText(result)}`);
  return JSON.parse(result.stdout) as T;
}

/** The error message of a failed `--json` command. */
function errorText(result: CliResult): string {
  try {
    const parsed = JSON.parse(result.stdout) as { error?: { message?: string }; message?: string };
    const message = parsed.error?.message ?? parsed.message;
    if (typeof message === "string") return message;
  } catch {}
  return (result.stderr || result.stdout).trim().split("\n")[0]!.slice(0, 400);
}

function since(before: number): GatewayRequest[] {
  return gateway!.requests.slice(before);
}

function statuses(requests: GatewayRequest[]): string {
  return requests.map((request) => `${request.injected ? "injected " : ""}${request.aborted ? "aborted" : request.status}`).join(", ");
}

// ---------------------------------------------------------------------------
// Setup
// ---------------------------------------------------------------------------

interface AiServicesView {
  selections: Record<string, { mode: string; pluginId?: string; serviceId?: string }>;
  services: Array<{ id: string; pluginId: string; status: { ready: boolean; message?: string } }>;
}

/**
 * Waits until BB's view of the service (cached for 10 s) is `ready`, or not
 * ready with a message matching `reason`; returns that status.
 */
async function waitForServiceStatus(ready: boolean, reason?: RegExp, timeoutMs = 25_000): Promise<{ ready: boolean; message?: string }> {
  const deadline = Date.now() + timeoutMs;
  let status: { ready: boolean; message?: string } = { ready: !ready };
  while (Date.now() < deadline) {
    const view = await cliJson<AiServicesView>(["settings", "ai-services"]);
    status = view.services.find((service) => service.pluginId === PLUGIN_ID && service.id === SERVICE_ID)?.status ?? { ready: false, message: "not registered" };
    if (status.ready === ready && (reason === undefined || reason.test(status.message ?? ""))) return status;
    await sleep(1000);
  }
  throw new Error(`BB's service status is still ${status.ready ? "ready" : `not ready: ${status.message ?? ""}`}`);
}

async function installPlugin(): Promise<void> {
  await check("Setup", "Plugin installed from a git-install copy of HEAD", "git archive HEAD, npm install --omit=dev --omit=optional --ignore-scripts, bb plugin install <copy>", async () => {
    // Prepared like `bb plugin install git:...` does, so a dependency missing from a git install fails here (issue #17).
    const npm = npmSetup();
    const copy = await prepareGitInstallCopy({ root: ROOT, dest: join(work!, "plugin"), env: npm.env, npmCwd: npm.cwd });
    if (copy.uncommitted) notes.push("the checkout has uncommitted changes; the live check installed HEAD without them");
    const result = await cli(["plugin", "install", copy.dir, "--yes"], 300_000);
    assert(result.code === 0, `install failed: ${errorText(result)}`);
    const listed = await cliJson<{ plugins?: Array<{ id: string; version: string; status: string }> } | Array<{ id: string; version: string; status: string }>>(["plugin", "list"]);
    const plugins = Array.isArray(listed) ? listed : (listed.plugins ?? []);
    const entry = plugins.find((plugin) => plugin.id === PLUGIN_ID);
    assert(entry !== undefined, "the plugin is not listed");
    assert(entry.version === pkg.version, `version ${entry.version}, expected ${pkg.version}`);
    return { ok: true, details: `${PLUGIN_ID}@${entry.version} from ${copy.commit.slice(0, 12)}, status ${entry.status}` };
  });
  await check("Setup", "ai-gateway selected for voice, thread titles and commit messages", "bb settings ai-services set <task> ai-gateway", async () => {
    let view: AiServicesView | null = null;
    for (const task of TASKS) view = await cliJson<AiServicesView>(["settings", "ai-services", "set", task, SERVICE_ID, "--plugin", PLUGIN_ID]);
    for (const task of TASKS) {
      const selection = view!.selections[task];
      assert(selection?.mode === "service" && selection.pluginId === PLUGIN_ID && selection.serviceId === SERVICE_ID, `${task} is ${JSON.stringify(selection)}`);
    }
    return { ok: true, details: TASKS.map((task) => `${task} → ${PLUGIN_ID}/${SERVICE_ID}`).join(", ") };
  });
}

interface Workspace {
  projectId: string;
  environmentId: string;
  repo: string;
}

async function createWorkspace(): Promise<Workspace | null> {
  const repo = join(work!, "demo");
  let workspace: Workspace | null = null;
  await check("Setup", "Demo project and checkout environment", "bb project create, bb environment create", async () => {
    mkdirSync(repo, { recursive: true });
    const git = (...args: string[]) => execFileSync("git", args, { cwd: repo, env: bb!.env(), stdio: "ignore" });
    git("init", "-q");
    writeFileSync(join(repo, "README.md"), "# Demo\n\nA tiny project for the live check.\n");
    git("add", ".");
    git("commit", "-qm", "Initial commit");
    const machines = await cliJson<Array<{ id: string }>>(["machine", "list"]);
    const machine = machines[0]?.id;
    assert(machine !== undefined, "the throwaway bb has no machine");
    const project = await cliJson<{ id: string }>(["project", "create", "--name", DEMO_PROJECT, "--root", repo, "--machine", machine]);
    assert(typeof project.id === "string" && project.id !== "", "bb project create returned no id");
    demoProjectCreated = true;
    const environment = await cliJson<{ id: string }>(["environment", "create", "--project", project.id, "--provider", "project-checkout"]);
    const deadline = Date.now() + 30_000;
    let status = "";
    while (Date.now() < deadline) {
      status = (await cliJson<{ status: string }>(["environment", "show", environment.id])).status;
      if (status === "ready") break;
      await sleep(1000);
    }
    assert(status === "ready", `the environment is ${status}`);
    workspace = { projectId: project.id, environmentId: environment.id, repo };
    return { ok: true, details: "git repository in a temporary directory, project-checkout environment ready" };
  });
  return workspace;
}

// ---------------------------------------------------------------------------
// Credentials (mock mode): the runtime env file in the fake HOME
// ---------------------------------------------------------------------------

async function checkRuntimeEnvFile(fileKey: string, wav: string, wavRecording: Recording): Promise<void> {
  const dir = join(bb!.home, ".config", "bb");
  const file = join(dir, "omniroute-runtime.env");
  writeFileSync(file, `AI_GATEWAY_BASE_URL=${gateway!.baseUrl}\nAI_GATEWAY_API_KEY=${fileKey}\n`, { mode: 0o600 });
  chmodSync(file, 0o600);

  await check("Credentials", "runtime.env with mode 0600 is used", "bb ai-gateway-services status, bb voice transcribe", async () => {
    const status = await cliJson<{ ready: boolean; config: { credentialSource: string } }>([PLUGIN_ID, "status"]);
    assert(status.ready && status.config.credentialSource === "runtime-env-file", `status: ready ${status.ready}, source ${status.config.credentialSource}`);
    await waitForServiceStatus(true);
    const before = gateway!.requests.length;
    const result = await cli(["voice", "transcribe", wav, "--type", wavRecording.mimeType, "--json"]);
    assert(result.code === 0, `transcription failed: ${errorText(result)}`);
    const requests = since(before);
    assert(requests.length === 1 && requests[0]!.keyIndex === 1, `expected one request with the file's key, got ${requests.length} (key index ${requests[0]?.keyIndex})`);
    return { ok: true, details: "credential source runtime-env-file; the transcription used the file's key" };
  });

  const refused = async (name: string, expected: RegExp) =>
    check("Credentials", name, "bb ai-gateway-services status, bb voice transcribe", async () => {
      const status = await cliJson<{ ready: boolean; message?: string; warnings: string[] }>([PLUGIN_ID, "status"]);
      assert(!status.ready, "status still says ready");
      assert(expected.test(status.message ?? ""), `status message does not say why: ${status.message}`);
      await waitForServiceStatus(false, expected);
      const before = gateway!.requests.length;
      const result = await cli(["voice", "transcribe", wav, "--type", wavRecording.mimeType, "--json"]);
      assert(result.code !== 0, "the transcription succeeded");
      const message = errorText(result);
      assert(expected.test(message), `the task error does not say why: ${message}`);
      assert(since(before).length === 0, "the gateway was contacted");
      return { ok: true, details: `refused; bb voice transcribe says "${message.replace(/^HTTP \d+: /u, "").slice(0, 160)}…"` };
    });

  chmodSync(file, 0o644);
  await refused("runtime.env with mode 0644 is refused", /omniroute-runtime\.env: it has mode 0644; run chmod 600/u);

  const target = join(dir, "elsewhere.env");
  chmodSync(file, 0o600);
  renameSync(file, target);
  symlinkSync(target, file);
  await refused("runtime.env as a symlink (to a 0600 file) is refused", /omniroute-runtime\.env: it is a symlink/u);
  rmSync(file, { force: true });
  rmSync(target, { force: true });
}

// ---------------------------------------------------------------------------
// CLI
// ---------------------------------------------------------------------------

async function checkPluginCli(expectedSource: string): Promise<void> {
  await check("CLI", "bb ai-gateway-services status", "bb ai-gateway-services status [--json]", async () => {
    const text = await cli([PLUGIN_ID, "status"]);
    assert(text.code === 0 && /: ready/u.test(text.stdout), `text status: ${text.stdout.split("\n")[0]}`);
    const status = await cliJson<{ ready: boolean; config: { credentialSource: string; voiceModel: { value: string }; textModels: { value: string[] }; apiKey: { configured: boolean } } }>([PLUGIN_ID, "status"]);
    assert(status.ready, "not ready");
    assert(status.config.credentialSource === expectedSource, `credential source ${status.config.credentialSource}, expected ${expectedSource}`);
    assert(status.config.apiKey.configured, "the key is not configured");
    return {
      ok: true,
      details: `ready; credentials from ${status.config.credentialSource}; voice ${status.config.voiceModel.value}; text ${status.config.textModels.value.join(" → ")}`,
    };
  });
  await check("CLI", "bb ai-gateway-services test --task all", "bb ai-gateway-services test --task all --json", async () => {
    const before = gateway!.requests.length;
    const result = await cli([PLUGIN_ID, "test", "--task", "all", "--json"]);
    assert(result.stdout.trimStart().startsWith("{"), `failed: ${errorText(result)}`);
    const parsed = JSON.parse(result.stdout) as { ok: boolean; results: Array<{ ok: boolean; task: string; durationMs?: number; model?: string; error?: { message: string } }> };
    for (const outcome of parsed.results) assert(outcome.ok, `${outcome.task} failed: ${outcome.error?.message}`);
    assert(result.code === 0 && parsed.ok, "exit code or ok flag");
    const requests = since(before);
    return {
      ok: true,
      details: parsed.results.map((outcome) => `${outcome.task} ok in ${outcome.durationMs} ms`).join(", ") + `; ${requests.length} gateway request(s)`,
    };
  });
}

// ---------------------------------------------------------------------------
// Voice
// ---------------------------------------------------------------------------

interface VoiceRun {
  result: CliResult;
  text: string | null;
  error: string | null;
  requests: GatewayRequest[];
}

async function transcribe(recording: Recording, path: string): Promise<VoiceRun> {
  const before = gateway!.requests.length;
  const result = await cli(["voice", "transcribe", path, "--type", recording.mimeType, "--json"], 180_000);
  const requests = since(before).filter((request) => request.kind === "transcription");
  if (result.code !== 0) return { result, text: null, error: errorText(result), requests };
  return { result, text: (JSON.parse(result.stdout) as { text: string }).text, error: null, requests };
}

/** OmniRoute's answer when its host has no FFmpeg (mock: the message; proxy: `error: <message>`). */
const noFfmpeg = (request: GatewayRequest) => request.status === 503 && (request.reply ?? "").includes(NO_FFMPEG_MESSAGE);

const voiceTrigger = (recording: Recording) => `bb voice transcribe ${recording.name} --type ${recording.mimeType}`;
const voiceTime = "voice: bb voice transcribe wall time, CLI start-up and upload included";

async function checkShortVoice(recording: Recording, path: string): Promise<void> {
  const name = `${recording.label}, ${recording.seconds === null ? "6 s" : `${recording.seconds.toFixed(1)} s`}`;
  await check("Voice", name, voiceTrigger(recording), async (timing) => {
    const run = await transcribe(recording, path);
    Object.assign(timing, { ms: run.result.ms, budgetMs: BUDGET_MS.voice, measured: voiceTime });
    if (recording.refusal !== undefined) {
      assert(run.error !== null, "the recording was accepted");
      assert(recording.refusal.test(run.error), `the error does not say why: ${run.error}`);
      assert(run.requests.length === 0, "the recording reached the gateway");
      return { ok: true, details: `refused before any request: "${run.error.replace(/^HTTP \d+: /u, "")}"`, ...timing };
    }
    assert(run.error === null, `transcription failed after ${run.requests.length} request(s) (${statuses(run.requests)}): ${run.error}`);
    const fields = run.requests.find((request) => request.fields.join(",") !== "file,model,response_format")?.fields;
    assert(fields === undefined, `form fields ${fields?.join(", ")}`);
    if (mode === "live") {
      // A gateway without FFmpeg refuses compressed audio once; the plugin then sends WAV (#11).
      const refusals = run.requests.filter(noFfmpeg);
      const answered = run.requests.filter((request) => request.status === 200);
      const others = run.requests.filter((request) => request.status !== 200 && !refusals.includes(request));
      assert(others.length === 0 && refusals.length <= 1 && answered.length > 0, `gateway statuses ${statuses(run.requests)}`);
      // The answered uploads, as the gateway decoded them, are exactly the recording.
      const decoded = answered.reduce((sum, request) => sum + (request.upload?.seconds ?? Number.NaN), 0);
      assert(Math.abs(decoded - recording.seconds!) <= 0.01 * (answered.length + 1), `the gateway got ${decoded.toFixed(2)} s of ${recording.seconds!.toFixed(2)} s`);
      const whole = answered.length === 1 && !/^chunk-\d{3}\.wav$/u.test(answered[0]!.upload?.name ?? "");
      const route = whole
        ? `sent whole as ${answered[0]!.upload?.name} (${answered[0]!.upload?.type})`
        : `${refusals.length > 0 ? `one 503 "${NO_FFMPEG_MESSAGE}", then ` : ""}sent as WAV ${answered.map((request) => request.upload?.name).join(", ")}`;
      return { ok: true, details: `${route}; ${run.text!.length} characters back`, ...timing };
    }
    assert(run.requests.length === 1, `${run.requests.length} gateway requests (${statuses(run.requests)}), expected 1`);
    const request = run.requests[0]!;
    assert(request.status === 200, `gateway answered ${request.status}`);
    const parts = parseTranscript(run.text!);
    assert(parts !== null && parts.length === 1, `unexpected transcript: ${run.text}`);
    assert(Math.abs(parts[0]!.seconds - recording.seconds!) <= 0.01, `the gateway decoded ${parts[0]!.seconds} s, expected ${recording.seconds}`);
    return { ok: true, details: `sent whole as ${request.upload?.name} (${request.upload?.type}), ${parts[0]!.seconds.toFixed(2)} s at the gateway`, ...timing };
  });
}

async function checkLongVoice(recording: Recording, path: string, options: { busyFor?: number } = {}): Promise<void> {
  const name = `${recording.label}, ${(recording.seconds! / 60).toFixed(0)} min${options.busyFor !== undefined ? ", gateway busy (503)" : ""}`;
  await check(options.busyFor !== undefined ? "Resilience" : "Voice", name, voiceTrigger(recording), async (timing) => {
    if (options.busyFor !== undefined) gateway!.occupyOnNextRequest(options.busyFor);
    // The mock answers chunk-001 only after a later chunk: the join must restore the order.
    gateway!.holdFirstChunk = mode === "mock";
    let run: VoiceRun;
    try {
      run = await transcribe(recording, path);
    } finally {
      gateway!.holdFirstChunk = false;
    }
    Object.assign(timing, { ms: run.result.ms, budgetMs: BUDGET_MS.voice, measured: voiceTime });
    assert(run.error === null, `transcription failed: ${run.error}`);
    const answered = run.requests.filter((request) => request.status === 200);
    const refused = run.requests.filter((request) => request.status !== 200);
    if (options.busyFor !== undefined) {
      assert(refused.some((request) => request.status === 503), `no 503 while the gateway was busy (${statuses(run.requests)})`);
      assert(refused.every((request) => request.status === 503), `unexpected statuses ${statuses(refused)}`);
    } else {
      assert(refused.length === 0, `unexpected statuses ${statuses(refused)}`);
    }
    // What reached the gateway, as it decoded it: WAV chunks chunk-001 ... chunk-N, each
    // answered once, at most 110 s, together exactly the recording.
    assert(answered.length > 0, "no chunk reached the gateway");
    assert(answered.every((request) => request.upload?.type === "audio/wav" && request.upload.seconds !== null), "an answered upload is not a decodable WAV chunk");
    const uploads = [...answered].sort((a, b) => a.upload!.name.localeCompare(b.upload!.name)).map((request) => ({ name: request.upload!.name, seconds: request.upload!.seconds! }));
    const sent = checkChunks(recording, uploads);
    assert(sent.ok, `uploads: ${sent.problems.join("; ")}`);
    if (mode === "live") {
      return {
        ok: true,
        details: `${uploads.length} WAV chunks of ${sent.chunks.map((seconds) => seconds.toFixed(1)).join(" + ")} s covering the recording; ${run.text!.length} characters back`,
        ...timing,
      };
    }
    // The transcript bb returned: the mock's replies in chunk order.
    const parts = parseTranscript(run.text!);
    assert(parts !== null, `unexpected transcript: ${run.text?.slice(0, 200)}`);
    const verdict = checkChunks(recording, parts);
    assert(verdict.ok, `transcript: ${verdict.problems.join("; ")}`);
    const first = answered.find((request) => request.upload!.name === "chunk-001.wav")!;
    const later = answered.filter((request) => request !== first);
    assert(later.some((request) => request.endedAt! <= first.endedAt!), "the gateway answered the chunks in order, so the order of the join was not tested");
    return {
      ok: true,
      details:
        `${parts.length} chunks of ${verdict.chunks.map((seconds) => seconds.toFixed(2)).join(" + ")} s` +
        (recording.pauses !== null ? `, every cut in a pause (${verdict.cuts.map((cut) => cut.toFixed(1)).join(", ")} s)` : `, cuts at ${verdict.cuts.map((cut) => cut.toFixed(1)).join(", ")} s`) +
        "; chunk-001 answered after a later chunk, transcript in order" +
        (refused.length > 0 ? `; ${refused.length}× 503 retried` : ""),
      ...timing,
    };
  });
}

async function checkVoiceResilience(recordings: Map<string, { recording: Recording; path: string }>): Promise<void> {
  const webm = recordings.get("short-webm-opus")!;
  await check("Resilience", "Gateway 413 on a whole recording", voiceTrigger(webm.recording), async (timing) => {
    gateway!.inject({ status: 413, message: "Codex audio exceeds 120 seconds" });
    const run = await transcribe(webm.recording, webm.path);
    Object.assign(timing, { ms: run.result.ms, budgetMs: BUDGET_MS.voice, measured: voiceTime });
    assert(run.error === null, `transcription failed: ${run.error}`);
    assert(statuses(run.requests) === "injected 413, 200", `gateway statuses ${statuses(run.requests)}`);
    const parts = parseTranscript(run.text!);
    assert(parts?.length === 1 && parts[0]!.name === "chunk-001.wav", `unexpected transcript: ${run.text}`);
    return { ok: true, details: `413 on the whole file, then decoded and sent as ${parts[0]!.name} (${parts[0]!.seconds.toFixed(2)} s)`, ...timing };
  });
  const ogg = recordings.get("short-ogg-opus")!;
  await check("Resilience", "Gateway 429 with Retry-After: 1", voiceTrigger(ogg.recording), async (timing) => {
    gateway!.inject({ status: 429, message: "Rate limit reached", headers: { "retry-after": "1" } });
    const run = await transcribe(ogg.recording, ogg.path);
    Object.assign(timing, { ms: run.result.ms, budgetMs: BUDGET_MS.voice, measured: voiceTime });
    assert(run.error === null, `transcription failed: ${run.error}`);
    assert(statuses(run.requests) === "injected 429, 200", `gateway statuses ${statuses(run.requests)}`);
    const wait = run.requests[1]!.startedAt - run.requests[0]!.endedAt!;
    assert(wait >= 900, `retried after ${wait} ms, before Retry-After`);
    return { ok: true, details: `retried after ${(wait / 1000).toFixed(1)} s, then answered`, ...timing };
  });
}

/**
 * A gateway host without FFmpeg (issue #11): OmniRoute answers every upload
 * that is not WAV with `503 Codex transcription requires FFmpeg`. The plugin
 * must still deliver a transcript, sending WAV it decoded itself, and must not
 * retry that 503 like "busy" (at most one such answer per dictation).
 */
async function checkWithoutFfmpeg(recordings: Map<string, { recording: Recording; path: string }>): Promise<void> {
  gateway!.withoutFfmpeg = true;
  try {
    for (const id of ["short-webm-opus", "short-ogg-opus", "short-mp4-aac", "short-wav"]) {
      const { recording, path } = recordings.get(id)!;
      await check("Resilience", `Gateway without FFmpeg (#11), ${recording.label}, ${recording.seconds!.toFixed(1)} s`, voiceTrigger(recording), async (timing) => {
        const run = await transcribe(recording, path);
        Object.assign(timing, { ms: run.result.ms, budgetMs: BUDGET_MS.voice, measured: voiceTime });
        const refusals = run.requests.filter(noFfmpeg);
        assert(run.error === null, `transcription failed after ${run.requests.length} request(s) (${statuses(run.requests)}): ${run.error}`);
        assert(refusals.length <= 1, `"${NO_FFMPEG_MESSAGE}" was retried: ${refusals.length} times`);
        const others = run.requests.filter((request) => request.status !== 200 && !refusals.includes(request));
        assert(others.length === 0, `unexpected statuses ${statuses(others)}`);
        const answered = run.requests.filter((request) => request.status === 200);
        assert(answered.length > 0 && answered.every((request) => request.upload?.type === "audio/wav"), "an answered upload is not WAV");
        const parts = parseTranscript(run.text!);
        assert(parts !== null, `unexpected transcript: ${run.text}`);
        const covered = parts.reduce((sum, part) => sum + part.seconds, 0);
        assert(Math.abs(covered - recording.seconds!) <= 0.01 * (parts.length + 1), `the WAV covers ${covered.toFixed(2)} s of ${recording.seconds!.toFixed(2)} s`);
        return {
          ok: true,
          details: `${refusals.length > 0 ? `one 503 "${NO_FFMPEG_MESSAGE}", then` : "sent"} ${parts.map((part) => part.name).join(", ")} (${covered.toFixed(2)} s of WAV)`,
          ...timing,
        };
      });
    }
  } finally {
    gateway!.withoutFfmpeg = false;
  }
}

// ---------------------------------------------------------------------------
// Text
// ---------------------------------------------------------------------------

interface AiTestResult {
  ok: boolean;
  text?: string;
  message?: string;
  durationMs: number;
  pluginId?: string;
}

function textRequestsOk(requests: GatewayRequest[], expected: "title" | "commit"): string {
  const answered = requests.filter((request) => request.status === 200);
  assert(answered.length === 1, `${answered.length} answered text requests (${statuses(requests)})`);
  const request = answered[0]!;
  assert(request.text!.promptKind === expected, `the prompt is not BB's ${expected} prompt`);
  assert(request.text!.stream === false && request.text!.store === false, "stream/store are not false");
  if (request.kind === "responses") assert(request.text!.reasoningEffort === "none", `reasoning effort ${String(request.text!.reasoningEffort)}`);
  return `${request.model} via /${request.kind === "responses" ? "responses" : "chat/completions"}`;
}

async function checkAiServiceTest(task: "thread-title" | "commit-message", failover: boolean): Promise<void> {
  const kind = task === "thread-title" ? "title" : "commit";
  await check("Text", `${task === "thread-title" ? "Thread title" : "Commit message"} sample${failover ? `, ${PRIMARY_TEXT_MODEL} hangs` : ""}`, `bb settings ai-services test ${task}`, async (timing) => {
    const before = gateway!.requests.length;
    const result = await cli(["settings", "ai-services", "test", task, "--json"], 60_000);
    assert(result.code === 0, `failed: ${errorText(result)}`);
    const parsed = JSON.parse(result.stdout) as AiTestResult;
    Object.assign(timing, { ms: parsed.durationMs, budgetMs: BUDGET_MS.text, measured: "ai-services test: BB's own task duration" });
    assert(parsed.ok, `failed: ${parsed.message}`);
    const requests = since(before);
    const route = textRequestsOk(requests, kind);
    if (failover) {
      assert(requests[0]?.model === PRIMARY_TEXT_MODEL && requests[0].aborted, `the first request was not the hanging ${PRIMARY_TEXT_MODEL}`);
      assert(route.startsWith(FALLBACK_TEXT_MODEL), `answered by ${route}`);
    } else if (mode === "mock") {
      assert(route.startsWith(PRIMARY_TEXT_MODEL), `answered by ${route}`);
    }
    if (mode === "mock") assert(parsed.text === requests.find((request) => request.status === 200)!.reply, `BB got "${parsed.text}"`);
    return { ok: true, details: `"${parsed.text}" from ${route}${failover ? " after the hanging model timed out" : ""}`, ...timing };
  });
}

interface ThreadView {
  title?: string | null;
  status?: string;
  runtime?: { displayStatus?: string };
}

async function showThread(id: string): Promise<ThreadView> {
  const shown = await cliJson<ThreadView & { thread?: ThreadView }>(["thread", "show", id]);
  return shown.thread ?? shown;
}

async function checkAutoTitle(workspace: Workspace): Promise<void> {
  await check("Text", "Title of a new thread", "bb thread spawn --prompt … (no --title)", async () => {
    // bb names a thread while it prepares it. The pi provider with an explicit model needs no
    // model catalog; without a pi binary the thread fails to start and no agent ever runs.
    const pi = which("pi", bb!.env().PATH);
    assert(pi === null, "a pi binary is on the throwaway bb's PATH, so this check would start a real agent; refusing");
    const before = gateway!.requests.length;
    const thread = await cliJson<{ id: string }>([
      "thread", "spawn", "--project", workspace.projectId, "--environment", workspace.environmentId,
      "--provider", "pi", "--model", "livecheck-no-agent", "--prompt", TITLE_PROMPT,
    ]);
    let view: ThreadView = {};
    const deadline = Date.now() + 20_000;
    while (Date.now() < deadline && !view.title) {
      view = await showThread(thread.id);
      if (!view.title) await sleep(500);
    }
    const title = view.title ?? null;
    assert(title !== null, "the thread got no title within 20 s");
    // Proof that no agent ran: the thread ends in an error (no pi binary).
    let state = view.runtime?.displayStatus ?? view.status ?? "unknown";
    while (Date.now() < deadline + 10_000 && state !== "error") {
      await sleep(500);
      const next = await showThread(thread.id);
      state = next.runtime?.displayStatus ?? next.status ?? "unknown";
    }
    assert(state === "error", `the thread is ${state}, not failed: an agent may be running`);
    const requests = since(before).filter((request) => request.kind !== "transcription");
    const route = textRequestsOk(requests, "title");
    const answer = requests.find((request) => request.status === 200)!;
    if (mode === "mock") assert(title === answer.reply, `the title is "${title}", the gateway said "${answer.reply}"`);
    return {
      ok: true,
      details: `"${title}" from ${route}; the thread then failed to start (no agent ran)`,
      ms: answer.endedAt! - requests[0]!.startedAt,
      measured: GATEWAY_TIME,
    };
  });
}

/** Not a budget gate: bb's own task time is gated by the `bb settings ai-services test` rows. */
const GATEWAY_TIME =
  "new thread title and real commit: observed at the gateway, first request to answer, not a budget gate (bb's own task time is gated by the ai-services test rows)";
let commitCount = 0;
async function checkCommit(workspace: Workspace, failover: boolean): Promise<void> {
  await check("Text", `Commit message of a real commit${failover ? `, ${PRIMARY_TEXT_MODEL} hangs` : ""}`, "bb environment commit <environment>", async () => {
    commitCount += 1;
    writeFileSync(join(workspace.repo, `notes-${commitCount}.md`), `# Notes ${commitCount}\n\nWritten by the live check.\n`);
    const before = gateway!.requests.length;
    const committed = await cliJson<{ ok: boolean; commitSubject: string }>(["environment", "commit", workspace.environmentId], 60_000);
    const requests = since(before).filter((request) => request.kind !== "transcription");
    const route = textRequestsOk(requests, "commit");
    const answer = requests.find((request) => request.status === 200)!;
    const subject = execFileSync("git", ["log", "-1", "--format=%s"], { cwd: workspace.repo, env: bb!.env(), encoding: "utf8" }).trim();
    assert(subject === committed.commitSubject, `git log says "${subject}", bb says "${committed.commitSubject}"`);
    assert(subject !== COMMIT_FALLBACK, "bb fell back to its default message");
    if (mode === "mock") assert(subject === answer.reply, `the subject is "${subject}", the gateway said "${answer.reply}"`);
    if (failover) assert(requests[0]?.model === PRIMARY_TEXT_MODEL && requests[0].aborted && route.startsWith(FALLBACK_TEXT_MODEL), `requests ${statuses(requests)}`);
    return {
      ok: true,
      details: `"${subject}" from ${route}`,
      ms: answer.endedAt! - requests[0]!.startedAt,
      measured: GATEWAY_TIME,
    };
  });
}

// ---------------------------------------------------------------------------
// Keys
// ---------------------------------------------------------------------------

/** Failures of the commands whose output the leak scan reads; any one fails the scan. */
const collectFailures: string[] = [];

/** While bb runs: the outputs the leak scan reads besides every other CLI output of the run. */
async function collectLeakOutputs(): Promise<void> {
  collectFailures.push(...(await collectOutputs((args) => cli(args), PLUGIN_ID)));
}

/**
 * After bb stopped (its shutdown output included) and before its files are
 * deleted: every file of the run (data directory, temporary HOME, logs,
 * recordings), every CLI output and what the gateway recorded must be free of
 * the keys in every form. Mock mode exempts exactly bb's store file for the
 * secret setting, which must be a regular 0600 file holding only the
 * settings key; live mode stores no key and exempts nothing.
 */
function scanForLeaks(): void {
  const started = performance.now();
  const exemptions: Exemption[] =
    mode === "mock" ? [{ path: join(bb!.dataDir, "plugins", PLUGIN_ID, "secrets", "apiKey"), allowed: SETTINGS_KEY, mode: 0o600 }] : [];
  const scan = scanFiles(bb!.work, redactor, exemptions);
  const found = [...collectFailures, ...scan.problems];
  for (const output of outputs) for (const name of redactor.find(output.text)) found.push(`${name} in the output of ${output.command}`);
  for (const name of redactor.find(JSON.stringify(gateway?.requests ?? []))) found.push(`${name} in the gateway's request log`);
  record({
    area: "Keys",
    name: "No key in any file, log or output of the run",
    trigger: "every file of the run after bb stopped, every CLI output, the gateway's log",
    ok: found.length === 0,
    details:
      found.length > 0
        ? `failed: ${[...new Set(found)].join(", ")}`
        : `read all ${scan.scanned} files (data directory, temporary HOME, bb's logs incl. shutdown; ${scan.special} symlinks or sockets not followed), ${outputs.length} CLI outputs and ${gateway?.requests.length ?? 0} gateway records; no key as is, JSON-escaped, URL- or form-encoded (${(performance.now() - started).toFixed(0)} ms)` +
          (scan.stored.length > 0 ? `; the settings key only in bb's secret store file (mode 0600)` : ""),
  });
}

// ---------------------------------------------------------------------------
// Runs
// ---------------------------------------------------------------------------

/** Prepare the throwaway bb (the run owns it from here on, signals included), then start it. */
async function launchBb(serverEnv?: Record<string, string>): Promise<ThrowawayBb> {
  bb = await ThrowawayBb.prepare({
    port,
    version: bbVersion!,
    appDir: values["bb-app"],
    startTimeoutMs: startTimeoutSeconds * 1000,
    ...(serverEnv !== undefined ? { serverEnv } : {}),
    log,
  });
  work = bb.work;
  await bb.launch();
  return bb;
}

async function runMock(): Promise<void> {
  const settingsKey = `sk-livecheck-settings-${randomBytes(12).toString("hex")}`;
  const fileKey = `sk-livecheck-file-${randomBytes(12).toString("hex")}`;
  redactor.addKey(settingsKey, SETTINGS_KEY);
  redactor.addKey(fileKey, "<file key>");
  gateway = await startGateway({
    apiKeys: [settingsKey, fileKey],
    // About 1 s per 95 s chunk; chunk-001 waits for a later chunk (gateway.holdFirstChunk).
    voiceDelayMs: ({ seconds }) => 100 + 8 * seconds,
  });
  log(`mock gateway on ${gateway.baseUrl}`);
  await launchBb();
  log("building recordings");
  const short = shortRecordings();
  const long = await longRecordings();
  const dir = join(work!, "recordings");
  const files = new Map([...short, ...long].map((recording) => [recording.id, { recording, path: writeRecording(dir, recording) }]));

  await installPlugin();
  const wav = files.get("short-wav")!;
  await checkRuntimeEnvFile(fileKey, wav.path, wav.recording);

  await check("Credentials", "Secret settings baseUrl + apiKey are used", "bb plugin config ai-gateway-services set", async () => {
    for (const [key, value] of [["baseUrl", gateway!.baseUrl], ["apiKey", settingsKey]] as const) {
      const result = await cli(["plugin", "config", PLUGIN_ID, "set", key, value]);
      assert(result.code === 0, `setting ${key} failed: ${errorText(result)}`);
    }
    const config = await cliJson<{ values?: Record<string, unknown> }>(["plugin", "config", PLUGIN_ID]);
    assert(JSON.stringify(config.values?.apiKey ?? null) === JSON.stringify({ set: true }), `apiKey shows as ${JSON.stringify(config.values?.apiKey)}`);
    await waitForServiceStatus(true);
    return { ok: true, details: "apiKey is stored as a secret ({ set: true } in bb plugin config)" };
  });
  await checkPluginCli("settings");

  for (const recording of short) await checkShortVoice(recording, files.get(recording.id)!.path);
  for (const recording of long) await checkLongVoice(recording, files.get(recording.id)!.path);
  await checkVoiceResilience(files);
  await checkWithoutFfmpeg(files);
  const longWebm = files.get("long-webm-opus")!;
  await checkLongVoice(longWebm.recording, longWebm.path, { busyFor: 5000 });
  await check("Resilience", "At most 2 transcription requests open at once", "all voice checks", async () => {
    assert(gateway!.maxOpen <= 2, `${gateway!.maxOpen} were open at once`);
    return { ok: true, details: `at most ${gateway!.maxOpen} open; ${gateway!.requests.filter((request) => request.kind === "transcription").length} transcription requests in total` };
  });

  await checkAiServiceTest("thread-title", false);
  await checkAiServiceTest("commit-message", false);
  const workspace = await createWorkspace();
  if (workspace !== null) {
    await checkAutoTitle(workspace);
    await checkCommit(workspace, false);
  }
  gateway.hangingModels.add(PRIMARY_TEXT_MODEL);
  await checkAiServiceTest("thread-title", true);
  if (workspace !== null) await checkCommit(workspace, true);
  gateway.hangingModels.clear();

  await check("Setup", "The mock gateway saw only well-formed requests with known keys", "all checks", async () => {
    assert(gateway!.problems.length === 0, gateway!.problems.join("; "));
    return { ok: true, details: `${gateway!.requests.length} requests` };
  });
  await collectLeakOutputs();
}

async function runLive(): Promise<void> {
  const credentials = await liveCredentials(values["env-file"]);
  checkUpstream(credentials.baseUrl, port);
  const upstream = new URL(credentials.baseUrl);
  // Refuses a key too short for the leak scan to find, instead of skipping it.
  redactor.addKey(credentials.apiKey, "<api key>");
  redactor.add(credentials.baseUrl, "<gateway>");
  redactor.add(upstream.origin, "<gateway>");
  redactor.add(upstream.host, "<gateway host>");
  if (!redactor.add(upstream.hostname, "<gateway host>")) notes.push("the gateway's host name is too short to search for in the outputs");
  gateway = await startGateway({ apiKeys: [credentials.apiKey], upstream: credentials.baseUrl });
  log(`recording proxy on ${gateway.baseUrl} (credentials from ${credentials.origin})`);
  // Only the URL and the key reach the throwaway bb, as the server environment; the URL is the local proxy.
  await launchBb({ AI_GATEWAY_BASE_URL: gateway.baseUrl, AI_GATEWAY_API_KEY: credentials.apiKey });
  const short = shortRecordings().filter((recording) => LIVE_SHORT.has(recording.id));
  const long = values["long-voice"] ? await longRecordings(new Set(["long-webm-opus"])) : [];
  const dir = join(work!, "recordings");

  await installPlugin();
  await check("Credentials", "Gateway URL and key from the bb server environment", "AI_GATEWAY_BASE_URL / AI_GATEWAY_API_KEY", async () => {
    await waitForServiceStatus(true);
    return { ok: true, details: `from ${credentials.origin}, passed explicitly; nothing from the real HOME` };
  });
  await checkPluginCli("env");
  for (const recording of short) await checkShortVoice(recording, writeRecording(dir, recording));
  for (const recording of long) await checkLongVoice(recording, writeRecording(dir, recording));
  await check("Resilience", "At most 2 transcription requests open at once", "all voice checks", async () => {
    assert(gateway!.maxOpen <= 2, `${gateway!.maxOpen} were open at once`);
    return { ok: true, details: `at most ${gateway!.maxOpen} open` };
  });
  await checkAiServiceTest("thread-title", false);
  await checkAiServiceTest("commit-message", false);
  const workspace = await createWorkspace();
  if (workspace !== null) {
    await checkAutoTitle(workspace);
    await checkCommit(workspace, false);
  }
  await check("Setup", "The proxy forwarded only known requests", "all checks", async () => {
    assert(gateway!.problems.length === 0, gateway!.problems.join("; "));
    return { ok: true, details: `${gateway!.requests.length} requests` };
  });
  await collectLeakOutputs();
}

// ---------------------------------------------------------------------------

/**
 * --keep keeps bb (and writes its marker) only once it started, holds the
 * demo project and is still serving at the end; otherwise bb is stopped as
 * usual and an earlier marker is left as it was. Decided once.
 */
let keepVerdict: Promise<boolean> | null = null;
function keepRunning(): Promise<boolean> {
  keepVerdict ??= (async () => {
    if (!values.keep || mode !== "mock" || bb === null) return false;
    if (!demoProjectCreated) {
      log("--keep: bb has no demo project (the run failed before), so it is stopped and no marker is written");
      return false;
    }
    const reason = await stillServing(bb);
    if (reason === null) return true;
    log(`--keep: bb is not serving any more (${reason}), so it is stopped and the marker is left as it was`);
    return false;
  })();
  return keepVerdict;
}
let exiting = false;

/**
 * Stop bb (unless --keep), delete its files and close the gateway.
 * Unconditional: every step runs even when another one fails, and it is
 * safe to call twice (stop() is idempotent).
 */
async function teardown(): Promise<boolean> {
  let clean = true;
  // Helpers first (an npm install, a CLI call in flight), then bb.
  try {
    await stopChildren();
  } catch {
    clean = false;
  }
  if (bb !== null) {
    if (await keepRunning()) {
      try {
        mkdirSync(values.out, { recursive: true });
      } catch {} // keepOrStop() then fails to write and stops bb.
      const marker = join(values.out, KEPT_MARKER);
      const kept = await keepOrStop(bb, marker, {
        version: 1,
        base: bb.base,
        port: bb.port,
        work: bb.work,
        dataDir: bb.dataDir,
        home: bb.home,
        app: bb.app,
        nonce: keepNonce,
        project: { name: DEMO_PROJECT, path: join(bb.work, "demo") },
      });
      for (const problem of kept.problems) {
        clean = false;
        problems.push(problem);
        log(problem);
      }
      // Stopped and removed: a later teardown (a signal) has nothing to keep.
      if (!kept.kept) keepVerdict = Promise.resolve(false);
      else {
        log(`bb is still running on ${bb.base} (data in ${bb.work}); the mock gateway ends with this run`);
        log(`marker for npm run repo-images: ${marker}`);
        // A clean environment: BB_CLI would re-exec into the working bb's CLI.
        log(`stop it with: env -i PATH="$PATH" HOME=${bb.home} ${process.execPath} ${join(bb.app, "dist", "bb-app.js")} stop --data-dir ${bb.dataDir}`);
      }
    } else {
      let stopped = false;
      try {
        stopped = await bb.stop();
      } catch {}
      if (!stopped) {
        clean = false;
        problems.push("the throwaway bb did not stop");
      }
      const left = bb.remove();
      if (left !== null) {
        clean = false;
        problems.push(`the run directory was not removed: ${left}`);
        log(`the run directory was not removed: ${left}`);
      }
    }
  }
  try {
    await gateway?.close();
  } catch {}
  return clean;
}

for (const signal of ["SIGINT", "SIGTERM", "SIGHUP"] as const) {
  process.on(signal, () => {
    if (exiting) return;
    exiting = true;
    log(`${signal}: stopping the throwaway bb`);
    void teardown().finally(() => process.exit(signal === "SIGINT" ? 130 : signal === "SIGTERM" ? 143 : 129));
  });
}

// A report or log tail of an earlier run must not pass for this one.
// A --keep marker stays: only a kept run replaces it.
for (const file of ["report.md", "report.json", "bb-log-tail.txt"]) {
  try {
    rmSync(join(values.out, file), { force: true });
  } catch {}
}

try {
  try {
    if (mode === "mock") await runMock();
    else await runLive();
    const launched = bb as ThrowawayBb | null;
    if (launched?.launcherExited != null) problems.push(`the bb launcher exited during the check (${launched.launcherExited})`);
  } catch (error) {
    // The message only: a stack names paths of this machine.
    problems.push(`aborted: ${error instanceof Error ? error.message : String(error)}`);
    console.error(error);
  }
  const owned = bb as ThrowawayBb | null;
  if (owned !== null && !exiting) {
    // bb stops first and keeps its files: the scan sees its shutdown output too.
    if (await keepRunning()) notes.push("--keep: bb is still running, so its shutdown output was not scanned");
    else await owned.stop();
    try {
      scanForLeaks();
    } catch (error) {
      problems.push(`the leak scan failed: ${error instanceof Error ? error.message : String(error)}`);
    }
    if (problems.length > 0 || checks.some((item) => !item.ok)) {
      try {
        // For a failed run, the end of bb's own logs next to the report (CI uploads it), keys and
        // the machine's name redacted (bb names its machine after the host).
        const host = hostname();
        const raw = redactor.redact(owned.logTails(150, PLUGIN_ID));
        mkdirSync(values.out, { recursive: true });
        writeFileSync(join(values.out, "bb-log-tail.txt"), (host.length >= 4 ? raw.split(host).join("<hostname>") : raw) + "\n");
      } catch (error) {
        problems.push(`could not keep bb's log tail: ${error instanceof Error ? error.message : String(error)}`);
      }
    }
  }
} finally {
  await teardown();
}

// A signal is handling the exit; nothing more to report.
if (exiting) await new Promise(() => {});

let passed = false;
try {
  const report = renderReport({
    mode,
    bbVersion,
    pluginVersion: pkg.version,
    checks,
    problems: problems.map((problem) => redactor.redact(problem)),
    notes: [...new Set(notes)].map((note) => redactor.redact(note)),
    gateway,
    startedAt,
    options: { longVoice: values["long-voice"] },
  });
  let markdown = report.markdown;
  let json = JSON.stringify(report.json);
  const leaked = [...redactor.find(markdown), ...redactor.find(json)];
  if (leaked.length > 0) {
    // Never write a secret; the run fails instead.
    markdown = redactor.redact(markdown) + `\n**Failed**: the report contained ${[...new Set(leaked)].join(", ")} (redacted).\n`;
    json = redactor.redact(json);
  }
  const parsedJson = JSON.parse(json) as Record<string, unknown>;
  if (leaked.length > 0) parsedJson.passed = false;
  passed = parsedJson.passed === true;
  console.log("\n" + markdown);
  writeReport(values.out, markdown, parsedJson);
  if (process.env.GITHUB_STEP_SUMMARY) appendFileSync(process.env.GITHUB_STEP_SUMMARY, markdown);
  log(`report: ${join(values.out, "report.md")}`);
} catch (error) {
  passed = false;
  console.error(`[livecheck] could not write the report: ${redactor.redact(error instanceof Error ? error.message : String(error))}`);
}
process.exit(passed ? 0 : 1);
