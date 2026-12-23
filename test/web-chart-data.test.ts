import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { join } from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";

import type {
  RedactedRequest,
  RedactedSession,
  SessionMetrics,
  SessionTokenSeriesPoint,
  TokenUsage,
} from "../src/web/lib/apiTypes.ts";
import {
  buildContextAddedSeries,
  buildContextGrowthSeries,
  buildContextRing,
  buildContextSplits,
  buildContextUsageSummary,
  buildSessionTokenSeries,
  buildSubagentSummary,
  buildTokenDistributionSeries,
  formatContextRingPercent,
  hasAnomalousCacheRatio,
  hasContextPoints,
  hasDistributionPoints,
  hasUsage,
  NO_CONTEXT_LIMIT_REASON,
  orderRequestsForTrajectory,
  SUBAGENT_ROW_CAP,
} from "../src/web/lib/chart-data.ts";
import { sessionCacheRatio } from "../src/web/lib/trajectory.ts";

/**
 * Phase 6 chart projection: mirrors `src/core/charts.ts` semantics without
 * importing it (DR-13). Gaps must stay `null`; the stacked-bar keys must match
 * `TokenUsage` exactly. The Recharts render itself is not tested here.
 */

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

/* ----------------------------------------------------------------- ordering */

test("trajectory order is chronological, null timestamps last, ties by id", () => {
  const ordered = orderRequestsForTrajectory([
    request({ id: "late", timestamp: 200 }),
    request({ id: "undated-b" }),
    request({ id: "early", timestamp: 100 }),
    request({ id: "undated-a" }),
    request({ id: "tie-b", timestamp: 200 }),
    request({ id: "tie-a", timestamp: 200 }),
  ]);

  assert.deepEqual(
    ordered.map((item) => item.id),
    ["early", "late", "tie-a", "tie-b", "undated-a", "undated-b"],
  );
});

test("ordering never mutates the input array", () => {
  const input = [request({ id: "b", timestamp: 2 }), request({ id: "a", timestamp: 1 })];
  const snapshot = input.map((item) => item.id);
  orderRequestsForTrajectory(input);
  assert.deepEqual(input.map((item) => item.id), snapshot);
});

/* ---------------------------------------------------------- context growth */

test("context growth keeps gaps null and resumes the cumulative total", () => {
  const series = buildContextGrowthSeries([
    request({ id: "a", timestamp: 1, usage: usage({ promptTokens: 100 }) }),
    request({ id: "b", timestamp: 2 }),
    request({ id: "c", timestamp: 3, usage: usage({ promptTokens: 250 }) }),
    request({ id: "d", timestamp: 4, usage: usage({ outputTokens: 10 }) }),
  ]);

  assert.deepEqual(
    series.map((point) => point.index),
    [1, 2, 3, 4],
  );
  assert.deepEqual(
    series.map((point) => point.promptTokens),
    [100, null, 250, null],
  );
  assert.deepEqual(
    series.map((point) => point.cumulativePromptTokens),
    [100, null, 350, null],
  );
  assert.equal(series[3]?.modelId, "gpt-4o");
});

test("context growth treats non-finite prompt counters as gaps", () => {
  const series = buildContextGrowthSeries([
    request({ id: "a", timestamp: 1, usage: usage({ promptTokens: Number.NaN }) }),
    request({ id: "b", timestamp: 2, usage: usage({ promptTokens: 5 }) }),
  ]);
  assert.deepEqual(
    series.map((point) => point.cumulativePromptTokens),
    [null, 5],
  );
});

test("an empty request list yields an empty series", () => {
  assert.deepEqual(buildContextGrowthSeries([]), []);
  assert.deepEqual(buildTokenDistributionSeries([]), []);
  assert.equal(hasUsage([]), false);
  assert.equal(hasContextPoints([]), false);
  assert.equal(hasDistributionPoints([]), false);
});

/* ------------------------------------------------------- token distribution */

test("token distribution uses exactly the TokenUsage counters", () => {
  const series = buildTokenDistributionSeries([
    request({
      id: "a",
      timestamp: 1,
      usage: usage({
        promptTokens: 10,
        outputTokens: 20,
        cachedTokens: 3,
        reasoningTokens: 4,
      }),
    }),
  ]);

  assert.equal(series.length, 1);
  assert.deepEqual(Object.keys(series[0] ?? {}).sort(), [
    "cachedTokens",
    "index",
    "modelId",
    "outputTokens",
    "promptTokens",
    "reasoningTokens",
  ]);
  assert.equal(Object.hasOwn(series[0] ?? {}, "totalTokens"), false, "no invented total key");
  assert.deepEqual(series[0], {
    index: 1,
    modelId: "gpt-4o",
    promptTokens: 10,
    outputTokens: 20,
    cachedTokens: 3,
    reasoningTokens: 4,
  });
});

test("a request without usage keeps every counter null, never zero", () => {
  const series = buildTokenDistributionSeries([request({ id: "a", timestamp: 1 })]);
  assert.deepEqual(series[0], {
    index: 1,
    modelId: "gpt-4o",
    promptTokens: null,
    outputTokens: null,
    cachedTokens: null,
    reasoningTokens: null,
  });
});

