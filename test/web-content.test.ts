import assert from "node:assert/strict";
import { readdir, readFile } from "node:fs/promises";
import { join } from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";

import type {
  ContentPagingPart as ServerContentPagingPart,
  ContentPart as ServerContentPart,
  ContentPreview as ServerContentPreview,
  ContentPreviewWithSteps as ServerContentPreviewWithSteps,
  ContentPromptPartPreview as ServerContentPromptPartPreview,
  ContentResponseEntryPreview as ServerContentResponseEntryPreview,
  ContentRoundPreview as ServerContentRoundPreview,
  ContentStepPreview as ServerContentStepPreview,
  ContentStepsPreview as ServerContentStepsPreview,
  ContentTextPreview as ServerContentTextPreview,
  ContentToolCallPreview as ServerContentToolCallPreview,
  ExportContentMode as ServerExportContentMode,
  RequestContentPage as ServerRequestContentPage,
  RequestContentPageWithStep as ServerRequestContentPageWithStep,
} from "../src/server/routes.ts";
import type {
  ContentPagingPart,
  ContentPart,
  ContentPreview,
  ContentPreviewWithSteps,
  ContentPromptPartPreview,
  ContentResponseEntryPreview,
  ContentRoundPreview,
  ContentStepPreview,
  ContentStepsPreview,
  ContentTextPreview,
  ContentToolCallPreview,
  ExportContent,
  RequestContentPage,
  RequestContentPageWithStep,
} from "../src/web/lib/apiTypes.ts";
import {
  createApiClient,
  requestContentPath,
  sessionPath,
  type FetchLike,
} from "../src/web/lib/api.ts";
import type { StorageLike } from "../src/web/lib/sessions.ts";
import {
  createSettingsStore,
  DEFAULT_SETTINGS,
  defaultSettings,
  normalizeSettings,
  parseSettings,
  serializeSettings,
  SETTINGS_STORAGE_KEY,
} from "../src/web/lib/settings.ts";
import {
  appendContentPage,
  bodyTextOrPlaceholder,
  charCountLabel,
  classifyResponseEntry,
  contentIsEmpty,
  entriesCountLabel,
  hasPreviewText,
  isTechnicalKind,
  nextContentCursor,
  nextStepIndex,
  prettyJsonText,
  stepOverflowLabel,
  TECHNICAL_ENTRY_KINDS,
  technicalTextOrPlaceholder,
  truncationLabel,
  usageRowsLabel,
} from "../src/web/lib/content.ts";

/**
 * Card 009 Phase 5: the web content view consumes the Phase 4 wire contract.
 *
 * Covers the mirror drift pins, the default-ON settings toggle (OFF suppresses
 * the `?content=1` fetch), the DR-11 honesty lines, cursor paging append and the
 * static inert-text guard. DOM-free, like the other `web-*` suites: rendering
 * contracts are asserted against the component source and shared pure helpers.
 */

const WEB_ROOT = fileURLToPath(new URL("../src/web/", import.meta.url));
const SERVER_ROUTES_PATH = fileURLToPath(new URL("../src/server/routes.ts", import.meta.url));
const WEB_API_TYPES_PATH = join(WEB_ROOT, "lib", "apiTypes.ts");

class MemoryStorage implements StorageLike {
  readonly items = new Map<string, string>();

  getItem(key: string): string | null {
    return this.items.get(key) ?? null;
  }

  setItem(key: string, value: string): void {
    this.items.set(key, value);
  }
}

interface RecordedCall {
  input: string;
  init: RequestInit | undefined;
}

function harness(respond: (call: RecordedCall) => Response): {
  calls: RecordedCall[];
  fetch: FetchLike;
} {
  const calls: RecordedCall[] = [];
  const fetchImpl: FetchLike = async (input, init) => {
    const call = { input, init };
    calls.push(call);
    return respond(call);
  };
  return { calls, fetch: fetchImpl };
}

function json(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { "Content-Type": "application/json" },
  });
}

function textPreview(text: string, truncated = false, totalChars = text.length): ContentTextPreview {
  return { text, totalChars, truncated };
}

function stepPreview(overrides: Partial<ContentStepPreview> = {}): ContentStepPreview {
  return {
    id: "e0000000-0000-4000-8000-000000000001",
    role: "user",
    timestamp: 100,
    text: textPreview("<synthetic step>"),
    reasoningText: null,
    toolName: null,
    toolArguments: null,
    toolSuccess: null,
    ...overrides,
  };
}

function previewWithSteps(
  overrides: Partial<ContentPreviewWithSteps> = {},
): ContentPreviewWithSteps {
  return {
    promptText: null,
    promptParts: [],
    promptPartCount: 0,
    promptPartsTruncated: false,
    responseEntries: [],
    responseEntryCount: 0,
    responseEntriesTruncated: false,
    toolCallRounds: [],
    toolCallRoundCount: 0,
    toolCallRoundsTruncated: false,
    steps: [],
    stepCount: 0,
    stepsTruncated: false,
    usageRows: null,
    ...overrides,
  };
}

