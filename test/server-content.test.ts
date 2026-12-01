import assert from "node:assert/strict";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { after, before, test } from "node:test";

import { startServer, type RunningServer } from "../src/server/index.ts";
import {
  CONTENT_MAX_RESPONSE_ENTRIES,
  CONTENT_PAGE_CHARS,
  CONTENT_PAGE_CHARS_MAX,
  CONTENT_PREVIEW_CHARS,
} from "../src/server/routes.ts";

/**
 * Content exposure verification (card 009 Phase 4).
 *
 * The detail route returns NO content by default; content is an explicit
 * `?content=1` opt-in with bounded previews, plus a char-paged sub-route. Every
 * scan targets a synthetic tree under a temporary directory; live VS Code
 * storage is never read (DR-10) and the server starts in-process on
 * `127.0.0.1:0` so tests never contend for a fixed port.
 */

const CONTENT_SESSION = "cccccccc-0000-4000-8000-00000000c001";
const CONTENT_SESSION_OTHER = "cccccccc-0000-4000-8000-00000000c003";
const CONTENT_HASH = "content-hash";
const RICH_REQUEST = "req-content-1";
const EMPTY_CONTENT_REQUEST = "req-content-2";
const SPACED_REQUEST = "raw request id with spaces";
const OTHER_REQUEST = "req-other-1";
const BULK_REQUEST = "req-content-3";
const BULK_PART = "<synthetic content bulk part>";
const BULK_PART_COUNT = 80;
const BULK_TOOL_CALL_COUNT = 120;

const ENTRY_PREFIX = "<synthetic content entry>";
const PROMPT_TAIL = "<synthetic content prompt tail>";
const REASONING_TAIL = "<synthetic content reasoning tail>";
const ROUND_RESPONSE_TAIL = "<synthetic content round response tail>";
const PROMPT_TEXT = `<synthetic content prompt> ${"p".repeat(9_000)} ${PROMPT_TAIL}`;
const REASONING_TEXT = `<synthetic content reasoning> ${"r".repeat(5_200)} ${REASONING_TAIL}`;
const ROUND_RESPONSE = `<synthetic content round response> ${"q".repeat(20_000)} ${ROUND_RESPONSE_TAIL}`;
const ROUND_THINKING = `<synthetic content round thinking> ${"k".repeat(6_100)}`;
const SUB_AGENT_MESSAGE = "<synthetic content sub agent>";
const TOOL_ID = "mcp_tool";
const TOOL_CALL_NAME = "read_file";
const TOOL_CALL_ARGS = '{"path":"<synthetic content path>"}';
const SPACED_PROMPT = "<synthetic content spaced prompt>";
const ENTRY_COUNT = 60;
const THINKING_INDEX = 4;
const SUB_AGENT_INDEX = 7;

/** Round text contract: response, reasoning, then tool names + JSON arguments. */
const ROUND_ZERO_TEXT = [ROUND_RESPONSE, TOOL_CALL_NAME, TOOL_CALL_ARGS].join("\n\n");
const ROUND_ONE_TEXT = ["short round", ROUND_THINKING].join("\n\n");

interface TextPreview {
  text: string;
  totalChars: number;
  truncated: boolean;
}

interface ResponseEntryPreview {
  index: number;
  kind: string | null;
  fromSubAgent: boolean;
  toolId: string | null;
  invocationMessage: TextPreview | null;
  value: TextPreview | null;
}

interface RoundPreview {
  index: number;
  response: TextPreview | null;
  thinking: TextPreview | null;
  toolCalls: Array<{ name: string | null; arguments: TextPreview | null }>;
  toolCallCount: number;
  toolCallsTruncated: boolean;
}

interface ContentPreview {
  promptText: TextPreview | null;
  promptParts: Array<{ kind: string | null; text: TextPreview | null }>;
  promptPartCount: number;
  promptPartsTruncated: boolean;
  responseEntries: ResponseEntryPreview[];
  responseEntryCount: number;
  responseEntriesTruncated: boolean;
  toolCallRounds: RoundPreview[];
  toolCallRoundCount: number;
  toolCallRoundsTruncated: boolean;
}

interface DetailRequest {
  id: string;
  sessionId: string;
  content?: ContentPreview | null;
}

interface DetailBody {
  session: { id: string };
  requests: DetailRequest[];
  metrics: { sessionId: string } | null;
}