test("distribution predicate ignores prompt/cached-only counters (018 P3)", () => {
  const promptOnly = buildTokenDistributionSeries([
    request({
      id: "a",
      timestamp: 1,
      usage: usage({ promptTokens: 100, cachedTokens: 40 }),
    }),
  ]);
  assert.equal(hasDistributionPoints(promptOnly), false);
  assert.deepEqual(promptOnly[0], {
    index: 1,
    modelId: "gpt-4o",
    promptTokens: 100,
    outputTokens: null,
    cachedTokens: 40,
    reasoningTokens: null,
  });

  const outputOnly = buildTokenDistributionSeries([
    request({ id: "b", timestamp: 1, usage: usage({ outputTokens: 1 }) }),
  ]);
  assert.equal(hasDistributionPoints(outputOnly), true);
  const reasoningOnly = buildTokenDistributionSeries([
    request({ id: "c", timestamp: 1, usage: usage({ reasoningTokens: 1 }) }),
  ]);
  assert.equal(hasDistributionPoints(reasoningOnly), true);
});

test("non-finite counters become null while recorded ones survive", () => {
  const series = buildTokenDistributionSeries([
    request({
      id: "a",
      timestamp: 1,
      usage: usage({ promptTokens: Number.POSITIVE_INFINITY, outputTokens: 7 }),
    }),
  ]);
  assert.equal(series[0]?.promptTokens, null);
  assert.equal(series[0]?.outputTokens, 7);
});

/* ------------------------------------------------------------- predicates */
test("usage/predicate helpers distinguish absent counters from recorded ones", () => {
  assert.equal(hasUsage([request({ id: "a" }), request({ id: "b" })]), false);
  assert.equal(
    hasUsage([request({ id: "a" }), request({ id: "b", usage: usage() })]),
    true,
    "an empty usage object still means the storage reported a usage record",
  );

  const context = buildContextGrowthSeries([
    request({ id: "a", usage: usage({ promptTokens: 1 }) }),
  ]);
  assert.equal(hasContextPoints(context), true);

  const noContext = buildContextGrowthSeries([
    request({ id: "a", usage: usage({ outputTokens: 1 }) }),
  ]);
  assert.equal(hasContextPoints(noContext), false);
});

/* ------------------------------------------- context usage summary (018 P1) */

test("context usage summary is null when no request carries usage", () => {
  assert.equal(buildContextUsageSummary([]), null);
  assert.equal(
    buildContextUsageSummary([request({ id: "a" }), request({ id: "b" })]),
    null,
  );

  // An empty usage object still means storage reported a usage record.
  const empty = buildContextUsageSummary([request({ id: "a", usage: usage() })]);
  assert.notEqual(empty, null);
  assert.equal(empty?.requestCountWithUsage, 1);
  assert.equal(empty?.peakPromptTokens, null);
  assert.equal(empty?.firstPromptTokens, null);
  assert.equal(empty?.lastPromptTokens, null);
  assert.equal(empty?.promptTokens, null);
  assert.equal(empty?.cachedPromptTokens, null);
  assert.equal(empty?.freshPromptTokens, null);
  assert.equal(empty?.cacheHitRatio, null);
  assert.equal(empty?.totalTokens, null);
});

test("context usage summary locates first, peak and last across one gap", () => {
  const requests = [
    request({
      id: "d",
      timestamp: 4,
      modelId: "m1",
      usage: usage({ promptTokens: 150 }),
    }),
    request({ id: "b", timestamp: 2 }),
    request({
      id: "a",
      timestamp: 1,
      modelId: "m1",
      usage: usage({
        promptTokens: 100,
        outputTokens: 10,
        totalTokens: 110,
        cachedTokens: 20,
        reasoningTokens: 4,
      }),
    }),
    request({
      id: "c",
      timestamp: 3,
      modelId: "m2",
      usage: usage({
        promptTokens: 400,
        outputTokens: 50,
        totalTokens: 450,
        cachedTokens: 100,
        reasoningTokens: 6,
      }),
    }),
  ];

  const summary = buildContextUsageSummary(requests);
  assert.notEqual(summary, null);
  assert.equal(summary?.requestCountWithUsage, 3);
  assert.equal(summary?.peakPromptTokens, 400);
  assert.equal(summary?.peakIndex, 3);
  assert.equal(summary?.firstPromptTokens, 100);
  assert.equal(summary?.firstIndex, 1);
  assert.equal(summary?.lastPromptTokens, 150);
  assert.equal(summary?.lastIndex, 4);
  assert.equal(summary?.promptTokens, 650);
  assert.equal(summary?.cachedPromptTokens, 120);
  assert.equal(summary?.freshPromptTokens, 530);
  assert.equal(summary?.outputTokens, 60);
  assert.equal(summary?.reasoningTokens, 10);
  assert.equal(summary?.totalTokens, 560);
  assert.equal(summary?.cacheHitRatio, 120 / 650);

  // Same guard and formula as the Overview ratio over the same totals.
  assert.equal(
    summary?.cacheHitRatio,
    sessionCacheRatio({
      promptTokens: 650,
      outputTokens: 60,
      totalTokens: 560,
      cachedTokens: 120,
      reasoningTokens: 10,
    }),
  );

  // Deterministic: two calls produce deep-equal summaries.
  assert.deepEqual(buildContextUsageSummary(requests), summary);
});

test("context usage summary floors fresh prompt at zero on cached > prompt", () => {
  const summary = buildContextUsageSummary([
    request({
      id: "a",
      timestamp: 1,
      usage: usage({ promptTokens: 40, cachedTokens: 100 }),
    }),
  ]);

  assert.equal(summary?.promptTokens, 40);
  assert.equal(summary?.cachedPromptTokens, 100);
  assert.equal(summary?.freshPromptTokens, 0, "fresh is floored, never negative");

  const series = buildContextAddedSeries([
    request({
      id: "a",
      timestamp: 1,
      usage: usage({ promptTokens: 40, cachedTokens: 100 }),
    }),
  ]);
  assert.equal(series[0]?.freshTokens, 0);
});

