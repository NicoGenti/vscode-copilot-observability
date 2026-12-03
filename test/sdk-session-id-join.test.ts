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

  // The normalized agent-host session carries the three requests (the Phase 2
  // merge of the CLI sessions row is deliberately not asserted here).
  const normalized = normalizeScan(result);
  const byId = new Map(normalized.sessions.map((session) => [session.id, session]));
  assert.equal(byId.get(`cli-${SESSION_A}`)?.requestCount, 3);
  assert.equal(byId.get(`cli-${SDK_A}`)?.requestCount, 0);
  assert.equal(
    normalized.diagnostics.some((diagnostic) => diagnostic.code === "orphan-usage"),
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
});
