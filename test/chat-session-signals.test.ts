import assert from "node:assert/strict";
import { copyFile, mkdir, mkdtemp, readFile, rm } from "node:fs/promises";
import { createServer as createHttpServer } from "node:http";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { after, before, test } from "node:test";
import { fileURLToPath } from "node:url";

import {
  scanVsCodeStorage,
  type AdapterScanResult,
  type RawRequestRow,
  type RawSession,
} from "../src/adapter/index.ts";
import {
  buildViewData,
  computeSessionMetrics,
  normalizeScan,
  sanitizeExportPayload,
} from "../src/core/index.ts";
import type { NormalizedScan, Request, Session } from "../src/core/index.ts";
import {
  createRequestHandler,
  SESSION_COOKIE_NAME,
  signSessionToken,
} from "../src/server/routes.ts";

/**
 * Card 017 Phase 1 verification: per-request usage, model fallback and agent
 * identity on Class B chat-session rows (adapter -> core -> API -> UI).
 *
 * Every scan targets a synthetic tree assembled from committed fixtures under
 * `test/fixtures/`; live VS Code storage is never read (DR-10). Assertions are
 * structural only: no fixture content string is reproduced (DR-2).
 */

const FIXTURES_ROOT = fileURLToPath(new URL("./fixtures/", import.meta.url));
const WEB_ROOT = fileURLToPath(new URL("../src/web/", import.meta.url));

const SIGNALS_SESSION_ID = "55555555-5555-4555-8555-555555555555";
const SIGNALS_FIXTURE = "schema-v3-class-b-signals-usage.jsonl";
const SIGNALS_PATH = `workspaceStorage/5555/chatSessions/${SIGNALS_FIXTURE}`;
const CLASS_A_SESSION_ID = "11111111-1111-4111-8111-111111111111";
const CLASS_A_PATH = "workspaceStorage/1111/chatSessions/schema-v3-class-a.json";
const TOOLS_SESSION_ID = "66666666-6666-4666-8666-666666666666";
const TOOLS_FIXTURE = "schema-v3-class-b-signals-tools.jsonl";
const TOOLS_PATH = `workspaceStorage/6666/chatSessions/${TOOLS_FIXTURE}`;
const MCP_SESSION_ID = "88888888-8888-4888-8888-888888888888";
const MCP_FIXTURE = "schema-v3-class-b-signals-mcp.jsonl";
const MCP_PATH = `workspaceStorage/8888/chatSessions/${MCP_FIXTURE}`;
const TYPES_SESSION_ID = "10101010-1010-4010-8010-101010101010";
const TYPES_FIXTURE = "schema-v3-class-b-signals-types.jsonl";
const TYPES_MISSING_SESSION_ID = "20202020-2020-4020-8020-202020202020";
const TYPES_MISSING_FIXTURE = "schema-v3-class-b-signals-types-missing.jsonl";
const OPLOG_SESSION_ID = "90909090-9090-4090-8090-909090909090";
const OPLOG_FIXTURE = "schema-v3-class-b-signals-oplog.jsonl";
const OPLOG_PATH = `workspaceStorage/9090/chatSessions/${OPLOG_FIXTURE}`;
const LIMITS_SESSION_ID = "56565656-5656-4656-8656-565656565656";
const LIMITS_FIXTURE = "schema-v3-class-b-signals-limits.jsonl";
const LIMITS_PATH = `workspaceStorage/5656/chatSessions/${LIMITS_FIXTURE}`;
const FIXED_GENERATED_AT = "2026-12-21T00:00:00.000Z";

let tempRoot = "";
let treeRoot = "";
let scan: AdapterScanResult | undefined;
let normalized: NormalizedScan | undefined;

before(async () => {
  tempRoot = await mkdtemp(join(tmpdir(), "vscode-copilot-chat-signals-"));
  treeRoot = join(tempRoot, "appdata", "Code", "User");

  const files: ReadonlyArray<{ fixture: string; target: string }> = [
    { fixture: SIGNALS_FIXTURE, target: SIGNALS_PATH },
    { fixture: "schema-v3-class-a.json", target: CLASS_A_PATH },
    { fixture: TOOLS_FIXTURE, target: TOOLS_PATH },
    { fixture: MCP_FIXTURE, target: MCP_PATH },
    {
      fixture: TYPES_FIXTURE,
      target: `workspaceStorage/1010/chatSessions/${TYPES_FIXTURE}`,
    },
    {
      fixture: TYPES_MISSING_FIXTURE,
      target: `globalStorage/emptyWindowChatSessions/${TYPES_MISSING_FIXTURE}`,
    },
    { fixture: OPLOG_FIXTURE, target: OPLOG_PATH },
    { fixture: LIMITS_FIXTURE, target: LIMITS_PATH },
  ];
  for (const entry of files) {
    const destination = join(treeRoot, ...entry.target.split("/"));
    await mkdir(dirname(destination), { recursive: true });
    await copyFile(join(FIXTURES_ROOT, entry.fixture), destination);
  }

  // Passing `root` without `copilotHome` skips the home surfaces, so the scan
  // never touches live user storage (DR-10).
  scan = await scanVsCodeStorage({ root: treeRoot });
  normalized = normalizeScan(scan);
});

after(async () => {
  if (tempRoot.length === 0) return;
  await rm(tempRoot, { recursive: true, force: true });
});

function getScan(): AdapterScanResult {
  assert.ok(scan, "the before hook must run a scan first");
  return scan;
}

function getNormalized(): NormalizedScan {
  assert.ok(normalized, "the before hook must normalize the scan first");
  return normalized;
}

function requestRowById(requestId: string): RawRequestRow {
  const row = getScan().requests.find((candidate) => candidate.requestId === requestId);
  assert.ok(row, `raw row ${requestId} must be scanned from the fixture tree`);
  return row;
}

function requestById(requestId: string): Request {
  const request = getNormalized().requests.find((candidate) => candidate.id === requestId);
  assert.ok(request, `normalized request ${requestId} must exist`);
  return request;
}

function getSignalsSession(): Session {
  const session = getNormalized().sessions.find((candidate) => candidate.id === SIGNALS_SESSION_ID);
  assert.ok(session, "the signals fixture session must be normalized");
  return session;
}

function getToolsSession(): Session {
  const session = getNormalized().sessions.find((candidate) => candidate.id === TOOLS_SESSION_ID);
  assert.ok(session, "the tools fixture session must be normalized");
  return session;
}

function toolsRequest(requestId: string): Request {
  const request = getNormalized().requests.find((candidate) => candidate.id === requestId);
  assert.ok(request, `normalized tools request ${requestId} must exist`);
  return request;
}

function getMcpSession(): Session {
  const session = getNormalized().sessions.find((candidate) => candidate.id === MCP_SESSION_ID);
  assert.ok(session, "the MCP fixture session must be normalized");
  return session;
}

function mcpRequest(requestId: string): Request {
  const request = getNormalized().requests.find((candidate) => candidate.id === requestId);
  assert.ok(request, `normalized MCP request ${requestId} must exist`);
  return request;
}

/* ------------------------------------------------------------ adapter seam */

test("adapter surfaces agent.id, selectedModel.identifier and result.usage without new diagnostics", () => {
  const result = getScan();

  const first = requestRowById("req-signals-usage-1");
  assert.equal(first.modelId, undefined, "modelId is absent in the fixture");
  assert.equal(first.selectedModelIdentifier, "synthetic-model-identifier");
  assert.equal(first.agentId, "synthetic-agent-signals");
  assert.equal(first.result?.usage?.promptTokens, 140);
  assert.equal(first.result?.usage?.completionTokens, 60);
  assert.equal(first.result?.usage?.promptTokenDetails?.cached_tokens, 35);
  assert.equal(first.promptTokenDetails, undefined);
  assert.equal("agentName" in first, false, "agent.name is never a structural field (DR-3)");

  const precedence = requestRowById("req-signals-precedence-1");
  assert.deepEqual(precedence.promptTokenDetails, { cached_tokens: 44 });
  assert.equal(precedence.result?.usage?.promptTokenDetails?.cached_tokens, 77);

  const plain = requestRowById("req-signals-usage-2");
  assert.equal(plain.agentId, undefined);
  assert.equal(plain.selectedModelIdentifier, undefined);
  assert.equal(plain.result, undefined);

  // DR-11 + M1: absence of the new fields is never a diagnostic, and the
  // missing-`modelId` diagnostic is suppressed when the identifier fallback
  // supplies the model (req-signals-usage-1).
  const fileDiagnostics = result.diagnostics.filter(
    (diagnostic) => diagnostic.file === SIGNALS_PATH,
  );
  assert.deepEqual(fileDiagnostics, []);
});

