import assert from "node:assert/strict";
import { test } from "node:test";

import type {
  AdapterScanResult,
  RawRequestRow,
  RawResponseEntry,
  RawSession,
  RawToolCallRound,
} from "../src/adapter/index.ts";
import { buildViewData, normalizeScan } from "../src/core/index.ts";
// The policy is core-owned (review P3-4); this suite keeps its name but
// pins the core module so the server alias can never carry logic again.
import {
  CONTENT_EXPORT_MAX_CHARS,
  capExportContent,
  composeExportDocument,
  stripExportContent,
} from "../src/core/index.ts";

/**
 * Card 009 Phase 6 export content policy (docs/content-display-policy.md § 4).
 *
 * Pure document composition: no server, no network, no live storage (DR-10).
 * Strings are unique synthetic tags so a leak assertion cannot pass by
 * accident, and no assertion message reproduces stored content (DR-2).
 */

const FIXED_GENERATED_AT = "2026-12-02T00:00:00.000Z";

const SESSION_ID = "e6e6e6e6-6666-4666-8666-e6e6e6e6e6e6";
const FILE = "workspaceStorage/e6e6/chatSessions/export.json";

const PROMPT_HEAD = "<synthetic export prompt>";
const LONG_PROMPT = `${PROMPT_HEAD} ${"p".repeat(CONTENT_EXPORT_MAX_CHARS + 6_000)}`;
const LONG_ROUND = `<synthetic export round> ${"r".repeat(CONTENT_EXPORT_MAX_CHARS + 1_000)}`;
const HOSTILE_HTML = '<script>alert("x")</script><img src=x onerror=alert(1)>';
/** A persisted label that would become a live link if emitted unescaped. */
const HOSTILE_LABEL = "x](https://evil)";
/** A session title that would go live in the metric-report tables unescaped. */
const HOSTILE_TITLE = "x](https://evil) *bold* `code`";
const HOSTILE_TITLE_ESCAPED = "x\\](https://evil) \\*bold\\* \\`code\\`";
const FENCED_BODY = "alpha\n```\nbeta\n````\ngamma";
const SHORT_REASONING = "<synthetic export reasoning>";
const ARGS = '{"path":"<synthetic export path>","code":"a```b"}';

const LONG_ROUND_STRUCT: RawToolCallRound = {
  id: "round-long",
  response: LONG_ROUND,
  toolCalls: [{ name: "read_file", arguments: ARGS, id: "call-1" }],
  toolInputRetry: 0,
};

function rawSession(): RawSession {
  return {
    sizeBytes: 1,
    source: "class-a",
    workspaceHash: "e6e6",
    relativePath: FILE,
    sessionId: SESSION_ID,
    creationDate: 1742000000000,
    lastMessageDate: 1742000300000,
    customTitle: "synthetic export session",
    initialLocation: "<synthetic export location>",
    requesterUsername: "<synthetic export requester>",
    responderUsername: "<synthetic export responder>",
  };
}

function rawRequest(
  requestId: string,
  timestamp: number,
  overrides: Partial<RawRequestRow> = {},
): RawRequestRow {
  return {
    sizeBytes: 1,
    source: "class-a",
    workspaceHash: "e6e6",
    relativePath: FILE,
    sessionId: SESSION_ID,
    requestId,
    timestamp,
    modelId: "export-model",
    ...overrides,
  };
}