test("context usage summary keeps cachedPromptTokens null until it is reported", () => {
  const unreported = buildContextUsageSummary([
    request({ id: "a", timestamp: 1, usage: usage({ promptTokens: 100 }) }),
    request({ id: "b", timestamp: 2, usage: usage({ promptTokens: 50 }) }),
  ]);
  assert.equal(unreported?.promptTokens, 150);
  assert.equal(unreported?.cachedPromptTokens, null);
  assert.equal(unreported?.freshPromptTokens, 150);
  assert.equal(unreported?.cacheHitRatio, 0);

  const reportedZero = buildContextUsageSummary([
    request({ id: "a", timestamp: 1, usage: usage({ promptTokens: 100 }) }),
    request({
      id: "b",
      timestamp: 2,
      usage: usage({ promptTokens: 50, cachedTokens: 0 }),
    }),
  ]);
  assert.equal(reportedZero?.cachedPromptTokens, 0, "a reported zero stays a real zero");
});

test("context usage summary yields a null ratio when prompt tokens total zero", () => {
  const summary = buildContextUsageSummary([
    request({
      id: "a",
      timestamp: 1,
      usage: usage({ promptTokens: 0, cachedTokens: 0 }),
    }),
  ]);

  assert.equal(summary?.promptTokens, 0);
  assert.equal(summary?.cacheHitRatio, null);
  assert.equal(
    sessionCacheRatio({
      promptTokens: 0,
      outputTokens: 0,
      totalTokens: 0,
      cachedTokens: 0,
      reasoningTokens: 0,
    }),
    null,
  );
});

/* -------------------------------------------- context added series (018 P1) */

test("context added series follows trajectory order and keeps null gaps", () => {
  const requests = [
    request({
      id: "late",
      timestamp: 30,
      modelId: "m2",
      usage: usage({ promptTokens: 400, cachedTokens: 100 }),
    }),
    request({ id: "gap", timestamp: 20, modelId: "m2" }),
    request({
      id: "early",
      timestamp: 10,
      modelId: "m1",
      usage: usage({ promptTokens: 100, cachedTokens: 20 }),
    }),
    request({ id: "undated", modelId: "m3" }),
  ];

  const series = buildContextAddedSeries(requests);
  assert.deepEqual(
    series.map((point) => point.index),
    [1, 2, 3, 4],
  );
  assert.deepEqual(
    series.map((point) => point.modelId),
    orderRequestsForTrajectory(requests).map((item) => item.modelId),
  );
  assert.deepEqual(series[0], {
    index: 1,
    modelId: "m1",
    promptTokens: 100,
    cachedTokens: 20,
    freshTokens: 80,
  });
  assert.deepEqual(series[1], {
    index: 2,
    modelId: "m2",
    promptTokens: null,
    cachedTokens: null,
    freshTokens: null,
  });
  assert.deepEqual(series[2], {
    index: 3,
    modelId: "m2",
    promptTokens: 400,
    cachedTokens: 100,
    freshTokens: 300,
  });
  assert.deepEqual(series[3], {
    index: 4,
    modelId: "m3",
    promptTokens: null,
    cachedTokens: null,
    freshTokens: null,
  });

  // When prompt and cached are both present, cached + fresh === prompt.
  for (const point of series) {
    if (point.promptTokens !== null && point.cachedTokens !== null) {
      assert.equal((point.freshTokens ?? 0) + point.cachedTokens, point.promptTokens);
    }
  }

  assert.deepEqual(buildContextAddedSeries(requests), series);
});

test("context added series treats non-finite counters as gaps, never zero", () => {
  const series = buildContextAddedSeries([
    request({
      id: "a",
      timestamp: 1,
      usage: usage({ promptTokens: Number.NaN, cachedTokens: Number.POSITIVE_INFINITY }),
    }),
    request({
      id: "b",
      timestamp: 2,
      usage: usage({ promptTokens: 50, cachedTokens: Number.NaN }),
    }),
  ]);

  assert.deepEqual(series[0], {
    index: 1,
    modelId: "gpt-4o",
    promptTokens: null,
    cachedTokens: null,
    freshTokens: null,
  });
  assert.equal(series[1]?.promptTokens, 50);
  assert.equal(series[1]?.cachedTokens, null);
  assert.equal(series[1]?.freshTokens, 50);
});

/* ------------------------------------------- context usage reconciliation (018 P2) */

test("context summary cards reconcile cached + fresh = prompt when a row reports no cached counter", () => {
  const requests = [
    request({
      id: "a",
      timestamp: 1,
      usage: usage({ promptTokens: 100, cachedTokens: 20 }),
    }),
    request({ id: "b", timestamp: 2, usage: usage({ promptTokens: 50 }) }),
    request({
      id: "c",
      timestamp: 3,
      usage: usage({ promptTokens: 30, cachedTokens: 10 }),
    }),
  ];
  const summary = buildContextUsageSummary(requests);

  assert.equal(summary?.promptTokens, 180);
  assert.equal(summary?.cachedPromptTokens, 30);
  assert.equal(summary?.freshPromptTokens, 150);
  assert.equal(
    (summary?.cachedPromptTokens ?? 0) + (summary?.freshPromptTokens ?? 0),
    summary?.promptTokens,
    "Cached + Fresh reconciles to Prompt even with a cached-null row",
  );
});