/** Normalize hand-built raw request rows through the public core seam. */
function normalizeRawScan(rows: Array<Partial<RawRequestRow>>): NormalizedScan {
  const relativePath = "workspaceStorage/0170/chatSessions/raw-synthetic.jsonl";
  const sessionId = "01700000-0000-4000-8000-000000000001";
  const result: AdapterScanResult = {
    sessions: [
      { workspaceHash: "0170", relativePath, sizeBytes: 1, source: "class-b", sessionId },
    ],
    requests: rows.map((row) => ({
      workspaceHash: "0170",
      relativePath,
      sizeBytes: 1,
      source: "class-b",
      sessionId,
      requestId: "req-raw-1",
      timestamp: 1730006000000,
      ...row,
    })),
    diagnostics: [],
    stats: { filesScanned: 1, jsonlLines: rows.length, skipped: 0 },
  };
  return normalizeScan(result);
}

function normalizeRawRequests(rows: Array<Partial<RawRequestRow>>): Request[] {
  return normalizeRawScan(rows).requests;
}

/* --------------------------------------------------------------- core seam */

test("SC1: result.usage yields prompt/output/cached and keeps the existing precedence", () => {
  assert.deepEqual(requestById("req-signals-usage-1").usage, {
    promptTokens: 140,
    outputTokens: 60,
    totalTokens: 200,
    cachedTokens: 35,
    reasoningTokens: null,
  });

  // A request with none of the usage sources still yields `usage: null`.
  assert.equal(requestById("req-signals-usage-2").usage, null);

  // metadata > row counters > result.usage > summaries; cached tokens follow
  // the same ladder (row promptTokenDetails > result.usage.promptTokenDetails >
  // summaries cached_tokens).
  assert.deepEqual(requestById("req-signals-precedence-1").usage, {
    promptTokens: 1000,
    outputTokens: 250,
    totalTokens: 1250,
    cachedTokens: 44,
    reasoningTokens: null,
  });

  // Row counters beat result.usage while result.usage still supplies cached.
  assert.deepEqual(requestById("req-signals-row-over-usage-1").usage, {
    promptTokens: 180,
    outputTokens: 45,
    totalTokens: 225,
    cachedTokens: 12,
    reasoningTokens: null,
  });
});

test("M2: cached token details read both cached_tokens and camelCase cachedTokens", () => {
  const camelResult = normalizeRawRequests([
    {
      result: {
        usage: {
          promptTokens: 10,
          completionTokens: 5,
          // The adapter types only model the assumed snake_case spelling yet.
          promptTokenDetails: { cachedTokens: 21 } as { cached_tokens?: number },
        },
      },
    },
  ])[0];
  assert.equal(camelResult?.usage?.cachedTokens, 21);

  const bothSpellings = normalizeRawRequests([
    {
      promptTokenDetails: { cached_tokens: 14, cachedTokens: 13 },
      result: { usage: { promptTokens: 10, completionTokens: 5 } },
    },
  ])[0];
  assert.equal(
    bothSpellings?.usage?.cachedTokens,
    14,
    "snake_case wins when both spellings are present",
  );

  const rowCamel = normalizeRawRequests([
    {
      promptTokenDetails: { cachedTokens: 13 },
      result: {
        usage: {
          promptTokens: 10,
          completionTokens: 5,
          promptTokenDetails: { cached_tokens: 99 },
        },
      },
    },
  ])[0];
  assert.equal(
    rowCamel?.usage?.cachedTokens,
    13,
    "row-level cachedTokens keeps the row-counter precedence",
  );
});

test("L2: model fallback shares one slot and replay-order first-wins is pinned", () => {
  const requests = normalizeRawRequests([
    { selectedModelIdentifier: "synthetic-model-kind2-ident" },
    { modelId: "synthetic-model-kind1-explicit" },
  ]);
  assert.equal(requests.length, 1, "rows merge by requestId");
  assert.equal(
    requests[0]?.modelId,
    "synthetic-model-kind2-ident",
    "an earlier identifier row shadows a later explicit modelId in the shared slot",
  );
});

test("SC2: modelId falls back to selectedModel.identifier and agent ids follow DR-3", () => {
  const first = requestById("req-signals-usage-1");
  assert.equal(first.modelId, "synthetic-model-identifier");
  assert.equal(
    first.agentId,
    "synthetic-agent-signals",
    "requests[].agent.id wins over result.metadata.agentId",
  );

  const metadataAgent = requestById("req-signals-agent-meta-1");
  assert.equal(metadataAgent.agentId, "synthetic-agent-meta");

  const plain = requestById("req-signals-usage-2");
  assert.equal(plain.modelId, "synthetic-model-none");
  assert.equal(plain.agentId, null);

  // A non-conforming id becomes a deterministic `agent-<hash8>` placeholder.
  const bad = requestById("req-signals-agent-bad-1");
  assert.match(bad.agentId ?? "", /^agent-[0-9a-f]{8}$/);
  assert.notEqual(bad.agentId, "bad agent/id !");

  const session = getSignalsSession();
  assert.equal(session.requestCount, 6);
  const agentIds = session.agentIds ?? [];
  assert.equal(agentIds.length, 3, "distinct agents only");
  assert.deepEqual(agentIds, [...agentIds].sort(), "agentIds are sorted");
  assert.deepEqual(
    agentIds.filter((agentId) => agentId.startsWith("synthetic-")),
    ["synthetic-agent-meta", "synthetic-agent-signals"],
  );
  assert.ok(agentIds.includes(bad.agentId ?? ""), "hashed agent id is exposed on the session");
  assert.ok(session.modelIds.includes("synthetic-model-identifier"));
});

/* ------------------------------------------- card 019 Phase 1: model limits */

test("card 019 P1: adapter surfaces finite-positive modelLimits from selectedModel.metadata", () => {
  const normal = requestRowById("req-limits-normal");
  assert.deepEqual(normal.modelLimits, {
    maxInputTokens: 128000,
    maxOutputTokens: 8192,
    maxContextWindowTokens: 136192,
  });
  assert.equal(
    normal.modelLimits?.maxContextWindowTokens,
    136192,
    "window = input + output and stays distinct from maxInputTokens",
  );

  const over = requestRowById("req-limits-over");
  assert.equal(over.modelLimits?.maxOutputTokens, undefined, "non-positive fields are omitted");
  assert.deepEqual(over.modelLimits, {
    maxInputTokens: 128000,
    maxContextWindowTokens: 136192,
  });

  const noMeta = requestRowById("req-limits-nometa");
  assert.equal(noMeta.modelLimits, undefined);
  assert.equal("modelLimits" in noMeta, false);

  const fileDiagnostics = getScan().diagnostics.filter(
    (diagnostic) => diagnostic.file === LIMITS_PATH,
  );
  assert.deepEqual(fileDiagnostics, []);
});

test("card 019 P1: core passes modelLimits through normalization and redaction", () => {
  const normal = requestById("req-limits-normal");
  assert.deepEqual(normal.modelLimits, {
    maxInputTokens: 128000,
    maxOutputTokens: 8192,
    maxContextWindowTokens: 136192,
  });
  assert.deepEqual(requestById("req-limits-over").modelLimits, {
    maxInputTokens: 128000,
    maxContextWindowTokens: 136192,
  });
  assert.equal(requestById("req-limits-nometa").modelLimits, undefined);

  const view = buildViewData(getNormalized(), { generatedAt: FIXED_GENERATED_AT });
  const redactedNormal = view.requests.find((request) => request.id === "req-limits-normal");
  assert.deepEqual(redactedNormal?.modelLimits, normal.modelLimits);
  const redactedNoMeta = view.requests.find((request) => request.id === "req-limits-nometa");
  assert.equal(redactedNoMeta?.modelLimits, undefined);

  // Core validation ignores non-positive / non-finite fields per field (DR-11).
  const handBuilt = normalizeRawRequests([
    {
      modelLimits: {
        maxInputTokens: 0,
        maxOutputTokens: -5,
        maxContextWindowTokens: 136192,
      },
    },
  ]);
  assert.deepEqual(handBuilt[0]?.modelLimits, { maxContextWindowTokens: 136192 });
});