function exportScan(): AdapterScanResult {
  return {
    sessions: [rawSession()],
    requests: [
      rawRequest("exp-long", 1742000000000, {
        message: { text: LONG_PROMPT, parts: [{ kind: "text", text: LONG_PROMPT }] },
        result: { metadata: { toolCallRounds: [LONG_ROUND_STRUCT] } },
      }),
      rawRequest("exp-hostile", 1742000100000, {
        message: { text: "hostile prompt", parts: [{ kind: "text", text: "hostile prompt" }] },
        response: [
          { value: HOSTILE_HTML },
          { kind: "thinking", value: SHORT_REASONING },
          { kind: "toolInvocationSerialized", invocationMessage: FENCED_BODY, fromSubAgent: true },
        ],
      }),
      rawRequest("exp-label", 1742000250000, {
        message: { text: "label prompt", parts: [{ kind: "text", text: "label prompt" }] },
        // A drifted persisted kind (hostile by construction): DR-11 keeps
        // it, so the label escaper must neutralise it.
        response: [
          { kind: HOSTILE_LABEL, value: "<synthetic label body>" } as unknown as RawResponseEntry,
        ],
        result: {
          metadata: {
            toolCallRounds: [
              {
                id: "round-label",
                response: "",
                toolCalls: [{ name: HOSTILE_LABEL, arguments: "{}", id: "call-label" }],
                toolInputRetry: 0,
              },
            ],
          },
        },
      }),
      rawRequest("exp-empty", 1742000200000),
    ],
    diagnostics: [],
    stats: { filesScanned: 1, jsonlLines: 0, skipped: 0 },
  };
}

function exportPayload() {
  return buildViewData(normalizeScan(exportScan()), { generatedAt: FIXED_GENERATED_AT });
}

/**
 * The doc's lines that sit OUTSIDE any fenced block. Stored content is fenced,
 * so a `](` inside a body is inert text and must not be asserted against
 * (review P3 polish): only unfenced prose can become a live Markdown link.
 */
