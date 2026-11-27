import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { join } from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";

import {
  ApiError,
  createApiClient,
  metricsPath,
  type FetchLike,
} from "../src/web/lib/api.ts";
import type { ModelUsage, TokenTotals } from "../src/web/lib/apiTypes.ts";
import { formatAverageTokens } from "../src/web/lib/format.ts";
import {
  averageTokensPerRequest,
  averageTokensRequestHint,
  buildMetricsQuery,
  cacheHitRatio,
  createOverviewFiltersStore,
  customRangeFromInputs,
  defaultOverviewFilters,
  formatPercent,
  isRollingPresetId,
  isRunnerUpClose,
  METRICS_FILTER_ERROR_MESSAGES,
  metricsFilterErrorMessage,
  OVERVIEW_FILTERS_STORAGE_KEY,
  parseStoredOverviewFilters,
  rollingRange,
  serializeOverviewFilters,
  summarizeDominantModel,
  summarizeModelTokens,
  TIME_RANGE_PRESETS,
} from "../src/web/lib/overview.ts";
import type { StorageLike } from "../src/web/lib/sessions.ts";

/**
 * Card 003 Phase 2 web view model: KPI math (null-safe token sums, cache ratio,
 * dominant-model tie-break, average fallback), the pinned rolling-preset
 * mapping, custom-range validation, `project=` serialization and the static
 * component contract. DOM-free: no React render, no browser storage.
 */

const WEB_ROOT = fileURLToPath(new URL("../src/web/", import.meta.url));

function totals(overrides: Partial<TokenTotals> = {}): TokenTotals {
  return {
    promptTokens: 0,
    outputTokens: 0,
    totalTokens: 0,
    cachedTokens: 0,
    reasoningTokens: 0,
    ...overrides,
  };
}

function model(overrides: Partial<ModelUsage> & { modelId: string }): ModelUsage {
  return {
    requestCount: 0,
    requestsWithUsage: 0,
    tokenUsage: null,
    timing: {
      totalElapsed: { count: 0, medianMs: null, p90Ms: null },
      waitMs: { count: 0, medianMs: null, p90Ms: null },
    },
    ...overrides,
  };
}

interface RecordedCall {
  input: string;
  init: RequestInit | undefined;
}

function harness(respond: (call: RecordedCall) => Response): {
  calls: RecordedCall[];
  fetch: FetchLike;
} {
  const calls: RecordedCall[] = [];
  const fetchImpl: FetchLike = async (input, init) => {
    const call = { input, init };
    calls.push(call);
    return respond(call);
  };
  return { calls, fetch: fetchImpl };
}

function json(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { "Content-Type": "application/json" },
  });
}

class MemoryStorage implements StorageLike {
  readonly items = new Map<string, string>();

  getItem(key: string): string | null {
    return this.items.get(key) ?? null;
  }

  setItem(key: string, value: string): void {
    this.items.set(key, value);
  }
}

const BLOCKED_STORAGE: StorageLike = {
  getItem() {
    throw new Error("storage blocked");
  },
  setItem() {
    throw new Error("storage blocked");
  },
};

/* --------------------------------------------------------------- token KPIs */

test("summarizeModelTokens sums recorded usage and returns null without any", () => {
  const summary = summarizeModelTokens([
    model({
      modelId: "a",
      tokenUsage: totals({
        totalTokens: 100,
        promptTokens: 60,
        outputTokens: 40,
        cachedTokens: 30,
        reasoningTokens: 5,
      }),
    }),
    model({
      modelId: "b",
      tokenUsage: totals({
        totalTokens: 50,
        promptTokens: 20,
        outputTokens: 30,
        cachedTokens: 10,
        reasoningTokens: 0,
      }),
    }),
    // A model with no usage object must contribute nothing (DR-11).
    model({ modelId: "c", tokenUsage: null }),
  ]);

  assert.deepEqual(summary, {
    totalTokens: 150,
    promptTokens: 80,
    outputTokens: 70,
    cachedTokens: 40,
    reasoningTokens: 5,
  });

  assert.equal(summarizeModelTokens([]), null);
  assert.equal(summarizeModelTokens([model({ modelId: "c", tokenUsage: null })]), null);
});