test("card 019 P1: gate-off detail payload carries modelLimits and omits it when absent", async () => {
  const token = "card-019-limits-gate-off-token";
  const handler = createRequestHandler({
    token,
    sessionSignature: signSessionToken(token),
    uiDir: join(tmpdir(), "vscode-copilot-019-limits-ui-does-not-exist"),
    normalized: getNormalized(),
  });
  const server = createHttpServer(handler);
  await new Promise<void>((resolve, reject) => {
    server.once("error", reject);
    server.listen(0, "127.0.0.1", () => resolve());
  });
  try {
    const address = server.address();
    assert.ok(typeof address === "object" && address !== null);
    const response = await fetch(
      new URL(`/api/sessions/${LIMITS_SESSION_ID}`, `http://127.0.0.1:${address.port}`),
      { headers: { cookie: `${SESSION_COOKIE_NAME}=${signSessionToken(token)}` } },
    );
    assert.equal(response.status, 200);
    const body = JSON.parse(await response.text()) as {
      requests: Array<Record<string, unknown>>;
    };
    const normal = body.requests.find((request) => request.id === "req-limits-normal");
    assert.ok(normal);
    assert.equal(Object.prototype.hasOwnProperty.call(normal, "content"), false);
    assert.deepEqual(normal.modelLimits, {
      maxInputTokens: 128000,
      maxOutputTokens: 8192,
      maxContextWindowTokens: 136192,
    });
    const over = body.requests.find((request) => request.id === "req-limits-over");
    assert.deepEqual(over?.modelLimits, {
      maxInputTokens: 128000,
      maxContextWindowTokens: 136192,
    });
    const noMeta = body.requests.find((request) => request.id === "req-limits-nometa");
    assert.ok(noMeta);
    assert.equal(Object.prototype.hasOwnProperty.call(noMeta, "modelLimits"), false);
  } finally {
    await new Promise<void>((resolve) => server.close(() => resolve()));
  }
});

/* ------------------------------------------------------ redaction/API seam */

test("DR-3: redaction passes agent ids through and never surfaces agent.name", () => {
  const view = buildViewData(getNormalized(), { generatedAt: FIXED_GENERATED_AT });
  const session = view.sessions.find((candidate) => candidate.id === SIGNALS_SESSION_ID);
  assert.ok(session);
  assert.deepEqual(session.agentIds, getSignalsSession().agentIds);

  const byId = new Map(view.requests.map((request) => [request.id, request]));
  assert.equal(byId.get("req-signals-usage-1")?.agentId, "synthetic-agent-signals");
  assert.equal(byId.get("req-signals-usage-2")?.agentId, null);
  assert.match(byId.get("req-signals-agent-bad-1")?.agentId ?? "", /^agent-[0-9a-f]{8}$/);

  const serialized = JSON.stringify(view);
  for (const secret of ["<synthetic agent display>", "<synthetic bad agent name>", "bad agent/id !"]) {
    assert.equal(serialized.includes(secret), false, `payload leaked ${secret}`);
  }

  // The defence-in-depth export sanitizer must keep the structural agent ids.
  const sanitized = sanitizeExportPayload(view);
  const sanitizedSession = sanitized.sessions.find(
    (candidate) => candidate.id === SIGNALS_SESSION_ID,
  );
  assert.deepEqual(sanitizedSession?.agentIds, getSignalsSession().agentIds);
  const sanitizedById = new Map(sanitized.requests.map((request) => [request.id, request]));
  assert.equal(sanitizedById.get("req-signals-usage-1")?.agentId, "synthetic-agent-signals");
});

test("Class A fixture keeps its pre-change fields unchanged with absent-equivalent defaults", () => {
  const classA = getNormalized().sessions.find(
    (candidate) => candidate.id === CLASS_A_SESSION_ID,
  );
  assert.ok(classA);

  const request = requestById("req-a-1");
  assert.equal(request.sessionId, CLASS_A_SESSION_ID);
  assert.equal(request.modelId, "synthetic-model-a");
  assert.equal(request.timestamp, 1730000000000);
  assert.equal(request.waitMs, 5);
  assert.equal(request.vote, 1);
  assert.deepEqual(request.timing, { firstProgressMs: 100, totalElapsedMs: 1200 });
  assert.equal(request.usage, null);
  // SC2 applies to every request: the Class A source is metadata.agentId.
  assert.equal(request.agentId, "synthetic-agent");

  assert.equal(classA.requestCount, 1);
  assert.deepEqual(classA.modelIds, ["synthetic-model-a"]);
  assert.deepEqual(classA.agentIds, ["synthetic-agent"]);
  assert.equal(classA.hasTokenUsage, false);
  assert.equal(classA.tokenTotal, null);
  // Phase 3 defaults: no MCP surface on a Class A snapshot.
  assert.deepEqual(request.mcpServerIds, []);
  assert.equal(request.mcpServerCount, 0);
  assert.deepEqual(classA.mcpServerIds, []);
  assert.equal(classA.mcpServerCount, 0);
  assert.equal(classA.mcpRequestCount, 0);
  // Phase 4: editor-chat fixture derives the local session type.
  assert.equal(classA.sessionType, "local");
  assert.equal(classA.sessionTypeSource, "derived");
});

/* ---------------------------------------------------- Phase 2: tool surface */

test("SC3: requests expose hand-counted tool rounds/calls/invocations and sorted unique toolIds", () => {
  const rich = toolsRequest("req-signals-tools-1");
  assert.equal(rich.toolCallRoundCount, 2);
  assert.equal(rich.toolCallCount, 3);
  assert.equal(rich.toolInvocationCount, 1);
  assert.deepEqual(rich.toolIds, [
    "synthetic-tool-alpha",
    "synthetic-tool-beta",
    "synthetic-tool-invoked",
  ]);
  // Per-call ids are handles only and are never collected as tool ids.
  for (const handle of ["synthetic-call-1", "synthetic-call-2", "synthetic-call-3", "synthetic-call-inv-1"]) {
    assert.equal(rich.toolIds?.includes(handle) ?? false, false, `${handle} is a call handle`);
  }

  const bad = toolsRequest("req-signals-tools-bad-1");
  assert.equal(bad.toolCallRoundCount, 1);
  assert.equal(bad.toolCallCount, 1);
  assert.equal(bad.toolInvocationCount, 0);
  assert.equal(bad.toolIds?.length, 1);
  assert.match(bad.toolIds?.[0] ?? "", /^tool-[0-9a-f]{8}$/);
  assert.notEqual(bad.toolIds?.[0], "bad tool/name !");

  const none = toolsRequest("req-signals-tools-none-1");
  assert.equal(none.toolCallRoundCount, 0);
  assert.equal(none.toolCallCount, 0);
  assert.equal(none.toolInvocationCount, 0);
  assert.deepEqual(none.toolIds, []);
  assert.equal(none.toolIdCount, 0);
  assert.equal(none.toolIdsTruncated, false);

  // L1: counts are raw carrier lengths; an unnamed call still counts but adds no id.
  const unnamed = toolsRequest("req-signals-tools-unnamed-1");
  assert.equal(unnamed.toolCallRoundCount, 1);
  assert.equal(unnamed.toolCallCount, 1);
  assert.equal(unnamed.toolInvocationCount, 0);
  assert.deepEqual(unnamed.toolIds, []);
  assert.equal(unnamed.toolIdCount, 0);
  assert.equal(unnamed.toolIdsTruncated, false);

  const session = getToolsSession();
  assert.equal(session.toolCallCount, 5, "3 + 1 + 1 summed across the session");
  assert.equal(session.toolCallRoundCount, 4, "2 + 1 + 0 + 1 sums (L3)");
  assert.equal(session.toolInvocationCount, 1, "1 invocation across the session (L3)");
  const toolIds = session.toolIds ?? [];
  assert.equal(toolIds.length, 4, "3 named/invoked tools + 1 hashed tool");
  assert.equal(session.toolIdCount, 4);
  assert.equal(session.toolIdsTruncated, false);
  assert.deepEqual(toolIds, [...toolIds].sort(), "session toolIds are sorted");
  assert.deepEqual(toolIds.slice(0, 3), [
    "synthetic-tool-alpha",
    "synthetic-tool-beta",
    "synthetic-tool-invoked",
  ]);
  assert.ok(toolIds.includes(bad.toolIds?.[0] ?? ""));
});

