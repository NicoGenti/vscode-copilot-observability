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

import type {
  RedactedRequest,
  RedactedSession,
  SessionMetrics,
  SessionTokenSeriesPoint,
  TokenUsage,
} from "./apiTypes.ts";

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
  /**
   * `modelLimits.maxInputTokens` of the SAME peak request (card 019), or `null`
   * when that request reported no finite positive input limit. Computed in the
   * peak scan so the ring never re-derives the peak identity.
   */
  peakContextLimit: number | null;
  firstPromptTokens: number | null;
  firstIndex: number | null;
  lastPromptTokens: number | null;
  lastIndex: number | null;
  promptTokens: number | null;
  /** `null` only when no usage-bearing request reported a cached counter. */
  cachedPromptTokens: number | null;
  /**
   * Sum of per-request `max(0, promptTokens - (cachedTokens ?? 0))`, floored
   * per request so the three cards reconcile (`cached + fresh = prompt` on
   * non-anomalous rows), or `null` when no request recorded a prompt.
   */
  freshPromptTokens: number | null;
  /** Builder diagnostic only — the UI ratio comes from sessionCacheRatio(metrics.usage). */
  cacheHitRatio: number | null;
  outputTokens: number | null;
  reasoningTokens: number | null;
  totalTokens: number | null;
}

/**
 * One row of the per-model / per-agent context split (card 018 Phase 2).
 *
 * `requestCount` counts every request in the group; `requestsWithUsage` counts
 * the usage-bearing ones. Every token counter sums only reported values and
 * stays `null` when no request in the group reported it.
 */
export interface ContextSplitRow {
  /** Raw model id (`"unknown"` for an empty id) or agent id (`null` = no agent). */
  key: string | null;
  requestCount: number;
  requestsWithUsage: number;
  promptTokens: number | null;
  cachedTokens: number | null;
  outputTokens: number | null;
  totalTokens: number | null;
}

/** A model split row always carries a string key (`"unknown"` fallback). */
export interface ContextModelSplitRow extends ContextSplitRow {
  key: string;
}

/** An agent split row carries `null` for the single `(no agent)` group. */
export interface ContextAgentSplitRow extends ContextSplitRow {
  key: string | null;
}

