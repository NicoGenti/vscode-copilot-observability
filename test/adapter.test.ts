import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { createHash } from "node:crypto";
import {
  copyFile,
  mkdir,
  mkdtemp,
  open,
  readFile,
  readdir,
  rm,
  stat,
  writeFile,
} from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, isAbsolute, join, relative, sep } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { after, before, test } from "node:test";
import { fileURLToPath } from "node:url";

import {
  EMPTY_WINDOW_WORKSPACE_HASH,
  scanVsCodeStorage,
  type AdapterScanResult,
} from "../src/adapter/index.ts";
import { toFileSystemPath } from "../src/adapter/project.ts";
import { buildViewData, normalizeScan } from "../src/core/index.ts";

/**
 * Phase 2 adapter verification. Every scan targets a synthetic tree assembled
 * from committed fixtures under `test/fixtures/`; live VS Code storage is never
 * read (DR-10). SQLite stores are temp DBs built from the committed SQL scripts.
 */

const FIXTURES_ROOT = fileURLToPath(new URL("./fixtures/", import.meta.url));

const HASH_CLASS_A = "aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa";
const HASH_CLASS_B = "bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb";
const HASH_CORRUPT = "cccccccccccccccccccccccccccccccc";
const HASH_PROJECT_SINGLE = "11111111111111111111111111111111";
const HASH_PROJECT_MULTI = "22222222222222222222222222222222";
const HASH_CENSUS = "77777777777777777777777777777777";
const HASH_KIND1 = "88888888888888888888888888888888";

const CLASS_A_PATH = `workspaceStorage/${HASH_CLASS_A}/chatSessions/schema-v3-class-a.json`;
const CLASS_B_PATH = `workspaceStorage/${HASH_CLASS_B}/chatSessions/schema-v3-class-b.jsonl`;
const MISSING_FIELDS_PATH = `workspaceStorage/${HASH_CORRUPT}/chatSessions/missing-fields.json`;
const TRUNCATED_PATH = `workspaceStorage/${HASH_CORRUPT}/chatSessions/truncated.jsonl`;
const EMPTY_WINDOW_PATH = "globalStorage/emptyWindowChatSessions/index.json";

const AGENT_HOST_PATH = "globalStorage/agent-host.db";
const COPILOT_CHAT_PATH = "globalStorage/github.copilot-chat/session-store.db";
const SESSION_STATE_SESSION_ID = "9f8e7d6c-5b4a-4392-8170-6f5e4d3c2b1a";

const FIXTURE_TREE: ReadonlyArray<{ fixture: string; target: string }> = [
  { fixture: "schema-v3-class-a.json", target: CLASS_A_PATH },
  { fixture: "schema-v3-class-b.jsonl", target: CLASS_B_PATH },
  { fixture: "corrupt/missing-fields.json", target: MISSING_FIELDS_PATH },
  { fixture: "corrupt/truncated.jsonl", target: TRUNCATED_PATH },
  { fixture: "globalStorage/emptyWindowChatSessions/index.json", target: EMPTY_WINDOW_PATH },
];

const FORBIDDEN_DIAGNOSTIC_CONTENT = [
  "<synthetic prompt",
  "<synthetic response",
  "<synthetic title",
  "<synthetic location",
  "<synthetic future",
  "synthetic-agent",
  "synthetic-project",
  "synthetic-cli-project",
  "synthetic-cli-repo",
  "synthetic-session-name",
  "synthetic-message-1",
];

interface Fingerprint {
  sha256: string;
  mtimeMs: number;
  size: number;
}

let appDataRoot = "";
let treeRoot = "";
let homeRoot = "";
let scan: AdapterScanResult | undefined;
let canonicalBefore = new Map<string, Fingerprint>();
let canonicalAfter = new Map<string, Fingerprint>();
let treeBefore = new Map<string, Fingerprint>();
let treeAfter = new Map<string, Fingerprint>();
let homeBefore = new Map<string, Fingerprint>();
let homeAfter = new Map<string, Fingerprint>();

function getScan(): AdapterScanResult {
  assert.ok(scan, "the before hook must run a scan first");
  return scan;
}

before(async () => {
  const tempRoot = await mkdtemp(join(tmpdir(), "vscode-copilot-adapter-"));
  appDataRoot = join(tempRoot, "appdata");
  treeRoot = join(appDataRoot, "Code", "User");
  homeRoot = join(tempRoot, "home");
  await mkdir(treeRoot, { recursive: true });
  await mkdir(homeRoot, { recursive: true });

  for (const entry of FIXTURE_TREE) {
    const source = join(FIXTURES_ROOT, ...entry.fixture.split("/"));
    const destination = join(treeRoot, ...entry.target.split("/"));
    await mkdir(dirname(destination), { recursive: true });
    await copyFile(source, destination);
  }

  // New surfaces: SQLite stores built from the committed versioned scripts.
  await buildSqliteFixture(join(treeRoot, "globalStorage", "agent-host.db"), "agent-host-schema-v1.sql");
  await buildSqliteFixture(
    join(treeRoot, "globalStorage", "github.copilot-chat", "session-store.db"),
    "copilot-chat-session-store-v3.sql",
  );
  await buildSqliteFixture(join(homeRoot, ".copilot", "session-store.db"), "copilot-cli-session-store-v10.sql");

  // New surfaces: CLI session-state tree + sidebar mapping.
  await copyDirectory(
    join(FIXTURES_ROOT, "session-state-v1"),
    join(homeRoot, ".copilot", "session-state"),
  );
  await mkdir(join(homeRoot, ".copilot", "sidebar-sessions-state"), { recursive: true });
  await writeFile(
    join(homeRoot, ".copilot", "sidebar-sessions-state", "synthetic-map.json"),
    JSON.stringify({
      schemaVersion: 1,
      cwd: "C:/work/synthetic-sidebar-project",
      sessionIds: ["cli-session-1", "cli-sidebar-only"],
    }),
    "utf8",
  );

  // Project mapping source: both workspace.json shapes.
  await writeJson(join(treeRoot, "workspaceStorage", HASH_PROJECT_SINGLE, "workspace.json"), {
    folder: "C:/work/synthetic-single-project",
  });
  await writeJson(join(treeRoot, "workspaceStorage", HASH_PROJECT_MULTI, "workspace.json"), {
    workspace: [
      { folder: "C:/work/synthetic-multi-a" },
      { folder: "C:/work/synthetic-multi-b" },
    ],
  });

  canonicalBefore = await fingerprintTree(FIXTURES_ROOT);
  treeBefore = await fingerprintTree(treeRoot);
  homeBefore = await fingerprintTree(homeRoot);
  scan = await scanVsCodeStorage({ root: treeRoot, copilotHome: homeRoot });
  treeAfter = await fingerprintTree(treeRoot);
  homeAfter = await fingerprintTree(homeRoot);
  canonicalAfter = await fingerprintTree(FIXTURES_ROOT);
});

after(async () => {
  if (appDataRoot.length === 0) return;
  const tempRoot = dirname(appDataRoot);
  await rm(tempRoot, { recursive: true, force: true });
});

async function buildSqliteFixture(absolutePath: string, script: string): Promise<void> {
  await mkdir(dirname(absolutePath), { recursive: true });
  const db = new DatabaseSync(absolutePath);
  try {
    db.exec(await readFile(join(FIXTURES_ROOT, script), "utf8"));
  } finally {
    db.close();
  }
}

async function writeJson(absolutePath: string, value: unknown): Promise<void> {
  await mkdir(dirname(absolutePath), { recursive: true });
  await writeFile(absolutePath, JSON.stringify(value), "utf8");
}

async function copyDirectory(source: string, destination: string): Promise<void> {
  await mkdir(destination, { recursive: true });
  for (const entry of await readdir(source, { withFileTypes: true })) {
    const sourcePath = join(source, entry.name);
    const destinationPath = join(destination, entry.name);
    if (entry.isDirectory()) await copyDirectory(sourcePath, destinationPath);
    else await copyFile(sourcePath, destinationPath);
  }
}

test("discovers exactly the verified storage globs across a synthetic tree", () => {
  const result = getScan();
  assert.equal(result.stats.filesScanned, FIXTURE_TREE.length);
  assert.equal(result.stats.skipped, 0);
  assert.equal(result.stats.jsonlLines, 6);
  assert.equal(result.sessions.length, FIXTURE_TREE.length);

  const discoveredPaths = result.sessions.map((session) => session.relativePath).sort();
  const expectedPaths = FIXTURE_TREE.map((entry) => entry.target).sort();
  assert.deepEqual(discoveredPaths, expectedPaths);

  const workspaceHashes = [...new Set(result.sessions.map((session) => session.workspaceHash))].sort();
  assert.deepEqual(workspaceHashes, [
    HASH_CLASS_A,
    HASH_CLASS_B,
    HASH_CORRUPT,
    EMPTY_WINDOW_WORKSPACE_HASH,
  ].sort());

  for (const session of result.sessions) {
    assert.equal(isAbsolute(session.relativePath), false);
    assert.equal(session.relativePath.startsWith(".."), false);
    assert.ok(session.sizeBytes > 0);
  }
});