test("context summary fresh prompt sums per-request floors", () => {
  const summary = buildContextUsageSummary([
    request({
      id: "a",
      timestamp: 1,
      usage: usage({ promptTokens: 40, cachedTokens: 100 }),
    }),
    request({
      id: "b",
      timestamp: 2,
      usage: usage({ promptTokens: 10, cachedTokens: 0 }),
    }),
  ]);

  assert.equal(summary?.promptTokens, 50);
  assert.equal(summary?.cachedPromptTokens, 100);
  assert.equal(
    summary?.freshPromptTokens,
    10,
    "per-request floor is 0 + 10, not the aggregate max(0, 50 - 100)",
  );
});

/* ------------------------------------------------ context splits (018 P2) */

test("context splits group models and agents deterministically", () => {
  const requests = [
    request({
      id: "a",
      timestamp: 1,
      modelId: "m-b",
      agentId: "agent-b",
      usage: usage({ promptTokens: 100, cachedTokens: 40 }),
    }),
    request({
      id: "b",
      timestamp: 2,
      modelId: "m-a",
      agentId: "agent-a",
      usage: usage({ promptTokens: 50 }),
    }),
    request({
      id: "c",
      timestamp: 3,
      modelId: "",
      agentId: null,
      usage: usage({ promptTokens: 30, cachedTokens: 10 }),
    }),
    request({ id: "d", timestamp: 4, modelId: "m-b", agentId: null }),
    request({
      id: "e",
      timestamp: 5,
      modelId: "m-only-output",
      agentId: "agent-b",
      usage: usage({ outputTokens: 5, totalTokens: 12 }),
    }),
    request({
      id: "f",
      timestamp: 6,
      modelId: "m-all-null",
      agentId: "agent-null",
      usage: usage(),
    }),
  ];

  const splits = buildContextSplits(requests);
  assert.deepEqual(buildContextSplits(requests), splits, "two calls are deep-equal");
  assert.deepEqual(
    buildContextSplits([...requests].reverse()),
    splits,
    "grouping/sort is independent of input order and summary builders",
  );

  assert.deepEqual(splits.models, [
    {
      key: "m-a",
      requestCount: 1,
      requestsWithUsage: 1,
      promptTokens: 50,
      cachedTokens: null,
      outputTokens: null,
      totalTokens: null,
    },
    {
      key: "m-b",
      requestCount: 2,
      requestsWithUsage: 1,
      promptTokens: 100,
      cachedTokens: 40,
      outputTokens: null,
      totalTokens: null,
    },
    {
      key: "m-only-output",
      requestCount: 1,
      requestsWithUsage: 1,
      promptTokens: null,
      cachedTokens: null,
      outputTokens: 5,
      totalTokens: 12,
    },
    {
      key: "unknown",
      requestCount: 1,
      requestsWithUsage: 1,
      promptTokens: 30,
      cachedTokens: 10,
      outputTokens: null,
      totalTokens: null,
    },
  ]);
  assert.equal(
    splits.models.some((row) => row.key === "m-all-null"),
    false,
    "rows whose every counter is null are dropped",
  );
  assert.equal(
    splits.models[0]?.cachedTokens,
    null,
    "cached-null rows are preserved",
  );
  assert.equal(
    splits.models[2]?.promptTokens,
    null,
    "a prompt-null row with output usage is preserved",
  );

  assert.deepEqual(splits.agents, [
    {
      key: "agent-a",
      requestCount: 1,
      requestsWithUsage: 1,
      promptTokens: 50,
      cachedTokens: null,
      outputTokens: null,
      totalTokens: null,
    },
    {
      key: "agent-b",
      requestCount: 2,
      requestsWithUsage: 2,
      promptTokens: 100,
      cachedTokens: 40,
      outputTokens: 5,
      totalTokens: 12,
    },
    {
      key: null,
      requestCount: 2,
      requestsWithUsage: 1,
      promptTokens: 30,
      cachedTokens: 10,
      outputTokens: null,
      totalTokens: null,
    },
  ]);
  assert.equal(
    splits.agents.some((row) => row.key === "agent-null"),
    false,
    "agent rows whose every counter is null are dropped",
  );
});

test("context splits emit the (no agent) row only for an agentless usage request", () => {
  const withAgentlessUsage = buildContextSplits([
    request({
      id: "a",
      agentId: "agent-1",
      usage: usage({ promptTokens: 10, cachedTokens: 2 }),
    }),
    request({ id: "b", agentId: null, usage: usage({ promptTokens: 5 }) }),
  ]);
  assert.deepEqual(
    withAgentlessUsage.agents.map((row) => row.key),
    ["agent-1", null],
  );
  assert.equal(withAgentlessUsage.agents[1]?.promptTokens, 5);
  assert.equal(withAgentlessUsage.agents[1]?.cachedTokens, null);

  const allWithAgent = buildContextSplits([
    request({
      id: "a",
      agentId: "agent-1",
      usage: usage({ promptTokens: 10, cachedTokens: 2 }),
    }),
    request({
      id: "b",
      agentId: "agent-2",
      usage: usage({ promptTokens: 20 }),
    }),
  ]);
  assert.equal(allWithAgent.agents.some((row) => row.key === null), false);

  const agentlessWithoutUsage = buildContextSplits([
    request({
      id: "a",
      agentId: "agent-1",
      usage: usage({ promptTokens: 10 }),
    }),
    request({ id: "b", agentId: null }),
  ]);
  assert.equal(
    agentlessWithoutUsage.agents.some((row) => row.key === null),
    false,
    "an agentless request without usage does not create a (no agent) row",
  );

  const agentlessAllNullUsage = buildContextSplits([
    request({
      id: "a",
      agentId: "agent-1",
      usage: usage({ promptTokens: 10 }),
    }),
    request({ id: "b", agentId: null, usage: usage() }),
  ]);
  assert.equal(
    agentlessAllNullUsage.agents.some((row) => row.key === null),
    false,
    "an agentless usage object with every counter null creates no (no agent) row",
  );
});

