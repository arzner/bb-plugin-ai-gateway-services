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

/** Replaces every secret (keys, a live gateway's URL and host name) with a placeholder. */
export class Redactor {
  private readonly secrets: Array<[string, string]> = [];

  add(value: string | null | undefined, placeholder: string): void {
    if (value === null || value === undefined || value.length < 4) return;
    if (this.secrets.some(([secret]) => secret === value)) return;
    this.secrets.push([value, placeholder]);
    // Longest first, so a URL is replaced before the host name inside it.
    this.secrets.sort((a, b) => b[0].length - a[0].length);
  }

  redact(text: string): string {
    let out = text;
    for (const [secret, placeholder] of this.secrets) out = out.split(secret).join(placeholder);
    return out;
  }

  /** Names of the secrets found in `text`. */
  find(text: string): string[] {
    return this.secrets.filter(([secret]) => text.includes(secret)).map(([, placeholder]) => placeholder);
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
    `Plugin ${input.pluginVersion} installed from this checkout into a throwaway bb ${input.bbVersion} ` +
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
