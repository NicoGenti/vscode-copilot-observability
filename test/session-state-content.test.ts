import assert from "node:assert/strict";
import { copyFile, mkdir, mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, before, test } from "node:test";
import { fileURLToPath } from "node:url";

import {
  scanVsCodeStorage,
  type AdapterScanResult,
  type RawSessionStateEvent,
  type RawSessionStateSession,
} from "../src/adapter/index.ts";

/**
 * Card 015 Phase 1 — typed `events.jsonl` content carriers.
 *
 * Every scan targets a synthetic session-state tree assembled from the committed
 * `session-state-content-v1` fixture; live storage is never read (DR-10). The
 * fixture carries synthetic structural values only (DR-12) and one deliberate
 * malformed line plus two out-of-scope event types (DR-11 tolerance legs).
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
});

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