/** Per-model and per-agent context splits over the request rows. */
export interface ContextSplits {
  models: ContextModelSplitRow[];
  agents: ContextAgentSplitRow[];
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
 * `freshPromptTokens` sums the per-request `max(0, prompt - cached)` values so
 * an anomalous `cached > prompt` row contributes zero fresh tokens (never a
 * negative) without hiding another row's fresh prompt.
 */
export function buildContextUsageSummary(
  requests: readonly RedactedRequest[],
): ContextUsageSummary | null {
  if (!hasUsage(requests)) return null;

  let requestCountWithUsage = 0;
  let peakPromptTokens: number | null = null;
  let peakIndex: number | null = null;
  let peakContextLimit: number | null = null;
  let firstPromptTokens: number | null = null;
  let firstIndex: number | null = null;
  let lastPromptTokens: number | null = null;
  let lastIndex: number | null = null;

  const promptValues: (number | null)[] = [];
  const cachedValues: (number | null)[] = [];
  const freshValues: (number | null)[] = [];
  const outputValues: (number | null)[] = [];
  const reasoningValues: (number | null)[] = [];
  const totalValues: (number | null)[] = [];

  orderRequestsForTrajectory(requests).forEach((request, position) => {
    const usage = request.usage;
    if (usage === null) return;
    requestCountWithUsage += 1;
    const index = position + 1;
    const promptTokens = finiteOrNull(usage.promptTokens);
    const cachedTokens = finiteOrNull(usage.cachedTokens);
    if (promptTokens !== null) {
      if (peakPromptTokens === null || promptTokens > peakPromptTokens) {
        peakPromptTokens = promptTokens;
        peakIndex = index;
        peakContextLimit = requestInputLimit(request);
      }
      if (firstPromptTokens === null) {
        firstPromptTokens = promptTokens;
        firstIndex = index;
      }
      lastPromptTokens = promptTokens;
      lastIndex = index;
    }
    promptValues.push(promptTokens);
    cachedValues.push(cachedTokens);
    freshValues.push(
      promptTokens === null ? null : Math.max(0, promptTokens - (cachedTokens ?? 0)),
    );
    outputValues.push(finiteOrNull(usage.outputTokens));
    reasoningValues.push(finiteOrNull(usage.reasoningTokens));
    totalValues.push(contextRequestTotal(usage));
  });

  const promptTokens = sumReported(promptValues);
  const cachedPromptTokens = sumReported(cachedValues);
  const freshPromptTokens = sumReported(freshValues);

  return {
    requestCountWithUsage,
    peakPromptTokens,
    peakIndex,
    peakContextLimit,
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
 * Group requests into per-model and per-agent context splits.
 *
 * Grouping uses raw `modelId` keys with an empty id mapped to `"unknown"`,
 * rows sorted by code-unit key order, and rows whose counters are all `null`
 * dropped. Agents use the structural
 * `agentId`; requests without one form a single `null`-key `(no agent)` row,
 * emitted only when a usage-bearing request lacks it. A counter no request in
 * the group reported stays `null`.
 */
export function buildContextSplits(requests: readonly RedactedRequest[]): ContextSplits {
  const models = buildSplitRows(requests, (request): string =>
    request.modelId.length === 0 ? "unknown" : request.modelId,
  );
  const agents = buildSplitRows(requests, (request): string | null => request.agentId ?? null);
  return { models, agents };
}

function buildSplitRows<K extends string | null>(
  requests: readonly RedactedRequest[],
  keyFor: (request: RedactedRequest) => K,
): Array<Omit<ContextSplitRow, "key"> & { key: K }> {
  const groups = new Map<K, RedactedRequest[]>();
  for (const request of requests) {
    const key = keyFor(request);
    const existing = groups.get(key);
    if (existing === undefined) {
      groups.set(key, [request]);
    } else {
      existing.push(request);
    }
  }

  const rows: Array<Omit<ContextSplitRow, "key"> & { key: K }> = [];
  for (const [key, group] of groups) {
    const usages = group
      .map((request) => request.usage)
      .filter((usage): usage is TokenUsage => usage !== null);
    if (key === null && usages.length === 0) continue;
    const promptTokens = sumReported(usages.map((usage) => finiteOrNull(usage.promptTokens)));
    const cachedTokens = sumReported(usages.map((usage) => finiteOrNull(usage.cachedTokens)));
    const outputTokens = sumReported(usages.map((usage) => finiteOrNull(usage.outputTokens)));
    const totalTokens = sumReported(usages.map((usage) => contextRequestTotal(usage)));
    if (
      promptTokens === null &&
      cachedTokens === null &&
      outputTokens === null &&
      totalTokens === null
    ) {
      continue;
    }
    rows.push({
      key,
      requestCount: group.length,
      requestsWithUsage: usages.length,
      promptTokens,
      cachedTokens,
      outputTokens,
      totalTokens,
    });
  }

  rows.sort((left, right) => {
    if (left.key === null && right.key === null) return 0;
    if (left.key === null) return 1;
    if (right.key === null) return -1;
    return compareText(left.key, right.key);
  });
  return rows;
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

/* ------------------------------------------- context ring (card 019 P1) */

/** Exact honest fallback reason when no input limit is derivable. */
export const NO_CONTEXT_LIMIT_REASON = "No context limit was recorded for this session.";

/** Ring projection for the largest prompt against its request's input limit. */
export interface ContextRing {
  /** `peakPromptTokens / maxInputTokens` of the peak request, or `null`. */
  percent: number | null;
  /** The peak request's `maxInputTokens` (never the window), or `null`. */
  limit: number | null;
  /** True when the real ratio exceeds 100% (text is never clamped). */
  overLimit: boolean;
  /** Honest fallback reason, or `null` when the percentage is derivable. */
  reason: string | null;
}

/**
 * `modelLimits.maxInputTokens` of the request carrying the largest recorded
 * prompt (first occurrence on ties, trajectory order). `maxContextWindowTokens`
 * is NEVER used: it is input + output, not the input-context denominator.
 */
export function contextLimitForPeak(requests: readonly RedactedRequest[]): number | null {
  let peakPrompt: number | null = null;
  let peakLimit: number | null = null;
  for (const request of orderRequestsForTrajectory(requests)) {
    const usage = request.usage;
    if (usage === null) continue;
    const prompt = finiteOrNull(usage.promptTokens);
    if (prompt === null) continue;
    if (peakPrompt === null || prompt > peakPrompt) {
      peakPrompt = prompt;
      peakLimit = requestInputLimit(request);
    }
  }
  return peakLimit;
}

/** Finite-positive `maxInputTokens` of one request, or `null` (card 019). */
function requestInputLimit(request: RedactedRequest): number | null {
  const limit = finiteOrNull(request.modelLimits?.maxInputTokens);
  return limit !== null && limit > 0 ? limit : null;
}

/**
 * Ring percentage: `peakPromptTokens ÷ limit`.
 *
 * Card 019 Phase 3: the CLI-native `session.contextTokenLimit` (when supplied
 * and finite positive) is preferred over the per-request
 * `summary.peakContextLimit`; `maxContextWindowTokens` is never used.
 * No limit ⇒ `{ percent: null, limit: null, reason: NO_CONTEXT_LIMIT_REASON }`.
 * The percentage is the real ratio (unclamped); the component clamps the fill.
 * `_requests` stays in the signature for API compatibility; it is never
 * re-scanned here.
 */
export function buildContextRing(
  summary: ContextUsageSummary | null,
  _requests: readonly RedactedRequest[],
  sessionContextTokenLimit: number | null = null,
): ContextRing {
  if (summary === null || summary.peakPromptTokens === null) {
    return { percent: null, limit: null, overLimit: false, reason: NO_CONTEXT_LIMIT_REASON };
  }
  const sessionLimit = finiteOrNull(sessionContextTokenLimit);
  const limit =
    sessionLimit !== null && sessionLimit > 0 ? sessionLimit : summary.peakContextLimit;
  if (limit === null) {
    return { percent: null, limit: null, overLimit: false, reason: NO_CONTEXT_LIMIT_REASON };
  }
  const percent = summary.peakPromptTokens / limit;
  if (!Number.isFinite(percent)) {
    return { percent: null, limit: null, overLimit: false, reason: NO_CONTEXT_LIMIT_REASON };
  }
  return { percent, limit, overLimit: percent > 1, reason: null };
}

/**
 * Whole-percent text with round-half-down at ties (12.5% → "12%", 12.6% → "13%").
 * Over-100% ratios keep their real rounded value (never clamped).
 */
export function formatContextRingPercent(percent: number): string {
  if (!Number.isFinite(percent)) return "—";
  const scaled = percent * 100;
  const rounded = Math.floor(scaled + 0.5 - 1e-9);
  return `${rounded}%`;
}

/* ------------------------------------------- session subagents (card 019 P2) */

/** Max subagent rows rendered by the panel (largest-N cap, card 019 Phase 2). */
export const SUBAGENT_ROW_CAP = 12;

/** One ranked child-session row in the Session group disclosure. */
export interface SubagentSummaryRow {
  id: string;
  /** Redacted display title, rendered verbatim (never re-redacted client-side). */
  title: string;
  tokenTotal: number | null;
  requestCount: number;
}

/** Ranked subagent rows + honest linked/unresolved counts for the Session row. */
export interface SubagentSummary {
  /** Resolved child sessions in the payload (`children.length`). */
  linkedCount: number;
  /** Unresolved child references (`unresolvedChildCount`). */
  unresolvedCount: number;
  /** `linkedCount + unresolvedCount` (M in "largest N of M"). */
  totalCount: number;
  /** Linked children beyond the 12-row cap (`linkedCount - rows.length`). */
  hiddenCount: number;
  /** Largest 12 children by `tokenTotal` desc, ties by id code-unit asc. */
  rows: SubagentSummaryRow[];
}

/**
 * Project the payload's resolved children into a deterministic ranked summary.
 *
 * Ordering: `tokenTotal` descending (null totals sort last, never zero-filled);
 * ties fall back to the child id code-unit order. The list is capped at
 * {@link SUBAGENT_ROW_CAP} with `hiddenCount` carrying the omitted tail count.
 */
export function buildSubagentSummary(
  children: readonly RedactedSession[],
  unresolvedChildCount: number,
): SubagentSummary {
  const rows: SubagentSummaryRow[] = children
    .map((child) => ({
      id: child.id,
      title: child.title,
      tokenTotal: finiteOrNull(child.tokenTotal),
      requestCount:
        typeof child.requestCount === "number" && Number.isFinite(child.requestCount)
          ? child.requestCount
          : 0,
    }))
    .sort((left, right) => {
      if (left.tokenTotal === null && right.tokenTotal === null) {
        return compareText(left.id, right.id);
      }
      if (left.tokenTotal === null) return 1;
      if (right.tokenTotal === null) return -1;
      if (left.tokenTotal !== right.tokenTotal) return right.tokenTotal - left.tokenTotal;
      return compareText(left.id, right.id);
    });

  const linkedCount = children.length;
  const unresolvedCount =
    typeof unresolvedChildCount === "number" &&
    Number.isFinite(unresolvedChildCount) &&
    unresolvedChildCount > 0
      ? Math.trunc(unresolvedChildCount)
      : 0;
  const capped = rows.slice(0, SUBAGENT_ROW_CAP);

  return {
    linkedCount,
    unresolvedCount,
    totalCount: linkedCount + unresolvedCount,
    hiddenCount: rows.length - capped.length,
    rows: capped,
  };
}

/**
 * True when the stacked bar has at least one recorded counter among the two
 * counters `SessionCharts` actually draws (output + reasoning). Prompt/cached
 * live in the context panel above, so a prompt-only series is not chartable.
 */
export function hasDistributionPoints(points: readonly TokenDistributionPoint[]): boolean {
  return points.some(
    (point) => point.outputTokens !== null || point.reasoningTokens !== null,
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

/**
 * True when any stored cached counter exceeds its prompt counter (the
 * `cached > prompt` anomaly). Tolerates absent request usage and a
 * `null`/absent metrics object (DR-11) and never throws.
 */
export function hasAnomalousCacheRatio(
  requests: readonly RedactedRequest[],
  metrics: SessionMetrics | null | undefined,
): boolean {
  for (const request of requests) {
    const usage = request.usage;
    if (usage === null) continue;
    const prompt = finiteOrNull(usage.promptTokens);
    const cached = finiteOrNull(usage.cachedTokens);
    if (prompt !== null && cached !== null && cached > prompt) return true;
  }
  const totals = metrics?.usage ?? null;
  if (totals !== null) {
    const prompt = finiteOrNull(totals.promptTokens);
    const cached = finiteOrNull(totals.cachedTokens);
    if (prompt !== null && cached !== null && cached > prompt) return true;
  }
  return false;
}

/** Finite number or `null` for absent/non-finite counters (DR-11). */
export function finiteOrNull(value: number | null | undefined): number | null {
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
