// Checks, secret handling and the report of the live check.

import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";

import type { Gateway } from "./gateway.js";

/** BB's task budgets (AI_TASK_TIMEOUT_MS in bb 0.52.0). */
export const BUDGET_MS = { text: 8000, voice: 70000 } as const;
/** A task may use at most this share of its budget. */
export const BUDGET_SHARE = 0.8;

export type Area = "Setup" | "Credentials" | "CLI" | "Voice" | "Text" | "Resilience" | "Keys";

export interface Check {
  area: Area;
  name: string;
  /** How bb was made to run it, e.g. `bb voice transcribe`. */
  trigger: string;
  ok: boolean;
  details: string;
  /** Measured time and the budget it counts against. */
  ms?: number;
  budgetMs?: number;
  /** What `ms` measures. */
  measured?: string;
}

/** A check over budget fails even when everything else passed. */
export function overBudget(check: Pick<Check, "ms" | "budgetMs">): boolean {
  return check.ms !== undefined && check.budgetMs !== undefined && check.ms > check.budgetMs * BUDGET_SHARE;
}

/** Keys shorter than this cannot be found reliably (they could occur by chance); the live check refuses them. */
export const MIN_KEY_LENGTH = 8;

/**
 * The forms a secret takes in text bb or a tool may write: as is,
 * JSON-escaped, URL-encoded (`encodeURIComponent`, strict RFC 3986 that also
 * escapes `!'()*`) and form-encoded (`application/x-www-form-urlencoded`:
 * `+` for a space, `%7E` for `~`), with upper- and lower-case hex digits.
 */