interface ContentPageBody {
  sessionId: string;
  requestId: string;
  part: "prompt" | "response" | "invocation" | "round";
  index: number;
  offset: number;
  limit: number;
  text: string;
  totalChars: number;
  hasMore: boolean;
  nextOffset: number | null;
}

let tempRoot = "";
let scanRoot = "";
let tokenDir = "";
let app: RunningServer;
let sessionCookie = "";
let richRequestId = "";
let spacedRequestId = "";

before(async () => {
  tempRoot = await mkdtemp(join(tmpdir(), "vscode-copilot-content-"));
  scanRoot = join(tempRoot, "appdata", "Code", "User");
  tokenDir = join(tempRoot, "tokens");
  await mkdir(tokenDir, { recursive: true });

  await writeSnapshot({
    sessionId: CONTENT_SESSION,
    fileName: "content-session.json",
    requests: [
      {
        requestId: RICH_REQUEST,
        timestamp: 1741000000000,
        message: { parts: [{ kind: "text", text: PROMPT_TEXT }], text: PROMPT_TEXT },
        response: buildResponseEntries(),
        result: {
          timings: { firstProgress: 10, totalElapsed: 1_000 },
          metadata: {
            toolCallRounds: [
              {
                id: "round-0",
                response: ROUND_RESPONSE,
                toolCalls: [{ name: TOOL_CALL_NAME, arguments: TOOL_CALL_ARGS, id: "call-1" }],
                toolInputRetry: 0,
              },
              {
                id: "round-1",
                response: "short round",
                toolCalls: [],
                toolInputRetry: 0,
                thinking: { id: "think-1", text: ROUND_THINKING },
              },
              { id: "round-2", response: "", toolCalls: [], toolInputRetry: 0 },
            ],
          },
        },
        timeSpentWaiting: 4,
      },
      {
        requestId: EMPTY_CONTENT_REQUEST,
        timestamp: 1741000100000,
        result: { metadata: { toolCallRounds: [] } },
        timeSpentWaiting: 1,
      },
      {
        requestId: SPACED_REQUEST,
        timestamp: 1741000200000,
        message: { parts: [], text: SPACED_PROMPT },
        result: { metadata: { toolCallRounds: [] } },
        timeSpentWaiting: 1,
      },
      // Aggregate-bound fixture (review P2-3): 80 prompt parts and one round
      // with 120 tool calls must be capped exactly like entries/rounds.
      {
        requestId: BULK_REQUEST,
        timestamp: 1741000250000,
        message: {
          parts: Array.from({ length: BULK_PART_COUNT }, (_, index) => ({
            kind: "text",
            text: `${BULK_PART}${index}`,
          })),
        },
        result: {
          metadata: {
            toolCallRounds: [
              {
                id: "bulk-round",
                response: "",
                toolCalls: Array.from({ length: BULK_TOOL_CALL_COUNT }, (_, index) => ({
                  name: `tool_${index}`,
                  arguments: "{}",
                  id: `call-${index}`,
                })),
                toolInputRetry: 0,
              },
            ],
          },
        },
        timeSpentWaiting: 0,
      },
    ],
  });

  await writeSnapshot({
    sessionId: CONTENT_SESSION_OTHER,
    fileName: "content-session-other.json",
    requests: [
      {
        requestId: OTHER_REQUEST,
        timestamp: 1741000300000,
        message: { parts: [], text: "<synthetic content other prompt>" },
        result: { metadata: { toolCallRounds: [] } },
        timeSpentWaiting: 1,
      },
    ],
  });

  app = await startServer({
    host: "127.0.0.1",
    port: 0,
    root: scanRoot,
    uiDir: join(tempRoot, "dist", "ui"),
    tokenDir,
    log: () => undefined,
  });

  const login = await fetch(new URL("/login", app.url), {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ token: app.token }),
  });
  const setCookie = login.headers.get("set-cookie");
  assert.ok(setCookie !== null, "login must set the session cookie");
  sessionCookie = setCookie.split(";")[0] ?? "";

  // Resolve the redacted ids once: the sub-route only accepts the ids the
  // detail payload actually serves.
  const detail = await fetchDetail();
  richRequestId = findRequest(detail.body, RICH_REQUEST).id;
  const hashed = detail.body.requests.find((request) => request.id.startsWith("request-"));
  assert.ok(hashed !== undefined, "the non-id-shaped request id must fall back to a hash");
  spacedRequestId = hashed.id;
});