test("hasAnomalousCacheRatio flags cached > prompt rows and tolerates missing metrics (018 P2)", () => {
  const anomalous = request({
    id: "a",
    usage: usage({ promptTokens: 40, cachedTokens: 100 }),
  });
  const normal = request({
    id: "b",
    usage: usage({ promptTokens: 100, cachedTokens: 40 }),
  });

  assert.equal(hasAnomalousCacheRatio([anomalous], null), true);
  assert.equal(hasAnomalousCacheRatio([normal], null), false);
  assert.equal(hasAnomalousCacheRatio([], null), false);
  assert.equal(hasAnomalousCacheRatio([request({ id: "c" })], null), false);
  assert.doesNotThrow(() => hasAnomalousCacheRatio([normal], null));
  assert.equal(hasAnomalousCacheRatio([normal], undefined), false);

  const metrics: SessionMetrics = {
    sessionId: "session-1",
    requestCount: 1,
    modelIds: ["gpt-4o"],
    hasTokenUsage: true,
    usage: {
      promptTokens: 10,
      outputTokens: 0,
      totalTokens: 10,
      cachedTokens: 20,
      reasoningTokens: 0,
    },
    tokenTotal: 10,
    timing: {
      totalElapsed: { count: 0, medianMs: null, p90Ms: null },
      waitMs: { count: 0, medianMs: null, p90Ms: null },
    },
    models: [],
    daily: [],
    activeDays: 1,
    firstRequestAt: null,
    lastRequestAt: null,
  };
  assert.equal(
    hasAnomalousCacheRatio([normal], metrics),
    true,
    "a metrics-level anomaly is detected without a request-level one",
  );
  assert.equal(hasAnomalousCacheRatio([normal], { ...metrics, usage: null }), false);
});

/* ------------------------------------------- context ring (card 019 P1) */

test("context ring computes peak percent from the peak request's maxInputTokens", () => {
  const requests = [
    request({
      id: "low",
      timestamp: 1,
      usage: usage({ promptTokens: 1000 }),
      modelLimits: { maxInputTokens: 9000 },
    }),
    request({
      id: "peak",
      timestamp: 2,
      usage: usage({ promptTokens: 64000 }),
      modelLimits: { maxInputTokens: 128000, maxContextWindowTokens: 136192 },
    }),
  ];
  const summary = buildContextUsageSummary(requests);
  assert.ok(summary);
  const ring = buildContextRing(summary);
  assert.deepEqual(ring, {
    percent: 0.5,
    limit: 128000,
    overLimit: false,
    reason: null,
  });
  const ordered = orderRequestsForTrajectory(requests);
  assert.equal(
    summary.peakContextLimit,
    ordered[(summary.peakIndex ?? 1) - 1]?.modelLimits?.maxInputTokens,
  );

  // The denominator is ALWAYS maxInputTokens, never maxContextWindowTokens.
  const atLimitRequests = [
    request({
      id: "at-limit",
      timestamp: 1,
      usage: usage({ promptTokens: 128000 }),
      modelLimits: { maxInputTokens: 128000, maxContextWindowTokens: 136192 },
    }),
  ];
  const atLimit = buildContextRing(buildContextUsageSummary(atLimitRequests));
  assert.equal(atLimit.percent, 1);
  assert.equal(atLimit.limit, 128000);
  assert.equal(atLimit.overLimit, false);
  assert.equal(atLimit.reason, null);
});

test("context summary peakContextLimit is the limit of the request at peakIndex", () => {
  const requests = [
    request({
      id: "a",
      timestamp: 1,
      usage: usage({ promptTokens: 64000 }),
      modelLimits: { maxInputTokens: 128000 },
    }),
    request({
      id: "b",
      timestamp: 2,
      usage: usage({ promptTokens: 90000 }),
      modelLimits: { maxInputTokens: 200000 },
    }),
    // Tie on the peak prompt: the strict `>` rule keeps the first peak (b).
    request({
      id: "c",
      timestamp: 3,
      usage: usage({ promptTokens: 90000 }),
      modelLimits: { maxInputTokens: 999999 },
    }),
  ];
  const summary = buildContextUsageSummary(requests);
  assert.ok(summary);
  const ordered = orderRequestsForTrajectory(requests);
  const peakRequest = ordered[(summary.peakIndex ?? 0) - 1];
  assert.equal(summary.peakIndex, 2);
  assert.equal(summary.peakContextLimit, 200000);
  assert.equal(summary.peakContextLimit, peakRequest?.modelLimits?.maxInputTokens);

  // Single source: buildContextRing reads summary.peakContextLimit; the peak
  // request is never re-derived from the requests array.
  const ring = buildContextRing(summary);
  assert.equal(ring.limit, 200000);
  assert.equal(ring.percent, 90000 / 200000);
});

