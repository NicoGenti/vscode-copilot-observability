import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { join } from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";

import type { RedactedRequest, SessionMetrics, TokenUsage } from "../src/web/lib/apiTypes.ts";
import {
  formatAxisTokens,
  formatCount,
  formatDuration,
  formatTokens,
  formatVote,
  formatTimestamp,
  shortModel,
} from "../src/web/lib/format.ts";
import { cacheHitRatio, formatPercent } from "../src/web/lib/overview.ts";
import { buildContextSplits } from "../src/web/lib/chart-data.ts";
import {
  buildTrajectory,
  formatRequestCache,
  formatThroughput,
  pageBounds,
  requestCacheRatio,
  requestTokenTotal,
  requestThroughput,
  sessionCacheRatio,
  sessionFirstRequestAt,
  sessionLastRequestAt,
  sessionP90ElapsedMs,
  sessionP90WaitMs,
  sortRequestsByTime,
  summarizeVotes,
} from "../src/web/lib/trajectory.ts";

const WEB_ROOT = fileURLToPath(new URL("../src/web/", import.meta.url));

function usage(overrides: Partial<TokenUsage> = {}): TokenUsage {
  return {
    promptTokens: null,
    outputTokens: null,
    totalTokens: null,
    cachedTokens: null,
    reasoningTokens: null,
    ...overrides,
  };
}

function request(overrides: Partial<RedactedRequest> & { id: string }): RedactedRequest {
  return {
    sessionId: "session-1",
    timestamp: null,
    modelId: "gpt-4o",
    timing: { firstProgressMs: null, totalElapsedMs: null },
    waitMs: null,
    usage: null,
    vote: null,
    ...overrides,
  };
}

function sessionMetrics(overrides: Partial<SessionMetrics> = {}): SessionMetrics {
  return {
    sessionId: "session-1",
    requestCount: 0,
    modelIds: [],
    hasTokenUsage: false,
    usage: null,
    tokenTotal: null,
    timing: {
      totalElapsed: { count: 0, medianMs: null, p90Ms: null },
      waitMs: { count: 0, medianMs: null, p90Ms: null },
    },
    models: [],
    daily: [],
    activeDays: 0,
    firstRequestAt: null,
    lastRequestAt: null,
    ...overrides,
  } as SessionMetrics;
}

/* ------------------------------------------------------------------ formatting */

test("formatTokens groups locale digits and hides absent counters", () => {
  assert.equal(formatTokens(1_234_567), "1,234,567");
  assert.equal(formatTokens(0), "0");
  assert.equal(formatTokens(null), "—");
  assert.equal(formatTokens(undefined), "—");
  assert.equal(formatTokens(Number.NaN), "—");
});

test("formatAxisTokens renders compact deterministic y-axis ticks (022 smoke)", () => {
  assert.equal(formatAxisTokens(0), "0");
  assert.equal(formatAxisTokens(950), "950");
  assert.equal(formatAxisTokens(1_000), "1k");
  assert.equal(formatAxisTokens(12_000), "12k");
  assert.equal(formatAxisTokens(120_000), "120k");
  assert.equal(formatAxisTokens(1_200_000), "1.2M");
  assert.equal(formatAxisTokens(1_500_000), "1.5M");
  // Trailing ".0" is trimmed; rounding never leaves a "1000k" tick.
  assert.equal(formatAxisTokens(2_000_000), "2M");
  assert.equal(formatAxisTokens(999_950), "1M");
  // Absent/non-finite ticks fall back to an em dash like the other formatters.
  assert.equal(formatAxisTokens(null), "—");
  assert.equal(formatAxisTokens(undefined), "—");
  assert.equal(formatAxisTokens(Number.NaN), "—");
});

test("formatCount never renders NaN", () => {
  assert.equal(formatCount(12_345), "12,345");
  assert.equal(formatCount(null), "0");
  assert.equal(formatCount(Number.NaN), "0");
});

test("formatDuration humanises milliseconds", () => {
  assert.equal(formatDuration(812), "812ms");
  assert.equal(formatDuration(0), "0ms");
  assert.equal(formatDuration(1_400), "1.4s");
  assert.equal(formatDuration(65_000), "1m 5s");
  assert.equal(formatDuration(120_000), "2m");
  assert.equal(formatDuration(3_723_000), "1h 2m");
  assert.equal(formatDuration(null), "—");
  assert.equal(formatDuration(-5), "—");
});

