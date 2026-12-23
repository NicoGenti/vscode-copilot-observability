import assert from "node:assert/strict";
import { test } from "node:test";

import type {
  AdapterScanResult,
  RawRequestRow,
  RawSession,
  RawToolCallRound,
} from "../src/adapter/index.ts";
import {
  asRedactable,
  buildSessionDigest,
  buildViewData,
  normalizeScan,
  redactRequest,
  redactSession,
  redactText,
  sanitizeExportPayload,
  stripExportContent,
} from "../src/core/index.ts";
import { redactTitle } from "../src/core/redact.ts";
import type { Request, RequestContentEntry } from "../src/core/index.ts";

/**
 * Card 009 Phase 3 core retention verification.
 *
 * All inputs are synthetic records shaped like the Phase 0 fixtures; no live VS
 * Code storage is read (DR-10) and no fixture file is modified (DR-12). Strings
 * are unique synthetic tags so the digest/no-leak assertions cannot pass by
 * accident; no assertion message reproduces stored content (DR-2).
 */

const FIXED_GENERATED_AT = "2026-12-02T00:00:00.000Z";

const CONTENT_SESSION_ID = "c9c9c9c9-9999-4999-8999-c9c9c9c9c9c9";
const CONTENT_FILE_A = "workspaceStorage/c9c9/chatSessions/content-a.json";
const CONTENT_FILE_B = "workspaceStorage/c9c9/chatSessions/content-b.jsonl";

const CONTENT_TITLE = "synthetic content title";
const CONTENT_LOCATION = "synthetic content location";
const CONTENT_USER = "synthetic content user";

const PROMPT_ALPHA = "synthetic-content-prompt-alpha";
const PROMPT_BETA = "synthetic-content-prompt-beta";
const PART_ALPHA = "synthetic-content-part-alpha";
const PART_BETA = "synthetic-content-part-beta";
const RESPONSE_ALPHA = "synthetic-content-response-alpha";
const REASONING_BETA = "synthetic-content-reasoning-beta";
const REASONING_ENTRY = "synthetic-content-reasoning-entry";
const REASONING_ROUND = "synthetic-content-reasoning-round";
const ROUND_ALPHA_RESPONSE = "synthetic-content-round-alpha";

const ROUND_ALPHA: RawToolCallRound = {
  id: "round-alpha",
  response: ROUND_ALPHA_RESPONSE,
  toolCalls: [{ name: "read_file", arguments: '{"path":"synthetic/alpha"}', id: "call-alpha" }],
  toolInputRetry: 0,
  summary: "synthetic-content-round-summary",
  statefulMarker: "synthetic-content-stateful-marker",
};

const ROUND_BETA: RawToolCallRound = {
  id: "round-beta",
  response: "synthetic-content-round-beta",
  toolCalls: [],
  toolInputRetry: 1,
  timestamp: 1733000300000,
  modelId: "content-model-b",
};

const ROUND_REASONING: RawToolCallRound = {
  id: "round-reasoning",
  response: "synthetic-content-round-reasoning-result",
  toolCalls: [],
  toolInputRetry: 0,
  thinking: {
    id: "thinking-round-1",
    text: REASONING_ROUND,
    encrypted: "synthetic-opaque-reasoning-blob",
    tokens: 7,
  },
  timestamp: 1733000400000,
  modelId: "content-model-b",
};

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

function scanResult(requests: RawRequestRow[]): AdapterScanResult {
  return {
    sessions: [
      rawSession({
        workspaceHash: "c9c9",
        relativePath: CONTENT_FILE_A,
        source: "class-a",
        sessionId: CONTENT_SESSION_ID,
        creationDate: 1733000000000,
        lastMessageDate: 1733000400000,
        customTitle: CONTENT_TITLE,
        initialLocation: CONTENT_LOCATION,
        requesterUsername: CONTENT_USER,
      }),
    ],
    requests,
    diagnostics: [],
    stats: { filesScanned: 2, jsonlLines: 0, skipped: 0 },
  };
}

