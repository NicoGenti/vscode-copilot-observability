import assert from "node:assert/strict";
import { copyFile, mkdir, mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";

import { scanVsCodeStorage } from "../src/adapter/index.ts";
import type { AdapterScanResult, RawRequestRow, RawSession } from "../src/adapter/index.ts";
import {
  buildViewData,
  computeMetrics,
  computeSessionMetrics,
  configureRedaction,
  exportHtml,
  exportJson,
  exportMarkdown,
  getRedactionRunSecret,
  normalizeScan,
  redactSession,
  redactText,
  sanitizeExportPayload,
} from "../src/core/index.ts";
import type { ExportPayload } from "../src/core/index.ts";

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
        result: { timings: { firstProgress: 10, totalElapsed: 100 }, ...usageMetadata(10, 5, 15, { cached: 1, reasoning: 2 }) },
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
  assert.deepEqual(
    first.sessions[0].diagnostics.map((diagnostic) => diagnostic.code).sort(),
    ["file-read-error", "missing-request-field"],
  );
  assert.equal(first.diagnostics.length, 2);
});

test("redacts stably within a run, hides raw strings, and is idempotent", () => {
  const normalized = normalizeScan(mergeScan());
  const merged = normalized.sessions.find((session) => session.id === MERGE_SESSION_ID);
  assert.ok(merged);

  const first = redactSession(merged);
  const second = redactSession(merged);

  assert.equal(first.title, second.title);
  assert.match(first.title, /^title [0-9a-f]{8}$/);
  assert.match(first.initialLocation ?? "", /^location [0-9a-f]{8}$/);
  assert.match(first.requesterUsername ?? "", /^user [0-9a-f]{8}$/);
  assert.match(first.responderUsername ?? "", /^user [0-9a-f]{8}$/);
  assert.equal(first.title.includes("MERGE SECRET"), false);
  assert.equal(redactText("hello"), redactText("hello"));
  assert.notEqual(redactText("hello"), redactText("world"));
  assert.equal(redactText(first.title, "title"), first.title);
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

test("buildViewData is the redaction boundary and leaks no raw strings", () => {
  const view = buildViewData(normalizeScan(mergeScan()), { generatedAt: FIXED_GENERATED_AT });
  assert.equal(view.formatVersion, 1);
  assert.equal(view.generatedAt, FIXED_GENERATED_AT);

  const serialized = JSON.stringify(view);
  for (const secret of [
    "MERGE SECRET TITLE",
    "MERGE SECRET LOCATION",
    "MERGE SECRET USER",
    "MERGE SECRET RESPONDER",
  ]) {
    assert.equal(serialized.includes(secret), false, `view leaked ${secret}`);
  }

  const merged = view.sessions.find((session) => session.id === MERGE_SESSION_ID);
  assert.ok(merged);
  assert.match(merged.title, /^title [0-9a-f]{8}$/);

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
  ]);
  assert.equal(parsed.formatVersion, 1);
  assert.equal(parsed.generatedAt, FIXED_GENERATED_AT);
  assert.equal(output.includes("MERGE SECRET"), false);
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
  assert.equal(output.includes("MERGE SECRET"), false);
});

test("exports self-contained HTML with no external URLs", () => {
  const view = buildViewData(normalizeScan(mergeScan()), { generatedAt: FIXED_GENERATED_AT });
  const html = exportHtml(view);

  assert.ok(html.startsWith("<!doctype html>"));
  assert.ok(html.includes("<style>"));
  assert.ok(html.includes("<table>"));
  assert.equal(/https?:\/\//i.test(html), false, "HTML must not reference external URLs");
  assert.equal(/<(?:script|link|img|iframe)\b/i.test(html), false, "HTML must be self-contained");
  assert.equal(html.includes("MERGE SECRET"), false);
});

test("exporters re-redact a hand-assembled payload (defence in depth)", () => {
  const tainted = buildViewData(normalizeScan(mergeScan()), {
    generatedAt: FIXED_GENERATED_AT,
  });
  tainted.sessions[0].title = "LEAKED TITLE";
  tainted.sessions[0].initialLocation = "LEAKED LOCATION";
  tainted.sessions[0].requesterUsername = "LEAKED USER";

  for (const output of [exportJson(tainted), exportMarkdown(tainted), exportHtml(tainted)]) {
    for (const secret of ["LEAKED TITLE", "LEAKED LOCATION", "LEAKED USER"]) {
      assert.equal(output.includes(secret), false, `export leaked ${secret}`);
    }
    assert.ok(output.includes("title "), "exports should show hash labels");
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
  assert.equal(output.includes("CLASS A SECRET"), false);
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
        "<synthetic title",
        "<synthetic location",
        "<synthetic requester",
        "<synthetic responder",
        "<synthetic prompt",
        "<synthetic response",
        "<synthetic future",
        "<synthetic empty window title",
        "synthetic-agent",
      ]) {
        assert.equal(output.includes(forbidden), false, `export leaked ${forbidden}`);
      }
    }
  } finally {
    await rm(tempRoot, { recursive: true, force: true });
  }
});
