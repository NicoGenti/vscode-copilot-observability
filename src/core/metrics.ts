/**
 * Numeric metrics over normalized sessions and requests.
 *
 * Everything here is passed through unchanged by redaction: only strings are
 * redacted. Requests without timestamps are counted in totals but omitted from
 * day buckets; sessions may legitimately have zero requests and no metric may
 * become NaN/Infinity.
 */

import { structuralIdFor } from "./ids.ts";
import { sessionProjectKey } from "./project.ts";
import type {
  AggregateMetrics,
  DailyRequestCount,
  MetricsFilter,
  ModelTiming,
  ModelUsage,
  Request,
  Session,
  SessionMetrics,
  SessionMetricsOptions,
  SessionTokenSeriesPoint,
  SessionTokenTotal,
  TimingDistribution,
  TokenTotals,
  TokenUsage,
  TopSession,
} from "./types.ts";

const TOP_SESSION_LIMIT = 5;

/** Server-side cap for the per-session token series (card 004 Phase 1). */
const SESSION_SERIES_LIMIT = 200;

/**
 * The session fields the aggregate filter reads. Structural on purpose: the
 * outbound `RedactedSession` satisfies it too, so metrics can filter the SAME
 * redacted project path the API emits (card 003 F1).
 */
export type MetricsSession = Pick<
  Session,
  "id" | "projectPath" | "createdAt" | "lastActivityAt"
>;

/**
 * The request fields every aggregate/metrics consumer reads.
 *
 * Structural on purpose: the outbound `RedactedRequest` satisfies it too
 * because content is never read here, so the SAME computation accepts internal
 * and already-redacted requests (card 009 Phase 3 keeps the content-free
 * metrics path unchanged).
 */
export type MetricsRequest = Omit<Request, "content">;

/**
 * Aggregate dashboard metrics.
 *
 * When `filter` supplies bounds, both sessions and requests are narrowed BEFORE
 * any aggregate is computed, so `totals`, `daily`, `models`, `timing` and
 * `topSessions` all describe the same filtered sets. With no filter (the
 * default) the input arrays are used as-is and behavior is byte-compatible with
 * the pre-filter implementation.
 */
export function computeMetrics(
  sessions: readonly MetricsSession[],
  requests: readonly MetricsRequest[],
  filter: MetricsFilter = {},
): AggregateMetrics {
  const { fromMs, toMs, projectKeys } = filter;
  const hasWindow = fromMs !== undefined || toMs !== undefined;
  const matchedSessionIds = projectSessionIds(sessions, projectKeys);

  const filteredSessions =
    !hasWindow && matchedSessionIds === undefined
      ? sessions
      : sessions.filter(
          (session) =>
            (matchedSessionIds === undefined || matchedSessionIds.has(session.id)) &&
            (!hasWindow || sessionInWindow(session, fromMs, toMs)),
        );

  const filteredRequests =
    !hasWindow && matchedSessionIds === undefined
      ? requests
      : requests.filter(
          (request) =>
            (matchedSessionIds === undefined || matchedSessionIds.has(request.sessionId)) &&
            (!hasWindow || requestInWindow(request, fromMs, toMs)),
        );

  const daily = computeDaily(filteredRequests);
  const series = computeSessionSeries(filteredSessions, filteredRequests);
  return {
    totals: {
      sessions: filteredSessions.length,
      requests: filteredRequests.length,
      activeDays: daily.length,
    },
    daily,
    models: computeModelUsage(filteredRequests),
    timing: computeModelTiming(filteredRequests),
    topSessions: computeTopSessions(filteredRequests),
    sessions: series.entries,
    sessionsTruncated: series.truncated,
    sessionsTotal: series.total,
  };
}

