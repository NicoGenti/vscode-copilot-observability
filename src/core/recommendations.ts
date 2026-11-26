/**
 * Deterministic recommendations derived from one session's own metrics.
 *
 * The evaluator is a pure function of already-redacted data: no I/O, no clock
 * reads, no second compute site and no model or network call. Every row is
 * either a `fact` (a number that exists in the metrics) or a `hypothesis`
 * (an if-then suggestion resting on the fact immediately above it). Nothing is
 * ranked: rows follow the fixed rule order below, which is declaration order,
 * not importance.
 *
 * `evidence` always names the computed aggregate the row rests on. Labels,
 * details and evidence never embed a prompt, response, title or file content:
 * only model ids, counts, durations and token totals appear.
 */

import { orderRequestsForTrajectory } from "./charts.ts";
import { computeSessionMetrics } from "./metrics.ts";
import type { RedactedRequest, RedactedSession, SessionMetrics } from "./types.ts";

export type RecommendationKind = "fact" | "hypothesis";

export interface RecommendationRow {
  kind: RecommendationKind;
  /** Short fixed headline, sentence case. */
  label: string;
  /** Deterministic phrase plus counts; never payload text. */
  detail: string;
  /** The computed aggregate the row rests on, with its measured values. */
  evidence: string;
}

/** Wait tail must be at least this many times the median to be named. */
export const WAIT_TAIL_RATIO = 3;
/** Absolute floor so a small session does not produce a noise row. */
export const WAIT_TAIL_MIN_MS = 1_000;
/** Samples required before a wait tail is meaningful. */
export const WAIT_TAIL_MIN_SAMPLES = 4;
/** Share of requests on one model that counts as concentration. */
export const MODEL_CONCENTRATION_SHARE = 0.8;
/** Requests required before concentration is meaningful. */
export const MODEL_CONCENTRATION_MIN_REQUESTS = 4;
/** Largest request must be at least this many times the median to be an outlier. */
export const TOKEN_OUTLIER_RATIO = 5;
/** Usage-bearing requests required before an outlier is meaningful. */
export const TOKEN_OUTLIER_MIN_SAMPLES = 4;
/** Prompt context must at least double to count as growth. */
export const CONTEXT_GROWTH_FACTOR = 2;
/** Absolute prompt-token increase required before growth is named. */
export const CONTEXT_GROWTH_MIN_DELTA = 10_000;

/**
 * Primary entry point. Returns `[]` when no rule triggers and never throws on a
 * session with zero requests, zero usage or zero diagnostics.
 */
export function evaluateRecommendations(
  session: RedactedSession,
  requests: readonly RedactedRequest[],
): RecommendationRow[] {
  const own = requests.filter((request) => request.sessionId === session.id);
  const metrics = computeSessionMetrics(session, own);
  const rows: RecommendationRow[] = [
    ...waitTailRows(metrics),
    ...modelConcentrationRows(metrics),
    ...tokenOutlierRows(own),
    ...contextGrowthRows(own),
    ...unappliedPatchRows(session),
    ...zeroUsageRows(metrics),
  ];
  return rows;
}

function waitTailRows(metrics: SessionMetrics): RecommendationRow[] {
  const wait = metrics.timing.waitMs;
  if (
    wait.count < WAIT_TAIL_MIN_SAMPLES ||
    wait.medianMs === null ||
    wait.p90Ms === null ||
    !(wait.medianMs > 0) ||
    !(wait.p90Ms >= WAIT_TAIL_MIN_MS) ||
    !(wait.p90Ms >= wait.medianMs * WAIT_TAIL_RATIO)
  ) {
    return [];
  }

  const evidence = `wait p90 ${wait.p90Ms} ms vs median ${wait.medianMs} ms across ${wait.count} sample(s)`;
  return pair(
    "High tail wait",
    `The slowest 10% of requests waited ${wait.p90Ms} ms while the median request waited ${wait.medianMs} ms.`,
    evidence,
    "Investigate the slow tail",
    "Check whether the slowest requests share a model or a single step; the tail, not the median, dominates the user-visible delay.",
    evidence,
  );
}

function modelConcentrationRows(metrics: SessionMetrics): RecommendationRow[] {
  if (
    metrics.models.length < 2 ||
    metrics.requestCount < MODEL_CONCENTRATION_MIN_REQUESTS
  ) {
    return [];
  }
  const top = metrics.models[0];
  if (top === undefined) return [];
  const share = top.requestCount / metrics.requestCount;
  if (!(share >= MODEL_CONCENTRATION_SHARE)) return [];

  const percent = Math.round(share * 100);
  const evidence = `${top.requestCount} of ${metrics.requestCount} requests (${percent}%) used ${top.modelId}`;
  return pair(
    "Requests concentrated on one model",
    `${top.requestCount} of ${metrics.requestCount} requests (${percent}%) used ${top.modelId}.`,
    evidence,
    "Confirm the model choice",
    "If the workload did not require that model for every request, routing part of it elsewhere may reduce cost or wait.",
    evidence,
  );
}