after(async () => {
  await app?.close();
  if (tempRoot.length > 0) {
    await rm(tempRoot, { recursive: true, force: true });
  }
});

function buildResponseEntries(): unknown[] {
  const entries: unknown[] = [];
  for (let index = 0; index < ENTRY_COUNT; index += 1) {
    if (index === THINKING_INDEX) {
      entries.push({
        kind: "thinking",
        id: "thinking-1",
        value: REASONING_TEXT,
        metadata: { vscodeReasoningDone: true },
      });
      continue;
    }
    if (index === SUB_AGENT_INDEX) {
      entries.push({
        kind: "toolInvocationSerialized",
        toolId: TOOL_ID,
        invocationMessage: SUB_AGENT_MESSAGE,
        fromSubAgent: true,
        isComplete: true,
      });
      continue;
    }
    entries.push({ kind: "markdown", value: `${ENTRY_PREFIX}${index}` });
  }
  return entries;
}

interface SnapshotRequestSpec {
  requestId: string;
  timestamp: number;
  message?: unknown;
  response?: unknown[];
  result?: unknown;
  timeSpentWaiting?: number;
}

async function writeSnapshot(spec: {
  sessionId: string;
  fileName: string;
  requests: SnapshotRequestSpec[];
}): Promise<void> {
  const snapshot = {
    __schemaVersion: 3,
    version: 3,
    sessionId: spec.sessionId,
    creationDate: 1741000000000,
    lastMessageDate: 1741001000000,
    customTitle: "synthetic content session",
    isImported: false,
    initialLocation: "<synthetic content location>",
    requesterUsername: "<synthetic content requester>",
    responderUsername: "<synthetic content responder>",
    requests: spec.requests.map((request) => ({
      requestId: request.requestId,
      timestamp: request.timestamp,
      modelId: "content-model",
      ...(request.message === undefined ? {} : { message: request.message }),
      ...(request.response === undefined ? {} : { response: request.response }),
      result: request.result ?? { metadata: { toolCallRounds: [] } },
      timeSpentWaiting: request.timeSpentWaiting ?? 0,
    })),
  };

  const destination = join(
    scanRoot,
    "workspaceStorage",
    CONTENT_HASH,
    "chatSessions",
    spec.fileName,
  );
  await mkdir(dirname(destination), { recursive: true });
  await writeFile(destination, `${JSON.stringify(snapshot, null, 2)}\n`, "utf8");
}

interface RequestOptions {
  cookie?: string;
}

async function get(path: string, options: RequestOptions = {}) {
  const headers: Record<string, string> = {};
  if (options.cookie !== undefined) headers.cookie = options.cookie;
  const response = await fetch(new URL(path, app.url), { headers, redirect: "manual" });
  const text = await response.text();
  return { response, text };
}

async function fetchDetail(query = ""): Promise<{ body: DetailBody; text: string }> {
  const { response, text } = await get(`/api/sessions/${CONTENT_SESSION}${query}`, {
    cookie: sessionCookie,
  });
  assert.equal(response.status, 200);
  return { body: JSON.parse(text) as DetailBody, text };
}

async function fetchPage(query: string): Promise<ContentPageBody> {
  const { response, text } = await get(
    `/api/sessions/${CONTENT_SESSION}/requests/${richRequestId}/content?${query}`,
    { cookie: sessionCookie },
  );
  assert.equal(response.status, 200, `page request must succeed: ${query}`);
  return JSON.parse(text) as ContentPageBody;
}

function findRequest(body: DetailBody, requestId: string): DetailRequest {
  const found = body.requests.find((request) => request.id === requestId);
  assert.ok(found !== undefined, `request ${requestId} must be in the detail payload`);
  return found;
}

test("canonical content constants match the display policy", () => {
  assert.equal(CONTENT_PREVIEW_CHARS, 4_000);
  assert.equal(CONTENT_MAX_RESPONSE_ENTRIES, 50);
  assert.equal(CONTENT_PAGE_CHARS, 16_000);
  assert.equal(CONTENT_PAGE_CHARS_MAX, 64_000);
});