test("recorded usage that sums to zero stays a real zero, not an em dash", () => {
  const summary = summarizeModelTokens([model({ modelId: "a", tokenUsage: totals() })]);
  assert.notEqual(summary, null);
  assert.equal(summary?.totalTokens, 0);
});

test("cache hit ratio is cached/prompt with a null fallback", () => {
  const cached = summarizeModelTokens([
    model({ modelId: "a", tokenUsage: totals({ promptTokens: 200, cachedTokens: 80 }) }),
  ]);

  assert.equal(cacheHitRatio(cached), 0.4);
  assert.equal(formatPercent(cacheHitRatio(cached)), "40.0%");

  // No usage at all, and usage with zero prompt tokens, both fall back to "—".
  assert.equal(cacheHitRatio(null), null);
  assert.equal(formatPercent(cacheHitRatio(null)), "—");
  const noPrompt = summarizeModelTokens([
    model({ modelId: "a", tokenUsage: totals({ promptTokens: 0, cachedTokens: 10 }) }),
  ]);
  assert.equal(cacheHitRatio(noPrompt), null);
  assert.equal(formatPercent(cacheHitRatio(noPrompt)), "—");
});

test("dominant model ranks by requestCount and breaks ties lexicographically", () => {
  const summary = summarizeDominantModel([
    model({ modelId: "zeta", requestCount: 5 }),
    model({ modelId: "alpha", requestCount: 5 }),
    model({ modelId: "mid", requestCount: 2 }),
    model({ modelId: "idle", requestCount: 0 }),
  ]);

  assert.equal(summary?.top.modelId, "alpha");
  assert.equal(summary?.top.requestCount, 5);
  assert.equal(summary?.runnerUp?.modelId, "zeta");
  assert.equal(summary?.totalRequests, 12);
  assert.equal(summary?.top.share, 5 / 12);

  // A zero-request model is never a leader or a runner-up.
  const single = summarizeDominantModel([
    model({ modelId: "only", requestCount: 4 }),
    model({ modelId: "idle", requestCount: 0 }),
  ]);
  assert.equal(single?.top.modelId, "only");
  assert.equal(single?.runnerUp, null);

  assert.equal(summarizeDominantModel([]), null);
  assert.equal(summarizeDominantModel([model({ modelId: "idle", requestCount: 0 })]), null);
});

test("the runner-up is surfaced only within 10 percentage points", () => {
  assert.equal(isRunnerUpClose(0.5, 0.4), true);
  assert.equal(isRunnerUpClose(0.6, 0.49), false);
  assert.equal(isRunnerUpClose(0.34, 0.24), true);
});

test("average tokens per request falls back to null without requests", () => {
  assert.equal(averageTokensPerRequest(1_000, 4), 250);
  assert.equal(averageTokensPerRequest(0, 0), null);
  assert.equal(averageTokensPerRequest(500, 0), null);
  assert.equal(averageTokensPerRequest(null, 5), null);
  assert.equal(averageTokensPerRequest(Number.NaN, 5), null);
});

/* ---------------------------------------------------- preset → from/to pin */

test("rolling presets map to exact UTC instants against a fixed now", () => {
  const now = new Date("2026-03-31T12:34:56.789Z");
  const to = now.toISOString();

  assert.deepEqual(rollingRange("1d", now), { from: "2026-03-30T12:34:56.789Z", to });
  assert.deepEqual(rollingRange("1w", now), { from: "2026-03-24T12:34:56.789Z", to });
  // March 31 minus one calendar month clamps to February 28 (2026 is not leap).
  assert.deepEqual(rollingRange("1m", now), { from: "2026-02-28T12:34:56.789Z", to });
  assert.deepEqual(rollingRange("3m", now), { from: "2025-12-31T12:34:56.789Z", to });
  // September has 30 days, so the day-of-month is clamped again.
  assert.deepEqual(rollingRange("6m", now), { from: "2025-09-30T12:34:56.789Z", to });
  assert.deepEqual(rollingRange("1y", now), { from: "2025-03-31T12:34:56.789Z", to });
});

