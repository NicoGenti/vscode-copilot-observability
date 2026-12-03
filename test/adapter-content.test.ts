import assert from "node:assert/strict";
import { copyFile, mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { after, before, test } from "node:test";
import { fileURLToPath } from "node:url";

import {
  scanVsCodeStorage,
  type AdapterScanResult,
  type RawLegacyResponseEntry,
  type RawReasoningResponseEntry,
  type RawRequestRow,
  type RawResponseEntry,
  type RawTechnicalResponseEntry,
  type RawToolCall,
  type RawToolCallRound,
  type RawToolCallRoundClassA,
  type RawToolCallRoundClassB,
  type RawToolInvocationResponseEntry,
} from "../src/adapter/index.ts";

/**
 * Phase 2 typed-retention verification (card 009, issue #4).
 *
 * Every scan targets a synthetic tree assembled from the eight committed
 * Phase 0 fixtures under `test/fixtures/`; live VS Code storage is never read
 * (DR-10) and no fixture file is modified (DR-12). The assertions check
 * structure only — fixture strings stay untrusted data (DR-2): no diagnostic
 * or assertion message reproduces them.
 */

const FIXTURES_ROOT = fileURLToPath(new URL("./fixtures/", import.meta.url));

const CONTENT_FIXTURES = [
  "schema-v3-class-a-response-entries.json",
  "schema-v3-class-a-message-parts.json",
  "schema-v3-class-a-tool-call-rounds.json",
  "schema-v3-class-a-thinking.json",
  "schema-v3-class-b-response-entries.jsonl",
  "schema-v3-class-b-message-parts.jsonl",
  "schema-v3-class-b-tool-call-rounds.jsonl",
  "schema-v3-class-b-thinking.jsonl",
] as const;

const DRIFT_FILE = "drift.json";
const DRIFT_HASH = "dddddddddddddddddddddddddddddddd";
const SESSION_STATE_CONTENT_ID = "c7a1d2e3-4f5b-4c6d-8e9f-0a1b2c3d4e5f";

/**
 * Drift probe: shapes the Phase 0 verdict did NOT pin (missing `value`, a
 * legacy `value` array, an unknown kind with an extra key, an empty entry,
 * partial rounds and a non-object round). DR-11 requires retention + no throw,
 * never filtering or coercion.
 */
const DRIFT_REQUEST = {
  requestId: "req-drift-1",
  timestamp: 1730200800000,
  modelId: "synthetic-model-drift",
  message: {
    text: "<synthetic drift prompt>",
    parts: [{ kind: "text", text: "<synthetic drift part>" }],
  },
  response: [
    { kind: "thinking" },
    { value: [] },
    { kind: "futureKind", value: "<synthetic future payload>", extra: 1 },
    {},
  ],
  result: {
    metadata: {
      agentId: "<synthetic-agent>",
      toolCallRounds: [{ id: "<synthetic-partial-round>" }, {}, "not-an-object"],
    },
  },
  timeSpentWaiting: 3,
};

const DRIFT_SNAPSHOT = {
  __schemaVersion: 3,
  version: 3,
  sessionId: "dddddddd-dddd-4ddd-8ddd-dddddddddddd",
  creationDate: 1730200800000,
  requests: [DRIFT_REQUEST],
};

let tempRoot = "";
let treeRoot = "";
let scan: AdapterScanResult | undefined;

before(async () => {
  tempRoot = await mkdtemp(join(tmpdir(), "vscode-copilot-adapter-content-"));
  treeRoot = join(tempRoot, "appdata", "Code", "User");
  await mkdir(treeRoot, { recursive: true });

  for (const [index, fixture] of CONTENT_FIXTURES.entries()) {
    const destination = join(
      treeRoot,
      "workspaceStorage",
      index.toString(16).padStart(32, "0"),
      "chatSessions",
      fixture,
    );
    await mkdir(dirname(destination), { recursive: true });
    await copyFile(join(FIXTURES_ROOT, fixture), destination);
  }

  const driftPath = join(treeRoot, "workspaceStorage", DRIFT_HASH, "chatSessions", DRIFT_FILE);
  await mkdir(dirname(driftPath), { recursive: true });
  await writeFile(driftPath, JSON.stringify(DRIFT_SNAPSHOT), "utf8");

  // Passing `root` without `copilotHome` skips the home surfaces, so the scan
  // never touches live user storage (DR-10).
  scan = await scanVsCodeStorage({ root: treeRoot });
});

after(async () => {
  if (tempRoot.length === 0) return;
  await rm(tempRoot, { recursive: true, force: true });
});

function getScan(): AdapterScanResult {
  assert.ok(scan, "the before hook must run a scan first");
  return scan;
}

function requestFor(requestId: string): RawRequestRow {
  const row = getScan().requests.find((candidate) => candidate.requestId === requestId);
  assert.ok(row, `request ${requestId} must be scanned from the fixture tree`);
  return row;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

/** The request object exactly as committed in the fixture (ground truth). */
async function fixtureRequestObject(
  fixture: string,
  requestId: string,
): Promise<Record<string, unknown>> {
  const raw = await readFile(join(FIXTURES_ROOT, fixture), "utf8");
  const candidates: Record<string, unknown>[] = [];

  if (fixture.endsWith(".jsonl")) {
    for (const line of raw.split("\n")) {
      if (line.trim().length === 0) continue;
      const parsed = JSON.parse(line) as { kind?: unknown; v?: unknown };
      if (parsed.kind !== 2 || !Array.isArray(parsed.v)) continue;
      for (const candidate of parsed.v) {
        if (isRecord(candidate)) candidates.push(candidate);
      }
    }
  } else {
    const snapshot = JSON.parse(raw) as { requests?: unknown };
    if (Array.isArray(snapshot.requests)) {
      for (const candidate of snapshot.requests) {
        if (isRecord(candidate)) candidates.push(candidate);
      }
    }
  }

  const found = candidates.find((candidate) => candidate.requestId === requestId);
  assert.ok(found, `fixture ${fixture} must contain request ${requestId}`);
  return found;
}

/**
 * Lossless retention pin: the three content-bearing branches the adapter feeds
 * core must deep-equal the stored JSON — no key dropped, no value coerced.
 */
function assertRetainedContent(row: RawRequestRow, expected: Record<string, unknown>): void {
  assert.deepEqual(
    { message: row.message, response: row.response, result: row.result },
    { message: expected.message, response: expected.response, result: expected.result },
  );
}

function isLegacyEntry(entry: RawResponseEntry): entry is RawLegacyResponseEntry {
  return entry.kind === undefined;
}

function isThinkingEntry(entry: RawResponseEntry): entry is RawReasoningResponseEntry {
  return entry.kind === "thinking";
}

function isToolInvocationEntry(entry: RawResponseEntry): entry is RawToolInvocationResponseEntry {
  return entry.kind === "toolInvocationSerialized";
}

function isTechnicalEntry(entry: RawResponseEntry): entry is RawTechnicalResponseEntry {
  return (
    entry.kind !== undefined &&
    entry.kind !== "thinking" &&
    entry.kind !== "toolInvocationSerialized"
  );
}

function isClassARound(round: RawToolCallRound): round is RawToolCallRoundClassA {
  return "summary" in round;
}

function isClassBRound(round: RawToolCallRound): round is RawToolCallRoundClassB {
  return "timestamp" in round;
}

/** `arguments` stays the JSON-encoded string at the adapter layer. */
function assertEncodedArguments(call: RawToolCall | undefined): void {
  assert.ok(call, "a round must carry a tool call");
  assert.equal(typeof call.name, "string");
  assert.equal(typeof call.id, "string");
  assert.equal(typeof call.arguments, "string", "arguments must stay the JSON-encoded string");
  const parsed: unknown = JSON.parse(call.arguments ?? "");
  assert.ok(isRecord(parsed), "arguments must decode to a JSON object");
}

test("Class A response carriers are retained verbatim, with fromSubAgent only on the tool-invocation carrier", async () => {
  const row = requestFor("req-response-entries-1");
  assertRetainedContent(
    row,
    await fixtureRequestObject("schema-v3-class-a-response-entries.json", "req-response-entries-1"),
  );

  const entries = row.response;
  assert.ok(entries);
  assert.equal(entries.length, 8);

  const [legacy, toolInvocation] = entries;
  assert.ok(isLegacyEntry(legacy));
  assert.equal("kind" in legacy, false);
  assert.equal(typeof legacy.value, "string");

  assert.ok(isToolInvocationEntry(toolInvocation));
  assert.equal(toolInvocation.fromSubAgent, true);
  assert.equal(typeof toolInvocation.toolCallId, "string");
  assert.equal(typeof toolInvocation.toolId, "string");

  assert.deepEqual(
    entries.map((entry) => entry.kind),
    [
      undefined,
      "toolInvocationSerialized",
      "mcpServersStarting",
      "prepareToolInvocation",
      "inlineReference",
      "undoStop",
      "codeblockUri",
      "textEditGroup",
    ],
  );

  for (const entry of entries) {
    if (entry === toolInvocation) continue;
    assert.equal("fromSubAgent" in entry, false);
    // No invented reasoning carrier: reasoning text lives only on `thinking`
    // entries and on round `thinking.text`.
    assert.equal("reasoning" in entry, false);
    assert.equal("thinking" in entry, false);
  }

  // Keys outside the typed view are still retained by the wholesale extraction.
  assert.ok(isTechnicalEntry(entries[2]) && "didStartServerIds" in entries[2]);
  assert.ok(isTechnicalEntry(entries[3]) && "toolName" in entries[3]);
  assert.ok(isTechnicalEntry(entries[4]) && "resolveId" in entries[4]);
  assert.ok(isTechnicalEntry(entries[6]) && "uri" in entries[6]);
  assert.ok(isTechnicalEntry(entries[7]) && "edits" in entries[7]);
});

test("Class A thinking carriers keep string and empty-array reasoning text without coercion", async () => {
  const row = requestFor("req-thinking-1");
  assertRetainedContent(
    row,
    await fixtureRequestObject("schema-v3-class-a-thinking.json", "req-thinking-1"),
  );

  const entries = row.response;
  assert.ok(entries);
  assert.equal(entries.length, 3);

  const [withText, withoutText, legacy] = entries;
  assert.ok(isThinkingEntry(withText));
  assert.equal(typeof withText.value, "string");
  assert.ok(typeof withText.value === "string" && withText.value.length > 0);

  assert.ok(isThinkingEntry(withoutText));
  const emptyValue = withoutText.value;
  assert.ok(Array.isArray(emptyValue));
  assert.equal(emptyValue.length, 0);

  assert.ok(isLegacyEntry(legacy));
  assert.equal(typeof legacy.value, "string");

  const rounds = row.result?.metadata?.toolCallRounds;
  assert.ok(rounds);
  assert.equal(rounds.length, 2);
  const [encryptedRound, emptyRound] = rounds;

  assert.equal(typeof encryptedRound.thinking?.text, "string");
  assert.equal(typeof encryptedRound.thinking?.encrypted, "string");
  assert.equal(encryptedRound.thinking?.tokens, 42);

  const emptyText = emptyRound.thinking?.text;
  assert.ok(Array.isArray(emptyText));
  assert.equal(emptyText.length, 0);
});

test("Class A tool-call rounds keep the encoded arguments string and class-specific optional keys", async () => {
  const row = requestFor("req-tool-call-rounds-1");
  assertRetainedContent(
    row,
    await fixtureRequestObject("schema-v3-class-a-tool-call-rounds.json", "req-tool-call-rounds-1"),
  );

  const rounds = row.result?.metadata?.toolCallRounds;
  assert.ok(rounds);
  assert.equal(rounds.length, 2);
  const [first, second] = rounds;

  for (const round of rounds) {
    assert.equal(typeof round.id, "string");
    assert.equal(typeof round.response, "string");
    assert.equal(typeof round.toolInputRetry, "number");

    // `arguments` stays the JSON-encoded string at this layer (decoded only
    // downstream, never by the adapter).
    assertEncodedArguments(round.toolCalls?.[0]);
  }

  assert.equal(typeof first.statefulMarker, "string");
  assert.equal(isClassARound(first), false);
  assert.ok(isClassARound(second));
  assert.equal(typeof second.summary, "string");
  assert.equal("statefulMarker" in second, false);

  for (const round of rounds) {
    assert.equal("timestamp" in round, false);
    assert.equal("modelId" in round, false);
  }
});

test("Class A message parts are retained with their verified kinds", async () => {
  const row = requestFor("req-message-parts-1");
  assertRetainedContent(
    row,
    await fixtureRequestObject("schema-v3-class-a-message-parts.json", "req-message-parts-1"),
  );

  const parts = row.message?.parts;
  assert.ok(parts);
  assert.deepEqual(
    parts.map((part) => part.kind),
    ["text", "subcommand", "agent"],
  );
  assert.equal(typeof parts[0].text, "string");
  assert.ok(parts.every((part) => "range" in part && "editorRange" in part));

  // Legacy kind-less carrier: exactly its verified key set, nothing invented.
  const legacy = row.response?.[0];
  assert.ok(legacy && isLegacyEntry(legacy));
  assert.deepEqual(Object.keys(legacy).sort(), ["supportHtml", "supportThemeIcons", "value"]);
});

test("Class B response carriers are retained verbatim and never carry fromSubAgent", async () => {
  const row = requestFor("req-response-entries-b-1");
  assertRetainedContent(
    row,
    await fixtureRequestObject(
      "schema-v3-class-b-response-entries.jsonl",
      "req-response-entries-b-1",
    ),
  );

  const entries = row.response;
  assert.ok(entries);
  assert.ok(entries.length >= 5);

  for (const entry of entries) {
    assert.equal("fromSubAgent" in entry, false);
  }

  const thinking = entries.find(isThinkingEntry);
  assert.ok(thinking);
  assert.equal(typeof thinking.value, "string");
  assert.ok(entries.some(isLegacyEntry));
  assert.ok(entries.some(isToolInvocationEntry));
});

test("Class B thinking carriers retain the empty-array marker and the opaque encrypted blob", async () => {
  const row = requestFor("req-thinking-b-1");
  assertRetainedContent(
    row,
    await fixtureRequestObject("schema-v3-class-b-thinking.jsonl", "req-thinking-b-1"),
  );

  const entries = row.response;
  assert.ok(entries);
  assert.equal(entries.length, 2);

  const withText = entries[0];
  assert.ok(isThinkingEntry(withText));
  assert.equal(typeof withText.value, "string");

  const withoutText = entries[1];
  assert.ok(isThinkingEntry(withoutText));
  const emptyValue = withoutText.value;
  assert.ok(Array.isArray(emptyValue));
  assert.equal(emptyValue.length, 0);

  const rounds = row.result?.metadata?.toolCallRounds;
  assert.ok(rounds);
  assert.equal(rounds.length, 1);
  const thinking = rounds[0].thinking;
  assert.ok(thinking);
  assert.equal(typeof thinking.text, "string");
  assert.equal(typeof thinking.encrypted, "string");
  assert.equal(typeof thinking.tokens, "number");
});

test("Class B tool-call rounds expose timestamp/modelId and keep arguments encoded", async () => {
  const row = requestFor("req-tool-call-rounds-b-1");
  assertRetainedContent(
    row,
    await fixtureRequestObject(
      "schema-v3-class-b-tool-call-rounds.jsonl",
      "req-tool-call-rounds-b-1",
    ),
  );

  const rounds = row.result?.metadata?.toolCallRounds;
  assert.ok(rounds);
  assert.equal(rounds.length, 1);
  const round = rounds[0];

  assert.equal(typeof round.id, "string");
  assert.equal(typeof round.response, "string");
  assert.equal(typeof round.toolInputRetry, "number");
  assert.ok(isClassBRound(round));
  assert.equal(typeof round.timestamp, "number");
  assert.equal(typeof round.modelId, "string");
  assert.equal(typeof round.statefulMarker, "string");
  assert.equal(isClassARound(round), false);

  assertEncodedArguments(round.toolCalls?.[0]);
});

test("Class B message parts retain dynamic and slash parts verbatim", async () => {
  const row = requestFor("req-message-parts-b-1");
  assertRetainedContent(
    row,
    await fixtureRequestObject("schema-v3-class-b-message-parts.jsonl", "req-message-parts-b-1"),
  );

  const parts = row.message?.parts;
  assert.ok(parts);
  assert.deepEqual(
    parts.map((part) => part.kind),
    ["text", "dynamic", "subcommand", "slash"],
  );
  assert.equal(typeof parts[0].text, "string");

  const dynamicPart = parts[1];
  assert.equal(typeof dynamicPart.text, "string");
  assert.ok("data" in dynamicPart);
  assert.ok("fullName" in dynamicPart);
  assert.ok("isFile" in dynamicPart);

  const slashPart = parts[3];
  assert.ok("slashCommand" in slashPart);
});

test("drifted entries and rounds are retained unchanged, with no throw and no content in diagnostics", () => {
  const result = getScan();
  const row = requestFor("req-drift-1");
  assertRetainedContent(row, DRIFT_REQUEST);

  assert.equal(row.response?.length, 4);
  assert.equal(row.result?.metadata?.toolCallRounds?.length, 3);

  const entries = row.response ?? [];
  assert.equal("value" in entries[0], false);
  const driftedValue = "value" in entries[1] ? entries[1].value : undefined;
  assert.ok(Array.isArray(driftedValue));
  assert.equal(driftedValue.length, 0);

  const rounds = row.result?.metadata?.toolCallRounds ?? [];
  assert.deepEqual(rounds, DRIFT_REQUEST.result.metadata.toolCallRounds);

  const driftDiagnostics = result.diagnostics.filter((diagnostic) =>
    diagnostic.file.endsWith(DRIFT_FILE),
  );
  assert.deepEqual(driftDiagnostics, []);

  for (const diagnostic of result.diagnostics) {
    assert.equal(
      diagnostic.message.includes("<synthetic"),
      false,
      "adapter diagnostics must never carry content (DR-2)",
    );
  }
});

/**
 * Session-state extension (card 015 Phase 1): the typed carriers are additive.
 * Every modeled event keeps its raw `data` object unchanged, and out-of-scope
 * types gain no carrier. The fixture is synthetic only (DR-12).
 */
test("session-state events keep their raw data wholesale while carriers stay additive", async () => {
  const fixtureDir = join(
    FIXTURES_ROOT,
    "session-state-content-v1",
    SESSION_STATE_CONTENT_ID,
  );
  const home = await mkdtemp(join(tmpdir(), "vscode-copilot-adapter-content-state-"));
  const emptyRoot = await mkdtemp(join(tmpdir(), "vscode-copilot-adapter-content-root-"));
  try {
    const target = join(home, ".copilot", "session-state", SESSION_STATE_CONTENT_ID);
    await mkdir(target, { recursive: true });
    await copyFile(join(fixtureDir, "events.jsonl"), join(target, "events.jsonl"));
    await copyFile(join(fixtureDir, "workspace.yaml"), join(target, "workspace.yaml"));

    const result = await scanVsCodeStorage({ root: emptyRoot, copilotHome: home });
    const session = result.sessionState?.find(
      (candidate) => candidate.sessionId === SESSION_STATE_CONTENT_ID,
    );
    assert.ok(session);

    const rawEvents = (await readFile(join(fixtureDir, "events.jsonl"), "utf8"))
      .split("\n")
      .filter((line) => line.startsWith("{"))
      .map((line) => JSON.parse(line) as { id?: string; data?: unknown });
    assert.equal(session.events.length, 16);
    assert.equal(rawEvents.length, 16);

    for (const [index, event] of session.events.entries()) {
      assert.equal(event.id, rawEvents[index]?.id);
      assert.deepEqual(event.data, rawEvents[index]?.data);
    }

    // The typed view sits beside `data`, never inside it: an out-of-scope type
    // keeps its payload raw and gains no carrier.
    const notification = session.events.find(
      (event) => event.type === "system.notification",
    );
    assert.ok(notification);
    assert.equal("notification" in (notification.data ?? {}), true);
    assert.equal(notification.userMessage, undefined);
    assert.equal(notification.assistantMessage, undefined);
    assert.equal(notification.toolExecution, undefined);
    assert.equal(notification.turn, undefined);

    for (const diagnostic of result.diagnostics) {
      assert.equal(
        diagnostic.message.includes("<synthetic"),
        false,
        "adapter diagnostics must never carry fixture content (DR-2)",
      );
    }
  } finally {
    await rm(home, { recursive: true, force: true });
    await rm(emptyRoot, { recursive: true, force: true });
  }
});
