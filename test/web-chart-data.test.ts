import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { join } from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";

import type { RedactedRequest, SessionTokenSeriesPoint, TokenUsage } from "../src/web/lib/apiTypes.ts";
import {
  buildContextGrowthSeries,
  buildSessionTokenSeries,
  buildTokenDistributionSeries,
  hasContextPoints,
  hasDistributionPoints,
  hasUsage,
  orderRequestsForTrajectory,
} from "../src/web/lib/chart-data.ts";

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
  assert.equal(/\.session\(|client\.|fetch\(/.test(source), false, "charts never fetch");
  assert.equal(/localStorage|sessionStorage/.test(source), false);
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