test("parses a Class A v3 snapshot into a session and request rows", () => {
  const result = getScan();
  const session = result.sessions.find((candidate) => candidate.relativePath === CLASS_A_PATH);
  assert.ok(session);

  assert.equal(session.source, "class-a");
  assert.equal(session.workspaceHash, HASH_CLASS_A);
  assert.equal(session.schemaVersion, 3);
  assert.equal(session.version, 3);
  assert.equal(session.sessionId, "11111111-1111-4111-8111-111111111111");
  assert.equal(session.creationDate, 1730000000000);
  assert.equal(session.lastMessageDate, 1730000600000);
  assert.equal(session.customTitle, "<synthetic title>");
  assert.equal(session.isImported, false);
  assert.equal(session.initialLocation, "<synthetic location>");
  assert.equal(session.requesterUsername, "<synthetic requester>");
  assert.equal(session.responderUsername, "<synthetic responder>");

  const request = result.requests.find((candidate) => candidate.requestId === "req-a-1");
  assert.ok(request);
  assert.equal(request.source, "class-a");
  assert.equal(request.relativePath, CLASS_A_PATH);
  assert.equal(request.workspaceHash, HASH_CLASS_A);
  assert.equal(request.sessionId, session.sessionId);
  assert.equal(request.timestamp, 1730000000000);
  assert.equal(request.modelId, "synthetic-model-a");
  assert.equal(request.message?.text, "<synthetic prompt #1>");
  assert.equal(request.result?.metadata?.agentId, "synthetic-agent");
  assert.equal(request.result?.timings?.firstProgress, 100);
  assert.equal(request.result?.timings?.totalElapsed, 1200);
  assert.equal(request.result?.metadata?.promptTokens, undefined);
  assert.equal(request.result?.metadata?.outputTokens, undefined);
});

test("streams a Class B op-log, extracts kind 2 usage, and applies positional kind-1 patches", () => {
  const result = getScan();
  const session = result.sessions.find((candidate) => candidate.relativePath === CLASS_B_PATH);
  assert.ok(session);

  assert.equal(session.source, "class-b");
  assert.equal(session.workspaceHash, HASH_CLASS_B);
  assert.equal(session.sessionId, "22222222-2222-4222-8222-222222222222");
  assert.equal(session.creationDate, 1730001000000);
  assert.equal(session.lastMessageDate, undefined);
  assert.equal(session.requesterUsername, "<synthetic requester b>");
  assert.equal(session.responderUsername, "<synthetic responder b>");

  const requests = result.requests.filter((request) => request.relativePath === CLASS_B_PATH);
  assert.equal(requests.length, 1);
  const request = requests[0];
  assert.equal(request.source, "class-b");
  assert.equal(request.sessionId, session.sessionId);
  assert.equal(request.requestId, "req-b-1");
  assert.equal(request.timestamp, 1730001001000);
  assert.equal(request.modelId, "synthetic-model-b");
  assert.equal(request.message?.text, "<synthetic prompt #2>");
  assert.equal(request.result?.metadata?.promptTokens, 1234);
  assert.equal(request.result?.metadata?.outputTokens, 567);

  const usage = request.result?.metadata?.summaries?.[0]?.usage;
  assert.ok(usage);
  assert.equal(usage.total_tokens, 1801);
  assert.equal(usage.prompt_tokens, 1234);
  assert.equal(usage.completion_tokens, 567);
  assert.equal(usage.prompt_tokens_details?.cached_tokens, 200);
  assert.equal(usage.completion_tokens_details?.reasoning_tokens, 100);

  const model = request.inputState?.selectedModel?.metadata;
  assert.ok(model);
  assert.equal(model.maxInputTokens, 128000);
  assert.equal(model.maxOutputTokens, 8192);
  assert.equal(model.maxContextWindowTokens, 136192);
  assert.equal(model.inputCost, 1.5);
  assert.equal(model.outputCost, 6);
  assert.equal(model.cacheCost, 0.5);

  assert.equal(
    result.requests.some((candidate) => candidate.requestId === "req-ignored-kind1"),
    false,
  );

  // The committed class-B fixture also carries one non-op entry inside the
  // kind-1 batch; it is skipped with the structural per-file count, while the
  // scalar `message` write is applied but yields no capturable row.
  const unapplied = result.diagnostics.find(
    (diagnostic) =>
      diagnostic.code === "oplog-patch-unapplied" && diagnostic.file === CLASS_B_PATH,
  );
  assert.ok(unapplied);
  assert.match(unapplied.message, /1 positional/);
});

test("tolerates corrupt fixtures: partial records, diagnostics, no throw (DR-11)", () => {
  const result = getScan();

  const missingFields = result.sessions.find(
    (candidate) => candidate.relativePath === MISSING_FIELDS_PATH,
  );
  assert.ok(missingFields);
  assert.equal(missingFields.sessionId, undefined);
  assert.equal(missingFields.creationDate, undefined);
  assert.equal(missingFields.customTitle, "<synthetic title>");

  const partialRequest = result.requests.find(
    (candidate) => candidate.requestId === "req-corrupt-1",
  );
  assert.ok(partialRequest);
  assert.equal(partialRequest.timestamp, undefined);
  assert.equal(partialRequest.modelId, undefined);

  const truncatedSession = result.sessions.find(
    (candidate) => candidate.relativePath === TRUNCATED_PATH,
  );
  assert.ok(truncatedSession);
  assert.equal(truncatedSession.sessionId, "33333333-3333-4333-8333-333333333333");

  const codes = new Set(result.diagnostics.map((diagnostic) => diagnostic.code));
  assert.ok(codes.has("missing-session-field"));
  assert.ok(codes.has("missing-request-field"));
  assert.ok(codes.has("invalid-request-entry"));
  assert.ok(codes.has("jsonl-malformed-line"));
  assert.ok(codes.has("jsonl-unknown-kind"));

  const malformed = result.diagnostics.find(
    (diagnostic) => diagnostic.code === "jsonl-malformed-line",
  );
  assert.ok(malformed);
  assert.equal(malformed.file, TRUNCATED_PATH);
  assert.equal(malformed.line, 2);

  assert.equal(result.diagnostics.some((diagnostic) => diagnostic.code === "json-parse-error"), false);
});

test("keeps diagnostics structural and never echoes fixture string content (DR-2)", () => {
  const result = getScan();
  assert.ok(result.diagnostics.length > 0);

  for (const diagnostic of result.diagnostics) {
    for (const forbidden of FORBIDDEN_DIAGNOSTIC_CONTENT) {
      assert.equal(
        diagnostic.message.includes(forbidden),
        false,
        `diagnostic ${diagnostic.code} leaked fixture content`,
      );
    }
    assert.equal(diagnostic.message.includes("\n"), false);
    assert.equal(isAbsolute(diagnostic.file), false);
  }
});

test("leaves every fixture file byte-, size- and mtime-identical across the scan (DR-1)", () => {
  assert.deepEqual(sortedEntries(treeAfter), sortedEntries(treeBefore));
  assert.deepEqual(sortedEntries(homeAfter), sortedEntries(homeBefore));
  assert.deepEqual(sortedEntries(canonicalAfter), sortedEntries(canonicalBefore));
});

test("applies the read caps to every reader branch, not only Class A snapshots", async () => {
  const result = await scanVsCodeStorage({ root: treeRoot, copilotHome: homeRoot, maxFileBytes: 16 });

  // Uniform cap coverage: Class A snapshots and Class B op-logs share one stat
  // precheck, so the committed asymmetry pin flips instead of being preserved.
  assert.equal(result.stats.skipped, 5);
  assert.equal(result.sessions.length, 0);
  assert.equal(
    result.diagnostics.some((diagnostic) => diagnostic.code === "jsonl-malformed-line"),
    false,
    "a capped Class B file is skipped, never streamed line by line",
  );

  const capDiagnostics = result.diagnostics.filter(
    (diagnostic) => diagnostic.code === "oversized-file" || diagnostic.code === "read-timeout",
  );
  const cappedFiles = new Set(capDiagnostics.map((diagnostic) => diagnostic.file));

  for (const file of [
    CLASS_A_PATH,
    MISSING_FIELDS_PATH,
    EMPTY_WINDOW_PATH,
    CLASS_B_PATH,
    TRUNCATED_PATH,
  ]) {
    assert.ok(cappedFiles.has(file), `missing Class A/B cap diagnostic for ${file}`);
  }

  // The planner-discovered DEFAULT-cap exception and the carrier-code readers
  // must surface the same cap diagnostic instead of reading past it (DR-11).
  assert.ok(
    capDiagnostics.some((diagnostic) => diagnostic.file.endsWith("/events.jsonl")),
    "session-state events.jsonl must be capped",
  );
  assert.ok(
    capDiagnostics.some((diagnostic) => diagnostic.file.endsWith("/workspace.yaml")),
    "session-state workspace.yaml must use the threaded caps",
  );
  assert.ok(
    cappedFiles.has(`workspaceStorage/${HASH_PROJECT_SINGLE}/workspace.json`),
    "workspace.json descriptor must be capped",
  );
  assert.ok(
    capDiagnostics.some((diagnostic) =>
      diagnostic.file.endsWith("/sidebar-sessions-state/synthetic-map.json"),
    ),
    "sidebar-sessions-state mapping must be capped",
  );

  for (const diagnostic of capDiagnostics) {
    assert.equal(isAbsolute(diagnostic.file), false);
  }
});

