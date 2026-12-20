// Captures the marketplace screenshots and the repository images from the
// THROWAWAY bb that `npm run livecheck -- --keep` left running, never from
// any other bb:
//
//   screenshots/ai-services-test.png    Settings → AI services: AI Gateway for all three tasks, both tests answered
//   screenshots/ai-services-choice.png  the service list of a task: bb cloud, AI Gateway, Codex, with their state
//   screenshots/voice-input.png         a new thread's prompt, dictated through the plugin
//   screenshots/plugin-settings.png     the plugin's settings: https://gateway.example.com/v1 and a masked key
//   docs/hero.png                       README header: the AI services screen, top part, at 2x
//   docs/social-preview.png             1280×640: the plugin's name and the hero frame (GitHub social preview)
//
// Usage (docs/RELEASE.md):
//
//   npm run livecheck -- --keep     # leaves a throwaway bb on port 39926 and livecheck-report/kept-bb.json
//   npm run repo-images
//
//   --marker <file>   the live check's marker (default: livecheck-report/kept-bb.json)
//   --base <url>      optional; must be the marker's bb (ports 38885-38887 are refused)
//   --shots <dir>     marketplace screenshots (default: screenshots)
//   --docs <dir>      hero and social preview (default: docs)
//   --chrome <path>   Chrome or Chromium (default: $CHROME_PATH or /usr/bin/google-chrome)
//
// Which bb: the marker (0600, owned by you) names the bb's port, its work and
// data directories and a random nonce. The data directory must name that
// port in bb-app-runtime.json with a running pid. Before anything that
// writes, the bb must list exactly one project, the demo project named after
// that nonce whose checkout is the marker's demo directory, and the data
// directory's host id among its machines. The bb CLI (as its server) and
// Chrome (as its only proxy, loopback and WebSockets included) reach bb only
// through a loopback guard proxy that forwards to that one port and refuses
// every redirect; service workers are blocked. Remote-browser variables
// (SELENIUM_REMOTE_URL, ...) are refused before anything runs.
//
// What it changes there, so the images hold no private data: the machine is
// renamed to "workstation", the demo project's threads are archived, and the plugin points at a
// local demo gateway (fixed replies) and then at
// https://gateway.example.com/v1, with a random demo key that is only ever
// shown masked. A text preflight runs on every frame, just before and just
// after it is captured: the page title, text, input values, placeholders and
// title/alt/aria-label attributes must not hold the machine's or user's name,
// the home directory, the git identity, a temporary path, the proxy's or
// demo gateway's address or the key. It reads text, not pixels: look at every
// image before committing it.

import { execFileSync } from "node:child_process";
import { randomBytes } from "node:crypto";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { homedir, hostname, tmpdir, userInfo } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { parseArgs } from "node:util";

import type { Browser, BrowserContext, Page } from "playwright-core";

import { dataDirIdentity, holdsHost, holdsKeptProject, KEPT_MARKER, ownDirectory, readKeptMarker, type KeptMarker } from "./livecheck/kept-bb.js";
import { allowListed, portInUse, run, stopChildren } from "./livecheck/throwaway-bb.js";
import { checkBase, demoWav, findPrivate, privateValues, proxyVariables, remoteBrowserVariables } from "./repo-images/checks.js";
import { DEMO_REPLIES, startDemoGateway, type DemoGateway } from "./repo-images/demo-gateway.js";
import { preflight, startGuardProxy, type GuardProxy } from "./repo-images/guard-proxy.js";

const ROOT = join(dirname(fileURLToPath(import.meta.url)), "..");
const PLUGIN_ID = "ai-gateway-services";
const SERVICE_ID = "ai-gateway";
const TASKS = ["thread-title", "commit-message", "voice"] as const;
const SHOWN_BASE_URL = "https://gateway.example.com/v1";
const MACHINE_NAME = "workstation";
const VIEWPORT = { width: 1440, height: 900 };
/** The hero: the top of the AI services screen. The social preview shows its content part. */
const HERO_CLIP = { x: 0, y: 0, width: VIEWPORT.width, height: 384 };
const SIDEBAR_WIDTH = 320;

const { values } = parseArgs({
  options: {
    marker: { type: "string", default: join(ROOT, "livecheck-report", KEPT_MARKER) },
    base: { type: "string" },
    shots: { type: "string", default: join(ROOT, "screenshots") },
    docs: { type: "string", default: join(ROOT, "docs") },
    chrome: { type: "string", default: process.env.CHROME_PATH ?? "/usr/bin/google-chrome" },
  },
});

const log = (line: string) => console.log(`[repo-images] ${line}`);