/* ------------------------------------------------- mirror drift pins (009) */

// Compile-time pins: a field/type change on either side fails `tsc`. Each pair
// must stay structurally assignable in BOTH directions (no extra, no missing).
const _webTextToServer: ServerContentTextPreview = {} as ContentTextPreview;
const _serverTextToWeb: ContentTextPreview = {} as ServerContentTextPreview;
const _webPartToServer: ServerContentPromptPartPreview = {} as ContentPromptPartPreview;
const _serverPartToWeb: ContentPromptPartPreview = {} as ServerContentPromptPartPreview;
const _webEntryToServer: ServerContentResponseEntryPreview = {} as ContentResponseEntryPreview;
const _serverEntryToWeb: ContentResponseEntryPreview = {} as ServerContentResponseEntryPreview;
const _webToolCallToServer: ServerContentToolCallPreview = {} as ContentToolCallPreview;
const _serverToolCallToWeb: ContentToolCallPreview = {} as ServerContentToolCallPreview;
const _webRoundToServer: ServerContentRoundPreview = {} as ContentRoundPreview;
const _serverRoundToWeb: ContentRoundPreview = {} as ServerContentRoundPreview;
const _webPreviewToServer: ServerContentPreview = {} as ContentPreview;
const _serverPreviewToWeb: ContentPreview = {} as ServerContentPreview;
const _webPageToServer: ServerRequestContentPage = {} as RequestContentPage;
const _serverPageToWeb: RequestContentPage = {} as ServerRequestContentPage;
const _webContentPartToServer: ServerContentPart = "prompt" as ContentPart;
const _serverContentPartToWeb: ContentPart = "prompt" as ServerContentPart;

// Card 015 additive step wires: the new declarations mirror the server while
// every card-009 pinned declaration above stays byte-identical.
const _webStepToServer: ServerContentStepPreview = {} as ContentStepPreview;
const _serverStepToWeb: ContentStepPreview = {} as ServerContentStepPreview;
const _webStepsToServer: ServerContentStepsPreview = {} as ContentStepsPreview;
const _serverStepsToWeb: ContentStepsPreview = {} as ServerContentStepsPreview;
const _webPreviewWithStepsToServer: ServerContentPreviewWithSteps =
  {} as ContentPreviewWithSteps;
const _serverPreviewWithStepsToWeb: ContentPreviewWithSteps =
  {} as ServerContentPreviewWithSteps;
const _webPagingPartToServer: ServerContentPagingPart = "step" as ContentPagingPart;
const _serverPagingPartToWeb: ContentPagingPart = "step" as ServerContentPagingPart;
const _webStepPageToServer: ServerRequestContentPageWithStep =
  {} as RequestContentPageWithStep;
const _serverStepPageToWeb: RequestContentPageWithStep =
  {} as ServerRequestContentPageWithStep;

/** Field names (and `?` optionality) of one exported interface, in order. */
function interfaceFields(source: string, name: string): string[] {
  const match = new RegExp("export interface " + name + " \\{([\\s\\S]*?)\\n\\}").exec(
    source,
  );
  assert.ok(match !== null, "interface " + name + " not found");
  return [...(match[1] ?? "").matchAll(/^\s*(\w+)(\??):/gm)].map(
    (field) => (field[1] ?? "") + (field[2] ?? ""),
  );
}

test("the web content mirror matches every Phase 4 wire interface (drift)", async () => {
  const server = await readFile(SERVER_ROUTES_PATH, "utf8");
  const web = await readFile(WEB_API_TYPES_PATH, "utf8");

  for (const name of [
    "ContentTextPreview",
    "ContentPromptPartPreview",
    "ContentResponseEntryPreview",
    "ContentToolCallPreview",
    "ContentRoundPreview",
    "ContentPreview",
    "ContentStepPreview",
    "ContentStepsPreview",
    "RequestContentPage",
  ]) {
    assert.deepEqual(
      interfaceFields(web, name),
      interfaceFields(server, name),
      name + " must mirror src/server/routes.ts field for field",
    );
  }

  const partUnion = (source: string): string[] => {
    const match = /export type ContentPart =([\s\S]*?);/.exec(source);
    assert.ok(match !== null, "ContentPart union must stay discoverable");
    return [...(match[1] ?? "").matchAll(/"([a-z]+)"/g)].map((item) => item[1] ?? "");
  };
  assert.deepEqual(partUnion(web), partUnion(server));
  assert.deepEqual(partUnion(web), ["prompt", "response", "invocation", "round"]);

  // Card 015: the step union is additive; the pinned card-009 union above is
  // unchanged, and both sides spell the alias identically.
  const pagingAlias = /export type ContentPagingPart = ContentPart \| "step";/u;
  assert.match(server, pagingAlias);
  assert.match(web, pagingAlias);
  const previewWithStepsAlias =
    /export type ContentPreviewWithSteps = ContentPreview & ContentStepsPreview;/u;
  assert.match(server, previewWithStepsAlias);
  assert.match(web, previewWithStepsAlias);

  // The detail row's opt-in field is optional in the mirror (default payload
  // omits it entirely) and carries the card-015 steps (pin widened in Phase 4).
  assert.match(web, /content\?: ContentPreviewWithSteps \| null;/u);
});