export function secretForms(value: string): string[] {
  const component = encodeURIComponent(value);
  const strict = component.replace(/[!'()*]/gu, (char) => `%${char.charCodeAt(0).toString(16).toUpperCase()}`);
  const form = new URLSearchParams([["k", value]]).toString().slice(2);
  const lowerHex = (text: string) => text.replace(/%[0-9A-F]{2}/gu, (escape) => escape.toLowerCase());
  return [...new Set([value, JSON.stringify(value).slice(1, -1), component, strict, form].flatMap((form) => [form, lowerHex(form)]))];
}

/**
 * Finds and replaces secrets (keys, a live gateway's URL and host name) in
 * every form they may be written in. Keys must be at least
 * `MIN_KEY_LENGTH` characters: a shorter one is refused, never skipped.
 */
export class Redactor {
  /** [form, placeholder], longest first, so a URL is replaced before the host name inside it. */
  private forms: Array<[string, string]> = [];

  /** Add a key; throws when it is too short to be found reliably. */
  addKey(value: string, placeholder: string): void {
    if (value.length < MIN_KEY_LENGTH) {
      throw new Error(`${placeholder} has ${value.length} characters; the leak scan needs at least ${MIN_KEY_LENGTH} to find it reliably`);
    }
    this.add(value, placeholder);
  }

  /** Add a value that is redacted where found (a URL, a host name); returns false when it is too short to search for. */
  add(value: string, placeholder: string): boolean {
    if (value.length < 4) return false;
    for (const form of secretForms(value)) {
      if (!this.forms.some(([known]) => known === form)) this.forms.push([form, placeholder]);
    }
    this.forms.sort((a, b) => b[0].length - a[0].length);
    return true;
  }

  redact(text: string): string {
    let out = text;
    for (const [form, placeholder] of this.forms) out = out.split(form).join(placeholder);
    return out;
  }

  /** Names of the secrets found in `text`. */
  find(text: string): string[] {
    return [...new Set(this.forms.filter(([form]) => text.includes(form)).map(([, placeholder]) => placeholder))];
  }

  /** Names of the secrets found in raw bytes (a log, a database page, a binary file). */
  findInBytes(bytes: Buffer): string[] {
    return [...new Set(this.forms.filter(([form]) => bytes.includes(form, 0, "utf8")).map(([, placeholder]) => placeholder))];
  }
}

export interface ReportInput {
  mode: "mock" | "live";
  bbVersion: string;
  pluginVersion: string;
  checks: Check[];
  /** Things that could not be checked at all (a crash, a missing prerequisite). */
  problems: string[];
  /** Things worth knowing that did not fail a check. */
  notes: string[];
  gateway: Gateway | null;
  startedAt: number;
  options: { longVoice: boolean };
}

function formatMs(ms: number): string {
  return ms < 1000 ? `${ms.toFixed(0)} ms` : `${(ms / 1000).toFixed(1)} s`;
}

function cell(text: string): string {
  return text.replace(/\|/gu, "\\|").replace(/\r?\n/gu, " ");
}

function gatewaySummary(gateway: Gateway): Record<string, unknown> {
  const byKind: Record<string, Record<string, number>> = {};
  for (const request of gateway.requests) {
    const statuses = (byKind[request.kind] ??= {});
    const status = request.aborted ? "aborted" : String(request.status ?? "open");
    statuses[status] = (statuses[status] ?? 0) + 1;
  }
  return { requests: gateway.requests.length, byKind, maxOpenTranscriptions: gateway.maxOpen, problems: gateway.problems };
}

export function renderReport(input: ReportInput): { markdown: string; json: Record<string, unknown> } {
  const failed = input.checks.filter((check) => !check.ok);
  const passed = failed.length === 0 && input.problems.length === 0 && input.checks.length > 0;
  const gatewayLabel = input.mode === "mock" ? "mock gateway" : "live gateway";
  const lines = [
    `## Live check on bb ${input.bbVersion} (${gatewayLabel})`,
    "",
    `**${passed ? "Passed" : "Failed"}**: ${input.checks.length - failed.length} of ${input.checks.length} checks passed` +
      (input.problems.length > 0 ? `, ${input.problems.length} could not be checked` : "") +
      ` in ${formatMs(Date.now() - input.startedAt)}.`,
    "",
    `Plugin ${input.pluginVersion} installed into a throwaway bb ${input.bbVersion} the way a git install prepares it (\`git archive HEAD\`, \`npm install --omit=dev --omit=optional --ignore-scripts\`) ` +
      "(its own ports, data directory and HOME, no BB_* variables), with `ai-gateway` selected for voice, thread titles and commit messages " +
      "(`bb settings ai-services set`). " +
      (input.mode === "mock"
        ? "The gateway is a local OmniRoute mock: strict codex-stt form fields, 413 above 120 s, 503 above 2 transcriptions in flight, SSE on /v1/responses. "
        : `The gateway is the real one, reached through a local recording proxy; short calls${input.options.longVoice ? " and one 5-minute recording" : " only"}. `) +
      `Budgets: a task fails above ${BUDGET_SHARE * 100} % of BB's ${BUDGET_MS.text / 1000} s (text) or ${BUDGET_MS.voice / 1000} s (voice).`,
    "",
  ];
  if (input.problems.length > 0) {
    lines.push("### Not checked", "");
    for (const problem of input.problems) lines.push(`- ${problem}`);
    lines.push("");
  }
  lines.push("| Area | Check | Triggered by | Time | Result |", "|---|---|---|---|---|");
  for (const check of input.checks) {
    const time =
      check.ms === undefined
        ? ""
        : check.budgetMs === undefined
          ? formatMs(check.ms)
          : `${formatMs(check.ms)} (${((100 * check.ms) / check.budgetMs).toFixed(0)} % of ${check.budgetMs / 1000} s)`;
    lines.push(
      `| ${check.area} | **${cell(check.name)}**: ${cell(check.details)} | \`${cell(check.trigger)}\` | ${time} | ${check.ok ? "✅" : "❌"} |`,
    );
  }
  if (input.gateway !== null) {
    const summary = gatewaySummary(input.gateway);
    const byKind = summary.byKind as Record<string, Record<string, number>>;
    lines.push(
      "",
      `Gateway: ${input.gateway.requests.length} requests (` +
        Object.entries(byKind)
          .map(([kind, statuses]) => `${kind}: ${Object.entries(statuses).map(([status, count]) => `${count}× ${status}`).join(", ")}`)
          .join("; ") +
        `); at most ${input.gateway.maxOpen} transcription requests open at once.`,
    );
  }
  if (input.notes.length > 0) {
    lines.push("", "Notes:", "");
    for (const note of input.notes) lines.push(`- ${note}`);
  }
  const measured = [...new Set(input.checks.map((check) => check.measured).filter((value): value is string => value !== undefined))];
  if (measured.length > 0) lines.push("", `Times: ${measured.join("; ")}.`);
  const json = {
    passed,
    mode: input.mode,
    bbApp: input.bbVersion,
    plugin: input.pluginVersion,
    node: process.version,
    durationMs: Date.now() - input.startedAt,
    budgets: { ...BUDGET_MS, share: BUDGET_SHARE },
    problems: input.problems,
    notes: input.notes,
    checks: input.checks.map((check) => ({ ...check, overBudget: overBudget(check) })),
    gateway: input.gateway === null ? null : gatewaySummary(input.gateway),
  };
  return { markdown: lines.join("\n") + "\n", json };
}

export function writeReport(dir: string, markdown: string, json: Record<string, unknown>): void {
  mkdirSync(dir, { recursive: true });
  writeFileSync(join(dir, "report.md"), markdown);
  writeFileSync(join(dir, "report.json"), JSON.stringify(json, null, 1) + "\n");
}