// Playwright would drive a remote browser instead of our isolated local one.
// Refused before anything else; removed as well, before Playwright is loaded.
const remote = remoteBrowserVariables(process.env);
for (const name of remote) delete process.env[name];
if (remote.length > 0) {
  console.error(`[repo-images] refusing to run with ${remote.join(", ")} set: Playwright would use a remote browser`);
  process.exit(1);
}
// NODE_USE_ENV_PROXY takes effect when Node starts, so removing it now would
// not undo it: refused. Proxy variables are removed before any network call;
// our own connections use explicit direct agents anyway.
if (process.env.NODE_USE_ENV_PROXY !== undefined) {
  console.error("[repo-images] refusing to run with NODE_USE_ENV_PROXY set: Node would send its requests through a proxy");
  process.exit(1);
}
const proxied = proxyVariables(process.env);
for (const name of proxied) delete process.env[name];
if (proxied.length > 0) log(`ignoring ${proxied.join(", ")}: repo-images talks only to the local bb, directly`);
const shown = (path: string) => (path.startsWith(ROOT + "/") ? path.slice(ROOT.length + 1) : path);

// Everything the run starts; cleanup() ends all of it, on every exit path.
let work: string | null = null;
let gateway: DemoGateway | null = null;
let proxy: GuardProxy | null = null;
let browser: Browser | null = null;
let needles: string[] = [];
const blocked = new Set<string>();
/** Exit code of a signal that ended the run, once one arrived. */
let signalled: number | null = null;

let cleaning: Promise<void> | null = null;
function cleanup(): Promise<void> {
  cleaning ??= (async () => {
    await stopChildren().catch(() => {});
    await browser?.close().catch(() => {});
    await proxy?.close().catch(() => {});
    await gateway?.close().catch(() => {});
    if (work !== null) rmSync(work, { recursive: true, force: true });
  })();
  return cleaning;
}

for (const [signal, code] of [["SIGINT", 130], ["SIGTERM", 143], ["SIGHUP", 129]] as const) {
  process.on(signal, () => {
    if (signalled !== null) return;
    signalled = code;
    log(`${signal}: stopping`);
    void cleanup().finally(() => process.exit(code));
  });
}

/** The isolated environment of the CLI and Chrome: allow-listed variables and the run's empty HOME. */
function isolated(home: string): Record<string, string> {
  return {
    ...allowListed(process.env),
    HOME: home,
    XDG_CONFIG_HOME: join(home, ".config"),
    XDG_DATA_HOME: join(home, ".local", "share"),
    XDG_STATE_HOME: join(home, ".local", "state"),
    XDG_CACHE_HOME: join(home, ".cache"),
  };
}

function gitIdentity(): string[] {
  return ["user.name", "user.email"].flatMap((key) => {
    try {
      return [execFileSync("git", ["config", "--get", key], { cwd: ROOT, encoding: "utf8" }).trim()];
    } catch {
      return [];
    }
  });
}

/** In the page: everything a frame can say in text. */
function frameText(): string {
  const parts = [document.title, document.body.innerText];
  for (const element of document.querySelectorAll("input, textarea")) parts.push((element as HTMLInputElement).value);
  for (const element of document.querySelectorAll("[placeholder], [title], [alt], [aria-label]")) {
    for (const name of ["placeholder", "title", "alt", "aria-label"]) parts.push(element.getAttribute(name) ?? "");
  }
  return parts.join("\n");
}

async function preflightText(page: Page, image: string, when: string): Promise<void> {
  const found = findPrivate(await page.evaluate(frameText), needles);
  if (found.length > 0) throw new Error(`${shown(image)}: the text preflight ${when} the capture found ${found.length} private value(s); nothing written`);
}

type Clip = { x: number; y: number; width: number; height: number };

/**
 * One frame: settle (pointer away unless `pointer`, then a pause), text
 * preflight, capture, the same preflight again, and only then the file.
 */
async function shoot(page: Page, path: string, options: { clip?: Clip; pointer?: boolean } = {}): Promise<Buffer> {
  if (options.pointer !== true) await page.mouse.move(VIEWPORT.width - 2, VIEWPORT.height - 2);
  await page.waitForTimeout(800);
  await preflightText(page, path, "before");
  const png = await page.screenshot(options.clip ? { clip: options.clip } : {});
  await preflightText(page, path, "after");
  writeFileSync(path, png);
  log(`${shown(path)} (${(png.length / 1024).toFixed(0)} KB)`);
  return png;
}