function outsideFenceLines(markdown: string): string[] {
  const lines: string[] = [];
  let fence: string | null = null;
  for (const line of markdown.split("\n")) {
    const run = /^(`{3,})/.exec(line);
    if (fence === null) {
      if (run !== null) {
        fence = run[1] ?? null;
        continue;
      }
      lines.push(line);
    } else if (run !== null && (run[1]?.length ?? 0) >= fence.length) {
      fence = null;
    }
  }
  return lines;
}

function requestFrom(json: string, id: string): Record<string, unknown> {
  const parsed = JSON.parse(json) as { requests: Array<Record<string, unknown>> };
  const request = parsed.requests.find((candidate) => candidate.id === id);
  assert.ok(request !== undefined, "request " + id + " must be exported");
  return request;
}

const marker = `[truncated: showing ${CONTENT_EXPORT_MAX_CHARS} of `;
const LONG_MARKER = `${marker}${LONG_PROMPT.length} chars]`;
const ROUND_MARKER = `${marker}${LONG_ROUND.length} chars]`;

test("default exports carry content in Markdown, HTML and JSON", () => {
  const payload = exportPayload();

  const markdown = composeExportDocument("markdown", payload);
  assert.ok(markdown.includes("## Session content"));
  assert.ok(markdown.includes(PROMPT_HEAD), "the prompt body rides the Markdown export");
  assert.ok(markdown.includes("hostile prompt"));
  assert.ok(markdown.includes(SHORT_REASONING));
  assert.ok(markdown.includes("_Tool call: read\\_file_"), "the tool label is escaped, not a live italic span source");

  const html = composeExportDocument("html", payload);
  assert.ok(html.includes("<h2>Session content</h2>"));
  assert.ok(html.includes("synthetic export prompt"));
  assert.ok(html.includes("&lt;script&gt;alert(&quot;x&quot;)&lt;/script&gt;"));

  const json = composeExportDocument("json", payload);
  const prompt = requestFrom(json, "exp-long").content as { promptText: string };
  assert.ok(prompt.promptText.startsWith(PROMPT_HEAD), "JSON carries the prompt by default");
});

test("each text carrier is capped at 64 000 chars with an honest marker", () => {
  const markdown = composeExportDocument("markdown", exportPayload());
  assert.ok(markdown.includes(LONG_MARKER), "the prompt truncation marker names the original size");
  assert.ok(markdown.includes(ROUND_MARKER), "the round response is capped per carrier");

  const html = composeExportDocument("html", exportPayload());
  assert.ok(html.includes(LONG_MARKER));

  const json = composeExportDocument("json", exportPayload());
  const content = requestFrom(json, "exp-long").content as {
    promptText: string;
    toolCallRounds: Array<{ response: string }>;
  };
  assert.equal(
    content.promptText.slice(0, CONTENT_EXPORT_MAX_CHARS),
    LONG_PROMPT.slice(0, CONTENT_EXPORT_MAX_CHARS),
    "the cap keeps exactly the first 64 000 chars",
  );
  assert.ok(content.promptText.endsWith(LONG_MARKER));
  assert.ok(
    content.toolCallRounds[0]?.response.endsWith(ROUND_MARKER),
    "the cap is per carrier, not per export total",
  );
  assert.ok(json.length > CONTENT_EXPORT_MAX_CHARS * 2, "both carriers survive the cap");
});

test("content at or below the cap is exported byte-identically", () => {
  const payload = exportPayload();
  const capped = capExportContent(payload);
  for (const request of capped.requests) {
    if (request.id === "exp-long") continue;
    const original = payload.requests.find((candidate) => candidate.id === request.id);
    assert.deepEqual(request.content, original?.content, "short content is untouched");
  }

  const json = composeExportDocument("json", payload);
  const entries = requestFrom(json, "exp-hostile").content as {
    responseEntries: Array<{ value?: string }>;
  };
  assert.equal(entries.responseEntries[0]?.value, HOSTILE_HTML);
});

/**
 * MEDIUM-2 sibling pin: `capContentValue` copies content keys one by one. A
 * `__proto__` key from parsed JSON is an OWN enumerable property, so a plain
 * `capped[key] = value` assignment would rewrite `capped`'s [[Prototype]] and
 * silently drop the key. The copy must define an own property instead; normal
 * keys keep their value and order.
 */
test("capExportContent copies an own __proto__ content key without hijacking the prototype (MEDIUM-2 sibling)", () => {
  const payload = exportPayload();
  const request = payload.requests.find((candidate) => candidate.id === "exp-hostile");
  assert.ok(request, "the fixture must carry the hostile request");

  // JSON.parse creates a real own `__proto__` data property (unlike an object
  // literal, where it would already set the prototype).
  const hostile = JSON.parse(
    '{"__proto__":{"polluted":"yes"},"promptText":"plain text","responseText":"plain reply"}',
  ) as Record<string, unknown>;
  assert.equal(Object.hasOwn(hostile, "__proto__"), true, "the fixture must carry an own key");
  (request as unknown as Record<string, unknown>).content = hostile;

  const capped = capExportContent(payload);
  const content = capped.requests.find((candidate) => candidate.id === "exp-hostile")?.content as
    | Record<string, unknown>
    | null
    | undefined;
  assert.ok(content);
  assert.equal(
    Object.getPrototypeOf(content),
    Object.prototype,
    "an own __proto__ key must not become the capped object's prototype",
  );
  assert.equal((content as { polluted?: unknown }).polluted, undefined, "nothing is inherited");
  assert.equal(Object.hasOwn(content, "__proto__"), true, "the key itself is copied verbatim");
  assert.equal(content.promptText, "plain text", "normal keys still round-trip");
  assert.equal(content.responseText, "plain reply");
  assert.deepEqual(Object.keys(content), ["__proto__", "promptText", "responseText"]);
});

test("stored content stays inert: HTML escaped, Markdown fenced past embedded runs", () => {
  const payload = exportPayload();

  const html = composeExportDocument("html", payload);
  assert.equal(/<script\b/i.test(html), false, "no live script element");
  assert.equal(/<img\b/i.test(html), false, "no live image element");
  assert.ok(html.includes("&lt;img src=x onerror=alert(1)&gt;"));

  const markdown = composeExportDocument("markdown", payload);
  // The hostile entry value contains "```" and "````": the fence must be
  // five backticks so the body can never close its own block.
  assert.ok(markdown.includes("\n`````text\n"), "the fence outruns every embedded run");
  assert.ok(markdown.includes("\n`````\n"), "the longer fence also closes the block");
  assert.ok(markdown.includes("gamma"));
});