test("month subtraction clamps leap days and crosses year boundaries", () => {
  const leap = new Date("2024-03-31T00:00:00.000Z");
  assert.equal(rollingRange("1m", leap).from, "2024-02-29T00:00:00.000Z");

  const january = new Date("2026-01-15T08:00:00.000Z");
  assert.deepEqual(rollingRange("1m", january), {
    from: "2025-12-15T08:00:00.000Z",
    to: "2026-01-15T08:00:00.000Z",
  });
});

test("the preset control lists every requested option in order", () => {
  assert.deepEqual(
    TIME_RANGE_PRESETS.map((preset) => preset.id),
    ["all", "1d", "1w", "1m", "3m", "6m", "1y", "custom"],
  );
  assert.deepEqual(
    TIME_RANGE_PRESETS.map((preset) => preset.label),
    ["All time", "1 day", "1 week", "1 month", "3 months", "6 months", "1 year", "Custom…"],
  );
  assert.equal(isRollingPresetId("1m"), true);
  assert.equal(isRollingPresetId("custom"), false);
});

/* ---------------------------------------------------------- filter query */

test("buildMetricsQuery composes range and projects into one query", () => {
  const now = new Date("2026-03-31T12:34:56.789Z");

  assert.deepEqual(buildMetricsQuery(defaultOverviewFilters(), now), {});

  assert.deepEqual(buildMetricsQuery({ range: { kind: "rolling", preset: "1d" }, projects: [] }, now), {
    from: "2026-03-30T12:34:56.789Z",
    to: "2026-03-31T12:34:56.789Z",
  });

  assert.deepEqual(
    buildMetricsQuery({
      range: { kind: "custom", from: "2026-01-01", to: "2026-01-31" },
      projects: ["C:\\Work\\App", "(no project)"],
    }),
    {
      from: "2026-01-01",
      to: "2026-01-31",
      project: ["C:\\Work\\App", "(no project)"],
    },
  );

  assert.deepEqual(
    buildMetricsQuery({ range: { kind: "all" }, projects: ["C:\\Work\\App"] }),
    { project: ["C:\\Work\\App"] },
  );
});

test("metricsPath keeps the bare route and repeats project params", () => {
  assert.equal(metricsPath(), "/api/metrics");
  assert.equal(metricsPath({}), "/api/metrics");
  assert.equal(metricsPath({ from: "", to: "", project: [] }), "/api/metrics");

  const windowsPath = "C:\\Work\\My App";
  const path = metricsPath({
    from: "2026-01-01",
    to: "2026-01-31",
    project: [windowsPath, "(no project)"],
  });

  assert.ok(path.startsWith("/api/metrics?"));
  const params = new URLSearchParams(path.slice("/api/metrics?".length));
  assert.equal(params.get("from"), "2026-01-01");
  assert.equal(params.get("to"), "2026-01-31");
  assert.deepEqual(params.getAll("project"), [windowsPath, "(no project)"]);

  // Repeated params, not a comma list; the Windows separators are encoded.
  assert.equal(path.includes("project=C%3A%5CWork%5CMy+App"), true);
  assert.equal(path.split("&").filter((part) => part.startsWith("project=")).length, 2);
});