test("SC3: arguments and invocation messages never enter any structural tool field", () => {
  const structural = getNormalized()
    .requests.filter((request) => request.sessionId === TOOLS_SESSION_ID)
    .map((request) => ({
      toolCallRoundCount: request.toolCallRoundCount,
      toolCallCount: request.toolCallCount,
      toolInvocationCount: request.toolInvocationCount,
      toolIds: request.toolIds,
    }));
  const serialized = JSON.stringify(structural);
  for (const decoy of [
    "<synthetic tool arguments",
    "<synthetic invocation body>",
    "<synthetic past tense body>",
    "<synthetic round response",
  ]) {
    assert.equal(serialized.includes(decoy), false, `structural tool fields leaked ${decoy}`);
  }
  const toolsDiagnostics = getScan().diagnostics.filter(
    (diagnostic) => diagnostic.file === TOOLS_PATH,
  );
  assert.deepEqual(toolsDiagnostics, []);
});

test("Phase 5 compatibility: tool signals merge first-non-null across rows of one requestId", () => {
  const requests = normalizeRawRequests([
    { requestId: "req-raw-tools" },
    {
      requestId: "req-raw-tools",
      result: {
        metadata: {
          toolCallRounds: [
            {
              toolCalls: [
                { name: "synthetic-tool-alpha" },
                { name: "synthetic-tool-beta" },
              ],
            },
          ],
        },
      },
    },
  ]);
  assert.equal(requests.length, 1);
  assert.equal(requests[0]?.toolCallRoundCount, 1);
  assert.equal(requests[0]?.toolCallCount, 2);
  assert.equal(requests[0]?.toolInvocationCount, 0);
  assert.deepEqual(requests[0]?.toolIds, [
    "synthetic-tool-alpha",
    "synthetic-tool-beta",
  ]);

  // L2 value→value: the FIRST row's set wins wholesale — no union, no sum.
  const conflicting = normalizeRawRequests([
    {
      requestId: "req-raw-tools-conflict",
      result: {
        metadata: {
          toolCallRounds: [
            { toolCalls: [{ name: "synthetic-tool-alpha" }, { name: "synthetic-tool-beta" }] },
          ],
        },
      },
    },
    {
      requestId: "req-raw-tools-conflict",
      result: {
        metadata: {
          toolCallRounds: [
            { toolCalls: [{ name: "synthetic-tool-gamma" }] },
            { toolCalls: [{ name: "synthetic-tool-delta" }] },
          ],
        },
      },
    },
  ]);
  assert.equal(conflicting.length, 1);
  assert.deepEqual(conflicting[0]?.toolIds, [
    "synthetic-tool-alpha",
    "synthetic-tool-beta",
  ]);
  assert.equal(conflicting[0]?.toolCallRoundCount, 1, "first row's count, no sum");
  assert.equal(conflicting[0]?.toolCallCount, 2, "first row's count, no sum");
});

test("M1: toolIds are capped at 64 with honest markers and the tail never rides the wire", async () => {
  const toolCalls = Array.from({ length: 120 }, (_, index) => ({
    name: `synthetic-tool-${String(index).padStart(3, "0")}`,
  }));
  const scan = normalizeRawScan([
    { result: { metadata: { toolCallRounds: [{ toolCalls }] } } },
  ]);
  const request = scan.requests[0];
  assert.ok(request);
  assert.equal(request.toolCallCount, 120, "counts are never capped");
  assert.equal(request.toolIds?.length, 64, "first 64 sorted ids kept");
  assert.equal(request.toolIdCount, 120, "total distinct count stays honest");
  assert.equal(request.toolIdsTruncated, true);
  assert.equal(request.toolIds?.[0], "synthetic-tool-000");
  assert.equal(request.toolIds?.[63], "synthetic-tool-063");

  const session = scan.sessions[0];
  assert.ok(session);
  assert.equal(session.toolCallCount, 120);
  assert.equal(session.toolIds?.length, 64);
  assert.equal(session.toolIdCount, 120);
  assert.equal(session.toolIdsTruncated, true);

  const token = "card-017-tools-cap-token";
  const handler = createRequestHandler({
    token,
    sessionSignature: signSessionToken(token),
    uiDir: join(tmpdir(), "vscode-copilot-017-cap-ui-does-not-exist"),
    normalized: scan,
  });
  const server = createHttpServer(handler);
  await new Promise<void>((resolve, reject) => {
    server.once("error", reject);
    server.listen(0, "127.0.0.1", () => resolve());
  });
  try {
    const address = server.address();
    assert.ok(typeof address === "object" && address !== null);
    const response = await fetch(
      new URL(`/api/sessions/${session.id}`, `http://127.0.0.1:${address.port}`),
      { headers: { cookie: `${SESSION_COOKIE_NAME}=${signSessionToken(token)}` } },
    );
    assert.equal(response.status, 200);
    const text = await response.text();
    const body = JSON.parse(text) as {
      session: { toolIds?: string[]; toolIdCount?: number; toolIdsTruncated?: boolean };
      requests: Array<{
        toolCallCount?: number;
        toolIds?: string[];
        toolIdCount?: number;
        toolIdsTruncated?: boolean;
      }>;
    };
    const wireRequest = body.requests[0];
    assert.ok(wireRequest);
    assert.equal(wireRequest.toolCallCount, 120);
    assert.equal(wireRequest.toolIds?.length, 64);
    assert.equal(wireRequest.toolIdCount, 120);
    assert.equal(wireRequest.toolIdsTruncated, true);
    assert.equal(body.session.toolIds?.length, 64);
    assert.equal(body.session.toolIdCount, 120);
    assert.equal(body.session.toolIdsTruncated, true);
    assert.equal(text.includes("synthetic-tool-000"), true);
    assert.equal(text.includes("synthetic-tool-119"), false, "capped tail stays off the wire");
  } finally {
    await new Promise<void>((resolve) => server.close(() => resolve()));
  }
});

test("SC3: gate-off detail payload carries the tool surface and metrics.toolUsage", async () => {
  const token = "card-017-tools-gate-off-token";
  const handler = createRequestHandler({
    token,
    sessionSignature: signSessionToken(token),
    uiDir: join(tmpdir(), "vscode-copilot-017-tools-ui-does-not-exist"),
    normalized: getNormalized(),
  });
  const server = createHttpServer(handler);
  await new Promise<void>((resolve, reject) => {
    server.once("error", reject);
    server.listen(0, "127.0.0.1", () => resolve());
  });
  try {
    const address = server.address();
    assert.ok(typeof address === "object" && address !== null);
    const response = await fetch(
      new URL(`/api/sessions/${TOOLS_SESSION_ID}`, `http://127.0.0.1:${address.port}`),
      { headers: { cookie: `${SESSION_COOKIE_NAME}=${signSessionToken(token)}` } },
    );
    assert.equal(response.status, 200);
    const text = await response.text();
    const body = JSON.parse(text) as {
      requests: Array<Record<string, unknown>>;
      metrics: {
        toolUsage?: Array<{ toolId: string; requestCount: number }>;
      } | null;
    };
    const rich = body.requests.find((request) => request.id === "req-signals-tools-1");
    assert.ok(rich);
    assert.equal(Object.prototype.hasOwnProperty.call(rich, "content"), false);
    assert.equal(rich.toolCallRoundCount, 2);
    assert.equal(rich.toolCallCount, 3);
    assert.equal(rich.toolInvocationCount, 1);
    assert.deepEqual(rich.toolIds, [
      "synthetic-tool-alpha",
      "synthetic-tool-beta",
      "synthetic-tool-invoked",
    ]);
    assert.equal(rich.toolIdCount, 3);
    assert.equal(rich.toolIdsTruncated, false);
    for (const decoy of [
      "<synthetic tool arguments",
      "<synthetic invocation body>",
      "<synthetic past tense body>",
      "<synthetic round response",
    ]) {
      assert.equal(text.includes(decoy), false, `gate-off payload leaked ${decoy}`);
    }
    const toolUsage = body.metrics?.toolUsage ?? [];
    assert.equal(toolUsage.length, 4);
    assert.deepEqual(toolUsage[0], { toolId: "synthetic-tool-alpha", requestCount: 1 });
    assert.deepEqual(
      toolUsage.map((entry) => entry.toolId),
      [...toolUsage.map((entry) => entry.toolId)].sort(),
    );
  } finally {
    await new Promise<void>((resolve) => server.close(() => resolve()));
  }
});