test("stripExportContent removes content from every format without stubs", () => {
  const stripped = stripExportContent(exportPayload());

  const markdown = composeExportDocument("markdown", stripped);
  const html = composeExportDocument("html", stripped);
  for (const output of [markdown, html]) {
    assert.equal(output.includes("Session content"), false, "no empty content section is left");
    assert.equal(output.includes("synthetic export prompt"), false);
    assert.equal(output.includes("synthetic export reasoning"), false);
    assert.equal(output.includes("truncated"), false, "no truncation stub either");
  }

  const json = composeExportDocument("json", stripped);
  const parsed = JSON.parse(json) as { requests: Array<Record<string, unknown>> };
  assert.equal(parsed.requests.length, 4);
  for (const request of parsed.requests) {
    assert.equal(
      Object.prototype.hasOwnProperty.call(request, "content"),
      false,
      "the content key is stripped entirely, not set to null",
    );
  }
  assert.equal(json.includes(PROMPT_HEAD), false);
});

test("content: include carries the step carrier and omit strips it (card 015 Phase 3)", () => {
  const payload = exportPayload();
  const request = payload.requests.find((candidate) => candidate.id === "exp-long");
  assert.ok(request?.content, "the long fixture request must carry content");
  const STEP_TEXT = "<synthetic export step text>";
  const STEP_ARGS = '{"path":"<synthetic export step path>"}';
  request.content.steps = [
    {
      id: "step-1",
      role: "user",
      timestamp: 1742000000000,
      text: STEP_TEXT,
      reasoningText: null,
      toolName: null,
      toolArguments: null,
      toolSuccess: null,
    },
    {
      id: "step-2",
      role: "tool",
      timestamp: null,
      text: null,
      reasoningText: null,
      toolName: "read_file",
      toolArguments: STEP_ARGS,
      toolSuccess: true,
    },
  ];
  request.content.usageRows = 8;

  const json = composeExportDocument("json", payload);
  const content = requestFrom(json, "exp-long").content as {
    steps: Array<Record<string, unknown>>;
    usageRows: number;
  };
  assert.equal(content.usageRows, 8, "the aggregate width rides the export");
  assert.equal(content.steps.length, 2);
  assert.equal(content.steps[0]?.role, "user");
  assert.equal(content.steps[0]?.text, STEP_TEXT);
  assert.equal(content.steps[1]?.toolName, "read_file");
  assert.equal(content.steps[1]?.toolArguments, STEP_ARGS);
  assert.equal(content.steps[1]?.toolSuccess, true);

  const markdown = composeExportDocument("markdown", payload);
  assert.ok(markdown.includes("**Step 1** (user)"), "MD renders the first step heading");
  assert.ok(markdown.includes(STEP_TEXT), "MD fences the step body");
  assert.ok(markdown.includes("**Step 2** (tool, ok)"), "MD marks the tool outcome");
  assert.ok(markdown.includes("Tool call: read"), "MD labels the tool name");
  assert.ok(markdown.includes(STEP_ARGS), "MD fences the tool arguments");

  const html = composeExportDocument("html", payload);
  assert.ok(html.includes("Step 1 (user)"), "HTML renders the first step heading");
  assert.ok(html.includes("synthetic export step text"), "HTML escapes and shows the step body");
  assert.ok(html.includes("Step 2 (tool, ok)"), "HTML marks the tool outcome");
  assert.ok(html.includes("Tool call: read_file"), "HTML labels the tool name");
  assert.ok(html.includes("synthetic export step path"), "HTML escapes and shows the arguments");

  const omitted = composeExportDocument("json", stripExportContent(payload));
  assert.equal(omitted.includes(STEP_TEXT), false, "omit strips the step body");
  assert.equal(omitted.includes("synthetic export step path"), false, "omit strips tool arguments");
  assert.equal(omitted.includes('"steps"'), false, "omit drops the steps key entirely");

  // A steps-only virtual turn exports its body, never a heading with nothing
  // under it (card 015 fix P2-3).
  const stepsOnly = exportPayload();
  const stepsRequest = stepsOnly.requests.find((candidate) => candidate.id === "exp-long");
  assert.ok(stepsRequest?.content);
  stepsRequest.content = {
    promptText: null,
    promptParts: [],
    responseEntries: [],
    toolCallRounds: [],
    reasoningText: [],
    steps: [
      {
        id: "only-step",
        role: "user",
        timestamp: null,
        text: "<synthetic steps-only body>",
        reasoningText: null,
        toolName: null,
        toolArguments: null,
        toolSuccess: null,
      },
    ],
    usageRows: 2,
  };
  const stepsMarkdown = composeExportDocument("markdown", stepsOnly);
  assert.ok(stepsMarkdown.includes("### Request exp-long"));
  assert.ok(stepsMarkdown.includes("**Step 1** (user)"));
  assert.ok(stepsMarkdown.includes("<synthetic steps-only body>"));
  const stepsHtml = composeExportDocument("html", stepsOnly);
  assert.ok(stepsHtml.includes("Request exp-long"));
  assert.ok(stepsHtml.includes("Step 1 (user)"));
  assert.ok(stepsHtml.includes("synthetic steps-only body"));
});