/**
 * Bounded per-session token series over the FILTERED sets (card 004 Phase 1).
 *
 * One entry per filtered session, so `sessionsTotal` equals the filtered
 * session count. `startedAt` is `createdAt` when known, else the earliest finite
 * filtered request timestamp, else `null` (such rows sort last, ascending, and
 * are still emitted). `tokenTotal` follows `requestTokenTotal` semantics over
 * the filtered requests: `null` when none carries usage, never an invented 0.
 * The first {@link SESSION_SERIES_LIMIT} entries are emitted; `truncated`
 * reports whether more existed.
 */
function computeSessionSeries(
  sessions: readonly MetricsSession[],
  requests: readonly MetricsRequest[],
): { entries: SessionTokenSeriesPoint[]; truncated: boolean; total: number } {
  const requestsBySession = new Map<string, MetricsRequest[]>();
  for (const request of requests) {
    const bucket = requestsBySession.get(request.sessionId);
    if (bucket === undefined) requestsBySession.set(request.sessionId, [request]);
    else bucket.push(request);
  }

  const rows: SessionTokenSeriesPoint[] = sessions.map((session) => {
    const own = requestsBySession.get(session.id) ?? [];
    return {
      sessionId: session.id,
      startedAt: session.createdAt ?? minRequestTimestamp(own),
      tokenTotal: computeTokenTotal(own),
      requestCount: own.length,
    };
  });
  rows.sort(compareSessionSeries);

  return {
    entries: rows.slice(0, SESSION_SERIES_LIMIT),
    truncated: rows.length > SESSION_SERIES_LIMIT,
    total: rows.length,
  };
}

/** Ascending start time with nulls last; ties break by session id (stable paging). */
function compareSessionSeries(
  left: SessionTokenSeriesPoint,
  right: SessionTokenSeriesPoint,
): number {
  if (left.startedAt === null && right.startedAt === null) {
    return left.sessionId.localeCompare(right.sessionId);
  }
  if (left.startedAt === null) return 1;
  if (right.startedAt === null) return -1;
  return left.startedAt - right.startedAt || left.sessionId.localeCompare(right.sessionId);
}

function minRequestTimestamp(requests: readonly MetricsRequest[]): number | null {
  let earliest: number | null = null;
  for (const request of requests) {
    if (!isFiniteNumber(request.timestamp)) continue;
    if (earliest === null || request.timestamp < earliest) earliest = request.timestamp;
  }
  return earliest;
}

/**
 * Session ids whose project group key is in `projectKeys`.
 *
 * `undefined` means "no project filter" (absent or empty set). The fold is the
 * shared {@link sessionProjectKey} (card 003 F1), so a Windows path sent with
 * any drive-letter case selects one group and metrics cannot drift from the
 * server's `/api/groups` + `/api/sessions?project=` keys. Sessions with no
 * project path belong to `(no project)` and match only when that synthetic key
 * is selected.
 */
function projectSessionIds(
  sessions: readonly MetricsSession[],
  projectKeys: ReadonlySet<string> | undefined,
): Set<string> | undefined {
  if (projectKeys === undefined || projectKeys.size === 0) return undefined;
  const ids = new Set<string>();
  for (const session of sessions) {
    if (projectKeys.has(sessionProjectKey(session.projectPath))) ids.add(session.id);
  }
  return ids;
}

/**
 * Interval overlap with inclusive bounds.
 *
 * A null `createdAt` is an unbounded start and a null `lastActivityAt` an
 * unbounded end, so a session is excluded only when a known endpoint proves it
 * cannot overlap the window. A session with both endpoints missing is therefore
 * kept under any bound (its activity could be anywhere).
 */
function sessionInWindow(
  session: MetricsSession,
  fromMs: number | undefined,
  toMs: number | undefined,
): boolean {
  if (fromMs !== undefined && session.lastActivityAt !== null && session.lastActivityAt < fromMs) {
    return false;
  }
  if (toMs !== undefined && session.createdAt !== null && session.createdAt > toMs) {
    return false;
  }
  return true;
}

/**
 * Point event inside inclusive bounds. A request without a timestamp has no
 * place in a bounded window; with no bounds it keeps its current behavior
 * (counted in totals, omitted from day buckets).
 */
