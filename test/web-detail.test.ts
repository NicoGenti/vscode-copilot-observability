import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { join } from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";

import type { RedactedRequest, TokenUsage } from "../src/web/lib/apiTypes.ts";
import { storeLabel } from "../src/web/lib/apiTypes.ts";
import { formatTokens } from "../src/web/lib/format.ts";
import {
  createDetailDensityPreferenceStore,
  DETAIL_DENSITY_STORAGE_KEY,
  type StorageLike,
} from "../src/web/lib/sessions.ts";
import {
  buildTrajectory,
  requestTokenBreakdown,
  TRAJECTORY_VISIBLE_ITEMS,
  trajectoryIsScrollable,
} from "../src/web/lib/trajectory.ts";

/**
 * Card 003 Phase 4 (R8/R9/R10): session-detail token-distribution math, the
 * persisted Basic/Advanced preference, the trajectory scroll threshold and the
 * per-request disclosure projection. DOM-free: no React rendering, no real
 * storage; the component contract is asserted statically like Phase 3.
 *
 * The suite lives in its own file (rather than appending to
 * `web-sessions.test.ts`) so the Phase 3 list suite stays focused; Phase 4 is
 * the detail view, and its fixtures mirror `web-trajectory.test.ts`.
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

const EMPTY_BREAKDOWN = {
  promptTokens: null,
  outputTokens: null,
  cachedTokens: null,
  reasoningTokens: null,
  totalTokens: null,
};

/* ------------------------------------------------- token distribution (R8) */

test("requestTokenBreakdown sums each counter and skips absent usage", () => {
  const breakdown = requestTokenBreakdown([
    request({
      id: "a",
      usage: usage({
        promptTokens: 100,
        outputTokens: 40,
        totalTokens: 140,
        cachedTokens: 20,
        reasoningTokens: 5,
      }),
    }),
    // No total: requestTokenTotal degrades to prompt + output (60).
    request({ id: "b", usage: usage({ promptTokens: 50, outputTokens: 10 }) }),
    request({ id: "c" }),
  ]);

  assert.deepEqual(breakdown, {
    promptTokens: 150,
    outputTokens: 50,
    cachedTokens: 20,
    reasoningTokens: 5,
    totalTokens: 200,
  });
});

test("every counter is null — never 0 — when no request carries usage", () => {
  const breakdown = requestTokenBreakdown([
    request({ id: "a" }),
    request({ id: "b", usage: usage() }),
  ]);

  assert.deepEqual(breakdown, EMPTY_BREAKDOWN);
  for (const value of Object.values(breakdown)) {
    assert.equal(formatTokens(value), "—");
  }
  assert.deepEqual(requestTokenBreakdown([]), EMPTY_BREAKDOWN);
});

test("a genuine zero sum stays 0 and is not folded into the em dash", () => {
  const breakdown = requestTokenBreakdown([
    request({
      id: "a",
      usage: usage({
        promptTokens: 0,
        outputTokens: 0,
        totalTokens: 0,
        cachedTokens: 0,
        reasoningTokens: 0,
      }),
    }),
  ]);

  assert.deepEqual(breakdown, {
    promptTokens: 0,
    outputTokens: 0,
    cachedTokens: 0,
    reasoningTokens: 0,
    totalTokens: 0,
  });
  assert.equal(formatTokens(breakdown.totalTokens), "0");
});

test("the Total card degrades to prompt + output and prefers an authoritative total", () => {
  const degraded = requestTokenBreakdown([
    request({ id: "a", usage: usage({ promptTokens: 10, outputTokens: 5 }) }),
  ]);
  assert.equal(degraded.totalTokens, 15);
  assert.equal(degraded.promptTokens, 10);
  assert.equal(degraded.outputTokens, 5);
  assert.equal(degraded.cachedTokens, null, "an unreported counter stays absent");

  const authoritative = requestTokenBreakdown([
    request({
      id: "a",
      usage: usage({ promptTokens: 10, outputTokens: 5, totalTokens: 999 }),
    }),
  ]);
  assert.equal(authoritative.totalTokens, 999);
});

/* ------------------------------------- per-request disclosure projection (R10) */