test("formatTimestamp and formatVote handle absent data", () => {
  assert.equal(formatTimestamp(null), "—");
  assert.equal(formatTimestamp(Number.NaN), "—");
  assert.equal(formatVote(1), "Up");
  assert.equal(formatVote(-1), "Down");
  assert.equal(formatVote(0), "No vote");
  assert.equal(formatVote(null), "No vote");
});

test("shortModel drops provider prefixes and guards empty ids", () => {
  assert.equal(shortModel("copilot/gpt-4o"), "gpt-4o");
  assert.equal(shortModel("gpt-4o"), "gpt-4o");
  assert.equal(shortModel("  "), "unknown");
});

/* ------------------------------------------------------------------- trajectory */

test("requests are ordered by timestamp with undated rows last and stable", () => {
  const ordered = sortRequestsByTime([
    request({ id: "late", timestamp: 200 }),
    request({ id: "undated-a" }),
    request({ id: "early", timestamp: 100 }),
    request({ id: "undated-b" }),
  ]);

  assert.deepEqual(
    ordered.map((item) => item.id),
    ["early", "late", "undated-a", "undated-b"],
  );
});

test("buildTrajectory assigns 1-based indexes and usage totals", () => {
  const rows = buildTrajectory([
    request({
      id: "second",
      timestamp: 200,
      modelId: "claude/sonnet",
      timing: { firstProgressMs: 100, totalElapsedMs: 1_400 },
      waitMs: 50,
      usage: usage({ promptTokens: 20, outputTokens: 30, totalTokens: 50 }),
      vote: 1,
    }),
    request({
      id: "first",
      timestamp: 100,
      timing: { firstProgressMs: null, totalElapsedMs: 812 },
      usage: usage({ promptTokens: 10, outputTokens: 5 }),
      vote: -1,
    }),
  ]);

  assert.deepEqual(
    rows.map((row) => ({ index: row.index, id: row.id })),
    [
      { index: 1, id: "first" },
      { index: 2, id: "second" },
    ],
  );
  assert.equal(rows[0]?.elapsedMs, 812);
  assert.equal(rows[0]?.totalTokens, 15);
  assert.equal(rows[1]?.totalTokens, 50);
  assert.equal(rows[1]?.waitMs, 50);
});

test("requestTokenTotal degrades cleanly when usage is absent", () => {
  assert.equal(requestTokenTotal(request({ id: "a" })), null);
  assert.equal(requestTokenTotal(request({ id: "b", usage: usage({ promptTokens: 10 }) })), null);
  assert.equal(
    requestTokenTotal(request({ id: "c", usage: usage({ totalTokens: 0 }) })),
    0,
  );
});

test("summarizeVotes aggregates a trajectory", () => {
  const requests = [
    request({ id: "a", vote: 1 }),
    request({ id: "b", vote: -1 }),
    request({ id: "c", vote: 0 }),
    request({ id: "d", vote: null }),
  ];

  assert.deepEqual(summarizeVotes(requests), { up: 1, down: 1, none: 2 });
});

/* ---------------------------------------------------------------------- paging */

test("pageBounds disables the switcher at both bounds", () => {
  assert.deepEqual(pageBounds(0, 50, 1), {
    page: 1,
    pageCount: 1,
    start: 0,
    end: 0,
    hasPrev: false,
    hasNext: false,
  });

  const middle = pageBounds(120, 50, 2);
  assert.equal(middle.pageCount, 3);
  assert.equal(middle.start, 51);
  assert.equal(middle.end, 100);
  assert.equal(middle.hasPrev, true);
  assert.equal(middle.hasNext, true);

  const last = pageBounds(120, 50, 3);
  assert.equal(last.hasPrev, true);
  assert.equal(last.hasNext, false);
});

test("pageBounds clamps an out-of-range page", () => {
  assert.equal(pageBounds(60, 50, 9).page, 2);
  assert.equal(pageBounds(60, 50, -4).page, 1);
  assert.equal(pageBounds(60, 0, 1).pageCount, 2);
});


/* ------------------------------------------------------------------ derived request metrics */