test("context ring keeps the real over-limit ratio with an overLimit flag", () => {
  const requests = [
    request({
      id: "over",
      timestamp: 1,
      usage: usage({ promptTokens: 150000 }),
      modelLimits: { maxInputTokens: 128000, maxContextWindowTokens: 136192 },
    }),
  ];
  const ring = buildContextRing(buildContextUsageSummary(requests));
  assert.equal(ring.percent, 150000 / 128000);
  assert.equal(ring.limit, 128000);
  assert.equal(ring.overLimit, true);
  assert.equal(ring.reason, null);
  assert.equal(formatContextRingPercent(ring.percent ?? 0), "117%");
});

test("context ring falls back honestly when no input limit is recorded", () => {
  const windowOnly = [
    request({
      id: "window-only",
      timestamp: 1,
      usage: usage({ promptTokens: 64000 }),
      modelLimits: { maxContextWindowTokens: 136192 },
    }),
  ];
  const summary = buildContextUsageSummary(windowOnly);
  assert.equal(NO_CONTEXT_LIMIT_REASON, "No context limit was recorded for this session.");
  assert.deepEqual(buildContextRing(summary), {
    percent: null,
    limit: null,
    overLimit: false,
    reason: NO_CONTEXT_LIMIT_REASON,
  });
  assert.equal(summary?.peakContextLimit, null);

  // A lower request's limit is never borrowed for the peak request.
  const mixed = [
    request({
      id: "low",
      timestamp: 1,
      usage: usage({ promptTokens: 10 }),
      modelLimits: { maxInputTokens: 100 },
    }),
    request({ id: "peak", timestamp: 2, usage: usage({ promptTokens: 900 }) }),
  ];
  assert.equal(buildContextUsageSummary(mixed)?.peakContextLimit, null);
  const mixedRing = buildContextRing(buildContextUsageSummary(mixed));
  assert.equal(mixedRing.percent, null);
  assert.equal(mixedRing.limit, null);
  assert.equal(mixedRing.reason, NO_CONTEXT_LIMIT_REASON);

  assert.deepEqual(buildContextRing(null), {
    percent: null,
    limit: null,
    overLimit: false,
    reason: NO_CONTEXT_LIMIT_REASON,
  });
  assert.deepEqual(buildContextRing(summary), {
    percent: null,
    limit: null,
    overLimit: false,
    reason: NO_CONTEXT_LIMIT_REASON,
  });
  assert.equal(buildContextUsageSummary([]), null);
});

test("context ring percent text rounds half down to whole percent", () => {
  assert.equal(formatContextRingPercent(0.125), "12%");
  assert.equal(formatContextRingPercent(0.126), "13%");
  assert.equal(formatContextRingPercent(0), "0%");
  assert.equal(formatContextRingPercent(0.5), "50%");
  assert.equal(formatContextRingPercent(1), "100%");
  assert.equal(formatContextRingPercent(1.005), "100%");
  assert.equal(formatContextRingPercent(1.171875), "117%");
  assert.equal(formatContextRingPercent(Number.NaN), "—");
});

/* ------------------------------------------- session subagents (card 019 P2) */

function childSession(
  id: string,
  tokenTotal: number | null,
  requestCount = 1,
  title = `Child ${id}`,
): RedactedSession {
  return {
    id,
    workspaceHash: "00000000000000000000000000000000",
    projectPath: null,
    title,
    createdAt: null,
    lastActivityAt: null,
    initialLocation: null,
    requesterUsername: null,
    responderUsername: null,
    requestCount,
    modelIds: [],
    hasTokenUsage: tokenTotal !== null,
    tokenTotal,
    originStore: null,
    parentId: null,
    childIds: [],
    diagnostics: [],
  };
}

test("subagent summary ranks children by tokenTotal desc then id code-unit", () => {
  const summary = buildSubagentSummary(
    [
      childSession("child-b", 100, 2, "Beta"),
      childSession("child-a", 500, 4, "Alpha"),
      childSession("child-d", 500, 3, "Delta"),
      childSession("child-c", 300, 1, "Gamma"),
    ],
    0,
  );
  assert.equal(summary.linkedCount, 4);
  assert.equal(summary.unresolvedCount, 0);
  assert.equal(summary.totalCount, 4);
  assert.equal(summary.hiddenCount, 0);
  assert.deepEqual(
    summary.rows.map((row) => row.id),
    ["child-a", "child-d", "child-c", "child-b"],
    "ties by tokenTotal break by id ascending (code-unit)",
  );
  assert.deepEqual(summary.rows[0], {
    id: "child-a",
    title: "Alpha",
    tokenTotal: 500,
    requestCount: 4,
  });
});

test("subagent summary sorts null tokenTotal last and keeps titles verbatim", () => {
  const summary = buildSubagentSummary(
    [
      childSession("null-b", null, 0, "<synthetic child title>"),
      childSession("positive", 10, 1, "Kept as-is"),
      childSession("null-a", null, 0, "Another"),
    ],
    0,
  );
  assert.deepEqual(
    summary.rows.map((row) => row.id),
    ["positive", "null-a", "null-b"],
  );
  assert.equal(summary.rows[0]?.title, "Kept as-is");
  assert.equal(summary.rows[2]?.tokenTotal, null);
});