/** A + B rows for one request id: A first, B a later patch of the same row. */
function contentScan(): AdapterScanResult {
  return scanResult([
    rawRequest({
      workspaceHash: "c9c9",
      relativePath: CONTENT_FILE_A,
      source: "class-a",
      sessionId: CONTENT_SESSION_ID,
      requestId: "req-merge",
      timestamp: 1733000000000,
      modelId: "content-model-a",
      message: { text: PROMPT_ALPHA, parts: [{ kind: "text", text: PART_ALPHA }] },
      response: [{ value: RESPONSE_ALPHA }],
      result: { metadata: { toolCallRounds: [ROUND_ALPHA] } },
    }),
    rawRequest({
      workspaceHash: "c9c9",
      relativePath: CONTENT_FILE_B,
      source: "class-b",
      sessionId: CONTENT_SESSION_ID,
      requestId: "req-merge",
      timestamp: 1733000000000,
      modelId: "content-model-b",
      message: { text: PROMPT_BETA, parts: [{ kind: "text", text: PART_BETA }] },
      response: [{ kind: "thinking", value: REASONING_BETA }],
      result: { metadata: { toolCallRounds: [ROUND_BETA] } },
    }),
    rawRequest({
      workspaceHash: "c9c9",
      relativePath: CONTENT_FILE_A,
      source: "class-a",
      sessionId: CONTENT_SESSION_ID,
      requestId: "req-parts",
      timestamp: 1733000100000,
      modelId: "content-model-a",
      message: {
        parts: [
          { kind: "text", text: "synthetic-content-part-one" },
          { kind: "text", text: "synthetic-content-part-two" },
          { kind: "agent" },
        ],
      },
    }),
    rawRequest({
      workspaceHash: "c9c9",
      relativePath: CONTENT_FILE_A,
      source: "class-a",
      sessionId: CONTENT_SESSION_ID,
      requestId: "req-empty-first",
      timestamp: 1733000200000,
      modelId: "content-model-a",
      message: { text: "", parts: [] },
      response: [],
      result: { metadata: { toolCallRounds: [] } },
    }),
    rawRequest({
      workspaceHash: "c9c9",
      relativePath: CONTENT_FILE_B,
      source: "class-b",
      sessionId: CONTENT_SESSION_ID,
      requestId: "req-empty-first",
      timestamp: 1733000200000,
      modelId: "content-model-b",
      message: { parts: [{ kind: "slash" }] },
      response: [{ kind: "thinking", value: [] }],
      result: { metadata: { toolCallRounds: [ROUND_BETA] } },
    }),
    rawRequest({
      workspaceHash: "c9c9",
      relativePath: CONTENT_FILE_A,
      source: "class-a",
      sessionId: CONTENT_SESSION_ID,
      requestId: "req-reasoning",
      timestamp: 1733000400000,
      modelId: "content-model-b",
      response: [{ kind: "thinking", value: REASONING_ENTRY }],
      result: { metadata: { toolCallRounds: [ROUND_REASONING] } },
    }),
    rawRequest({
      workspaceHash: "c9c9",
      relativePath: CONTENT_FILE_A,
      source: "class-a",
      sessionId: CONTENT_SESSION_ID,
      requestId: "req-no-content",
      timestamp: 1733000500000,
      modelId: "content-model-a",
    }),
  ]);
}

function requestById(normalized: { requests: Request[] }, id: string): Request {
  const request = normalized.requests.find((candidate) => candidate.id === id);
  assert.ok(request, "request " + id + " must normalize");
  return request;
}

/** Entry value without narrowing every union member in each assertion. */
function entryValue(entry: RequestContentEntry | undefined): unknown {
  if (entry === undefined) return undefined;
  return "value" in entry ? entry.value : undefined;
}

test("retains the prompt from message.text and falls back to the joined parts", () => {
  const normalized = normalizeScan(contentScan());

  const merged = requestById(normalized, "req-merge");
  assert.ok(merged.content);
  assert.equal(merged.content.promptText, PROMPT_ALPHA, "message.text wins and the first row wins");
  assert.deepEqual(merged.content.promptParts, [{ kind: "text", text: PART_ALPHA }]);

  const partsOnly = requestById(normalized, "req-parts");
  assert.ok(partsOnly.content);
  assert.equal(
    partsOnly.content.promptText,
    "synthetic-content-part-one\nsynthetic-content-part-two",
    "parts[].text joined in order",
  );
  assert.deepEqual(
    partsOnly.content.promptParts.map((part) => ({ kind: part.kind, text: part.text })),
    [
      { kind: "text", text: "synthetic-content-part-one" },
      { kind: "text", text: "synthetic-content-part-two" },
      { kind: "agent", text: null },
    ],
    "kind-only parts are retained with no invented text",
  );

  const none = requestById(normalized, "req-no-content");
  assert.equal(none.content, null, "no carrier means no content object");
});