function tokenOutlierRows(requests: readonly RedactedRequest[]): RecommendationRow[] {
  const samples: Array<{ index: number; tokens: number }> = [];
  orderRequestsForTrajectory(requests).forEach((request, position) => {
    const tokens = requestTokenTotal(request);
    if (tokens !== null) samples.push({ index: position + 1, tokens });
  });
  if (samples.length < TOKEN_OUTLIER_MIN_SAMPLES) return [];

  const values = samples.map((sample) => sample.tokens).sort((left, right) => left - right);
  const median = medianOfSorted(values);
  if (!(median > 0)) return [];

  let largest = samples[0];
  if (largest === undefined) return [];
  for (const sample of samples) {
    if (sample.tokens > largest.tokens) largest = sample;
  }
  if (!(largest.tokens >= median * TOKEN_OUTLIER_RATIO)) return [];

  const evidence = `largest request #${largest.index} used ${largest.tokens} tokens vs median ${median} across ${samples.length} usage-bearing request(s)`;
  return pair(
    "Token outlier request",
    `Request #${largest.index} used about ${Math.round(largest.tokens / median)}x the median request (${largest.tokens} vs ${median} tokens).`,
    evidence,
    "Inspect the largest request",
    "A single request far above the median may dominate token budget; check whether its inputs or context can be reduced.",
    evidence,
  );
}

function contextGrowthRows(requests: readonly RedactedRequest[]): RecommendationRow[] {
  const samples: Array<{ index: number; promptTokens: number }> = [];
  orderRequestsForTrajectory(requests).forEach((request, position) => {
    const promptTokens = finiteOrNull(request.usage?.promptTokens);
    if (promptTokens !== null) samples.push({ index: position + 1, promptTokens });
  });
  if (samples.length < 2) return [];

  const first = samples[0];
  const last = samples[samples.length - 1];
  if (first === undefined || last === undefined) return [];

  const delta = last.promptTokens - first.promptTokens;
  if (!(delta >= CONTEXT_GROWTH_MIN_DELTA)) return [];
  if (first.promptTokens > 0 && !(last.promptTokens >= first.promptTokens * CONTEXT_GROWTH_FACTOR)) {
    return [];
  }

  const evidence = `prompt tokens ${first.promptTokens} → ${last.promptTokens} across ${samples.length} usage-bearing request(s)`;
  return pair(
    "Prompt context growth",
    `Prompt tokens rose from ${first.promptTokens} at request #${first.index} to ${last.promptTokens} at request #${last.index}.`,
    evidence,
    "Consider trimming or summarizing context",
    "Repeated growth on this run may be reduceable by trimming or summarizing earlier context before the next prompt.",
    evidence,
  );
}

function unappliedPatchRows(session: RedactedSession): RecommendationRow[] {
  const unapplied = session.diagnostics.filter(
    (diagnostic) => diagnostic.code === "oplog-patch-unapplied",
  );
  if (unapplied.length === 0) return [];

  const files = new Set(unapplied.map((diagnostic) => diagnostic.file));
  const evidence = `${unapplied.length} oplog-patch-unapplied diagnostic(s) across ${files.size} file(s)`;
  return pair(
    "Unapplied op-log patches",
    `${unapplied.length} op-log patch line(s) could not be applied, so reconstructed request data may be partial.`,
    evidence,
    "Treat reconstructed fields as incomplete",
    "Missing reconstructed usage or wait values should be read as unknown, not as zero, until a clean re-scan is available.",
    evidence,
  );
}

function zeroUsageRows(metrics: SessionMetrics): RecommendationRow[] {
  if (metrics.requestCount === 0 || metrics.tokenTotal !== null) return [];

  const evidence = `${metrics.requestCount} request(s) with no usage data; tokenTotal is null`;
  return pair(
    "No token usage recorded",
    "No request in this session reported token counters.",
    evidence,
    "Keep token totals unknown",
    "Token budgets and cost cannot be evaluated for this session; treat its token total as unknown rather than zero.",
    evidence,
  );
}

function pair(
  factLabel: string,
  factDetail: string,
  factEvidence: string,
  hypothesisLabel: string,
  hypothesisDetail: string,
  hypothesisEvidence: string,
): RecommendationRow[] {
  return [
    { kind: "fact", label: factLabel, detail: factDetail, evidence: factEvidence },
    {
      kind: "hypothesis",
      label: hypothesisLabel,
      detail: hypothesisDetail,
      evidence: hypothesisEvidence,
    },
  ];
}

function requestTokenTotal(request: RedactedRequest): number | null {
  const usage = request.usage;
  if (usage === null) return null;
  if (usage.totalTokens !== null) return finiteOrNull(usage.totalTokens);
  if (usage.promptTokens === null && usage.outputTokens === null) return null;
  const prompt = finiteOrNull(usage.promptTokens) ?? 0;
  const output = finiteOrNull(usage.outputTokens) ?? 0;
  return prompt + output;
}

function medianOfSorted(samples: readonly number[]): number {
  const middle = Math.floor(samples.length / 2);
  if (samples.length % 2 === 0) {
    return ((samples[middle - 1] ?? 0) + (samples[middle] ?? 0)) / 2;
  }
  return samples[middle] ?? 0;
}

function finiteOrNull(value: number | null | undefined): number | null {
  return typeof value === "number" && Number.isFinite(value) ? value : null;
}
