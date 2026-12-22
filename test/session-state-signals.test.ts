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
  type RawSessionStateEvent,
} from "../src/adapter/index.ts";
import {
  buildViewData,
  normalizeScan,
  sanitizeExportPayload,
  type NormalizedScan,
} from "../src/core/index.ts";
import {
  createRequestHandler,
  SESSION_COOKIE_NAME,
  signSessionToken,
} from "../src/server/routes.ts";

/**
 * Card 019 Phase 3 — CLI-native subagent invocations, native ring limit and
 * persisted `session.title_changed` title (SC3 / SC3b).
 *
 * Synthetic `session-state-v1` fixtures only (DR-10/DR-12); no live storage.
 */

const FIXTURES_ROOT = fileURLToPath(new URL("./fixtures/", import.meta.url));
const SUBAGENTS_ID = "2a2a2a2a-3333-4444-8555-666666666666";
const USAGE_RECORD_ID = "3b3b3b3b-4444-4555-8666-777777777777";
const FIXED_GENERATED_AT = "2026-12-21T00:00:00.000Z";

let tempRoot = "";
let treeRoot = "";
let homeRoot = "";
let scan: AdapterScanResult | undefined;
let normalized: NormalizedScan | undefined;

async function buildStoreFixture(absolutePath: string): Promise<void> {
  await mkdir(dirname(absolutePath), { recursive: true });
  const db = new DatabaseSync(absolutePath);
  try {
    db.exec(
      await readFile(
        join(FIXTURES_ROOT, "copilot-cli-session-store-subagents-v10.sql"),
        "utf8",
      ),
    );
  } finally {
    db.close();
  }
}

