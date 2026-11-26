import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { join } from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";

import type { RedactedRequest, TokenUsage } from "../src/web/lib/apiTypes.ts";
import {
  buildContextGrowthSeries,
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
