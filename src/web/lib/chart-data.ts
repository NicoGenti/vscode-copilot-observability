/**
 * Web-side chart projection for one session's redacted requests.
 *
 * Boundary (DR-13): `src/web` may not import `src/core`, so the two series
 * builders below deliberately duplicate the pure semantics of
 * `src/core/charts.ts` (`orderRequestsForTrajectory`,
 * `buildContextGrowthSeries`, `buildTokenDistributionSeries`). Phase 7 review
 * notes this duplication; the rules are kept identical on purpose:
 *
 * - trajectory order is ascending timestamp, `null` timestamps last, ties
 *   broken by request id using code-unit comparison (locale-independent);
 * - missing data is preserved as `null`, never zero-filled, so Recharts draws a
 *   gap (`connectNulls={false}` on the line chart);
 * - the stacked-bar keys are exactly the `TokenUsage` counters
 *   (`promptTokens`, `outputTokens`, `cachedTokens`, `reasoningTokens`). No
 *   cache-write key is invented: the storage model has no such counter.
 *
 * Every builder is a pure function of its input: no I/O, no clock reads, no
 * second data source. Data is projected from the single
 * `GET /api/sessions/:id` payload, so the charts never issue their own fetch.
 */

import type { RedactedRequest, SessionTokenSeriesPoint } from "./apiTypes.ts";

/** Plain shape Recharts accepts; values are numbers, labels or explicit gaps. */
export type ChartPoint = { [key: string]: number | string | null };

/** One point of the context-growth line: cumulative prompt tokens. */
export interface ContextGrowthPoint {
  /** 1-based position in trajectory order. */
  index: number;
  modelId: string;
  /** Prompt counter carried by this request, or `null` when absent. */
  promptTokens: number | null;
  /** Running prompt total, or `null` at a gap (the running value is kept). */
  cumulativePromptTokens: number | null;
}

/** One point of the stacked token-distribution bar, keys mirror `TokenUsage`. */
export interface TokenDistributionPoint {
  index: number;
  modelId: string;
  promptTokens: number | null;
  outputTokens: number | null;
  cachedTokens: number | null;
  reasoningTokens: number | null;
}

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
): ContextGrowthPoint[] {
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
 * The keys mirror `TokenUsage` exactly; a request without usage yields `null`
 * for every counter instead of a misleading zero.
 */
export function buildTokenDistributionSeries(
  requests: readonly RedactedRequest[],
): TokenDistributionPoint[] {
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

/** True when at least one request carries a usage object (matches `hasTokenUsage`). */
export function hasUsage(requests: readonly RedactedRequest[]): boolean {
  return requests.some((request) => request.usage !== null);
}

/** True when the context line has at least one non-gap point. */
export function hasContextPoints(points: readonly ContextGrowthPoint[]): boolean {
  return points.some((point) => point.cumulativePromptTokens !== null);
}

/** True when the stacked bar has at least one recorded counter. */
export function hasDistributionPoints(points: readonly TokenDistributionPoint[]): boolean {
  return points.some(
    (point) =>
      point.promptTokens !== null ||
      point.outputTokens !== null ||
      point.cachedTokens !== null ||
      point.reasoningTokens !== null,
  );
}

/* ------------------------------------------- overview per-session series */

/**
 * One point of the Overview "Token per sessione" chart (card 004 R3).
 *
 * `index` is the 1-based x position: many sessions can share a calendar day, so
 * a unique index — not the date — keys the axis. `label` is the short MM-DD axis
 * tick (consistent with "Requests per day"); `startedLabel` carries the full UTC
 * start for the tooltip, which also disambiguates a year-spanning series.
 */
export interface SessionTokenChartPoint {
  /** 1-based position after sorting, used as the categorical x key. */
  index: number;
  sessionId: string;
  /** MM-DD axis tick, or an em dash when the session has no start timestamp. */
  label: string;
  /** Tooltip label: full UTC start, or "start date n/a". */
  startedLabel: string;
  startedAt: number | null;
  /** Per-session token total, or `null` when no usage was recorded (a gap). */
  tokenTotal: number | null;
  requestCount: number;
}

function startMs(point: SessionTokenSeriesPoint): number | null {
  return typeof point.startedAt === "number" && Number.isFinite(point.startedAt)
    ? point.startedAt
    : null;
}

function shortStartLabel(startedAt: number): string {
  return new Date(startedAt).toISOString().slice(5, 10);
}

function fullStartLabel(startedAt: number): string {
  return `${new Date(startedAt).toISOString().slice(0, 16).replace("T", " ")} UTC`;
}

/**
 * Project the bounded `/api/metrics` `sessions` series onto the chart.
 *
 * Order is ascending start, sessions without a start LAST (they cannot be
 * time-ordered), ties broken by session id so equal inputs always produce the
 * same index. A `null` token total is preserved as `null` — never zero-filled —
 * so a Recharts line with `connectNulls={false}` draws a gap and the tooltip can
 * say "no usage". Non-finite values are treated as missing (DR-11 tolerance).
 */
export function buildSessionTokenSeries(
  sessions: readonly SessionTokenSeriesPoint[],
): SessionTokenChartPoint[] {
  const sorted = sessions
    .map((point) => ({ point, startedAt: startMs(point) }))
    .sort((left, right) => {
      if (left.startedAt === null && right.startedAt === null) {
        return compareText(left.point.sessionId, right.point.sessionId);
      }
      if (left.startedAt === null) return 1;
      if (right.startedAt === null) return -1;
      if (left.startedAt !== right.startedAt) return left.startedAt - right.startedAt;
      return compareText(left.point.sessionId, right.point.sessionId);
    });

  return sorted.map(({ point, startedAt }, position) => ({
    index: position + 1,
    sessionId: point.sessionId,
    label: startedAt === null ? "—" : shortStartLabel(startedAt),
    startedLabel: startedAt === null ? "start date n/a" : fullStartLabel(startedAt),
    startedAt,
    tokenTotal: finiteOrNull(point.tokenTotal),
    requestCount:
      typeof point.requestCount === "number" && Number.isFinite(point.requestCount)
        ? point.requestCount
        : 0,
  }));
}

function finiteOrNull(value: number | null | undefined): number | null {
  return typeof value === "number" && Number.isFinite(value) ? value : null;
}

function compareText(left: string, right: string): number {
  return left < right ? -1 : left > right ? 1 : 0;
}