test("requestCacheRatio returns null for invalid or missing usage", () => {
  assert.equal(requestCacheRatio(null), null);
  assert.equal(requestCacheRatio(usage({ promptTokens: null })), null);
  assert.equal(requestCacheRatio(usage({ promptTokens: 0 })), null);
  assert.equal(requestCacheRatio(usage({ promptTokens: -10, cachedTokens: 5 })), null);
});

test("requestCacheRatio treats missing cachedTokens as zero and computes genuine ratios", () => {
  assert.equal(requestCacheRatio(usage({ promptTokens: 10 })), 0);
  assert.equal(requestCacheRatio(usage({ promptTokens: 200, cachedTokens: 50 })), 0.25);
});

test("formatRequestCache delegates to formatPercent with em-dash fallback", () => {
  assert.equal(formatRequestCache(null), "—");
  assert.equal(formatRequestCache(0.25), "25.0%");
  assert.equal(formatRequestCache(0), "0.0%");
});

test("sessionCacheRatio mirrors the Overview cache-hit ratio for the session aggregate", () => {
  const totals = (promptTokens: number, cachedTokens: number) => ({
    promptTokens,
    outputTokens: 0,
    totalTokens: promptTokens,
    cachedTokens,
    reasoningTokens: 0,
  });

  assert.equal(sessionCacheRatio(null), null, "absent usage renders the placeholder");
  assert.equal(sessionCacheRatio(totals(0, 5)), null, "zero denominator is never a ratio");
  assert.equal(sessionCacheRatio(totals(-10, 5)), null, "negative denominator is invalid");
  assert.equal(sessionCacheRatio(totals(200, 50)), 0.25, "cached / prompt (R1/R3)");
  assert.equal(
    sessionCacheRatio(totals(200, 50)),
    cacheHitRatio(totals(200, 50)),
    "delegates to the Overview ratio (R3)",
  );
  assert.equal(sessionCacheRatio(totals(200, 0)), 0, "genuine zero is not a placeholder");

  // Rendered seam: the tile formats through formatPercent (R2/R3).
  assert.equal(formatPercent(sessionCacheRatio(null)), "—");
  assert.equal(formatPercent(sessionCacheRatio(totals(200, 50))), "25.0%");
});

test("requestThroughput returns null when inputs are missing or the interval is non-positive", () => {
  assert.equal(requestThroughput(null, 1000, 200), null);
  assert.equal(requestThroughput(usage({ outputTokens: 100 }), null, 200), null);
  assert.equal(requestThroughput(usage({ outputTokens: 100 }), 1000, null), null);
  assert.equal(requestThroughput(usage({ outputTokens: 100 }), Number.NaN, 200), null);
  assert.equal(requestThroughput(usage({ outputTokens: 100 }), 1000, Number.NaN), null);
  assert.equal(requestThroughput(usage({ outputTokens: null }), 1000, 200), null);
  assert.equal(requestThroughput(usage({ outputTokens: 100 }), 500, 500), null);
  assert.equal(requestThroughput(usage({ outputTokens: 100 }), 400, 500), null);
});

test("requestThroughput returns exact tokens per second for normal inputs", () => {
  assert.equal(requestThroughput(usage({ outputTokens: 100 }), 2500, 500), 50);
  assert.equal(requestThroughput(usage({ outputTokens: 1 }), 1000, 0), 1);
});

test("formatThroughput renders one decimal t/s or em dash", () => {
  assert.equal(formatThroughput(null), "—");
  assert.equal(formatThroughput(50), "50.0 t/s");
  assert.equal(formatThroughput(1.234), "1.2 t/s");
});

/* ------------------------------------------------------------------ derived session span */

test("sessionFirstRequestAt prefers payload and falls back to dated requests", () => {
  const requests = [
    request({ id: "a", timestamp: 100 }),
    request({ id: "b", timestamp: 50 }),
  ];
  assert.equal(sessionFirstRequestAt(sessionMetrics({ firstRequestAt: 25 }), requests), 25);
  assert.equal(sessionFirstRequestAt(sessionMetrics({ firstRequestAt: null }), requests), 50);
  assert.equal(sessionFirstRequestAt(undefined, requests), 50);
});

test("sessionLastRequestAt prefers payload and falls back to dated requests", () => {
  const requests = [
    request({ id: "a", timestamp: 100 }),
    request({ id: "b", timestamp: 50 }),
  ];
  assert.equal(sessionLastRequestAt(sessionMetrics({ lastRequestAt: 200 }), requests), 200);
  assert.equal(sessionLastRequestAt(null, requests), 100);
});

