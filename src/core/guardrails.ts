/**
 * Advisory budget guardrails evaluated from one session's metrics.
 *
 * Guardrails are deliberately separate from recommendations: a recommendation
 * says what the data looks like, a guardrail says whether a user-configured
 * budget has been crossed. Nothing here can block, interrupt or prompt a
 * session; the evaluator is a pure function and the output is advisory only.
 *
 * Thresholds are injected by the caller (the settings UI in a later phase).
 * A hostile value — not a number, not finite, or negative — falls back to the
 * default for that budget, so a bad query parameter can neither disable a
 * budget nor make the evaluator throw.
 *
 * Comparison semantics (inclusive boundaries):
 * - `exceeded` when `value >= budget`;
 * - `warn` when `value >= budget * GUARDRAIL_WARN_RATIO` and below the budget;
 * - `ok` otherwise.
 * A budget of `0` is valid and means "any recorded value is exceeded".
 * A metric with no recorded data keeps `value: null` and state `ok`, so a
 * missing counter is never reported as a real zero.
 */

import type { SessionMetrics } from "./types.ts";

/** One budget per key; every value is a non-negative number. */
export interface GuardrailThresholds {
  /** Total recorded tokens (`SessionMetrics.tokenTotal`). */
  tokensTotal: number;
  /** Wall time between the first and last request, in minutes. */
  elapsedMinutes: number;
  /** Recorded requests in the session. */
  requestCount: number;
  /** p90 wait time across requests, in milliseconds. */
  waitP90: number;
}

export type GuardrailBudget = keyof GuardrailThresholds;
export type GuardrailState = "ok" | "warn" | "exceeded";

/** One evaluated budget. `value` is the observed metric, or `null` when absent. */
export interface GuardrailRow {
  budget: GuardrailBudget;
  value: number | null;
  state: GuardrailState;
  detail: string;
}

/** Warn starts at this share of the budget and stays below `exceeded`. */
export const GUARDRAIL_WARN_RATIO = 0.8;

/** Out-of-the-box budgets; the settings UI may override any of them. */
export const DEFAULT_GUARDRAILS: Readonly<GuardrailThresholds> = Object.freeze({
  tokensTotal: 2_000_000,
  elapsedMinutes: 60,
  requestCount: 200,
  waitP90: 30_000,
});

const LABELS: Readonly<Record<GuardrailBudget, string>> = Object.freeze({
  tokensTotal: "Total tokens",
  elapsedMinutes: "Elapsed time",
  requestCount: "Request count",
  waitP90: "p90 wait",
});

const UNITS: Readonly<Record<GuardrailBudget, string>> = Object.freeze({
  tokensTotal: "tokens",
  elapsedMinutes: "minutes",
  requestCount: "requests",
  waitP90: "ms",
});

/**
 * Primary entry point. Pure, deterministic and local; the default thresholds are
 * `DEFAULT_GUARDRAILS`.
 */
export function evaluateGuardrails(
  metrics: SessionMetrics,
  thresholds: Partial<GuardrailThresholds> = {},
): GuardrailRow[] {
  const limits: GuardrailThresholds = {
    tokensTotal: limitFor(thresholds.tokensTotal, DEFAULT_GUARDRAILS.tokensTotal),
    elapsedMinutes: limitFor(thresholds.elapsedMinutes, DEFAULT_GUARDRAILS.elapsedMinutes),
    requestCount: limitFor(thresholds.requestCount, DEFAULT_GUARDRAILS.requestCount),
    waitP90: limitFor(thresholds.waitP90, DEFAULT_GUARDRAILS.waitP90),
  };

  return [
    row("tokensTotal", finiteOrNull(metrics.tokenTotal), limits.tokensTotal),
    row("elapsedMinutes", elapsedMinutes(metrics), limits.elapsedMinutes),
    row("requestCount", finiteOrNull(metrics.requestCount), limits.requestCount),
    row("waitP90", finiteOrNull(metrics.timing.waitMs.p90Ms), limits.waitP90),
  ];
}

/** A finite, non-negative threshold; anything else falls back to the default. */
function limitFor(value: number | undefined, fallback: number): number {
  return typeof value === "number" && Number.isFinite(value) && value >= 0
    ? value
    : fallback;
}

function row(
  budget: GuardrailBudget,
  value: number | null,
  limit: number,
): GuardrailRow {
  const state = stateFor(value, limit);
  const label = LABELS[budget];
  const unit = UNITS[budget];
  const detail =
    value === null
      ? `${label}: no data recorded; budget ${formatLimit(limit, budget)} ${unit} not evaluated`
      : `${label}: ${formatValue(value, budget)} ${unit} of budget ${formatLimit(limit, budget)} ${unit} (${state})`;
  return { budget, value, state, detail };
}

function stateFor(value: number | null, limit: number): GuardrailState {
  if (value === null) return "ok";
  if (value >= limit) return "exceeded";
  if (value >= limit * GUARDRAIL_WARN_RATIO) return "warn";
  return "ok";
}

/** Wall time between the first and last request; `null` when unbounded. */
function elapsedMinutes(metrics: SessionMetrics): number | null {
  const first = finiteOrNull(metrics.firstRequestAt);
  const last = finiteOrNull(metrics.lastRequestAt);
  if (first === null || last === null) return null;
  return Math.max(0, last - first) / 60_000;
}

function formatValue(value: number, budget: GuardrailBudget): string {
  return budget === "elapsedMinutes" ? value.toFixed(1) : String(value);
}

function formatLimit(value: number, budget: GuardrailBudget): string {
  return budget === "elapsedMinutes" ? value.toFixed(1) : String(value);
}

function finiteOrNull(value: number | null | undefined): number | null {
  return typeof value === "number" && Number.isFinite(value) ? value : null;
}