test("merges response entries and rounds first-non-null; a later patch never clobbers", () => {
  const normalized = normalizeScan(contentScan());
  assert.equal(
    normalized.requests.filter((request) => request.id === "req-merge").length,
    1,
    "the two rows normalize into one request",
  );

  const merged = requestById(normalized, "req-merge");
  assert.ok(merged.content);

  const entries = merged.content.responseEntries;
  assert.equal(entries.length, 1);
  assert.equal(entries[0]?.kind, undefined, "the Class A legacy carrier was kept");
  assert.equal(entryValue(entries[0]), RESPONSE_ALPHA);

  const rounds = merged.content.toolCallRounds;
  assert.equal(rounds.length, 1);
  assert.equal(rounds[0]?.id, "round-alpha");

  const serialized = JSON.stringify(merged.content);
  assert.equal(serialized.includes(PROMPT_BETA), false, "later prompt did not win");
  assert.equal(serialized.includes(PART_BETA), false, "later parts did not win");
  assert.equal(serialized.includes(REASONING_BETA), false, "later response did not win");
  assert.equal(serialized.includes("round-beta"), false, "later rounds did not win");
});

test("an empty-array carrier is absent while a string carrier is retained", () => {
  const normalized = normalizeScan(contentScan());
  const request = requestById(normalized, "req-empty-first");
  assert.ok(request.content);

  // Row A carried only empty carriers; row B's non-empty carriers won.
  assert.equal(request.content.promptText, null, "empty text is absent");
  assert.deepEqual(request.content.promptParts, [{ kind: "slash", text: null }]);
  assert.equal(request.content.responseEntries.length, 1);
  assert.deepEqual(entryValue(request.content.responseEntries[0]), []);
  assert.deepEqual(request.content.reasoningText, [], "the verified [] carries no reasoning text");
  assert.equal(request.content.toolCallRounds.length, 1);
  assert.equal(request.content.toolCallRounds[0]?.id, "round-beta");
});

test("tool rounds and reasoning text are carried losslessly", () => {
  const normalized = normalizeScan(contentScan());

  const merged = requestById(normalized, "req-merge");
  assert.ok(merged.content);
  assert.deepEqual(merged.content.toolCallRounds, [ROUND_ALPHA], "verified round keys survive");
  assert.equal(
    typeof merged.content.toolCallRounds[0]?.toolCalls?.[0]?.arguments,
    "string",
    "arguments stays the JSON-encoded string",
  );

  const reasoning = requestById(normalized, "req-reasoning");
  assert.ok(reasoning.content);
  assert.deepEqual(reasoning.content.toolCallRounds, [ROUND_REASONING]);
  assert.deepEqual(
    reasoning.content.reasoningText,
    [REASONING_ENTRY, REASONING_ROUND],
    "thinking entries first, then round thinking.text",
  );
  assert.equal(
    reasoning.content.toolCallRounds[0]?.thinking?.encrypted,
    "synthetic-opaque-reasoning-blob",
    "the opaque blob is retained but never interpreted",
  );
});

test("redactRequest emits content verbatim while titles and identifiers keep their postures", () => {
  const normalized = normalizeScan(contentScan());

  const merged = requestById(normalized, "req-merge");
  const redacted = redactRequest(merged);
  assert.deepEqual(redacted.content, merged.content, "content is byte-identical to the input");
  assert.equal(redacted.content?.promptText, PROMPT_ALPHA);
  assert.equal(
    entryValue(redacted.content?.responseEntries[0]),
    RESPONSE_ALPHA,
    "response text survives the gate verbatim",
  );

  // Identifiers stay verbatim only while id-shaped; free-form text stays keyed.
  assert.equal(redacted.id, "req-merge");
  assert.match(redactText(redacted.content?.promptText ?? ""), /^text [0-9a-f]{8}$/);

  const session = normalized.sessions.find((candidate) => candidate.id === CONTENT_SESSION_ID);
  assert.ok(session);
  const safe = redactSession(session);
  assert.equal(safe.title, CONTENT_TITLE, "a short title stays verbatim");
  assert.match(safe.initialLocation ?? "", /^location [0-9a-f]{8}$/);
  assert.match(safe.requesterUsername ?? "", /^user [0-9a-f]{8}$/);
  assert.equal(JSON.stringify(safe).includes(CONTENT_LOCATION), false);
  assert.equal(redactTitle(CONTENT_TITLE, "seed"), CONTENT_TITLE);
});