function requestInWindow(
  request: MetricsRequest,
  fromMs: number | undefined,
  toMs: number | undefined,
): boolean {
  if (request.timestamp === null) return false;
  if (fromMs !== undefined && request.timestamp < fromMs) return false;
  if (toMs !== undefined && request.timestamp > toMs) return false;
  return true;
}

/**
 * Trajectory metrics for one session. `requests` may contain other sessions.
 *
 * The session parameter is structural (`id` + `tokenTotal`) so the same
 * computation accepts both the internal `Session` and the already-redacted
 * `RedactedSession` used by digest/recommendations (Phase 3).
 */
export function computeSessionMetrics(
  session: Pick<Session, "id" | "tokenTotal">,
  requests: readonly MetricsRequest[],
  options: SessionMetricsOptions = {},
): SessionMetrics {
  const own = requests.filter((request) => request.sessionId === session.id);
  const daily = computeDaily(own);
  const timestamps = own.map((request) => request.timestamp).filter(isFiniteNumber);

  return {
    sessionId: session.id,
    requestCount: own.length,
    modelIds: [
      ...new Set(
        own.flatMap((request) => [
          request.modelId,
          ...(request.usageByModel ?? []).map((entry) => entry.modelId),
        ]),
      ),
    ].sort(),
    hasTokenUsage: own.some((request) => request.usage !== null),
    usage: sumUsage(own),
    tokenTotal: session.tokenTotal ?? computeTokenTotal(own),
    timing: computeModelTiming(own),
    models: computeModelUsage(own),
    daily,
    activeDays: daily.length,
    firstRequestAt: timestamps.length > 0 ? Math.min(...timestamps) : null,
    lastRequestAt: timestamps.length > 0 ? Math.max(...timestamps) : null,
    // L4 lazy: only the detail route opts in, so digest/guardrails/etc. pay nothing.
    ...(options.withUsageBreakdown === true
      ? {
          toolUsage: computeToolUsage(own),
          mcpServerUsage: computeMcpServerUsage(own),
        }
      : {}),
  };
}

/**
 * Per-MCP-server request counts for the detail metrics (card 017 Phase 3).
 *
 * Same multiplicity rule as `computeToolUsage`: `requestCount` counts the
 * requests whose unique `mcpServerIds` include the server id. Sorted by
 * `serverId`.
 */
function computeMcpServerUsage(
  requests: readonly MetricsRequest[],
): Array<{ serverId: string; requestCount: number }> {
  const counts = new Map<string, number>();
  for (const request of requests) {
    for (const serverId of request.mcpServerIds ?? []) {
      // Defence in depth: a hand-built row cannot smuggle an un-gated id here.
      const safeId = structuralIdFor("id", serverId);
      counts.set(safeId, (counts.get(safeId) ?? 0) + 1);
    }
  }
  return [...counts.entries()]
    .sort(([left], [right]) => compareCodeUnit(left, right))
    .map(([serverId, requestCount]) => ({ serverId, requestCount }));
}

/**
 * Per-tool request counts for the detail metrics (card 017 Phase 2).
 *
 * `Request.toolIds` is a sorted unique list per request, so `requestCount`
 * counts the requests that referenced the tool; per-call multiplicity is not
 * retained by this structural union. Sorted ascending by `toolId`.
 */
function computeToolUsage(
  requests: readonly MetricsRequest[],
): Array<{ toolId: string; requestCount: number }> {
  const counts = new Map<string, number>();
  for (const request of requests) {
    for (const toolId of request.toolIds ?? []) {
      // Defence in depth: a hand-built row cannot smuggle an un-gated id here.
      const safeId = structuralIdFor("id", toolId);
      counts.set(safeId, (counts.get(safeId) ?? 0) + 1);
    }
  }
  return [...counts.entries()]
    .sort(([left], [right]) => compareCodeUnit(left, right))
    .map(([toolId, requestCount]) => ({ toolId, requestCount }));
}