/* ------------------------------------------------ showContent setting (009) */

test("showContent defaults ON and only a stored boolean is honoured", () => {
  assert.equal(DEFAULT_SETTINGS.showContent, true);
  assert.equal(defaultSettings().showContent, true);
  assert.equal(normalizeSettings({}).showContent, true);
  assert.equal(normalizeSettings({ showContent: false }).showContent, false);
  assert.equal(normalizeSettings({ showContent: true }).showContent, true);

  for (const hostile of ["false", 0, 1, null, {}, []]) {
    assert.equal(
      normalizeSettings({ showContent: hostile }).showContent,
      true,
      "corrupt values resolve to the ON default",
    );
  }

  assert.equal(parseSettings("not json").showContent, true);
  assert.equal(serializeSettings({ ...defaultSettings(), showContent: false }), JSON.stringify({
    guardrails: { ...DEFAULT_SETTINGS.guardrails },
    showContent: false,
  }));
});

test("the settings store round-trips showContent and defaults corrupt storage to ON", () => {
  const storage = new MemoryStorage();
  const store = createSettingsStore(storage);

  assert.equal(store.read().showContent, true);
  const saved = store.write({ ...store.read(), showContent: false });
  assert.equal(saved.showContent, false);
  assert.equal(createSettingsStore(storage).read().showContent, false);
  assert.deepEqual(JSON.parse(storage.items.get(SETTINGS_STORAGE_KEY) ?? "{}").showContent, false);

  const corrupt = new MemoryStorage();
  corrupt.setItem(SETTINGS_STORAGE_KEY, "broken");
  assert.equal(createSettingsStore(corrupt).read().showContent, true);
});

/* ------------------------------------------------------- detail fetch gate */

test("sessionPath appends the explicit content opt-in only when enabled", () => {
  assert.equal(sessionPath("s1"), "/api/sessions/s1");
  assert.equal(sessionPath("s1", false), "/api/sessions/s1");
  assert.equal(sessionPath("a/b c", true), "/api/sessions/a%2Fb%20c?content=1");
});

test("the detail client defaults to the ON setting and OFF suppresses the fetch flag", async () => {
  const testHarness = harness(() => json({ session: { id: "s1" }, requests: [] }));
  const client = createApiClient({ fetch: testHarness.fetch, navigate: () => undefined });

  await client.session("s1");
  assert.equal(testHarness.calls[0]?.input, "/api/sessions/s1?content=1");

  await client.session("s1", { content: false });
  assert.equal(testHarness.calls[1]?.input, "/api/sessions/s1");
});

/* -------------------------------------------------------------- paging wire */

test("requestContentPath serialises the cursor and omits invalid values", () => {
  assert.equal(
    requestContentPath("s/1", "r 1", { part: "response", index: 3, offset: 10, limit: 4000 }),
    "/api/sessions/s%2F1/requests/r%201/content?part=response&index=3&offset=10&limit=4000",
  );
  assert.equal(
    requestContentPath("s1", "r1", { index: 0, offset: 0 }),
    "/api/sessions/s1/requests/r1/content?index=0&offset=0",
  );
  assert.equal(
    requestContentPath("s1", "r1", { index: Number.NaN, offset: -4, limit: Number.POSITIVE_INFINITY }),
    "/api/sessions/s1/requests/r1/content",
  );
});

test("requestContent() pages the sub-route through the sole HTTP client", async () => {
  const page: RequestContentPage = {
    sessionId: "s1",
    requestId: "r1",
    part: "prompt",
    index: 0,
    offset: 4000,
    limit: 16000,
    text: "tail",
    totalChars: 4004,
    hasMore: false,
    nextOffset: null,
  };
  const testHarness = harness(() => json(page));
  const client = createApiClient({ fetch: testHarness.fetch, navigate: () => undefined });

  const result = await client.requestContent("s1", "r1", { part: "prompt", offset: 4000 });

  assert.equal(
    testHarness.calls[0]?.input,
    "/api/sessions/s1/requests/r1/content?part=prompt&offset=4000",
  );
  assert.equal(testHarness.calls[0]?.init?.method, "GET");
  assert.deepEqual(result, page);
});

test("appendContentPage appends the unseen tail and is idempotent (no loop)", () => {
  const first: RequestContentPage = {
    sessionId: "s1",
    requestId: "r1",
    part: "prompt",
    index: 0,
    offset: 3,
    limit: 10,
    text: "def",
    totalChars: 6,
    hasMore: false,
    nextOffset: null,
  };

  assert.equal(appendContentPage("abc", first), "abcdef");
  assert.equal(appendContentPage("abcdef", first), "abcdef", "re-applying cannot duplicate");
  assert.equal(
    appendContentPage("abcdef", { ...first, offset: 0, text: "fresh" }),
    "fresh",
    "offset 0 replaces the body",
  );
  assert.equal(nextContentCursor(first), null);
  assert.equal(
    nextContentCursor({ ...first, hasMore: true, nextOffset: 6 }),
    6,
  );
});