test("metrics() sends the composed filter to /api/metrics", async () => {
  const payload = {
    totals: { sessions: 1, requests: 2, activeDays: 1 },
    daily: [],
    models: [],
    timing: {
      totalElapsed: { count: 0, medianMs: null, p90Ms: null },
      waitMs: { count: 0, medianMs: null, p90Ms: null },
    },
    topSessions: [],
    scanDiagnostics: [],
  };
  const testHarness = harness(() => json(payload));
  const client = createApiClient({
    fetch: testHarness.fetch,
    navigate: () => undefined,
  });

  await client.metrics({
    from: "2026-01-01",
    to: "2026-01-31",
    project: ["C:\\Work\\App", "(no project)"],
  });

  const input = testHarness.calls[0]?.input ?? "";
  assert.ok(input.startsWith("/api/metrics?"));
  assert.equal(testHarness.calls[0]?.init?.method, "GET");
  const params = new URLSearchParams(input.slice("/api/metrics?".length));
  assert.deepEqual(params.getAll("project"), ["C:\\Work\\App", "(no project)"]);
});

/* ------------------------------------------------------ custom range rules */

test("custom range requires both dates, real calendar days and da <= a", () => {
  assert.deepEqual(customRangeFromInputs("2026-01-01", "2026-01-31"), {
    ok: true,
    from: "2026-01-01",
    to: "2026-01-31",
  });
  assert.deepEqual(customRangeFromInputs("2026-01-01", "2026-01-01"), {
    ok: true,
    from: "2026-01-01",
    to: "2026-01-01",
  });

  const missing = customRangeFromInputs("", "2026-01-31");
  assert.equal(missing.ok, false);

  const reversed = customRangeFromInputs("2026-01-31", "2026-01-01");
  assert.equal(reversed.ok, false);
  assert.ok(!reversed.ok && reversed.error.length > 0);

  assert.equal(customRangeFromInputs("2026-02-30", "2026-03-01").ok, false);
  assert.equal(customRangeFromInputs("not-a-date", "2026-03-01").ok, false);
  assert.equal(customRangeFromInputs("2026-1-1", "2026-03-01").ok, false);
});

/* ---------------------------------------------------------- error banner */

test("filter 400 codes map to readable copy and other errors stay generic", () => {
  assert.equal(
    metricsFilterErrorMessage(new ApiError(400, "invalid_from", "x")),
    "The start of the selected range is not a valid date.",
  );
  assert.equal(
    metricsFilterErrorMessage(new ApiError(400, "invalid_to", "x")),
    "The end of the selected range is not a valid date.",
  );
  assert.equal(
    metricsFilterErrorMessage(new ApiError(400, "invalid_from_to", "x")),
    "The selected range is invalid: the start must be on or before the end.",
  );
  assert.equal(metricsFilterErrorMessage(new ApiError(500, "http_error", "x")), null);
  assert.equal(metricsFilterErrorMessage(new Error("boom")), null);
  assert.equal(metricsFilterErrorMessage(null), null);
});

/* --------------------------------------------------- component contract */

test("StatsDashboard sends one filtered metrics request and the four KPI cards", async () => {
  const source = await readFile(join(WEB_ROOT, "components", "StatsDashboard.tsx"), "utf8");

  assert.ok(/\.metrics\(buildMetricsQuery\(filters\)\)/.test(source));
  for (const label of [
    "Token totali",
    "Cache hit ratio",
    "Modello dominante",
    "Token medi per richiesta",
  ]) {
    assert.ok(source.includes(label), `missing KPI card: ${label}`);
  }
  assert.ok(source.includes("ChartPager"));
  assert.ok(source.includes("OverviewFilterBar"));
  assert.equal(/localStorage|sessionStorage/.test(source), false);
});

test("ChartPager pages both chart groups with labelled arrow buttons", async () => {
  const source = await readFile(join(WEB_ROOT, "components", "ChartPager.tsx"), "utf8");

  assert.ok(source.includes('"Attività"'));
  assert.ok(source.includes('"Modelli"'));
  assert.ok(source.includes('aria-label="Show previous chart group"'));
  assert.ok(source.includes('aria-label="Show next chart group"'));
  assert.ok(source.includes("No daily activity recorded yet."));
  assert.ok(source.includes("No model usage recorded yet."));
});