test("session span returns null when every request timestamp is absent", () => {
  const requests = [request({ id: "a" }), request({ id: "b" })];
  assert.equal(sessionFirstRequestAt(null, requests), null);
  assert.equal(sessionLastRequestAt(null, requests), null);
});

/* ------------------------------------------------------------------ derived session p90 */

test("sessionP90ElapsedMs prefers payload and falls back to nearest-rank", () => {
  const metrics = sessionMetrics({
    timing: {
      totalElapsed: { count: 10, medianMs: 50, p90Ms: 99 },
      waitMs: { count: 0, medianMs: null, p90Ms: null },
    },
  });
  const requests = Array.from({ length: 10 }, (_, i) =>
    request({
      id: `r${i}`,
      timing: { firstProgressMs: null, totalElapsedMs: (i + 1) * 10 },
    }),
  );
  assert.equal(sessionP90ElapsedMs(metrics, requests), 99);
  assert.equal(sessionP90ElapsedMs(sessionMetrics(), requests), 90);
  assert.equal(sessionP90ElapsedMs(sessionMetrics(), []), null);
  assert.equal(
    sessionP90ElapsedMs(
      sessionMetrics(),
      [request({ id: "only", timing: { firstProgressMs: null, totalElapsedMs: 123 } })],
    ),
    123,
  );
});

test("sessionP90WaitMs prefers payload and falls back to nearest-rank", () => {
  const metrics = sessionMetrics({
    timing: {
      totalElapsed: { count: 0, medianMs: null, p90Ms: null },
      waitMs: { count: 5, medianMs: 30, p90Ms: 80 },
    },
  });
  const requests = Array.from({ length: 5 }, (_, i) =>
    request({ id: `r${i}`, waitMs: (i + 1) * 10 }),
  );
  assert.equal(sessionP90WaitMs(metrics, requests), 80);
  assert.equal(sessionP90WaitMs(sessionMetrics(), requests), 50);
  assert.equal(sessionP90WaitMs(sessionMetrics(), []), null);
  assert.equal(sessionP90WaitMs(sessionMetrics(), [request({ id: "only", waitMs: 77 })]), 77);
});

/* --------------------------------------------------------- context splits (018 P3) */

test("buildContextSplits groups, sums, and sorts by raw modelId", () => {
  const requests = [
    request({
      id: "a",
      modelId: "gpt-4o",
      usage: usage({ promptTokens: 10, outputTokens: 5, totalTokens: 15 }),
    }),
    request({
      id: "b",
      modelId: "claude",
      usage: usage({ promptTokens: 20, outputTokens: 10, totalTokens: 30 }),
    }),
    request({
      id: "c",
      modelId: "gpt-4o",
      usage: usage({ promptTokens: 5, outputTokens: 5, totalTokens: 10 }),
    }),
  ];
  const rows = buildContextSplits(requests).models;
  assert.deepEqual(
    rows.map((r) => r.key),
    ["claude", "gpt-4o"],
  );
  const gpt = rows.find((r) => r.key === "gpt-4o");
  assert.equal(gpt?.promptTokens, 15);
  assert.equal(gpt?.outputTokens, 10);
  assert.equal(gpt?.totalTokens, 25);
  assert.equal(gpt?.cachedTokens, null);
});

test("buildContextSplits maps empty modelId to unknown and excludes null usage", () => {
  const requests = [
    request({
      id: "a",
      modelId: "",
      usage: usage({ promptTokens: 7, outputTokens: 3 }),
    }),
    request({ id: "b", modelId: "gpt-4o", usage: null }),
    request({
      id: "c",
      modelId: "gpt-4o",
      usage: usage({ promptTokens: 2, outputTokens: 1 }),
    }),
  ];
  const rows = buildContextSplits(requests).models;
  assert.equal(rows.length, 2);
  const unknown = rows.find((r) => r.key === "unknown");
  assert.equal(unknown?.promptTokens, 7);
  const gpt = rows.find((r) => r.key === "gpt-4o");
  assert.equal(gpt?.promptTokens, 2);
  assert.equal(gpt?.outputTokens, 1);
  assert.equal(gpt?.requestCount, 2, "null-usage request still counts in requestCount");
  assert.equal(gpt?.requestsWithUsage, 1);
});

