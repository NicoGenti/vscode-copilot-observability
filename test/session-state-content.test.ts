import assert from "node:assert/strict";
import { copyFile, mkdir, mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { after, before, test } from "node:test";
import { fileURLToPath } from "node:url";

import {
  scanVsCodeStorage,
  type AdapterScanResult,
  type RawSessionStateEvent,
  type RawSessionStateSession,
} from "../src/adapter/index.ts";
import {
  buildViewData,
  normalizeScan,
  redactRequest,
  sanitizeExportPayload,
  stripExportContent,
  type NormalizedScan,
  type Request,
} from "../src/core/index.ts";

/**
 * Card 015 — `events.jsonl` content carriers (Phase 1) and virtual turn
 * requests (Phase 2).
 *
 * Every scan targets a synthetic tree assembled from the committed
 * `session-state-content-v1` fixture (plus the Fixture U store SQL seed for
 * the J1/J3 cases); live storage is never read (DR-10). The fixtures carry
 * synthetic structural values only (DR-12), one deliberate malformed line and
 * two out-of-scope event types (DR-11 tolerance legs).
 */

const FIXTURES_ROOT = fileURLToPath(new URL("./fixtures/", import.meta.url));

const SESSION_ID = "c7a1d2e3-4f5b-4c6d-8e9f-0a1b2c3d4e5f";
const FIXTURE_DIR = join(FIXTURES_ROOT, "session-state-content-v1", SESSION_ID);
const EVENTS_FILE = `.copilot/session-state/${SESSION_ID}/events.jsonl`;

/** Envelope ids follow the fixture's deterministic scheme. */
function eventId(index: number): string {
  return `e0000000-0000-4000-8000-${String(index).padStart(12, "0")}`;
}

let tempRoot = "";
let scan: AdapterScanResult | undefined;

/** Card 015 Phase 2 — Fixture U tree (same events, plus a copilot-cli store). */
let turnScan: AdapterScanResult | undefined;
let virtualRoot = "";
let virtualHome = "";

before(async () => {
  tempRoot = await mkdtemp(join(tmpdir(), "vscode-copilot-session-state-content-"));
  const treeRoot = join(tempRoot, "appdata", "Code", "User");
  const homeRoot = join(tempRoot, "home");
  const target = join(homeRoot, ".copilot", "session-state", SESSION_ID);
  await mkdir(treeRoot, { recursive: true });
  await mkdir(target, { recursive: true });
  await copyFile(join(FIXTURE_DIR, "events.jsonl"), join(target, "events.jsonl"));
  await copyFile(join(FIXTURE_DIR, "workspace.yaml"), join(target, "workspace.yaml"));

  // An empty root plus a synthetic home keeps the scan off live storage (DR-10).
  scan = await scanVsCodeStorage({ root: treeRoot, copilotHome: homeRoot });

  // Fixture U: the same committed events fixture next to a store SQL seed, so
  // J1/J3 can be exercised without reading live storage (DR-10/DR-12).
  virtualRoot = join(tempRoot, "virtual", "user");
  virtualHome = join(tempRoot, "virtual", "home");
  const virtualTarget = join(virtualHome, ".copilot", "session-state", SESSION_ID);
  await mkdir(virtualRoot, { recursive: true });
  await mkdir(virtualTarget, { recursive: true });
  await copyFile(join(FIXTURE_DIR, "events.jsonl"), join(virtualTarget, "events.jsonl"));
  await copyFile(join(FIXTURE_DIR, "workspace.yaml"), join(virtualTarget, "workspace.yaml"));
  await buildStoreFixture(join(virtualHome, ".copilot", "session-store.db"));
  turnScan = await scanVsCodeStorage({ root: virtualRoot, copilotHome: virtualHome });
});

async function buildStoreFixture(absolutePath: string): Promise<void> {
  await mkdir(dirname(absolutePath), { recursive: true });
  const db = new DatabaseSync(absolutePath);
  try {
    db.exec(
      await readFile(
        join(FIXTURES_ROOT, "copilot-cli-session-store-virtual-turns-v10.sql"),
        "utf8",
      ),
    );
  } finally {
    db.close();
  }
}

after(async () => {
  if (tempRoot.length === 0) return;
  await rm(tempRoot, { recursive: true, force: true });
});

function getScan(): AdapterScanResult {
  assert.ok(scan, "the before hook must run a scan first");
  return scan;
}

function getSession(): RawSessionStateSession {
  const session = getScan().sessionState?.find(
    (candidate) => candidate.sessionId === SESSION_ID,
  );
  assert.ok(session, "the fixture session must be walked");
  return session;
}

function eventFor(index: number): RawSessionStateEvent {
  const id = eventId(index);
  const event = getSession().events.find((candidate) => candidate.id === id);
  assert.ok(event, `event ${id} must be scanned from the fixture`);
  return event;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

test("(i) a full-content turn exposes the typed prompt, assistant content, attachment metadata and turn markers", () => {
  const session = getSession();
  assert.equal(session.eventCount, 16);

  const prompt = eventFor(2);
  assert.equal(prompt.type, "user.message");
  assert.equal(typeof prompt.agentId, "string");
  assert.equal(typeof prompt.occurredAt, "string");
  assert.ok(prompt.userMessage);
  assert.equal(typeof prompt.userMessage.content, "string");
  assert.ok((prompt.userMessage.content ?? "").length > 0);
  assert.equal(prompt.userMessage.messageId, "synthetic-message-1");
  assert.equal(prompt.userMessage.turnId, "synthetic-turn-1");
  assert.equal(prompt.userMessage.interactionId, "synthetic-interaction-1");
  assert.equal(prompt.userMessage.parentAgentTaskId, "synthetic-parent-task-1");

  // Attachments carry metadata only: exactly the six verified keys, no asset
  // content, no invented key.
  const attachments = prompt.userMessage.attachments;
  assert.ok(attachments);
  assert.equal(attachments.length, 1);
  const [attachment] = attachments;
  assert.deepEqual(Object.keys(attachment).sort(), [
    "assetId",
    "byteLength",
    "displayName",
    "mimeType",
    "path",
    "type",
  ]);
  assert.equal(attachment.byteLength, 42);
  assert.equal("content" in attachment, false);

  // The wholesale `data` record stays alongside the additive carrier.
  assert.equal(prompt.data?.content, prompt.userMessage.content);

  const reply = eventFor(4);
  assert.ok(reply.assistantMessage);
  assert.equal(typeof reply.assistantMessage.content, "string");
  assert.ok((reply.assistantMessage.content ?? "").length > 0);
  assert.equal(reply.assistantMessage.messageId, "synthetic-message-2");
  assert.equal(reply.assistantMessage.model, "synthetic-model-1");

  const turnStart = eventFor(3);
  assert.equal(turnStart.type, "assistant.turn_start");
  assert.deepEqual(turnStart.turn, {
    turnId: "synthetic-turn-1",
    interactionId: "synthetic-interaction-1",
    agentMode: "synthetic-agent-mode",
    parentToolCallId: "synthetic-parent-tool-call-1",
  });

  const turnEnd = eventFor(7);
  assert.equal(turnEnd.type, "assistant.turn_end");
  assert.equal(turnEnd.turn?.parentToolCallId, undefined);
  assert.deepEqual(turnEnd.turn, {
    turnId: "synthetic-turn-1",
    interactionId: "synthetic-interaction-1",
    agentMode: "synthetic-agent-mode",
  });
});

test("(ii) an assistant message with empty content still carries reasoning text and tool requests", () => {
  const reply = eventFor(10);
  assert.equal(reply.type, "assistant.message");
  assert.ok(reply.assistantMessage);
  assert.equal(reply.assistantMessage.content, "");
  assert.equal(reply.assistantMessage.reasoningText, "<synthetic reasoning two>");
  assert.equal(reply.assistantMessage.model, "synthetic-model-2");

  const requests = reply.assistantMessage.toolRequests;
  assert.ok(requests);
  assert.equal(requests.length, 2);

  const [shellRequest, mcpRequest] = requests;
  assert.equal(shellRequest.toolCallId, "synthetic-tool-call-2");
  assert.equal(shellRequest.name, "run_shell");
  assert.deepEqual(shellRequest.arguments, { command: "synthetic-command-two" });
  assert.equal(shellRequest.type, "function");
  assert.equal(shellRequest.intentionSummary, "<synthetic intention two>");
  assert.equal(shellRequest.toolTitle, "<synthetic tool title two>");

  assert.equal(mcpRequest.toolCallId, "synthetic-tool-call-3");
  assert.equal(mcpRequest.mcpServerName, "synthetic-mcp-server");
  assert.equal(mcpRequest.mcpToolName, "lookup");
  assert.deepEqual(mcpRequest.arguments, { query: "<synthetic query three>" });

  // No reasoning carrier is invented outside the verified `reasoningText`.
  assert.equal("reasoningBlocks" in reply.assistantMessage, false);
});

test("(iii) a tool start/complete pair carries result, file edits, error and shell execution", () => {
  const start = eventFor(5);
  assert.equal(start.type, "tool.execution_start");
  assert.ok(start.toolExecution);
  assert.equal(start.toolExecution.toolCallId, "synthetic-tool-call-1");
  assert.equal(start.toolExecution.toolName, "read_file");
  assert.deepEqual(start.toolExecution.arguments, {
    path: "C:/work/synthetic-cli-content-project/notes.txt",
  });
  assert.equal(start.toolExecution.turnId, "synthetic-turn-1");
  assert.equal(start.toolExecution.model, "synthetic-model-1");
  assert.equal(start.toolExecution.success, undefined);
  assert.equal(start.toolExecution.result, undefined);
  assert.equal(start.toolExecution.error, undefined);

  const complete = eventFor(6);
  assert.equal(complete.type, "tool.execution_complete");
  assert.ok(complete.toolExecution);
  assert.equal(complete.toolExecution.success, true);
  assert.equal(complete.toolExecution.result?.content, "<synthetic tool result one>");
  assert.equal(
    complete.toolExecution.result?.detailedContent,
    "<synthetic detailed result one>",
  );
  assert.deepEqual(complete.toolExecution.result?.structuredContent, { lines: 3 });
  assert.deepEqual(complete.toolExecution.fileEdits, [
    { path: "C:/work/synthetic-cli-content-project/notes.txt", kind: "update" },
  ]);
  assert.equal(complete.toolExecution.error, undefined);
  assert.equal(complete.toolExecution.shellExecution, undefined);

  const failed = eventFor(12);
  assert.ok(failed.toolExecution);
  assert.equal(failed.toolExecution.success, false);
  assert.deepEqual(failed.toolExecution.error, {
    message: "<synthetic tool error two>",
    code: "SYNTHETIC_CODE",
  });
  assert.deepEqual(failed.toolExecution.shellExecution, { exitCode: 1 });
  assert.equal(failed.toolExecution.result, undefined);
  assert.equal(failed.toolExecution.fileEdits, undefined);
});

test("out-of-scope and unknown event types are skipped without inventing carriers", () => {
  for (const index of [1, 14, 15]) {
    const event = eventFor(index);
    assert.equal(event.userMessage, undefined);
    assert.equal(event.assistantMessage, undefined);
    assert.equal(event.toolExecution, undefined);
    assert.equal(event.turn, undefined);
  }

  // Raw wholesale retention still holds for the out-of-scope payloads.
  assert.ok(isRecord(eventFor(14).data));
  assert.equal(eventFor(15).data?.content, "<synthetic future content>");
});

test("malformed lines are diagnosed once, the scan continues and no content reaches a diagnostic (DR-2/DR-11)", () => {
  const result = getScan();
  const session = getSession();
  assert.equal(session.events.length, 16);
  assert.equal(session.events.at(-1)?.id, eventId(16));

  // A modeled type with missing/drifted fields yields a typed partial, not a
  // throw and not a fabricated value (DR-11).
  const partial = eventFor(16);
  assert.equal(partial.type, "assistant.message");
  assert.ok(partial.assistantMessage);
  assert.equal(partial.assistantMessage.content, "<synthetic partial reply>");
  assert.equal(partial.assistantMessage.messageId, undefined);
  assert.equal(partial.assistantMessage.model, undefined);
  assert.equal(partial.assistantMessage.reasoningText, undefined);
  assert.equal(partial.assistantMessage.toolRequests, undefined);

  const malformed = result.diagnostics.filter(
    (diagnostic) => diagnostic.code === "session-state-event-malformed",
  );
  assert.equal(malformed.length, 1);
  assert.equal(malformed[0]?.file, EVENTS_FILE);
  assert.equal(malformed[0]?.line, 17);

  const fixtureDiagnostics = result.diagnostics.filter(
    (diagnostic) => diagnostic.file === EVENTS_FILE,
  );
  assert.deepEqual(
    fixtureDiagnostics.map((diagnostic) => diagnostic.code),
    ["session-state-event-malformed"],
    "unknown and out-of-scope types must not emit a spurious diagnostic",
  );

  for (const diagnostic of result.diagnostics) {
    assert.equal(
      diagnostic.message.includes("<synthetic"),
      false,
      "adapter diagnostics must never carry fixture content (DR-2)",
    );
  }
});

/* ------------------- card 015 Phase 2 — virtual turn requests (J1/J3) */

const VIRTUAL_SESSION_ID = `cli-${SESSION_ID}`;
const FALLBACK_SESSION_ID = "cli-d8b8b8b8-0000-4000-8000-000000000008";
const AUDIT_SESSION_KEY = "9f8e7d6c-5b4a-4392-8170-6f5e4d3c2b1a";
const DR3_ID = /^[A-Za-z0-9._-]{1,128}$/u;

function getTurnScan(): AdapterScanResult {
  assert.ok(turnScan, "the before hook must run the Fixture U scan first");
  return turnScan;
}

function virtualRequests(normalized: NormalizedScan): Request[] {
  return normalized.requests
    .filter((request) => request.sessionId === VIRTUAL_SESSION_ID)
    .sort((left, right) => (left.timestamp ?? 0) - (right.timestamp ?? 0));
}

test("(v) 8 usage rows over 3 turn_index groups become 3 virtual requests with SUM metrics", () => {
  const source = getTurnScan();
  const normalized = normalizeScan(source);

  const requests = virtualRequests(normalized);
  assert.equal(requests.length, 3, "one virtual request per J1 turn group");
  assert.deepEqual(
    requests.map((request) => request.usage),
    [
      { promptTokens: 200, outputTokens: 20, totalTokens: 220, cachedTokens: 10, reasoningTokens: 7 },
      { promptTokens: 75, outputTokens: 7, totalTokens: 82, cachedTokens: 5, reasoningTokens: 4 },
      { promptTokens: 5, outputTokens: 1, totalTokens: 6, cachedTokens: 0, reasoningTokens: 0 },
    ],
    "each group carries the SUM of its rows",
  );
  assert.deepEqual(
    requests.map((request) => request.timing.totalElapsedMs),
    [2000, 750, 50],
    "elapsed is a SUM so the total mass is preserved",
  );
  assert.deepEqual(
    requests.map((request) => request.waitMs),
    [400, 155, 10],
  );
  assert.deepEqual(
    requests.map((request) => request.modelId),
    ["synthetic-model-1", "synthetic-model-2", "synthetic-model-1"],
    "first model in deterministic row order",
  );
  for (const request of requests) assert.equal(request.timing.firstProgressMs, null);

  // Total-preserving vs the raw store rows (the pre-fix source of truth).
  const rows = (source.stores?.usageEvents ?? []).filter(
    (usage) => usage.sessionId === SESSION_ID,
  );
  assert.equal(rows.length, 8);
  const rawPrompt = rows.reduce((sum, row) => sum + (row.inputTokens ?? 0), 0);
  const rawOutput = rows.reduce((sum, row) => sum + (row.outputTokens ?? 0), 0);
  assert.equal(rawPrompt, 280);
  assert.equal(rawOutput, 28);
  const virtualPrompt = requests.reduce((sum, request) => sum + (request.usage?.promptTokens ?? 0), 0);
  const virtualOutput = requests.reduce((sum, request) => sum + (request.usage?.outputTokens ?? 0), 0);
  assert.equal(virtualPrompt, rawPrompt);
  assert.equal(virtualOutput, rawOutput);

  const session = normalized.sessions.find((candidate) => candidate.id === VIRTUAL_SESSION_ID);
  assert.ok(session);
  assert.equal(session.requestCount, 3, "625->23 style aggregation: rows become turns");
  assert.equal(session.tokenTotal, rawPrompt + rawOutput);
  assert.equal(session.tokenTotal, 308);
  assert.equal(session.hasTokenUsage, true);

  const stats = normalized.virtualTurns;
  assert.ok(stats);
  assert.equal(stats.sessions, 1);
  assert.equal(stats.turns, 3);
  assert.equal(stats.usageRows, 8);
  assert.equal(stats.fallbackSessions, 0);
});

test("(iv) the out-of-window row stays metric-only and is never step-attributed", () => {
  const normalized = normalizeScan(getTurnScan());
  const stats = normalized.virtualTurns;
  assert.ok(stats);
  assert.equal(stats.attachedRows, 7, "J3 <=1s attaches every row except the simulation");
  assert.equal(stats.metricOnlyRows, 1);
  assert.equal(
    stats.attachedRows + stats.metricOnlyRows,
    stats.usageRows,
    "double-count guard: every usage row is attached or metric-only, never both",
  );
  assert.equal(stats.unattachedEventTurns, 0, "both event turns found a turn group");

  const requests = virtualRequests(normalized);
  const metricOnlyTurn = requests[2];
  assert.ok(metricOnlyTurn);
  assert.equal(
    metricOnlyTurn.content,
    null,
    "a turn with usage but no J3-attached event keeps metrics and an honest empty state",
  );
  assert.equal(metricOnlyTurn.timestamp, Date.parse("2026-02-01T10:05:00.000Z"));
  assert.deepEqual(metricOnlyTurn.usage, {
    promptTokens: 5,
    outputTokens: 1,
    totalTokens: 6,
    cachedTokens: 0,
    reasoningTokens: 0,
  });

  // Negative no-false-join assertion: the unmatched row is 4 minutes from every
  // event, so no step may sit inside its window.
  const unmatchedTimestamp = Date.parse("2026-02-01T10:05:00.000Z");
  for (const request of requests) {
    for (const step of request.content?.steps ?? []) {
      assert.ok(
        step.timestamp === null || Math.abs(step.timestamp - unmatchedTimestamp) > 1000,
        "no step may be attributed to the unmatched usage row",
      );
    }
  }

  // Steps come only from the attached event turns, and the aggregate is labeled.
  const first = requests[0];
  const second = requests[1];
  assert.ok(first?.content);
  assert.ok(second?.content);
  assert.equal(first.content.usageRows, 4);
  assert.equal(second.content.usageRows, 3);
  assert.deepEqual(
    first.content.steps?.map((step) => step.role),
    ["user", "assistant", "tool"],
  );
  assert.deepEqual(
    second.content.steps?.map((step) => step.role),
    ["user", "assistant", "tool", "assistant"],
  );

  const [userStep, assistantStep, toolStep] = first.content.steps ?? [];
  assert.equal(userStep?.id, eventId(2));
  assert.equal(userStep?.text, "<synthetic prompt one>");
  assert.equal(userStep?.timestamp, Date.parse("2026-02-01T10:00:05.000Z"));
  assert.equal(assistantStep?.id, eventId(4));
  assert.equal(assistantStep?.text, "<synthetic assistant reply one>");
  assert.equal(toolStep?.id, eventId(5), "the start event keeps the paired step id");
  assert.equal(toolStep?.toolName, "read_file");
  assert.equal(
    toolStep?.toolArguments,
    '{"path":"C:/work/synthetic-cli-content-project/notes.txt"}',
  );
  assert.equal(toolStep?.text, "<synthetic tool result one>");
  assert.equal(toolStep?.toolSuccess, true);

  // An empty assistant body with reasoning still becomes one honest step.
  const emptyBody = second.content.steps?.[1];
  assert.equal(emptyBody?.id, eventId(10));
  assert.equal(emptyBody?.text, null);
  assert.equal(emptyBody?.reasoningText, "<synthetic reasoning two>");
  const failedTool = second.content.steps?.[2];
  assert.equal(failedTool?.toolName, "run_shell");
  assert.equal(failedTool?.text, "<synthetic tool error two>");
  assert.equal(failedTool?.toolSuccess, false);
});

test("(SC6) two scans yield byte-identical virtual requests with DR-3 ids", async () => {
  const first = normalizeScan(getTurnScan());
  const second = normalizeScan(
    await scanVsCodeStorage({ root: virtualRoot, copilotHome: virtualHome }),
  );

  const firstRequests = virtualRequests(first);
  assert.deepEqual(virtualRequests(second), firstRequests, "ids and payload are deterministic");
  assert.equal(new Set(firstRequests.map((request) => request.id)).size, 3);
  for (const request of firstRequests) {
    assert.match(request.id, DR3_ID);
    assert.equal(request.id.startsWith("turn-"), true);
    assert.equal(request.id.length <= 128, true);
  }
});

test("(SC5) a session without events content keeps per-usage-row requests byte-identically", () => {
  const normalized = normalizeScan(getTurnScan());
  const fallback = normalized.requests.filter(
    (request) => request.sessionId === FALLBACK_SESSION_ID,
  );
  assert.equal(fallback.length, 3, "no suppression for a content-free session");
  for (const request of fallback) {
    assert.equal(request.content, null);
    assert.equal(request.id.startsWith("turn-"), false);
  }
  assert.equal(
    normalized.virtualTurns?.sessions,
    1,
    "only the content-bearing session takes part",
  );

  // Byte-identical to a scan whose sessionState carries no events at all.
  const withoutEvents: AdapterScanResult = { ...getTurnScan(), sessionState: [] };
  const reference = normalizeScan(withoutEvents);
  assert.equal(reference.virtualTurns, undefined);
  assert.deepEqual(
    normalized.requests.filter((request) => request.sessionId === FALLBACK_SESSION_ID),
    reference.requests.filter((request) => request.sessionId === FALLBACK_SESSION_ID),
  );
});

test("(fixture audit) non-content event types never suppress the per-row requests", () => {
  // Shaped like `session-state-v1` (session.start / user.message without body /
  // assistant.turn): no carrier yields a step, so the fallback must stay intact.
  const result: AdapterScanResult = {
    sessions: [],
    requests: [
      {
        workspaceHash: "copilot-cli",
        relativePath: ".copilot/session-store.db",
        sizeBytes: 0,
        source: "store",
        sessionId: `cli-${AUDIT_SESSION_KEY}`,
        requestId: "usage-audit-1",
        timestamp: Date.parse("2026-01-02T03:04:30.000Z"),
        result: { metadata: { promptTokens: 5, outputTokens: 1 } },
      },
    ],
    diagnostics: [],
    stats: { filesScanned: 0, jsonlLines: 0, skipped: 0 },
    stores: {
      sessions: [{ store: "copilot-cli", sessionId: AUDIT_SESSION_KEY }],
      usageEvents: [
        {
          store: "copilot-cli",
          sessionId: AUDIT_SESSION_KEY,
          turnIndex: 0,
          model: "synthetic-model-1",
          inputTokens: 5,
          outputTokens: 1,
          createdAt: "2026-01-02T03:04:30.000Z",
          eventId: "audit-1",
        },
      ],
      chatLinks: [],
      agentHostProjectState: [],
      storesScanned: ["copilot-cli"],
      filteredProviderCounts: {},
    },
    projectMappings: [],
    sessionState: [
      {
        sessionId: AUDIT_SESSION_KEY,
        relativePath: `.copilot/session-state/${AUDIT_SESSION_KEY}`,
        workspacePresent: true,
        workspace: { id: AUDIT_SESSION_KEY },
        eventsPresent: true,
        eventCount: 3,
        events: [
          { id: "evt-1", type: "session.start", timestamp: "2026-01-02T03:04:05.000Z" },
          { id: "evt-2", type: "user.message", timestamp: "2026-01-02T03:04:30.000Z" },
          { id: "evt-3", type: "assistant.turn", timestamp: "2026-01-02T03:05:06.000Z" },
        ],
      },
    ],
  };

  const normalized = normalizeScan(result);
  assert.equal(normalized.requests.length, 1);
  assert.equal(normalized.requests[0]?.id, "usage-audit-1");
  assert.equal(normalized.requests[0]?.content, null);
  assert.equal(normalized.virtualTurns?.sessions, 0);
  assert.equal(normalized.virtualTurns?.fallbackSessions, 0);
});

test("steps ride the DR-3 gate verbatim and strip cleanly (redact verify-only)", () => {
  const normalized = normalizeScan(getTurnScan());
  const request = virtualRequests(normalized)[0];
  assert.ok(request?.content);

  const redacted = redactRequest(request);
  assert.deepEqual(redacted.content, request.content, "redactRequest emits content verbatim");

  const view = buildViewData(normalized, { generatedAt: "2026-12-03T00:00:00.000Z" });
  const served = view.requests.find((candidate) => candidate.id === request.id);
  assert.ok(served?.content?.steps);
  assert.equal(served.content.steps.length, 3);
  assert.equal(JSON.stringify(view).includes("<synthetic prompt one>"), true);

  const scrubbed = sanitizeExportPayload(view);
  assert.deepEqual(
    scrubbed.requests.find((candidate) => candidate.id === request.id)?.content,
    served.content,
    "the content subtree allowance covers the new keys",
  );

  const stripped = stripExportContent(view);
  const afterStrip = stripped.requests.find((candidate) => candidate.id === request.id);
  assert.equal(afterStrip?.content, null);
  assert.equal(JSON.stringify(stripped).includes("<synthetic prompt one>"), false);
});

test("(vi) the sessions list stays flat with parentId/childIds (B tree deferred to 016)", () => {
  const parent = "b4000000-0000-4000-8000-000000000001";
  const childOne = "b4000000-0000-4000-8000-000000000002";
  const childTwo = "b4000000-0000-4000-8000-000000000003";
  const result: AdapterScanResult = {
    sessions: [],
    requests: [],
    diagnostics: [],
    stats: { filesScanned: 0, jsonlLines: 0, skipped: 0 },
    stores: {
      sessions: [
        { store: "agent-host", sessionId: `copilotcli:/${parent}` },
        { store: "copilot-cli", sessionId: childOne },
        { store: "copilot-cli", sessionId: childTwo },
      ],
      usageEvents: [],
      chatLinks: [
        {
          store: "agent-host",
          chatUri: "chat://shape/default",
          ownerSessionUri: `copilotcli:/${parent}`,
        },
        {
          store: "agent-host",
          chatUri: "chat://shape/one",
          ownerSessionUri: `copilotcli:/${childOne}`,
          parentChat: "chat://shape/default",
        },
        {
          store: "agent-host",
          chatUri: "chat://shape/two",
          ownerSessionUri: `copilotcli:/${childTwo}`,
          parentChat: "chat://shape/default",
        },
      ],
      agentHostProjectState: [],
      storesScanned: ["agent-host", "copilot-cli"],
      filteredProviderCounts: {},
    },
    projectMappings: [],
    sessionState: [],
  };

  const view = buildViewData(normalizeScan(result), {
    generatedAt: "2026-12-03T00:00:00.000Z",
  });
  assert.equal(view.sessions.length, 3);
  const expectedKeys = [
    "childIds",
    "createdAt",
    "diagnostics",
    "hasTokenUsage",
    "id",
    "initialLocation",
    "lastActivityAt",
    "modelIds",
    "originStore",
    "parentId",
    "projectPath",
    "requestCount",
    "requesterUsername",
    "responderUsername",
    "title",
    "tokenTotal",
    "workspaceHash",
  ];
  for (const row of view.sessions) {
    assert.deepEqual(Object.keys(row).sort(), expectedKeys, "flat list row, no tree field");
  }

  const parentRow = view.sessions.find((row) => row.id === `cli-${parent}`);
  assert.ok(parentRow);
  assert.equal(parentRow.parentId, null);
  assert.deepEqual(parentRow.childIds, [`cli-${childOne}`, `cli-${childTwo}`].sort());
  for (const child of [childOne, childTwo]) {
    const row = view.sessions.find((candidate) => candidate.id === `cli-${child}`);
    assert.ok(row);
    assert.equal(row.parentId, `cli-${parent}`);
    assert.deepEqual(row.childIds, []);
  }

  // The card's pass is a no-op without sessionState: same list payload.
  const reference = buildViewData(normalizeScan({ ...result, sessionState: undefined }), {
    generatedAt: "2026-12-03T00:00:00.000Z",
  });
  assert.deepEqual(view.sessions, reference.sessions);
});