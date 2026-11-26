import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { copyFile, mkdir, mkdtemp, readFile, readdir, rm, stat, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, isAbsolute, join, relative, sep } from "node:path";
import { after, before, test } from "node:test";
import { fileURLToPath } from "node:url";

import {
  EMPTY_WINDOW_WORKSPACE_HASH,
  scanVsCodeStorage,
  type AdapterScanResult,
} from "../src/adapter/index.ts";

/**
 * Phase 2 adapter verification. Every scan targets a synthetic tree assembled
 * from committed fixtures under `test/fixtures/`; live VS Code storage is never
 * read (DR-10).
 */

const FIXTURES_ROOT = fileURLToPath(new URL("./fixtures/", import.meta.url));

const HASH_CLASS_A = "aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa";
const HASH_CLASS_B = "bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb";
const HASH_CORRUPT = "cccccccccccccccccccccccccccccccc";

const CLASS_A_PATH = `workspaceStorage/${HASH_CLASS_A}/chatSessions/schema-v3-class-a.json`;
const CLASS_B_PATH = `workspaceStorage/${HASH_CLASS_B}/chatSessions/schema-v3-class-b.jsonl`;
const MISSING_FIELDS_PATH = `workspaceStorage/${HASH_CORRUPT}/chatSessions/missing-fields.json`;
const TRUNCATED_PATH = `workspaceStorage/${HASH_CORRUPT}/chatSessions/truncated.jsonl`;
const EMPTY_WINDOW_PATH = "globalStorage/emptyWindowChatSessions/index.json";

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
];

interface Fingerprint {
  sha256: string;
  mtimeMs: number;
  size: number;
}

let appDataRoot = "";
let treeRoot = "";
let scan: AdapterScanResult | undefined;
let canonicalBefore = new Map<string, Fingerprint>();
let canonicalAfter = new Map<string, Fingerprint>();
let treeBefore = new Map<string, Fingerprint>();
let treeAfter = new Map<string, Fingerprint>();

function getScan(): AdapterScanResult {
  assert.ok(scan, "the before hook must run a scan first");
  return scan;
}

before(async () => {
  const tempRoot = await mkdtemp(join(tmpdir(), "vscode-copilot-adapter-"));
  appDataRoot = join(tempRoot, "appdata");
  treeRoot = join(appDataRoot, "Code", "User");
  await mkdir(treeRoot, { recursive: true });

  for (const entry of FIXTURE_TREE) {
    const source = join(FIXTURES_ROOT, ...entry.fixture.split("/"));
    const destination = join(treeRoot, ...entry.target.split("/"));
    await mkdir(dirname(destination), { recursive: true });
    await copyFile(source, destination);
  }

  canonicalBefore = await fingerprintTree(FIXTURES_ROOT);
  treeBefore = await fingerprintTree(treeRoot);
  scan = await scanVsCodeStorage({ root: treeRoot });
  treeAfter = await fingerprintTree(treeRoot);
  canonicalAfter = await fingerprintTree(FIXTURES_ROOT);
});

after(async () => {
  if (appDataRoot.length === 0) return;
  const tempRoot = dirname(appDataRoot);
  await rm(tempRoot, { recursive: true, force: true });
});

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

test("streams a Class B op-log, extracts kind 2 usage, and ignores kind 1", () => {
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
  assert.deepEqual(sortedEntries(canonicalAfter), sortedEntries(canonicalBefore));
});

test("skips oversized Class A files with a diagnostic and keeps streaming Class B", async () => {
  const result = await scanVsCodeStorage({ root: treeRoot, maxFileBytes: 16 });
  assert.equal(result.stats.skipped, 3);

  const oversized = result.diagnostics.filter((diagnostic) => diagnostic.code === "oversized-file");
  assert.equal(oversized.length, 3);
  for (const diagnostic of oversized) assert.ok(diagnostic.file.endsWith(".json"));

  assert.equal(result.sessions.length, 2);
  assert.equal(
    result.sessions.every((session) => session.source === "class-b"),
    true,
  );
  assert.equal(result.requests.length, 1);
  assert.equal(result.requests[0]?.requestId, "req-b-1");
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
    const result = await scanVsCodeStorage({ root: partialRoot });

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

test("resolves the default root from APPDATA at runtime and never hard-codes it", async () => {
  const original = process.env.APPDATA;
  try {
    process.env.APPDATA = appDataRoot;
    const result = await scanVsCodeStorage();
    assert.equal(result.stats.filesScanned, FIXTURE_TREE.length);

    delete process.env.APPDATA;
    await assert.rejects(() => scanVsCodeStorage(), /APPDATA/);
  } finally {
    if (original === undefined) delete process.env.APPDATA;
    else process.env.APPDATA = original;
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