/* ----------------------------------------------------- GREEN review polish L1 */

test("requestCacheRatio treats non-finite cachedTokens as invalid input", () => {
  assert.equal(
    requestCacheRatio(usage({ promptTokens: 10, cachedTokens: Number.POSITIVE_INFINITY })),
    null,
  );
  assert.equal(requestCacheRatio(usage({ promptTokens: 10, cachedTokens: Number.NaN })), null);
  assert.equal(formatRequestCache(null), "—");
});

/* ----------------------------------------------------- GREEN review polish L2 */

test("buildContextSplits drops rows whose every counter is null", () => {
  assert.deepEqual(
    buildContextSplits([
      request({ id: "only-null", modelId: "empty-model", usage: usage() }),
    ]).models,
    [],
  );

  const partial = buildContextSplits([
    request({ id: "keep", modelId: "has-cached", usage: usage({ cachedTokens: 1 }) }),
  ]).models;
  assert.equal(partial.length, 1);
  assert.equal(partial[0]?.key, "has-cached");
  assert.equal(partial[0]?.cachedTokens, 1);
  assert.equal(partial[0]?.promptTokens, null);
  assert.equal(partial[0]?.outputTokens, null);
  assert.equal(partial[0]?.totalTokens, null);

  const mixed = buildContextSplits([
    request({ id: "drop", modelId: "all-null", usage: usage() }),
    request({ id: "keep", modelId: "has-cached", usage: usage({ cachedTokens: 7 }) }),
  ]).models;
  assert.deepEqual(
    mixed.map((r) => r.key),
    ["has-cached"],
  );
});


/* --------------------------------------------------- card 014 Phase 3 join */

const JOIN_SESSION_ID = "cli-a1a1a1a1-0000-4000-8000-000000000001";
const JOIN_SDK_ID = "b2b2b2b2-0000-4000-8000-000000000002";

/** Payload shape served for Fixture A: three usage rows re-keyed to cli-<uuidA>. */
function joinedFixtureRequests(): RedactedRequest[] {
  const at = (iso: string): number => Date.parse(iso);
  return [
    request({
      id: `usage-${JOIN_SDK_ID}-join-a-event-1`,
      sessionId: JOIN_SESSION_ID,
      timestamp: at("2026-02-01T10:00:00.000Z"),
      modelId: "synthetic-model",
      usage: usage({
        promptTokens: 100,
        outputTokens: 20,
        totalTokens: 120,
        reasoningTokens: 5,
      }),
    }),
    request({
      id: "usage-1111111111111111",
      sessionId: JOIN_SESSION_ID,
      timestamp: at("2026-02-01T10:05:00.000Z"),
      modelId: "synthetic-model",
      usage: usage({
        promptTokens: 200,
        outputTokens: 40,
        totalTokens: 240,
        cachedTokens: 10,
      }),
    }),
    request({
      id: "usage-2222222222222222",
      sessionId: JOIN_SESSION_ID,
      timestamp: at("2026-02-01T10:10:00.000Z"),
      modelId: "synthetic-model-2",
      usage: usage({ promptTokens: 50, outputTokens: 10, totalTokens: 60 }),
    }),
  ];
}

test("Fixture A payload renders three trajectory rows, never the empty state (card 014)", async () => {
  const requests = joinedFixtureRequests();
  const rows = buildTrajectory(requests);
  assert.equal(rows.length, 3);
  assert.deepEqual(
    rows.map((row) => row.totalTokens),
    [120, 240, 60],
  );
  assert.equal(
    rows.every((row) => row.sessionId === JOIN_SESSION_ID),
    true,
  );

  const source = await readFile(
    join(WEB_ROOT, "components", "SessionTrajectory.tsx"),
    "utf8",
  );
  const emptyStateIndex = source.indexOf("No requests recorded for this session.");
  const rowsMapIndex = source.indexOf("rows.map((row) => (");
  assert.ok(emptyStateIndex > 0, "the empty state still exists for genuinely empty sessions");
  assert.ok(source.includes("rows.length === 0 ? ("), "the empty state is gated on zero rows");
  assert.ok(
    rowsMapIndex > emptyStateIndex,
    "non-empty rows render the list branch, not the empty state",
  );
});