test("content-free exports keep the metric report unchanged", () => {
  const markdown = composeExportDocument("markdown", stripExportContent(exportPayload()));
  assert.ok(markdown.startsWith("# VS Code Copilot usage report"));
  assert.ok(markdown.includes("## Sessions"));
  assert.ok(markdown.includes("_Generated locally; no network access was used._"));

  const html = composeExportDocument("html", stripExportContent(exportPayload()));
  assert.ok(html.startsWith("<!doctype html>"));
  assert.ok(html.includes("<table>"));
  assert.ok(html.includes("Generated locally; no network access was used."));
});

test("hostile labels outside the fences stay inert Markdown and HTML", () => {
  const payload = exportPayload();

  const markdown = composeExportDocument("markdown", payload);
  // The entry kind and the tool name are persisted strings: escaped, not links.
  assert.ok(
    markdown.includes("**Response 1** (x\\](https://evil))"),
    "the entry kind label is escaped",
  );
  assert.ok(
    markdown.includes("_Tool call: x\\](https://evil)_"),
    "the tool name label is escaped",
  );
  assert.equal(
    outsideFenceLines(markdown).some((line) => /(?<!\\)\]\(/.test(line)),
    false,
    "no unescaped link tail survives outside the fences",
  );

  const html = composeExportDocument("html", payload);
  assert.equal(/<a\b/i.test(html), false, "no live anchor element");
  assert.ok(
    html.includes("Tool call: x](https://evil)"),
    "the HTML label stays inert text",
  );
});

test("metric-report table cells escape a hostile session title", () => {
  const payload = exportPayload();
  const session = payload.sessions[0];
  assert.ok(session !== undefined, "the fixture session must exist");
  session.title = HOSTILE_TITLE;

  const markdown = composeExportDocument("markdown", payload);
  const sessionsTable = markdown.slice(
    markdown.indexOf("## Sessions"),
    markdown.indexOf("## Top sessions"),
  );
  const topSessionsTable = markdown.slice(
    markdown.indexOf("## Top sessions"),
    markdown.indexOf("## Scan diagnostics"),
  );

  assert.ok(
    sessionsTable.includes(HOSTILE_TITLE_ESCAPED),
    "the Sessions table cell is escaped, not a live link",
  );
  assert.ok(
    topSessionsTable.includes(HOSTILE_TITLE_ESCAPED),
    "the Top sessions table cell is escaped too",
  );
  assert.equal(
    outsideFenceLines(markdown).some((line) => /(?<!\\)\]\(/.test(line)),
    false,
    "no unescaped link tail survives in the unfenced report",
  );
  assert.equal(/^\| .*(?<!\\)\]\(/m.test(markdown), false, "no table row carries a live link");
});

test("the content sections are composed from the sanitized payload", () => {
  const payload = exportPayload();
  const poisoned = {
    ...payload,
    requests: payload.requests.map((request) =>
      request.id === "exp-hostile" ? { ...request, id: "raw request id with spaces" } : request,
    ),
  };

  const markdown = composeExportDocument("markdown", poisoned);
  assert.equal(
    markdown.includes("raw request id with spaces"),
    false,
    "a non-id-shaped request id never reaches the content section raw",
  );
  assert.match(
    markdown,
    /### Request id-[0-9a-f]{8}/,
    "the content section consumes the sanitized id (DR-3 gate applied)",
  );
  assert.ok(
    markdown.includes("hostile prompt"),
    "content itself still rides the fenced body",
  );
});