async function main(): Promise<void> {
  work = mkdtempSync(join(tmpdir(), "bb-aigws-repo-images-"));
  const home = join(work, "home");
  mkdirSync(home, { mode: 0o700 });

  // 1. Which bb: the marker, then the bb's own answer, before any write.
  const marker: KeptMarker = readKeptMarker(values.marker);
  const { origin: base, port } = checkBase(marker.base);
  if (values.base !== undefined && checkBase(values.base).origin !== base) throw new Error(`--base ${values.base} is not the marker's bb (${base})`);
  for (const dir of [marker.work, marker.dataDir, marker.project.path]) {
    if (!ownDirectory(dir)) throw new Error(`${dir} from the marker is not a directory of yours; was the kept bb stopped?`);
  }
  const identity = dataDirIdentity(marker.dataDir, base);
  if (!(await portInUse(port))) throw new Error(`nothing listens on ${base}; was the kept bb stopped?`);
  await preflight(base);
  proxy = await startGuardProxy(port);
  const viaProxy = proxy.origin;
  const cliEnv = { ...isolated(home), BB_SERVER_URL: viaProxy, BB_CLI_ERROR_LOG: "0" };
  const cli = async (args: string[]): Promise<string> => {
    const result = await run(process.execPath, [join(marker.app, "dist", "bb.js"), ...args], cliEnv, 60_000);
    if (result.code !== 0) throw new Error(`bb ${args.slice(0, 3).join(" ")} failed (${result.code}): ${(result.stderr || result.stdout).trim().split("\n").slice(-3).join(" ")}`);
    return result.stdout;
  };
  const cliJson = async <T>(args: string[]): Promise<T> => JSON.parse(await cli([...args, "--json"])) as T;

  // Exactly the nonce demo project, nothing else: any other project is someone's work.
  const projects = await cliJson<unknown>(["project", "list"]);
  if (!Array.isArray(projects) || projects.length !== 1 || !holdsKeptProject(projects, marker)) {
    throw new Error(
      `${base} does not list exactly the marker's demo project ${marker.project.name} at ${marker.project.path}` +
        ` (${Array.isArray(projects) ? `${projects.length} project(s)` : "no project list"}): not the bb that npm run livecheck -- --keep left running`,
    );
  }
  const projectId = (projects[0] as { id?: unknown }).id;
  if (typeof projectId !== "string" || projectId === "") throw new Error("the demo project has no id");
  const machines = await cliJson<Array<{ id: string; name: string }>>(["machine", "list"]);
  if (!holdsHost(machines, identity.hostId)) throw new Error(`${base} does not run on the marker's data directory (its machines do not include that directory's host id)`);
  if (proxy.refused.length > 0) throw new Error(`the bb answered with redirects: ${proxy.refused.join("; ")}`);
  log(`${base} is the kept live check bb (nonce, demo project and data directory match)`);

  // 2. Prepare it.
  const apiKey = `sk-demo-${randomBytes(12).toString("hex")}`;
  gateway = await startDemoGateway(apiKey);
  needles = privateValues([
    hostname(),
    userInfo().username,
    homedir(),
    ...gitIdentity(),
    tmpdir(),
    "/tmp/",
    marker.work,
    new URL(gateway.baseUrl).host,
    new URL(viaProxy).host,
    apiKey,
  ]);
  for (const [index, machine] of machines.entries()) {
    const name = index === 0 ? MACHINE_NAME : `${MACHINE_NAME}-${index + 1}`;
    if (machine.name !== name) await cli(["machine", "rename", machine.id, name]);
  }
  // Only the demo project's threads.
  for (const thread of await cliJson<Array<{ id: string; projectId?: string | null }>>(["thread", "list", "--project", projectId])) {
    if (thread.projectId !== projectId) throw new Error(`bb listed thread ${thread.id} of another project for the demo project`);
    await cli(["thread", "archive", thread.id]);
  }
  for (const task of TASKS) await cli(["settings", "ai-services", "set", task, SERVICE_ID, "--plugin", PLUGIN_ID]);
  await cli(["plugin", "config", PLUGIN_ID, "set", "baseUrl", gateway.baseUrl]);
  await cli(["plugin", "config", PLUGIN_ID, "set", "apiKey", apiKey]);
  log("prepared: machine renamed, threads archived, AI Gateway for all three tasks, demo gateway");

  // 3. Chrome: isolated, and its only way out is the guard proxy.
  const wav = join(work, "dictation.wav");
  writeFileSync(wav, demoWav());
  const { guardedContext, launchGuardedBrowser } = await import("./repo-images/browser.js");
  const guard = proxy;
  browser = await launchGuardedBrowser({
    executablePath: values.chrome,
    env: isolated(home),
    proxy: guard,
    args: ["--use-fake-ui-for-media-stream", "--use-fake-device-for-media-stream", `--use-file-for-fake-audio-capture=${wav}`],
  });
  const newPage = async (scale = 1): Promise<{ context: BrowserContext; page: Page }> => {
    const { context, blocked: aborted } = await guardedContext(browser!, guard, { viewport: VIEWPORT, deviceScaleFactor: scale, microphone: true });
    context.on("close", () => aborted.forEach((origin) => blocked.add(origin)));
    return { context, page: await context.newPage() };
  };

  /** Goes through the first-run guide without importing anything, if bb shows it. */
  const finishGuide = async () => {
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
  };

  /** Settings → AI services with both tests answered by the demo gateway. */
  const openTestedAiServices = async (page: Page) => {
    await page.goto(`${base}/settings/ai-services`, { waitUntil: "domcontentloaded" });
    await page.locator('button:has-text("AI Gateway")').nth(TASKS.length - 1).waitFor({ timeout: 30_000 });
    for (const name of ["Test thread titles", "Test commit messages"]) await page.getByRole("button", { name, exact: true }).click({ timeout: 30_000 });
    for (const reply of [DEMO_REPLIES.title, DEMO_REPLIES.commit]) await page.getByText(`“${reply}” from AI Gateway`).waitFor({ timeout: 20_000 });
  };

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
    // The pointer stays on the open menu.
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
    // Hero at 2x; the social preview is made from this same frame.
    const { context, page } = await newPage(2);
    await openTestedAiServices(page);
    const hero = await shoot(page, join(values.docs, "hero.png"), { clip: HERO_CLIP });
    await context.close();
    await socialPreview(hero);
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

  if (proxy.refused.length > 0) throw new Error(`the bb answered with redirects (refused): ${proxy.refused.join("; ")}`);
  if (gateway.refused.length > 0) throw new Error(`the demo gateway refused requests: ${gateway.refused.join("; ")}`);
  for (const entry of proxy.blocked) blocked.add(entry.replace(/^\S+ /u, ""));
  if (blocked.size > 0) log(`Chrome was kept from reaching ${blocked.size} other destination(s): ${[...blocked].join(", ")}`);
  log(`demo gateway answered ${gateway.served.title} title, ${gateway.served.commit} commit and ${gateway.served.transcript} voice request(s)`);
}