test("subagent summary caps rows at 12 with honest hidden and total counts", () => {
  assert.equal(SUBAGENT_ROW_CAP, 12);
  const children = Array.from({ length: 15 }, (_, index) =>
    childSession(`child-${String(index).padStart(2, "0")}`, (index + 1) * 100, index + 1),
  );
  const summary = buildSubagentSummary(children, 2);
  assert.equal(summary.linkedCount, 15);
  assert.equal(summary.unresolvedCount, 2);
  assert.equal(summary.totalCount, 17, "M = children.length + unresolvedChildCount");
  assert.equal(summary.rows.length, 12);
  assert.equal(summary.hiddenCount, 3);
  assert.equal(summary.rows[0]?.id, "child-14");
  assert.equal(summary.rows[11]?.id, "child-03");
  assert.deepEqual(buildSubagentSummary(children, 2), summary, "deterministic");
});

test("subagent summary renders the empty state counts without inventing rows", () => {
  assert.deepEqual(buildSubagentSummary([], 0), {
    linkedCount: 0,
    unresolvedCount: 0,
    totalCount: 0,
    hiddenCount: 0,
    rows: [],
  });
  assert.deepEqual(buildSubagentSummary([], 3), {
    linkedCount: 0,
    unresolvedCount: 3,
    totalCount: 3,
    hiddenCount: 0,
    rows: [],
  });
});

test("context ring prefers the CLI session contextTokenLimit over the peak request limit (019 P3)", () => {
  const requests = [
    request({
      id: "a",
      timestamp: 1,
      usage: usage({ promptTokens: 50000 }),
      modelLimits: { maxInputTokens: 100000 },
    }),
  ];
  const summary = buildContextUsageSummary(requests);
  const ring = buildContextRing(summary, 200000);
  assert.deepEqual(ring, {
    percent: 0.25,
    limit: 200000,
    overLimit: false,
    reason: null,
  });
  // Absent/invalid session limit falls back to the peak request limit.
  assert.equal(buildContextRing(summary, null).limit, 100000);
  assert.equal(buildContextRing(summary, 0).limit, 100000);
  assert.equal(buildContextRing(summary, Number.NaN).limit, 100000);

  const over = buildContextRing(summary, 25000);
  assert.equal(over.percent, 2);
  assert.equal(over.overLimit, true);

  const bare = [request({ id: "b", timestamp: 1, usage: usage({ promptTokens: 10 }) })];
  assert.equal(
    buildContextRing(buildContextUsageSummary(bare), null).reason,
    NO_CONTEXT_LIMIT_REASON,
  );
});

/* --------------------------------------------------------- component contract */