test("detail without ?content returns zero content fields and no content text", async () => {
  const { body, text } = await fetchDetail();
  assert.equal(body.requests.length, 4);
  for (const request of body.requests) {
    assert.equal(
      Object.prototype.hasOwnProperty.call(request, "content"),
      false,
      `default detail must omit content for ${request.id}`,
    );
  }

  // No carrier text of any kind may reach the default payload.
  for (const raw of [
    "<synthetic content prompt>",
    "<synthetic content reasoning>",
    "<synthetic content round response>",
    "<synthetic content round thinking>",
    ENTRY_PREFIX,
    SUB_AGENT_MESSAGE,
    TOOL_CALL_ARGS,
    SPACED_PROMPT,
  ]) {
    assert.equal(text.includes(raw), false, `default detail leaked content: ${raw}`);
  }

  // Only the literal `content=1` opts in (back-compat for any other value).
  for (const query of ["?content=0", "?content=true", "?content="]) {
    const other = await fetchDetail(query);
    for (const request of other.body.requests) {
      assert.equal(
        Object.prototype.hasOwnProperty.call(request, "content"),
        false,
        `${query} must not enable content`,
      );
    }
  }
});

test("?content=1 returns bounded previews with exact totals and honest flags", async () => {
  const { body, text } = await fetchDetail("?content=1");
  const rich = findRequest(body, RICH_REQUEST);
  const content = rich.content;
  assert.ok(content !== null && content !== undefined, "rich request must carry a preview");

  // Prompt: bounded text, exact source length, truncation flag.
  assert.ok(content.promptText !== null);
  assert.equal(content.promptText.text, PROMPT_TEXT.slice(0, CONTENT_PREVIEW_CHARS));
  assert.equal(content.promptText.text.length, CONTENT_PREVIEW_CHARS);
  assert.equal(content.promptText.totalChars, PROMPT_TEXT.length);
  assert.equal(content.promptText.truncated, true);
  assert.deepEqual(content.promptParts, [
    { kind: "text", text: { text: PROMPT_TEXT.slice(0, CONTENT_PREVIEW_CHARS), totalChars: PROMPT_TEXT.length, truncated: true } },
  ]);
  assert.equal(content.promptPartCount, 1, "the exact pre-cap part count is reported");
  assert.equal(content.promptPartsTruncated, false);

  // Response entries: 50 returned of 60, with the exact pre-cap count.
  assert.equal(content.responseEntries.length, CONTENT_MAX_RESPONSE_ENTRIES);
  assert.equal(content.responseEntryCount, ENTRY_COUNT);
  assert.equal(content.responseEntriesTruncated, true);
  const first = content.responseEntries[0];
  assert.ok(first !== undefined);
  assert.equal(first.index, 0);
  assert.equal(first.kind, "markdown");
  assert.equal(first.fromSubAgent, false);
  assert.equal(first.toolId, null);
  assert.deepEqual(first.value, {
    text: `${ENTRY_PREFIX}0`,
    totalChars: `${ENTRY_PREFIX}0`.length,
    truncated: false,
  });

  // Reasoning rides its `thinking` carrier and is itself truncated honestly.
  const thinking = content.responseEntries.find((entry) => entry.index === THINKING_INDEX);
  assert.ok(thinking !== undefined);
  assert.equal(thinking.kind, "thinking");
  assert.ok(thinking.value !== null);
  assert.equal(thinking.value.text.length, CONTENT_PREVIEW_CHARS);
  assert.equal(thinking.value.totalChars, REASONING_TEXT.length);
  assert.equal(thinking.value.truncated, true);

  // A sub-agent carrier is an ordinary entry with the marker and tool id.
  const subAgent = content.responseEntries.find((entry) => entry.index === SUB_AGENT_INDEX);
  assert.ok(subAgent !== undefined);
  assert.equal(subAgent.kind, "toolInvocationSerialized");
  assert.equal(subAgent.fromSubAgent, true);
  assert.equal(subAgent.toolId, TOOL_ID);
  assert.deepEqual(subAgent.invocationMessage, {
    text: SUB_AGENT_MESSAGE,
    totalChars: SUB_AGENT_MESSAGE.length,
    truncated: false,
  });
  assert.equal(subAgent.value, null);

  // Tool rounds: bounded arrays with exact counts and per-field previews.
  assert.equal(content.toolCallRounds.length, 3);
  assert.equal(content.toolCallRoundCount, 3);
  assert.equal(content.toolCallRoundsTruncated, false);
  assert.equal(content.toolCallRounds[0]?.toolCallCount, 1);
  assert.equal(content.toolCallRounds[0]?.toolCallsTruncated, false);
  const roundZero = content.toolCallRounds[0];
  assert.ok(roundZero !== undefined);
  assert.ok(roundZero.response !== null);
  assert.equal(roundZero.response.text.length, CONTENT_PREVIEW_CHARS);
  assert.equal(roundZero.response.totalChars, ROUND_RESPONSE.length);
  assert.equal(roundZero.response.truncated, true);
  assert.equal(roundZero.thinking, null);
  assert.equal(roundZero.toolCalls.length, 1);
  assert.equal(roundZero.toolCalls[0]?.name, TOOL_CALL_NAME);
  assert.deepEqual(roundZero.toolCalls[0]?.arguments, {
    text: TOOL_CALL_ARGS,
    totalChars: TOOL_CALL_ARGS.length,
    truncated: false,
  });
  const roundOne = content.toolCallRounds[1];
  assert.ok(roundOne !== undefined);
  assert.ok(roundOne.thinking !== null);
  assert.equal(roundOne.thinking.totalChars, ROUND_THINKING.length);
  assert.equal(roundOne.thinking.truncated, true);
  assert.equal(roundOne.response?.text, "short round");

  // A request with no retained content reports `null`, never an invented shape.
  assert.equal(findRequest(body, EMPTY_CONTENT_REQUEST).content, null);

  // The preview is bounded: text beyond the cap never rides the detail payload.
  assert.equal(text.includes(PROMPT_TAIL), false, "prompt text beyond the cap is not previewed");
  assert.equal(text.includes(ROUND_RESPONSE_TAIL), false, "round text beyond the cap is not previewed");
  assert.equal(text.includes(REASONING_TAIL), false, "reasoning beyond the cap is not previewed");
});