/* ------------------------------------------------------ treatment + labels */

test("every documented carrier gets its § 2.4 treatment", () => {
  assert.equal(classifyResponseEntry({ kind: null, fromSubAgent: false }), "body");
  assert.equal(classifyResponseEntry({ kind: "thinking", fromSubAgent: false }), "reasoning");
  assert.equal(
    classifyResponseEntry({ kind: "toolInvocationSerialized", fromSubAgent: false }),
    "tool",
  );
  assert.equal(
    classifyResponseEntry({ kind: "toolInvocationSerialized", fromSubAgent: true }),
    "subAgent",
    "the sub-agent flag wins over the carrier kind",
  );

  for (const kind of TECHNICAL_ENTRY_KINDS) {
    assert.equal(classifyResponseEntry({ kind, fromSubAgent: false }), "technical", kind);
    assert.equal(isTechnicalKind(kind), true, kind);
  }
  assert.equal(classifyResponseEntry({ kind: "futureCarrier", fromSubAgent: false }), "technical");
  assert.equal(isTechnicalKind(null), false);
  assert.equal(isTechnicalKind("futureCarrier"), false);
});

test("count, char and truncation lines are honest (DR-11)", () => {
  assert.equal(entriesCountLabel(60, true), "from 60 entries");
  assert.equal(entriesCountLabel(60, false), "60 entries");
  assert.equal(entriesCountLabel(1, true), "from 1 entry");
  assert.equal(entriesCountLabel(0, false), "0 entries");
  assert.equal(entriesCountLabel(null, true), "—");
  assert.equal(entriesCountLabel(undefined, false), "—");
  assert.equal(entriesCountLabel(Number.NaN, true), "—");

  // The noun names what is counted: a capped prompt-part or tool-call list
  // must not claim to be "entries" (review P3 polish).
  assert.equal(entriesCountLabel(60, true, "parts"), "from 60 parts");
  assert.equal(entriesCountLabel(1, false, "parts"), "1 part");
  assert.equal(entriesCountLabel(3, true, "tool calls"), "from 3 tool calls");
  assert.equal(entriesCountLabel(1, true, "tool calls"), "from 1 tool call");
  assert.equal(entriesCountLabel(2, false, "rounds"), "2 rounds");
  assert.equal(entriesCountLabel(1, true, "rounds"), "from 1 round");
  assert.equal(entriesCountLabel(null, true, "parts"), "—");

  assert.equal(charCountLabel(9_000), "9,000 chars");
  assert.equal(charCountLabel(0), "0 chars");
  assert.equal(charCountLabel(null), "—");

  assert.equal(truncationLabel(textPreview("cut", true, 9_000)), "truncated — full text");
  assert.equal(truncationLabel(textPreview("all")), null);
  assert.equal(truncationLabel(null), null);

  assert.equal(bodyTextOrPlaceholder(null), "(no text)");
  assert.equal(bodyTextOrPlaceholder(textPreview("")), "(no text)");
  assert.equal(bodyTextOrPlaceholder(textPreview("hello")), "hello");
  assert.equal(technicalTextOrPlaceholder(null), "(empty)");
  assert.equal(technicalTextOrPlaceholder(textPreview("")), "(empty)");
  assert.equal(technicalTextOrPlaceholder(textPreview("payload")), "payload");

  assert.equal(hasPreviewText(null), false);
  assert.equal(hasPreviewText(textPreview("")), false);
  assert.equal(hasPreviewText(textPreview("x")), true);
});

test("card 015 step labels and the empty-state guard are honest", () => {
  assert.equal(entriesCountLabel(1, false, "steps"), "1 step");
  assert.equal(entriesCountLabel(63, true, "steps"), "from 63 steps");
  assert.equal(entriesCountLabel(0, false, "steps"), "0 steps");

  assert.equal(usageRowsLabel(4), "metrics: sum of 4 usage rows");
  assert.equal(usageRowsLabel(1), "metrics: sum of 1 usage row");
  assert.equal(usageRowsLabel(1_200), "metrics: sum of 1,200 usage rows");
  for (const absent of [null, undefined, 0, -3, Number.NaN, Number.POSITIVE_INFINITY]) {
    assert.equal(usageRowsLabel(absent), null, "no invented aggregate width");
  }

  // A step-bearing turn must NEVER hit the "No content was retained" branch,
  // even when every legacy card-009 carrier is empty (SC1).
  assert.equal(contentIsEmpty(previewWithSteps()), true);
  assert.equal(
    contentIsEmpty(
      previewWithSteps({
        steps: [stepPreview()],
        stepCount: 1,
        usageRows: 4,
      }),
    ),
    false,
    "the step list alone makes the preview content-bearing",
  );
  assert.equal(
    contentIsEmpty(previewWithSteps({ promptText: textPreview("<synthetic prompt>") })),
    false,
  );
});

