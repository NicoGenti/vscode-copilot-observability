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
import type {
  ModelTiming,
  ModelUsage,
  TokenTotals,
} from "../src/web/lib/apiTypes.ts";
import { formatAverageTokens } from "../src/web/lib/format.ts";
import {
  averageTokensPerRequest,
  averageTokensRequestHint,
  buildMetricsQuery,
  cacheHitRatio,
  createOverviewFiltersStore,
  customRangeFromInputs,
  defaultOverviewFilters,
  diagnosticsCountLabel,
  filterProjectOptions,
  formatPercent,
  isRollingPresetId,
  isRunnerUpClose,
  latencyProfile,
  METRICS_FILTER_ERROR_MESSAGES,
  metricsFilterErrorMessage,
  OVERVIEW_FILTERS_STORAGE_KEY,
  parseStoredOverviewFilters,
  projectMatchCountLabel,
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

test("ChartPager pages all three chart groups with labelled arrow buttons", async () => {
  const source = await readFile(join(WEB_ROOT, "components", "ChartPager.tsx"), "utf8");

  assert.ok(source.includes('"Attività"'));
  assert.ok(source.includes('"Modelli"'));
  assert.ok(source.includes('"Sessioni"'));
  assert.ok(source.includes('aria-label="Show previous chart group"'));
  assert.ok(source.includes('aria-label="Show next chart group"'));
  assert.ok(source.includes("No daily activity recorded yet."));
  assert.ok(source.includes("No model usage recorded yet."));
});

test("all three ChartPager y-axes tick compactly with no negative left margin (022 smoke)", async () => {
  const source = await readFile(join(WEB_ROOT, "components", "ChartPager.tsx"), "utf8");

  // Owner smoke fix round 2 (plan 022): the Attività line, the Modelli bars
  // and the Sessioni line all format y ticks compactly so wide values fit the
  // axis width, matching the session charts fix.
  assert.equal(source.match(/tickFormatter=\{formatAxisTokens\}/g)?.length, 3);
  assert.ok(source.includes("formatAxisTokens"), "ChartPager wires the compact formatter");
  assert.equal(source.includes("left: -18"), false, "ChartPager keeps no negative left margin");
  assert.equal(
    source.match(/margin=\{\{ top: 8, right: 8, bottom: 8, left: 0 \}\}/g)?.length,
    3,
    "all three chart margins pin left at 0",
  );
  // Exact values stay in tooltips and aria summaries via formatTokens.
  assert.ok(source.includes("formatTokens("), "ChartPager keeps exact value formatting");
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

test("Overview filter panel lifts the projects dropdown above the KPI cards (stacking contract)", async () => {
  const filterBar = await readFile(
    join(WEB_ROOT, "components", "OverviewFilterBar.tsx"),
    "utf8",
  );
  const dashboard = await readFile(join(WEB_ROOT, "components", "StatsDashboard.tsx"), "utf8");
  const menu = await readFile(
    join(WEB_ROOT, "components", "ProjectMultiSelect.tsx"),
    "utf8",
  );

  // `.glass-panel` uses backdrop-filter, which establishes a stacking context:
  // without a positioned positive z-index on the filter panel, that context is
  // painted in DOM order and the later KPI cards cover the overflowing menu.
  const sectionTag =
    /<section[^>]*aria-label="Metrics filters"[^>]*>/.exec(filterBar)?.[0] ?? "";
  assert.ok(sectionTag.includes("glass-panel"), "the filter panel keeps the glass surface");
  assert.ok(/\brelative\b/.test(sectionTag), "the filter panel is positioned for z-index");
  const zMatch = /\bz-(\d+)\b/.exec(sectionTag);
  assert.ok(zMatch !== null, "the filter panel carries a positive z-index layer");
  const zValue = Number(zMatch[1]);
  assert.ok(
    zValue >= 30,
    `the filter panel z-index (${zValue}) must paint above the later KPI cards`,
  );

  const menuTag =
    /<div[^>]*id=\{`\$\{idPrefix\}-panel`\}[^>]*>/.exec(menu)?.[0] ?? "";
  assert.ok(
    menuTag.includes("absolute") && menuTag.includes("z-20"),
    "the dropdown menu keeps its own layer inside the lifted filter panel",
  );

  const filterIndex = dashboard.indexOf("<OverviewFilterBar");
  const kpiIndex = dashboard.indexOf('aria-label="Key performance indicators"');
  assert.ok(filterIndex >= 0 && kpiIndex > filterIndex, "KPI cards follow the filter bar in DOM order");
  const kpiSectionStart = dashboard.lastIndexOf("<section", kpiIndex);
  const kpiSectionEnd = dashboard.indexOf("</section>", kpiIndex);
  assert.ok(kpiSectionStart >= 0 && kpiSectionEnd > kpiSectionStart);
  assert.equal(
    /\bz-\d+\b|\brelative\b/.test(dashboard.slice(kpiSectionStart, kpiSectionEnd)),
    false,
    "the KPI cards stay unpositioned, so the lifted filter panel paints above them",
  );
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

test("ProjectMultiSelect trigger is labelled by the label and the live summary (F10/N1)", async () => {
  const source = await readFile(
    join(WEB_ROOT, "components", "ProjectMultiSelect.tsx"),
    "utf8",
  );
  assert.ok(
    source.includes("aria-labelledby={`${idPrefix}-label ${idPrefix}-summary`}"),
  );
  assert.ok(source.includes("id={`${idPrefix}-label`}"));
  assert.ok(source.includes("id={`${idPrefix}-summary`}"));
  assert.ok(source.includes("aria-expanded={open}"));
  assert.ok(source.includes("aria-controls={`${idPrefix}-panel`}"));
  assert.ok(
    source.includes('idPrefix = "overview-projects"'),
    "the Overview keeps its historical id prefix by default",
  );
});

test("ProjectMultiSelect single mode emits one value and renders radios (card 004 R6)", async () => {
  const source = await readFile(
    join(WEB_ROOT, "components", "ProjectMultiSelect.tsx"),
    "utf8",
  );

  assert.ok(source.includes('mode = "multiple"'));
  assert.ok(source.includes('type={mode === "single" ? "radio" : "checkbox"}'));
  assert.ok(source.includes("onChange([value])"));
  assert.ok(source.includes("collapse()"), "a single selection closes the popover");
  assert.ok(source.includes('selectedLabels[0] ?? "1 project"'));
  assert.ok(source.includes('role={mode === "single" ? "radiogroup" : "group"}'));
  // Search and the selected set are still shared with multiple mode.
  assert.ok(source.includes("filterProjectOptions(options, query)"));
  assert.ok(source.includes("const selectedSet = new Set(selected)"));
});

/* ------------------------------------------- R1 project search (card 004) */

test("project search filters by case-insensitive path substring and counts matches", () => {
  const options = [
    { value: "C:\\Work\\Alpha", label: "C:\\Work\\Alpha", sessionCount: 4 },
    { value: "C:\\Work\\Beta", label: "C:\\Work\\Beta", sessionCount: 2 },
    { value: "(no project)", label: "(no project)", sessionCount: 1 },
  ];

  const all = filterProjectOptions(options, "");
  assert.deepEqual(
    all.visible.map((option) => option.label),
    ["C:\\Work\\Alpha", "C:\\Work\\Beta", "(no project)"],
  );
  assert.equal(all.matchCount, 3);

  const beta = filterProjectOptions(options, "  bEtA ");
  assert.deepEqual(
    beta.visible.map((option) => option.value),
    ["C:\\Work\\Beta", "(no project)"],
    "(no project) stays visible even though it does not match",
  );
  assert.equal(beta.matchCount, 1, "the pinned row is not counted as a query match");
  assert.equal(projectMatchCountLabel(beta.matchCount), "1 corrispondenza");

  const none = filterProjectOptions(options, "zzz");
  assert.deepEqual(
    none.visible.map((option) => option.value),
    ["(no project)"],
  );
  assert.equal(none.matchCount, 0);
  assert.equal(projectMatchCountLabel(none.matchCount), "0 corrispondenze");
  assert.equal(projectMatchCountLabel(1_200), "1,200 corrispondenze");
  assert.equal(projectMatchCountLabel(Number.NaN), "0 corrispondenze");
});

test("project search never touches selection state (hidden checked options survive)", async () => {
  const source = await readFile(
    join(WEB_ROOT, "components", "ProjectMultiSelect.tsx"),
    "utf8",
  );

  // The query is local and the checked set comes from the `selected` prop.
  assert.ok(source.includes("const [query, setQuery] = useState(\"\")"));
  assert.ok(source.includes("filterProjectOptions(options, query)"));
  assert.ok(source.includes("const selectedSet = new Set(selected)"));
  assert.ok(source.includes("checked={selectedSet.has(option.value)}"));
  // Closing (pointer/Escape/trigger) clears the non-persisted query.
  assert.equal((source.match(/setQuery\(""\)/g) ?? []).length >= 3, true);
  assert.ok(source.includes('type="search"'));
  assert.ok(source.includes("Nessuna corrispondenza."));
  assert.ok(source.includes("aria-live=\"polite\""));
  assert.equal(/localStorage|sessionStorage/.test(source), false);
});

test("diagnostics total header line uses the English notice/notices copy", () => {
  assert.equal(diagnosticsCountLabel(0), "0 notices");
  assert.equal(diagnosticsCountLabel(1), "1 notice");
  assert.equal(diagnosticsCountLabel(2_400), "2,400 notices");
  assert.equal(diagnosticsCountLabel(Number.NaN), "0 notices");
});

test("latency profile formats median and p90 for elapsed and wait (007)", () => {
  const timing: ModelTiming = {
    totalElapsed: { count: 12, medianMs: 1_500, p90Ms: 8_120 },
    waitMs: { count: 9, medianMs: 220, p90Ms: 1_500 },
  };

  assert.deepEqual(latencyProfile(timing), {
    elapsedMedian: "1.5s",
    elapsedP90: "8.1s",
    waitMedian: "220ms",
    waitP90: "1.5s",
  });
});

test("latency profile degrades to the em dash without data (007)", () => {
  const empty = {
    elapsedMedian: "—",
    elapsedP90: "—",
    waitMedian: "—",
    waitP90: "—",
  };

  assert.deepEqual(latencyProfile(undefined), empty);
  assert.deepEqual(latencyProfile(null), empty);

  const missingValues: ModelTiming = {
    totalElapsed: { count: 0, medianMs: null, p90Ms: null },
    waitMs: { count: 4, medianMs: Number.NaN, p90Ms: -1 },
  };
  assert.deepEqual(latencyProfile(missingValues), empty);
});

test("StatsDashboard renders the latency card from the existing metrics fetch (007)", async () => {
  const source = await readFile(join(WEB_ROOT, "components", "StatsDashboard.tsx"), "utf8");

  // One and only one metrics request feeds the card (no extra latency call).
  assert.equal(source.match(/\.metrics\(/g)?.length, 1);
  assert.ok(source.includes("latencyProfile(metrics?.timing)"), "reads the fetched timing");
  assert.ok(source.includes('aria-labelledby="latency-profile-title"'));
  assert.ok(source.includes('id="latency-profile-title"'));
  assert.ok(source.includes("Latency profile"));
  for (const label of ["Median elapsed", "p90 elapsed", "Median wait", "p90 wait"]) {
    assert.ok(source.includes(`label="${label}"`), `missing latency tile: ${label}`);
  }
  for (const value of [
    "latency.elapsedMedian",
    "latency.elapsedP90",
    "latency.waitMedian",
    "latency.waitP90",
  ]) {
    assert.ok(source.includes(value), `missing latency value: ${value}`);
  }
  // P3-3: every tile names its sample count, and the subtitle admits sampling.
  const helper = source.slice(
    source.indexOf("function latencySampleHint"),
    source.indexOf("function MetricCard"),
  );
  assert.ok(helper.includes("formatCount("), "counts are locale-grouped");
  assert.ok(helper.includes('"—"'), "missing counts degrade to the em dash");
  assert.equal(helper.includes("samples"), true);
  assert.ok(
    source.includes("latencySampleHint(metrics.timing.totalElapsed.count)"),
    "elapsed tiles expose the elapsed sample count",
  );
  assert.ok(
    source.includes("latencySampleHint(metrics.timing.waitMs.count)"),
    "wait tiles expose the wait sample count",
  );
  assert.ok(source.includes("with timing"), "the subtitle states the sampling basis");

  // DR-7: surfaces and ink tokens are asserted on the latency section slice, so
  // an unrelated section cannot satisfy the contrast contract. The flat panel
  // itself uses glass-panel; the glass-raised layer lives in MetricCard.
  const titleAnchor = source.indexOf('aria-labelledby="latency-profile-title"');
  const card = source.slice(
    source.lastIndexOf("<section", titleAnchor),
    source.indexOf("<ChartPager"),
  );
  assert.ok(card.includes("glass-panel"), "the panel keeps the glass surface");
  assert.ok(card.includes("text-ink-muted"), "muted copy uses the ink token");
  assert.ok(card.includes("text-ink"), "the title uses the ink token");
  assert.equal(/#[0-9a-fA-F]{3,8}\b/.test(card), false, "no raw hex colors in the panel");
  assert.equal(/#[0-9a-fA-F]{3,8}\b/.test(source), false, "no raw hex colors");
});

test("StatsDashboard replaces the Scan diagnostics list with a header count line (007)", async () => {
  const source = await readFile(join(WEB_ROOT, "components", "StatsDashboard.tsx"), "utf8");

  // No list surface survives: the heading, the list markers, the filter input,
  // the pager and its empty-filter copy are all gone.
  assert.equal(source.includes("Scan diagnostics"), false);
  assert.equal(source.includes("scan-diagnostics"), false);
  assert.equal(source.includes("scan-diagnostics-filter"), false);
  assert.equal(source.includes("diagnosticsPageView"), false);
  assert.equal(source.includes("No diagnostics match this filter."), false);
  assert.equal(source.includes("filterScanDiagnostics"), false);
  assert.equal(source.includes("paginateScanDiagnostics"), false);
  assert.equal(source.includes("diagnosticsQuery"), false);

  // P2-1(a): ONE muted line in the latency panel header renders the helper's
  // own copy ("N notices"), as a JSX expression over the fetched payload.
  assert.match(
    source,
    /import\s*\{[\s\S]*?diagnosticsCountLabel,[\s\S]*?\}\s*from "\.\.\/lib\/overview\.ts"/,
    "the count label comes from the shared overview helper",
  );
  const header = source.slice(
    source.indexOf('aria-labelledby="latency-profile-title"'),
    source.indexOf("<ChartPager"),
  );
  assert.match(
    header,
    /diagnosticsCountLabel\(\s*metrics\??\.scanDiagnostics\.length\s*\)/,
    "the count reads the fetched scan diagnostics",
  );
  assert.equal(header.includes("{diagnosticsCountLabel("), true, "the call is a JSX expression");
  assert.equal(header.includes('"diagnosticsCountLabel('), false, "the call is not a raw string");
  assert.equal(
    header.match(/text-ink-muted/g)?.length,
    2,
    "subtitle and count line are both muted",
  );
});

/* --------------------------------------- R3 third chart group contract */

test("ChartPager's Sessioni group uses a null-safe line and a truncation hint", async () => {
  const source = await readFile(join(WEB_ROOT, "components", "ChartPager.tsx"), "utf8");

  assert.ok(source.includes("Token per sessione"));
  assert.ok(source.includes("No session token usage recorded yet."));
  assert.ok(source.includes("dataKey=\"tokenTotal\""));
  assert.ok(source.includes("connectNulls={false}"));
  assert.ok(source.includes('"no usage"'), "a null token total must read as no usage");
  assert.ok(source.includes("sessionsTruncated"));
  assert.ok(source.includes("sessionRows.length"));
  assert.ok(source.includes("sessionsTotal"));
  assert.ok(source.includes("Showing first"));
  // F1: the 200-point series is the OLDEST slice (ascending startedAt), so the
  // truncated tail is the newer sessions.
  assert.ok(source.includes("newer sessions are omitted from this series."));
  assert.equal(source.includes("older sessions are omitted from this series."), false);
  // The x axis is the unique session index with an MM-DD tick label.
  assert.ok(source.includes('dataKey="index"'));
  assert.ok(source.includes("sessionLabels.get"));
});