test("the aggregate ?content=1 preview caps prompt parts and round tool calls", async () => {
  const { body, text } = await fetchDetail("?content=1");
  const bulk = findRequest(body, BULK_REQUEST);
  const content = bulk.content;
  assert.ok(content !== null && content !== undefined, "bulk request must carry a preview");

  // 80 prompt parts: at most 50 ride the payload, with the exact count + flag.
  assert.equal(content.promptParts.length, CONTENT_MAX_RESPONSE_ENTRIES);
  assert.equal(content.promptPartCount, BULK_PART_COUNT);
  assert.equal(content.promptPartsTruncated, true);

  // 120 tool calls in one round: same cap, same honesty fields.
  const round = content.toolCallRounds[0];
  assert.ok(round !== undefined);
  assert.equal(round.toolCalls.length, CONTENT_MAX_RESPONSE_ENTRIES);
  assert.equal(round.toolCallCount, BULK_TOOL_CALL_COUNT);
  assert.equal(round.toolCallsTruncated, true);

  // Count + marker are on the wire; the hidden tail never rides the payload.
  assert.ok(text.includes(`"promptPartCount":${BULK_PART_COUNT}`));
  assert.ok(text.includes(`"promptPartsTruncated":true`));
  assert.ok(text.includes(`"toolCallCount":${BULK_TOOL_CALL_COUNT}`));
  assert.ok(text.includes(`"toolCallsTruncated":true`));
  assert.equal(text.includes("tool_49"), true, "the last previewed call is present");
  assert.equal(text.includes("tool_119"), false, "the capped tail is absent");
});

