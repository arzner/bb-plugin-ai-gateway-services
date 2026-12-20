// Captures the marketplace screenshots and the repository images from a
// running THROWAWAY bb, never the bb you work in:
//
//   screenshots/ai-services-test.png    Settings → AI services: AI Gateway for all three tasks, both tests answered
//   screenshots/ai-services-choice.png  the service list of a task: bb cloud, AI Gateway, Codex, with their state
//   screenshots/voice-input.png         a new thread's prompt, dictated through the plugin
//   screenshots/plugin-settings.png     the plugin's settings: https://gateway.example.com/v1 and a masked key
//   docs/hero.png                       README header: the same AI services screen, top part, at 2x
//   docs/social-preview.png             1280×640: the plugin's name and the same screen (GitHub social preview)
//
// Usage (docs/RELEASE.md):
//
//   npm run livecheck -- --keep            # leaves a throwaway bb on port 39926
//   npm run repo-images -- --base http://127.0.0.1:39926
//
//   --base <url>          the throwaway bb (loopback; ports 38885-38887 are refused)
//   --shots <dir>         marketplace screenshots (default: screenshots)
//   --docs <dir>          hero and social preview (default: docs)
//   --bb-version <v>      bb-app whose CLI is used (default: engines.bb of package.json)
//   --bb-app <dir>        use this unpacked bb-app package instead
//   --chrome <path>       Chrome or Chromium (default: $CHROME_PATH or /usr/bin/google-chrome)
//
// It changes the throwaway bb so the images hold no private data: the machine
// is renamed to "workstation", threads are archived, and the plugin points at
// a local demo gateway (fixed replies) and then at https://gateway.example.com/v1
// with a random demo key that is only ever shown masked. It refuses a bb with
// any project but the live check's `livecheck-demo`, and every image fails the
// run when its page text holds the machine's or user's name, the home
// directory, the git identity, a temporary path, the demo gateway's address
// or the key. Look at every image before committing it anyway.

import { execFileSync, spawn } from "node:child_process";
import { randomBytes } from "node:crypto";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { homedir, hostname, tmpdir, userInfo } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { parseArgs } from "node:util";

import { chromium, type Browser, type BrowserContext, type Page } from "playwright-core";

import { allowListed, findBbApp, portInUse } from "./livecheck/throwaway-bb.js";
import { checkBase, demoWav, findPrivate, privateValues } from "./repo-images/checks.js";
import { DEMO_REPLIES, startDemoGateway, type DemoGateway } from "./repo-images/demo-gateway.js";

const ROOT = join(dirname(fileURLToPath(import.meta.url)), "..");
const PLUGIN_ID = "ai-gateway-services";
const SERVICE_ID = "ai-gateway";
const TASKS = ["thread-title", "commit-message", "voice"] as const;
const SHOWN_BASE_URL = "https://gateway.example.com/v1";
const MACHINE_NAME = "workstation";
const DEMO_PROJECT = "livecheck-demo";
const VIEWPORT = { width: 1440, height: 900 };

const { values } = parseArgs({
  options: {
    base: { type: "string" },
    shots: { type: "string", default: join(ROOT, "screenshots") },
    docs: { type: "string", default: join(ROOT, "docs") },
    "bb-version": { type: "string" },
    "bb-app": { type: "string" },
    chrome: { type: "string", default: process.env.CHROME_PATH ?? "/usr/bin/google-chrome" },
  },
});

const { origin: base, port } = checkBase(values.base);
const log = (line: string) => console.log(`[repo-images] ${line}`);

const pkg = JSON.parse(readFileSync(join(ROOT, "package.json"), "utf8")) as { engines: { bb: string } };
const bbVersion = values["bb-version"] ?? /(\d+\.\d+\.\d+)/u.exec(pkg.engines.bb)?.[1];
if (bbVersion === undefined) throw new Error("package.json engines.bb names no version; pass --bb-version");
if (!(await portInUse(port))) throw new Error(`nothing listens on ${base}; start a throwaway bb with npm run livecheck -- --keep`);