test("SessionCharts renders both series with null gaps and no data fetch", async () => {
  const source = await readFile(
    join(WEB_ROOT, "components", "SessionCharts.tsx"),
    "utf8",
  );

  assert.ok(source.includes("buildContextGrowthSeries"));
  assert.ok(source.includes("buildTokenDistributionSeries"));
  assert.ok(source.includes("connectNulls={false}"));
  assert.ok(source.includes('stackId="tokens"'));
  assert.ok(source.includes('role="img"'));
  assert.ok(source.includes("aria-label={contextSummary}"));
  assert.ok(source.includes("aria-label={tokenSummary}"));
  assert.ok(source.includes('aria-expanded={expanded}'));
  // Card 018 P3: prompt/cached bars moved to the context panel strip.
  assert.ok(source.includes('dataKey="outputTokens"'));
  assert.ok(source.includes('dataKey="reasoningTokens"'));
  assert.equal(source.includes('dataKey="promptTokens"'), false);
  assert.equal(source.includes('dataKey="cachedTokens"'), false);
  assert.equal(/\.session\(|client\.|fetch\(/.test(source), false, "charts never fetch");
  assert.equal(/localStorage|sessionStorage/.test(source), false);
});

test("all three Recharts y-axes tick compactly with no negative left margin (022 smoke)", async () => {
  const charts = await readFile(
    join(WEB_ROOT, "components", "SessionCharts.tsx"),
    "utf8",
  );
  const panel = await readFile(
    join(WEB_ROOT, "components", "SessionContextPanel.tsx"),
    "utf8",
  );

  // Owner smoke fix (plan 022): the Context growth line, the Token
  // distribution bars and the Prompt-per-request bars all format y ticks
  // compactly so wide values fit the axis width.
  assert.equal(charts.match(/tickFormatter=\{formatAxisTokens\}/g)?.length, 2);
  assert.equal(panel.match(/tickFormatter=\{formatAxisTokens\}/g)?.length, 1);

  for (const [name, source] of [
    ["SessionCharts.tsx", charts],
    ["SessionContextPanel.tsx", panel],
  ] as const) {
    assert.ok(source.includes("formatAxisTokens"), `${name} wires the compact formatter`);
    assert.equal(source.includes("left: -18"), false, `${name} keeps no negative left margin`);
    assert.ok(
      source.includes("margin={{ top: 8, right: 8, bottom: 8, left: 0 }}"),
      `${name} pins the left margin at 0`,
    );
    // Exact values stay in tools/summaries via formatTokens.
    assert.ok(source.includes("formatTokens("), `${name} keeps exact value formatting`);
  }
});

test("SessionTrajectory hosts the Phase 6 panels without logging the digest", async () => {
  const source = await readFile(
    join(WEB_ROOT, "components", "SessionTrajectory.tsx"),
    "utf8",
  );

  // Header path, child accordion, recommendations/guardrails/digest panels.
  assert.ok(source.includes("title={session.projectPath ?? undefined}"));
  assert.ok(source.includes("aria-expanded={childrenOpen}"));
  assert.ok(source.includes("unresolved agent link"));
  assert.ok(source.includes(".recommendations("));
  assert.ok(source.includes(".guardrails("));
  assert.ok(source.includes(".digest("));
  assert.ok(source.includes("Copy digest"));
  assert.ok(source.includes("Copy review prompt"));
  assert.ok(source.includes("<SessionCharts requests={detail.requests} />"));
  assert.equal(/console\./.test(source), false, "digest/clipboard text must never be logged");
  assert.equal(/localStorage|sessionStorage/.test(source), false);
});

/* --------------------------------------- overview per-session series (R3) */

function seriesPoint(
  overrides: Partial<SessionTokenSeriesPoint> & { sessionId: string },
): SessionTokenSeriesPoint {
  return {
    startedAt: null,
    tokenTotal: null,
    requestCount: 0,
    ...overrides,
  };
}

test("session series sorts ascending by start with unstarted sessions last", () => {
  const series = buildSessionTokenSeries([
    seriesPoint({ sessionId: "undated-b" }),
    seriesPoint({ sessionId: "late", startedAt: Date.UTC(2026, 0, 5, 10, 30) }),
    seriesPoint({ sessionId: "early", startedAt: Date.UTC(2025, 11, 1, 8, 0) }),
    seriesPoint({ sessionId: "undated-a" }),
    seriesPoint({ sessionId: "tie-b", startedAt: Date.UTC(2026, 0, 5, 10, 30) }),
    seriesPoint({ sessionId: "tie-a", startedAt: Date.UTC(2026, 0, 5, 10, 30) }),
  ]);

  assert.deepEqual(
    series.map((point) => point.sessionId),
    ["early", "late", "tie-a", "tie-b", "undated-a", "undated-b"],
  );
  assert.deepEqual(
    series.map((point) => point.index),
    [1, 2, 3, 4, 5, 6],
  );

  // Unstarted sessions tick as an em dash and keep an honest tooltip label.
  const undated = series.at(-1);
  assert.equal(undated?.label, "—");
  assert.equal(undated?.startedLabel, "start date n/a");
  assert.equal(undated?.startedAt, null);
});

test("session series keeps a null token total as a gap, never zero", () => {
  const series = buildSessionTokenSeries([
    seriesPoint({
      sessionId: "with-usage",
      startedAt: Date.UTC(2026, 0, 5, 10, 30),
      tokenTotal: 1_234,
      requestCount: 7,
    }),
    seriesPoint({
      sessionId: "no-usage",
      startedAt: Date.UTC(2026, 0, 6, 9, 15),
      tokenTotal: null,
      requestCount: 2,
    }),
    seriesPoint({
      sessionId: "zero-usage",
      startedAt: Date.UTC(2026, 0, 7, 9, 15),
      tokenTotal: 0,
      requestCount: 1,
    }),
  ]);

  assert.deepEqual(
    series.map((point) => point.tokenTotal),
    [1_234, null, 0],
  );
  assert.equal(series[0]?.label, "01-05");
  assert.equal(series[0]?.startedLabel, "2026-01-05 10:30 UTC");
  assert.equal(series[1]?.startedLabel, "2026-01-06 09:15 UTC");
  assert.equal(series[2]?.tokenTotal, 0, "a recorded zero stays a real zero");
});

test("session series tolerates non-finite counters and never mutates input", () => {
  const input = [
    seriesPoint({
      sessionId: "a",
      startedAt: Date.UTC(2026, 0, 1),
      tokenTotal: Number.POSITIVE_INFINITY,
      requestCount: Number.NaN,
    }),
  ];

  const series = buildSessionTokenSeries(input);

  assert.equal(series[0]?.tokenTotal, null);
  assert.equal(series[0]?.requestCount, 0);
  assert.equal(input[0]?.tokenTotal, Number.POSITIVE_INFINITY, "input is untouched");
  assert.deepEqual(buildSessionTokenSeries([]), []);
});

/* --------------------------------------------------- card 014 Phase 3 join */

const JOIN_SESSION_ID = "cli-a1a1a1a1-0000-4000-8000-000000000001";

/** Payload shape served for Fixture A: three usage rows re-keyed to cli-<uuidA>. */
function joinedFixtureRequests(): RedactedRequest[] {
  const at = (iso: string): number => Date.parse(iso);
  return [
    request({
      id: "usage-join-a-1",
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
      id: "usage-join-a-2",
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
      id: "usage-join-a-3",
      sessionId: JOIN_SESSION_ID,
      timestamp: at("2026-02-01T10:10:00.000Z"),
      modelId: "synthetic-model-2",
      usage: usage({ promptTokens: 50, outputTokens: 10, totalTokens: 60 }),
    }),
  ];
}

test("Fixture A joined requests feed both chart series with usage (card 014)", async () => {
  const requests = joinedFixtureRequests();
  assert.equal(hasUsage(requests), true);

  const context = buildContextGrowthSeries(requests);
  assert.deepEqual(
    context.map((point) => point.cumulativePromptTokens),
    [100, 300, 350],
  );
  assert.equal(hasContextPoints(context), true);

  const distribution = buildTokenDistributionSeries(requests);
  assert.deepEqual(
    distribution.map((point) => point.promptTokens),
    [100, 200, 50],
  );
  assert.deepEqual(
    distribution.map((point) => point.outputTokens),
    [20, 40, 10],
  );
  assert.deepEqual(
    distribution.map((point) => point.cachedTokens),
    [null, 10, null],
  );
  assert.equal(hasDistributionPoints(distribution), true);

  const source = await readFile(
    join(WEB_ROOT, "components", "SessionTrajectory.tsx"),
    "utf8",
  );
  assert.ok(source.includes("<SessionCharts requests={detail.requests} />"));
});