/** Code-unit order, matches the structural id lists (locale-independent). */
function compareCodeUnit(left: string, right: string): number {
  return left < right ? -1 : left > right ? 1 : 0;
}

/**
 * Per-session token roll-ups for the list column and chart series.
 *
 * Sessions are emitted in input order; `tokenTotal` is `null` only when the
 * session has no request carrying usage at all (`0` is a real zero total).
 */
export function computeSessionTokenTotals(
  sessions: readonly Session[],
  requests: readonly MetricsRequest[],
): SessionTokenTotal[] {
  return sessions.map((session) => {
    const own = requests.filter((request) => request.sessionId === session.id);
    return {
      sessionId: session.id,
      requestCount: own.length,
      hasTokenUsage: own.some((request) => request.usage !== null),
      tokenTotal: session.tokenTotal ?? computeTokenTotal(own),
    };
  });
}

/** UTC day buckets: epoch-ms -> `YYYY-MM-DD` using `toISOString`. */
function computeDaily(requests: readonly MetricsRequest[]): DailyRequestCount[] {
  const counts = new Map<string, number>();
  for (const request of requests) {
    const day = utcDay(request.timestamp);
    if (day === null) continue;
    counts.set(day, (counts.get(day) ?? 0) + 1);
  }
  return [...counts.entries()]
    .sort(([left], [right]) => left.localeCompare(right))
    .map(([date, requestsInDay]) => ({ date, requests: requestsInDay }));
}

/**
 * One per-model contribution inside a request: a single-model request
 * contributes once with its own usage, while a virtual turn carrying
 * `usageByModel` contributes once per model with that model's token SUM
 * (card 015 fix P1-2). Timing is attributed to every model the request used;
 * session-level timing is unaffected (it never reads this vector).
 */
interface ModelContribution {
  request: MetricsRequest;
  modelId: string;
  usage: TokenUsage | null;
}

function modelContributions(request: MetricsRequest): ModelContribution[] {
  const vector = request.usageByModel;
  if (vector === undefined || vector.length === 0) {
    return [{ request, modelId: request.modelId, usage: request.usage }];
  }
  return vector.map((entry) => ({
    request,
    modelId: entry.modelId,
    usage: entry.usage,
  }));
}

function computeModelUsage(requests: readonly MetricsRequest[]): ModelUsage[] {
  const groups = new Map<string, ModelContribution[]>();
  for (const request of requests) {
    for (const contribution of modelContributions(request)) {
      const bucket = groups.get(contribution.modelId);
      if (bucket === undefined) groups.set(contribution.modelId, [contribution]);
      else bucket.push(contribution);
    }
  }

  return [...groups.entries()]
    .map(([modelId, rows]) => ({
      modelId,
      requestCount: rows.length,
      requestsWithUsage: rows.filter((row) => row.usage !== null).length,
      tokenUsage: sumUsageValues(rows.map((row) => row.usage)),
      timing: computeModelTiming(rows.map((row) => row.request)),
    }))
    .sort(
      (left, right) =>
        right.requestCount - left.requestCount || left.modelId.localeCompare(right.modelId),
    );
}

function computeModelTiming(requests: readonly MetricsRequest[]): ModelTiming {
  return {
    totalElapsed: distribution(requests.map((request) => request.timing.totalElapsedMs)),
    waitMs: distribution(requests.map((request) => request.waitMs)),
  };
}

function computeTopSessions(requests: readonly MetricsRequest[]): TopSession[] {
  const counts = new Map<string, number>();
  for (const request of requests) {
    counts.set(request.sessionId, (counts.get(request.sessionId) ?? 0) + 1);
  }
  return [...counts.entries()]
    .sort(([leftId, leftCount], [rightId, rightCount]) => {
      const byCount = rightCount - leftCount;
      return byCount !== 0 ? byCount : leftId.localeCompare(rightId);
    })
    .slice(0, TOP_SESSION_LIMIT)
    .map(([sessionId, requestCount]) => ({ sessionId, requestCount }));
}

