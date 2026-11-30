/**
 * Pure trajectory and paging helpers (no DOM), kept separate from the React
 * components so the ordering and usage rules are unit-testable.
 */

import type { RedactedRequest, TokenUsage } from "./apiTypes.ts";

/** One rendered timeline row. */
export interface TrajectoryRow {
  /** 1-based position after chronological sorting. */
  index: number;
  id: string;
  /** Owning session id (redundant-but-explicit disclosure, card 004 R7). */
  sessionId: string;
  timestamp: number | null;
  modelId: string;
  /** Time to first progress, when the storage class reported it. */
  firstProgressMs: number | null;
  elapsedMs: number | null;
  waitMs: number | null;
  /** Total tokens when the storage class reported them, else null. */
  totalTokens: number | null;
  /** Full per-counter usage, copied so a row never aliases the API payload. */
  usage: TokenUsage | null;
  vote: number | null;
}

/** Number of trajectory rows that fit the capped region without scrolling. */
export const TRAJECTORY_VISIBLE_ITEMS = 6;

/** Only a trajectory with MORE than six rows becomes a scrollable region (R9). */
export function trajectoryIsScrollable(rowCount: number): boolean {
  return Number.isFinite(rowCount) && rowCount > TRAJECTORY_VISIBLE_ITEMS;
}

/** Total tokens for one request, degrading to prompt + output, else null. */
export function requestTokenTotal(request: Pick<RedactedRequest, "usage">): number | null {
  const usage = request.usage;
  if (usage === null) return null;
  if (usage.totalTokens !== null && Number.isFinite(usage.totalTokens)) {
    return usage.totalTokens;
  }
  if (
    usage.promptTokens !== null &&
    usage.outputTokens !== null &&
    Number.isFinite(usage.promptTokens) &&
    Number.isFinite(usage.outputTokens)
  ) {
    return usage.promptTokens + usage.outputTokens;
  }
  return null;
}

/**
 * Sort requests ascending by timestamp. Requests without a timestamp keep
 * their original relative order at the end; ties are broken by input position
 * so the sort is stable on every engine.
 */
export function sortRequestsByTime(requests: readonly RedactedRequest[]): RedactedRequest[] {
  return requests
    .map((request, position) => ({ request, position }))
    .sort((left, right) => {
      const a = left.request.timestamp;
      const b = right.request.timestamp;
      if (a === null && b === null) return left.position - right.position;
      if (a === null) return 1;
      if (b === null) return -1;
      if (a === b) return left.position - right.position;
      return a - b;
    })
    .map((entry) => entry.request);
}

/** Build the chronologically ordered timeline rows. */
export function buildTrajectory(requests: readonly RedactedRequest[]): TrajectoryRow[] {
  return sortRequestsByTime(requests).map((request, position) => ({
    index: position + 1,
    id: request.id,
    sessionId: request.sessionId,
    timestamp: request.timestamp,
    modelId: request.modelId,
    firstProgressMs: request.timing.firstProgressMs,
    elapsedMs: request.timing.totalElapsedMs,
    waitMs: request.waitMs,
    totalTokens: requestTokenTotal(request),
    usage: request.usage === null ? null : { ...request.usage },
    vote: request.vote,
  }));
}

/** Count positive, negative and absent votes. */
export function summarizeVotes(
  requests: readonly RedactedRequest[],
): { up: number; down: number; none: number } {
  let up = 0;
  let down = 0;
  let none = 0;
  for (const request of requests) {
    if (request.vote === null || request.vote === 0) none += 1;
    else if (request.vote > 0) up += 1;
    else down += 1;
  }
  return { up, down, none };
}

/** Sum of available request token totals (absent counters contribute 0). */
export function requestTokenSum(requests: readonly RedactedRequest[]): number {
  let total = 0;
  for (const request of requests) {
    total += requestTokenTotal(request) ?? 0;
  }
  return total;
}

/** Client-side token-distribution sums for the session-detail cards (R8). */
export interface TokenBreakdown {
  promptTokens: number | null;
  outputTokens: number | null;
  cachedTokens: number | null;
  reasoningTokens: number | null;
  /**
   * Sum of {@link requestTokenTotal}: an authoritative `totalTokens` when
   * reported, else prompt + output. Null when no request yields a total.
   */
  totalTokens: number | null;
}

/**
 * Sum one counter across requests. Absent (`null`/non-finite) counters are
 * skipped, and a counter no request reported stays `null` so the UI renders the
 * em dash instead of a `0` that would masquerade as data. `null` in the output
 * is therefore distinct from a genuine zero sum.
 */
function sumCounter(values: readonly (number | null)[]): number | null {
  let total = 0;
  let seen = false;
  for (const value of values) {
    if (value === null || !Number.isFinite(value)) continue;
    total += value;
    seen = true;
  }
  return seen ? total : null;
}

/**
 * Per-token sums used by the Advanced token-distribution cards. Each field is
 * independent: a request without usage contributes nothing, and a counter no
 * request carried stays `null`. When no request carries usage at all, every
 * field is `null`.
 */
export function requestTokenBreakdown(
  requests: readonly RedactedRequest[],
): TokenBreakdown {
  const usages = requests
    .map((request) => request.usage)
    .filter((usage): usage is TokenUsage => usage !== null);

  return {
    promptTokens: sumCounter(usages.map((usage) => usage.promptTokens)),
    outputTokens: sumCounter(usages.map((usage) => usage.outputTokens)),
    cachedTokens: sumCounter(usages.map((usage) => usage.cachedTokens)),
    reasoningTokens: sumCounter(usages.map((usage) => usage.reasoningTokens)),
    totalTokens: sumCounter(requests.map((request) => requestTokenTotal(request))),
  };
}

/** Paged-list state: clamped page plus the bounds the switcher disables on. */
export interface PageBounds {
  page: number;
  pageCount: number;
  start: number;
  end: number;
  hasPrev: boolean;
  hasNext: boolean;
}

/**
 * Compute page bounds. `total <= 0` still yields one empty page so the empty
 * state renders instead of a zero-page paginator.
 */
export function pageBounds(total: number, pageSize: number, page: number): PageBounds {
  const size =
    Number.isFinite(pageSize) && pageSize > 0 ? Math.trunc(pageSize) : 50;
  const safeTotal = Number.isFinite(total) ? Math.max(0, Math.trunc(total)) : 0;
  const pageCount = Math.max(1, Math.ceil(safeTotal / size));
  const requested = Number.isFinite(page) ? Math.trunc(page) : 1;
  const current = Math.min(Math.max(requested, 1), pageCount);
  const start = safeTotal === 0 ? 0 : (current - 1) * size + 1;
  const end = Math.min(current * size, safeTotal);
  return {
    page: current,
    pageCount,
    start,
    end,
    hasPrev: current > 1,
    hasNext: current < pageCount,
  };
}