/**
 * 1280×640 PNG: the icon, the plugin's name and the content part of the hero
 * frame (the PNG that passed the text preflight). Our own page, offline.
 * GitHub takes up to 1 MB.
 */
async function socialPreview(hero: Buffer): Promise<void> {
  const icon = readFileSync(join(ROOT, "assets", "icon.svg"), "utf8").replace(/stroke="currentColor"/u, 'stroke="#f4f6fa"').replace(/width="24" height="24" /u, "");
  // The frame's content part (right of the sidebar), 1152 px wide.
  const scale = 1152 / (HERO_CLIP.width - SIDEBAR_WIDTH);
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
  .frame {
    width: 1152px; height: ${Math.round(HERO_CLIP.height * scale)}px; overflow: hidden;
    border-radius: 12px; box-shadow: 0 12px 40px rgba(0, 0, 0, 0.45); background: #fff;
  }
  .frame img { display: block; width: ${Math.round(HERO_CLIP.width * scale)}px; margin-left: -${Math.round(SIDEBAR_WIDTH * scale)}px; }
</style></head><body>
  <header>
    ${icon}
    <div><h1>AI Gateway Services</h1><p>bb's voice input, thread titles and commit messages through your AI gateway</p></div>
  </header>
  <main><div class="frame"><img src="data:image/png;base64,${hero.toString("base64")}"></div></main>
</body></html>`;
  const context = await browser!.newContext({ viewport: { width: 1280, height: 640 }, deviceScaleFactor: 1, offline: true, serviceWorkers: "block" });
  await context.route("**/*", (route) => (route.request().url().startsWith("data:") ? route.continue() : route.abort("blockedbyclient")));
  const page = await context.newPage();
  await page.setContent(html, { waitUntil: "load" });
  const png = await page.screenshot();
  await context.close();
  if (png.length >= 1024 * 1024) throw new Error("the social preview is 1 MB or more; GitHub rejects it");
  const path = join(values.docs, "social-preview.png");
  writeFileSync(path, png);
  log(`${shown(path)} (${(png.length / 1024).toFixed(0)} KB)`);
}

let failed = false;
try {
  await main();
} catch (error) {
  failed = true;
  console.error(`[repo-images] ${error instanceof Error ? error.message : String(error)}`);
} finally {
  await cleanup();
}
process.exit(signalled ?? (failed ? 1 : 0));