test("L4: usage breakdown is opt-in and renamed to requestCount", () => {
  const session = getToolsSession();
  const requests = getNormalized().requests;
  const lazy = computeSessionMetrics(session, requests);
  assert.equal(lazy.toolUsage, undefined, "flagless call computes no toolUsage");
  assert.equal(lazy.mcpServerUsage, undefined, "flagless call computes no mcpServerUsage");

  const opted = computeSessionMetrics(session, requests, { withUsageBreakdown: true });
  assert.equal(opted.toolUsage?.length, 4);
  assert.deepEqual(opted.toolUsage?.[0], {
    toolId: "synthetic-tool-alpha",
    requestCount: 1,
  });
  assert.equal(
    JSON.stringify(opted.toolUsage).includes("callCount"),
    false,
    "the renamed key is requestCount",
  );

  // L3 code-unit comparator (locale-independent) + N2 defence-in-depth id gate.
  const handBuilt = [
    {
      id: "hb-1",
      sessionId: "cmp-session",
      timestamp: 1730000000000,
      modelId: "synthetic-model",
      agentId: null,
      toolCallRoundCount: 0,
      toolCallCount: 0,
      toolInvocationCount: 0,
      toolIds: ["a_tool", "B_tool", "bad tool !"],
      toolIdCount: 3,
      toolIdsTruncated: false,
      mcpServerIds: ["a_server", "B_server", "bad/server!"],
      mcpServerCount: 3,
      mcpServerIdsTruncated: false,
      timing: { firstProgressMs: null, totalElapsedMs: null },
      waitMs: null,
      usage: null,
      vote: null,
    },
  ];
  const breakdown = computeSessionMetrics(
    { id: "cmp-session", tokenTotal: null },
    handBuilt,
    { withUsageBreakdown: true },
  );
  const toolIds = (breakdown.toolUsage ?? []).map((entry) => entry.toolId);
  assert.deepEqual(toolIds.slice(0, 2), ["B_tool", "a_tool"], "code-unit order");
  assert.match(toolIds[2] ?? "", /^id-[0-9a-f]{8}$/);
  const serverIds = (breakdown.mcpServerUsage ?? []).map((entry) => entry.serverId);
  assert.deepEqual(serverIds.slice(0, 2), ["B_server", "a_server"], "code-unit order");
  assert.match(serverIds[2] ?? "", /^id-[0-9a-f]{8}$/);
  assert.equal(JSON.stringify(breakdown).includes("bad tool !"), false);
  assert.equal(JSON.stringify(breakdown).includes("bad/server!"), false);
});

/* ----------------------------------------------------- Phase 3: MCP surface */

test("SC4: requests expose hand-counted MCP server ids; session exposes union and mcpRequestCount", () => {
  const rich = mcpRequest("req-signals-mcp-1");
  // Two entries share alpha (counted once), a non-array and a non-string item
  // are skipped, gamma is kept => alpha, beta, gamma.
  assert.deepEqual(rich.mcpServerIds, [
    "synthetic-mcp-server-alpha",
    "synthetic-mcp-server-beta",
    "synthetic-mcp-server-gamma",
  ]);
  assert.equal(rich.mcpServerCount, 3);
  assert.equal(rich.mcpServerIdsTruncated, false);
  assert.equal("mcpServerIdCount" in rich, false, "redundant wire key dropped (L2)");

  const empty = mcpRequest("req-signals-mcp-empty-1");
  assert.deepEqual(empty.mcpServerIds, []);
  assert.equal(empty.mcpServerCount, 0);
  assert.equal(empty.mcpServerIdsTruncated, false);

  const bad = mcpRequest("req-signals-mcp-bad-1");
  assert.equal(bad.mcpServerIds?.length, 1);
  assert.match(bad.mcpServerIds?.[0] ?? "", /^mcp-[0-9a-f]{8}$/);
  assert.notEqual(bad.mcpServerIds?.[0], "bad server/id !");
  assert.equal(bad.mcpServerCount, 1);

  const none = mcpRequest("req-signals-mcp-none-1");
  assert.deepEqual(none.mcpServerIds, []);
  assert.equal(none.mcpServerCount, 0);

  const session = getMcpSession();
  const serverIds = session.mcpServerIds ?? [];
  assert.equal(serverIds.length, 4, "3 named servers + 1 hashed server");
  assert.equal(session.mcpServerCount, 4);
  assert.equal(session.mcpServerIdsTruncated, false);
  assert.equal(session.mcpRequestCount, 2, "only requests with non-empty mcpServerIds count");
  assert.deepEqual(serverIds, [...serverIds].sort(), "session mcpServerIds are sorted");
  assert.ok(serverIds.includes(bad.mcpServerIds?.[0] ?? ""));
  assert.deepEqual(serverIds.slice(1), [
    "synthetic-mcp-server-alpha",
    "synthetic-mcp-server-beta",
    "synthetic-mcp-server-gamma",
  ]);

  // DR-11: malformed didStartServerIds never produce a diagnostic.
  const fileDiagnostics = getScan().diagnostics.filter(
    (diagnostic) => diagnostic.file === MCP_PATH,
  );
  assert.deepEqual(fileDiagnostics, []);
});

test("SC4: MCP structural fields never carry server names, URLs or prose", () => {
  const structural = getNormalized()
    .requests.filter((request) => request.sessionId === MCP_SESSION_ID)
    .map((request) => ({
      mcpServerIds: request.mcpServerIds,
      mcpServerCount: request.mcpServerCount,
      mcpServerIdsTruncated: request.mcpServerIdsTruncated,
    }));
  const serialized = JSON.stringify(structural);
  for (const decoy of [
    "<synthetic mcp server name decoy>",
    "https://synthetic-mcp-decoy.invalid/server",
    "<synthetic mcp prose decoy>",
  ]) {
    assert.equal(serialized.includes(decoy), false, `structural MCP fields leaked ${decoy}`);
  }
});

test("Phase 5 compatibility: MCP signals merge first-non-null; the first row's set wins wholesale", () => {
  const requests = normalizeRawRequests([
    {
      requestId: "req-raw-mcp",
      response: [
        {
          kind: "mcpServersStarting",
          didStartServerIds: ["synthetic-mcp-server-alpha", "synthetic-mcp-server-beta"],
        },
      ],
    },
    {
      requestId: "req-raw-mcp",
      response: [
        {
          kind: "mcpServersStarting",
          didStartServerIds: ["synthetic-mcp-server-gamma"],
        },
      ],
    },
  ]);
  assert.equal(requests.length, 1);
  assert.deepEqual(requests[0]?.mcpServerIds, [
    "synthetic-mcp-server-alpha",
    "synthetic-mcp-server-beta",
  ]);
  assert.equal(requests[0]?.mcpServerCount, 2, "no union, no sum");
});

