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

import type { RedactedRequest, SessionTokenSeriesPoint, TokenUsage } from "./apiTypes.ts";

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
 * One point of the context-usage "Added over time" strip (card 018).
 *
 * `promptTokens` is split into `cachedTokens` and `freshTokens`; a request
 * without usage keeps every counter `null` (a gap, never zero-filled).
 */
export interface ContextAddedPoint {
  /** 1-based position in trajectory order. */
  index: number;
  modelId: string;
  promptTokens: number | null;
  cachedTokens: number | null;
  /** `max(0, promptTokens - cachedTokens)` when prompt is recorded, else `null`. */
  freshTokens: number | null;
}

/**
 * Session-level context-usage summary derived from the per-request usage rows
 * (card 018). Every counter stays `null` when no request reported it; sums are
 * never zero-filled.
 */
export interface ContextUsageSummary {
  /** Number of requests carrying a usage object (matches `hasUsage`). */
  requestCountWithUsage: number;
  peakPromptTokens: number | null;
  /** 1-based trajectory index of the peak prompt request, or `null`. */
  peakIndex: number | null;
  firstPromptTokens: number | null;
  firstIndex: number | null;
  lastPromptTokens: number | null;
  lastIndex: number | null;
  promptTokens: number | null;
  /** `null` only when no usage-bearing request reported a cached counter. */
  cachedPromptTokens: number | null;
  /** `max(0, promptTokens - cachedPromptTokens)`, floored at zero, or `null`. */
  freshPromptTokens: number | null;
  /** Same guard as the Overview `cacheHitRatio`: `null` at zero/absent prompt. */
  cacheHitRatio: number | null;
  outputTokens: number | null;
  reasoningTokens: number | null;
  totalTokens: number | null;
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
 * Per-request cached-vs-fresh prompt series for the context-usage strip.
 *
 * Rows follow trajectory order; a request whose `usage` is absent stays `null`
 * across every counter (a gap, index preserved), never zero-filled.
 */
export function buildContextAddedSeries(
  requests: readonly RedactedRequest[],
): ContextAddedPoint[] {
  return orderRequestsForTrajectory(requests).map((request, position) => {
    const usage = request.usage;
    if (usage === null) {
      return {
        index: position + 1,
        modelId: request.modelId,
        promptTokens: null,
        cachedTokens: null,
        freshTokens: null,
      };
    }
    const promptTokens = finiteOrNull(usage.promptTokens);
    const cachedTokens = finiteOrNull(usage.cachedTokens);
    return {
      index: position + 1,
      modelId: request.modelId,
      promptTokens,
      cachedTokens,
      freshTokens:
        promptTokens === null ? null : Math.max(0, promptTokens - (cachedTokens ?? 0)),
    };
  });
}

/**
 * Session-level context-usage summary over the request rows.
 *
 * Returns `null` when no request carries usage at all. Peak/first/last locate
 * the recorded prompt counters in trajectory order (a gap is skipped, its index
 * preserved); `cachedPromptTokens` stays `null` until a request reports it, and
 * `freshPromptTokens` is floored at zero so an anomalous `cached > prompt` row
 * shows zero fresh tokens instead of a negative.
 */
export function buildContextUsageSummary(
  requests: readonly RedactedRequest[],
): ContextUsageSummary | null {
  if (!hasUsage(requests)) return null;

  let requestCountWithUsage = 0;
  let peakPromptTokens: number | null = null;
  let peakIndex: number | null = null;
  let firstPromptTokens: number | null = null;
  let firstIndex: number | null = null;
  let lastPromptTokens: number | null = null;
  let lastIndex: number | null = null;

  const promptValues: (number | null)[] = [];
  const cachedValues: (number | null)[] = [];
  const outputValues: (number | null)[] = [];
  const reasoningValues: (number | null)[] = [];
  const totalValues: (number | null)[] = [];

  orderRequestsForTrajectory(requests).forEach((request, position) => {
    const usage = request.usage;
    if (usage === null) return;
    requestCountWithUsage += 1;
    const index = position + 1;
    const promptTokens = finiteOrNull(usage.promptTokens);
    if (promptTokens !== null) {
      if (peakPromptTokens === null || promptTokens > peakPromptTokens) {
        peakPromptTokens = promptTokens;
        peakIndex = index;
      }
      if (firstPromptTokens === null) {
        firstPromptTokens = promptTokens;
        firstIndex = index;
      }
      lastPromptTokens = promptTokens;
      lastIndex = index;
    }
    promptValues.push(promptTokens);
    cachedValues.push(finiteOrNull(usage.cachedTokens));
    outputValues.push(finiteOrNull(usage.outputTokens));
    reasoningValues.push(finiteOrNull(usage.reasoningTokens));
    totalValues.push(contextRequestTotal(usage));
  });

  const promptTokens = sumReported(promptValues);
  const cachedPromptTokens = sumReported(cachedValues);
  const freshPromptTokens =
    promptTokens === null ? null : Math.max(0, promptTokens - (cachedPromptTokens ?? 0));

  return {
    requestCountWithUsage,
    peakPromptTokens,
    peakIndex,
    firstPromptTokens,
    firstIndex,
    lastPromptTokens,
    lastIndex,
    promptTokens,
    cachedPromptTokens,
    freshPromptTokens,
    cacheHitRatio: contextCacheRatio(promptTokens, cachedPromptTokens),
    outputTokens: sumReported(outputValues),
    reasoningTokens: sumReported(reasoningValues),
    totalTokens: sumReported(totalValues),
  };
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

/** Sum recorded counters; a counter no row reported stays `null`. */
function sumReported(values: readonly (number | null)[]): number | null {
  let total = 0;
  let seen = false;
  for (const value of values) {
    if (value === null) continue;
    total += value;
    seen = true;
  }
  return seen ? total : null;
}

/** Mirror of `requestTokenTotal`: authoritative total, else prompt + output. */
function contextRequestTotal(usage: TokenUsage): number | null {
  const total = finiteOrNull(usage.totalTokens);
  if (total !== null) return total;
  const prompt = finiteOrNull(usage.promptTokens);
  const output = finiteOrNull(usage.outputTokens);
  return prompt !== null && output !== null ? prompt + output : null;
}

/** Same guard as `cacheHitRatio()` in `overview.ts`. */
function contextCacheRatio(
  promptTokens: number | null,
  cachedTokens: number | null,
): number | null {
  if (promptTokens === null || !Number.isFinite(promptTokens) || promptTokens <= 0) {
    return null;
  }
  const cached = cachedTokens ?? 0;
  if (!Number.isFinite(cached)) return null;
  return cached / promptTokens;
}

function compareText(left: string, right: string): number {
  return left < right ? -1 : left > right ? 1 : 0;
}