test("OverviewFilterBar wires presets, the multiselect and the inline banner", async () => {
  const source = await readFile(
    join(WEB_ROOT, "components", "OverviewFilterBar.tsx"),
    "utf8",
  );

  assert.ok(source.includes("TIME_RANGE_PRESETS"));
  assert.ok(source.includes("ProjectMultiSelect"));
  assert.ok(source.includes("buildProjectGroups"));
  assert.ok(source.includes("groupFilterValue"));
  assert.ok(source.includes('role="alert"'));
  assert.equal(/localStorage|sessionStorage/.test(source), false);
});

test("CustomRangeDialog validates with the pure helper before submitting", async () => {
  const source = await readFile(
    join(WEB_ROOT, "components", "CustomRangeDialog.tsx"),
    "utf8",
  );

  assert.ok(source.includes("customRangeFromInputs"));
  assert.ok(source.includes('type="date"'));
  assert.ok(source.includes("aria-invalid"));
  assert.ok(source.includes("DialogTitle"));
  assert.equal(/localStorage|sessionStorage/.test(source), false);
});

/* ------------------------------------------------- F8 average formatting */

test("formatAverageTokens renders one decimal, keeping exact integers clean (F8)", () => {
  assert.equal(formatAverageTokens(0.4), "0.4");
  assert.equal(formatAverageTokens(1234.6), "1,234.6");
  assert.equal(formatAverageTokens(1234.567), "1,234.6");
  assert.equal(formatAverageTokens(100), "100");
  assert.equal(formatAverageTokens(null), "—");
  assert.equal(formatAverageTokens(undefined), "—");
  assert.equal(formatAverageTokens(Number.NaN), "—");
});

/* ---------------------------------------------------- F9 denominator hint */

test("averageTokensRequestHint exposes the request denominator, hidden at zero (F9)", () => {
  assert.equal(averageTokensRequestHint(1), "on 1 request");
  assert.equal(averageTokensRequestHint(1234), "on 1,234 requests");
  assert.equal(averageTokensRequestHint(0), null);
  assert.equal(averageTokensRequestHint(-3), null);
  assert.equal(averageTokensRequestHint(null), null);
  assert.equal(averageTokensRequestHint(Number.NaN), null);
});

/* ------------------------------------------------ F2 persisted filters */

test("overview filters round-trip through storage and survive remounts (F2)", () => {
  const storage = new MemoryStorage();
  const filters = {
    range: { kind: "rolling", preset: "3m" },
    projects: ["C:\\synthetic\\alpha", "(no project)"],
  } as const;

  createOverviewFiltersStore(storage).write(filters);

  // A fresh store instance models a TabsContent/unmount remount and a reload.
  assert.deepEqual(createOverviewFiltersStore(storage).read(), filters);
  assert.ok(storage.items.has(OVERVIEW_FILTERS_STORAGE_KEY));
  assert.deepEqual(
    parseStoredOverviewFilters(storage.items.get(OVERVIEW_FILTERS_STORAGE_KEY) ?? null),
    filters,
  );

  const custom = {
    range: { kind: "custom", from: "2026-01-01", to: "2026-01-31" },
    projects: [],
  } as const;
  assert.deepEqual(
    parseStoredOverviewFilters(serializeOverviewFilters(custom)),
    custom,
  );
});

test("overview filters tolerate corrupt, unknown-version and invalid shapes (F2)", () => {
  const invalid = [
    "broken",
    "null",
    JSON.stringify([]),
    JSON.stringify({ version: 2, range: { kind: "all" }, projects: [] }),
    JSON.stringify({ version: 1, range: { kind: "rolling", preset: "2y" }, projects: [] }),
    JSON.stringify({
      version: 1,
      range: { kind: "custom", from: "2026-02-30", to: "2026-03-01" },
      projects: [],
    }),
    JSON.stringify({
      version: 1,
      range: { kind: "custom", from: "2026-03-01", to: "2026-02-01" },
      projects: [],
    }),
    JSON.stringify({ version: 1, range: { kind: "all" }, projects: "nope" }),
    JSON.stringify({ version: 1, range: { kind: "all" }, projects: [1] }),
  ];
  for (const raw of invalid) {
    assert.deepEqual(
      parseStoredOverviewFilters(raw),
      defaultOverviewFilters(),
      `${raw} must fall back to the no-filter default`,
    );
  }
  assert.deepEqual(parseStoredOverviewFilters(null), defaultOverviewFilters());
});