test("SC4 cap: mcpServerIds are capped at 64 with honest markers and the tail never rides the wire", async () => {
  const ids = Array.from(
    { length: 120 },
    (_, index) => `synthetic-mcp-server-${String(index).padStart(3, "0")}`,
  );
  const scan = normalizeRawScan([
    { response: [{ kind: "mcpServersStarting", didStartServerIds: ids }] },
  ]);
  const request = scan.requests[0];
  assert.ok(request);
  assert.equal(request.mcpServerCount, 120, "counts are never capped");
  assert.equal("mcpServerIdCount" in request, false);
  assert.equal(request.mcpServerIds?.length, 64);
  assert.equal(request.mcpServerIdsTruncated, true);
  assert.equal(request.mcpServerIds?.[0], "synthetic-mcp-server-000");
  assert.equal(request.mcpServerIds?.[63], "synthetic-mcp-server-063");

  const session = scan.sessions[0];
  assert.ok(session);
  assert.equal(session.mcpServerCount, 120);
  assert.equal("mcpServerIdCount" in session, false);
  assert.equal(session.mcpServerIds?.length, 64);
  assert.equal(session.mcpServerIdsTruncated, true);
  assert.equal(session.mcpRequestCount, 1);

  const token = "card-017-mcp-cap-token";
  const handler = createRequestHandler({
    token,
    sessionSignature: signSessionToken(token),
    uiDir: join(tmpdir(), "vscode-copilot-017-mcp-cap-ui-does-not-exist"),
    normalized: scan,
  });
  const server = createHttpServer(handler);
  await new Promise<void>((resolve, reject) => {
    server.once("error", reject);
    server.listen(0, "127.0.0.1", () => resolve());
  });
  try {
    const address = server.address();
    assert.ok(typeof address === "object" && address !== null);
    const response = await fetch(
      new URL(`/api/sessions/${session.id}`, `http://127.0.0.1:${address.port}`),
      { headers: { cookie: `${SESSION_COOKIE_NAME}=${signSessionToken(token)}` } },
    );
    assert.equal(response.status, 200);
    const text = await response.text();
    const body = JSON.parse(text) as {
      session: { mcpServerIds?: string[]; mcpServerCount?: number; mcpServerIdsTruncated?: boolean };
      requests: Array<{
        mcpServerCount?: number;
        mcpServerIds?: string[];
        mcpServerIdsTruncated?: boolean;
      }>;
    };
    const wireRequest = body.requests[0];
    assert.ok(wireRequest);
    assert.equal(wireRequest.mcpServerCount, 120);
    assert.equal(wireRequest.mcpServerIds?.length, 64);
    assert.equal(wireRequest.mcpServerIdsTruncated, true);
    assert.equal(body.session.mcpServerCount, 120);
    assert.equal(body.session.mcpServerIds?.length, 64);
    assert.equal(body.session.mcpServerIdsTruncated, true);
    assert.equal(text.includes("synthetic-mcp-server-000"), true);
    assert.equal(
      text.includes("synthetic-mcp-server-119"),
      false,
      "capped MCP tail stays off the wire",
    );
  } finally {
    await new Promise<void>((resolve) => server.close(() => resolve()));
  }
});

test("SC4: gate-off detail carries MCP fields and opt-in metrics.mcpServerUsage", async () => {
  const token = "card-017-mcp-gate-off-token";
  const handler = createRequestHandler({
    token,
    sessionSignature: signSessionToken(token),
    uiDir: join(tmpdir(), "vscode-copilot-017-mcp-ui-does-not-exist"),
    normalized: getNormalized(),
  });
  const server = createHttpServer(handler);
  await new Promise<void>((resolve, reject) => {
    server.once("error", reject);
    server.listen(0, "127.0.0.1", () => resolve());
  });
  try {
    const address = server.address();
    assert.ok(typeof address === "object" && address !== null);
    const response = await fetch(
      new URL(`/api/sessions/${MCP_SESSION_ID}`, `http://127.0.0.1:${address.port}`),
      { headers: { cookie: `${SESSION_COOKIE_NAME}=${signSessionToken(token)}` } },
    );
    assert.equal(response.status, 200);
    const text = await response.text();
    const body = JSON.parse(text) as {
      session: {
        mcpServerIds?: string[];
        mcpServerCount?: number;
        mcpRequestCount?: number;
      };
      requests: Array<Record<string, unknown>>;
      metrics: {
        mcpServerUsage?: Array<{ serverId: string; requestCount: number }>;
      } | null;
    };
    const rich = body.requests.find((request) => request.id === "req-signals-mcp-1");
    assert.ok(rich);
    assert.equal(Object.prototype.hasOwnProperty.call(rich, "content"), false);
    assert.deepEqual(rich.mcpServerIds, [
      "synthetic-mcp-server-alpha",
      "synthetic-mcp-server-beta",
      "synthetic-mcp-server-gamma",
    ]);
    assert.equal(rich.mcpServerCount, 3);
    assert.equal(body.session.mcpServerCount, 4);
    assert.equal(body.session.mcpRequestCount, 2);
    for (const decoy of [
      "<synthetic mcp server name decoy>",
      "https://synthetic-mcp-decoy.invalid/server",
      "<synthetic mcp prose decoy>",
    ]) {
      assert.equal(text.includes(decoy), false, `gate-off payload leaked ${decoy}`);
    }
    const usage = body.metrics?.mcpServerUsage ?? [];
    assert.equal(usage.length, 4);
    assert.deepEqual(
      usage.map((entry) => entry.serverId),
      [...usage.map((entry) => entry.serverId)].sort(),
    );
    assert.equal(usage.every((entry) => entry.requestCount === 1), true);
  } finally {
    await new Promise<void>((resolve) => server.close(() => resolve()));
  }
});

/* --------------------------------------------------- Phase 4: session type */

function normalizeSingleRawSession(raw: RawSession): Session {
  const result: AdapterScanResult = {
    sessions: [raw],
    requests: [],
    diagnostics: [],
    stats: { filesScanned: 1, jsonlLines: 0, skipped: 0 },
  };
  const session = normalizeScan(result).sessions[0];
  assert.ok(session, "the raw session must normalize");
  return session;
}

function rawSessionWith(overrides: Partial<RawSession> = {}): RawSession {
  return {
    workspaceHash: "type-pin",
    relativePath: "workspaceStorage/typ0/chatSessions/type-pin.json",
    sizeBytes: 1,
    source: "class-a",
    sessionId: "30303030-3030-4030-8030-303030303030",
    ...overrides,
  };
}

test("SC5: probe NONE yields derived local for editor-chat and null for empty-window", () => {
  const normalized = getNormalized();
  const editorChat = normalized.sessions.find((candidate) => candidate.id === TYPES_SESSION_ID);
  assert.ok(editorChat);
  assert.equal(editorChat.sessionType, "local");
  assert.equal(editorChat.sessionTypeSource, "derived");

  const emptyWindow = normalized.sessions.find(
    (candidate) => candidate.id === TYPES_MISSING_SESSION_ID,
  );
  assert.ok(emptyWindow);
  assert.equal(emptyWindow.sessionType, null);
  assert.equal(emptyWindow.sessionTypeSource, null);
});

test("SC5: stored literal, conforming unknown and non-conforming literal stay id-safe (never throws)", () => {
  const known = normalizeSingleRawSession(
    rawSessionWith({ sessionType: "copilot-cloud-agent" } as unknown as Partial<RawSession>),
  );
  assert.equal(known.sessionType, "copilot-cloud-agent");
  assert.equal(known.sessionTypeSource, "stored");

  const conformingUnknown = normalizeSingleRawSession(
    rawSessionWith({ sessionType: "future-session-type" } as unknown as Partial<RawSession>),
  );
  assert.equal(conformingUnknown.sessionType, "future-session-type");
  assert.equal(conformingUnknown.sessionTypeSource, "stored");

  const nonConforming = normalizeSingleRawSession(
    rawSessionWith({ sessionType: "bad type !" } as unknown as Partial<RawSession>),
  );
  assert.match(nonConforming.sessionType ?? "", /^type-[0-9a-f]{8}$/);
  assert.notEqual(nonConforming.sessionType, "bad type !");
  assert.equal(nonConforming.sessionTypeSource, "stored");

  const missing = normalizeSingleRawSession(rawSessionWith({ originStore: undefined }));
  assert.equal(missing.sessionType, null);
  assert.equal(missing.sessionTypeSource, null);

  // L1: a non-enum provenance cannot ride the redacted payload verbatim.
  const taintedView = buildViewData(
    {
      sessions: [{ ...known, sessionTypeSource: "bogus" as never }],
      requests: [],
      diagnostics: [],
      stats: { filesScanned: 0, jsonlLines: 0, skipped: 0 },
    },
    { generatedAt: FIXED_GENERATED_AT },
  );
  assert.equal(taintedView.sessions[0]?.sessionTypeSource, null);
});