test("buildTrajectory projects the disclosure fields without aliasing usage", () => {
  const sourceUsage = usage({
    promptTokens: 10,
    outputTokens: 4,
    totalTokens: 14,
    cachedTokens: 2,
    reasoningTokens: 1,
  });
  const rows = buildTrajectory([
    request({
      id: "a",
      timestamp: 100,
      modelId: "copilot/gpt-4o",
      timing: { firstProgressMs: 120, totalElapsedMs: 900 },
      waitMs: 30,
      usage: sourceUsage,
      vote: 1,
    }),
    request({ id: "b", timestamp: 200 }),
  ]);

  const [first, second] = rows;
  assert.equal(first?.sessionId, "session-1");
  assert.equal(first?.firstProgressMs, 120);
  assert.equal(first?.elapsedMs, 900);
  assert.equal(first?.waitMs, 30);
  assert.equal(first?.vote, 1);
  assert.equal(first?.timestamp, 100);
  assert.equal(first?.modelId, "copilot/gpt-4o");
  assert.deepEqual(first?.usage, { ...sourceUsage });
  assert.notEqual(first?.usage, sourceUsage, "row usage is a defensive copy");

  // A request without usage keeps every counter absent, never zero.
  assert.equal(second?.usage, null);
  assert.equal(second?.firstProgressMs, null);
  assert.equal(second?.elapsedMs, null);
  assert.equal(second?.waitMs, null);

  sourceUsage.promptTokens = 99;
  assert.equal(first?.usage?.promptTokens, 10, "mutating the payload cannot reach the row");
});

/* -------------------------------------- persisted density preference (R8) */

test("detail density defaults to Advanced and round-trips Basic", () => {
  assert.equal(DETAIL_DENSITY_STORAGE_KEY, "vco.detailDensity");

  const storage = new MemoryStorage();
  const store = createDetailDensityPreferenceStore(storage);
  assert.equal(store.read(), "advanced", "user-pinned default is the detailed view");

  store.write("basic");
  assert.equal(storage.items.get(DETAIL_DENSITY_STORAGE_KEY), "basic");
  assert.equal(createDetailDensityPreferenceStore(storage).read(), "basic");

  store.write("advanced");
  assert.equal(createDetailDensityPreferenceStore(storage).read(), "advanced");
});

test("unknown or blocked density storage degrades to the Advanced default", () => {
  const storage = new MemoryStorage();
  storage.setItem(DETAIL_DENSITY_STORAGE_KEY, "compact");
  assert.equal(createDetailDensityPreferenceStore(storage).read(), "advanced");

  for (const blocked of [BLOCKED_STORAGE, null]) {
    const store = createDetailDensityPreferenceStore(blocked);
    assert.equal(store.read(), "advanced");
    store.write("basic");
    assert.equal(store.read(), "basic", "in-memory fallback still toggles");
  }
});

/* ------------------------------------------------ trajectory cap threshold (R9) */

test("only a trajectory longer than six rows becomes scrollable", () => {
  assert.equal(TRAJECTORY_VISIBLE_ITEMS, 6);
  assert.equal(trajectoryIsScrollable(0), false);
  assert.equal(trajectoryIsScrollable(6), false, "exactly six items must not scroll");
  assert.equal(trajectoryIsScrollable(7), true);
  assert.equal(trajectoryIsScrollable(Number.NaN), false);
});

/* --------------------------------------------- component contract (static) */

