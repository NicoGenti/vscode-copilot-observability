import assert from "node:assert/strict";
import { mkdir, mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { after, before, test } from "node:test";
import { fileURLToPath } from "node:url";

import {
  scanVsCodeStorage,
  type AdapterScanResult,
  type RawStoreSession,
} from "../src/adapter/index.ts";
import { normalizeScan } from "../src/core/index.ts";

/**
 * Card 014 Phase 1 adapter verification: join copilot-cli usage to the owning
 * agent-host session through `chats_v2.provider_data.sdkSessionId`.
 *
 * Every case runs on synthetic temp DBs built from committed SQL seeds
 * (DR-10/DR-12); live storage is never opened. The ids are synthetic uuids.
 */

const FIXTURES_ROOT = fileURLToPath(new URL("./fixtures/", import.meta.url));

const SESSION_A = "a1a1a1a1-0000-4000-8000-000000000001";
const SDK_A = "b2b2b2b2-0000-4000-8000-000000000002";
const SESSION_B = "c3c3c3c3-0000-4000-8000-000000000003";
const SESSION_C1 = "d4d4d4d4-0000-4000-8000-000000000004";
const SESSION_C2 = "e5e5e5e5-0000-4000-8000-000000000005";
const SESSION_C3 = "f6f6f6f6-0000-4000-8000-000000000006";
const SESSION_P = "17171717-0000-4000-8000-000000000007";
const SESSION_Q = "28282828-0000-4000-8000-000000000008";

const DR3_ID = /^[A-Za-z0-9._-]{1,128}$/u;

let tempRoot = "";
let root = "";
let home = "";
let scan: AdapterScanResult | undefined;

function getScan(): AdapterScanResult {
  assert.ok(scan, "the before hook must run a scan first");
  return scan;
}

before(async () => {
  tempRoot = await mkdtemp(join(tmpdir(), "vscode-copilot-sdk-join-"));
  ({ root, home } = await buildJoinTree(tempRoot));
  scan = await scanVsCodeStorage({ root, copilotHome: home });
});

after(async () => {
  if (tempRoot.length === 0) return;
  await rm(tempRoot, { recursive: true, force: true });
});

interface JoinTree {
  root: string;
  home: string;
}

/**
 * Build one synthetic scan tree. `nullProviderData` reproduces the pre-fix
 * input surface on the same usage rows: the old adapter never read
 * `provider_data`, so nulling it is byte-equivalent to the uuid-based join.
 */
async function buildJoinTree(
  base: string,
  options: { nullProviderData?: boolean } = {},
): Promise<JoinTree> {
  const treeRoot = join(base, "user");
  const treeHome = join(base, "home");
  const agentHostPath = join(treeRoot, "globalStorage", "agent-host.db");
  await buildSqliteFixture(agentHostPath, "agent-host-sdk-session-join.sql");
  await buildSqliteFixture(
    join(treeHome, ".copilot", "session-store.db"),
    "copilot-cli-sdk-session-join-v10.sql",
  );
  if (options.nullProviderData === true) {
    const db = new DatabaseSync(agentHostPath);
    try {
      db.exec("UPDATE chats_v2 SET provider_data = NULL");
    } finally {
      db.close();
    }
  }
  return { root: treeRoot, home: treeHome };
}

async function buildSqliteFixture(absolutePath: string, script: string): Promise<void> {
  await mkdir(dirname(absolutePath), { recursive: true });
  const db = new DatabaseSync(absolutePath);
  try {
    db.exec(await readFile(join(FIXTURES_ROOT, script), "utf8"));
  } finally {
    db.close();
  }
}

function requestIdsFor(result: AdapterScanResult, sessionId: string): string[] {
  return result.requests
    .filter((request) => request.sessionId === sessionId)
    .map((request) => request.requestId ?? "")
    .sort();
}

test("Fixture A: usage under the default chat sdkSessionId re-keys to the agent-host session", () => {
  const result = getScan();
  assert.ok(result.stores);

  const requests = result.requests.filter(
    (request) => request.sessionId === `cli-${SESSION_A}`,
  );
  assert.equal(requests.length, 3, "all CLI usage rows land on cli-<session uuid>");
  assert.equal(
    result.requests.some((request) => request.sessionId === `cli-${SDK_A}`),
    false,
    "zero requests under cli-<sdkSessionId>",
  );

  // Link surface unchanged: raw usage rows keep their store session_id.
  assert.equal(
    result.stores.usageEvents.filter((usage) => usage.sessionId === SDK_A).length,
    3,
  );

  const agentHostSession = result.stores.sessions.find(
    (session) =>
      session.store === "agent-host" && session.sessionId === `copilotcli:/${SESSION_A}`,
  );
  assert.equal(agentHostSession?.sdkSessionId, SDK_A, "mapping exposed on the raw session");

  const aChats = result.stores.chatLinks.filter(
    (chat) => chat.ownerSessionUri === `copilotcli:/${SESSION_A}`,
  );
  assert.equal(aChats.length, 3, "one default chat + two sub-agent chats");
  assert.equal(
    aChats.filter((chat) => chat.parentChat === "chat://aaaa/default").length,
    2,
    "sub-agent parent links stay intact",
  );

  // Phase 2: the CLI `sessions` row under the sdkSessionId folds into the
  // agent-host session, so exactly one `cli-<session uuid>` session exists.
  const normalized = normalizeScan(result);
  const byId = new Map(normalized.sessions.map((session) => [session.id, session]));
  const merged = byId.get(`cli-${SESSION_A}`);
  assert.ok(merged, "the agent-host session is the single owner");
  assert.equal(merged.requestCount, 3);
  assert.equal(merged.projectPath, "C:/work/synthetic-join-a");
  assert.equal(
    byId.has(`cli-${SDK_A}`),
    false,
    "no split cli-<sdkSessionId> session survives the dedupe",
  );
  assert.equal(
    normalized.requests.filter((request) => request.sessionId === `cli-${SDK_A}`).length,
    0,
    "every re-keyed usage row follows the merged session",
  );
  assert.equal(
    normalized.diagnostics.some((diagnostic) => diagnostic.code === "orphan-usage"),
    false,
    "no orphan-usage while the parent session exists",
  );
  // The collapse is a count-only structural notice, not an error.
  assert.equal(
    normalized.diagnostics.filter((diagnostic) => diagnostic.code === "store-session-deduped")
      .length,
    1,
  );
  // Child links stay on their raw surface and add no graph diagnostics.
  assert.equal(
    normalized.diagnostics.some(
      (diagnostic) =>
        diagnostic.code === "parent-cycle" ||
        diagnostic.code === "unresolved-child-session",
    ),
    false,
  );
});

test("Fixture A: two scans yield byte-identical, DR-3-conformant request ids", async () => {
  const first = getScan();
  const second = await scanVsCodeStorage({ root, copilotHome: home });

  const firstIds = requestIdsFor(first, `cli-${SESSION_A}`);
  assert.equal(firstIds.length, 3);
  assert.deepEqual(requestIdsFor(second, `cli-${SESSION_A}`), firstIds);
  assert.equal(new Set(firstIds).size, 3, "re-keyed usage never duplicates a request");
  for (const id of firstIds) assert.match(id, DR3_ID);
});

test("Fixture B: coincident sdkSessionId keeps pre-fix request rows byte-identical", async () => {
  const current = getScan();
  const fallbackBase = await mkdtemp(join(tmpdir(), "vscode-copilot-sdk-join-fallback-"));
  try {
    const fallbackTree = await buildJoinTree(fallbackBase, { nullProviderData: true });
    const fallback = await scanVsCodeStorage({
      root: fallbackTree.root,
      copilotHome: fallbackTree.home,
    });
    const pick = (result: AdapterScanResult) =>
      result.requests
        .filter((request) => request.sessionId === `cli-${SESSION_B}`)
        .sort((left, right) =>
          (left.requestId ?? "").localeCompare(right.requestId ?? ""),
        );

    const currentRows = pick(current);
    assert.equal(currentRows.length, 2);
    assert.deepEqual(
      currentRows,
      pick(fallback),
      "request rows and ids must match the uuid-based pre-fix behavior",
    );
    for (const id of requestIdsFor(current, `cli-${SESSION_B}`)) assert.match(id, DR3_ID);

    // Coincident ids collapse through the same path as before: one session,
    // two requests, no duplicate.
    const normalized = normalizeScan(current);
    assert.equal(
      normalized.sessions.filter((session) => session.id === `cli-${SESSION_B}`).length,
      1,
    );
    assert.equal(
      normalized.requests.filter((request) => request.sessionId === `cli-${SESSION_B}`).length,
      2,
    );
  } finally {
    await rm(fallbackBase, { recursive: true, force: true });
  }
});

test("Fixture C: missing/malformed/empty provider_data falls back to the uuid join", () => {
  const result = getScan();
  assert.ok(result.stores);
  const cases: ReadonlyArray<readonly [string, string]> = [
    [SESSION_C1, "missing provider_data"],
    [SESSION_C2, "malformed JSON"],
    [SESSION_C3, "JSON without sdkSessionId"],
  ];

  for (const [sessionId, label] of cases) {
    assert.equal(
      result.requests.filter((request) => request.sessionId === `cli-${sessionId}`).length,
      1,
      label,
    );
    assert.equal(
      result.stores.usageEvents.filter((usage) => usage.sessionId === sessionId).length,
      1,
      label,
    );
    const session: RawStoreSession | undefined = result.stores.sessions.find(
      (candidate) =>
        candidate.store === "agent-host" &&
        candidate.sessionId === `copilotcli:/${sessionId}`,
    );
    assert.equal(session?.sdkSessionId, undefined, label);
  }

  // Tolerance is silent in the normal contract: no query/schema failure and no
  // provider-data diagnostic leaks the payload (DR-2/DR-11).
  assert.equal(
    result.diagnostics.some((diagnostic) => diagnostic.code === "sqlite-query-error"),
    false,
  );
  assert.equal(
    result.diagnostics.some((diagnostic) => diagnostic.code === "unexpected-schema-version"),
    false,
  );

  // The normalized fallback is the pre-fix uuid join: one session per C uuid,
  // one request on it, and no new orphan/link diagnostics.
  const normalized = normalizeScan(result);
  assert.equal(
    normalized.diagnostics.some((diagnostic) => diagnostic.code === "orphan-usage"),
    false,
  );
  assert.equal(
    normalized.diagnostics.some(
      (diagnostic) =>
        diagnostic.code === "parent-cycle" ||
        diagnostic.code === "unresolved-child-session",
    ),
    false,
  );
  for (const [sessionId] of cases) {
    assert.equal(
      normalized.sessions.filter((session) => session.id === `cli-${sessionId}`).length,
      1,
      sessionId,
    );
    assert.equal(
      normalized.requests.filter((request) => request.sessionId === `cli-${sessionId}`).length,
      1,
      sessionId,
    );
  }
});

/**
 * Core-only case: residual rows still in sdkSessionId form (a prefixed or bare
 * request id, a project mapping) resolve to the owning agent-host session, and
 * the child-link surfaces keep resolving after the merge (card 014 Phase 2).
 */
test("core: residual sdkSessionId rows merge, resolve and keep child links", () => {
  const result: AdapterScanResult = {
    sessions: [],
    requests: [
      {
        workspaceHash: "copilot-cli",
        relativePath: ".copilot/session-store.db",
        sizeBytes: 0,
        source: "store",
        sessionId: `cli-${SDK_A}`,
        requestId: "residual-prefixed",
        result: { metadata: { promptTokens: 10, outputTokens: 2 } },
      },
      {
        workspaceHash: "copilot-cli",
        relativePath: ".copilot/session-store.db",
        sizeBytes: 0,
        source: "store",
        sessionId: SDK_A,
        requestId: "residual-bare",
        result: { metadata: { promptTokens: 5, outputTokens: 1 } },
      },
    ],
    diagnostics: [],
    stats: { filesScanned: 0, jsonlLines: 0, skipped: 0 },
    stores: {
      sessions: [
        { store: "agent-host", sessionId: `copilotcli:/${SESSION_A}`, sdkSessionId: SDK_A },
        { store: "agent-host", sessionId: `copilotcli:/${SESSION_P}` },
        { store: "copilot-cli", sessionId: SDK_A, cwd: "C:/work/synthetic-residual" },
        { store: "copilot-cli", sessionId: SESSION_Q },
      ],
      usageEvents: [
        { store: "copilot-cli", sessionId: SDK_A, parentToolCallId: "call-unresolved" },
        { store: "copilot-cli", sessionId: SESSION_Q, parentToolCallId: SESSION_A },
      ],
      chatLinks: [
        {
          store: "agent-host",
          chatUri: "chat://residual/default",
          ownerSessionUri: `copilotcli:/${SESSION_A}`,
        },
        {
          store: "agent-host",
          chatUri: "chat://residual/child",
          ownerSessionUri: `copilotcli:/${SESSION_P}`,
          parentChat: "chat://residual/default",
        },
      ],
      agentHostProjectState: [],
      storesScanned: ["agent-host", "copilot-cli"],
      filteredProviderCounts: {},
    },
    projectMappings: [
      {
        source: "session-store",
        sessionId: SDK_A,
        projectPath: "C:/work/synthetic-residual",
      },
    ],
  };

  const normalized = normalizeScan(result);
  const byId = new Map(normalized.sessions.map((session) => [session.id, session]));
  const owner = byId.get(`cli-${SESSION_A}`);
  assert.ok(owner);
  assert.equal(byId.has(`cli-${SDK_A}`), false, "no split session");
  assert.equal(owner.requestCount, 2, "both residual request forms attach");
  assert.equal(owner.projectPath, "C:/work/synthetic-residual");
  assert.deepEqual(
    owner.childIds,
    [`cli-${SESSION_P}`, `cli-${SESSION_Q}`].sort(),
    "agent-host parent_chat and CLI parent_tool_call_id edges resolve",
  );
  assert.equal(byId.get(`cli-${SESSION_P}`)?.parentId, `cli-${SESSION_A}`);
  assert.equal(byId.get(`cli-${SESSION_Q}`)?.parentId, `cli-${SESSION_A}`);
  assert.equal(
    normalized.requests.every((request) => request.sessionId === `cli-${SESSION_A}`),
    true,
  );
  assert.equal(
    normalized.diagnostics.some((diagnostic) => diagnostic.code === "orphan-usage"),
    false,
  );
  const codes = normalized.diagnostics.map((diagnostic) => diagnostic.code);
  assert.equal(codes.includes("parent-cycle"), false);
  assert.equal(codes.includes("unresolved-child-session"), false);
});


/* --------------------------------------------------- card 014 Phase 4 matrix */

/**
 * SC2 regression matrix: three coincident-id store shapes. For each, the
 * normalized output with the sdkSessionId mapping present must deep-equal the
 * same input with the mapping removed — exactly the pre-fix uuid-based path.
 * Shapes: both stores, agent-host only (`agent://` form), copilot-cli only.
 */
test("Fixture B matrix: three coincident shapes stay byte-identical to the pre-fix path", () => {
  const uuid = SESSION_B;

  const shapes: Array<{ label: string; sessions: RawStoreSession[] }> = [
    {
      label: "agent-host + copilot-cli sessions row",
      sessions: [
        { store: "agent-host", sessionId: `copilotcli:/${uuid}`, sdkSessionId: uuid },
        { store: "copilot-cli", sessionId: uuid, cwd: "C:/work/synthetic-matrix-b" },
      ],
    },
    {
      label: "agent-host only (agent:// URI form)",
      sessions: [
        { store: "agent-host", sessionId: `agent://copilot/${uuid}`, sdkSessionId: uuid },
      ],
    },
    {
      label: "copilot-cli only (no mapping source)",
      sessions: [{ store: "copilot-cli", sessionId: uuid }],
    },
  ];

  for (const shape of shapes) {
    const stores: NonNullable<AdapterScanResult["stores"]> = {
      sessions: shape.sessions,
      usageEvents: [
        {
          store: "copilot-cli",
          sessionId: uuid,
          turnIndex: 0,
          agentId: "synthetic-agent",
          model: "synthetic-model",
          inputTokens: 10,
          outputTokens: 5,
          createdAt: "2026-02-02T10:00:00.000Z",
          eventId: "matrix-b-1",
        },
      ],
      chatLinks: [],
      agentHostProjectState: [],
      storesScanned: [...new Set(shape.sessions.map((session) => session.store))],
      filteredProviderCounts: {},
    };
    const preFixSessions = shape.sessions.map((session) => {
      const copy: RawStoreSession = { ...session };
      delete copy.sdkSessionId;
      return copy;
    });
    const withMapping: AdapterScanResult = {
      sessions: [],
      requests: [
        {
          workspaceHash: "copilot-cli",
          relativePath: ".copilot/session-store.db",
          sizeBytes: 0,
          source: "store",
          sessionId: `cli-${uuid}`,
          requestId: "usage-matrix-b-1",
          result: { metadata: { promptTokens: 10, outputTokens: 5 } },
        },
      ],
      diagnostics: [],
      stats: { filesScanned: 0, jsonlLines: 0, skipped: 0 },
      stores,
      projectMappings: [],
    };
    const preFix: AdapterScanResult = {
      ...withMapping,
      stores: { ...stores, sessions: preFixSessions },
    };

    const current = normalizeScan(withMapping);
    const reference = normalizeScan(preFix);
    assert.deepEqual(current.sessions, reference.sessions, shape.label);
    assert.deepEqual(current.requests, reference.requests, shape.label);
    assert.equal(
      current.sessions.filter((session) => session.id === `cli-${uuid}`).length,
      1,
      shape.label,
    );
    assert.equal(
      current.requests.filter((request) => request.sessionId === `cli-${uuid}`).length,
      1,
      shape.label,
    );
    assert.equal(
      current.diagnostics.some((diagnostic) => diagnostic.code === "orphan-usage"),
      false,
      shape.label,
    );
  }
});