test("blocked or absent storage keeps the overview filters in memory (F2)", () => {
  for (const storage of [BLOCKED_STORAGE, null]) {
    const store = createOverviewFiltersStore(storage);
    const filters = { range: { kind: "rolling", preset: "1w" }, projects: ["p"] } as const;
    store.write(filters);
    assert.deepEqual(store.read(), filters);
  }
});

/* ------------------------------------------------- F6 error-code drift */

test("web metrics filter error map mirrors the server-emitted code union (F6)", async () => {
  const serverSource = await readFile(join(WEB_ROOT, "..", "server", "routes.ts"), "utf8");
  const union = /type MetricsFilterResult =[\s\S]*?error:\s*([^;]+);/.exec(serverSource);
  assert.ok(union !== null, "MetricsFilterResult union must stay discoverable");
  const serverCodes = [...(union[1] ?? "").matchAll(/"([a-z_]+)"/g)]
    .map((match) => match[1] ?? "")
    .sort();

  assert.deepEqual(serverCodes, ["invalid_from", "invalid_from_to", "invalid_to"]);
  assert.deepEqual(Object.keys(METRICS_FILTER_ERROR_MESSAGES).sort(), serverCodes);

  // The documented mirror in apiTypes.ts carries the same union (DR-13).
  const apiTypesSource = await readFile(join(WEB_ROOT, "lib", "apiTypes.ts"), "utf8");
  const mirror = /type MetricsFilterErrorCode = ([^;]+);/.exec(apiTypesSource);
  assert.ok(mirror !== null, "MetricsFilterErrorCode must stay discoverable");
  const mirrorCodes = [...(mirror[1] ?? "").matchAll(/"([a-z_]+)"/g)]
    .map((match) => match[1] ?? "")
    .sort();
  assert.deepEqual(mirrorCodes, serverCodes);
});

/* --------------------------------- F2/F14/F10 component contracts */

test("StatsDashboard restores filters synchronously and writes through (F2)", async () => {
  const source = await readFile(join(WEB_ROOT, "components", "StatsDashboard.tsx"), "utf8");
  assert.ok(source.includes("createOverviewFiltersStore"));
  assert.ok(
    /useState<OverviewFilters>\(\(\) => filtersStore\.read\(\)\)/.test(source),
    "filters must be restored in the lazy initializer, before the first fetch",
  );
  assert.ok(/filtersStore\.write\(next\)/.test(source));
  assert.equal(/localStorage|sessionStorage/.test(source), false);
});

test("StatsDashboard keeps previous metrics while refetching (F14)", async () => {
  const source = await readFile(join(WEB_ROOT, "components", "StatsDashboard.tsx"), "utf8");
  assert.equal(
    /setState\(\{\s*status:\s*"loading",\s*metrics:\s*null/.test(source),
    false,
    "a refetch must not blank the rendered metrics",
  );
  assert.ok(source.includes("refreshing: previous.metrics !== null"));
  assert.ok(source.includes("metrics: previous.metrics"));
  assert.ok(source.includes("Refreshing metrics…"));
  assert.ok(
    /\{metrics !== null \? \(/.test(source),
    "cards render whenever metrics exist, including a stale-but-error state",
  );
});

test("ProjectMultiSelect trigger is labelled by the visible Projects label (F10)", async () => {
  const source = await readFile(
    join(WEB_ROOT, "components", "ProjectMultiSelect.tsx"),
    "utf8",
  );
  assert.ok(source.includes('aria-labelledby="overview-projects-label"'));
  assert.ok(source.includes('id="overview-projects-label"'));
  assert.ok(source.includes("aria-expanded={open}"));
  assert.ok(source.includes('aria-controls="overview-projects-panel"'));
});