const apiKey = `sk-demo-${randomBytes(12).toString("hex")}`;
const work = mkdtempSync(join(tmpdir(), "bb-aigws-repo-images-"));
const home = join(work, "home");
mkdirSync(home, { mode: 0o700 });
const app = await findBbApp(bbVersion, values["bb-app"], log);
/** The throwaway bb's own CLI with an allow-listed environment and an empty HOME: only BB_SERVER_URL says where bb is. */
const cliEnv = { ...allowListed(process.env), HOME: home, XDG_CONFIG_HOME: join(home, ".config"), BB_SERVER_URL: base, BB_CLI_ERROR_LOG: "0" };

function cli(args: string[]): Promise<string> {
  return new Promise((resolve, reject) => {
    const child = spawn(process.execPath, [join(app, "dist", "bb.js"), ...args], { env: cliEnv, stdio: ["ignore", "pipe", "pipe"] });
    let stdout = "";
    let stderr = "";
    child.stdout.setEncoding("utf8").on("data", (chunk: string) => (stdout += chunk));
    child.stderr.setEncoding("utf8").on("data", (chunk: string) => (stderr += chunk));
    const timer = setTimeout(() => child.kill("SIGKILL"), 60_000);
    child.on("error", reject);
    child.on("close", (code) => {
      clearTimeout(timer);
      if (code === 0) resolve(stdout);
      else reject(new Error(`bb ${args.slice(0, 3).join(" ")} failed (${code}): ${(stderr || stdout).trim().split("\n").slice(-3).join(" ")}`));
    });
  });
}

const cliJson = async <T>(args: string[]): Promise<T> => JSON.parse(await cli([...args, "--json"])) as T;

function gitIdentity(): string[] {
  return ["user.name", "user.email"].flatMap((key) => {
    try {
      return [execFileSync("git", ["config", "--get", key], { cwd: ROOT, encoding: "utf8" }).trim()];
    } catch {
      return [];
    }
  });
}

let gateway: DemoGateway | null = null;
let browser: Browser | null = null;
let needles: string[] = [];

/** Fails when the page shows anything private: its text, input values and title. */
async function assertNothingPrivate(page: Page, image: string): Promise<void> {
  const text = await page.evaluate(() => {
    const inputs = [...document.querySelectorAll("input, textarea")].map((element) => (element as HTMLInputElement).value);
    return [document.title, document.body.innerText, ...inputs].join("\n");
  });
  const found = findPrivate(text, needles);
  if (found.length > 0) throw new Error(`${image} would show private data (${found.length} value(s)); nothing written`);
}

type Clip = { x: number; y: number; width: number; height: number };

/** Writes a PNG of the page (or of `clip`) once it holds nothing private. `pointer`: keep the mouse where it is (an open menu). */
async function shoot(page: Page, path: string, options: { clip?: Clip; pointer?: boolean } = {}): Promise<void> {
  await assertNothingPrivate(page, path);
  // No hover state on the image.
  if (options.pointer !== true) await page.mouse.move(VIEWPORT.width - 2, VIEWPORT.height - 2);
  await page.waitForTimeout(600);
  const png = await page.screenshot({ path, ...(options.clip ? { clip: options.clip } : {}) });
  log(`${shown(path)} (${(png.length / 1024).toFixed(0)} KB)`);
}

const shown = (path: string) => (path.startsWith(ROOT + "/") ? path.slice(ROOT.length + 1) : path);

async function newPage(scale = 1): Promise<{ context: BrowserContext; page: Page }> {
  const context = await browser!.newContext({ viewport: VIEWPORT, deviceScaleFactor: scale, colorScheme: "light", locale: "en-US" });
  await context.grantPermissions(["microphone"], { origin: base });
  return { context, page: await context.newPage() };
}

/** Goes through the first-run guide without importing anything, if bb shows it. */
async function finishGuide(): Promise<void> {
  const { context, page } = await newPage();
  try {
    await page.goto(`${base}/`, { waitUntil: "domcontentloaded" });
    const step = page.locator('nav button[aria-current="step"]');
    const sidebar = page.locator('[data-sidebar="sidebar"]');
    await step.or(sidebar).first().waitFor({ state: "visible", timeout: 30_000 });
    for (let i = 0; i < 12 && (await step.count()) > 0; i += 1) {
      await page.waitForTimeout(1500);
      const clicked = await page.evaluate(() => {
        const next = /^(Continue|Next|Skip|Done|Finish|Start using bb|Get started|Later|Not now)/u;
        const button = [...document.querySelectorAll("button")].filter((item) => item.getClientRects().length > 0 && next.test(item.innerText.trim())).at(-1);
        if (button === undefined || button.disabled) return null;
        button.click();
        return button.innerText.trim();
      });
      if (clicked !== null) log(`first-run guide: ${clicked}`);
    }
    await sidebar.first().waitFor({ state: "visible", timeout: 30_000 });
  } finally {
    await context.close();
  }
}