test("card 015 overflow steps stay reachable by index past the server cap", () => {
  assert.equal(nextStepIndex(0, 0), null);
  assert.equal(nextStepIndex(50, 50), null, "a complete preview needs no overflow");
  assert.equal(nextStepIndex(50, 63), 50, "the first unreachable step index");
  assert.equal(nextStepIndex(62, 63), 62);
  assert.equal(nextStepIndex(63, 63), null);
  assert.equal(nextStepIndex(60, 50), null, "never page past the exact count");
  for (const invalid of [null, undefined, Number.NaN, Number.POSITIVE_INFINITY]) {
    assert.equal(nextStepIndex(invalid, 63), null);
    assert.equal(nextStepIndex(50, invalid), null);
  }

  assert.equal(stepOverflowLabel(50, 63), "showing first 50 of 63 steps");
  assert.equal(stepOverflowLabel(1, 2), "showing first 1 of 2 steps");
  assert.equal(stepOverflowLabel(50, 50), null);
  assert.equal(stepOverflowLabel(0, 0), null);

  // The sub-route URL reaches step 50+ with the existing contract (no new
  // endpoint): part=step&index=50.
  assert.equal(
    requestContentPath("s1", "r1", { part: "step", index: 50, offset: 0 }),
    "/api/sessions/s1/requests/r1/content?part=step&index=50&offset=0",
  );
});

test("prettyJsonText pretty-prints valid JSON and falls back to inert raw text", () => {
  const parsed = prettyJsonText('{"path":"<synthetic>","count":2}');
  assert.equal(parsed.parsed, true);
  assert.match(parsed.text, /\n/);
  assert.ok(parsed.text.includes('"path": "<synthetic>"'));

  const raw = '{"path": not json';
  assert.deepEqual(prettyJsonText(raw), { text: raw, parsed: false });
  const emptyArray = prettyJsonText("[]");
  assert.equal(emptyArray.parsed, true);
  assert.equal(emptyArray.text, "[]");
  assert.doesNotThrow(() => prettyJsonText("") );
});

/* -------------------------------------------------- inert text static pins */

