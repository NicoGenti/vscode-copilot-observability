/**
 * Recharts-compatible series builders over already-redacted requests.
 *
 * Every builder is a pure function of its input: no I/O, no clock reads and no
 * second data source. Series order is the trajectory order (ascending timestamp,
 * null timestamps last, ties broken by request id using code-unit comparison, so
 * the order does not depend on the host locale).
 *
 * Missing data is preserved as `null`, never filled with `0`: a request without
 * usage renders a hole in the line/stacked bar and Recharts can break the line
 * there (`connectNulls={false}` in the UI phase).
 */

import type { RedactedRequest } from "./types.ts";

/** Plain shape Recharts accepts; values are numbers, labels or explicit gaps. */
export type ChartPoint = { [key: string]: number | string | null };

/**
 * Deterministic trajectory order. `null` timestamps sort last; ties fall back to
 * the id so equal inputs always produce the same index assignment.
 */
export function orderRequestsForTrajectory(
  requests: readonly RedactedRequest[],
): RedactedRequest[] {
  return [...requests].sort((left, right) => {
    if (left.timestamp === null && right.timestamp === null) {
      return compareText(left.id, right.id);
    }
    if (left.timestamp === null) return 1;
    if (right.timestamp === null) return -1;
    if (left.timestamp !== right.timestamp) return left.timestamp - right.timestamp;
    return compareText(left.id, right.id);
  });
}

/**
 * Cumulative prompt tokens per request index.
 *
 * `promptTokens` is the counter carried by that request. `cumulativePromptTokens`
 * advances only on requests that reported the counter; a request without it
 * yields a `null` point (a gap) while the running sum keeps its last known
 * value, so a later usage-bearing request resumes the known cumulative total.
 */
export function buildContextGrowthSeries(
  requests: readonly RedactedRequest[],
): ChartPoint[] {
  let cumulative = 0;
  return orderRequestsForTrajectory(requests).map((request, position) => {
    const promptTokens = finiteOrNull(request.usage?.promptTokens);
    if (promptTokens !== null) cumulative += promptTokens;
    return {
      index: position + 1,
      modelId: request.modelId,
      promptTokens,
      cumulativePromptTokens: promptTokens === null ? null : cumulative,
    };
  });
}

/**
 * Per-request token distribution for a stacked bar chart.
 *
 * The keys mirror `TokenUsage` exactly (`promptTokens`, `outputTokens`,
 * `cachedTokens`, `reasoningTokens`). The storage model carries no cache-write
 * counter, so no such key is invented. A request without usage yields `null`
 * for every counter instead of a misleading zero.
 */
export function buildTokenDistributionSeries(
  requests: readonly RedactedRequest[],
): ChartPoint[] {
  return orderRequestsForTrajectory(requests).map((request, position) => {
    const usage = request.usage;
    return {
      index: position + 1,
      modelId: request.modelId,
      promptTokens: usage === null ? null : finiteOrNull(usage.promptTokens),
      outputTokens: usage === null ? null : finiteOrNull(usage.outputTokens),
      cachedTokens: usage === null ? null : finiteOrNull(usage.cachedTokens),
      reasoningTokens: usage === null ? null : finiteOrNull(usage.reasoningTokens),
    };
  });
}

function finiteOrNull(value: number | null | undefined): number | null {
  return typeof value === "number" && Number.isFinite(value) ? value : null;
}

function compareText(left: string, right: string): number {
  return left < right ? -1 : left > right ? 1 : 0;
}