test("sanitizeExportPayload passes content subtrees and still scrubs everything else", () => {
  const view = buildViewData(normalizeScan(contentScan()), { generatedAt: FIXED_GENERATED_AT });
  const before = view.requests.find((request) => request.id === "req-merge");
  assert.ok(before?.content);

  const safe = sanitizeExportPayload(view);
  const after = safe.requests.find((request) => request.id === "req-merge");
  assert.deepEqual(after?.content, before.content, "the second pass is a no-op for content");

  const serialized = JSON.stringify(safe);
  assert.equal(serialized.includes(PROMPT_ALPHA), true, "content is displayed verbatim");
  assert.equal(serialized.includes(CONTENT_LOCATION), false, "location posture unchanged");
  assert.equal(serialized.includes(CONTENT_USER), false, "username posture unchanged");

  // The allowance is scoped to a content subtree: other free-form fields are
  // still replaced by a keyed placeholder.
  const tainted = safe.sessions[0] as unknown as Record<string, unknown>;
  tainted.message = "synthetic-content-hidden-body";
  const rescrubbed = sanitizeExportPayload(safe);
  const rescrubbedSession = rescrubbed.sessions[0] as unknown as Record<string, unknown>;
  assert.match(String(rescrubbedSession.message), /^text [0-9a-f]{8}$/);
});

test("the review digest stays content-free while content rides the request type", () => {
  const view = buildViewData(normalizeScan(contentScan()), { generatedAt: FIXED_GENERATED_AT });
  const session = view.sessions.find((candidate) => candidate.id === CONTENT_SESSION_ID);
  assert.ok(session);

  const requests = view.requests.filter((request) => request.sessionId === CONTENT_SESSION_ID);
  assert.ok(
    requests.some(
      (request) => request.content !== null && request.content.responseEntries.length > 0,
    ),
    "the fixture must carry content for the pin to mean anything",
  );

  const digest = buildSessionDigest(session, requests);
  for (const token of [
    PROMPT_ALPHA,
    PART_ALPHA,
    RESPONSE_ALPHA,
    REASONING_BETA,
    REASONING_ENTRY,
    REASONING_ROUND,
    ROUND_ALPHA_RESPONSE,
  ]) {
    assert.equal(digest.includes(token), false, "digest leaked content: " + token);
  }
});

test("virtual turn steps ride the content subtree verbatim and strip cleanly (card 015 Phase 2)", () => {
  const step = {
    id: "event-step-1",
    role: "tool" as const,
    timestamp: 1733000000000,
    text: asRedactable("synthetic-step-result"),
    reasoningText: null,
    toolName: asRedactable("synthetic-step-tool"),
    toolArguments: asRedactable('{"path":"synthetic/step"}'),
    toolSuccess: true,
  };
  const content = {
    promptText: null,
    promptParts: [],
    responseEntries: [],
    toolCallRounds: [],
    reasoningText: [],
    steps: [step],
    usageRows: 3,
  };
  const request: Request = {
    id: "turn-0000000000000000",
    sessionId: "cli-step-session",
    timestamp: 1733000000000,
    modelId: "content-model-a",
    timing: { firstProgressMs: null, totalElapsedMs: 10 },
    waitMs: null,
    usage: {
      promptTokens: 1,
      outputTokens: 1,
      totalTokens: 2,
      cachedTokens: null,
      reasoningTokens: null,
    },
    vote: null,
    content,
  };

  const redacted = redactRequest(request);
  assert.deepEqual(redacted.content, content, "steps pass the gate byte-identically");

  const view = buildViewData(
    {
      sessions: [],
      requests: [request],
      diagnostics: [],
      stats: { filesScanned: 0, jsonlLines: 0, skipped: 0 },
    },
    { generatedAt: FIXED_GENERATED_AT },
  );
  const safe = sanitizeExportPayload(view);
  assert.deepEqual(
    safe.requests[0]?.content,
    redacted.content,
    "the content subtree allowance covers the new step keys",
  );
  assert.equal(JSON.stringify(safe).includes("synthetic-step-result"), true);

  const stripped = stripExportContent(view);
  assert.equal(stripped.requests[0]?.content, null);
  assert.equal(JSON.stringify(stripped).includes("synthetic-step-result"), false);
});