test("SC5 negatives: unmapped agent-host provider and copilot-cli hostType stay null", () => {
  const storeScan = (
    sessions: NonNullable<AdapterScanResult["stores"]>["sessions"],
  ): Session[] =>
    normalizeScan({
      sessions: [],
      requests: [],
      diagnostics: [],
      stats: { filesScanned: 0, jsonlLines: 0, skipped: 0 },
      stores: {
        sessions,
        usageEvents: [],
        chatLinks: [],
        agentHostProjectState: [],
        storesScanned: [...new Set(sessions.map((session) => session.store))],
        filteredProviderCounts: {},
      },
    }).sessions;

  const claude = storeScan([
    {
      store: "agent-host",
      sessionId: "agent://claude/40404040-4040-4040-8040-404040404040",
      provider: "claude",
    },
  ]);
  assert.equal(claude.length, 1);
  assert.equal(claude[0]?.sessionType, null, "unmapped provider never invents a type");
  assert.equal(claude[0]?.sessionTypeSource, null);

  const cli = storeScan([
    {
      store: "copilot-cli",
      sessionId: "50505050-5050-4050-8050-505050505050",
      hostType: "cli",
    },
  ]);
  assert.equal(cli.length, 1);
  assert.equal(cli[0]?.sessionType, null, "hostType is deliberately unmapped");
  assert.equal(cli[0]?.sessionTypeSource, null);
});

test("SC5: agent-host store provider maps to derived agent-host-copilotcli (SQL leg)", async () => {
  const tempRoot = await mkdtemp(join(tmpdir(), "vscode-copilot-017-types-store-"));
  try {
    const dbPath = join(tempRoot, "globalStorage", "agent-host.db");
    await mkdir(dirname(dbPath), { recursive: true });
    const db = new DatabaseSync(dbPath);
    try {
      db.exec(await readFile(join(FIXTURES_ROOT, "agent-host-schema-v1.sql"), "utf8"));
    } finally {
      db.close();
    }
    const scan = await scanVsCodeStorage({ root: tempRoot });
    const normalized = normalizeScan(scan);
    const agentHostSessions = normalized.sessions.filter(
      (session) => session.originStore === "agent-host",
    );
    assert.ok(agentHostSessions.length > 0, "agent-host fixture sessions must normalize");
    for (const session of agentHostSessions) {
      assert.equal(session.sessionType, "agent-host-copilotcli");
      assert.equal(session.sessionTypeSource, "derived");
    }
  } finally {
    await rm(tempRoot, { recursive: true, force: true });
  }
});

/* ------------------------------------------- Phase 5: linkage + replay */

test("SC6: serviceSessionId is absent/owner-safe and id-rule safe; session union is capped", () => {
  const ownerSessionId = "01700000-0000-4000-8000-000000000001";
  const ownerScoped = normalizeRawRequests([
    {
      requestId: "req-svc-owner",
      result: { metadata: { sessionId: ownerSessionId } },
    },
    { requestId: "req-svc-absent" },
    {
      requestId: "req-svc-bad",
      result: { metadata: { sessionId: "bad service id !" } },
    },
  ]);
  assert.equal(ownerScoped.length, 3);
  const scopedById = new Map(ownerScoped.map((request) => [request.id, request]));
  assert.equal(scopedById.get("req-svc-owner")?.serviceSessionId, null, "equal to owner → null");
  assert.equal(scopedById.get("req-svc-absent")?.serviceSessionId, null, "absent → null");
  assert.match(scopedById.get("req-svc-bad")?.serviceSessionId ?? "", /^service-[0-9a-f]{8}$/);
  assert.notEqual(scopedById.get("req-svc-bad")?.serviceSessionId, "bad service id !");

  const rows = Array.from({ length: 70 }, (_, index) => ({
    requestId: `req-svc-cap-${index}`,
    result: {
      metadata: { sessionId: `synthetic-service-${String(index).padStart(3, "0")}` },
    },
  }));
  const cappedScan = normalizeRawScan(rows);
  const session = cappedScan.sessions[0];
  assert.ok(session);
  assert.equal(session.serviceSessionIds?.length, 64);
  assert.equal(session.serviceSessionIdCount, 70);
  assert.equal(session.serviceSessionIdsTruncated, true);
  assert.equal(session.serviceSessionIds?.[0], "synthetic-service-000");
  assert.equal(session.serviceSessionIds?.[63], "synthetic-service-063");
});

test("SC6 replay: op-log interleaving yields one request per requestId with patched fields winning", () => {
  const normalized = getNormalized();
  const requests = normalized.requests.filter(
    (request) => request.sessionId === OPLOG_SESSION_ID,
  );
  assert.equal(requests.length, 2, "exactly one normalized request per requestId");
  const byId = new Map(requests.map((request) => [request.id, request]));
  assert.deepEqual([...byId.keys()].sort(), ["req-oplog-0", "req-oplog-1"]);

  const first = byId.get("req-oplog-0");
  assert.ok(first);
  assert.equal(first.modelId, "synthetic-model-oplog-0");
  assert.deepEqual(first.usage, {
    promptTokens: 321,
    outputTokens: 123,
    totalTokens: 444,
    cachedTokens: 11,
    reasoningTokens: null,
  });
  assert.equal(first.toolCallRoundCount, 1);
  assert.equal(first.toolCallCount, 1);
  assert.deepEqual(first.toolIds, ["synthetic-tool-oplog"]);
  assert.deepEqual(first.mcpServerIds, ["synthetic-mcp-server-oplog"]);
  assert.equal(first.mcpServerCount, 1);
  assert.equal(first.serviceSessionId, "synthetic-service-session-oplog");

  const second = byId.get("req-oplog-1");
  assert.ok(second);
  assert.equal(second.modelId, "synthetic-model-oplog-identifier");
  assert.equal(second.serviceSessionId, null);

  const session = normalized.sessions.find((candidate) => candidate.id === OPLOG_SESSION_ID);
  assert.ok(session);
  assert.equal(session.requestCount, 2);
  assert.deepEqual(session.serviceSessionIds, ["synthetic-service-session-oplog"]);
  assert.equal(session.serviceSessionIdCount, 1);
  assert.equal(session.serviceSessionIdsTruncated, false);
  assert.equal(session.toolCallCount, 1);
  assert.equal(session.mcpServerCount, 1);

  const fileDiagnostics = getScan().diagnostics.filter(
    (diagnostic) => diagnostic.file === OPLOG_PATH,
  );
  assert.equal(
    fileDiagnostics.some((diagnostic) => diagnostic.code === "oplog-patch-unapplied"),
    false,
    "no unapplied op-log patches beyond the pinned set",
  );
  assert.deepEqual(
    fileDiagnostics.map((diagnostic) => diagnostic.code),
    ["missing-request-field"],
  );
  assert.equal(fileDiagnostics[0]?.message, "missing or invalid field: modelId");
});

test("SC7 determinism: two scans of one fixture tree give byte-identical payloads", async () => {
  const first = buildViewData(normalizeScan(await scanVsCodeStorage({ root: treeRoot })), {
    generatedAt: FIXED_GENERATED_AT,
  });
  const second = buildViewData(normalizeScan(await scanVsCodeStorage({ root: treeRoot })), {
    generatedAt: FIXED_GENERATED_AT,
  });
  assert.equal(JSON.stringify(first), JSON.stringify(second));
});