test("paged content sub-route advances the cursor and ends with hasMore false", async () => {
  const first = await fetchPage("part=prompt&offset=0&limit=5000");
  assert.equal(first.part, "prompt");
  assert.equal(first.index, 0);
  assert.equal(first.offset, 0);
  assert.equal(first.limit, 5_000);
  assert.equal(first.text, PROMPT_TEXT.slice(0, 5_000));
  assert.equal(first.totalChars, PROMPT_TEXT.length);
  assert.equal(first.hasMore, true);
  assert.equal(first.nextOffset, 5_000);

  const second = await fetchPage(`part=prompt&offset=${first.nextOffset ?? 0}`);
  assert.equal(second.offset, 5_000);
  assert.equal(second.limit, CONTENT_PAGE_CHARS);
  assert.equal(second.text, PROMPT_TEXT.slice(5_000));
  assert.equal(second.hasMore, false);
  assert.equal(second.nextOffset, null);

  // Default part is the prompt carrier.
  const defaulted = await fetchPage("offset=0&limit=10");
  assert.equal(defaulted.part, "prompt");
  assert.equal(defaulted.text, PROMPT_TEXT.slice(0, 10));

  const responsePage = await fetchPage("part=response&index=0");
  assert.equal(responsePage.part, "response");
  assert.equal(responsePage.text, `${ENTRY_PREFIX}0`);
  assert.equal(responsePage.totalChars, `${ENTRY_PREFIX}0`.length);
  assert.equal(responsePage.hasMore, false);
  assert.equal(responsePage.nextOffset, null);

  // The invocation carrier is addressable on its own (review P2-2): the
  // preview's `invocationMessage` label must have a real path to full text.
  const invocationPage = await fetchPage(`part=invocation&index=${SUB_AGENT_INDEX}`);
  assert.equal(invocationPage.part, "invocation");
  assert.equal(invocationPage.index, SUB_AGENT_INDEX);
  assert.equal(invocationPage.text, SUB_AGENT_MESSAGE);
  assert.equal(invocationPage.totalChars, SUB_AGENT_MESSAGE.length);
  assert.equal(invocationPage.hasMore, false);
  assert.equal(invocationPage.nextOffset, null);

  // No invocation message pages an empty body, mirroring the response carrier.
  const emptyInvocation = await fetchPage("part=invocation&index=0");
  assert.equal(emptyInvocation.text, "");
  assert.equal(emptyInvocation.totalChars, 0);
  assert.equal(emptyInvocation.hasMore, false);

  // A round pages its whole displayable text in source order.
  const roundFirst = await fetchPage("part=round&index=0&limit=8000");
  assert.equal(roundFirst.text, ROUND_ZERO_TEXT.slice(0, 8_000));
  assert.equal(roundFirst.totalChars, ROUND_ZERO_TEXT.length);
  assert.equal(roundFirst.hasMore, true);
  assert.equal(roundFirst.nextOffset, 8_000);

  const roundSecond = await fetchPage(`part=round&index=0&offset=${roundFirst.nextOffset ?? 0}&limit=8000`);
  assert.equal(roundSecond.text, ROUND_ZERO_TEXT.slice(8_000, 16_000));
  assert.equal(roundSecond.hasMore, true);

  const roundLast = await fetchPage(`part=round&index=0&offset=${roundSecond.nextOffset ?? 0}`);
  assert.equal(roundLast.text, ROUND_ZERO_TEXT.slice(16_000));
  assert.equal(roundLast.hasMore, false);
  assert.equal(roundLast.nextOffset, null);
  assert.equal(
    roundFirst.text + roundSecond.text + roundLast.text,
    ROUND_ZERO_TEXT,
    "concatenated pages must equal the source",
  );

  const roundOne = await fetchPage("part=round&index=1");
  assert.equal(roundOne.text, ROUND_ONE_TEXT);
});

test("the sub-route clamps hostile paging input like the list precedent", async () => {
  const negativeOffset = await fetchPage("part=prompt&offset=-1&limit=10");
  assert.equal(negativeOffset.offset, 0);
  assert.equal(negativeOffset.text, PROMPT_TEXT.slice(0, 10));

  const nonNumericOffset = await fetchPage("part=prompt&offset=abc&limit=10");
  assert.equal(nonNumericOffset.offset, 0);

  const zeroLimit = await fetchPage("part=prompt&offset=0&limit=0");
  assert.equal(zeroLimit.limit, 1);
  assert.equal(zeroLimit.text, PROMPT_TEXT.slice(0, 1));

  const negativeLimit = await fetchPage("part=prompt&offset=0&limit=-9");
  assert.equal(negativeLimit.limit, 1);

  const hugeLimit = await fetchPage("part=prompt&offset=0&limit=999999999");
  assert.equal(hugeLimit.limit, CONTENT_PAGE_CHARS_MAX);
  assert.equal(hugeLimit.text, PROMPT_TEXT);

  const hugeOffset = await fetchPage("part=prompt&offset=999999999");
  assert.equal(hugeOffset.offset, PROMPT_TEXT.length);
  assert.equal(hugeOffset.text, "");
  assert.equal(hugeOffset.hasMore, false);
  assert.equal(hugeOffset.nextOffset, null);

  // `index` is clamped to >= 0, so a negative index selects the first carrier.
  const negativeIndex = await fetchPage("part=response&index=-1");
  assert.equal(negativeIndex.index, 0);
  assert.equal(negativeIndex.text, `${ENTRY_PREFIX}0`);
});