before(async () => {
  tempRoot = await mkdtemp(join(tmpdir(), "vscode-copilot-session-state-signals-"));
  treeRoot = join(tempRoot, "appdata", "Code", "User");
  homeRoot = join(tempRoot, "home");
  await mkdir(treeRoot, { recursive: true });

  const targets: ReadonlyArray<{ fixture: string; target: string }> = [
    {
      fixture: `session-state-signals-v1/${SUBAGENTS_ID}/subagents-events.jsonl`,
      target: `.copilot/session-state/${SUBAGENTS_ID}/events.jsonl`,
    },
    {
      fixture: `session-state-signals-v1/${USAGE_RECORD_ID}/usage-record-events.jsonl`,
      target: `.copilot/session-state/${USAGE_RECORD_ID}/events.jsonl`,
    },
  ];
  for (const entry of targets) {
    const destination = join(homeRoot, ...entry.target.split("/"));
    await mkdir(dirname(destination), { recursive: true });
    await copyFile(join(FIXTURES_ROOT, ...entry.fixture.split("/")), destination);
  }
  await buildStoreFixture(join(homeRoot, ".copilot", "session-store.db"));

  scan = await scanVsCodeStorage({ root: treeRoot, copilotHome: homeRoot });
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

function rawSession(sessionId: string, customTitle?: string): RawSession {
  return {
    workspaceHash: "44444444444444444444444444444444",
    relativePath: `workspaceStorage/4444/chatSessions/${sessionId}.json`,
    sizeBytes: 1,
    source: "class-a",
    sessionId,
    ...(customTitle === undefined ? {} : { customTitle }),
  };
}

function handBuiltScan(
  sessionId: string,
  events: RawSessionStateEvent[],
  customTitle?: string,
): AdapterScanResult {
  return {
    sessions: [rawSession(sessionId, customTitle)],
    requests: [] as RawRequestRow[],
    diagnostics: [],
    stats: { filesScanned: 1, jsonlLines: 0, skipped: 0 },
    sessionState: [
      {
        sessionId,
        relativePath: `.copilot/session-state/${sessionId}`,
        workspacePresent: false,
        eventsPresent: true,
        eventCount: events.length,
        events,
      },
    ],
  };
}

/* --------------------------------------------------------- adapter seam */

test("card 019 P3: adapter extracts subagent events, usage_info limit and title_changed", () => {
  const state = getScan().sessionState?.find((item) => item.sessionId === SUBAGENTS_ID);
  assert.ok(state, "subagents fixture session-state directory must be walked");
  assert.equal(state.contextTokenLimit, 200000, "first finite usage_info.tokenLimit wins");
  assert.equal(state.eventCount, 9);

  const started = state.events.find((event) => event.type === "subagent.started");
  assert.equal(started?.subagent?.toolCallId, "synthetic-sub-tool-1");
  assert.equal(started?.subagent?.agentName, "explore");
  assert.equal(started?.subagent?.agentDisplayName, "Synthetic Explorer");
  assert.equal(started?.subagent?.model, "synthetic-model-cli");
  assert.equal(started?.subagent?.parentToolCallId, "synthetic-parent-tool-1");
  assert.equal(started?.subagent?.agentType, "explore");
  assert.equal(started?.subagent?.executionMode, "background");
  // DR-2: agentDescription is never copied into a typed carrier.
  assert.equal(started?.subagent !== undefined && "agentDescription" in started.subagent, false);

  const completed = state.events.find((event) => event.type === "subagent.completed");
  assert.equal(completed?.subagent?.totalTokens, 4321);
  assert.equal(completed?.subagent?.totalToolCalls, 3);
  assert.equal(completed?.subagent?.durationMs, 1500);

  const failed = state.events.find((event) => event.type === "subagent.failed");
  assert.equal(failed?.subagent?.agentName, "synthetic-failed-agent");
  assert.equal(failed?.subagent?.agentDisplayName, undefined);
  assert.equal(failed?.subagent?.totalTokens, 12);

  const usageInfo = state.events.find((event) => event.type === "session.usage_info");
  assert.deepEqual(usageInfo?.usageInfo, {
    currentTokens: 1500,
    tokenLimit: 200000,
    messagesLength: 9,
  });

  const usageRecord = state.events.find((event) => event.type === "session.usage_record");
  assert.equal(usageRecord?.usageRecord?.usage?.maxPromptTokens, 180000);

  const titleChanged = state.events.find((event) => event.type === "session.title_changed");
  assert.equal(titleChanged?.titleChanged?.title, "Synthetic subagents title");

  const second = getScan().sessionState?.find((item) => item.sessionId === USAGE_RECORD_ID);
  assert.ok(second);
  assert.equal(second.contextTokenLimit, 180000, "first usage_record fallback limit wins");
  assert.equal(second.events.some((event) => event.type === "session.usage_info"), false);
  assert.deepEqual(getScan().diagnostics, []);
});

/* ------------------------------------------------------------ core seam */

test("card 019 P3: core projects deterministic invocation rows and contextTokenLimit", () => {
  const session = getNormalized().sessions.find(
    (candidate) => candidate.id === `cli-${SUBAGENTS_ID}`,
  );
  assert.ok(session);
  assert.equal(session.contextTokenLimit, 200000);
  assert.equal(session.title, "Synthetic subagents title");
  assert.equal(session.subagentInvocationCount, 3);
  assert.equal(session.subagentInvocationsTruncated, false);
  assert.deepEqual(
    session.subagentInvocations?.map((row) => row.status),
    ["started", "completed", "failed"],
  );
  assert.deepEqual(session.subagentInvocations?.[0], {
    id: "e0000000-0000-4000-8000-000000000002",
    name: "explore",
    displayName: "Synthetic Explorer",
    status: "started",
    totalTokens: null,
    totalToolCalls: null,
    durationMs: null,
    parentToolCallId: "synthetic-parent-tool-1",
    agentId: "synthetic-cli-agent",
  });
  assert.equal(session.subagentInvocations?.[1]?.totalTokens, 4321);
  assert.equal(session.subagentInvocations?.[1]?.totalToolCalls, 3);
  assert.equal(session.subagentInvocations?.[1]?.durationMs, 1500);
  assert.equal(session.subagentInvocations?.[1]?.agentId, "synthetic-cli-agent");
  assert.equal(session.subagentInvocations?.[2]?.name, "synthetic-failed-agent");
  assert.equal(session.subagentInvocations?.[2]?.displayName, null);
  assert.match(session.subagentInvocations?.[2]?.parentToolCallId ?? "", /^tool-[0-9a-f]{8}$/);
  assert.equal(session.subagentInvocations?.[2]?.agentId, "synthetic-cli-agent");
  // Card 022 P1: the synthetic usage row's agent_id lands on requests[].agentId
  // through the same DR-3 rule, so the modal filter join is observable.
  assert.deepEqual(session.agentIds, ["synthetic-cli-agent"]);

  const second = getNormalized().sessions.find(
    (candidate) => candidate.id === `cli-${USAGE_RECORD_ID}`,
  );
  assert.ok(second);
  assert.equal(second.contextTokenLimit, 180000);
  assert.equal(second.subagentInvocations, undefined);
  assert.equal(second.subagentInvocationCount, undefined);
  assert.equal(second.subagentInvocationsTruncated, undefined);
});

test("card 019 P3: subagent rows cap at 64 with count and truncation marker", () => {
  const id = "4c4c4c4c-5555-4666-8777-888888888888";
  const events: RawSessionStateEvent[] = Array.from({ length: 70 }, (_, index) => ({
    id: `cap-event-${String(index + 1).padStart(2, "0")}`,
    type: "subagent.started",
    subagent: { agentName: `agent-${index}` },
  }));
  const result = normalizeScan(handBuiltScan(id, events));
  const session = result.sessions[0];
  assert.ok(session);
  assert.equal(session.subagentInvocations?.length, 64);
  assert.equal(session.subagentInvocationCount, 70);
  assert.equal(session.subagentInvocationsTruncated, true);
});

test("card 022 P1: missing envelope agentId falls back to a same-toolCallId sibling", () => {
  const id = "8f8f8f8f-1111-4222-8333-444444444444";
  const events: RawSessionStateEvent[] = [
    {
      id: "sibling-started",
      type: "subagent.started",
      subagent: { toolCallId: "synthetic-shared-tool", agentName: "explore" },
    },
    {
      id: "sibling-completed",
      type: "subagent.completed",
      agentId: "synthetic-sibling-agent",
      subagent: { toolCallId: "synthetic-shared-tool", agentName: "explore", totalTokens: 10 },
    },
  ];
  const session = normalizeScan(handBuiltScan(id, events)).sessions[0];
  assert.ok(session);
  assert.equal(session.subagentInvocations?.length, 2);
  assert.equal(session.subagentInvocations?.[0]?.agentId, "synthetic-sibling-agent");
  assert.equal(session.subagentInvocations?.[1]?.agentId, "synthetic-sibling-agent");
});

test("card 022 P1: sibling disagreement resolves to the first agentId in event order", () => {
  const id = "9a9a9a9a-2222-4333-8444-555555555555";
  const events: RawSessionStateEvent[] = [
    {
      id: "disagree-started",
      type: "subagent.started",
      agentId: "first-synthetic-agent",
      subagent: { toolCallId: "synthetic-disagree-tool" },
    },
    {
      id: "disagree-completed",
      type: "subagent.completed",
      agentId: "second-synthetic-agent",
      subagent: { toolCallId: "synthetic-disagree-tool" },
    },
  ];
  const session = normalizeScan(handBuiltScan(id, events)).sessions[0];
  assert.equal(session?.subagentInvocations?.[0]?.agentId, "first-synthetic-agent");
  assert.equal(session?.subagentInvocations?.[1]?.agentId, "second-synthetic-agent");
  // A third event without an agentId shares the toolCallId: the stable first
  // sibling value wins.
  const withLate: RawSessionStateEvent[] = [
    ...events,
    {
      id: "disagree-failed",
      type: "subagent.failed",
      subagent: { toolCallId: "synthetic-disagree-tool" },
    },
  ];
  const late = normalizeScan(handBuiltScan(id, withLate)).sessions[0];
  assert.equal(late?.subagentInvocations?.[2]?.agentId, "first-synthetic-agent");
});

test("card 022 P1: events without a resolvable agentId omit the field (never null)", () => {
  const id = "abababab-3333-4444-8555-666666666666";
  const events: RawSessionStateEvent[] = [
    {
      id: "lonely-started",
      type: "subagent.started",
      subagent: { toolCallId: "synthetic-lonely-tool", agentName: "explore" },
    },
    {
      id: "lonely-failed",
      type: "subagent.failed",
      subagent: { toolCallId: "synthetic-other-tool" },
    },
  ];
  const session = normalizeScan(handBuiltScan(id, events)).sessions[0];
  assert.ok(session);
  for (const row of session.subagentInvocations ?? []) {
    assert.equal(Object.hasOwn(row, "agentId"), false, "absent stays absent, never null");
  }
  const view = buildViewData(normalizeScan(handBuiltScan(id, events)), {
    generatedAt: FIXED_GENERATED_AT,
  });
  const redacted = view.sessions[0]?.subagentInvocations ?? [];
  for (const row of redacted) {
    assert.equal(Object.hasOwn(row, "agentId"), false, "redacted mirror keeps absence");
  }
});

test("card 022 P1: agentId (with sibling fallback) is byte-identical across rescans", () => {
  const id = "cdcdcdcd-4444-4555-8666-777777777777";
  const events: RawSessionStateEvent[] = [
    {
      id: "det-started",
      type: "subagent.started",
      subagent: { toolCallId: "synthetic-det-tool" },
    },
    {
      id: "det-completed",
      type: "subagent.completed",
      agentId: "synthetic-det-agent",
      subagent: { toolCallId: "synthetic-det-tool" },
    },
  ];
  const hand = handBuiltScan(id, events);
  const first = JSON.stringify(normalizeScan(hand).sessions);
  const second = JSON.stringify(normalizeScan(hand).sessions);
  assert.equal(first, second);
  assert.ok(first.includes('"agentId":"synthetic-det-agent"'));
});

test("card 019 P3: persisted title_changed fills only a missing title", () => {
  const id = "5d5d5d5d-6666-4777-8888-999999999999";
  const events: RawSessionStateEvent[] = [
    { id: "title-event-1", type: "session.title_changed", titleChanged: { title: "Late title" } },
  ];
  const withExisting = normalizeScan(handBuiltScan(id, events, "Existing class-a title"));
  assert.equal(withExisting.sessions[0]?.title, "Existing class-a title");

  const withoutExisting = normalizeScan(handBuiltScan(id, events));
  assert.equal(withoutExisting.sessions[0]?.title, "Late title");
});

test("card 019 P3: chat sessions carry neither CLI field (absent-equivalent)", () => {
  const id = "6e6e6e6e-7777-4888-8999-aaaaaaaaaaaa";
  const chatOnly = normalizeScan({
    sessions: [rawSession(id, "Chat session")],
    requests: [],
    diagnostics: [],
    stats: { filesScanned: 1, jsonlLines: 0, skipped: 0 },
  });
  const view = buildViewData(chatOnly, { generatedAt: FIXED_GENERATED_AT });
  const session = view.sessions[0];
  assert.ok(session);
  assert.equal(Object.hasOwn(session, "subagentInvocations"), false);
  assert.equal(Object.hasOwn(session, "subagentInvocationCount"), false);
  assert.equal(Object.hasOwn(session, "subagentInvocationsTruncated"), false);
  assert.equal(Object.hasOwn(session, "contextTokenLimit"), false);
});

/* ------------------------------------------------------ redaction / API seam */

test("card 019 P3: gate-off detail payload carries CLI fields and never agentDescription", async () => {
  const view = buildViewData(getNormalized(), { generatedAt: FIXED_GENERATED_AT });
  const sanitized = sanitizeExportPayload(view);
  const redactedSerialized = JSON.stringify(sanitized);
  assert.equal(redactedSerialized.includes("<synthetic subagent description decoy>"), false);
  const redactedSession = sanitized.sessions.find(
    (candidate) => candidate.id === `cli-${SUBAGENTS_ID}`,
  );
  assert.equal(redactedSession?.subagentInvocations?.[0]?.displayName, "Synthetic Explorer");
  assert.equal(redactedSession?.subagentInvocations?.[0]?.name, "explore");
  assert.equal(redactedSession?.subagentInvocations?.[0]?.agentId, "synthetic-cli-agent");
  assert.deepEqual(redactedSession?.agentIds, ["synthetic-cli-agent"]);
  assert.deepEqual(
    sanitized.requests
      .filter((candidate) => candidate.sessionId === `cli-${SUBAGENTS_ID}`)
      .map((candidate) => candidate.agentId),
    ["synthetic-cli-agent"],
    "request.agentId equals the invocation's agentId for the filter join",
  );

  const token = "card-019-p3-gate-off-token";
  const handler = createRequestHandler({
    token,
    sessionSignature: signSessionToken(token),
    uiDir: join(tmpdir(), "vscode-copilot-019-p3-ui-does-not-exist"),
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
      new URL(`/api/sessions/cli-${SUBAGENTS_ID}`, `http://127.0.0.1:${address.port}`),
      { headers: { cookie: `${SESSION_COOKIE_NAME}=${signSessionToken(token)}` } },
    );
    assert.equal(response.status, 200);
    const text = await response.text();
    assert.equal(text.includes("<synthetic subagent description decoy>"), false);
    const body = JSON.parse(text) as {
      session: {
        title: string;
        contextTokenLimit?: number;
        subagentInvocations?: Array<Record<string, unknown>>;
        subagentInvocationCount?: number;
        subagentInvocationsTruncated?: boolean;
      };
    };
    assert.equal(body.session.title, "Synthetic subagents title");
    assert.equal(body.session.contextTokenLimit, 200000);
    assert.equal(body.session.subagentInvocationCount, 3);
    assert.equal(body.session.subagentInvocationsTruncated, false);
    assert.deepEqual(
      body.session.subagentInvocations?.map((row) => row.status),
      ["started", "completed", "failed"],
    );
    assert.equal(
      body.session.subagentInvocations?.[0]?.displayName,
      "Synthetic Explorer",
      "short-label posture is preserved through the export sanitizer",
    );
    assert.equal(
      body.session.subagentInvocations?.[0]?.agentId,
      "synthetic-cli-agent",
      "card 022 P1: agentId rides the detail payload",
    );
  } finally {
    await new Promise<void>((resolve) => server.close(() => resolve()));
  }
});

/* ------------------------------------------------------------ determinism */

test("card 019 P3: two scans of the fixture tree are byte-identical", async () => {
  const first = await scanVsCodeStorage({ root: treeRoot, copilotHome: homeRoot });
  const second = await scanVsCodeStorage({ root: treeRoot, copilotHome: homeRoot });
  assert.equal(JSON.stringify(first), JSON.stringify(second));
  const firstView = buildViewData(normalizeScan(first), {
    generatedAt: FIXED_GENERATED_AT,
  });
  const secondView = buildViewData(normalizeScan(second), {
    generatedAt: FIXED_GENERATED_AT,
  });
  assert.equal(JSON.stringify(firstView), JSON.stringify(secondView));
  const session = firstView.sessions.find(
    (candidate) => candidate.id === `cli-${SUBAGENTS_ID}`,
  );
  assert.equal(session?.subagentInvocationCount, 3);
});

/* ------------------------------------------- card 019 Phase 6 — CLI split */

const SPLIT_ID = "7c7c7c7c-1111-4222-8333-444444444444";
const NO_SPLIT_ID = "9f9f9f9f-2222-4333-8444-555555555555";
const SPLIT_FIXTURE = "session-state-context-split-v1";

async function loadSplitFixture(): Promise<{
  splitRoot: string;
  splitHome: string;
  tempRoot: string;
  scan: AdapterScanResult;
}> {
  const splitTempRoot = await mkdtemp(join(tmpdir(), "vscode-copilot-context-split-"));
  const splitRoot = join(splitTempRoot, "user");
  const splitHome = join(splitTempRoot, "home");
  await mkdir(splitRoot, { recursive: true });
  for (const id of [SPLIT_ID, NO_SPLIT_ID]) {
    const destination = join(splitHome, ".copilot", "session-state", id);
    await mkdir(destination, { recursive: true });
    for (const file of ["events.jsonl", "workspace.yaml"]) {
      await copyFile(
        join(FIXTURES_ROOT, SPLIT_FIXTURE, id, file),
        join(destination, file),
      );
    }
  }
  const dbPath = join(splitHome, ".copilot", "session-store.db");
  await mkdir(dirname(dbPath), { recursive: true });
  const db = new DatabaseSync(dbPath);
  try {
    db.exec(
      await readFile(
        join(FIXTURES_ROOT, "copilot-cli-session-store-context-split-v10.sql"),
        "utf8",
      ),
    );
  } finally {
    db.close();
  }
  const splitScan = await scanVsCodeStorage({ root: splitRoot, copilotHome: splitHome });
  return { splitRoot, splitHome, tempRoot: splitTempRoot, scan: splitScan };
}

test("card 019 P6: adapter extracts last shutdown snapshot and finite compaction fields", async () => {
  const fixture = await loadSplitFixture();
  try {
    assert.deepEqual(fixture.scan.diagnostics, []);
    const state = fixture.scan.sessionState?.find((item) => item.sessionId === SPLIT_ID);
    assert.ok(state);
    assert.equal(state.eventCount, 6);
    const events = state.events;
    const shutdownOld = events.find(
      (event) => event.type === "session.shutdown" && event.id === "e0000000-0000-4000-8000-000000000002",
    );
    assert.deepEqual(shutdownOld?.shutdown, {
      currentTokens: 1000,
      systemTokens: 100,
      conversationTokens: 800,
      toolDefinitionsTokens: 100,
    });
    assert.equal(
      shutdownOld?.shutdown !== undefined && "content" in shutdownOld.shutdown,
      false,
    );
    assert.equal(shutdownOld?.data?.content, "<synthetic shutdown body decoy>");

    const shutdownLast = events.find(
      (event) => event.type === "session.shutdown" && event.id === "e0000000-0000-4000-8000-000000000006",
    );
    assert.deepEqual(shutdownLast?.shutdown, {
      currentTokens: 1250,
      systemTokens: 200,
      conversationTokens: 950,
    });
    assert.equal(
      Object.hasOwn(shutdownLast?.shutdown ?? {}, "toolDefinitionsTokens"),
      false,
      "the non-finite toolDefinitionsTokens value is ignored per field",
    );

    const compactionStart = events.find((event) => event.type === "session.compaction_start");
    assert.deepEqual(compactionStart?.compaction, {
      systemTokens: 200,
      conversationTokens: 900,
      toolDefinitionsTokens: 100,
      currentTokens: 1200,
      tokenLimit: 200000,
      targetPromptTokenLimit: 180000,
    });
    assert.equal(
      Object.hasOwn(compactionStart?.compaction ?? {}, "preCompactionTokens"),
      false,
      "compaction_start does not extract complete-only fields",
    );

    const completeness = events.filter((event) => event.type === "session.compaction_complete");
    assert.equal(completeness.length, 2);
    assert.deepEqual(completeness[0]?.compaction, {
      systemTokens: 200,
      conversationTokens: 400,
      toolDefinitionsTokens: 100,
      currentTokens: 700,
      tokenLimit: 200000,
      targetPromptTokenLimit: 180000,
      preCompactionTokens: 1200,
      postCompactionTokens: 700,
      tokensRemoved: 500,
    });
    assert.deepEqual(completeness[1]?.compaction, {
      systemTokens: 200,
      conversationTokens: 500,
      toolDefinitionsTokens: 100,
      currentTokens: 800,
      tokenLimit: 200000,
      targetPromptTokenLimit: 180000,
      postCompactionTokens: 800,
      tokensRemoved: 300,
    });
    assert.equal(
      Object.hasOwn(completeness[1]?.compaction ?? {}, "preCompactionTokens"),
      false,
      "the non-finite preCompactionTokens value is ignored per field",
    );

    const noSplit = fixture.scan.sessionState?.find((item) => item.sessionId === NO_SPLIT_ID);
    assert.ok(noSplit);
    assert.equal(noSplit.events[0]?.type, "session.start");
    assert.equal(noSplit.events.some((event) => event.shutdown !== undefined), false);
    assert.equal(noSplit.events.some((event) => event.compaction !== undefined), false);
  } finally {
    await rm(fixture.tempRoot, { recursive: true, force: true });
  }
});

test("card 019 P6: core materializes last-wins split, complete count, redaction passthrough and omission", async () => {
  const fixture = await loadSplitFixture();
  try {
    const normalized = normalizeScan(fixture.scan);
    const main = normalized.sessions.find((session) => session.id === `cli-${SPLIT_ID}`);
    assert.ok(main);
    assert.deepEqual(main.contextSplit, {
      systemTokens: 200,
      conversationTokens: 950,
      toolDefinitionsTokens: null,
    });
    assert.equal(main.compactionCount, 2, "counts compaction_complete only");
    const noSplit = normalized.sessions.find((session) => session.id === `cli-${NO_SPLIT_ID}`);
    assert.ok(noSplit);
    assert.equal(noSplit.contextSplit, undefined);
    assert.equal(noSplit.compactionCount, undefined);

    // Non-finite values are null per field; compaction_start never counts.
    const handId = "8e8e8e8e-3333-4444-8555-666666666666";
    const hand = normalizeScan(
      handBuiltScan(handId, [
        {
          id: "hand-shutdown",
          type: "session.shutdown",
          shutdown: {
            systemTokens: 10,
            conversationTokens: Number.POSITIVE_INFINITY,
            toolDefinitionsTokens: 20,
          },
        },
        { id: "hand-start", type: "session.compaction_start", compaction: { tokensRemoved: 1 } },
        { id: "hand-complete-1", type: "session.compaction_complete", compaction: {} },
        { id: "hand-complete-2", type: "session.compaction_complete", compaction: {} },
      ]),
    );
    const handSession = hand.sessions[0];
    assert.ok(handSession);
    assert.deepEqual(handSession.contextSplit, {
      systemTokens: 10,
      conversationTokens: null,
      toolDefinitionsTokens: 20,
    });
    assert.equal(handSession.compactionCount, 2);

    const view = buildViewData(normalized, { generatedAt: FIXED_GENERATED_AT });
    const redacted = view.sessions.find((session) => session.id === `cli-${SPLIT_ID}`);
    assert.deepEqual(redacted?.contextSplit, main.contextSplit);
    assert.equal(redacted?.compactionCount, 2);
    const redactedNoSplit = view.sessions.find((session) => session.id === `cli-${NO_SPLIT_ID}`);
    assert.equal(Object.hasOwn(redactedNoSplit ?? {}, "contextSplit"), false);
    assert.equal(Object.hasOwn(redactedNoSplit ?? {}, "compactionCount"), false);

    const sanitized = sanitizeExportPayload(view);
    const sanitizedMain = sanitized.sessions.find((session) => session.id === `cli-${SPLIT_ID}`);
    assert.deepEqual(sanitizedMain?.contextSplit, main.contextSplit);
    assert.equal(sanitizedMain?.compactionCount, 2);

    // Chat sessions omit both fields entirely (absent-equivalent).
    const chatId = "6e6e6e6e-7777-4888-8999-aaaaaaaaaaaa";
    const chat = buildViewData(
      normalizeScan({
        sessions: [rawSession(chatId, "Chat session")],
        requests: [],
        diagnostics: [],
        stats: { filesScanned: 1, jsonlLines: 0, skipped: 0 },
      }),
      { generatedAt: FIXED_GENERATED_AT },
    );
    const chatSession = chat.sessions[0];
    assert.equal(Object.hasOwn(chatSession ?? {}, "contextSplit"), false);
    assert.equal(Object.hasOwn(chatSession ?? {}, "compactionCount"), false);

    // Gate-off detail payload carries the fields when present and omits them otherwise.
    const token = "card-019-p6-gate-off-token";
    const handler = createRequestHandler({
      token,
      sessionSignature: signSessionToken(token),
      uiDir: join(tmpdir(), "vscode-copilot-019-p6-ui-does-not-exist"),
      normalized,
    });
    const server = createHttpServer(handler);
    await new Promise<void>((resolve, reject) => {
      server.once("error", reject);
      server.listen(0, "127.0.0.1", () => resolve());
    });
    try {
      const address = server.address();
      assert.ok(typeof address === "object" && address !== null);
      const base = `http://127.0.0.1:${address.port}`;
      const headers = { cookie: `${SESSION_COOKIE_NAME}=${signSessionToken(token)}` };
      const mainResponse = await fetch(
        new URL(`/api/sessions/cli-${SPLIT_ID}`, base),
        { headers },
      );
      assert.equal(mainResponse.status, 200);
      const mainBody = (await mainResponse.json()) as {
        session: {
          contextSplit?: Record<string, number | null>;
          compactionCount?: number;
        };
      };
      assert.deepEqual(mainBody.session.contextSplit, main.contextSplit);
      assert.equal(mainBody.session.compactionCount, 2);
      const absentResponse = await fetch(
        new URL(`/api/sessions/cli-${NO_SPLIT_ID}`, base),
        { headers },
      );
      assert.equal(absentResponse.status, 200);
      const absentBody = (await absentResponse.json()) as {
        session: Record<string, unknown>;
      };
      assert.equal(Object.hasOwn(absentBody.session, "contextSplit"), false);
      assert.equal(Object.hasOwn(absentBody.session, "compactionCount"), false);
    } finally {
      await new Promise<void>((resolve) => server.close(() => resolve()));
    }
  } finally {
    await rm(fixture.tempRoot, { recursive: true, force: true });
  }
});

test("card 019 P6: two scans of the context-split fixture tree are byte-identical", async () => {
  const fixture = await loadSplitFixture();
  try {
    const first = await scanVsCodeStorage({
      root: fixture.splitRoot,
      copilotHome: fixture.splitHome,
    });
    const second = await scanVsCodeStorage({
      root: fixture.splitRoot,
      copilotHome: fixture.splitHome,
    });
    assert.equal(JSON.stringify(first), JSON.stringify(second));
    const firstView = buildViewData(normalizeScan(first), {
      generatedAt: FIXED_GENERATED_AT,
    });
    const secondView = buildViewData(normalizeScan(second), {
      generatedAt: FIXED_GENERATED_AT,
    });
    assert.equal(JSON.stringify(firstView), JSON.stringify(secondView));
    const session = firstView.sessions.find(
      (candidate) => candidate.id === `cli-${SPLIT_ID}`,
    );
    assert.deepEqual(session?.contextSplit, {
      systemTokens: 200,
      conversationTokens: 950,
      toolDefinitionsTokens: null,
    });
    assert.equal(session?.compactionCount, 2);
  } finally {
    await rm(fixture.tempRoot, { recursive: true, force: true });
  }
});