test("SessionTrajectory renders the persisted Basic/Advanced switch (R8)", async () => {
  const source = await readFile(
    join(WEB_ROOT, "components", "SessionTrajectory.tsx"),
    "utf8",
  );

  // Storage belongs to lib/sessions.ts; the component uses the bound store.
  assert.equal(/localStorage|sessionStorage/.test(source), false);
  assert.ok(source.includes("createDetailDensityPreferenceStore"));
  assert.ok(source.includes('aria-label="Detail density"'));
  assert.ok(source.includes("aria-pressed={!advanced}"));
  assert.ok(source.includes("aria-pressed={advanced}"));
  assert.ok(source.includes('changeDensity("basic")'));
  assert.ok(source.includes('changeDensity("advanced")'));

  // Both KPI grids are Advanced-only and the token row is the new addition.
  assert.equal(source.match(/\{advanced \? \(/g)?.length, 2);
  assert.ok(source.includes('aria-label="Session summary"'));
  assert.ok(source.includes('aria-label="Token distribution"'));
  assert.ok(source.includes("requestTokenBreakdown"));
  for (const label of ["Prompt", "Output", "Cached", "Reasoning", "Total"]) {
    assert.ok(source.includes(`label="${label}"`), `missing token card ${label}`);
  }
});

test("SessionTrajectory caps the trajectory only past six rows (R9)", async () => {
  const source = await readFile(
    join(WEB_ROOT, "components", "SessionTrajectory.tsx"),
    "utf8",
  );

  assert.ok(source.includes("trajectoryIsScrollable(rows.length)"));
  assert.ok(source.includes('className={trajectoryScrollable ? "trajectory-region" : undefined}'));
  assert.ok(source.includes('role={trajectoryScrollable ? "region" : undefined}'));
  assert.ok(source.includes('aria-label={trajectoryScrollable ? "Session trajectory" : undefined}'));
  assert.ok(source.includes("tabIndex={trajectoryScrollable ? 0 : undefined}"));
  // The <ol> keeps list semantics inside the conditional wrapper.
  assert.ok(source.includes('<ol className="mt-1">'));

  const css = await readFile(join(WEB_ROOT, "styles.css"), "utf8");
  assert.ok(css.includes(".trajectory-region"));
  assert.ok(css.includes("--trajectory-item-height: 7rem;"));
  assert.ok(css.includes("max-height: calc(6 * var(--trajectory-item-height)"));
  assert.ok(css.includes(".trajectory-region::-webkit-scrollbar-thumb"));
  assert.ok(css.includes("var(--glass-border-control)"));
  assert.ok(css.includes("var(--glass-focus-ring)"));
  assert.ok(css.includes(".density-switch"));
});

test("SessionTrajectory discloses every request metadata field per row (R10)", async () => {
  const source = await readFile(
    join(WEB_ROOT, "components", "SessionTrajectory.tsx"),
    "utf8",
  );

  assert.ok(source.includes("aria-expanded={open}"));
  assert.ok(source.includes("aria-controls={detailsId}"));
  assert.ok(source.includes("useState(false)"), "each row owns its open state");

  for (const label of [
    "Request ID",
    "Session ID",
    "Timestamp",
    "Model",
    "First progress",
    "Total elapsed",
    "Wait",
    "Prompt tokens",
    "Output tokens",
    "Total tokens",
    "Cached tokens",
    "Reasoning tokens",
    "Vote",
  ]) {
    assert.ok(source.includes(`label="${label}"`), `missing disclosure field ${label}`);
  }

  // Full id only inside the panel; the row keeps its truncated display.
  assert.ok(source.includes('label="Request ID" value={row.id} mono'));
  assert.ok(source.includes('label="Session ID" value={row.sessionId} mono'));
  assert.ok(source.includes('className="truncate font-mono text-ink-soft" title={row.id}'));
  assert.ok(source.includes("formatDuration(row.firstProgressMs)"));
});

test("SessionTrajectory surfaces Cache % and Throughput inside the request disclosure (Phase 2)", async () => {
  const source = await readFile(
    join(WEB_ROOT, "components", "SessionTrajectory.tsx"),
    "utf8",
  );

  // Anchor inside the rendered disclosure region so import lines cannot satisfy the match.
  const marker = "aria-label={`Request ${row.index} details`}";
  const regionStart = source.indexOf(marker);
  assert.notEqual(regionStart, -1, "disclosure region marker missing");
  const region = source.slice(regionStart);

  assert.ok(region.includes('label="Cache %"'), "Cache % field missing from disclosure");
  assert.ok(region.includes('label="Throughput"'), "Throughput field missing from disclosure");
  assert.ok(region.includes("formatRequestCache"), "formatRequestCache not used at render site");
  assert.ok(region.includes("requestCacheRatio"), "requestCacheRatio not used at render site");
  assert.ok(region.includes("formatThroughput"), "formatThroughput not used at render site");
  assert.ok(region.includes("requestThroughput"), "requestThroughput not used at render site");
});

test("SessionTrajectory surfaces session span, p90 timing, and per-model token breakdown in Advanced summary (Phase 3)", async () => {
  const source = await readFile(
    join(WEB_ROOT, "components", "SessionTrajectory.tsx"),
    "utf8",
  );

  // Helpers must be imported and computed near the existing token memos.
  for (const name of [
    "sessionFirstRequestAt",
    "sessionLastRequestAt",
    "sessionP90ElapsedMs",
    "sessionP90WaitMs",
    "modelTokenBreakdown",
    "ModelTokenBreakdownItem",
  ]) {
    assert.ok(source.includes(name), `${name} missing from component source`);
  }

  // Advanced summary grid gains first/last/p90 cards.
  const summaryMarker = 'aria-label="Session summary"';
  const summaryStart = source.indexOf(summaryMarker);
  assert.notEqual(summaryStart, -1, "Session summary marker missing");
  const summaryRegion = source.slice(summaryStart);
  for (const label of ["First request", "Last request", "p90 elapsed", "p90 wait"]) {
    assert.ok(summaryRegion.includes(`>${label}<`), `missing summary card ${label}`);
  }
  assert.ok(summaryRegion.includes("formatTimestamp(firstAt)"));
  assert.ok(summaryRegion.includes("formatTimestamp(lastAt)"));
  assert.ok(summaryRegion.includes("formatDuration(p90Elapsed)"));
  assert.ok(summaryRegion.includes("formatDuration(p90Wait)"));

  // Per-model breakdown lives under the token-distribution grid.
  const tokenMarker = 'aria-label="Token distribution"';
  const tokenStart = source.indexOf(tokenMarker);
  assert.notEqual(tokenStart, -1, "Token distribution marker missing");
  const tokenRegion = source.slice(tokenStart);
  assert.ok(tokenRegion.includes("Per-model tokens"));
  assert.ok(tokenRegion.includes("shortModel(item.modelId)"));
  assert.ok(tokenRegion.includes("formatTokens(item.promptTokens)"));
  assert.ok(tokenRegion.includes("formatTokens(item.outputTokens)"));
  assert.ok(tokenRegion.includes("formatTokens(item.totalTokens)"));
  assert.ok(tokenRegion.includes("No token usage was recorded by model."));

  // Phase 3 render sites reuse existing theme tokens; no raw color literals.
  const combined = summaryRegion + tokenRegion;
  assert.equal(
    /#[0-9a-fA-F]{3,8}\b|rgb\(|rgba\(|hsl\(|hsla\(/.test(combined),
    false,
    "raw color literal found in Phase 3 render regions",
  );
});

test("SessionTrajectory shows the session-level Cache hit ratio tile next to Cached (006)", async () => {
  const source = await readFile(
    join(WEB_ROOT, "components", "SessionTrajectory.tsx"),
    "utf8",
  );

  const tokenMarker = 'aria-label="Token distribution"';
  const tokenStart = source.indexOf(tokenMarker);
  assert.notEqual(tokenStart, -1, "Token distribution marker missing");
  const tokenRegion = source.slice(tokenStart);

  assert.ok(tokenRegion.includes('label="Cache hit ratio"'), "Cache hit ratio tile missing (R1)");
  assert.ok(tokenRegion.includes("sessionCacheRatio"), "sessionCacheRatio not used at render site");
  assert.ok(tokenRegion.includes("formatPercent"), "formatPercent not used at render site (R3)");
  assert.ok(tokenRegion.includes("lg:grid-cols-6"), "token grid must widen to six columns");

  // The tile lives inside the existing Advanced-gated section: no new block.
  assert.equal(source.match(/\{advanced \? \(/g)?.length, 2);
});

test("SessionTrajectory adds the sessionId row and the mirror-labelled store (R7)", async () => {
  const source = await readFile(
    join(WEB_ROOT, "components", "SessionTrajectory.tsx"),
    "utf8",
  );

  assert.ok(source.includes('import { storeLabel } from "../lib/apiTypes.ts"'));
  assert.ok(source.includes("const originStoreLabel = storeLabel(session.originStore)"));
  assert.ok(source.includes("· store {originStoreLabel}"));
  assert.ok(source.includes('label="Session ID" value={row.sessionId} mono'));
});

test("storeLabel mirrors canonical labels and omits unknown keys", () => {
  assert.equal(storeLabel("editor-chat"), "Editor chat");
  assert.equal(storeLabel("empty-window"), "Empty window");
  assert.equal(storeLabel("copilot-chat-store"), "Copilot Chat db");
  assert.equal(storeLabel("agent-host"), "Agent Host db");
  assert.equal(storeLabel("copilot-cli"), "Copilot CLI");
  assert.equal(storeLabel("retired-store"), null, "tolerance: unknown keys are omitted");
  assert.equal(storeLabel(null), null);
  assert.equal(storeLabel(undefined), null);
});

/* ------------------------------------------- context-usage panel host (018 P1) */

test("SessionTrajectory hosts the context-usage panel before the charts (018)", async () => {
  const source = await readFile(
    join(WEB_ROOT, "components", "SessionContextPanel.tsx"),
    "utf8",
  );

  const marker = 'aria-label="Context usage"';
  const markerStart = source.indexOf(marker);
  assert.notEqual(markerStart, -1, "context usage marker missing");
  const panel = source.slice(markerStart);

  for (const needle of [
    "buildContextUsageSummary",
    "buildContextAddedSeries",
    "sessionCacheRatio",
    "formatPercent",
    'stackId="prompt"',
    "No token usage was recorded for this session",
  ]) {
    assert.ok(panel.includes(needle), `missing panel contract ${needle}`);
  }
  // M3 (018 P2) + LOW-1: the density gate belongs to the breakdown region
  // only; the ring and strip before it render unconditionally at both
  // densities and their markers must occur before the last gate occurrence.
  const gateMarker = '{density === "advanced" ? (';
  const gateStart = panel.lastIndexOf(gateMarker);
  assert.notEqual(gateStart, -1, "breakdown density gate missing");
  const ringStripRegion = panel.slice(0, gateStart);
  assert.equal(
    ringStripRegion.includes('density === "advanced"'),
    false,
    "ring and strip render at both densities (no gate before the breakdown)",
  );
  const ringMarker = panel.indexOf("strokeDasharray");
  const stripMarker = panel.indexOf('stackId="prompt"');
  assert.notEqual(ringMarker, -1, "ring marker missing");
  assert.notEqual(stripMarker, -1, "strip marker missing");
  assert.ok(ringMarker < gateStart, "ring must precede the breakdown gate");
  assert.ok(stripMarker < gateStart, "strip must precede the breakdown gate");
  assert.ok(panel.includes('role="img"'));
  assert.ok(panel.includes("<svg"));
  assert.ok(panel.includes("strokeDasharray"));

  assert.equal(
    /\.session\(|client\.|fetch\(|localStorage|sessionStorage|console\./.test(source),
    false,
    "panel is pure over the loaded payload",
  );
  assert.equal(
    /#[0-9a-fA-F]{3,8}\b|rgb\(|rgba\(|hsl\(|hsla\(/.test(source),
    false,
    "raw color literal found in panel source",
  );
  for (const label of ["Files", "Messages", "Setup & rules"]) {
    assert.equal(source.includes(label), false, `non-derivable label ${label} present`);
  }

  const trajectory = await readFile(
    join(WEB_ROOT, "components", "SessionTrajectory.tsx"),
    "utf8",
  );
  const hostStart = trajectory.indexOf("<SessionContextPanel");
  const chartsStart = trajectory.indexOf("<SessionCharts requests={detail.requests} />");
  assert.notEqual(hostStart, -1, "SessionContextPanel host line missing");
  assert.notEqual(chartsStart, -1, "SessionCharts line missing");
  assert.ok(hostStart < chartsStart, "panel must precede the charts");
  assert.ok(
    trajectory.includes(
      "<SessionContextPanel session={session} requests={detail.requests} metrics={metrics} density={density} />",
    ),
    "host line must pass the loaded payload",
  );
  assert.equal(
    trajectory.match(/\{advanced \? \(/g)?.length,
    2,
    "density pins unchanged in Phase 1",
  );
});

/* ------------------------------------------- context breakdown (018 P2) */

test("Context breakdown shows only derivable dimensions at Advanced (018)", async () => {
  const source = await readFile(
    join(WEB_ROOT, "components", "SessionContextPanel.tsx"),
    "utf8",
  );

  const usageMarker = 'aria-label="Context usage"';
  const usageStart = source.indexOf(usageMarker);
  assert.notEqual(usageStart, -1, "context usage marker missing");
  const panelSource = source.slice(usageStart);

  const marker = 'aria-label="Context breakdown"';
  const markerStart = source.indexOf(marker);
  assert.notEqual(markerStart, -1, "context breakdown marker missing");
  const gateStart = source.lastIndexOf('{density === "advanced" ? (', markerStart);
  assert.notEqual(gateStart, -1, "breakdown density gate missing before the marker");
  const region = source.slice(gateStart);

  assert.ok(region.includes('density === "advanced"'));
  assert.ok(region.includes(marker));
  for (const label of [
    "Prompt",
    "Cached prompt",
    "Fresh prompt",
    "Output",
    "Reasoning (output)",
    "Total",
    "Cache hit ratio",
    "Tool calls",
    "MCP engagement",
  ]) {
    assert.ok(region.includes(`label="${label}"`), `missing breakdown card label ${label}`);
  }
  for (const needle of [
    "Per-model prompt",
    "Per-agent prompt",
    "output-side counter, not part of the prompt",
    "No token usage was recorded by model.",
    "No token usage was recorded by agent.",
    "toolIdsTruncated",
    "mcpServerIdsTruncated",
    "toolUsage",
    "mcpServerUsage",
    "ratioDisplayText(ratio, ratioAnomalous)",
    "buildContextSplits",
    "shortModel(row.key)",
    "formatTokens(row.promptTokens)",
    "formatTokens(row.outputTokens)",
    "formatTokens(row.totalTokens)",
    "requests with usage",
  ]) {
    assert.ok(region.includes(needle), `missing breakdown contract ${needle}`);
  }
  assert.equal(
    source.match(/sessionCacheRatio\(metrics\?\.usage \?\? null\)/g)?.length,
    1,
    "the session ratio is computed once and passed down (NIT-1)",
  );
  assert.ok(panelSource.includes("{ratioLabel}"), "ring centre renders ratioLabel");
  assert.equal(
    source.includes("cacheHitRatio"),
    false,
    "the panel must not render the builder cacheHitRatio diagnostic",
  );

  // Only derivable dimensions: no invented categories or context-window math.
  for (const token of ["Files", "Messages", "Setup & rules", "contextWindow", "windowSize"]) {
    assert.equal(source.includes(token), false, `non-derivable token ${token} present`);
  }
  assert.equal(
    /#[0-9a-fA-F]{3,8}\b|rgb\(|rgba\(|hsl\(|hsla\(/.test(source),
    false,
    "raw color literal found in breakdown source",
  );
  assert.equal(
    /\.session\(|client\.|fetch\(|localStorage|sessionStorage|console\./.test(source),
    false,
    "breakdown never fetches, stores or logs",
  );

  const trajectory = await readFile(
    join(WEB_ROOT, "components", "SessionTrajectory.tsx"),
    "utf8",
  );
  assert.equal(
    trajectory.match(/\{advanced \? \(/g)?.length,
    2,
    "SessionTrajectory stays untouched in Phase 2",
  );
});

test("Context breakdown renders independently of the token-usage gate (018 P2)", async () => {
  const source = await readFile(
    join(WEB_ROOT, "components", "SessionContextPanel.tsx"),
    "utf8",
  );
  const marker = 'aria-label="Context breakdown"';
  const markerStart = source.indexOf(marker);
  assert.notEqual(markerStart, -1, "context breakdown marker missing");
  const gateStart = source.lastIndexOf('{density === "advanced" ? (', markerStart);
  assert.notEqual(gateStart, -1, "breakdown density gate missing");
  const region = source.slice(gateStart);

  // Discriminating against the pre-fix shape: an early return on !usage (or a
  // null summary) before the gate would swallow the Advanced breakdown.
  assert.equal(
    /if\s*\(\s*!usage\b[\s\S]{0,200}?\breturn\b/.test(source),
    false,
    "no !usage early return may skip the Advanced breakdown",
  );
  assert.equal(
    /if\s*\([^)]*summary\s*===\s*null[^)]*\)\s*\{?[\s\S]{0,200}?\breturn\b/.test(source),
    false,
    "no null-summary early return may skip the Advanced breakdown",
  );

  // The breakdown subtree accepts a nullable summary (usage-derived cards
  // degrade to the em dash) while tool/MCP cards stay usage-independent.
  assert.ok(region.includes("summary: ContextUsageSummary | null"));
  assert.ok(region.includes("summary?.promptTokens ?? null"));
  assert.ok(region.includes("summary?.cachedPromptTokens ?? null"));
  assert.ok(region.includes("summary?.freshPromptTokens ?? null"));
  assert.ok(region.includes("Tool calls"));
  assert.ok(region.includes("MCP engagement"));
  assert.ok(region.includes("toolUsage"));
  assert.ok(region.includes("mcpServerUsage"));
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

test("Fixture A joined requests project the Advanced token breakdown (card 014)", () => {
  const requests = joinedFixtureRequests();
  assert.deepEqual(requestTokenBreakdown(requests), {
    promptTokens: 350,
    outputTokens: 70,
    cachedTokens: 10,
    reasoningTokens: 5,
    totalTokens: 420,
  });

  const rows = buildTrajectory(requests);
  assert.equal(rows.length, 3);
  assert.deepEqual(
    rows.map((row) => row.index),
    [1, 2, 3],
  );
  assert.equal(trajectoryIsScrollable(rows.length), false);
  assert.equal(rows.length <= TRAJECTORY_VISIBLE_ITEMS, true);
});
