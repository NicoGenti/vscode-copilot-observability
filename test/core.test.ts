import assert from "node:assert/strict";
import { copyFile, mkdir, mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { test } from "node:test";
import { fileURLToPath } from "node:url";

import { scanVsCodeStorage } from "../src/adapter/index.ts";
import type {
  AdapterScanResult,
  RawRequestRow,
  RawSession,
  RawSessionStateSession,
} from "../src/adapter/index.ts";
import {
  DEFAULT_GUARDRAILS,
  DIGEST_MAX_CHARS,
  buildContextGrowthSeries,
  buildReviewPrompt,
  buildSessionDigest,
  buildTokenDistributionSeries,
  buildViewData,
  computeMetrics,
  computeSessionMetrics,
  computeSessionTokenTotals,
  configureRedaction,
  evaluateGuardrails,
  evaluateRecommendations,
  exportHtml,
  exportJson,
  exportMarkdown,
  getRedactionRunSecret,
  normalizeScan,
  redactSession,
  runScan,
  redactText,
  sanitizeExportPayload,
  sessionProjectKey,
} from "../src/core/index.ts";
import type {
  ExportPayload,
  NormalizedScan,
  RedactedRequest,
  RedactedSession,
  Request,
  Session,
  SessionMetrics,
} from "../src/core/index.ts";
import { redactTitle } from "../src/core/redact.ts";

/**
 * Phase 3 core pipeline verification. All inputs are synthetic records shaped
 * like the committed fixtures; no live VS Code storage is read (DR-10), and no
 * raw user string is asserted into an export.
 */

const FIXED_GENERATED_AT = "2026-11-26T12:00:00.000Z";
const FIXTURES_ROOT = fileURLToPath(new URL("./fixtures/", import.meta.url));

const MERGE_SESSION_ID = "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa";
const EMPTY_SESSION_ID = "bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb";
const MERGE_FILE_A = "workspaceStorage/aaaa/chatSessions/merge.json";
const MERGE_FILE_B = "workspaceStorage/aaaa/chatSessions/merge.jsonl";

const METRICS_S1 = "11111111-1111-4111-8111-111111111111";
const METRICS_S2 = "22222222-2222-4222-8222-222222222222";
const METRICS_S3 = "33333333-3333-4333-8333-333333333333";
const METRICS_FILE_1 = "workspaceStorage/1111/chatSessions/s1.json";
const METRICS_FILE_2 = "workspaceStorage/2222/chatSessions/s2.json";
const METRICS_FILE_3 = "workspaceStorage/3333/chatSessions/s3.json";
const DAY_ONE = Date.UTC(2024, 9, 27);
const DAY_TWO = Date.UTC(2024, 9, 28);

function rawSession(
  overrides: Partial<RawSession> & Pick<RawSession, "workspaceHash" | "relativePath">,
): RawSession {
  return { sizeBytes: 1, source: "class-a", ...overrides };
}

function rawRequest(
  overrides: Partial<RawRequestRow> & Pick<RawRequestRow, "workspaceHash" | "relativePath">,
): RawRequestRow {
  return { sizeBytes: 1, source: "class-a", ...overrides };
}

function scanResult(
  sessions: RawSession[],
  requests: RawRequestRow[],
  diagnostics: AdapterScanResult["diagnostics"] = [],
): AdapterScanResult {
  return {
    sessions,
    requests,
    diagnostics,
    stats: { filesScanned: sessions.length, jsonlLines: 0, skipped: 0 },
  };
}

function usageMetadata(
  promptTokens: number,
  outputTokens: number,
  totalTokens: number,
  extra: { cached?: number; reasoning?: number } = {},
): NonNullable<RawRequestRow["result"]> {
  return {
    metadata: {
      promptTokens,
      outputTokens,
      summaries: [
        {
          usage: {
            total_tokens: totalTokens,
            prompt_tokens: promptTokens,
            completion_tokens: outputTokens,
            ...(extra.cached === undefined
              ? {}
              : { prompt_tokens_details: { cached_tokens: extra.cached } }),
            ...(extra.reasoning === undefined
              ? {}
              : {
                  completion_tokens_details: { reasoning_tokens: extra.reasoning },
                }),
          },
        },
      ],
    },
  };
}

function mergeScan(): AdapterScanResult {
  return scanResult(
    [
      rawSession({
        workspaceHash: "aaaa",
        relativePath: MERGE_FILE_A,
        source: "class-a",
        sessionId: MERGE_SESSION_ID,
        creationDate: 1730000000000,
        lastMessageDate: 1730000300000,
        customTitle: "MERGE SECRET TITLE",
        initialLocation: "MERGE SECRET LOCATION",
        requesterUsername: "MERGE SECRET USER",
        responderUsername: "MERGE SECRET RESPONDER",
      }),
      rawSession({
        workspaceHash: "aaaa",
        relativePath: MERGE_FILE_B,
        source: "class-b",
        sessionId: MERGE_SESSION_ID,
        creationDate: 1730000000000,
        lastMessageDate: 1730000400000,
      }),
      rawSession({
        workspaceHash: "bbbb",
        relativePath: "workspaceStorage/bbbb/chatSessions/empty.json",
        source: "class-a",
        sessionId: EMPTY_SESSION_ID,
        creationDate: 1730000600000,
      }),
    ],
    [
      rawRequest({
        workspaceHash: "aaaa",
        relativePath: MERGE_FILE_A,
        source: "class-a",
        sessionId: MERGE_SESSION_ID,
        requestId: "req-1",
        timestamp: 1730000100000,
        modelId: "model-a",
        result: { timings: { firstProgress: 100, totalElapsed: 1000 } },
        timeSpentWaiting: 50,
        vote: 1,
      }),
      rawRequest({
        workspaceHash: "aaaa",
        relativePath: MERGE_FILE_A,
        source: "class-a",
        sessionId: MERGE_SESSION_ID,
        requestId: "req-2",
        timestamp: 1730000200000,
        modelId: "model-a",
        result: { timings: { firstProgress: 200, totalElapsed: 2000 } },
        timeSpentWaiting: 100,
      }),
      rawRequest({
        workspaceHash: "aaaa",
        relativePath: MERGE_FILE_B,
        source: "class-b",
        sessionId: MERGE_SESSION_ID,
        requestId: "req-2",
        timestamp: 1730000200000,
        modelId: "model-a",
        result: {
          timings: { firstProgress: 250, totalElapsed: 2100 },
          ...usageMetadata(100, 50, 150, { cached: 10, reasoning: 5 }),
        },
      }),
      rawRequest({
        workspaceHash: "aaaa",
        relativePath: MERGE_FILE_B,
        source: "class-b",
        sessionId: MERGE_SESSION_ID,
        requestId: "req-3",
        timestamp: 1730000500000,
        modelId: "model-b",
        result: usageMetadata(200, 100, 300),
      }),
    ],
  );
}

function metricsScan(): AdapterScanResult {
  return scanResult(
    [
      rawSession({
        workspaceHash: "1111",
        relativePath: METRICS_FILE_1,
        sessionId: METRICS_S1,
        creationDate: DAY_ONE,
      }),
      rawSession({
        workspaceHash: "2222",
        relativePath: METRICS_FILE_2,
        sessionId: METRICS_S2,
        creationDate: DAY_ONE,
      }),
      rawSession({
        workspaceHash: "3333",
        relativePath: METRICS_FILE_3,
        sessionId: METRICS_S3,
        creationDate: DAY_TWO,
      }),
    ],
    [
      rawRequest({
        workspaceHash: "1111",
        relativePath: METRICS_FILE_1,
        sessionId: METRICS_S1,
        requestId: "m-1",
        timestamp: DAY_ONE,
        modelId: "alpha",
        result: {
          timings: { firstProgress: 10, totalElapsed: 100 },
          ...usageMetadata(10, 5, 15, { cached: 1, reasoning: 2 }),
        },
        timeSpentWaiting: 5,
      }),
      rawRequest({
        workspaceHash: "1111",
        relativePath: METRICS_FILE_1,
        sessionId: METRICS_S1,
        requestId: "m-2",
        timestamp: DAY_ONE + 100_000,
        modelId: "alpha",
        result: { timings: { firstProgress: 20, totalElapsed: 300 }, ...usageMetadata(30, 10, 40) },
        timeSpentWaiting: 15,
      }),
      rawRequest({
        workspaceHash: "2222",
        relativePath: METRICS_FILE_2,
        sessionId: METRICS_S2,
        requestId: "m-3",
        timestamp: DAY_TWO,
        modelId: "beta",
        result: { timings: { firstProgress: 30, totalElapsed: 200 } },
      }),
      rawRequest({
        workspaceHash: "2222",
        relativePath: METRICS_FILE_2,
        sessionId: METRICS_S2,
        requestId: "m-4",
        timestamp: DAY_TWO + 100_000,
        modelId: "beta",
        result: { timings: { firstProgress: 40, totalElapsed: 400 }, ...usageMetadata(50, 20, 70) },
        timeSpentWaiting: 25,
      }),
    ],
  );
}

function smallSampleScan(): AdapterScanResult {
  return scanResult(
    [
      rawSession({
        workspaceHash: "4444",
        relativePath: "workspaceStorage/4444/chatSessions/small.json",
        sessionId: "44444444-4444-4444-8444-444444444444",
        creationDate: DAY_ONE,
      }),
    ],
    [10, 20, 30].map((totalElapsed, index) =>
      rawRequest({
        workspaceHash: "4444",
        relativePath: "workspaceStorage/4444/chatSessions/small.json",
        sessionId: "44444444-4444-4444-8444-444444444444",
        requestId: `small-${index}`,
        timestamp: DAY_ONE + index * 1000,
        modelId: "small-model",
        result: { timings: { totalElapsed } },
      }),
    ),
  );
}

test("normalizes and merges Class A snapshots with Class B usage rows by sessionId", () => {
  const normalized = normalizeScan(mergeScan());
  assert.equal(normalized.sessions.length, 2);
  assert.equal(normalized.requests.length, 3);

  const merged = normalized.sessions.find((session) => session.id === MERGE_SESSION_ID);
  assert.ok(merged);
  assert.equal(merged.title, "MERGE SECRET TITLE");
  assert.equal(merged.requestCount, 3);
  assert.deepEqual(merged.modelIds, ["model-a", "model-b"]);
  assert.equal(merged.hasTokenUsage, true);
  assert.equal(merged.createdAt, 1730000000000);
  assert.equal(merged.lastActivityAt, 1730000500000);

  const req2 = normalized.requests.find((request) => request.id === "req-2");
  assert.ok(req2);
  assert.equal(req2.timestamp, 1730000200000);
  assert.equal(req2.timing.firstProgressMs, 200);
  assert.equal(req2.timing.totalElapsedMs, 2000);
  assert.deepEqual(req2.usage, {
    promptTokens: 100,
    outputTokens: 50,
    totalTokens: 150,
    cachedTokens: 10,
    reasoningTokens: 5,
  });

  const req1 = normalized.requests.find((request) => request.id === "req-1");
  assert.ok(req1);
  assert.equal(req1.usage, null);
  assert.equal(req1.waitMs, 50);
  assert.equal(req1.vote, 1);

  const empty = normalized.sessions.find((session) => session.id === EMPTY_SESSION_ID);
  assert.ok(empty);
  assert.equal(empty.requestCount, 0);
  assert.equal(empty.lastActivityAt, 1730000600000);
  assert.equal(empty.hasTokenUsage, false);
});

test("tolerates partial records and preserves adapter diagnostics per session", () => {
  const file = "workspaceStorage/cccc/chatSessions/partial.json";
  const result = scanResult(
    [rawSession({ workspaceHash: "cccc", relativePath: file })],
    [rawRequest({ workspaceHash: "cccc", relativePath: file, message: { text: "<raw prompt>" } })],
    [{ code: "missing-request-field", file, message: "missing or invalid field: requestId" }],
  );
  const extra = {
    code: "file-read-error" as const,
    file,
    message: "file could not be read; skipped",
  };

  const first = normalizeScan(result, [extra]);
  const second = normalizeScan(result, [extra]);

  assert.equal(first.sessions.length, 1);
  assert.equal(first.requests.length, 1);
  assert.equal(first.sessions[0].id, second.sessions[0].id);
  assert.equal(first.sessions[0].createdAt, null);
  assert.equal(first.sessions[0].lastActivityAt, null);
  assert.equal(first.sessions[0].requestCount, 1);
  assert.equal(first.requests[0].timestamp, null);
  assert.equal(first.requests[0].modelId, "unknown-model");
  assert.equal(first.requests[0].usage, null);
  assert.deepEqual(first.sessions[0].diagnostics.map((diagnostic) => diagnostic.code).sort(), [
    "file-read-error",
    "missing-request-field",
  ]);
  assert.equal(first.diagnostics.length, 2);
});

/* ------------------------------------ card 004: origin stores + titles */

const ORIGIN_EDITOR_ID = "11111111-1111-4111-8111-111111111111";
const ORIGIN_LEGACY_ID = "22222222-2222-4222-8222-222222222222";

function sessionStateDir(
  sessionId: string,
  workspace: RawSessionStateSession["workspace"],
): RawSessionStateSession {
  return {
    sessionId,
    relativePath: `.copilot/session-state/${sessionId}`,
    workspacePresent: workspace !== undefined,
    workspace,
    eventsPresent: false,
    eventCount: 0,
    events: [],
  };
}

test("normalize carries originStore and maps a user-named CLI workspace title only (card 004)", () => {
  const result: AdapterScanResult = {
    sessions: [
      rawSession({
        workspaceHash: "tagged",
        relativePath: "workspaceStorage/tagged/chatSessions/s.json",
        sessionId: ORIGIN_EDITOR_ID,
        originStore: "editor-chat",
        creationDate: DAY_ONE,
      }),
      rawSession({
        workspaceHash: "legacy",
        relativePath: "workspaceStorage/legacy/chatSessions/s.json",
        sessionId: ORIGIN_LEGACY_ID,
        creationDate: DAY_ONE,
      }),
    ],
    requests: [],
    diagnostics: [],
    stats: { filesScanned: 2, jsonlLines: 0, skipped: 0 },
    stores: {
      sessions: [
        { store: "agent-host", sessionId: "agent://copilot/agent-one" },
        { store: "copilot-chat", sessionId: "chat-one" },
        { store: "copilot-cli", sessionId: "cli-one" },
        { store: "copilot-cli", sessionId: "cli-two" },
      ],
      usageEvents: [],
      chatLinks: [],
      agentHostProjectState: [],
      storesScanned: ["agent-host", "copilot-chat", "copilot-cli"],
      filteredProviderCounts: {},
    },
    sessionState: [
      sessionStateDir("cli-one", { id: "cli-one", name: "User named session", userNamed: true }),
      sessionStateDir("cli-two", { id: "cli-two", name: "Auto generated name", userNamed: false }),
    ],
  };

  const normalized = normalizeScan(result);
  const byId = new Map(normalized.sessions.map((session) => [session.id, session]));

  assert.equal(byId.get(ORIGIN_EDITOR_ID)?.originStore, "editor-chat");
  assert.equal(byId.get(ORIGIN_LEGACY_ID)?.originStore, null, "untagged stays null (DR-11)");

  assert.equal(byId.get("cli-agent-one")?.originStore, "agent-host");
  assert.equal(byId.get("cli-chat-one")?.originStore, "copilot-chat-store");
  assert.equal(byId.get("cli-cli-one")?.originStore, "copilot-cli");

  // `user_named: true` → the workspace name becomes the title.
  assert.equal(byId.get("cli-cli-one")?.title, "User named session");
  // `user_named: false` → no title invented from an automatic name.
  assert.equal(byId.get("cli-cli-two")?.title, null);

  // Title posture (card 004 R8): the user-named label survives redaction
  // verbatim, while an absent title keeps the stable untitled hash.
  const userNamed = byId.get("cli-cli-one");
  assert.ok(userNamed);
  assert.equal(redactSession(userNamed).title, "User named session");
  const automatic = byId.get("cli-cli-two");
  assert.ok(automatic);
  assert.match(redactSession(automatic).title, /^untitled [0-9a-f]{8}$/);
});

test("redacts stably within a run, shows titles verbatim, and keeps text hashing idempotent", () => {
  const normalized = normalizeScan(mergeScan());
  const merged = normalized.sessions.find((session) => session.id === MERGE_SESSION_ID);
  assert.ok(merged);

  const first = redactSession(merged);
  const second = redactSession(merged);

  assert.equal(first.title, second.title);
  assert.equal(first.title, "MERGE SECRET TITLE", "a present title is a user label, shown verbatim");
  assert.match(first.initialLocation ?? "", /^location [0-9a-f]{8}$/);
  assert.match(first.requesterUsername ?? "", /^user [0-9a-f]{8}$/);
  assert.match(first.responderUsername ?? "", /^user [0-9a-f]{8}$/);
  assert.equal(redactText("hello"), redactText("hello"));
  assert.notEqual(redactText("hello"), redactText("world"));
  const placeholder = redactText("hello");
  assert.equal(redactText(placeholder), placeholder, "placeholders stay idempotent");
});

test("title posture: present title verbatim, absent title keeps untitled <hash8>(seed)", () => {
  const seed = "session-seed";
  assert.equal(redactTitle("Custom title", seed), "Custom title");
  assert.equal(redactTitle("   spaced label   ", seed), "   spaced label   ", "verbatim, not trimmed");

  const missing = redactTitle(null, seed);
  assert.match(missing, /^untitled [0-9a-f]{8}$/);
  assert.equal(redactTitle("", seed), missing, "empty title uses the same fallback");
  assert.equal(redactTitle(null, seed), missing, "fallback is deterministic for a seed");
  assert.notEqual(redactTitle(null, "other-seed"), missing, "the seed still keys the fallback");
});

test("keyed redaction: placeholders are stable within a run and differ across secrets", () => {
  const original = getRedactionRunSecret();
  try {
    configureRedaction({ runSecret: "run-secret-one" });
    const first = redactText("SAME CONTENT");
    assert.match(first, /^text [0-9a-f]{8}$/);
    assert.equal(redactText("SAME CONTENT"), first, "labels must be stable within one secret");

    configureRedaction({ runSecret: "run-secret-two" });
    const second = redactText("SAME CONTENT");
    assert.notEqual(first, second, "a different run secret must yield a different placeholder");

    configureRedaction({ runSecret: "run-secret-one" });
    assert.equal(redactText("SAME CONTENT"), first, "re-configuring must be deterministic");
  } finally {
    configureRedaction({ runSecret: original });
  }
});

test("the default run secret is 256-bit random and never appears in a placeholder", () => {
  const secret = getRedactionRunSecret();
  assert.match(secret, /^[0-9a-f]{64}$/);
  assert.equal(redactText("anything").includes(secret), false);
});

test("computes hand-checked aggregate metrics with nearest-rank p90", () => {
  const normalized = normalizeScan(metricsScan());
  const metrics = computeMetrics(normalized.sessions, normalized.requests);

  assert.deepEqual(metrics.totals, { sessions: 3, requests: 4, activeDays: 2 });
  assert.deepEqual(metrics.daily, [
    { date: "2024-10-27", requests: 2 },
    { date: "2024-10-28", requests: 2 },
  ]);

  const alpha = metrics.models.find((model) => model.modelId === "alpha");
  assert.ok(alpha);
  assert.equal(alpha.requestCount, 2);
  assert.equal(alpha.requestsWithUsage, 2);
  assert.deepEqual(alpha.tokenUsage, {
    promptTokens: 40,
    outputTokens: 15,
    totalTokens: 55,
    cachedTokens: 1,
    reasoningTokens: 2,
  });
  assert.deepEqual(alpha.timing.totalElapsed, { count: 2, medianMs: 200, p90Ms: 300 });
  assert.deepEqual(alpha.timing.waitMs, { count: 2, medianMs: 10, p90Ms: 15 });

  const beta = metrics.models.find((model) => model.modelId === "beta");
  assert.ok(beta);
  assert.equal(beta.requestCount, 2);
  assert.equal(beta.requestsWithUsage, 1);
  assert.deepEqual(beta.tokenUsage, {
    promptTokens: 50,
    outputTokens: 20,
    totalTokens: 70,
    cachedTokens: 0,
    reasoningTokens: 0,
  });
  assert.deepEqual(beta.timing.totalElapsed, { count: 2, medianMs: 300, p90Ms: 400 });
  assert.deepEqual(beta.timing.waitMs, { count: 1, medianMs: 25, p90Ms: 25 });

  assert.deepEqual(metrics.timing.totalElapsed, { count: 4, medianMs: 250, p90Ms: 400 });
  assert.deepEqual(metrics.timing.waitMs, { count: 3, medianMs: 15, p90Ms: 25 });
  assert.deepEqual(metrics.topSessions, [
    { sessionId: METRICS_S1, requestCount: 2 },
    { sessionId: METRICS_S2, requestCount: 2 },
  ]);
});

test("uses nearest-rank p90 for fewer than ten samples", () => {
  const normalized = normalizeScan(smallSampleScan());
  const metrics = computeMetrics(normalized.sessions, normalized.requests);
  assert.deepEqual(metrics.timing.totalElapsed, { count: 3, medianMs: 20, p90Ms: 30 });
});

// ---------------------------------------------------------------------------
// Card 003 Phase 1: pre-aggregation window and project filters
// ---------------------------------------------------------------------------

const FILTER_ALPHA_SESSION = "f1111111-1111-4111-8111-111111111111";
const FILTER_BETA_SESSION = "f2222222-2222-4222-8222-222222222222";
const FILTER_NULL_PROJECT_SESSION = "f3333333-3333-4333-8333-333333333333";

function filterSession(
  overrides: Partial<Session> &
    Pick<Session, "id" | "projectPath" | "createdAt" | "lastActivityAt">,
): Session {
  return {
    workspaceHash: "filter",
    title: null,
    initialLocation: null,
    requesterUsername: null,
    responderUsername: null,
    requestCount: 0,
    modelIds: [],
    hasTokenUsage: false,
    tokenTotal: null,
    originStore: null,
    parentId: null,
    childIds: [],
    diagnostics: [],
    ...overrides,
  };
}

function filterRequest(
  overrides: Partial<Request> & Pick<Request, "id" | "sessionId" | "timestamp">,
): Request {
  return {
    modelId: "filter-model",
    timing: { firstProgressMs: null, totalElapsedMs: null },
    waitMs: null,
    usage: null,
    vote: null,
    content: null,
    ...overrides,
  };
}

/**
 * Fixed synthetic fixture: two project groups on two UTC days plus a
 * `(no project)` session whose activity straddles the first window edge.
 */
function filterFixture(): { sessions: Session[]; requests: Request[] } {
  const sessions = [
    filterSession({
      id: FILTER_ALPHA_SESSION,
      projectPath: "C:\\Work\\Alpha\\",
      createdAt: DAY_ONE,
      lastActivityAt: DAY_ONE + 1_000,
      requestCount: 2,
      modelIds: ["filter-alpha"],
    }),
    filterSession({
      id: FILTER_BETA_SESSION,
      projectPath: "C:\\Work\\Beta",
      createdAt: DAY_TWO,
      lastActivityAt: DAY_TWO + 1_000,
      requestCount: 1,
      modelIds: ["filter-beta"],
    }),
    filterSession({
      id: FILTER_NULL_PROJECT_SESSION,
      projectPath: null,
      createdAt: DAY_ONE + 500,
      lastActivityAt: DAY_ONE + 1_500,
      requestCount: 1,
      modelIds: ["filter-none"],
    }),
  ];

  const requests = [
    filterRequest({
      id: "filter-a1",
      sessionId: FILTER_ALPHA_SESSION,
      timestamp: DAY_ONE,
      modelId: "filter-alpha",
      timing: { firstProgressMs: 1, totalElapsedMs: 100 },
    }),
    filterRequest({
      id: "filter-a2",
      sessionId: FILTER_ALPHA_SESSION,
      timestamp: DAY_ONE + 1_000,
      modelId: "filter-alpha",
      timing: { firstProgressMs: 2, totalElapsedMs: 200 },
    }),
    filterRequest({
      id: "filter-b1",
      sessionId: FILTER_BETA_SESSION,
      timestamp: DAY_TWO,
      modelId: "filter-beta",
      timing: { firstProgressMs: 3, totalElapsedMs: 300 },
    }),
    filterRequest({
      id: "filter-n1",
      sessionId: FILTER_NULL_PROJECT_SESSION,
      timestamp: DAY_ONE + 1_500,
      modelId: "filter-none",
      timing: { firstProgressMs: 4, totalElapsedMs: 400 },
    }),
  ];

  return { sessions, requests };
}

test("computeMetrics without filter bounds is the unchanged baseline", () => {
  const { sessions, requests } = filterFixture();
  const baseline = computeMetrics(sessions, requests);

  assert.deepEqual(baseline, computeMetrics(sessions, requests, {}));
  assert.deepEqual(
    baseline,
    computeMetrics(sessions, requests, {
      fromMs: undefined,
      toMs: undefined,
      projectKeys: undefined,
    }),
  );
  assert.deepEqual(
    baseline,
    computeMetrics(sessions, requests, { projectKeys: new Set<string>() }),
  );
  assert.deepEqual(baseline.totals, { sessions: 3, requests: 4, activeDays: 2 });
});

test("computeMetrics applies an inclusive window to sessions and requests before aggregation", () => {
  const { sessions, requests } = filterFixture();
  const metrics = computeMetrics(sessions, requests, {
    fromMs: DAY_ONE,
    toMs: DAY_ONE + 1_000,
  });

  assert.deepEqual(metrics.totals, { sessions: 2, requests: 2, activeDays: 1 });
  assert.deepEqual(metrics.daily, [{ date: "2024-10-27", requests: 2 }]);
  assert.deepEqual(
    metrics.models.map((model) => model.modelId),
    ["filter-alpha"],
  );
  assert.deepEqual(metrics.topSessions, [{ sessionId: FILTER_ALPHA_SESSION, requestCount: 2 }]);
  assert.deepEqual(metrics.timing.totalElapsed, { count: 2, medianMs: 150, p90Ms: 200 });
});

test("computeMetrics filters both sessions and their requests by project group key", () => {
  const { sessions, requests } = filterFixture();

  // Keys arrive already folded; the session path itself may still carry a
  // trailing separator and a different drive-letter case.
  const alpha = computeMetrics(sessions, requests, {
    projectKeys: new Set(["c:\\work\\alpha"]),
  });
  assert.deepEqual(alpha.totals, { sessions: 1, requests: 2, activeDays: 1 });
  assert.deepEqual(alpha.topSessions, [{ sessionId: FILTER_ALPHA_SESSION, requestCount: 2 }]);

  const noProject = computeMetrics(sessions, requests, {
    projectKeys: new Set(["(no project)"]),
  });
  assert.deepEqual(noProject.totals, { sessions: 1, requests: 1, activeDays: 1 });
  assert.deepEqual(noProject.topSessions, [
    { sessionId: FILTER_NULL_PROJECT_SESSION, requestCount: 1 },
  ]);
});

test("computeMetrics combines window and project filters", () => {
  const { sessions, requests } = filterFixture();
  const metrics = computeMetrics(sessions, requests, {
    fromMs: DAY_TWO,
    toMs: DAY_TWO + 1_000,
    projectKeys: new Set(["c:\\work\\beta"]),
  });

  assert.deepEqual(metrics.totals, { sessions: 1, requests: 1, activeDays: 1 });
  assert.deepEqual(metrics.daily, [{ date: "2024-10-28", requests: 1 }]);
  assert.deepEqual(metrics.topSessions, [{ sessionId: FILTER_BETA_SESSION, requestCount: 1 }]);
});

test("computeMetrics window boundaries are inclusive on both ends", () => {
  const { sessions, requests } = filterFixture();
  const metrics = computeMetrics(sessions, requests, {
    fromMs: DAY_ONE + 1_000,
    toMs: DAY_ONE + 1_000,
    projectKeys: new Set(["c:\\work\\alpha"]),
  });

  assert.deepEqual(metrics.totals, { sessions: 1, requests: 1, activeDays: 1 });
  assert.deepEqual(metrics.topSessions, [{ sessionId: FILTER_ALPHA_SESSION, requestCount: 1 }]);
});

test("computeMetrics returns zeroed aggregates when the window matches nothing", () => {
  const { sessions, requests } = filterFixture();
  const metrics = computeMetrics(sessions, requests, {
    fromMs: DAY_TWO + 2_000,
    toMs: DAY_TWO + 3_000,
  });

  assert.deepEqual(metrics.totals, { sessions: 0, requests: 0, activeDays: 0 });
  assert.deepEqual(metrics.daily, []);
  assert.deepEqual(metrics.models, []);
  assert.deepEqual(metrics.topSessions, []);
  assert.deepEqual(metrics.timing.totalElapsed, { count: 0, medianMs: null, p90Ms: null });
  assert.deepEqual(metrics.timing.waitMs, { count: 0, medianMs: null, p90Ms: null });
});

test("null session endpoints are unbounded; a null request timestamp needs an unbounded window", () => {
  const sessions = [
    filterSession({
      id: "filter-null-both",
      projectPath: null,
      createdAt: null,
      lastActivityAt: null,
    }),
    filterSession({
      id: "filter-null-start",
      projectPath: null,
      createdAt: null,
      lastActivityAt: DAY_ONE + 500,
    }),
    filterSession({
      id: "filter-null-end",
      projectPath: null,
      createdAt: DAY_ONE + 500,
      lastActivityAt: null,
    }),
  ];
  const requests = [
    filterRequest({ id: "filter-null-ts", sessionId: "filter-null-both", timestamp: null }),
    filterRequest({
      id: "filter-known-ts",
      sessionId: "filter-null-start",
      timestamp: DAY_ONE + 500,
    }),
  ];

  // No bound: timestamp-less requests still count in totals (but not in daily).
  assert.deepEqual(computeMetrics(sessions, requests).totals, {
    sessions: 3,
    requests: 2,
    activeDays: 1,
  });

  // Bounded window: null endpoints are open, so no session is provably outside;
  // the timestamp-less request has no place in a bounded window.
  assert.deepEqual(
    computeMetrics(sessions, requests, {
      fromMs: DAY_ONE,
      toMs: DAY_ONE + 1_000,
    }).totals,
    { sessions: 3, requests: 1, activeDays: 1 },
  );

  // A known end before the window excludes `filter-null-start`; an unknown end
  // keeps `filter-null-end`; no request falls inside this later window.
  const later = computeMetrics(sessions, requests, {
    fromMs: DAY_TWO,
    toMs: DAY_TWO + 1_000,
  });
  assert.equal(later.totals.sessions, 2);
  assert.equal(later.totals.requests, 0);
  assert.equal(later.totals.activeDays, 0);
});

/* --------------------------- card 004: store scoping + session series */

function storeScopeFixture(): NormalizedScan {
  const sessions = [
    filterSession({
      id: "store-editor",
      projectPath: "C:\\Work\\Alpha",
      createdAt: DAY_ONE,
      lastActivityAt: DAY_ONE + 1_000,
      requestCount: 1,
      originStore: "editor-chat",
    }),
    filterSession({
      id: "store-empty",
      projectPath: null,
      createdAt: DAY_TWO,
      lastActivityAt: DAY_TWO + 1_000,
      requestCount: 1,
      originStore: "empty-window",
    }),
    filterSession({
      id: "store-untagged",
      projectPath: "C:\\Work\\Alpha",
      createdAt: DAY_ONE + 500,
      lastActivityAt: DAY_ONE + 500,
      requestCount: 1,
      originStore: null,
    }),
  ];
  const requests = [
    filterRequest({ id: "store-r-editor", sessionId: "store-editor", timestamp: DAY_ONE + 100 }),
    filterRequest({ id: "store-r-empty", sessionId: "store-empty", timestamp: DAY_TWO }),
    filterRequest({
      id: "store-r-untagged",
      sessionId: "store-untagged",
      timestamp: DAY_ONE + 200,
    }),
  ];
  return {
    sessions,
    requests,
    diagnostics: [],
    stats: { filesScanned: 3, jsonlLines: 0, skipped: 0 },
  };
}

test("buildViewData scopes sessions and metrics to one origin store before redaction", () => {
  const normalized = storeScopeFixture();

  const editor = buildViewData(normalized, { storeFilter: "editor-chat" });
  assert.deepEqual(editor.sessions.map((session) => session.id), ["store-editor"]);
  assert.equal(editor.sessions[0]?.originStore, "editor-chat");
  assert.deepEqual(editor.requests.map((request) => request.id), ["store-r-editor"]);
  assert.deepEqual(editor.metrics.totals, { sessions: 1, requests: 1, activeDays: 1 });
  assert.deepEqual(
    editor.metrics.sessions.map((point) => point.sessionId),
    ["store-editor"],
  );

  const emptyWindow = buildViewData(normalized, { storeFilter: "empty-window" });
  assert.deepEqual(emptyWindow.sessions.map((session) => session.id), ["store-empty"]);

  // F5 leniency: unknown store → empty data, no error.
  const unknown = buildViewData(normalized, { storeFilter: "no-such-store" });
  assert.deepEqual(unknown.sessions, []);
  assert.deepEqual(unknown.requests, []);
  assert.deepEqual(unknown.metrics.totals, { sessions: 0, requests: 0, activeDays: 0 });
  assert.deepEqual(unknown.metrics.sessions, []);
  assert.equal(unknown.metrics.sessionsTotal, 0);
  assert.equal(unknown.metrics.sessionsTruncated, false);

  // Untagged sessions are excluded whenever a store filter is present; an
  // absent filter keeps them (no behavior change for existing callers).
  const all = buildViewData(normalized, {});
  assert.equal(all.sessions.length, 3);
  const untaggedOnly = all.sessions.find((session) => session.id === "store-untagged");
  assert.ok(untaggedOnly);
  assert.equal(untaggedOnly.originStore, null);
});

test("buildViewData composes store scope with the time and project metrics filters", () => {
  const normalized = storeScopeFixture();
  // Production enables verbatim project paths, so the project fold sees the
  // real path the filter names (card 003 F1).
  try {
    configureRedaction({ showProjectPaths: true });

    const composed = buildViewData(normalized, {
      storeFilter: "editor-chat",
      metricsFilter: {
        fromMs: DAY_ONE,
        toMs: DAY_ONE + 500,
        projectKeys: new Set([sessionProjectKey("C:\\Work\\Alpha")]),
      },
    });

    assert.deepEqual(
      composed.sessions.map((session) => session.id),
      ["store-editor"],
    );
    assert.deepEqual(composed.metrics.totals, { sessions: 1, requests: 1, activeDays: 1 });
    assert.deepEqual(composed.metrics.daily, [{ date: "2024-10-27", requests: 1 }]);
    assert.equal(composed.metrics.sessionsTotal, 1);

    // Store first, then project: a store with no sessions in that project is empty.
    const emptyProject = buildViewData(normalized, {
      storeFilter: "empty-window",
      metricsFilter: { projectKeys: new Set([sessionProjectKey("C:\\Work\\Alpha")]) },
    });
    assert.deepEqual(emptyProject.metrics.totals, { sessions: 0, requests: 0, activeDays: 0 });
  } finally {
    configureRedaction({ showProjectPaths: false });
  }
});

test("computeMetrics emits a bounded, ascending per-session token series", () => {
  const sessions: Session[] = [];
  const requests: Request[] = [];
  for (let index = 0; index < 205; index += 1) {
    const id = `series-${String(index).padStart(3, "0")}`;
    sessions.push(
      filterSession({
        id,
        projectPath: null,
        createdAt: DAY_ONE + index * 1_000,
        lastActivityAt: DAY_ONE + index * 1_000,
      }),
    );
  }
  requests.push(
    filterRequest({
      id: "series-usage",
      sessionId: "series-000",
      timestamp: DAY_ONE,
      usage: {
        promptTokens: 10,
        outputTokens: 5,
        totalTokens: 15,
        cachedTokens: null,
        reasoningTokens: null,
      },
    }),
  );

  const metrics = computeMetrics(sessions, requests);
  assert.equal(metrics.sessionsTotal, 205);
  assert.equal(metrics.sessionsTruncated, true);
  assert.equal(metrics.sessions.length, 200, "the series is capped at 200 entries");
  assert.deepEqual(metrics.sessions[0], {
    sessionId: "series-000",
    startedAt: DAY_ONE,
    tokenTotal: 15,
    requestCount: 1,
  });
  assert.equal(metrics.sessions[1]?.tokenTotal, null, "no usage is never an invented 0");

  const startedAt = metrics.sessions.map((point) => point.startedAt ?? Number.NEGATIVE_INFINITY);
  for (let index = 1; index < startedAt.length; index += 1) {
    assert.ok(
      (startedAt[index - 1] ?? Number.NEGATIVE_INFINITY) <=
        (startedAt[index] ?? Number.NEGATIVE_INFINITY),
      "the series is ascending by startedAt",
    );
  }
});

test("session series sorts null starts last and derives tokenTotal from filtered requests", () => {
  const sessions = [
    filterSession({
      id: "series-null",
      projectPath: null,
      createdAt: null,
      lastActivityAt: null,
    }),
    filterSession({ id: "series-late", projectPath: null, createdAt: DAY_TWO, lastActivityAt: DAY_TWO }),
    filterSession({ id: "series-early", projectPath: null, createdAt: DAY_ONE, lastActivityAt: DAY_ONE }),
  ];
  const requests = [
    filterRequest({ id: "series-r-null", sessionId: "series-null", timestamp: null }),
    filterRequest({
      id: "series-r-zero",
      sessionId: "series-late",
      timestamp: DAY_TWO,
      usage: {
        promptTokens: 0,
        outputTokens: 0,
        totalTokens: 0,
        cachedTokens: null,
        reasoningTokens: null,
      },
    }),
  ];

  const metrics = computeMetrics(sessions, requests);
  assert.deepEqual(
    metrics.sessions.map((point) => point.sessionId),
    ["series-early", "series-late", "series-null"],
    "null startedAt sorts last",
  );
  assert.equal(metrics.sessionsTotal, 3);
  assert.equal(metrics.sessionsTruncated, false);
  assert.deepEqual(metrics.sessions[1], {
    sessionId: "series-late",
    startedAt: DAY_TWO,
    tokenTotal: 0,
    requestCount: 1,
  });
  assert.deepEqual(metrics.sessions[2], {
    sessionId: "series-null",
    startedAt: null,
    tokenTotal: null,
    requestCount: 1,
  });

  // The series token total follows the filtered request set, not the whole
  // session. The null-endpoint session stays (unbounded), but its timestamp-less
  // request falls out of the bounded window.
  const windowed = computeMetrics(sessions, requests, { fromMs: DAY_TWO, toMs: DAY_TWO + 1 });
  assert.deepEqual(
    windowed.sessions.map((point) => point.sessionId),
    ["series-late", "series-null"],
    "the time window narrows the series too",
  );
  assert.equal(windowed.sessionsTotal, 2);
  assert.equal(windowed.sessions[1]?.requestCount, 0);
  assert.equal(windowed.sessions[1]?.tokenTotal, null);
});

test("computes per-session trajectory metrics and handles zero-request sessions", () => {
  const normalized = normalizeScan(metricsScan());
  const s1 = normalized.sessions.find((session) => session.id === METRICS_S1);
  const s3 = normalized.sessions.find((session) => session.id === METRICS_S3);
  assert.ok(s1);
  assert.ok(s3);

  const s1Metrics = computeSessionMetrics(s1, normalized.requests);
  assert.equal(s1Metrics.requestCount, 2);
  assert.deepEqual(s1Metrics.modelIds, ["alpha"]);
  assert.deepEqual(s1Metrics.usage, {
    promptTokens: 40,
    outputTokens: 15,
    totalTokens: 55,
    cachedTokens: 1,
    reasoningTokens: 2,
  });
  assert.deepEqual(s1Metrics.timing.totalElapsed, { count: 2, medianMs: 200, p90Ms: 300 });
  assert.equal(s1Metrics.firstRequestAt, DAY_ONE);
  assert.equal(s1Metrics.lastRequestAt, DAY_ONE + 100_000);
  assert.deepEqual(s1Metrics.daily, [{ date: "2024-10-27", requests: 2 }]);

  const s3Metrics = computeSessionMetrics(s3, normalized.requests);
  assert.equal(s3Metrics.requestCount, 0);
  assert.equal(s3Metrics.usage, null);
  assert.deepEqual(s3Metrics.timing.totalElapsed, { count: 0, medianMs: null, p90Ms: null });
  assert.deepEqual(s3Metrics.daily, []);
  assert.equal(s3Metrics.firstRequestAt, null);
  assert.equal(s3Metrics.lastRequestAt, null);
  assert.equal(Number.isFinite(s3Metrics.activeDays), true);
});

test("buildViewData is the redaction boundary: titles verbatim, other free-form strings keyed", () => {
  const view = buildViewData(normalizeScan(mergeScan()), { generatedAt: FIXED_GENERATED_AT });
  assert.equal(view.formatVersion, 2);
  assert.equal(view.generatedAt, FIXED_GENERATED_AT);

  const serialized = JSON.stringify(view);
  for (const secret of [
    "MERGE SECRET LOCATION",
    "MERGE SECRET USER",
    "MERGE SECRET RESPONDER",
  ]) {
    assert.equal(serialized.includes(secret), false, `view leaked ${secret}`);
  }

  const merged = view.sessions.find((session) => session.id === MERGE_SESSION_ID);
  assert.ok(merged);
  assert.equal(merged.title, "MERGE SECRET TITLE", "the short user title is shown verbatim");

  const empty = view.sessions.find((session) => session.id === EMPTY_SESSION_ID);
  assert.ok(empty);
  assert.match(empty.title, /^untitled [0-9a-f]{8}$/);
});

test("exports versioned stable JSON with the expected key order", () => {
  const view = buildViewData(normalizeScan(mergeScan()), { generatedAt: FIXED_GENERATED_AT });
  const output = exportJson(view);
  assert.equal(output, exportJson(view));

  const parsed = JSON.parse(output) as ExportPayload;
  assert.deepEqual(Object.keys(parsed), [
    "formatVersion",
    "generatedAt",
    "sessions",
    "requests",
    "metrics",
    "scanDiagnostics",
  ]);
  assert.equal(parsed.formatVersion, 2);
  assert.equal(parsed.generatedAt, FIXED_GENERATED_AT);
  assert.equal(output.includes("MERGE SECRET TITLE"), true, "titles are a verbatim user label");
  assert.equal(output.includes("MERGE SECRET LOCATION"), false);
});

test("exports Markdown sections and tables without raw strings", () => {
  const view = buildViewData(normalizeScan(mergeScan()), { generatedAt: FIXED_GENERATED_AT });
  const output = exportMarkdown(view);

  for (const heading of [
    "# VS Code Copilot usage report",
    "## Summary",
    "## Models",
    "## Daily activity",
    "## Timing",
    "## Sessions",
    "## Top sessions",
  ]) {
    assert.ok(output.includes(heading), `missing heading ${heading}`);
  }
  assert.ok(output.includes(`Generated at: ${FIXED_GENERATED_AT}`));
  assert.ok(output.includes("| Model | Requests |"));
  assert.equal(output.includes("MERGE SECRET TITLE"), true, "the verdict title is a user label");
  assert.equal(output.includes("MERGE SECRET LOCATION"), false);
});

test("exports self-contained HTML with no external URLs", () => {
  const view = buildViewData(normalizeScan(mergeScan()), { generatedAt: FIXED_GENERATED_AT });
  const html = exportHtml(view);

  assert.ok(html.startsWith("<!doctype html>"));
  assert.ok(html.includes("<style>"));
  assert.ok(html.includes("<table>"));
  assert.equal(/https?:\/\//i.test(html), false, "HTML must not reference external URLs");
  assert.equal(/<(?:script|link|img|iframe)\b/i.test(html), false, "HTML must be self-contained");
  assert.equal(html.includes("MERGE SECRET TITLE"), true, "the title is a user label");
  assert.equal(html.includes("MERGE SECRET LOCATION"), false);
});

test("exporters re-redact a hand-assembled payload (defence in depth)", () => {
  const tainted = buildViewData(normalizeScan(mergeScan()), {
    generatedAt: FIXED_GENERATED_AT,
  });
  // Titles are a verbatim user label under the 2026-11-27 posture; locations
  // and usernames must still be keyed by the export gate.
  tainted.sessions[0].title = "Hand-assembled label";
  tainted.sessions[0].initialLocation = "LEAKED LOCATION";
  tainted.sessions[0].requesterUsername = "LEAKED USER";

  for (const output of [exportJson(tainted), exportMarkdown(tainted), exportHtml(tainted)]) {
    for (const secret of ["LEAKED LOCATION", "LEAKED USER"]) {
      assert.equal(output.includes(secret), false, `export leaked ${secret}`);
    }
    assert.ok(output.includes("Hand-assembled label"), "a short title is shown verbatim");
  }
});

test("the sanitizer allows only diagnostic vocabulary in a diagnostics message (M5)", () => {
  const payload = buildViewData(normalizeScan(mergeScan()), { generatedAt: FIXED_GENERATED_AT });
  const session = payload.sessions[0];
  assert.ok(session);

  const mutable = session as unknown as Record<string, unknown>;
  // Non-diagnostic field named `message`: was exempted before, must be redacted.
  mutable.message = "leak <script>alert(1)</script>";
  mutable.diagnostics = [
    {
      code: "missing-request-field",
      file: "workspaceStorage/aaaa/chatSessions/merge.json",
      message: "missing or invalid field: requestId",
    },
    {
      code: "jsonl-read-error",
      file: "workspaceStorage/aaaa/chatSessions/merge.json",
      message: "leak <script>alert(1)</script>",
    },
  ];

  const safe = sanitizeExportPayload(payload);
  const serialized = JSON.stringify(safe);
  assert.equal(serialized.includes("<script>"), false, "no user content may pass the sanitizer");

  const safeSession = safe.sessions[0] as unknown as Record<string, unknown>;
  const diagnostics = safeSession.diagnostics as Array<{ message: string }>;
  assert.equal(diagnostics[0].message, "missing or invalid field: requestId");
  assert.match(diagnostics[1].message, /^text [0-9a-f]{8}$/);
  assert.match(String(safeSession.message), /^text [0-9a-f]{8}$/);
});

test("degrades gracefully when only Class A snapshots exist (no usage)", () => {
  const view = buildViewData(
    normalizeScan(
      scanResult(
        [
          rawSession({
            workspaceHash: "eeee",
            relativePath: "workspaceStorage/eeee/chatSessions/class-a-only.json",
            sessionId: "eeeeeeee-eeee-4eee-8eee-eeeeeeeeeeee",
            creationDate: DAY_ONE,
            customTitle: "CLASS A SECRET",
          }),
        ],
        [
          rawRequest({
            workspaceHash: "eeee",
            relativePath: "workspaceStorage/eeee/chatSessions/class-a-only.json",
            sessionId: "eeeeeeee-eeee-4eee-8eee-eeeeeeeeeeee",
            requestId: "a-only-1",
            timestamp: DAY_ONE,
            modelId: "class-a-model",
            result: { timings: { firstProgress: 5, totalElapsed: 50 } },
            timeSpentWaiting: 2,
          }),
        ],
      ),
    ),
    { generatedAt: FIXED_GENERATED_AT },
  );

  assert.equal(view.requests[0].usage, null);
  assert.equal(view.metrics.models[0].tokenUsage, null);
  assert.deepEqual(view.metrics.models[0].timing.totalElapsed, {
    count: 1,
    medianMs: 50,
    p90Ms: 50,
  });
  assert.equal(view.metrics.totals.requests, 1);

  const output = exportJson(view);
  const parsed = JSON.parse(output) as ExportPayload;
  assert.equal(parsed.metrics.models[0].tokenUsage, null);
  assert.equal(output.includes("CLASS A SECRET"), true, "titles are verbatim user labels");
  assert.equal(output.includes("NaN"), false);
});

test("runs end-to-end on the committed fixtures without leaking fixture strings", async () => {
  const tempRoot = await mkdtemp(join(tmpdir(), "vscode-copilot-core-"));
  const treeRoot = join(tempRoot, "appdata", "Code", "User");

  try {
    const files: ReadonlyArray<{ fixture: string; target: string }> = [
      {
        fixture: "schema-v3-class-a.json",
        target: "workspaceStorage/aaaa/chatSessions/schema-v3-class-a.json",
      },
      {
        fixture: "schema-v3-class-b.jsonl",
        target: "workspaceStorage/bbbb/chatSessions/schema-v3-class-b.jsonl",
      },
      {
        fixture: "corrupt/missing-fields.json",
        target: "workspaceStorage/cccc/chatSessions/missing-fields.json",
      },
      {
        fixture: "corrupt/truncated.jsonl",
        target: "workspaceStorage/cccc/chatSessions/truncated.jsonl",
      },
      {
        fixture: "globalStorage/emptyWindowChatSessions/index.json",
        target: "globalStorage/emptyWindowChatSessions/index.json",
      },
    ];

    for (const entry of files) {
      const source = join(FIXTURES_ROOT, ...entry.fixture.split("/"));
      const destination = join(treeRoot, ...entry.target.split("/"));
      await mkdir(dirname(destination), { recursive: true });
      await copyFile(source, destination);
    }

    const scan = await scanVsCodeStorage({ root: treeRoot });
    const normalized = normalizeScan(scan);
    assert.ok(normalized.sessions.length >= 4);
    assert.ok(normalized.requests.length >= 1);

    const view = buildViewData(normalized, { generatedAt: FIXED_GENERATED_AT });
    const outputs = [exportJson(view), exportMarkdown(view), exportHtml(view)];
    for (const output of outputs) {
      for (const forbidden of [
        "<synthetic location",
        "<synthetic requester",
        "<synthetic responder",
        "<synthetic future",
      ]) {
        assert.equal(output.includes(forbidden), false, `export leaked ${forbidden}`);
      }
      // Card 017 Phase 1: `result.metadata.agentId` is a structural agent id
      // now (exposed through the DR-3 id rule), so `synthetic-agent` is no
      // longer a forbidden free-form string in the JSON view.
      // Titles are short user labels and now pass verbatim (2026-11-27).
    }
    // N1: pin the intended JSON behavior instead of only permitting it.
    assert.equal(
      outputs[0]?.includes("synthetic-agent-b"),
      true,
      "the JSON export carries the Class B request agentId",
    );
    // Card 009 Phase 3: request content is retained for the display surface, so
    // JSON carries prompt/response text by default. The Markdown/HTML report
    // exporters still render metric sections only (content sections are Phase 6).
    for (const output of outputs.slice(1)) {
      for (const forbidden of ["<synthetic prompt", "<synthetic response"]) {
        assert.equal(output.includes(forbidden), false, `report leaked ${forbidden}`);
      }
    }
    assert.equal(outputs[0]?.includes("<synthetic prompt"), true, "JSON carries content by default");
    // JSON keeps the raw title; HTML/Markdown may escape angle brackets.
    assert.equal(outputs[0]?.includes("<synthetic title>"), true, "fixture titles are verbatim");
  } finally {
    await rm(tempRoot, { recursive: true, force: true });
  }
});

const LINK_PARENT = "88888888-8888-4888-8888-888888888888";
const LINK_CHILD = "99999999-9999-4999-8999-999999999999";
const LINK_UNKNOWN = "aaaaaaaa-bbbb-4ccc-8ddd-eeeeeeeeeeee";
const CYCLE_A = "cccccccc-1111-4111-8111-cccccccccccc";
const CYCLE_B = "dddddddd-2222-4222-8222-dddddddddddd";
const CLI_PARENT = "eeeeeeee-3333-4333-8333-eeeeeeeeeeee";
const CLI_CHILD = "ffffffff-4444-4444-8444-ffffffffffff";

function linkScan(): AdapterScanResult {
  const sessions = [
    rawSession({
      workspaceHash: "parent",
      relativePath: "workspaceStorage/parent/chatSessions/parent.json",
      sessionId: LINK_PARENT,
      creationDate: DAY_ONE,
    }),
    rawSession({
      workspaceHash: "child",
      relativePath: "workspaceStorage/child/chatSessions/child.json",
      sessionId: LINK_CHILD,
      creationDate: DAY_ONE,
    }),
    rawSession({
      workspaceHash: "cycle-a",
      relativePath: "workspaceStorage/cycle-a/chatSessions/a.json",
      sessionId: CYCLE_A,
      creationDate: DAY_ONE,
    }),
    rawSession({
      workspaceHash: "cycle-b",
      relativePath: "workspaceStorage/cycle-b/chatSessions/b.json",
      sessionId: CYCLE_B,
      creationDate: DAY_ONE,
    }),
    rawSession({
      workspaceHash: "cli-parent",
      relativePath: "workspaceStorage/cli-parent/chatSessions/parent.json",
      sessionId: CLI_PARENT,
      creationDate: DAY_ONE,
    }),
    rawSession({
      workspaceHash: "cli-child",
      relativePath: "workspaceStorage/cli-child/chatSessions/child.json",
      sessionId: CLI_CHILD,
      creationDate: DAY_ONE,
    }),
  ];
  const requests = [
    rawRequest({
      workspaceHash: "parent",
      relativePath: "workspaceStorage/parent/chatSessions/parent.json",
      sessionId: LINK_PARENT,
      requestId: "link-1",
      timestamp: DAY_ONE,
      modelId: "link-model",
      result: {
        metadata: {
          sessionId: LINK_CHILD,
          subAgentInvocationId: "invocation-not-a-session",
          toolSpecificData: { sessionId: LINK_UNKNOWN, terminalToolSessionId: LINK_UNKNOWN },
        },
      },
      timeSpentWaiting: 3,
    }),
  ];

  return {
    ...scanResult(sessions, requests),
    projectMappings: [],
    sessionState: [
      {
        sessionId: CLI_PARENT,
        relativePath: `.copilot/session-state/${CLI_PARENT}`,
        workspacePresent: true,
        workspace: { id: CLI_PARENT },
        eventsPresent: true,
        eventCount: 1,
        events: [
          { id: "evt-parent-tool", type: "tool.start", data: { toolCallId: "tool-parent" } },
        ],
      },
    ],
    stores: {
      sessions: [],
      usageEvents: [
        { store: "copilot-cli", sessionId: CLI_CHILD, parentToolCallId: "tool-parent" },
      ],
      chatLinks: [
        {
          store: "agent-host",
          chatUri: "chat://cycle-a/default",
          ownerSessionUri: `agent://copilot/${CYCLE_A}`,
        },
        {
          store: "agent-host",
          chatUri: "chat://cycle-a/child",
          ownerSessionUri: `agent://copilot/${CYCLE_B}`,
          parentChat: "chat://cycle-a/default",
        },
        {
          store: "agent-host",
          chatUri: "chat://cycle-b/default",
          ownerSessionUri: `agent://copilot/${CYCLE_B}`,
        },
        {
          store: "agent-host",
          chatUri: "chat://cycle-b/child",
          ownerSessionUri: `agent://copilot/${CYCLE_A}`,
          parentChat: "chat://cycle-b/default",
        },
      ],
      agentHostProjectState: [],
      storesScanned: ["agent-host", "copilot-cli"],
      filteredProviderCounts: {},
    },
  };
}

test("resolves projectPath from session and workspace mappings, null when unmapped", () => {
  const sessionUuid = "12121212-1212-4121-8121-121212121212";
  const agentUuid = "34343434-3434-4343-8343-343434343434";
  const bareUuid = "56565656-5656-4565-8565-565656565656";
  const result: AdapterScanResult = {
    ...scanResult(
      [
        rawSession({
          workspaceHash: "aaaa",
          relativePath: "workspaceStorage/aaaa/chatSessions/s.json",
          sessionId: sessionUuid,
        }),
        rawSession({
          workspaceHash: "bbbb",
          relativePath: "workspaceStorage/bbbb/chatSessions/s.json",
          sessionId: agentUuid,
        }),
        rawSession({
          workspaceHash: "cccc",
          relativePath: "workspaceStorage/cccc/chatSessions/s.json",
          sessionId: bareUuid,
        }),
      ],
      [],
    ),
    projectMappings: [
      {
        source: "session-store",
        sessionId: sessionUuid,
        projectPath: "C:/work/synthetic-session-project",
      },
      {
        source: "agent-host-project-state",
        sessionId: `agent://copilot/${agentUuid}`,
        projectPath: "C:/work/synthetic-agent-project",
      },
    ],
  };

  const normalized = normalizeScan(result);
  const byId = new Map(normalized.sessions.map((session) => [session.id, session]));
  assert.equal(byId.get(sessionUuid)?.projectPath, "C:/work/synthetic-session-project");
  assert.equal(byId.get(agentUuid)?.projectPath, "C:/work/synthetic-agent-project");
  assert.equal(byId.get(bareUuid)?.projectPath, null);
});

test("store rows dedupe by raw CLI uuid into one session (M4)", () => {
  const uuid = "5a5a5a5a-1111-4111-8111-5a5a5a5a5a5a";
  const result: AdapterScanResult = {
    ...scanResult([], []),
    projectMappings: [
      { source: "session-store", sessionId: uuid, projectPath: "C:/work/synthetic-dupe" },
    ],
    stores: {
      sessions: [
        {
          store: "agent-host",
          sessionId: `agent://copilot/${uuid}`,
          startTime: 1000,
          modifiedTime: 3000,
        },
        {
          store: "copilot-cli",
          sessionId: uuid,
          cwd: "C:/work/synthetic-dupe",
          createdAt: "1970-01-01T00:00:02.000Z",
          updatedAt: "1970-01-01T00:00:04.000Z",
        },
      ],
      usageEvents: [],
      chatLinks: [],
      agentHostProjectState: [],
      storesScanned: ["agent-host", "copilot-cli"],
      filteredProviderCounts: {},
    },
  };

  const normalized = normalizeScan(result);
  assert.equal(normalized.sessions.length, 1, "one raw uuid = one session, links merged");
  const session = normalized.sessions[0];
  assert.ok(session);
  assert.equal(session.id, `cli-${uuid}`);
  assert.equal(session.projectPath, "C:/work/synthetic-dupe");
  assert.equal(session.createdAt, 1000);
  assert.equal(session.lastActivityAt, 4000);
  assert.equal(session.requestCount, 0);
  assert.equal(session.tokenTotal, null);

  const dedupe = normalized.diagnostics.find(
    (diagnostic) => diagnostic.code === "store-session-deduped",
  );
  assert.ok(dedupe, "a non-trivial store merge is counted in diagnostics");
  assert.match(dedupe.message, /1 store session row\(s\) collapsed into 1 session/);
});

test("links children from editor metadata, agent-host chats and CLI aliases, cycle-safe", () => {
  const normalized = normalizeScan(linkScan());
  const byId = new Map(normalized.sessions.map((session) => [session.id, session]));

  const parent = byId.get(LINK_PARENT);
  assert.ok(parent);
  assert.equal(parent.parentId, null);
  assert.deepEqual(parent.childIds, [LINK_CHILD, LINK_UNKNOWN].sort());
  assert.equal(byId.get(LINK_CHILD)?.parentId, LINK_PARENT);

  const codes = normalized.diagnostics.map((diagnostic) => diagnostic.code);
  assert.ok(codes.includes("unresolved-child-session"));
  assert.ok(codes.includes("parent-cycle"));

  const cycleA = byId.get(CYCLE_A);
  const cycleB = byId.get(CYCLE_B);
  assert.ok(cycleA);
  assert.ok(cycleB);
  assert.equal(cycleA.parentId, null, "a cycle-closing edge must be dropped");
  assert.deepEqual(cycleA.childIds, [CYCLE_B]);
  assert.equal(cycleB.parentId, CYCLE_A);
  assert.deepEqual(cycleB.childIds, []);

  assert.equal(byId.get(CLI_CHILD)?.parentId, CLI_PARENT);
  assert.deepEqual(byId.get(CLI_PARENT)?.childIds, [CLI_CHILD]);
});

const ID_SHAPE = /^[A-Za-z0-9._-]{1,128}$/;

test("non-shape-valid child ids are never emitted verbatim (H1)", () => {
  const parentId = "12341234-1234-4123-8123-123412341234";
  const badChildId = "child id with spaces";
  const relativePath = "workspaceStorage/h1/chatSessions/parent.json";

  const normalized = normalizeScan(
    scanResult(
      [rawSession({ workspaceHash: "h1", relativePath, sessionId: parentId })],
      [
        rawRequest({
          workspaceHash: "h1",
          relativePath,
          sessionId: parentId,
          requestId: "h1-req-1",
          timestamp: DAY_ONE,
          modelId: "h1-model",
          result: { metadata: { toolSpecificData: { sessionId: badChildId } } },
        }),
      ],
    ),
  );

  const session = normalized.sessions.find((candidate) => candidate.id === parentId);
  assert.ok(session);
  assert.equal(session.childIds.length, 1);
  assert.equal(session.childIds.includes(badChildId), false);
  assert.match(session.childIds[0] ?? "", /^child-[0-9a-f]{8}$/);
  assert.ok(normalized.diagnostics.some((d) => d.code === "unresolved-child-session"));

  const view = buildViewData(normalized, { generatedAt: FIXED_GENERATED_AT });
  const redacted = view.sessions.find((candidate) => candidate.id === parentId);
  assert.ok(redacted);
  for (const childId of redacted.childIds) assert.match(childId, ID_SHAPE);
  assert.equal(JSON.stringify(view).includes("with spaces"), false);

  const html = exportHtml(view);
  assert.equal(html.includes(badChildId), false, "HTML export must not carry the raw child id");
  for (const childId of redacted.childIds) assert.equal(html.includes(childId), true);

  // A hand-assembled payload cannot smuggle an id-shaped bypass either.
  const tampered = structuredClone(view);
  const tamperedSession = tampered.sessions.find((candidate) => candidate.id === parentId);
  assert.ok(tamperedSession);
  tamperedSession.parentId = badChildId;
  tamperedSession.childIds = [badChildId];
  const sanitized = sanitizeExportPayload(tampered);
  const safeSession = sanitized.sessions.find((candidate) => candidate.id === parentId);
  assert.ok(safeSession);
  const ids = [safeSession.parentId ?? "", ...safeSession.childIds];
  for (const id of ids) assert.match(id, ID_SHAPE);
  assert.equal(JSON.stringify(sanitized).includes("with spaces"), false);
});

test("buildViewData exposes global scan diagnostics as masked summaries (H2)", () => {
  const normalized: NormalizedScan = {
    sessions: [],
    requests: [],
    stats: { filesScanned: 0, jsonlLines: 0, skipped: 0 },
    diagnostics: [
      {
        code: "sqlite-open-error",
        file: "globalStorage/agent-host.db",
        message: "SQLite store could not be opened read-only; skipped",
      },
      {
        code: "sqlite-open-error",
        file: "globalStorage/agent-host.db",
        message: "SQLite store could not be opened read-only; skipped",
      },
      {
        code: "unexpected-schema-version",
        file: "globalStorage/github.copilot-chat/session-store.db",
        message: "store schema version is not 3",
      },
      {
        code: "unresolved-child-session",
        file: ".copilot/session-state/s/events.jsonl",
        message: "child session reference does not resolve to a scanned session",
      },
    ],
  };

  const view = buildViewData(normalized, { generatedAt: FIXED_GENERATED_AT });
  const byCode = new Map(view.scanDiagnostics.map((summary) => [summary.code, summary]));

  assert.equal(byCode.get("sqlite-open-error")?.count, 2, "equal buckets aggregate by code+file");
  assert.ok(byCode.has("unexpected-schema-version"));
  assert.ok(byCode.has("unresolved-child-session"));
  for (const summary of view.scanDiagnostics) {
    assert.match(summary.file, /^location [0-9a-f]{8}$/, "file references are masked");
  }
  for (const raw of ["globalStorage", "agent-host.db", "session-store.db", "events.jsonl"]) {
    assert.equal(JSON.stringify(view).includes(raw), false);
  }
});

test("masks per-session diagnostic files exactly like scan-diagnostic buckets (P7)", () => {
  const fileA = "workspaceStorage/p7aa/chatSessions/session-a.jsonl";
  const fileB = "workspaceStorage/p7bb/chatSessions/session-b.jsonl";
  const diagnostic = (file: string) => ({
    code: "jsonl-malformed-line" as const,
    file,
    line: 1,
    message: "line could not be parsed",
  });
  const normalized = normalizeScan(
    scanResult(
      [
        rawSession({ workspaceHash: "p7aa", relativePath: fileA, sessionId: "p7-session-file-a" }),
        rawSession({ workspaceHash: "p7aa", relativePath: fileB, sessionId: "p7-session-file-a" }),
      ],
      [],
    ),
    [
      diagnostic(fileA),
      diagnostic(fileB),
      // Exact duplicate (code|file|line|message): dedupe collapses this one only.
      diagnostic(fileA),
    ],
  );
  const session = normalized.sessions.find((candidate) => candidate.id === "p7-session-file-a");
  assert.ok(session);
  assert.equal(
    session.diagnostics.length,
    2,
    "distinct files survive dedupe; the exact duplicate collapses",
  );

  const view = buildViewData(normalized, { generatedAt: FIXED_GENERATED_AT });
  const redacted = view.sessions.find((candidate) => candidate.id === "p7-session-file-a");
  assert.ok(redacted);

  const maskedA = redactText(fileA, "location");
  const maskedB = redactText(fileB, "location");
  assert.match(maskedA, /^location [0-9a-f]{8}$/);
  assert.notEqual(maskedA, maskedB, "different files never collapse to one masked label");
  assert.deepEqual(
    redacted.diagnostics.map((entry) => entry.file).sort(),
    [maskedA, maskedB].sort(),
    "per-session files carry the shared location placeholder",
  );

  // Parity proof: the scan bucket for the same files uses the identical form,
  // and masked labels do not collapse distinct files in the bucket key either.
  const buckets = view.scanDiagnostics.filter((entry) => entry.code === "jsonl-malformed-line");
  assert.equal(buckets.length, 2, "distinct masked files stay distinct buckets");
  assert.deepEqual(buckets.map((entry) => entry.file).sort(), [maskedA, maskedB].sort());

  const serialized = JSON.stringify(view);
  for (const raw of [fileA, fileB, "workspaceStorage"]) {
    assert.equal(serialized.includes(raw), false, `view leaked ${raw}`);
  }
});

test("sanitizeExportPayload masks a hand-assembled per-session diagnostic file (P7)", () => {
  const view = buildViewData(normalizeScan(mergeScan()), { generatedAt: FIXED_GENERATED_AT });
  const tampered = structuredClone(view);
  const session = tampered.sessions[0];
  assert.ok(session);
  session.diagnostics = [
    {
      code: "file-read-error",
      file: "C:/Users/SECRET-DIR/chat.json",
      message: "file could not be read; skipped",
    },
  ];

  const safe = sanitizeExportPayload(tampered);
  const masked = safe.sessions[0]?.diagnostics[0];
  assert.ok(masked);
  assert.match(masked.file, /^location [0-9a-f]{8}$/, "defence in depth masks the record file");
  assert.equal(JSON.stringify(safe).includes("SECRET-DIR"), false);
});

/**
 * MEDIUM-2 regression pin: the sanitizer copies object keys one by one. A
 * `__proto__` key from parsed JSON is an OWN enumerable property, so a plain
 * `result[key] = value` assignment would rewrite the result's [[Prototype]].
 * The copy must define an own property instead; normal keys keep their order.
 */
test("sanitizeExportPayload copies an own __proto__ key without hijacking the prototype (MEDIUM-2)", () => {
  const view = buildViewData(normalizeScan(mergeScan()), { generatedAt: FIXED_GENERATED_AT });
  const request = view.requests[0];
  assert.ok(request, "the fixture must carry at least one request");

  // JSON.parse creates a real own `__proto__` data property (unlike an object
  // literal, where it would already set the prototype).
  const hostile = JSON.parse(
    '{"__proto__":{"polluted":"yes"},"promptText":"plain text","responseText":"plain reply"}',
  ) as Record<string, unknown>;
  assert.equal(Object.hasOwn(hostile, "__proto__"), true, "the fixture must carry an own key");
  (request as unknown as Record<string, unknown>).content = hostile;

  const safe = sanitizeExportPayload(view);
  const safeContent = safe.requests.find((candidate) => candidate.id === request.id)?.content as
    | Record<string, unknown>
    | null
    | undefined;
  assert.ok(safeContent);
  assert.equal(
    Object.getPrototypeOf(safeContent),
    Object.prototype,
    "an own __proto__ key must not become the sanitized object's prototype",
  );
  assert.equal((safeContent as { polluted?: unknown }).polluted, undefined, "nothing is inherited");
  assert.equal(Object.hasOwn(safeContent, "__proto__"), true, "the key itself is copied verbatim");
  assert.equal(safeContent.promptText, "plain text", "normal keys still round-trip");
  assert.equal(safeContent.responseText, "plain reply");
  assert.deepEqual(Object.keys(safeContent), ["__proto__", "promptText", "responseText"]);
});

test("redaction config: project paths are gated, every other string stays keyed", () => {
  const originalSecret = getRedactionRunSecret();
  const normalized = normalizeScan({
    ...mergeScan(),
    projectMappings: [
      {
        source: "workspace-json",
        workspaceHash: "aaaa",
        projectPath: "C:/work/SECRET-PROJECT",
      },
    ],
  });
  const merged = normalized.sessions.find((session) => session.id === MERGE_SESSION_ID);
  assert.ok(merged);

  try {
    configureRedaction({ runSecret: "redaction-config-test", showProjectPaths: false });
    const hidden = redactSession(merged);
    assert.match(hidden.projectPath ?? "", /^location [0-9a-f]{8}$/);
    assert.equal((hidden.projectPath ?? "").includes("SECRET-PROJECT"), false);
    assert.equal(hidden.title, "MERGE SECRET TITLE", "titles are verbatim, not path-gated");

    configureRedaction({ runSecret: "redaction-config-test", showProjectPaths: true });
    const shown = redactSession(merged);
    assert.equal(shown.projectPath, "C:/work/SECRET-PROJECT");
    assert.equal(shown.title, "MERGE SECRET TITLE", "titles stay verbatim in both postures");
    assert.equal(shown.initialLocation?.includes("MERGE SECRET"), false);

    // A secret-only reconfigure must not flip the path posture.
    configureRedaction({ runSecret: "redaction-config-test" });
    assert.equal(redactSession(merged).projectPath, "C:/work/SECRET-PROJECT");

    const view = buildViewData(normalized, { generatedAt: FIXED_GENERATED_AT });
    const shownView = view.sessions.find((session) => session.id === MERGE_SESSION_ID);
    assert.ok(shownView);
    assert.equal(shownView.projectPath, "C:/work/SECRET-PROJECT");
    assert.equal(JSON.stringify(view).includes("MERGE SECRET LOCATION"), false);
    assert.equal(JSON.stringify(view).includes("MERGE SECRET TITLE"), true);

    const tampered = structuredClone(view);
    const tamperedSession = tampered.sessions.find((session) => session.id === MERGE_SESSION_ID);
    assert.ok(tamperedSession);
    tamperedSession.projectPath = "C:/work/TAINTED-PROJECT";
    assert.equal(
      sanitizeExportPayload(tampered).sessions.find((session) => session.id === MERGE_SESSION_ID)
        ?.projectPath,
      "C:/work/TAINTED-PROJECT",
      "the sanitizer honours the enabled path exception",
    );

    configureRedaction({ runSecret: "redaction-config-test", showProjectPaths: false });
    assert.match(
      sanitizeExportPayload(tampered).sessions.find((session) => session.id === MERGE_SESSION_ID)
        ?.projectPath ?? "",
      /^location [0-9a-f]{8}$/,
      "the same payload is hashed again when the switch is off",
    );
  } finally {
    configureRedaction({ runSecret: originalSecret, showProjectPaths: false });
  }
});

test("tokenTotal distinguishes no usage (null) from usage summing zero (0)", () => {
  const zeroId = "aaaaaaaa-1111-4111-8111-aaaaaaaaaaaa";
  const noneId = "bbbbbbbb-2222-4222-8222-bbbbbbbbbbbb";
  const zeroFile = "workspaceStorage/zero/chatSessions/zero.json";
  const noneFile = "workspaceStorage/none/chatSessions/none.json";
  const normalized = normalizeScan(
    scanResult(
      [
        rawSession({ workspaceHash: "zero", relativePath: zeroFile, sessionId: zeroId }),
        rawSession({ workspaceHash: "none", relativePath: noneFile, sessionId: noneId }),
      ],
      [
        rawRequest({
          workspaceHash: "zero",
          relativePath: zeroFile,
          sessionId: zeroId,
          requestId: "zero-1",
          timestamp: DAY_ONE,
          modelId: "zero-model",
          result: usageMetadata(0, 0, 0),
          timeSpentWaiting: 0,
        }),
        rawRequest({
          workspaceHash: "none",
          relativePath: noneFile,
          sessionId: noneId,
          requestId: "none-1",
          timestamp: DAY_ONE,
          modelId: "none-model",
          result: { timings: { firstProgress: 1, totalElapsed: 10 } },
        }),
      ],
    ),
  );

  const zero = normalized.sessions.find((session) => session.id === zeroId);
  const none = normalized.sessions.find((session) => session.id === noneId);
  assert.ok(zero);
  assert.ok(none);
  assert.equal(zero.hasTokenUsage, true);
  assert.equal(zero.tokenTotal, 0);
  assert.equal(none.hasTokenUsage, false);
  assert.equal(none.tokenTotal, null);

  assert.equal(computeSessionMetrics(zero, normalized.requests).tokenTotal, 0);
  assert.equal(computeSessionMetrics(none, normalized.requests).tokenTotal, null);

  const totals = computeSessionTokenTotals(normalized.sessions, normalized.requests);
  assert.deepEqual(
    totals.map((entry) => [entry.sessionId, entry.hasTokenUsage, entry.tokenTotal]),
    [
      [zeroId, true, 0],
      [noneId, false, null],
    ],
  );
});

test("emits an orphan-usage diagnostic when a usage row attaches to no session", () => {
  const orphanFile = "workspaceStorage/orphan/chatSessions/orphan.jsonl";
  const normalized = normalizeScan(
    scanResult(
      [],
      [
        rawRequest({
          workspaceHash: "orphan",
          relativePath: orphanFile,
          source: "class-b",
          sessionId: LINK_UNKNOWN,
          requestId: "orphan-1",
          timestamp: DAY_ONE,
          modelId: "orphan-model",
          result: usageMetadata(5, 5, 10),
        }),
      ],
    ),
  );

  assert.equal(normalized.sessions.length, 0);
  assert.equal(normalized.requests[0]?.usage?.totalTokens, 10);
  const orphan = normalized.diagnostics.find((diagnostic) => diagnostic.code === "orphan-usage");
  assert.ok(orphan);
  assert.equal(orphan.file, orphanFile);
});

test("census-shaped Class B rows yield numeric Tokens and Wait end to end", async () => {
  const tempRoot = await mkdtemp(join(tmpdir(), "vscode-copilot-core-census-"));
  const treeRoot = join(tempRoot, "appdata", "Code", "User");
  const relativePath = "workspaceStorage/7777/chatSessions/census-usage.jsonl";
  const destination = join(treeRoot, ...relativePath.split("/"));

  try {
    await mkdir(dirname(destination), { recursive: true });
    await copyFile(join(FIXTURES_ROOT, "schema-v3-class-b-census-usage.jsonl"), destination);

    const scan = await scanVsCodeStorage({ root: treeRoot });
    const normalized = normalizeScan(scan);
    assert.equal(normalized.sessions.length, 1);

    const session = normalized.sessions[0];
    assert.equal(session?.id, "77777777-7777-4777-8777-777777777777");
    assert.equal(session?.requestCount, 4);
    assert.equal(session?.hasTokenUsage, true);
    assert.equal(session?.tokenTotal, 480);

    const byRequestId = new Map(normalized.requests.map((request) => [request.id, request]));
    const first = byRequestId.get("req-census-1");
    assert.ok(first);
    assert.equal(first.waitMs, 42);
    assert.equal(first.timing.totalElapsedMs, 500);
    assert.deepEqual(first.usage, {
      promptTokens: null,
      outputTokens: 80,
      totalTokens: null,
      cachedTokens: null,
      reasoningTokens: null,
    });

    const second = byRequestId.get("req-census-2");
    assert.ok(second);
    assert.equal(second.waitMs, 17);
    assert.equal(second.usage?.totalTokens, 150);

    const third = byRequestId.get("req-census-3");
    assert.ok(third);
    assert.equal(third.waitMs, 5);
    assert.equal(third.usage?.totalTokens, 250);

    const fourth = byRequestId.get("req-census-4");
    assert.ok(fourth);
    assert.equal(fourth.waitMs, 15, "wait fallback from result.timings.waitMs");
    assert.equal(fourth.timing.totalElapsedMs, 70);
    assert.equal(fourth.usage, null);

    const metrics = computeSessionMetrics(session, normalized.requests);
    assert.equal(metrics.tokenTotal, 480);
    assert.equal(metrics.timing.waitMs.count, 4);

    const view = buildViewData(normalized, { generatedAt: FIXED_GENERATED_AT });
    const outbound = view.sessions[0];
    assert.ok(outbound);
    assert.equal(outbound.tokenTotal, 480);
    // Card 009 Phase 3: prompt text is retained for display and rides the JSON
    // view by default; the location/username postures are unchanged.
    const serialized = JSON.stringify(view);
    assert.equal(serialized.includes("<synthetic census prompt"), true);
    for (const forbidden of [
      "<synthetic census location",
      "<synthetic census requester",
      "<synthetic census responder",
    ]) {
      assert.equal(serialized.includes(forbidden), false, `view leaked ${forbidden}`);
    }
    // Card 017 Phase 1: `synthetic-agent-census` is the request's structural
    // `agentId` (from `result.metadata.agentId`), so it is expected in the view.
    assert.equal(serialized.includes("synthetic-agent-census"), true);
  } finally {
    await rm(tempRoot, { recursive: true, force: true });
  }
});

// ---------------------------------------------------------------------------
// Phase 3: digest, recommendations, guardrails, chart series, export fields
// ---------------------------------------------------------------------------

function redactedUsage(
  promptTokens: number | null,
  outputTokens: number | null,
  totalTokens: number | null,
  extra: { cachedTokens?: number | null; reasoningTokens?: number | null } = {},
): NonNullable<RedactedRequest["usage"]> {
  return {
    promptTokens,
    outputTokens,
    totalTokens,
    cachedTokens: extra.cachedTokens ?? null,
    reasoningTokens: extra.reasoningTokens ?? null,
  };
}

function redactedSession(overrides: Partial<RedactedSession> = {}): RedactedSession {
  return {
    id: "phase3-session",
    workspaceHash: "phase3",
    projectPath: null,
    title: "title 00000000",
    createdAt: DAY_ONE,
    lastActivityAt: DAY_ONE,
    initialLocation: null,
    requesterUsername: null,
    responderUsername: null,
    requestCount: 0,
    modelIds: [],
    hasTokenUsage: false,
    tokenTotal: null,
    originStore: null,
    parentId: null,
    childIds: [],
    diagnostics: [],
    ...overrides,
  };
}

function redactedRequest(
  overrides: Partial<RedactedRequest> & Pick<RedactedRequest, "id">,
): RedactedRequest {
  return {
    sessionId: "phase3-session",
    timestamp: DAY_ONE,
    modelId: "model-a",
    timing: { firstProgressMs: 1, totalElapsedMs: 100 },
    waitMs: 10,
    usage: null,
    vote: null,
    content: null,
    ...overrides,
  };
}

function metricsFixture(overrides: Partial<SessionMetrics> = {}): SessionMetrics {
  return {
    sessionId: "phase3-session",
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
  };
}

test("digest is deterministic, structured, and excludes every body-like decoy", () => {
  const session = redactedSession({
    projectPath: "C:/work/digest-project",
    title: "<decoy title body>",
    initialLocation: "<decoy location body>",
    requesterUsername: "<decoy requester body>",
    responderUsername: "<decoy responder body>",
    requestCount: 2,
    modelIds: ["model-a", "model-b"],
    hasTokenUsage: true,
    tokenTotal: 150,
    diagnostics: [
      {
        code: "missing-request-field",
        file: "workspaceStorage/a/chatSessions/s.json",
        message: "<decoy diagnostic body>",
      },
    ],
  });
  const first = redactedRequest({
    id: "d-1",
    timestamp: DAY_ONE,
    modelId: "model-a",
    waitMs: 5,
    timing: { firstProgressMs: 10, totalElapsedMs: 100 },
    usage: redactedUsage(100, 50, 150, { cachedTokens: 10, reasoningTokens: 5 }),
  });
  const second = redactedRequest({
    id: "d-2",
    timestamp: DAY_ONE + 1000,
    modelId: "model-b",
    waitMs: 15,
    timing: { firstProgressMs: 20, totalElapsedMs: 300 },
  });
  // A caller cannot inject bodies through the Request type; even if it tries,
  // the digest reads only structural fields.
  const tainted = {
    ...first,
    message: "<decoy prompt body>",
    response: "<decoy response body>",
  } as RedactedRequest;

  const digest = buildSessionDigest(session, [second, tainted]);
  const again = buildSessionDigest(session, [second, tainted]);
  assert.equal(digest, again, "equal input must render byte-identical output");

  for (const heading of [
    "# Session digest",
    "## Totals",
    "## Timing",
    "## Model usage",
    "## Request trajectory",
    "## Diagnostics",
  ]) {
    assert.ok(digest.includes(heading), `missing heading ${heading}`);
  }
  assert.ok(digest.includes("- Requests: 2"));
  assert.ok(digest.includes("- Tokens: 150"));
  assert.ok(digest.includes("C:/work/digest-project"));
  assert.ok(digest.includes("| # | Model | Elapsed (ms) | Wait (ms) | Tokens |"));
  assert.ok(digest.includes("| 1 | model-a | 100 | 5 | 150 |"));
  assert.ok(digest.includes("| 2 | model-b | 300 | 15 | — |"));

  for (const decoy of [
    "<decoy title body>",
    "<decoy location body>",
    "<decoy requester body>",
    "<decoy responder body>",
    "<decoy diagnostic body>",
    "<decoy prompt body>",
    "<decoy response body>",
  ]) {
    assert.equal(digest.includes(decoy), false, `digest leaked ${decoy}`);
  }

  const prompt = buildReviewPrompt(digest);
  assert.ok(prompt.startsWith("You are reviewing one VS Code Copilot chat session"));
  assert.ok(prompt.endsWith(digest));
  assert.equal(/https?:\/\//i.test(prompt), false);
});

test("digest distinguishes a null token total from a real zero", () => {
  const none = buildSessionDigest(redactedSession(), []);
  const zero = buildSessionDigest(
    redactedSession({ requestCount: 1, hasTokenUsage: true, tokenTotal: 0 }),
    [
      redactedRequest({
        id: "zero-1",
        usage: redactedUsage(0, 0, 0),
        waitMs: 0,
        timing: { firstProgressMs: 0, totalElapsedMs: 0 },
      }),
    ],
  );

  assert.ok(none.includes("- Tokens: —"));
  assert.equal(none.includes("- Tokens: 0"), false);
  assert.ok(zero.includes("- Tokens: 0"));
  assert.ok(zero.includes("| 1 | model-a | 0 | 0 | 0 |"));
});

test("digest enforces a hard size cap with a truncation marker", () => {
  const requests = Array.from({ length: 120 }, (_, index) =>
    redactedRequest({
      id: `cap-${String(index).padStart(3, "0")}`,
      timestamp: DAY_ONE + index * 1000,
      modelId: "cap-model",
      waitMs: index,
      timing: { firstProgressMs: 1, totalElapsedMs: index },
      usage: redactedUsage(index, index, index * 2),
    }),
  );
  const session = redactedSession({
    projectPath: `C:/work/${"long-segment/".repeat(700)}`,
    requestCount: requests.length,
    modelIds: ["cap-model"],
    hasTokenUsage: true,
    tokenTotal: requests.length,
    diagnostics: Array.from({ length: 40 }, (_, index) => ({
      code: "jsonl-malformed-line" as const,
      file: `workspaceStorage/cap/chatSessions/${"f".repeat(200)}-${index}.jsonl`,
      line: index + 1,
      message: "line could not be parsed",
    })),
  });

  const digest = buildSessionDigest(session, requests);
  assert.ok(digest.length <= DIGEST_MAX_CHARS, `digest is ${digest.length} chars`);
  assert.ok(digest.includes("[digest truncated:"));
  assert.ok(digest.endsWith("no prompt or response text is included."));
  assert.ok(digest.includes("## Request trajectory"));
});

test("recommendations are deterministic fact/hypothesis rows with aggregate evidence", () => {
  const session = redactedSession({
    requestCount: 5,
    modelIds: ["alpha", "beta"],
    hasTokenUsage: true,
    tokenTotal: 5330,
    diagnostics: [
      {
        code: "oplog-patch-unapplied",
        file: "workspaceStorage/r/a.jsonl",
        message: "1 patch line skipped",
      },
      {
        code: "oplog-patch-unapplied",
        file: "workspaceStorage/r/b.jsonl",
        message: "2 patch lines skipped",
      },
    ],
  });
  const requests = [
    redactedRequest({
      id: "r-1",
      timestamp: DAY_ONE,
      modelId: "alpha",
      waitMs: 100,
      usage: redactedUsage(1000, 0, 100),
      timing: { firstProgressMs: 1, totalElapsedMs: 100 },
    }),
    redactedRequest({
      id: "r-2",
      timestamp: DAY_ONE + 1000,
      modelId: "alpha",
      waitMs: 100,
      usage: redactedUsage(5000, 0, 110),
      timing: { firstProgressMs: 1, totalElapsedMs: 110 },
    }),
    redactedRequest({
      id: "r-3",
      timestamp: DAY_ONE + 2000,
      modelId: "alpha",
      waitMs: 100,
      usage: redactedUsage(20000, 0, 120),
      timing: { firstProgressMs: 1, totalElapsedMs: 120 },
    }),
    redactedRequest({
      id: "r-4",
      timestamp: DAY_ONE + 3000,
      modelId: "alpha",
      waitMs: 10_000,
      usage: redactedUsage(20000, 0, 5000),
      timing: { firstProgressMs: 1, totalElapsedMs: 5000 },
    }),
    redactedRequest({
      id: "r-5",
      timestamp: DAY_ONE + 4000,
      modelId: "beta",
      waitMs: 100,
      usage: redactedUsage(20000, 0, 20000),
      timing: { firstProgressMs: 1, totalElapsedMs: 400 },
    }),
  ];

  const rows = evaluateRecommendations(session, requests);
  assert.deepEqual(evaluateRecommendations(session, requests), rows);

  for (let index = 0; index < rows.length; index += 2) {
    assert.equal(rows[index]?.kind, "fact");
    assert.equal(rows[index + 1]?.kind, "hypothesis");
    assert.equal(rows[index]?.evidence, rows[index + 1]?.evidence);
  }
  assert.deepEqual(
    rows.filter((row) => row.kind === "fact").map((row) => row.label),
    [
      "High tail wait",
      "Requests concentrated on one model",
      "Token outlier request",
      "Prompt context growth",
      "Unapplied op-log patches",
    ],
  );
  const evidence = rows.map((row) => row.evidence).join("\n");
  assert.ok(evidence.includes("wait p90 10000 ms vs median 100 ms"));
  assert.ok(evidence.includes("4 of 5 requests (80%) used alpha"));
  assert.ok(evidence.includes("largest request #5 used 20000 tokens"));
  assert.ok(evidence.includes("prompt tokens 1000 → 20000"));
  assert.ok(evidence.includes("2 oplog-patch-unapplied diagnostic(s) across 2 file(s)"));
  for (const row of rows) {
    assert.ok(row.detail.length > 0);
    assert.equal(row.detail.includes("<"), false);
  }
});

test("recommendations cover zero usage and stay null-safe on an empty session", () => {
  const zeroUsage = evaluateRecommendations(redactedSession({ requestCount: 2 }), [
    redactedRequest({ id: "u-1", usage: null }),
    redactedRequest({ id: "u-2", timestamp: DAY_ONE + 1000, usage: null }),
  ]);
  assert.deepEqual(
    zeroUsage.filter((row) => row.kind === "fact").map((row) => row.label),
    ["No token usage recorded"],
  );
  assert.equal(
    zeroUsage.some((row) => row.evidence.includes("tokenTotal is null")),
    true,
  );

  assert.deepEqual(evaluateRecommendations(redactedSession({ id: "empty" }), []), []);
});

test("guardrails use inclusive warn/exceeded boundaries and fall back on hostile thresholds", () => {
  const metrics = metricsFixture({
    requestCount: 100,
    tokenTotal: 1_000_000,
    firstRequestAt: DAY_ONE,
    lastRequestAt: DAY_ONE + 30 * 60_000,
    timing: {
      totalElapsed: { count: 100, medianMs: 100, p90Ms: 500 },
      waitMs: { count: 100, medianMs: 1000, p90Ms: 25_000 },
    },
  });

  const rows = evaluateGuardrails(metrics);
  assert.deepEqual(
    rows.map((row) => [row.budget, row.value, row.state]),
    [
      ["tokensTotal", 1_000_000, "ok"],
      ["elapsedMinutes", 30, "ok"],
      ["requestCount", 100, "ok"],
      ["waitP90", 25_000, "warn"],
    ],
  );
  assert.ok(rows[3]?.detail.includes("of budget 30000 ms (warn)"));

  const exactlyAtBudget = evaluateGuardrails(metrics, { requestCount: 100 });
  assert.equal(
    exactlyAtBudget.find((row) => row.budget === "requestCount")?.state,
    "exceeded",
    "value >= budget is exceeded (inclusive)",
  );
  const atWarnBoundary = evaluateGuardrails(metrics, { requestCount: 125 });
  assert.equal(
    atWarnBoundary.find((row) => row.budget === "requestCount")?.state,
    "warn",
    "value >= 80% of budget is warn (inclusive)",
  );

  const hostile = evaluateGuardrails(metrics, {
    tokensTotal: Number.NaN,
    elapsedMinutes: Number.POSITIVE_INFINITY,
    requestCount: -5,
    waitP90: Number.NEGATIVE_INFINITY,
  });
  assert.deepEqual(
    hostile.map((row) => [row.budget, row.state]),
    [
      ["tokensTotal", "ok"],
      ["elapsedMinutes", "ok"],
      ["requestCount", "ok"],
      ["waitP90", "warn"],
    ],
    "hostile values fall back to the defaults",
  );
  assert.ok(hostile[0]?.detail.includes(String(DEFAULT_GUARDRAILS.tokensTotal)));
  assert.ok(hostile[2]?.detail.includes(String(DEFAULT_GUARDRAILS.requestCount)));
});

test("guardrails leave missing metrics null and never report a false zero", () => {
  const rows = evaluateGuardrails(metricsFixture());

  assert.deepEqual(
    rows.map((row) => [row.budget, row.value, row.state]),
    [
      ["tokensTotal", null, "ok"],
      ["elapsedMinutes", null, "ok"],
      ["requestCount", 0, "ok"],
      ["waitP90", null, "ok"],
    ],
  );
  for (const row of rows) {
    assert.equal(row.detail.includes("NaN"), false);
    assert.equal(row.detail.includes("undefined"), false);
  }
});

test("context-growth series keeps gaps null and never zero-fills", () => {
  const series = buildContextGrowthSeries([
    redactedRequest({
      id: "c-3",
      timestamp: DAY_ONE + 3000,
      usage: redactedUsage(50, 10, 60),
    }),
    redactedRequest({
      id: "c-1",
      timestamp: DAY_ONE + 1000,
      usage: redactedUsage(100, 10, 110),
    }),
    redactedRequest({ id: "c-2", timestamp: DAY_ONE + 2000, usage: null }),
    redactedRequest({
      id: "c-4",
      timestamp: DAY_ONE + 4000,
      usage: redactedUsage(200, null, null),
    }),
  ]);

  assert.deepEqual(series, [
    { index: 1, modelId: "model-a", promptTokens: 100, cumulativePromptTokens: 100 },
    { index: 2, modelId: "model-a", promptTokens: null, cumulativePromptTokens: null },
    { index: 3, modelId: "model-a", promptTokens: 50, cumulativePromptTokens: 150 },
    { index: 4, modelId: "model-a", promptTokens: 200, cumulativePromptTokens: 350 },
  ]);
});

test("token-distribution series exposes each counter and keeps missing counters null", () => {
  const series = buildTokenDistributionSeries([
    redactedRequest({
      id: "t-1",
      timestamp: DAY_ONE,
      usage: redactedUsage(100, 50, 150, { cachedTokens: 10, reasoningTokens: 5 }),
    }),
    redactedRequest({ id: "t-2", timestamp: DAY_ONE + 1000, usage: null }),
    redactedRequest({
      id: "t-3",
      timestamp: DAY_ONE + 2000,
      usage: redactedUsage(7, null, null, { cachedTokens: 3 }),
    }),
  ]);

  assert.deepEqual(series[0], {
    index: 1,
    modelId: "model-a",
    promptTokens: 100,
    outputTokens: 50,
    cachedTokens: 10,
    reasoningTokens: 5,
  });
  assert.deepEqual(series[1], {
    index: 2,
    modelId: "model-a",
    promptTokens: null,
    outputTokens: null,
    cachedTokens: null,
    reasoningTokens: null,
  });
  assert.deepEqual(series[2], {
    index: 3,
    modelId: "model-a",
    promptTokens: 7,
    outputTokens: null,
    cachedTokens: 3,
    reasoningTokens: null,
  });
});

test("exports carry project paths, child ids and token totals in all three formats", () => {
  const originalSecret = getRedactionRunSecret();
  try {
    const base = linkScan();
    const scan: AdapterScanResult = {
      ...base,
      requests: [
        ...base.requests,
        rawRequest({
          workspaceHash: "parent",
          relativePath: "workspaceStorage/parent/chatSessions/parent.json",
          sessionId: LINK_PARENT,
          requestId: "link-2",
          timestamp: DAY_ONE + 1000,
          modelId: "link-model",
          result: usageMetadata(60, 40, 100),
        }),
      ],
      projectMappings: [
        {
          source: "session-store",
          sessionId: LINK_PARENT,
          projectPath: "C:/work/PHASE3-PROJECT",
        },
      ],
    };

    configureRedaction({ runSecret: "phase3-export-test", showProjectPaths: true });
    const view = buildViewData(normalizeScan(scan), { generatedAt: FIXED_GENERATED_AT });
    const json = exportJson(view);
    const markdown = exportMarkdown(view);
    const html = exportHtml(view);

    for (const output of [json, markdown, html]) {
      assert.ok(output.includes("C:/work/PHASE3-PROJECT"), "each format shows the path");
      assert.ok(output.includes(LINK_CHILD), "each format shows the child id");
    }
    assert.ok(json.includes(`"parentId": "${LINK_PARENT}"`));
    assert.ok(json.includes(`"childIds"`));
    assert.ok(json.includes(`"tokenTotal": 100`));
    assert.ok(markdown.includes("| 100 |"), "Markdown carries the numeric token total");
    assert.ok(html.includes("<td>100</td>"), "HTML carries the numeric token total");

    configureRedaction({ runSecret: "phase3-export-test", showProjectPaths: false });
    const hidden = buildViewData(normalizeScan(scan), { generatedAt: FIXED_GENERATED_AT });
    for (const output of [exportJson(hidden), exportMarkdown(hidden), exportHtml(hidden)]) {
      assert.equal(output.includes("C:/work/PHASE3-PROJECT"), false);
      assert.ok(output.includes(LINK_CHILD), "child ids stay structural when paths are hidden");
    }
    assert.match(exportJson(hidden), /"projectPath": "location [0-9a-f]{8}"/);
  } finally {
    configureRedaction({ runSecret: originalSecret, showProjectPaths: false });
  }
});

test("Markdown export escapes Windows project paths without altering them", () => {
  const originalSecret = getRedactionRunSecret();
  try {
    configureRedaction({ runSecret: "phase3-windows-path", showProjectPaths: true });
    const normalized = normalizeScan({
      ...scanResult(
        [
          rawSession({
            workspaceHash: "win",
            relativePath: "workspaceStorage/win/chatSessions/w.json",
            sessionId: "77777777-8888-4999-8aaa-bbbbbbbbbbbb",
          }),
        ],
        [],
      ),
      projectMappings: [
        {
          source: "workspace-json",
          workspaceHash: "win",
          projectPath: "C:\\work\\windows-project",
        },
      ],
    });
    const markdown = exportMarkdown(buildViewData(normalized, { generatedAt: FIXED_GENERATED_AT }));
    // Every table cell rides the shared markdownInline escaper (card 009
    // polish), so a path separator doubles in the source and renders back as a
    // single backslash; the resolved path itself is unchanged.
    const pathCell = markdown.split("\n").find((line) => line.includes("windows-project"));
    assert.ok(pathCell !== undefined, "the Sessions table carries the project path");
    assert.ok(
      pathCell.includes("C:\\\\work\\\\windows-project"),
      "backslashes are escaped for Markdown, not dropped",
    );
  } finally {
    configureRedaction({ runSecret: originalSecret, showProjectPaths: false });
  }
});

test("runScan forwards copilotHome to the adapter and keeps the default without it", async () => {
  const tempRoot = await mkdtemp(join(tmpdir(), "vscode-copilot-core-copilot-home-"));
  try {
    const treeRoot = join(tempRoot, "appdata", "Code", "User");
    const homeRoot = join(tempRoot, "home");
    await mkdir(treeRoot, { recursive: true });
    await mkdir(join(homeRoot, ".copilot"), { recursive: true });
    const db = new DatabaseSync(join(homeRoot, ".copilot", "session-store.db"));
    try {
      db.exec(await readFile(join(FIXTURES_ROOT, "copilot-cli-session-store-v10.sql"), "utf8"));
    } finally {
      db.close();
    }

    const withHome = await runScan({ root: treeRoot, copilotHome: homeRoot });
    assert.ok(
      withHome.sessions.length > 0,
      "runScan must pass copilotHome through to the adapter's home surfaces",
    );

    const withoutHome = await runScan({ root: treeRoot });
    assert.equal(
      withoutHome.sessions.length,
      0,
      "with copilotHome undefined the adapter's fixture-scan default stays unchanged",
    );
  } finally {
    await rm(tempRoot, { recursive: true, force: true });
  }
});