/** Settings → AI services with both tests answered by the demo gateway. */
async function openTestedAiServices(page: Page): Promise<void> {
  await page.goto(`${base}/settings/ai-services`, { waitUntil: "domcontentloaded" });
  const selected = page.locator('button:has-text("AI Gateway")');
  await selected.nth(TASKS.length - 1).waitFor({ timeout: 30_000 });
  for (const name of ["Test thread titles", "Test commit messages"]) await page.getByRole("button", { name, exact: true }).click({ timeout: 30_000 });
  for (const reply of [DEMO_REPLIES.title, DEMO_REPLIES.commit]) {
    await page.getByText(`“${reply}” from AI Gateway`, { exact: false }).waitFor({ timeout: 20_000 });
  }
}

async function main(): Promise<void> {
  // Only the live check's throwaway bb: a bb with other projects holds someone's work.
  const projects = await cliJson<Array<{ name?: string }>>(["project", "list"]);
  const others = projects.filter((project) => project.name !== DEMO_PROJECT);
  if (others.length > 0) throw new Error(`${base} has ${others.length} project(s) besides ${DEMO_PROJECT}; this is not the live check's throwaway bb`);
  await cli(["plugin", "config", PLUGIN_ID]);

  gateway = await startDemoGateway(apiKey);
  needles = privateValues([
    hostname(),
    userInfo().username,
    homedir(),
    ...gitIdentity(),
    tmpdir(),
    "/tmp/",
    new URL(gateway.baseUrl).host,
    apiKey,
  ]);

  const machines = await cliJson<Array<{ id: string; name: string }>>(["machine", "list"]);
  for (const [index, machine] of machines.entries()) {
    const name = index === 0 ? MACHINE_NAME : `${MACHINE_NAME}-${index + 1}`;
    if (machine.name !== name) await cli(["machine", "rename", machine.id, name]);
  }
  for (const thread of await cliJson<Array<{ id: string }>>(["thread", "list"])) await cli(["thread", "archive", thread.id]);
  for (const task of TASKS) await cli(["settings", "ai-services", "set", task, SERVICE_ID, "--plugin", PLUGIN_ID]);
  await cli(["plugin", "config", PLUGIN_ID, "set", "baseUrl", gateway.baseUrl]);
  await cli(["plugin", "config", PLUGIN_ID, "set", "apiKey", apiKey]);
  log("throwaway bb prepared: machine renamed, threads archived, AI Gateway for all three tasks, demo gateway");

  const wav = join(work, "dictation.wav");
  writeFileSync(wav, demoWav());
  browser = await chromium.launch({
    executablePath: values.chrome,
    args: ["--use-fake-ui-for-media-stream", "--use-fake-device-for-media-stream", `--use-file-for-fake-audio-capture=${wav}`],
  });
  await finishGuide();
  mkdirSync(values.shots, { recursive: true });
  mkdirSync(values.docs, { recursive: true });

  {
    const { context, page } = await newPage();
    await openTestedAiServices(page);
    await shoot(page, join(values.shots, "ai-services-test.png"));
    await context.close();
  }
  {
    const { context, page } = await newPage();
    await page.goto(`${base}/settings/ai-services`, { waitUntil: "domcontentloaded" });
    await page.locator('button:has-text("AI Gateway")').first().click({ timeout: 30_000 });
    await page.getByText(`From the ${PLUGIN_ID} plugin.`).waitFor();
    await page.getByText(/codex login/u).first().waitFor();
    await shoot(page, join(values.shots, "ai-services-choice.png"), { pointer: true });
    await context.close();
  }
  {
    const { context, page } = await newPage();
    await page.goto(`${base}/`, { waitUntil: "domcontentloaded" });
    await page.getByRole("button", { name: "Start voice input" }).click({ timeout: 30_000 });
    await page.waitForTimeout(3000);
    await page.getByRole("button", { name: "Stop and add to draft" }).click();
    await page.waitForFunction(
      (text) => [...document.querySelectorAll("textarea, [contenteditable='true']")].some((element) => ((element as HTMLTextAreaElement).value ?? element.textContent ?? "").includes(text)),
      DEMO_REPLIES.transcript,
      { timeout: 30_000 },
    );
    await shoot(page, join(values.shots, "voice-input.png"));
    await context.close();
  }
  {
    // Hero and social preview: the AI services screen at 2x.
    const { context, page } = await newPage(2);
    await openTestedAiServices(page);
    await shoot(page, join(values.docs, "hero.png"), { clip: { x: 0, y: 0, width: VIEWPORT.width, height: 384 } });
    const screen = await page.screenshot({ clip: { x: 320, y: 0, width: 1120, height: 384 } });
    await context.close();
    await socialPreview(screen);
  }

  // The settings page shows a neutral URL; the key stays the demo key, shown masked.
  await cli(["plugin", "config", PLUGIN_ID, "set", "baseUrl", SHOWN_BASE_URL]);
  {
    const { context, page } = await newPage();
    await page.goto(`${base}/settings/plugins/${PLUGIN_ID}`, { waitUntil: "domcontentloaded" });
    await page.locator(`input[value="${SHOWN_BASE_URL}"]`).waitFor({ timeout: 30_000 });
    await shoot(page, join(values.shots, "plugin-settings.png"));
    await context.close();
  }

  if (gateway.refused.length > 0) throw new Error(`the demo gateway refused requests: ${gateway.refused.join("; ")}`);
  log(`demo gateway answered ${gateway.served.title} title, ${gateway.served.commit} commit and ${gateway.served.transcript} voice request(s)`);
}