test("404s unknown selectors with a structural error that echoes nothing", async () => {
  assert.match(
    spacedRequestId,
    /^request-[0-9a-f]{8}$/,
    "a non-id-shaped request id falls back to the hashed request id",
  );

  const cases = [
    `/api/sessions/does-not-exist/requests/${richRequestId}/content`,
    `/api/sessions/${CONTENT_SESSION}/requests/does-not-exist/content`,
    // A request id from another session must not resolve under this session.
    `/api/sessions/${CONTENT_SESSION}/requests/${OTHER_REQUEST}/content`,
    `/api/sessions/${CONTENT_SESSION}/requests/${richRequestId}/content?part=bogus`,
    `/api/sessions/${CONTENT_SESSION}/requests/${richRequestId}/content?part=response&index=9999`,
    `/api/sessions/${CONTENT_SESSION}/requests/${richRequestId}/content?part=round&index=99`,
    `/api/sessions/${CONTENT_SESSION}/requests/${richRequestId}/content?part=invocation&index=9999`,
    `/api/sessions/${CONTENT_SESSION}/requests/${richRequestId}/content?part=prompt&index=1`,
    // The raw (unredacted) request id is not addressable: DR-3's id gate holds.
    `/api/sessions/${CONTENT_SESSION}/requests/${encodeURIComponent(SPACED_REQUEST)}/content`,
  ];
  for (const path of cases) {
    const { response, text } = await get(path, { cookie: sessionCookie });
    assert.equal(response.status, 404, `${path} must be a 404`);
    assert.equal(text.trim(), '{"error":"not_found"}', "errors carry no id, length or content");
  }

  // The hashed id from the payload IS addressable.
  const hashed = await get(
    `/api/sessions/${CONTENT_SESSION}/requests/${spacedRequestId}/content?part=prompt`,
    { cookie: sessionCookie },
  );
  assert.equal(hashed.response.status, 200);
  assert.equal((JSON.parse(hashed.text) as ContentPageBody).text, SPACED_PROMPT);
});

test("both content surfaces require the session cookie", async () => {
  const paths = [
    `/api/sessions/${CONTENT_SESSION}?content=1`,
    `/api/sessions/${CONTENT_SESSION}/requests/${richRequestId}/content?part=prompt`,
  ];
  // Flip the final hex nibble to its counterpart: reusing `0` verbatim is a
  // no-op whenever the cookie already ends in `0`, so the signature could pass.
  const tamperedCookie = `${sessionCookie.slice(0, -1)}${sessionCookie.endsWith("0") ? "1" : "0"}`;
  for (const path of paths) {
    const anonymous = await get(path);
    assert.equal(anonymous.response.status, 401, `${path} must be gated`);
    assert.deepEqual(JSON.parse(anonymous.text), { error: "unauthorized" });

    const tampered = await get(path, { cookie: tamperedCookie });
    assert.equal(tampered.response.status, 401, `${path} must reject a tampered cookie`);
  }
});

test("serves the paged content only for the request's own session", async () => {
  const other = await get(`/api/sessions/${CONTENT_SESSION_OTHER}`, { cookie: sessionCookie });
  const otherBody = JSON.parse(other.text) as DetailBody;
  const otherRequest = findRequest(otherBody, OTHER_REQUEST);

  const crossSession = await get(
    `/api/sessions/${CONTENT_SESSION}/requests/${otherRequest.id}/content?part=prompt`,
    { cookie: sessionCookie },
  );
  assert.equal(crossSession.response.status, 404);

  const own = await get(
    `/api/sessions/${CONTENT_SESSION_OTHER}/requests/${otherRequest.id}/content?part=prompt`,
    { cookie: sessionCookie },
  );
  assert.equal(own.response.status, 200);
  assert.equal(
    (JSON.parse(own.text) as ContentPageBody).text,
    "<synthetic content other prompt>",
  );
});


