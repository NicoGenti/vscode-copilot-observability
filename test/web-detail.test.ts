import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { join } from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";

import type { RedactedRequest, TokenUsage } from "../src/web/lib/apiTypes.ts";
import { storeLabel } from "../src/web/lib/apiTypes.ts";
import { formatTokens } from "../src/web/lib/format.ts";
import { buildContextSplits } from "../src/web/lib/chart-data.ts";
import {
  createDetailDensityPreferenceStore,
  DETAIL_DENSITY_STORAGE_KEY,
  type StorageLike,
} from "../src/web/lib/sessions.ts";
import {
  buildTrajectory,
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

/* ------------------------------------- context splits (R8 → card 018 P3) */

test("buildContextSplits sums each counter per model and skips absent usage", () => {
  const splits = buildContextSplits([
    request({
      id: "a",
      modelId: "gpt-4o",
      usage: usage({
        promptTokens: 100,
        outputTokens: 40,
        totalTokens: 140,
        cachedTokens: 20,
        reasoningTokens: 5,
      }),
    }),
    // No total: contextRequestTotal degrades to prompt + output (60).
    request({
      id: "b",
      modelId: "gpt-4o",
      usage: usage({ promptTokens: 50, outputTokens: 10 }),
    }),
    request({ id: "c", modelId: "gpt-4o" }),
  ]);

  assert.deepEqual(splits.models, [
    {
      key: "gpt-4o",
      requestCount: 3,
      requestsWithUsage: 2,
      promptTokens: 150,
      cachedTokens: 20,
      outputTokens: 50,
      totalTokens: 200,
    },
  ]);
});

test("unreported split counters stay null — never 0 — and all-null rows drop", () => {
  assert.deepEqual(buildContextSplits([]), { models: [], agents: [] });
  assert.deepEqual(
    buildContextSplits([
      request({ id: "a" }),
      request({ id: "b", usage: usage() }),
    ]),
    { models: [], agents: [] },
  );

  const partial = buildContextSplits([
    request({
      id: "c",
      modelId: "gpt-4o",
      usage: usage({ promptTokens: 10 }),
    }),
  ]);
  assert.deepEqual(partial.models, [
    {
      key: "gpt-4o",
      requestCount: 1,
      requestsWithUsage: 1,
      promptTokens: 10,
      cachedTokens: null,
      outputTokens: null,
      totalTokens: null,
    },
  ]);
  for (const value of [
    partial.models[0]?.cachedTokens,
    partial.models[0]?.outputTokens,
    partial.models[0]?.totalTokens,
  ]) {
    assert.equal(formatTokens(value), "—");
  }
});

test("a genuine zero sum stays 0 and is not folded into the em dash", () => {
  const splits = buildContextSplits([
    request({
      id: "a",
      modelId: "gpt-4o",
      usage: usage({
        promptTokens: 0,
        outputTokens: 0,
        totalTokens: 0,
        cachedTokens: 0,
        reasoningTokens: 0,
      }),
    }),
  ]);

  assert.deepEqual(splits.models, [
    {
      key: "gpt-4o",
      requestCount: 1,
      requestsWithUsage: 1,
      promptTokens: 0,
      cachedTokens: 0,
      outputTokens: 0,
      totalTokens: 0,
    },
  ]);
  assert.equal(formatTokens(splits.models[0]?.totalTokens), "0");
});

test("the Total row degrades to prompt + output and prefers an authoritative total", () => {
  const degraded = buildContextSplits([
    request({
      id: "a",
      modelId: "gpt-4o",
      usage: usage({ promptTokens: 10, outputTokens: 5 }),
    }),
  ]);
  assert.equal(degraded.models[0]?.totalTokens, 15);
  assert.equal(degraded.models[0]?.promptTokens, 10);
  assert.equal(degraded.models[0]?.outputTokens, 5);
  assert.equal(degraded.models[0]?.cachedTokens, null, "an unreported counter stays absent");

  const authoritative = buildContextSplits([
    request({
      id: "a",
      modelId: "gpt-4o",
      usage: usage({ promptTokens: 10, outputTokens: 5, totalTokens: 999 }),
    }),
  ]);
  assert.equal(authoritative.models[0]?.totalTokens, 999);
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

  // One Advanced block remains (Session summary); the token breakdown moved to
  // the context panel as the single session-level aggregate surface (018 P3).
  assert.equal(source.match(/\{advanced \? \(/g)?.length, 1);
  assert.ok(source.includes('aria-label="Session summary"'));
  assert.equal(source.includes('aria-label="Token distribution"'), false);
  assert.equal(source.includes("requestTokenBreakdown"), false);
  const panel = await readFile(
    join(WEB_ROOT, "components", "SessionContextPanel.tsx"),
    "utf8",
  );
  assert.ok(panel.includes('aria-label="Context breakdown"'));
  for (const label of ["Prompt", "Cached prompt", "Fresh prompt", "Output", "Reasoning (output)", "Total"]) {
    assert.ok(panel.includes(`label="${label}"`), `missing panel card ${label}`);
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

test("SessionTrajectory surfaces session span and p90 timing in Advanced summary (Phase 3)", async () => {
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
  ]) {
    assert.ok(source.includes(name), `${name} missing from component source`);
  }
  assert.equal(source.includes("modelTokenBreakdown"), false);
  assert.equal(source.includes("ModelTokenBreakdownItem"), false);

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

  // Per-model breakdown lives in the context panel breakdown region (018 P3).
  const panel = await readFile(
    join(WEB_ROOT, "components", "SessionContextPanel.tsx"),
    "utf8",
  );
  const breakdownMarker = 'aria-label="Context breakdown"';
  const breakdownStart = panel.indexOf(breakdownMarker);
  assert.notEqual(breakdownStart, -1, "Context breakdown marker missing");
  const breakdownRegion = panel.slice(breakdownStart);
  assert.ok(breakdownRegion.includes("Per-model prompt"));
  assert.ok(breakdownRegion.includes("shortModel(row.key)"));
  assert.ok(breakdownRegion.includes("formatTokens(row.promptTokens)"));
  assert.ok(breakdownRegion.includes("formatTokens(row.outputTokens)"));
  assert.ok(breakdownRegion.includes("formatTokens(row.totalTokens)"));
  assert.ok(breakdownRegion.includes("No token usage was recorded by model."));

  // Render sites reuse existing theme tokens; no raw color literals.
  const combined = summaryRegion + breakdownRegion;
  assert.equal(
    /#[0-9a-fA-F]{3,8}\b|rgb\(|rgba\(|hsl\(|hsla\(/.test(combined),
    false,
    "raw color literal found in Phase 3 render regions",
  );
});

test("Context usage ring shows the session-level cache hit ratio card (006 → 018)", async () => {
  const panel = await readFile(
    join(WEB_ROOT, "components", "SessionContextPanel.tsx"),
    "utf8",
  );

  const breakdownMarker = 'aria-label="Context breakdown"';
  const breakdownStart = panel.indexOf(breakdownMarker);
  assert.notEqual(breakdownStart, -1, "Context breakdown marker missing");
  const breakdownRegion = panel.slice(breakdownStart);

  assert.ok(breakdownRegion.includes('label="Cache hit ratio"'), "Cache hit ratio card missing (R1)");
  assert.ok(breakdownRegion.includes("ratioLabel"), "ratioLabel not used at card render site");
  assert.ok(panel.includes("sessionCacheRatio(metrics?.usage ?? null)"), "sessionCacheRatio not used");
  assert.ok(panel.includes("formatPercent"), "formatPercent not used (R3)");

  // Owner decision 2026-12-21: ring centre = largest prompt; the cache percent
  // lives ONLY on the Advanced Cache hit ratio card.
  const usageMarker = 'aria-label="Context usage"';
  const usageStart = panel.indexOf(usageMarker);
  assert.notEqual(usageStart, -1, "Context usage marker missing");
  const panelRegion = panel.slice(usageStart);
  const gateStart = panelRegion.lastIndexOf('{density === "advanced" ? (');
  assert.notEqual(gateStart, -1, "breakdown density gate missing");
  const ringStripRegion = panelRegion.slice(0, gateStart);
  assert.ok(ringStripRegion.includes("largest prompt"));
  assert.ok(ringStripRegion.includes("formatTokens(summary?.peakPromptTokens ?? null)"));
  // Owner decision 2026-12-21: single peak readout — the stats line keeps
  // first / last reported prompt / requests with usage, never a second peak.
  assert.ok(ringStripRegion.includes("last reported prompt"));
  assert.ok(ringStripRegion.includes("{summary.requestCountWithUsage} requests with usage"));
  assert.equal(ringStripRegion.includes("· peak"), false, "stats line must not repeat peak");
  assert.equal(
    />\s*\{ratioLabel\}\s*</.test(ringStripRegion),
    false,
    "ring centre must not render the ratio string",
  );
  assert.ok(breakdownRegion.includes("text={ratioLabel}"), "Cache hit ratio card is the ratio readout");

  const trajectory = await readFile(
    join(WEB_ROOT, "components", "SessionTrajectory.tsx"),
    "utf8",
  );
  // The panel hosts the only Advanced breakdown; the trajectory keeps one block.
  assert.equal(trajectory.match(/\{advanced \? \(/g)?.length, 1);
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
      "<SessionContextPanel session={session} requests={detail.requests} metrics={metrics} density={density} children={detail.children} unresolvedChildCount={detail.unresolvedChildCount} />",
    ),
    "host line must pass the loaded payload",
  );
  assert.equal(
    trajectory.match(/\{advanced \? \(/g)?.length,
    1,
    "density pin consolidated to the single Session summary block",
  );
});

/* ------------------------------------------- context ring % (card 019 P1) */

test("Context usage ring renders % of input context with honest fallback (019 P1)", async () => {
  const source = await readFile(
    join(WEB_ROOT, "components", "SessionContextPanel.tsx"),
    "utf8",
  );

  assert.ok(source.includes("buildContextRing(summary, requests)"));
  assert.ok(source.includes("formatContextRingPercent(ring.percent)"));
  assert.ok(source.includes(" of ${formatTokens(ring.limit)}"));
  assert.ok(source.includes("over limit"));
  assert.ok(source.includes("ring.reason"));
  assert.ok(source.includes("ring.reason ?? ringPercentText"));
  assert.ok(source.includes("Math.min(1, Math.max(0, ring.percent))"));
  assert.ok(source.includes("—"));
  assert.equal(
    source.includes("maxContextWindowTokens"),
    false,
    "the input+output window is never the ring denominator",
  );
  assert.equal(
    source.includes('label="Context limit"'),
    false,
    "the Context limit card label lands in Phase 5",
  );
});

/* ------------------------------------------- session subagents (019 P2) */

test("Session group row expands ranked subagent rows from payload children (019 P2)", async () => {
  const source = await readFile(
    join(WEB_ROOT, "components", "SessionContextPanel.tsx"),
    "utf8",
  );
  const trajectory = await readFile(
    join(WEB_ROOT, "components", "SessionTrajectory.tsx"),
    "utf8",
  );

  const marker = "function SessionSubagents";
  const start = source.indexOf(marker);
  assert.notEqual(start, -1, "SessionSubagents sub-component missing");
  const region = source.slice(start);
  for (const needle of [
    "buildSubagentSummary",
    "aria-label=\"Session subagents\"",
    "aria-expanded={expanded}",
    "aria-controls={panelId}",
    "subagents.linkedCount",
    "subagents.unresolvedCount",
    " linked (",
    " unresolved)",
    "No linked subagent sessions were recorded.",
    "linked subagent references could not be resolved to sessions.",
    "first ",
    'peak{" "}',
    'last{" "}',
    "requests with usage",
    "row.title",
    "row.requestCount",
    "row.tokenTotal",
    "Show",
    " more",
  ]) {
    assert.ok(region.includes(needle), `missing subagent contract ${needle}`);
  }

  // MEDIUM-2 branch pins: the empty sentence means 0 linked AND 0 unresolved;
  // unresolved-only gets its own note; rows + unresolved appends the note.
  assert.ok(region.includes("subagents.totalCount === 0"));
  assert.ok(
    region.includes("linked subagent references could not be resolved to sessions."),
  );
  const branchStart = region.indexOf('aria-label="Session subagents"');
  assert.notEqual(branchStart, -1, "Session subagents region missing");
  const branches = region.slice(branchStart);
  const unresolvedNote = "linked subagent references could not be resolved to sessions.";
  const totalZeroIndex = branches.indexOf("subagents.totalCount === 0 ? (");
  const emptySentenceIndex = branches.indexOf("No linked subagent sessions were recorded.");
  const firstElseIndex = branches.indexOf(") : (", emptySentenceIndex);
  const firstNoteIndex = branches.indexOf(unresolvedNote);
  const secondNoteIndex = branches.indexOf(unresolvedNote, firstNoteIndex + 1);
  const listIndex = branches.indexOf('<ul className="space-y-1">');
  const rowsUnresolvedGate = branches.lastIndexOf(
    "subagents.unresolvedCount > 0 ? (",
    secondNoteIndex,
  );
  assert.ok(totalZeroIndex !== -1 && totalZeroIndex < emptySentenceIndex);
  assert.ok(emptySentenceIndex < firstElseIndex);
  assert.ok(firstElseIndex < firstNoteIndex, "unresolved-only branch sits in the else of totalCount === 0");
  assert.ok(firstNoteIndex < listIndex);
  assert.ok(listIndex < secondNoteIndex, "row branch appends the unresolved note after the rows");
  assert.equal(
    branches.indexOf(unresolvedNote, secondNoteIndex + 1),
    -1,
    "exactly two unresolved-note branches (0-linked and rows-present)",
  );
  assert.ok(rowsUnresolvedGate > listIndex && rowsUnresolvedGate < secondNoteIndex);
  assert.ok(
    source.includes("buildSubagentSummary(children, unresolvedChildCount)"),
    "panel derives rows from the already-loaded payload children",
  );
  // The Session row is an Advanced-only group row (no new label= pin in P2).
  assert.equal(source.includes('label="Session"'), false);

  assert.ok(
    trajectory.includes(
      "children={detail.children} unresolvedChildCount={detail.unresolvedChildCount}",
    ),
    "host line passes children/unresolvedChildCount from the detail payload",
  );
});

/* ------------------------------------------- CLI enrichment (019 P3) */

test("CLI session-state enrichment renders invocations and prefers the native context limit (019 P3)", async () => {
  const panel = await readFile(
    join(WEB_ROOT, "components", "SessionContextPanel.tsx"),
    "utf8",
  );
  const trajectory = await readFile(
    join(WEB_ROOT, "components", "SessionTrajectory.tsx"),
    "utf8",
  );

  // Ring prefers session.contextTokenLimit while keeping the peak-limit call.
  assert.ok(panel.includes("session.contextTokenLimit === undefined"));
  assert.ok(panel.includes("buildContextRing(summary, requests, session.contextTokenLimit)"));
  assert.ok(panel.includes("buildContextRing(summary, requests)"));
  assert.ok(panel.includes("session.contextTokenLimit === undefined"));

  // CLI invocation rows live inside the existing Session subagents region.
  const marker = 'aria-label="Session subagents"';
  const componentStart = panel.indexOf("function SessionSubagents");
  assert.notEqual(componentStart, -1, "SessionSubagents sub-component missing");
  const markerIndex = panel.indexOf(marker);
  assert.notEqual(markerIndex, -1, "Session subagents region missing");
  assert.ok(markerIndex > componentStart);
  const region = panel.slice(componentStart);
  assert.ok(panel.indexOf("CLI subagent events") > markerIndex);
  for (const needle of [
    "session.subagentInvocations ?? []",
    "session.subagentInvocationCount",
    "session.subagentInvocationsTruncated",
    "{invocations.length > 0 ? (",
    "CLI subagent events",
    "subagent events",
    "invocation.displayName ?? invocation.name",
    "invocation.status",
    "invocation.totalTokens",
    "invocation.totalToolCalls",
    "invocation.durationMs",
    "formatDuration(invocation.durationMs)",
    "Showing first ",
    "invocations.",
  ]) {
    assert.ok(region.includes(needle), `missing CLI invocation contract ${needle}`);
  }

  // SC3b: title-first Session ID display, raw id demoted with the pinned label kept.
  assert.ok(
    trajectory.includes(
      'label="Session ID" value={row.sessionId} mono primary={sessionTitle}',
    ),
  );
  assert.ok(trajectory.includes("sessionTitle={session.title}"));
  assert.ok(trajectory.includes("title={primary}"));
  assert.ok(trajectory.includes("sessionTitle: string;"));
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
  assert.ok(panelSource.includes("largest prompt"));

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
  assert.equal(
    source.match(/ratioDisplayText\(ratio, ratioAnomalous\)/g)?.length,
    1,
    "ratioDisplayText remains the single string builder",
  );
  assert.ok(region.includes("ratioLabel"), "breakdown receives the shared ratio label");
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
    1,
    "SessionTrajectory consolidated to one Advanced block (018 P3)",
  );
});

test("Context breakdown hides token cards without usage and keeps tool/MCP visible (018 P2/P3)", async () => {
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

  // Owner decision 2026-12-21: when summary === null the six token-derived
  // cards (+ Cache hit ratio), the split rows and their "No token usage…"
  // sub-states are hidden; tool/MCP cards and per-tool/server rows stay.
  assert.ok(region.includes("summary: ContextUsageSummary | null"));
  const tokenGateStart = region.indexOf("{summary !== null ? (");
  assert.notEqual(tokenGateStart, -1, "summary gate missing");
  const toolCallsIndex = region.indexOf('label="Tool calls"');
  assert.notEqual(toolCallsIndex, -1, "Tool calls card missing");
  assert.ok(tokenGateStart < toolCallsIndex, "token cards must be gated on summary");
  const tokenGatedRegion = region.slice(tokenGateStart, toolCallsIndex);
  for (const label of [
    "Prompt",
    "Cached prompt",
    "Fresh prompt",
    "Output",
    "Reasoning (output)",
    "Total",
    "Cache hit ratio",
  ]) {
    assert.ok(
      tokenGatedRegion.includes(`label="${label}"`),
      `token card ${label} must sit inside the summary gate`,
    );
  }
  assert.ok(tokenGatedRegion.includes('title="Per-model prompt"') || tokenGatedRegion.includes("Per-model prompt"));
  assert.ok(tokenGatedRegion.includes('renderLabel={(row) => row.key ?? "(no agent)"}'));
  assert.ok(tokenGatedRegion.includes("No token usage was recorded by model."));
  assert.ok(tokenGatedRegion.includes("No token usage was recorded by agent."));
  const afterToolCalls = region.slice(toolCallsIndex);
  assert.ok(afterToolCalls.includes('label="MCP engagement"'));
  assert.ok(afterToolCalls.includes("toolUsage"));
  assert.ok(afterToolCalls.includes("mcpServerUsage"));
  assert.equal(afterToolCalls.includes('label="Prompt"'), false);

  // Low-2 rider: the capped agent badge block moved into the panel.
  assert.ok(region.includes("const agentIds = session.agentIds ?? [];"));
  assert.ok(region.includes("const shownAgentIds = agentIds.slice(0, 3);"));
  assert.ok(region.includes("const hiddenAgentCount = agentIds.length - shownAgentIds.length;"));
  assert.ok(region.includes("`+${hiddenAgentCount}`"));

  // LOW-3: the per-agent card deliberately sits outside the summary gate,
  // while its split rows and sub-state stay gated on a populated summary.
  assert.ok(region.includes("rows={summary !== null ? splits.agents : []}"));
  assert.ok(region.includes("showSubState={summary !== null}"));
});

/* ------------------------------------- card 018 P3 consolidation (SC6) */

test("SessionContextPanel is the only session-level aggregate surface (018)", async () => {
  const trajectory = await readFile(
    join(WEB_ROOT, "components", "SessionTrajectory.tsx"),
    "utf8",
  );
  const charts = await readFile(
    join(WEB_ROOT, "components", "SessionCharts.tsx"),
    "utf8",
  );
  const panel = await readFile(
    join(WEB_ROOT, "components", "SessionContextPanel.tsx"),
    "utf8",
  );

  const headerStart = trajectory.indexOf(
    "session {session.id} · workspace {session.workspaceHash}",
  );
  assert.notEqual(headerStart, -1, "trajectory header marker missing");
  const headerEnd = trajectory.indexOf("</p>", headerStart);
  assert.notEqual(headerEnd, -1, "trajectory header closing tag missing");
  const headerRegion = trajectory.slice(headerStart, headerEnd);

  const summaryStart = trajectory.indexOf('aria-label="Session summary"');
  assert.notEqual(summaryStart, -1, "Session summary marker missing");
  const summaryEnd = trajectory.indexOf("</section>", summaryStart);
  assert.notEqual(summaryEnd, -1, "Session summary closing tag missing");
  const summaryRegion = trajectory.slice(summaryStart, summaryEnd);

  const contextFigureStart = charts.indexOf("Context growth");
  const tokenFigureStart = charts.indexOf("Token distribution");
  assert.notEqual(contextFigureStart, -1, "Context growth figure missing");
  assert.notEqual(tokenFigureStart, -1, "Token distribution figure missing");
  const contextFigureRegion = charts.slice(contextFigureStart, tokenFigureStart);
  const tokenFigureRegion = charts.slice(tokenFigureStart);

  // RequestContent.tsx is EXCLUDED from the negatives on purpose: its carrier
  // labels are per-request disclosures, not session-level aggregates.
  const requestContent = await readFile(
    join(WEB_ROOT, "components", "RequestContent.tsx"),
    "utf8",
  );
  assert.ok(requestContent.includes('label="Prompt"'));
  assert.ok(requestContent.includes('label="Reasoning"'));

  const regions: Array<[string, string]> = [
    ["headerRegion", headerRegion],
    ["summaryRegion", summaryRegion],
    ["trajectory", trajectory],
    ["charts", charts],
    ["contextFigureRegion", contextFigureRegion],
    ["tokenFigureRegion", tokenFigureRegion],
  ];
  for (const [regionName, region] of regions) {
    for (const forbidden of [
      'label="Cache hit ratio"',
      'label="Cached"',
      'label="Prompt"',
      'label="Output"',
      'label="Reasoning"',
      'label="Total"',
      "Per-model tokens",
      "{sessionToolCallCount} tool calls",
      "· MCP servers",
      "· agent {",
      "Models {session.modelIds",
      "requestTokenBreakdown",
      "modelTokenBreakdown",
    ]) {
      assert.equal(region.includes(forbidden), false, `${forbidden} surfaced in ${regionName}`);
    }
  }

  // Per-request and time-series surfaces stay untouched.
  for (const kept of [
    'label="Cache %"',
    'label="Cached tokens"',
    '<dt className="text-ink-muted">Tool calls</dt>',
    '<dt className="text-ink-muted">MCP servers</dt>',
    "<SessionCharts requests={detail.requests} />",
  ]) {
    assert.ok(trajectory.includes(kept), `SessionTrajectory pin missing: ${kept}`);
  }
  assert.ok(contextFigureRegion.includes("connectNulls={false}"));
  assert.ok(tokenFigureRegion.includes('dataKey="outputTokens"'));
  assert.ok(tokenFigureRegion.includes('dataKey="reasoningTokens"'));
  assert.equal(tokenFigureRegion.includes('dataKey="promptTokens"'), false);
  assert.equal(tokenFigureRegion.includes('dataKey="cachedTokens"'), false);

  // Each panel card label occurs exactly once, anchored on label="…" only
  // (strip name= attributes must never double-count).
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
    const escaped = label.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
    const occurrences = panel.match(new RegExp(`label="${escaped}"`, "g")) ?? [];
    assert.equal(occurrences.length, 1, `panel label ${label} must occur exactly once`);
  }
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

test("Fixture A joined requests project the Advanced context splits (card 014)", () => {
  const requests = joinedFixtureRequests();
  assert.deepEqual(buildContextSplits(requests).models, [
    {
      key: "synthetic-model",
      requestCount: 2,
      requestsWithUsage: 2,
      promptTokens: 300,
      cachedTokens: 10,
      outputTokens: 60,
      totalTokens: 360,
    },
    {
      key: "synthetic-model-2",
      requestCount: 1,
      requestsWithUsage: 1,
      promptTokens: 50,
      cachedTokens: null,
      outputTokens: 10,
      totalTokens: 60,
    },
  ]);

  const rows = buildTrajectory(requests);
  assert.equal(rows.length, 3);
  assert.deepEqual(
    rows.map((row) => row.index),
    [1, 2, 3],
  );
  assert.equal(trajectoryIsScrollable(rows.length), false);
  assert.equal(rows.length <= TRAJECTORY_VISIBLE_ITEMS, true);
});
