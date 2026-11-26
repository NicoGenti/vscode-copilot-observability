import assert from "node:assert/strict";
import { test } from "node:test";

import type { RedactedRequest, TokenUsage } from "../src/web/lib/apiTypes.ts";
import {
  formatCount,
  formatDuration,
  formatTokens,
  formatVote,
  formatTimestamp,
  shortModel,
} from "../src/web/lib/format.ts";
import {
  buildTrajectory,
  pageBounds,
  requestTokenSum,
  requestTokenTotal,
  sortRequestsByTime,
  summarizeVotes,
} from "../src/web/lib/trajectory.ts";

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

/* ------------------------------------------------------------------ formatting */

test("formatTokens groups locale digits and hides absent counters", () => {
  assert.equal(formatTokens(1_234_567), "1,234,567");
  assert.equal(formatTokens(0), "0");
  assert.equal(formatTokens(null), "—");
  assert.equal(formatTokens(undefined), "—");
  assert.equal(formatTokens(Number.NaN), "—");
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

test("summarizeVotes and requestTokenSum aggregate a trajectory", () => {
  const requests = [
    request({ id: "a", vote: 1, usage: usage({ totalTokens: 10 }) }),
    request({ id: "b", vote: -1, usage: usage({ totalTokens: 5 }) }),
    request({ id: "c", vote: 0 }),
    request({ id: "d", vote: null }),
  ];

  assert.deepEqual(summarizeVotes(requests), { up: 1, down: 1, none: 2 });
  assert.equal(requestTokenSum(requests), 15);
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
