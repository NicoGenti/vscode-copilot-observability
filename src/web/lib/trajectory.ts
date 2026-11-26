/**
 * Pure trajectory and paging helpers (no DOM), kept separate from the React
 * components so the ordering and usage rules are unit-testable.
 */

import type { RedactedRequest } from "./apiTypes.ts";

/** One rendered timeline row. */
export interface TrajectoryRow {
  /** 1-based position after chronological sorting. */
  index: number;
  id: string;
  timestamp: number | null;
  modelId: string;
  elapsedMs: number | null;
  waitMs: number | null;
  /** Total tokens when the storage class reported them, else null. */
  totalTokens: number | null;
  vote: number | null;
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
    timestamp: request.timestamp,
    modelId: request.modelId,
    elapsedMs: request.timing.totalElapsedMs,
    waitMs: request.waitMs,
    totalTokens: requestTokenTotal(request),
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