/* ------------------------------------------------ export content (009 P6) */

async function postJson(path: string, body: unknown, options: RequestOptions = {}) {
  const headers: Record<string, string> = { "content-type": "application/json" };
  if (options.cookie !== undefined) headers.cookie = options.cookie;
  const response = await fetch(new URL(path, app.url), {
    method: "POST",
    headers,
    body: JSON.stringify(body),
  });
  const text = await response.text();
  return { response, text };
}

interface ExportEnvelope {
  filename: string;
  contentType: string;
  body: string;
}

/** Carrier text without angle brackets so HTML escaping cannot hide a leak. */
const EXPORT_CONTENT_TOKENS = [
  "synthetic content prompt",
  "synthetic content reasoning",
  "synthetic content round response",
  "synthetic content round thinking",
  "synthetic content entry",
  "synthetic content sub agent",
  "synthetic content path",
  "synthetic content spaced prompt",
] as const;

test("exports include retained content by default in every format", async () => {
  const markdown = await postJson("/api/export", { format: "markdown" }, { cookie: sessionCookie });
  assert.equal(markdown.response.status, 200);
  const markdownBody = (JSON.parse(markdown.text) as ExportEnvelope).body;
  assert.ok(markdownBody.includes("## Session content"));
  assert.ok(markdownBody.includes("synthetic content prompt"));
  assert.ok(markdownBody.includes("synthetic content round response"));

  const html = await postJson("/api/export", { format: "html" }, { cookie: sessionCookie });
  assert.equal(html.response.status, 200);
  const htmlBody = (JSON.parse(html.text) as ExportEnvelope).body;
  assert.ok(htmlBody.includes("<h2>Session content</h2>"));
  assert.ok(htmlBody.includes("&lt;synthetic content prompt&gt;"));
  assert.equal(/<script\b/i.test(htmlBody), false);

  const json = await postJson("/api/export", { format: "json" }, { cookie: sessionCookie });
  assert.equal(json.response.status, 200);
  const jsonBody = (JSON.parse(json.text) as ExportEnvelope).body;
  const payload = JSON.parse(jsonBody) as {
    requests: Array<{ id: string; content?: { promptText?: string | null } | null }>;
  };
  const rich = payload.requests.find((request) => request.id === RICH_REQUEST);
  assert.ok(rich?.content);
  assert.ok((rich.content.promptText ?? "").startsWith("<synthetic content prompt>"));
});

test("content: omit strips content from every export format", async () => {
  for (const format of ["html", "markdown", "json"] as const) {
    const { response, text } = await postJson(
      "/api/export",
      { format, content: "omit" },
      { cookie: sessionCookie },
    );
    assert.equal(response.status, 200, `omit export ${format} must succeed`);
    const body = (JSON.parse(text) as ExportEnvelope).body;
    for (const token of EXPORT_CONTENT_TOKENS) {
      assert.equal(body.includes(token), false, `${format} leaked ${token}`);
    }
    if (format === "json") {
      const payload = JSON.parse(body) as { requests: Array<Record<string, unknown>> };
      for (const request of payload.requests) {
        assert.equal(
          Object.prototype.hasOwnProperty.call(request, "content"),
          false,
          "an omitted export carries no content key at all",
        );
      }
    } else {
      assert.equal(body.includes("Session content"), false, "no empty content section remains");
    }
  }
});

test("invalid content values are rejected without echoing the client value", async () => {
  for (const content of ["", "INCLUDE", "strip", true, 1, null]) {
    const { response, text } = await postJson(
      "/api/export",
      { format: "json", content },
      { cookie: sessionCookie },
    );
    assert.equal(response.status, 400, `content=${String(content)} must be rejected`);
    assert.deepEqual(JSON.parse(text), { error: "invalid_content" });
    if (typeof content === "string" && content.length > 0) {
      assert.equal(text.includes(content), false, "the error must not echo the client value");
    }
  }
});

test("both export modes stay behind the session cookie", async () => {
  for (const body of [
    { format: "json" },
    { format: "html", content: "omit" },
    { format: "markdown", content: "include" },
  ]) {
    const { response, text } = await postJson("/api/export", body);
    assert.equal(response.status, 401, "anonymous exports must be refused");
    assert.deepEqual(JSON.parse(text), { error: "unauthorized" });
  }
});