test("caps an unterminated Class B line at the size guard instead of buffering it", async () => {
  const root = await mkdtemp(join(tmpdir(), "vscode-copilot-adapter-capb-"));
  const relativePath = `workspaceStorage/${HASH_CLASS_B}/chatSessions/unterminated.jsonl`;
  const absolutePath = join(root, ...relativePath.split("/"));
  try {
    await mkdir(dirname(absolutePath), { recursive: true });
    // One never-terminated line: readline would buffer to EOF. The size guard
    // rejects the file before the stream is opened, so the scan stays bounded.
    await writeFile(
      absolutePath,
      JSON.stringify({ kind: 0, v: { __schemaVersion: 3, requests: [] } }),
      "utf8",
    );

    const result = await scanVsCodeStorage({ root, maxFileBytes: 16 });
    assert.equal(result.stats.skipped, 1);
    assert.equal(result.sessions.length, 0);
    assert.ok(
      result.diagnostics.some(
        (diagnostic) =>
          diagnostic.code === "oversized-file" && diagnostic.file === relativePath,
      ),
    );
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test("skips a snapshot past the default cap without reading it (60 MiB leg)", async () => {
  const root = await mkdtemp(join(tmpdir(), "vscode-copilot-adapter-huge-"));
  const relativePath = `workspaceStorage/${HASH_CLASS_A}/chatSessions/oversized-snapshot.json`;
  const absolutePath = join(root, ...relativePath.split("/"));
  try {
    await mkdir(dirname(absolutePath), { recursive: true });
    // Sparse 60 MiB file: past the default 50 MiB cap without materializing the
    // bytes (synthesized at runtime, never committed — DR-12).
    const handle = await open(absolutePath, "w");
    try {
      await handle.truncate(60 * 1024 * 1024);
    } finally {
      await handle.close();
    }

    const result = await scanVsCodeStorage({ root });
    assert.equal(result.stats.filesScanned, 1);
    assert.equal(result.stats.skipped, 1);
    assert.equal(result.sessions.length, 0);
    assert.ok(
      result.diagnostics.some(
        (diagnostic) =>
          diagnostic.code === "oversized-file" && diagnostic.file === relativePath,
      ),
    );
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test("discovers the globalStorage/emptyWindowChatSessions layout", () => {
  const result = getScan();
  const session = result.sessions.find(
    (candidate) => candidate.relativePath === EMPTY_WINDOW_PATH,
  );
  assert.ok(session);
  assert.equal(session.workspaceHash, EMPTY_WINDOW_WORKSPACE_HASH);
  assert.equal(session.sessionId, "44444444-4444-4444-8444-444444444444");
  assert.equal(session.customTitle, "<synthetic empty window title>");
});

/**
 * Read the synthetic origin marker committed with a chat fixture (DR-12). JSON
 * snapshots carry `__originStore` next to `__schemaVersion`; op-logs carry it on
 * the kind-0 root (`v.__originStore`). The markers are the test oracle only —
 * the adapter derives `originStore` from the source path and ignores the field.
 */
async function fixtureOriginMarker(fixture: string, target: string): Promise<string | undefined> {
  const text = await readFile(join(FIXTURES_ROOT, ...fixture.split("/")), "utf8");
  if (target.endsWith(".jsonl")) {
    const firstLine = text.split("\n")[0] ?? "";
    const parsed = JSON.parse(firstLine) as { v?: { __originStore?: unknown } };
    return typeof parsed.v?.__originStore === "string" ? parsed.v.__originStore : undefined;
  }
  const parsed = JSON.parse(text) as { __originStore?: unknown };
  return typeof parsed.__originStore === "string" ? parsed.__originStore : undefined;
}

test("tags every chat-file session with its fixture origin marker (card 004, DR-12)", async () => {
  const result = getScan();

  for (const entry of FIXTURE_TREE) {
    const expected = await fixtureOriginMarker(entry.fixture, entry.target);
    assert.equal(
      typeof expected,
      "string",
      `fixture ${entry.fixture} must carry an explicit __originStore marker`,
    );
    const session = result.sessions.find((candidate) => candidate.relativePath === entry.target);
    assert.ok(session, `missing scanned session for ${entry.target}`);
    assert.equal(session.originStore, expected, `${entry.target} origin store`);
  }

  // The two chat-file origins are distinguished by source directory, not by a
  // marker the adapter reads.
  assert.equal(
    result.sessions.find((session) => session.relativePath === CLASS_A_PATH)?.originStore,
    "editor-chat",
  );
  assert.equal(
    result.sessions.find((session) => session.relativePath === EMPTY_WINDOW_PATH)?.originStore,
    "empty-window",
  );
});

test("tags each SQLite store session with its canonical origin store (card 004, DR-12)", async () => {
  const result = getScan();
  const normalized = normalizeScan(result);
  const byId = new Map(normalized.sessions.map((session) => [session.id, session]));

  assert.equal(
    byId.get("cli-11111111-1111-4111-8111-111111111111")?.originStore,
    "agent-host",
  );
  assert.equal(byId.get("cli-chat-session-1")?.originStore, "copilot-chat-store");
  assert.equal(byId.get("cli-cli-session-1")?.originStore, "copilot-cli");

  // The SQL fixtures carry the same explicit marker (schema-version comment
  // block), so a fixture change that moves a store is a deliberate edit.
  const markers: ReadonlyArray<readonly [string, string]> = [
    ["agent-host-schema-v1.sql", "agent-host"],
    ["copilot-chat-session-store-v3.sql", "copilot-chat-store"],
    ["copilot-cli-session-store-v10.sql", "copilot-cli"],
  ];
  for (const [fixture, expected] of markers) {
    const text = await readFile(join(FIXTURES_ROOT, fixture), "utf8");
    assert.match(text, /-- __schemaVersion: \d+/u, `${fixture} keeps its schema marker`);
    const marker = /^-- __originStore: ([a-z-]+)$/mu.exec(text);
    assert.equal(marker?.[1], expected, `${fixture} origin marker`);
  }
});

test("scans the three SQLite stores read-only and keeps only Copilot agent sessions", () => {
  const result = getScan();
  assert.ok(result.stores);
  assert.deepEqual(result.stores.storesScanned, ["agent-host", "copilot-chat", "copilot-cli"]);
  assert.equal(result.stats.sqliteStoresScanned, 3);
  assert.ok((result.stats.sqliteRows ?? 0) >= 10);

  const agentHostSessions = result.stores.sessions.filter(
    (session) => session.store === "agent-host",
  );
  assert.equal(agentHostSessions.length, 3);
  assert.equal(
    agentHostSessions.some((session) => session.provider === "claude"),
    false,
    "non-Copilot provider rows must be filtered out",
  );
  assert.equal(
    agentHostSessions.every((session) => session.provider === "copilotcli"),
    true,
  );
  assert.deepEqual(result.stores.filteredProviderCounts, { claude: 1 });

  const filterDiagnostic = result.diagnostics.find(
    (diagnostic) => diagnostic.code === "provider-filtered",
  );
  assert.ok(filterDiagnostic);
  assert.equal(filterDiagnostic.file, AGENT_HOST_PATH);
  assert.equal(filterDiagnostic.message.includes("1"), true);

  const chatSessions = result.stores.sessions.filter(
    (session) => session.store === "copilot-chat",
  );
  assert.equal(chatSessions.length, 2);
  const vscodeCliSession = chatSessions.find((session) => session.sessionId === "chat-session-1");
  assert.ok(vscodeCliSession);
  assert.equal(vscodeCliSession.cwd, "C:/work/synthetic-vscode-cli");
  assert.equal(vscodeCliSession.repository, "synthetic-org/synthetic-vscode-repo");
  assert.equal(vscodeCliSession.hostType, "cli");
  assert.equal(vscodeCliSession.branch, "main");
  assert.equal(vscodeCliSession.agentName, "synthetic-agent");
  assert.equal(
    chatSessions.find((session) => session.sessionId === "chat-session-2")?.cwd,
    undefined,
  );

  const cliSessions = result.stores.sessions.filter((session) => session.store === "copilot-cli");
  assert.equal(cliSessions.length, 2);
  assert.equal(
    cliSessions.find((session) => session.sessionId === "cli-session-1")?.cwd,
    "C:/work/synthetic-cli-project",
  );
});

test("captures agent-host chat parent links and project state", () => {
  const result = getScan();
  assert.ok(result.stores);

  assert.equal(result.stores.chatLinks.length, 3);
  const childChat = result.stores.chatLinks.find(
    (chat) => chat.chatUri === "chat://11111111/child",
  );
  assert.ok(childChat);
  assert.equal(childChat.parentChat, "chat://11111111/default");
  assert.equal(
    childChat.ownerSessionUri,
    "agent://copilot/11111111-1111-4111-8111-111111111111",
  );
  assert.equal(
    result.stores.chatLinks.some((chat) => chat.chatUri === "chat://claude/default"),
    false,
    "chats owned by filtered providers must not be surfaced",
  );

  const projectState = result.stores.agentHostProjectState.find(
    (state) => state.sessionUri === "agent://copilot/11111111-1111-4111-8111-111111111111",
  );
  assert.ok(projectState);
  assert.equal(projectState.projectResolved, "C:/work/synthetic-project");
  assert.equal(projectState.projectDisplayName, "synthetic-project");
  assert.equal(projectState.branch, "synthetic-branch");
  assert.deepEqual(projectState.baseBranches, ["main"]);
  assert.deepEqual(projectState.workingDirectories, ["C:/work/synthetic-project"]);

  const workingDirOnly = result.stores.agentHostProjectState.find(
    (state) => state.sessionUri === "agent://copilot/22222222-2222-4222-8222-222222222222",
  );
  assert.ok(workingDirOnly);
  assert.deepEqual(workingDirOnly.workingDirectories, ["C:/work/synthetic-working-dir"]);
  assert.equal(workingDirOnly.projectResolved, undefined);

  const fallback = result.stores.agentHostProjectState.find(
    (state) => state.sessionUri === "agent://copilot/44444444-4444-4444-8444-444444444444",
  );
  assert.ok(fallback);
  assert.equal(fallback.projectResolved, undefined, "the `true` scalar is rejected");
  assert.equal(
    fallback.projectUri,
    toFileSystemPath("file:///C:/work/synthetic-fallback-project"),
  );
});

test("surfaces project-state-invalid through the masked scan diagnostics (H2)", () => {
  const result = getScan();
  const raw = result.diagnostics.filter(
    (diagnostic) => diagnostic.code === "project-state-invalid",
  );
  assert.equal(raw.length, 1);
  assert.equal(raw[0]?.message.includes("true"), false, "DR-2: the value is never echoed");

  const view = buildViewData(normalizeScan(result));
  const summary = view.scanDiagnostics.find(
    (candidate) => candidate.code === "project-state-invalid",
  );
  assert.ok(summary);
  assert.equal(summary.count, 1);
  assert.match(summary.file, /^location [0-9a-f]{8}$/u, "the file reference is masked");
  assert.equal(JSON.stringify(view).includes("globalStorage/agent-host.db"), false);
});

test("reads CLI usage events with parent tool-call linkage", () => {
  const result = getScan();
  assert.ok(result.stores);
  assert.equal(result.stores.usageEvents.length, 3);

  const childUsage = result.stores.usageEvents.find(
    (usage) => usage.parentToolCallId === "call-parent-1",
  );
  assert.ok(childUsage);
  assert.equal(childUsage.sessionId, "cli-session-1");
  assert.equal(childUsage.agentId, "synthetic-cli-agent");
  assert.equal(childUsage.model, "synthetic-model");
  assert.equal(childUsage.inputTokens, 200);
  assert.equal(childUsage.outputTokens, 40);
  assert.equal(childUsage.cacheReadTokens, 10);
  assert.equal(childUsage.cacheWriteTokens, 2);
  assert.equal(childUsage.reasoningTokens, 0);
  assert.equal(childUsage.durationMs, 900);
  assert.equal(childUsage.timeToFirstTokenMs, 150);
  assert.equal(childUsage.turnIndex, 1);
});

test("surfaces store sessions as real sessions with usage-derived requests (M4)", async () => {
  const first = normalizeScan(getScan());
  const byId = new Map(first.sessions.map((session) => [session.id, session]));

  const cliOne = byId.get("cli-cli-session-1");
  assert.ok(cliOne, "a copilot-cli store session must be normalized");
  assert.equal(cliOne.projectPath, "C:/work/synthetic-cli-project");
  assert.equal(cliOne.requestCount, 2);
  assert.equal(cliOne.tokenTotal, 360);
  assert.equal(cliOne.hasTokenUsage, true);
  assert.deepEqual(cliOne.modelIds, ["synthetic-model"]);

  const cliTwo = byId.get("cli-cli-session-2");
  assert.ok(cliTwo);
  assert.equal(cliTwo.requestCount, 1);
  assert.equal(cliTwo.tokenTotal, 60);

  // A store session with no usage events still appears (requestCount 0).
  const chatStore = byId.get("cli-chat-session-1");
  assert.ok(chatStore);
  assert.equal(chatStore.projectPath, "C:/work/synthetic-vscode-cli");
  assert.equal(chatStore.requestCount, 0);
  assert.equal(chatStore.tokenTotal, null);
  assert.ok(byId.get("cli-chat-session-2"), "cwd-less store sessions still surface");

  // Provider filter holds: the claude row never becomes a session.
  assert.equal(byId.has("cli-33333333-3333-4333-8333-333333333333"), false);
  assert.ok(first.diagnostics.some((diagnostic) => diagnostic.code === "provider-filtered"));

  // No double count: editor chat sessions keep their own requests; store usage
  // rows attach only to store-qualified sessions.
  const chatEditor = byId.get("11111111-1111-4111-8111-111111111111");
  assert.ok(chatEditor);
  assert.equal(chatEditor.requestCount, 1);
  assert.equal(chatEditor.tokenTotal, null);

  const storeRequests = first.requests.filter((request) => request.sessionId.startsWith("cli-"));
  assert.equal(storeRequests.length, 3);
  assert.equal(
    storeRequests.reduce((sum, request) => sum + (request.usage?.totalTokens ?? 0), 0),
    420,
  );

  const firstTurn = storeRequests.find(
    (request) => request.sessionId === "cli-cli-session-1" && request.waitMs === 200,
  );
  assert.ok(firstTurn);
  assert.equal(firstTurn.timing.totalElapsedMs, 1200, "duration_ms maps to total elapsed");
  assert.deepEqual(firstTurn.usage, {
    promptTokens: 100,
    outputTokens: 20,
    totalTokens: 120,
    cachedTokens: 0,
    reasoningTokens: 5,
  });

  // Two scans of unchanged storage produce identical session and request ids.
  const second = normalizeScan(await scanVsCodeStorage({ root: treeRoot, copilotHome: homeRoot }));
  assert.deepEqual(
    second.sessions.map((session) => session.id),
    first.sessions.map((session) => session.id),
  );
  assert.deepEqual(
    second.requests
      .filter((request) => request.sessionId.startsWith("cli-"))
      .map((request) => request.id)
      .sort(),
    storeRequests.map((request) => request.id).sort(),
  );
});

test("walks session-state directories into typed workspace + event records", () => {
  const result = getScan();
  assert.ok(result.sessionState);
  assert.equal(result.sessionState.length, 1);
  assert.equal(result.stats.sessionStateSessions, 1);

  const session = result.sessionState[0];
  assert.equal(session.sessionId, SESSION_STATE_SESSION_ID);
  assert.equal(session.relativePath, `.copilot/session-state/${SESSION_STATE_SESSION_ID}`);
  assert.equal(session.workspacePresent, true);
  assert.equal(session.eventsPresent, true);
  assert.equal(session.eventCount, 3);
  assert.ok(session.workspace);
  assert.equal(session.workspace.id, SESSION_STATE_SESSION_ID);
  assert.equal(session.workspace.cwd, "C:/work/synthetic-cli-project");
  assert.equal(session.workspace.gitRoot, "C:/work/synthetic-cli-project");
  assert.equal(session.workspace.branch, "synthetic-branch");
  assert.equal(session.workspace.repository, "synthetic-org/synthetic-cli-repo");
  assert.equal(session.workspace.userNamed, true);
  assert.equal(session.workspace.summaryCount, 2);
  assert.equal(session.workspace.forkCount, 0);

  assert.deepEqual(
    session.events.map((event) => event.id),
    ["evt-1", "evt-2", "evt-3"],
  );
  assert.equal(session.events[0]?.type, "session.start");
  assert.equal(session.events[1]?.parentId, "evt-1");
  assert.equal(session.events[2]?.data?.turnId, "synthetic-turn-1");
});

test("resolves project mappings from every Phase 1 source", () => {
  const result = getScan();
  assert.ok(result.projectMappings);
  const mappings = result.projectMappings;
  assert.equal(mappings.length, 10);

  const workspaceMappings = mappings.filter((mapping) => mapping.source === "workspace-json");
  assert.equal(workspaceMappings.length, 2);
  const singleRoot = workspaceMappings.find(
    (mapping) => mapping.workspaceHash === HASH_PROJECT_SINGLE,
  );
  assert.ok(singleRoot);
  assert.equal(singleRoot.projectPath, "C:/work/synthetic-single-project");
  assert.equal(singleRoot.isMultiRoot, false);
  assert.equal(singleRoot.folderCount, 1);

  const multiRoot = workspaceMappings.find(
    (mapping) => mapping.workspaceHash === HASH_PROJECT_MULTI,
  );
  assert.ok(multiRoot);
  assert.equal(multiRoot.projectPath, "C:/work/synthetic-multi-a");
  assert.equal(multiRoot.isMultiRoot, true);
  assert.equal(multiRoot.folderCount, 2);

  const sidebarMappings = mappings.filter(
    (mapping) => mapping.source === "sidebar-sessions-state",
  );
  assert.deepEqual(
    sidebarMappings.map((mapping) => mapping.sessionId).sort(),
    ["cli-session-1", "cli-sidebar-only"],
  );
  assert.equal(
    sidebarMappings.every(
      (mapping) => mapping.projectPath === "C:/work/synthetic-sidebar-project",
    ),
    true,
  );

  const agentHostMapping = mappings.find(
    (mapping) =>
      mapping.source === "agent-host-project-state" &&
      mapping.sessionId === "agent://copilot/11111111-1111-4111-8111-111111111111",
  );
  assert.ok(agentHostMapping);
  assert.equal(agentHostMapping.projectPath, "C:/work/synthetic-project");
  assert.equal(agentHostMapping.displayName, "synthetic-project");

  const storeMappings = mappings.filter((mapping) => mapping.source === "session-store");
  assert.deepEqual(storeMappings.map((mapping) => mapping.sessionId).sort(), [
    "chat-session-1",
    "cli-session-1",
  ]);
  assert.equal(
    storeMappings.find((mapping) => mapping.sessionId === "chat-session-1")?.projectPath,
    "C:/work/synthetic-vscode-cli",
  );

  const yamlMapping = mappings.find((mapping) => mapping.source === "session-workspace-yaml");
  assert.ok(yamlMapping);
  assert.equal(yamlMapping.sessionId, SESSION_STATE_SESSION_ID);
  assert.equal(yamlMapping.projectPath, "C:/work/synthetic-cli-project");
});

test("scans a machine with no SQLite stores or CLI home without throwing", async () => {
  const emptyRoot = await mkdtemp(join(tmpdir(), "vscode-copilot-adapter-empty-"));
  try {
    const result = await scanVsCodeStorage({ root: emptyRoot });
    assert.deepEqual(result.stores?.storesScanned, []);
    assert.deepEqual(result.stores?.sessions, []);
    assert.deepEqual(result.sessionState, []);
    assert.deepEqual(result.projectMappings, []);
    assert.equal(result.stats.sqliteStoresScanned, 0);
    assert.equal(
      result.diagnostics.some(
        (diagnostic) =>
          diagnostic.code === "sqlite-open-error" || diagnostic.code === "sqlite-query-error",
      ),
      false,
      "absent stores must fail soft, not diagnose",
    );
  } finally {
    await rm(emptyRoot, { recursive: true, force: true });
  }
});

test("tolerates a non-SQLite store file with a structural diagnostic (DR-11)", async () => {
  const corruptRoot = await mkdtemp(join(tmpdir(), "vscode-copilot-adapter-corrupt-db-"));
  const agentHostPath = join(corruptRoot, "globalStorage", "agent-host.db");
  try {
    await mkdir(dirname(agentHostPath), { recursive: true });
    await writeFile(agentHostPath, "this is not a sqlite database", "utf8");
    const result = await scanVsCodeStorage({ root: corruptRoot });
    assert.equal(
      result.diagnostics.some(
        (diagnostic) =>
          diagnostic.code === "sqlite-open-error" || diagnostic.code === "sqlite-query-error",
      ),
      true,
    );
    assert.equal(result.sessions.length, 0);
  } finally {
    await rm(corruptRoot, { recursive: true, force: true });
  }
});

test("reports SQLite schema drift while the rest of the scan continues (DR-11)", async () => {
  const driftRoot = await mkdtemp(join(tmpdir(), "vscode-copilot-adapter-drift-"));
  const storePath = join(driftRoot, ...COPILOT_CHAT_PATH.split("/"));
  try {
    await buildSqliteFixture(storePath, "copilot-chat-session-store-v3.sql");
    const db = new DatabaseSync(storePath);
    try {
      db.exec("UPDATE schema_version SET version = 2");
    } finally {
      db.close();
    }
    const result = await scanVsCodeStorage({ root: driftRoot });
    const drift = result.diagnostics.find(
      (diagnostic) => diagnostic.code === "unexpected-schema-version",
    );
    assert.ok(drift);
    assert.equal(drift.file, COPILOT_CHAT_PATH);
    assert.equal(result.stores?.sessions.length, 2, "rows are still read after the drift notice");
  } finally {
    await rm(driftRoot, { recursive: true, force: true });
  }
});

test("tolerates malformed session-state events and missing workspace.yaml (DR-11)", async () => {
  const home = await mkdtemp(join(tmpdir(), "vscode-copilot-adapter-home-"));
  const stateRoot = join(home, ".copilot", "session-state");
  try {
    const brokenSession = join(stateRoot, "broken-session");
    await mkdir(brokenSession, { recursive: true });
    await writeFile(
      join(brokenSession, "events.jsonl"),
      `${JSON.stringify({ id: "evt-ok", type: "session.start", data: {} })}\nnot-json\n`,
      "utf8",
    );
    await mkdir(join(stateRoot, "empty-session"), { recursive: true });

    const emptyRoot = await mkdtemp(join(tmpdir(), "vscode-copilot-adapter-empty-root-"));
    try {
      const result = await scanVsCodeStorage({ root: emptyRoot, copilotHome: home });
      assert.equal(result.sessionState?.length, 2);

      const broken = result.sessionState?.find((session) => session.sessionId === "broken-session");
      assert.ok(broken);
      assert.equal(broken.workspacePresent, false);
      assert.equal(broken.eventCount, 1);
      assert.equal(broken.events[0]?.id, "evt-ok");

      const malformed = result.diagnostics.find(
        (diagnostic) => diagnostic.code === "session-state-event-malformed",
      );
      assert.ok(malformed);
      assert.equal(malformed.line, 2);

      const empty = result.sessionState?.find((session) => session.sessionId === "empty-session");
      assert.ok(empty);
      assert.equal(empty.eventsPresent, false);
      assert.equal(empty.eventCount, 0);
    } finally {
      await rm(emptyRoot, { recursive: true, force: true });
    }
  } finally {
    await rm(home, { recursive: true, force: true });
  }
});

test("keeps kind-2 request patches with missing fields as partial rows plus diagnostics (M4)", async () => {
  const partialRoot = await mkdtemp(join(tmpdir(), "vscode-copilot-adapter-partial-"));
  const relativePath = `workspaceStorage/${HASH_CLASS_B}/chatSessions/partial-request.jsonl`;
  const absolutePath = join(partialRoot, ...relativePath.split("/"));
  const lines = [
    JSON.stringify({
      kind: 0,
      v: {
        __schemaVersion: 3,
        version: 3,
        sessionId: "55555555-5555-4555-8555-555555555555",
        creationDate: 1730002000000,
        requests: [],
      },
    }),
    JSON.stringify({
      kind: 2,
      v: [
        {
          requestId: "req-partial-1",
          timestamp: 1730002001000,
          result: {
            metadata: {
              promptTokens: 7,
              outputTokens: 3,
              summaries: [{ usage: { total_tokens: 10 } }],
            },
          },
        },
      ],
    }),
    JSON.stringify({
      kind: 2,
      v: [{ requestId: "req-partial-2", modelId: "synthetic-model-c" }],
    }),
  ];

  try {
    await mkdir(dirname(absolutePath), { recursive: true });
    await writeFile(absolutePath, `${lines.join("\n")}\n`, "utf8");
    const result = await scanVsCodeStorage({ root: partialRoot, copilotHome: homeRoot });

    assert.equal(result.stats.filesScanned, 1);
    assert.equal(result.stats.jsonlLines, lines.length);

    const missingModel = result.requests.find((row) => row.requestId === "req-partial-1");
    assert.ok(missingModel, "a kind-2 row missing modelId must not be silently dropped");
    assert.equal(missingModel.source, "class-b");
    assert.equal(missingModel.relativePath, relativePath);
    assert.equal(missingModel.timestamp, 1730002001000);
    assert.equal(missingModel.modelId, undefined);
    assert.equal(missingModel.result?.metadata?.promptTokens, 7);

    const missingTimestamp = result.requests.find((row) => row.requestId === "req-partial-2");
    assert.ok(missingTimestamp, "a kind-2 row missing timestamp must not be silently dropped");
    assert.equal(missingTimestamp.timestamp, undefined);
    assert.equal(missingTimestamp.modelId, "synthetic-model-c");

    const partialDiagnostics = result.diagnostics.filter(
      (diagnostic) => diagnostic.code === "missing-request-field",
    );
    assert.deepEqual(partialDiagnostics.map((diagnostic) => diagnostic.message).sort(), [
      "missing or invalid field: modelId",
      "missing or invalid field: timestamp",
    ]);
    for (const diagnostic of partialDiagnostics) {
      assert.equal(diagnostic.file, relativePath);
    }
  } finally {
    await rm(partialRoot, { recursive: true, force: true });
  }
});

test("captures census-shaped Class B counters and the wait fallback (DR-11/DR-12)", async () => {
  const censusRoot = await mkdtemp(join(tmpdir(), "vscode-copilot-adapter-census-"));
  const relativePath = `workspaceStorage/${HASH_CENSUS}/chatSessions/census-usage.jsonl`;
  const absolutePath = join(censusRoot, ...relativePath.split("/"));
  try {
    await mkdir(dirname(absolutePath), { recursive: true });
    await copyFile(
      join(FIXTURES_ROOT, "schema-v3-class-b-census-usage.jsonl"),
      absolutePath,
    );

    const result = await scanVsCodeStorage({ root: censusRoot });
    assert.equal(result.sessions.length, 1);
    assert.equal(result.sessions[0]?.sessionId, "77777777-7777-4777-8777-777777777777");

    const rows = result.requests.filter((row) => row.relativePath === relativePath);
    assert.equal(rows.length, 4);
    const byRequestId = new Map(rows.map((row) => [row.requestId, row]));

    // Census shape (a): counters on the request row itself.
    const first = byRequestId.get("req-census-1");
    assert.ok(first);
    assert.equal(first.promptTokens, undefined);
    assert.equal(first.completionTokens, 80);
    assert.equal(first.timeSpentWaiting, 42);
    assert.equal(first.elapsedMs, 500);

    const second = byRequestId.get("req-census-2");
    assert.ok(second);
    assert.equal(second.promptTokens, 120);
    assert.equal(second.completionTokens, 30);
    assert.equal(second.timeSpentWaiting, 17);

    // Census shape (b): counters under result.metadata; top-level wait wins.
    const third = byRequestId.get("req-census-3");
    assert.ok(third);
    assert.equal(third.timeSpentWaiting, 5);
    assert.equal(third.result?.metadata?.promptTokens, 200);
    assert.equal(third.result?.metadata?.outputTokens, 50);
    assert.equal(third.result?.metadata?.summaries?.length, 1);

    // Census shape (c): no top-level wait — the tolerant fallback captures it.
    const fourth = byRequestId.get("req-census-4");
    assert.ok(fourth);
    assert.equal(fourth.timeSpentWaiting, 15);
    assert.equal(fourth.result?.timings?.waitMs, 15);
    assert.equal(fourth.result?.timings?.totalElapsed, 70);

    for (const diagnostic of result.diagnostics) {
      assert.equal(diagnostic.message.includes("<synthetic"), false);
    }
  } finally {
    await rm(censusRoot, { recursive: true, force: true });
  }
});

test("reconstructs Class B kind-1 positional writes into request rows (Phase 2b)", async () => {
  const kind1Root = await mkdtemp(join(tmpdir(), "vscode-copilot-adapter-kind1-"));
  const relativePath = `workspaceStorage/${HASH_KIND1}/chatSessions/kind1-patch.jsonl`;
  const absolutePath = join(kind1Root, ...relativePath.split("/"));
  try {
    await mkdir(dirname(absolutePath), { recursive: true });
    await copyFile(
      join(FIXTURES_ROOT, "schema-v3-class-b-kind1-patch.jsonl"),
      absolutePath,
    );

    const before = await fingerprintTree(kind1Root);
    const result = await scanVsCodeStorage({ root: kind1Root });
    const after = await fingerprintTree(kind1Root);
    assert.deepEqual(
      sortedEntries(after),
      sortedEntries(before),
      "reconstruction is in-memory only and must not touch the file (DR-1)",
    );

    assert.equal(result.stats.filesScanned, 1);
    assert.equal(result.sessions.length, 1);
    assert.equal(result.sessions[0]?.sessionId, "88888888-8888-4888-8888-888888888888");

    const rows = result.requests.filter((row) => row.relativePath === relativePath);
    assert.equal(rows.length, 2, "one merged snapshot+patch row and one kind-1-only row");
    const byRequestId = new Map(rows.map((row) => [row.requestId, row]));

    // Precedence (card 002 Phase 2b, amended): the kind-0 snapshot is the BASE;
    // the kind-1 positional writes are newer and win in file order, while the
    // base fields the patches do not touch are retained.
    const overlaid = byRequestId.get("req-kind1-overridden");
    assert.ok(overlaid);
    assert.equal(
      rows.some((row) => row.requestId === "req-snapshot-1"),
      false,
      "the kind-1 requestId overwrites the snapshot value",
    );
    assert.equal(overlaid.timeSpentWaiting, 999, "kind-1 wait overwrites the snapshot wait");
    assert.equal(overlaid.completionTokens, 90, "kind-1 counters apply over the base");
    assert.equal(overlaid.elapsedMs, 640);
    assert.deepEqual(overlaid.promptTokenDetails, { cached_tokens: 25 });
    assert.equal(overlaid.timestamp, 1730004000500, "base fields the patch lacks are kept");
    assert.equal(overlaid.modelId, "synthetic-model-snapshot");

    // A request that exists only in kind-1 patches still yields a full row.
    const kind1Only = byRequestId.get("req-kind1-2");
    assert.ok(kind1Only);
    assert.equal(kind1Only.timeSpentWaiting, 12);
    assert.equal(kind1Only.result?.metadata?.promptTokens, 300);
    assert.equal(kind1Only.result?.metadata?.outputTokens, 70);
    assert.equal(kind1Only.result?.metadata?.summaries?.[0]?.usage?.total_tokens, 370);
    assert.equal(kind1Only.result?.timings?.totalElapsed, 1500);

    const unapplied = result.diagnostics.filter(
      (diagnostic) => diagnostic.code === "oplog-patch-unapplied",
    );
    assert.equal(unapplied.length, 1, "one aggregate diagnostic per file");
    assert.equal(unapplied[0]?.file, relativePath);
    assert.match(unapplied[0]?.message ?? "", /2 positional/);
    assert.equal(unapplied[0]?.message.includes("<synthetic"), false);

    // End-to-end: reconstructed rows flow through core normalization unchanged.
    const normalized = normalizeScan(result);
    assert.equal(normalized.sessions.length, 1);
    const session = normalized.sessions[0];
    assert.ok(session);
    assert.equal(session.requestCount, 2);
    assert.equal(session.tokenTotal, 460);
    assert.equal(session.hasTokenUsage, true);
    assert.deepEqual(
      normalized.requests
        .map((request) => request.waitMs)
        .sort((left, right) => (left ?? -1) - (right ?? -1)),
      [12, 999],
    );
  } finally {
    await rm(kind1Root, { recursive: true, force: true });
  }
});

/**
 * Kind-1 proto-key probe. It must run in a child process: a pre-fix scan sets
 * `Object.prototype.poc` in the scanner's process, so an in-process assertion
 * could neither observe the pollution honestly nor keep the suite trustworthy.
 * The probe scans a fixture-only tree and a hostile tree in one process, in
 * that order, and prints a JSON verdict on stdout.
 */
const PROTO_PROBE_SOURCE = `
const [baselineRoot, hostileRoot, adapterUrl] = process.argv.slice(2);
const RELATIVE =
  "workspaceStorage/88888888888888888888888888888888/chatSessions/kind1-proto.jsonl";
const ownKeys = () => Object.getOwnPropertyNames(Object.prototype).sort();
const before = ownKeys();
const { scanVsCodeStorage } = await import(adapterUrl);
const summarize = (result) => {
  const rows = result.requests
    .filter((request) => request.relativePath === RELATIVE)
    .map((request) => {
      const row = JSON.parse(JSON.stringify(request));
      delete row.sizeBytes;
      return row;
    });
  const aggregate = result.diagnostics.filter(
    (diagnostic) => diagnostic.code === "oplog-patch-unapplied",
  );
  return {
    rows,
    unappliedCount: aggregate.length,
    unappliedMessages: aggregate.map((diagnostic) => diagnostic.message),
  };
};
const baselineResult = await scanVsCodeStorage({ root: baselineRoot });
const afterBaseline = ownKeys();
const hostileResult = await scanVsCodeStorage({ root: hostileRoot });
const afterHostile = ownKeys();
const pollution = {
  pocOwn: Object.prototype.hasOwnProperty.call(Object.prototype, "poc"),
  completionTokensOwn: Object.prototype.hasOwnProperty.call(Object.prototype, "completionTokens"),
  markerOwn: Object.prototype.hasOwnProperty.call(Object.prototype, "marker"),
  pocInKeys: afterHostile.includes("poc"),
  completionTokensInKeys: afterHostile.includes("completionTokens"),
  markerInKeys: afterHostile.includes("marker"),
};
process.stdout.write(
  JSON.stringify({
    before,
    afterBaseline,
    afterHostile,
    pollution,
    baseline: summarize(baselineResult),
    hostile: summarize(hostileResult),
  }),
);
`;

test("rejects kind-1 proto-key pollution without touching Object.prototype (child process)", async () => {
  const relativePath = `workspaceStorage/${HASH_KIND1}/chatSessions/kind1-proto.jsonl`;
  const fixtureBytes = await readFile(
    join(FIXTURES_ROOT, "schema-v3-class-b-kind1-patch.jsonl"),
    "utf8",
  );
  const hostileLines = [
    '{"kind":1,"k":["requests",0,"__proto__","poc"],"v":"x"}',
    '{"kind":1,"k":["requests",7,"__proto__"],"v":{"completionTokens":42}}',
    '{"kind":1,"k":["requests",1],"v":{"__proto__":{"marker":1}}}',
  ];
  const separator = fixtureBytes.endsWith("\n") ? "" : "\n";
  const hostileBytes = `${fixtureBytes}${separator}${hostileLines.join("\n")}\n`;

  const baselineRoot = await mkdtemp(join(tmpdir(), "vscode-copilot-proto-baseline-"));
  const hostileRoot = await mkdtemp(join(tmpdir(), "vscode-copilot-proto-hostile-"));
  const probeRoot = await mkdtemp(join(tmpdir(), "vscode-copilot-proto-probe-"));

  const seed = async (root: string, text: string): Promise<void> => {
    const target = join(root, ...relativePath.split("/"));
    await mkdir(dirname(target), { recursive: true });
    await writeFile(target, text, "utf8");
  };

  try {
    await seed(baselineRoot, fixtureBytes);
    await seed(hostileRoot, hostileBytes);

    // The committed fixture is never mutated: the hostile payload lives only in
    // the temp tree, assembled from the fixture bytes plus the three lines.
    assert.equal(
      await readFile(join(FIXTURES_ROOT, "schema-v3-class-b-kind1-patch.jsonl"), "utf8"),
      fixtureBytes,
    );

    const probePath = join(probeRoot, "proto-probe.mjs");
    await writeFile(probePath, PROTO_PROBE_SOURCE, "utf8");
    const adapterUrl = new URL("../src/adapter/index.ts", import.meta.url).href;

    const child = spawn(
      process.execPath,
      [probePath, baselineRoot, hostileRoot, adapterUrl],
      { cwd: fileURLToPath(new URL("..", import.meta.url)), stdio: ["ignore", "pipe", "pipe"] },
    );
    let stdout = "";
    let stderr = "";
    child.stdout.setEncoding("utf8");
    child.stderr.setEncoding("utf8");
    child.stdout.on("data", (chunk: Buffer | string) => {
      stdout += chunk.toString();
    });
    child.stderr.on("data", (chunk: Buffer | string) => {
      stderr += chunk.toString();
    });
    const exitCode = await new Promise<number | null>((resolve, reject) => {
      child.on("error", reject);
      child.on("close", resolve);
    });
    assert.equal(exitCode, 0, `proto probe child failed: ${stderr}`);
    const verdict = JSON.parse(stdout) as {
      before: string[];
      afterBaseline: string[];
      afterHostile: string[];
      pollution: Record<string, boolean>;
      baseline: { rows: Array<Record<string, unknown>>; unappliedCount: number; unappliedMessages: string[] };
      hostile: { rows: Array<Record<string, unknown>>; unappliedCount: number; unappliedMessages: string[] };
    };

    assert.deepEqual(
      verdict.afterBaseline,
      verdict.before,
      "the clean fixture must not mutate Object.prototype",
    );
    assert.deepEqual(
      verdict.afterHostile,
      verdict.before,
      "a hostile kind-1 patch must not add own keys to Object.prototype",
    );
    for (const [flag, value] of Object.entries(verdict.pollution)) {
      assert.equal(value, false, `pollution flag ${flag} must stay false`);
    }

    // Fixture-derived carriers are byte-identical with and without the hostile
    // lines; the extra ops add nothing but the unapplied count.
    assert.equal(verdict.baseline.rows.length, 2);
    assert.deepEqual(verdict.hostile.rows, verdict.baseline.rows);
    assert.equal(
      verdict.hostile.rows.some((row) => row.completionTokens === 42),
      false,
      "a __proto__ terminal write must not fabricate an inherited completionTokens row",
    );

    assert.equal(verdict.baseline.unappliedCount, 1, "one aggregate diagnostic per file");
    assert.match(verdict.baseline.unappliedMessages[0] ?? "", /2 positional/);
    assert.equal(verdict.hostile.unappliedCount, 1, "one aggregate diagnostic per file");
    assert.match(
      verdict.hostile.unappliedMessages[0] ?? "",
      /5 positional/,
      "the three hostile lines join the fixture's two unapplied patches",
    );
  } finally {
    await rm(baselineRoot, { recursive: true, force: true });
    await rm(hostileRoot, { recursive: true, force: true });
    await rm(probeRoot, { recursive: true, force: true });
  }
});

test("kind-2 request records win over reconstructed kind-1 values at the same request", async () => {
  const precedenceRoot = await mkdtemp(join(tmpdir(), "vscode-copilot-adapter-precedence-"));
  const relativePath = `workspaceStorage/${HASH_KIND1}/chatSessions/precedence.jsonl`;
  const absolutePath = join(precedenceRoot, ...relativePath.split("/"));
  const lines = [
    JSON.stringify({
      kind: 0,
      v: {
        __schemaVersion: 3,
        version: 3,
        sessionId: "99999999-9999-4999-8999-999999999999",
        creationDate: 1730005000000,
        requests: [],
      },
    }),
    JSON.stringify({ kind: 1, k: ["requests", 0, "requestId"], v: "req-shared" }),
    JSON.stringify({ kind: 1, k: ["requests", 0, "timestamp"], v: 1730005001000 }),
    JSON.stringify({ kind: 1, k: ["requests", 0, "modelId"], v: "synthetic-model-kind1" }),
    JSON.stringify({ kind: 1, k: ["requests", 0, "timeSpentWaiting"], v: 111 }),
    JSON.stringify({ kind: 1, k: ["requests", 0, "completionTokens"], v: 50 }),
    JSON.stringify({
      kind: 2,
      v: [
        {
          requestId: "req-shared",
          timestamp: 1730005001000,
          modelId: "synthetic-model-kind2",
          timeSpentWaiting: 7,
          result: { metadata: { promptTokens: 10, outputTokens: 5 } },
        },
      ],
    }),
  ];

  try {
    await mkdir(dirname(absolutePath), { recursive: true });
    await writeFile(absolutePath, `${lines.join("\n")}\n`, "utf8");
    const result = await scanVsCodeStorage({ root: precedenceRoot });
    assert.equal(result.requests.length, 2, "kind-2 and reconstructed rows are both captured");

    const normalized = normalizeScan(result);
    assert.equal(normalized.requests.length, 1, "core merges them by requestId");
    const request = normalized.requests[0];
    assert.equal(request?.id, "req-shared");
    assert.equal(request?.modelId, "synthetic-model-kind2", "kind-2 model wins");
    assert.equal(request?.waitMs, 7, "kind-2 wait wins");
    assert.equal(request?.usage?.promptTokens, 10);
    assert.equal(request?.usage?.outputTokens, 5);
    assert.equal(request?.usage?.totalTokens, 15);
  } finally {
    await rm(precedenceRoot, { recursive: true, force: true });
  }
});

test("resolves the default root from APPDATA at runtime and never hard-codes it", async () => {
  const originalAppData = process.env.APPDATA;
  const originalUserProfile = process.env.USERPROFILE;
  try {
    process.env.APPDATA = appDataRoot;
    process.env.USERPROFILE = homeRoot;
    const result = await scanVsCodeStorage();
    assert.equal(result.stats.filesScanned, FIXTURE_TREE.length);
    assert.equal(result.stores?.storesScanned.length, 3);
    assert.equal(result.sessionState?.length, 1);

    delete process.env.APPDATA;
    await assert.rejects(() => scanVsCodeStorage(), /APPDATA/);
  } finally {
    if (originalAppData === undefined) delete process.env.APPDATA;
    else process.env.APPDATA = originalAppData;
    if (originalUserProfile === undefined) delete process.env.USERPROFILE;
    else process.env.USERPROFILE = originalUserProfile;
  }
});

/**
 * Per-scan diagnostics volume budget (card 010 Phase 2). A malformed Class-B
 * op-log emits one diagnostic per bad line; the scan must cap the retained
 * array at `MAX_DIAGNOSTICS + 1` (the budget plus one overflow aggregate) no
 * matter how many lines the file carries, and that cap must survive the
 * normalize double pass and the redacted egress payload (DR-2/DR-11). Fixtures
 * are synthetic, generated in `os.tmpdir` with a single write (DR-10); never
 * 10^6.
 */
async function assertDiagnosticsBudget(n: number): Promise<void> {
  const budget = 1_000;
  const root = await mkdtemp(join(tmpdir(), "vscode-copilot-diagnostics-budget-"));
  const relativePath = `workspaceStorage/${"d".repeat(32)}/chatSessions/malformed-budget.jsonl`;
  const absolutePath = join(root, ...relativePath.split("/"));
  const rootLine = JSON.stringify({
    kind: 0,
    v: {
      __schemaVersion: 3,
      version: 3,
      sessionId: "00000000-0000-4000-8000-000000000000",
      creationDate: 1730006000000,
      requests: [],
    },
  });

  try {
    await mkdir(dirname(absolutePath), { recursive: true });
    // `'0'` parses to the number 0, so each line lands in the jsonl-invalid-line
    // branch: exactly one diagnostic per malformed line, no content echoed.
    await writeFile(absolutePath, `${rootLine}\n${"0\n".repeat(n)}`, "utf8");

    const result = await scanVsCodeStorage({ root });
    assert.equal(
      result.diagnostics.length,
      budget + 1,
      `scan at N=${n} must retain the budget plus one overflow entry`,
    );

    const overflow = result.diagnostics.filter(
      (diagnostic) => diagnostic.code === "diagnostics-overflow",
    );
    assert.equal(overflow.length, 1, "exactly one overflow aggregate");
    const retained = result.diagnostics.filter(
      (diagnostic) => diagnostic.code !== "diagnostics-overflow",
    );
    assert.equal(retained.length, budget, "the budget retains exactly MAX_DIAGNOSTICS");
    const dropped = n - retained.length;
    assert.equal(dropped, n - budget);
    assert.ok(
      (overflow[0]?.message ?? "").startsWith(`${dropped} diagnostic`),
      "the overflow aggregate carries the suppressed count",
    );

    // core/scan.ts hands the same array back as `diagsFromAdapter`; dedupe is
    // shrink-only, so the double pass must not re-inflate the bounded count.
    const normalized = normalizeScan(result, result.diagnostics);
    assert.equal(normalized.diagnostics.length, budget + 1, "normalize double pass stays bounded");

    // Egress: direct buildViewData, no server bind. Bucketing is by
    // code|masked-file, so the malformed lines collapse into one bounded bucket.
    const payload = buildViewData(normalized);
    const scanned = payload.scanDiagnostics.reduce((sum, bucket) => sum + bucket.count, 0);
    assert.equal(scanned, budget + 1, "the payload carries the bounded diagnostic count");
    const overflowBuckets = payload.scanDiagnostics.filter(
      (bucket) => bucket.code === "diagnostics-overflow",
    );
    assert.equal(overflowBuckets.length, 1);
    assert.equal(overflowBuckets[0]?.count, 1);
    const invalidBucket = payload.scanDiagnostics.find(
      (bucket) => bucket.code === "jsonl-invalid-line",
    );
    assert.equal(invalidBucket?.count, budget, "normalize did not re-inflate the deduped count");

    const perSession = normalized.sessions.flatMap((session) => session.diagnostics);
    assert.ok(
      perSession.length <= budget + 1,
      `per-session diagnostics stay bounded (got ${perSession.length})`,
    );
    assert.ok(
      JSON.stringify(payload).length < 1_000_000,
      "the redacted payload stays bounded regardless of line count",
    );
  } finally {
    await rm(root, { recursive: true, force: true });
  }
}

test("bounds per-scan diagnostics at MAX_DIAGNOSTICS + overflow (N=10_000)", async () => {
  await assertDiagnosticsBudget(10_000);
});

test("bounds per-scan diagnostics at MAX_DIAGNOSTICS + overflow (N=100_000)", async () => {
  await assertDiagnosticsBudget(100_000);
});

/**
 * Register note 7 (owner-approved 2026-12-02): the kind-2 replacement-tree walk
 * stops at the depth/node caps, and that truncation must not be silent. One
 * per-file aggregate carries the dropped count (the `oplog-patch-unapplied`
 * precedent); DR-11 keeps the scan fail-soft and DR-2 keeps fixture content out.
 */
test("kind-2 replacement-tree truncation emits one per-file aggregate with the dropped count", async () => {
  const root = await mkdtemp(join(tmpdir(), "vscode-copilot-adapter-kind2-trunc-"));
  const relativePath = `workspaceStorage/${HASH_KIND1}/chatSessions/kind2-deep.jsonl`;
  const absolutePath = join(root, ...relativePath.split("/"));
  try {
    const rootLine = {
      kind: 0,
      v: {
        __schemaVersion: 3,
        version: 3,
        sessionId: "99999999-9999-4999-8999-999999999999",
        creationDate: 1730007000000,
        requests: [],
      },
    };
    // The request row sits deeper than MAX_PATCH_DEPTH, so the walk's depth cap
    // (not the request shape) is what drops it.
    let deep: Record<string, unknown> = {
      requestId: "deep-request",
      timestamp: 1730007000001,
      modelId: "deep-model",
    };
    for (let depth = 0; depth < 12; depth += 1) deep = { nested: deep };
    const patchLine = { kind: 2, v: deep };

    await mkdir(dirname(absolutePath), { recursive: true });
    await writeFile(
      absolutePath,
      `${JSON.stringify(rootLine)}\n${JSON.stringify(patchLine)}\n`,
      "utf8",
    );

    const result = await scanVsCodeStorage({ root });
    const rows = result.requests.filter((row) => row.relativePath === relativePath);
    assert.equal(rows.length, 0, "the depth cap still drops the over-deep row");

    const aggregates = result.diagnostics.filter(
      (diagnostic) =>
        diagnostic.code === "oplog-patch-unapplied" && diagnostic.file === relativePath,
    );
    assert.equal(aggregates.length, 1, "exactly one per-file truncation aggregate");
    assert.match(
      aggregates[0]?.message ?? "",
      /^1 kind-2 patch subtree/,
      "the aggregate carries the dropped count and names the kind-2 branch",
    );
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

/**
 * Register note 11 (owner-approved 2026-12-02): the adapter hands raw storage
 * ids through unchanged; the id-shape gate is the core boundary. This pins that
 * handoff at the adapter scan surface: a storage id (session or request) that
 * fails `STRUCTURAL_ID_PATTERN` reaches egress only as the deterministic hash8
 * fallback, while an id-shaped value stays verbatim.
 */
test("adapter id handoff gates non-id-shaped session and request ids to the hash8 fallback", async () => {
  const root = await mkdtemp(join(tmpdir(), "vscode-copilot-adapter-id-shape-"));
  const relativePath = `workspaceStorage/${HASH_CLASS_A}/chatSessions/id-shape.json`;
  const absolutePath = join(root, ...relativePath.split("/"));
  try {
    const snapshot = {
      __schemaVersion: 3,
      version: 3,
      sessionId: "unsafe session id with spaces",
      creationDate: 1730008000000,
      requests: [
        { requestId: "unsafe request id with spaces", timestamp: 1730008000001, modelId: "m" },
        { requestId: "safe-request_1", timestamp: 1730008000002, modelId: "m" },
      ],
    };
    await mkdir(dirname(absolutePath), { recursive: true });
    await writeFile(absolutePath, JSON.stringify(snapshot), "utf8");

    const result = await scanVsCodeStorage({ root });
    const normalized = normalizeScan(result);
    assert.equal(normalized.sessions.length, 1);

    const sessionId = normalized.sessions[0]?.id ?? "";
    assert.match(
      sessionId,
      /^session-[0-9a-f]{8}$/,
      "a non-id-shaped session id must fall back to session-<hash8>",
    );
    assert.equal(sessionId.includes(" "), false);

    const requestIds = normalized.requests.map((request) => request.id);
    assert.equal(requestIds.includes("unsafe request id with spaces"), false);
    assert.equal(
      requestIds.some((id) => /^request-[0-9a-f]{8}$/.test(id)),
      true,
      "a non-id-shaped request id must fall back to request-<hash8>",
    );
    assert.ok(requestIds.includes("safe-request_1"), "an id-shaped request id stays verbatim");
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

async function fingerprintTree(directory: string): Promise<Map<string, Fingerprint>> {
  const fingerprints = new Map<string, Fingerprint>();

  const walk = async (current: string): Promise<void> => {
    const entries = await readdir(current, { withFileTypes: true });
    for (const entry of entries) {
      const absolutePath = join(current, entry.name);
      if (entry.isDirectory()) {
        await walk(absolutePath);
        continue;
      }
      if (!entry.isFile()) continue;

      const metadata = await stat(absolutePath);
      const bytes = await readFile(absolutePath);
      fingerprints.set(toPosix(relative(directory, absolutePath)), {
        sha256: createHash("sha256").update(bytes).digest("hex"),
        mtimeMs: metadata.mtimeMs,
        size: metadata.size,
      });
    }
  };

  await walk(directory);
  return fingerprints;
}

function sortedEntries(map: Map<string, Fingerprint>): Array<[string, Fingerprint]> {
  return [...map.entries()].sort(([left], [right]) => left.localeCompare(right));
}

function toPosix(pathValue: string): string {
  return pathValue.split(sep).join("/");
}