/** 1280×640 PNG: the icon, the plugin's name and one screen. GitHub takes up to 1 MB. */
async function socialPreview(screen: Buffer): Promise<void> {
  const icon = readFileSync(join(ROOT, "assets", "icon.svg"), "utf8").replace(/stroke="currentColor"/u, 'stroke="#f4f6fa"');
  const html = `<!doctype html>
<html><head><meta charset="utf-8"><style>
  * { box-sizing: border-box; margin: 0; }
  body {
    width: 1280px; height: 640px; overflow: hidden;
    font-family: Inter, "Segoe UI", system-ui, sans-serif;
    background: linear-gradient(135deg, #1d2433 0%, #2c3a52 100%);
    color: #f4f6fa;
  }
  header { height: 190px; padding: 30px 64px 0; display: flex; align-items: center; gap: 28px; }
  header svg { width: 84px; height: 84px; flex: none; }
  h1 { font-size: 56px; font-weight: 700; letter-spacing: -0.5px; line-height: 1; }
  header p { margin-top: 14px; font-size: 24px; color: #b8c2d6; }
  main { padding: 0 64px; }
  img {
    display: block; width: 1152px; height: 395px; object-fit: cover; object-position: left top;
    border-radius: 12px; box-shadow: 0 12px 40px rgba(0, 0, 0, 0.45);
  }
</style></head><body>
  <header>
    ${icon.replace(/width="24" height="24" /u, "")}
    <div><h1>AI Gateway Services</h1><p>bb's voice input, thread titles and commit messages through your AI gateway</p></div>
  </header>
  <main><img src="data:image/png;base64,${screen.toString("base64")}"></main>
</body></html>`;
  const context = await browser!.newContext({ viewport: { width: 1280, height: 640 }, deviceScaleFactor: 1 });
  const page = await context.newPage();
  await page.setContent(html, { waitUntil: "load" });
  const path = join(values.docs, "social-preview.png");
  await page.screenshot({ path });
  await context.close();
  const size = statSync(path).size;
  log(`${shown(path)} (${(size / 1024).toFixed(0)} KB)`);
  if (size >= 1024 * 1024) throw new Error("the social preview is 1 MB or more; GitHub rejects it");
}

let failed = false;
try {
  await main();
} catch (error) {
  failed = true;
  console.error(`[repo-images] ${error instanceof Error ? error.message : String(error)}`);
} finally {
  // main() assigns both; the casts undo TypeScript's narrowing to null.
  await (browser as Browser | null)?.close().catch(() => {});
  await (gateway as DemoGateway | null)?.close().catch(() => {});
  rmSync(work, { recursive: true, force: true });
}
process.exit(failed ? 1 : 0);