/**
 * Timing distribution. `medianMs` is the conventional median (the mean of the
 * two middle samples for an even count). `p90Ms` is nearest-rank: sort
 * ascending and take index `ceil(0.9 * n) - 1`, which is defined and stable for
 * any sample count, including fewer than ten samples.
 */
function distribution(values: readonly (number | null)[]): TimingDistribution {
  const samples = values.filter(isFiniteNumber).sort((left, right) => left - right);
  const count = samples.length;
  if (count === 0) return { count: 0, medianMs: null, p90Ms: null };

  return {
    count,
    medianMs: medianOfSorted(samples),
    p90Ms: samples[Math.min(count - 1, Math.ceil(0.9 * count) - 1)] ?? null,
  };
}

function medianOfSorted(samples: readonly number[]): number {
  const middle = Math.floor(samples.length / 2);
  if (samples.length % 2 === 0) {
    const left = samples[middle - 1] ?? 0;
    const right = samples[middle] ?? 0;
    return (left + right) / 2;
  }
  return samples[middle] ?? 0;
}

/**
 * Sum token counters across requests that reported them. Returns `null` when no
 * request in the group carried usage at all (Class A-only data). A counter that
 * no request reported contributes `0`.
 */
function sumUsage(requests: readonly MetricsRequest[]): TokenTotals | null {
  return sumUsageValues(requests.map((request) => request.usage));
}

function sumUsageValues(usages: readonly (TokenUsage | null)[]): TokenTotals | null {
  const present = usages.filter((usage): usage is TokenUsage => usage !== null);
  if (present.length === 0) return null;

  const promptTokens = sumPresent(present.map((usage) => usage.promptTokens));
  const outputTokens = sumPresent(present.map((usage) => usage.outputTokens));
  let totalTokens = sumPresent(present.map((usage) => usage.totalTokens));
  if (totalTokens === null && promptTokens !== null && outputTokens !== null) {
    totalTokens = promptTokens + outputTokens;
  }

  return {
    promptTokens: promptTokens ?? 0,
    outputTokens: outputTokens ?? 0,
    totalTokens: totalTokens ?? 0,
    cachedTokens: sumPresent(present.map((usage) => usage.cachedTokens)) ?? 0,
    reasoningTokens: sumPresent(present.map((usage) => usage.reasoningTokens)) ?? 0,
  };
}

function sumPresent(values: readonly (number | null)[]): number | null {
  let total = 0;
  let seen = false;
  for (const value of values) {
    if (value === null) continue;
    total += value;
    seen = true;
  }
  return seen ? total : null;
}

/**
 * Sum the per-request token totals. Returns `null` when no request carried
 * usage (Class A-only data); a request whose usage has no `totalTokens` falls
 * back to `promptTokens + outputTokens` with a missing counter counted as 0, so
 * a usage-bearing session always has a numeric total (`0` is meaningful).
 */
function computeTokenTotal(requests: readonly MetricsRequest[]): number | null {
  let seen = false;
  let total = 0;
  for (const request of requests) {
    const usage = request.usage;
    if (usage === null) continue;
    seen = true;
    total += requestTokenTotal(usage);
  }
  return seen ? total : null;
}

function requestTokenTotal(usage: TokenUsage): number {
  if (usage.totalTokens !== null) return usage.totalTokens;
  return (usage.promptTokens ?? 0) + (usage.outputTokens ?? 0);
}

function utcDay(timestamp: number | null): string | null {
  if (!isFiniteNumber(timestamp)) return null;
  const date = new Date(timestamp);
  if (Number.isNaN(date.getTime())) return null;
  return date.toISOString().slice(0, 10);
}

function isFiniteNumber(value: number | null): value is number {
  return typeof value === "number" && Number.isFinite(value);
}