test("SC6 link regression: existing fixtures produce no link diagnostics", async () => {
  const linkRoot = await mkdtemp(join(tmpdir(), "vscode-copilot-017-link-"));
  try {
    const files: ReadonlyArray<{ fixture: string; target: string }> = [
      {
        fixture: "schema-v3-class-b.jsonl",
        target: "workspaceStorage/bbbb/chatSessions/schema-v3-class-b.jsonl",
      },
      {
        fixture: "schema-v3-class-a-tool-call-rounds.json",
        target: "workspaceStorage/aaaa/chatSessions/schema-v3-class-a-tool-call-rounds.json",
      },
    ];
    for (const entry of files) {
      const destination = join(linkRoot, ...entry.target.split("/"));
      await mkdir(dirname(destination), { recursive: true });
      await copyFile(join(FIXTURES_ROOT, entry.fixture), destination);
    }
    const normalizedLink = normalizeScan(await scanVsCodeStorage({ root: linkRoot }));
    assert.equal(
      normalizedLink.diagnostics.some(
        (diagnostic) =>
          diagnostic.code === "unresolved-child-session" || diagnostic.code === "parent-cycle",
      ),
      false,
      "link rules stay resolve-only and unchanged",
    );
  } finally {
    await rm(linkRoot, { recursive: true, force: true });
  }
});

/* ---------------------------------------------------------------- web seam */

test("SessionContextPanel shows a capped agent badge block when agentIds are present", async () => {
  const panel = await readFile(join(WEB_ROOT, "components", "SessionContextPanel.tsx"), "utf8");
  const marker = 'aria-label="Context usage"';
  const start = panel.indexOf(marker);
  assert.notEqual(start, -1, "panel marker missing");
  const region = panel.slice(start);
  assert.ok(region.includes("const agentIds = session.agentIds ?? [];"));
  assert.ok(region.includes("const shownAgentIds = agentIds.slice(0, 3);"));
  assert.ok(region.includes("const hiddenAgentCount = agentIds.length - shownAgentIds.length;"));
  assert.ok(region.includes("agentIds.length > 0"));
  assert.ok(region.includes("{shownAgentIds.map((agentId) => ("));
  assert.ok(region.includes("hiddenAgentCount > 0"));
  assert.ok(region.includes("`+${hiddenAgentCount}`"));

  const trajectory = await readFile(
    join(WEB_ROOT, "components", "SessionTrajectory.tsx"),
    "utf8",
  );
  assert.equal(trajectory.includes("const agentIds = session.agentIds ?? [];"), false);
  assert.equal(trajectory.includes('· agent {shownAgentIds.join(", ")}'), false);

  // The hand-written API mirror carries the additive fields (DR-13).
  const apiTypes = await readFile(join(WEB_ROOT, "lib", "apiTypes.ts"), "utf8");
  assert.match(apiTypes, /agentIds\?: string\[\];/u);
  assert.match(apiTypes, /agentId\?: string \| null;/u);
  assert.match(apiTypes, /toolIds\?: string\[\];/u);
  assert.match(apiTypes, /toolIdCount\?: number;/u);
  assert.match(apiTypes, /toolIdsTruncated\?: boolean;/u);
  assert.match(apiTypes, /toolUsage\?: Array<\{ toolId: string; requestCount: number \}>;/u);
});

test("SessionContextPanel shows structural tool counts and rows keep per-request counts", async () => {
  const panel = await readFile(join(WEB_ROOT, "components", "SessionContextPanel.tsx"), "utf8");
  const marker = 'aria-label="Context usage"';
  const start = panel.indexOf(marker);
  assert.notEqual(start, -1, "panel marker missing");
  const region = panel.slice(start);
  assert.ok(region.includes("const sessionToolCallCount = session.toolCallCount ?? 0;"));
  assert.ok(region.includes("const sessionToolCallRoundCount = session.toolCallRoundCount ?? 0;"));
  assert.ok(region.includes("const sessionInvocationCount = session.toolInvocationCount ?? 0;"));
  assert.ok(
    region.includes("const sessionToolIdCount = session.toolIdCount ?? session.toolIds?.length ?? 0;"),
  );
  assert.ok(region.includes("showInvocationCount"));
  // M2: the invocation counter is suppressed when zero or equal to rounds.
  assert.ok(
    region.includes(
      "sessionInvocationCount > 0 && sessionInvocationCount !== sessionToolCallRoundCount",
    ),
  );
  assert.ok(region.includes('label="Tool calls"'));
  assert.ok(region.includes("formatCount(sessionToolCallCount)"));
  assert.ok(region.includes("+${formatCount(sessionInvocationCount)} invocations"));
  assert.ok(region.includes("toolIdsTruncated"));
  assert.ok(region.includes("from ${formatCount(sessionToolIdCount)} tools"));

  const trajectory = await readFile(
    join(WEB_ROOT, "components", "SessionTrajectory.tsx"),
    "utf8",
  );
  assert.ok(trajectory.includes("const toolCountByRequest = useMemo(() => {"));
  assert.ok(trajectory.includes('<dt className="text-ink-muted">Tool calls</dt>'));
  assert.ok(trajectory.includes("toolCallCount={toolCountByRequest.get(row.id) ?? 0}"));
  assert.equal(trajectory.includes("const sessionToolCallCount = session.toolCallCount ?? 0;"), false);
  assert.equal(trajectory.includes("{sessionToolCallCount} tool calls"), false);
});

test("SessionContextPanel shows MCP engagement and rows keep per-request counts", async () => {
  const panel = await readFile(join(WEB_ROOT, "components", "SessionContextPanel.tsx"), "utf8");
  const marker = 'aria-label="Context usage"';
  const start = panel.indexOf(marker);
  assert.notEqual(start, -1, "panel marker missing");
  const region = panel.slice(start);
  assert.ok(region.includes("const sessionMcpServerCount ="));
  assert.ok(region.includes("session.mcpServerCount ?? session.mcpServerIds?.length ?? 0;"));
  assert.ok(region.includes("const sessionMcpRequestCount = session.mcpRequestCount ?? 0;"));
  assert.ok(region.includes('label="MCP engagement"'));
  assert.ok(region.includes("formatCount(sessionMcpServerCount)"));
  assert.ok(region.includes("mcpServerIdsTruncated"));
  assert.ok(region.includes("from ${formatCount(sessionMcpServerCount)} servers"));

  const trajectory = await readFile(
    join(WEB_ROOT, "components", "SessionTrajectory.tsx"),
    "utf8",
  );
  assert.ok(trajectory.includes("const mcpServerCountByRequest = useMemo(() => {"));
  assert.ok(trajectory.includes('<dt className="text-ink-muted">MCP servers</dt>'));
  assert.ok(trajectory.includes("mcpServerCount={mcpServerCountByRequest.get(row.id) ?? 0}"));
  assert.equal(trajectory.includes("const sessionMcpServerCount ="), false);
  assert.equal(trajectory.includes("· MCP servers {sessionMcpServerCount}"), false);

  const apiTypes = await readFile(join(WEB_ROOT, "lib", "apiTypes.ts"), "utf8");
  assert.match(apiTypes, /mcpServerIds\?: string\[\];/u);
  assert.match(apiTypes, /mcpRequestCount\?: number;/u);
  assert.match(apiTypes, /mcpServerUsage\?: Array<\{ serverId: string; requestCount: number \}>;/u);
});

test("SessionTrajectory header shows the session type when non-null", async () => {
  const source = await readFile(join(WEB_ROOT, "components", "SessionTrajectory.tsx"), "utf8");
  const marker = "session {session.id} · workspace {session.workspaceHash}";
  const start = source.indexOf(marker);
  assert.notEqual(start, -1, "trajectory header marker missing");
  const end = source.indexOf("</p>", start);
  assert.notEqual(end, -1, "trajectory header closing tag missing");
  const header = source.slice(start, end);
  assert.ok(header.includes("session.sessionType !== null && session.sessionType !== undefined"));
  assert.ok(header.includes("· type {session.sessionType}"));
  assert.ok(header.includes('session.sessionTypeSource === "derived"'));
  assert.ok(header.includes('" (derived)"'));
  assert.ok(header.includes('session.sessionTypeSource === "stored"'));
  assert.ok(header.includes('" (stored)"'));

  const apiTypes = await readFile(join(WEB_ROOT, "lib", "apiTypes.ts"), "utf8");
  assert.match(apiTypes, /sessionType\?: string \| null;/u);
  assert.match(apiTypes, /sessionTypeSource\?: "stored" \| "derived" \| null;/u);
});