test("no src/web file injects HTML (inert-text guard)", async () => {
  const entries = await readdir(WEB_ROOT, { recursive: true });
  const files = entries.filter((file) => /\.(ts|tsx)$/.test(file));
  assert.ok(files.length > 0, "src/web must have sources to scan");

  for (const relative of files) {
    const source = await readFile(join(WEB_ROOT, relative), "utf8");
    assert.equal(
      source.includes("dangerouslySetInnerHTML"),
      false,
      relative + " must never inject HTML",
    );
    assert.equal(source.includes(".innerHTML"), false, relative + " must never set innerHTML");
    assert.equal(/\beval\s*\(/.test(source), false, relative + " must never eval content");
  }
});

test("the request content section renders inert text and collapsed carriers", async () => {
  const source = await readFile(join(WEB_ROOT, "components", "RequestContent.tsx"), "utf8");

  assert.ok(source.includes("RequestContentSection"));
  assert.ok(source.includes("if (!show)"), "OFF must guard the section");
  assert.ok(
    source.includes(
      "Content display is off. Enable it in Settings to inspect raw context.",
    ),
    "OFF renders the exact disabled sentence",
  );
  assert.ok(source.includes("<details"), "collapsible blocks use native details");
  assert.ok(source.includes("<summary"), "details need an accessible summary");
  assert.equal(/<details[^>]*\sopen\b/.test(source), false, "sub-agent blocks start collapsed");
  assert.ok(source.includes("<pre"), "code-like content renders in pre blocks");
  assert.ok(source.includes('whitespace-pre-wrap'));
  assert.ok(source.includes("Load full text"));
  assert.ok(source.includes("Load full round text"));
  assert.ok(source.includes("truncated — full text"));
  assert.ok(source.includes("(no text)"));
  assert.ok(source.includes("(empty)"));
  // Kind-aware count lines: parts and tool calls name themselves (review P3).
  assert.ok(source.includes('entriesCountLabel(content.promptPartCount, true, "parts")'));
  assert.ok(source.includes('entriesCountLabel(round.toolCallCount, true, "tool calls")'));
  // The technical row keeps its kind in the summary only — no duplicate label.
  assert.equal(source.includes("label={heading}"), false);
  assert.ok(source.includes('<summary className={SUMMARY_CLASS}>{heading} · technical</summary>'));
  assert.ok(source.includes('part: "prompt"'));
  assert.ok(source.includes('part: "response"'));
  assert.ok(source.includes('part: "invocation"'));
  assert.ok(source.includes('part: "round"'));
  // Every truncated carrier carries a real page selector (review P2-2): the
  // technical entries and the invocation labels included.
  assert.ok(source.includes('emptyLabel="(empty)"'));
  assert.equal(
    source.includes('page={{ part: "invocation"' ),
    true,
    "invocation blocks must page through the invocation carrier",
  );

  // No raw color literals: the section reuses the existing theme tokens (DR-7).
  assert.equal(/#[0-9a-fA-F]{3,8}\b|rgb\(|rgba\(|hsl\(|hsla\(/.test(source), false);
});

test("the request content section renders the card-015 step list (SC1)", async () => {
  const source = await readFile(join(WEB_ROOT, "components", "RequestContent.tsx"), "utf8");

  // Structural header: role badge, events.jsonl id, timestamp.
  assert.ok(source.includes("StepRow"));
  assert.ok(source.includes('<span className="badge" data-tone={isTool ? undefined : "accent"}>'));
  assert.ok(source.includes("{step.role}"));
  assert.ok(source.includes('{step.id ?? "'));
  assert.ok(source.includes("formatTimestamp(step.timestamp)"));
  assert.ok(source.includes("step.toolName"));
  assert.ok(source.includes('step.toolSuccess === true ? "ok" : step.toolSuccess === false ? "failed" : null'));

  // Expandable inert text: native details/summary (collapsed) + paged full text.
  assert.ok(source.includes("StepFullText"));
  assert.ok(source.includes("Load full step text"));
  assert.ok(source.includes("Could not load the full step text."));
  assert.ok(source.includes('part: "step"'));
  assert.ok(source.includes("prettyJsonText(step.toolArguments.text)"));
  assert.ok(source.includes("truncated — full text"));

  // Honest counts and the SUM aggregate label; the empty state includes steps.
  assert.ok(source.includes('entriesCountLabel(content.stepCount, content.stepsTruncated, "steps")'));
  assert.ok(source.includes("usageRowsLabel(content.usageRows)"));
  assert.ok(source.includes("content.steps.map((step, position) => ("));
  assert.ok(source.includes("contentIsEmpty(content)"), "the empty state must include steps");
  assert.ok(source.includes("const emptySteps = content.steps.length === 0 && content.stepCount === 0;"));
  assert.ok(source.includes("StepOverflow"), "steps past the cap need a loader");
  assert.ok(source.includes("Load more steps"));
  assert.ok(source.includes("Could not load the remaining steps."));
  assert.ok(source.includes("stepOverflowLabel(content.steps.length, content.stepCount)"));
  assert.ok(source.includes("nextStepIndex("));

  // Inert only: no HTML injection (the global guard also scans this file) and
  // every disclosure starts collapsed.
  assert.equal(source.includes("dangerouslySetInnerHTML"), false);
  assert.equal(/<details[^>]*\sopen\b/.test(source), false);
});

test("SessionTrajectory gates the section on the persisted toggle and forwards content", async () => {
  const source = await readFile(join(WEB_ROOT, "components", "SessionTrajectory.tsx"), "utf8");

  assert.ok(source.includes("RequestContentSection"));
  assert.ok(source.includes("const showContent = useMemo(() => getSettings().showContent, [])"));
  assert.ok(source.includes("show={showContent}"));
  assert.ok(source.includes("contentByRequest"));
  assert.ok(source.includes("request.content ?? null"));
  assert.ok(source.includes(".session(sessionId)"));
});

test("SettingsDialog exposes one labelled content toggle (applies on Save)", async () => {
  const source = await readFile(join(WEB_ROOT, "components", "SettingsDialog.tsx"), "utf8");

  assert.ok(source.includes('id="settings-show-content"'));
  assert.ok(source.includes('name="showContent"'));
  assert.ok(source.includes("Show session content"));
  assert.ok(source.includes("setShowContent(getSettings().showContent)"));
  assert.ok(source.includes("putSettings({ guardrails: thresholds, showContent })"));
  assert.equal(/localStorage|sessionStorage/.test(source), false);
});


/* ------------------------------------------------ export content (009 P6) */

// Compile-time mirror pins for the export content mode (DR-13): a change on
// either side fails tsc before any assertion runs.
const _webExportContentToServer: ServerExportContentMode = "include" as ExportContent;
const _serverExportContentToWeb: ExportContent = "include" as ServerExportContentMode;

test("the export content mode mirror matches the server union (drift)", async () => {
  const server = await readFile(SERVER_ROUTES_PATH, "utf8");
  const web = await readFile(WEB_API_TYPES_PATH, "utf8");

  const union = (source: string, name: string): string[] => {
    const match = new RegExp("export type " + name + " =([\\s\\S]*?);").exec(source);
    assert.ok(match !== null, name + " union must stay discoverable");
    return [...(match[1] ?? "").matchAll(/"([a-z]+)"/g)].map((item) => item[1] ?? "");
  };

  assert.deepEqual(union(web, "ExportContent"), union(server, "ExportContentMode"));
  assert.deepEqual(union(web, "ExportContent"), ["include", "omit"]);

  // The request mirror carries the optional flag; the server default is include.
  assert.match(web, /content\?: ExportContent;/u);
  assert.match(server, /record\.content === undefined \? "include"/u);
});

test("ExportBar defaults to including content and sends the omit flag when unchecked", async () => {
  const source = await readFile(join(WEB_ROOT, "components", "ExportBar.tsx"), "utf8");

  assert.match(
    source,
    /const \[includeContent, setIncludeContent\] = useState\(true\);/u,
    "the checkbox must default to CHECKED (owner decision 2026-12-02)",
  );
  assert.ok(source.includes("Include session content"), "the control carries a visible label");
  assert.match(source, /<label[^>]*>[\s\S]*<input/u, "the checkbox is wrapped in its label");
  assert.match(source, /type="checkbox"/u);
  assert.match(source, /content: includeContent \? "include" : "omit"/u);
  // DR-7: the control reuses the existing accent token (no new colors).
  assert.ok(source.includes("accent-[var(--glass-accent)]"));
  assert.equal(source.includes("dangerouslySetInnerHTML"), false);
});

test("ExportBar carries no fixed DOM id: it mounts in the header and per session", async () => {
  const source = await readFile(join(WEB_ROOT, "components", "ExportBar.tsx"), "utf8");

  // Review P3-5: the bar renders once in App.tsx (header) and once per session
  // in SessionTrajectory.tsx, so a literal id would be mounted twice. The
  // checkbox is nested in its label, which provides the accessible name.
  assert.equal(/\sid=/.test(source), false, "no literal id may mount twice");
  assert.match(source, /<label[^>]*>[\s\S]*<input[\s\S]*name="includeContent"/u);
});

/* --------------------------------------- card 019 Phase 4 — raw context dialog */

test("card 019 P4: requestContentPath/requestContent pass full=1 only when requested", async () => {
  assert.equal(
    requestContentPath("s1", "r1", { part: "prompt", full: true }),
    "/api/sessions/s1/requests/r1/content?part=prompt&full=1",
  );
  assert.equal(
    requestContentPath("s1", "r1", { part: "step", index: 0, offset: 0, full: true }),
    "/api/sessions/s1/requests/r1/content?part=step&index=0&offset=0&full=1",
  );
  assert.equal(
    requestContentPath("s1", "r1", { part: "prompt", full: false }),
    "/api/sessions/s1/requests/r1/content?part=prompt",
  );

  const page: RequestContentPageWithStep = {
    sessionId: "s1",
    requestId: "r1",
    part: "step",
    index: 0,
    offset: 0,
    limit: 2_000_000,
    text: "body",
    totalChars: 4,
    hasMore: false,
    nextOffset: null,
  };
  const testHarness = harness(() => json(page));
  const client = createApiClient({ fetch: testHarness.fetch, navigate: () => undefined });
  await client.requestContent("s1", "r1", { part: "step", index: 0, full: true });
  await client.requestContent("s1", "r1", { part: "step", index: 1 });
  assert.equal(
    testHarness.calls[0]?.input,
    "/api/sessions/s1/requests/r1/content?part=step&index=0&full=1",
  );
  assert.equal(
    testHarness.calls[1]?.input,
    "/api/sessions/s1/requests/r1/content?part=step&index=1",
  );
});

test("card 019 P4: RawContextDialog renders exactly the pinned filters and full-vs-preview semantics", async () => {
  const source = await readFile(join(WEB_ROOT, "components", "RawContextDialog.tsx"), "utf8");

  // Exact filter set (each label exactly once, in the pinned order).
  assert.ok(
    source.includes('const FILTERS = ["All", "System", "User", "Assistant", "Tools"] as const;'),
  );
  for (const label of ["All", "System", "User", "Assistant", "Tools"]) {
    const matches = source.match(new RegExp(`"${label}"`, "g")) ?? [];
    assert.equal(matches.length, 1, label + " label must appear exactly once");
  }

  // Message carriers request full=1; tool/result carriers stay on preview.
  assert.ok(source.includes("...(part.isMessage ? { full: true } : {})"));
  assert.equal((source.match(/full: true/g) ?? []).length, 1);
  assert.ok(source.includes("autoFull={part.isMessage}"));
  assert.ok(source.includes("pageFromStart"));
  assert.ok(source.includes('isMessage: role !== "tool"'));
  assert.ok(source.includes("isMessage: true"));
  assert.equal((source.match(/isMessage: false/g) ?? []).length, 3);
  assert.ok(source.includes('role === "system"'));
  assert.ok(source.includes("FILTER_SYSTEM"));
  assert.ok(source.includes('${entry.fromSubAgent ? " · sub-agent" : ""}'));
  assert.ok(source.includes('? "Full message"'));
  assert.ok(source.includes('"Full step"'));

  // Radix dialog supplies Escape/backdrop close and focus management; focus
  // lands on the first filter and returns to the trigger on close.
  assert.ok(source.includes('from "@radix-ui/react-dialog"'));
  assert.ok(source.includes("<DialogRoot open={open} onOpenChange={onOpenChange}>"));
  assert.ok(source.includes('className="dialog-overlay"'));
  assert.ok(source.includes('aria-label="Raw context"'));
  assert.ok(source.includes("onOpenAutoFocus"));
  assert.ok(source.includes("filterRef.current?.querySelector"));
  assert.equal(source.includes('role="tab"'), false);
  assert.ok(source.includes("aria-pressed={filter === item}"));

  // Disabled state is exact and renders no viewer, so no fetch can issue.
  assert.ok(
    source.includes(
      "Content display is off. Enable it in Settings to inspect raw context.",
    ),
  );
  assert.ok(source.includes("!showContent ?"));
  assert.ok(source.indexOf("!showContent ?") < source.indexOf("<RawContextViewer"));
  assert.equal(/\bfetch\s*\(/.test(source), false, "the dialog uses the API client only");

  // DR-2: bodies render only in the viewer; list rows carry structural labels.
  assert.ok(source.includes("<TextBlock"));
  assert.equal(source.includes("dangerouslySetInnerHTML"), false);
  assert.equal(source.includes("{part.preview.text}"), false);
  assert.equal(source.includes("{part.preview?.text}"), false);
});

test("card 019 P4: SessionTrajectory adds the Raw context trigger and dialog additively", async () => {
  const source = await readFile(
    join(WEB_ROOT, "components", "SessionTrajectory.tsx"),
    "utf8",
  );
  assert.ok(source.includes('import { RawContextDialog } from "./RawContextDialog.tsx";'));
  assert.ok(source.includes("Raw context"));
  assert.ok(source.includes("setRawContextOpen(true)"));
  assert.ok(source.includes("<RawContextDialog"));
  assert.ok(source.includes("requests={detail.requests}"));
  assert.ok(source.includes("showContent={showContent}"));
  assert.ok(source.includes("onOpenChange={setRawContextOpen}"));
});

test("card 019 P4: the step role union includes system on both wire mirrors", async () => {
  const server = await readFile(SERVER_ROUTES_PATH, "utf8");
  const web = await readFile(WEB_API_TYPES_PATH, "utf8");
  const roleLine = 'role: "user" | "assistant" | "tool" | "system";';
  assert.ok(server.includes(roleLine));
  assert.ok(web.includes(roleLine));
});

/* --------------------------------------- card 020 Phase 1 — part viewer */

test("card 020 Phase 1: RequestContentSection renders the in-trajectory part viewer in payload order", async () => {
  const source = await readFile(join(WEB_ROOT, "components", "RequestContent.tsx"), "utf8");
  const start = source.indexOf("function RequestContentSection");
  assert.notEqual(start, -1, "RequestContentSection marker missing");
  const region = source.slice(start);

  // Payload order: prompt → steps → response entries → tool-call rounds.
  const order = ["Prompt", "Steps", "Response entries", "Tool-call rounds"].map((label) =>
    region.indexOf(`>${label}<`),
  );
  for (const index of order) assert.notEqual(index, -1, "section heading missing");
  assert.ok(order[0]! < order[1]!, "Prompt must precede Steps");
  assert.ok(order[1]! < order[2]!, "Steps must precede Response entries");
  assert.ok(order[2]! < order[3]!, "Response entries must precede Tool-call rounds");

  // Message carriers request the full body once; flattened tool/round carriers
  // restart paging at offset 0. No filter exists in the section.
  assert.ok(region.includes("...(isMessage ? { full: true } : {})"));
  assert.equal((region.match(/full: true/g) ?? []).length, 1);
  assert.ok(region.includes("autoFull={isMessage}"));
  assert.ok(region.includes("pageFromStart"));
  assert.ok(region.includes("function RequestPartText"));
  for (const label of [
    "Full message",
    "Full step",
    " · sub-agent",
    "Step ${index + 1} · ${role}",
    "Response ${entry.index + 1} · ${entry.kind ?? \"text\"}",
    "Invocation ${index + 1}",
    "Round ${index + 1}",
  ]) {
    assert.ok(region.includes(label), `missing structural part label: ${label}`);
  }
  assert.equal(region.includes('"All"'), false, "no All filter");
  assert.equal(region.includes('"System"'), false, "no System filter");
  assert.equal(region.includes("aria-pressed"), false, "no filter toggle loop");
  assert.equal(region.includes("FILTER_"), false, "no dialog filter state");

  // Gates and honest states: exact content-off sentence + retained-nothing.
  assert.ok(region.includes("if (!show)"));
  assert.ok(
    region.includes(
      "Content display is off. Enable it in Settings to inspect raw context.",
    ),
  );
  assert.ok(region.includes("No content was retained for this request."));

  // DR-2: bodies only in the inert TextBlock viewer.
  assert.equal(region.includes("dangerouslySetInnerHTML"), false);
  assert.equal(region.includes("{part.preview.text}"), false);
  assert.equal(region.includes("{part.preview?.text}"), false);
});
