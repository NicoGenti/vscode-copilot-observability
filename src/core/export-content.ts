/**
 * Export content policy (card 009 Phase 6, `docs/content-display-policy.md` § 4).
 *
 * The core exporters (`src/core/export.ts`) render the metric report only; JSON
 * already rides `payload.requests`, so content reaches it through the same
 * payload. This module owns the export-side content policy:
 *
 * - default: content is INCLUDED in all three formats (owner decision
 *   2026-12-02);
 * - the content sections are composed from the SANITIZED payload
 *   (`sanitizeExportPayload`), so the same DR-3 gate that guards the metric
 *   report also guards content-derived labels, ids and titles (review P3-4);
 * - each text carrier is capped at `CONTENT_EXPORT_MAX_CHARS` (64 000) with an
 *   explicit, honest truncation marker that names the original size (DR-11 —
 *   no silent cuts); the cap is PER carrier (prompt body, entry value, round
 *   response/thinking, tool arguments), never per export total;
 * - `content: "omit"` strips content cleanly before the exporters run;
 * - Markdown fences are longer than any backtick run in the body, Markdown
 *   labels are escaped with {@link markdownInline} (a persisted tool name,
 *   entry kind or session title can never become a live link, code span or
 *   emphasis), and HTML text goes through the core report's `escapeHtml`, so
 *   stored content is always INERT text (never Markdown/HTML interpretation).
 *
 * No filesystem or network access here: pure strings in, pure strings out
 * (DR-4). Content shapes come single-sourced from `./types.ts`.
 */

import { escapeHtml, exportHtml, exportJson, exportMarkdown, markdownInline } from "./export.ts";
import { sanitizeExportPayload } from "./redact.ts";
import type { ExportPayload, RedactedRequestContent } from "./types.ts";

/** Format of the document `composeExportDocument` returns. */
export type ExportDocumentFormat = "html" | "markdown" | "json";

/**
 * Per-carrier export cap. Canonical value and rationale live in
 * `docs/content-display-policy.md` § 6 (`CONTENT_EXPORT_MAX_CHARS`).
 */
export const CONTENT_EXPORT_MAX_CHARS = 64_000;

/** One retained response entry / tool-call round, as served by the wire types. */
type ContentEntry = RedactedRequestContent["responseEntries"][number];
type ContentRound = RedactedRequestContent["toolCallRounds"][number];
type ContentStep = NonNullable<RedactedRequestContent["steps"]>[number];

/**
 * Copy a payload with every content carrier capped. Content-free requests are
 * returned untouched, and strings at or below the cap stay byte-identical.
 */
export function capExportContent(payload: ExportPayload): ExportPayload {
  return {
    ...payload,
    requests: payload.requests.map((request) =>
      request.content === null
        ? request
        : { ...request, content: capContentValue(request.content) },
    ),
  };
}

/**
 * Structural-only export: drop content from every request. The exporters then
 * render exactly the pre-card-009 metric report (JSON loses the `content`
 * key entirely), so no truncated or empty stub is left behind.
 */
export function stripExportContent(payload: ExportPayload): ExportPayload {
  return {
    ...payload,
    requests: payload.requests.map((request) => ({ ...request, content: null })),
  };
}

/**
 * Render one export document from an already-redacted payload, applying the
 * content policy. The payload is sanitized FIRST (DR-3) so the content sections
 * are built from the same gated strings the core exporters emit. Callers pass
 * the payload through {@link stripExportContent} first when `content: "omit"`
 * was requested.
 */
export function composeExportDocument(
  format: ExportDocumentFormat,
  payload: ExportPayload,
): string {
  const safe = sanitizeExportPayload(payload);
  const capped = capExportContent(safe);
  switch (format) {
    case "json":
      return jsonWithoutEmptyContent(exportJson(capped));
    case "markdown":
      return withMarkdownContent(exportMarkdown(capped), markdownContentSection(capped));
    case "html":
      return withHtmlContent(exportHtml(capped), htmlContentSection(capped));
  }
}

/* ------------------------------------------------------------- capping */

function capExportText(value: string): string {
  if (value.length <= CONTENT_EXPORT_MAX_CHARS) return value;
  const shown = value.slice(0, CONTENT_EXPORT_MAX_CHARS);
  return `${shown}\n\n[truncated: showing ${CONTENT_EXPORT_MAX_CHARS} of ${value.length} chars]`;
}

/**
 * Deep-cap every string in a content subtree. Shape and discriminants are
 * preserved (they are short and never touched in practice), so the outbound
 * type stays the same and JSON keeps its stable structure.
 */
function capContentValue<T>(value: T): T {
  if (typeof value === "string") return capExportText(value) as T;
  if (Array.isArray(value)) {
    return value.map((item) => capContentValue(item)) as T;
  }
  if (typeof value === "object" && value !== null) {
    const capped: Record<string, unknown> = {};
    for (const [key, entry] of Object.entries(value)) {
      // Own-property copy (the MEDIUM-2 pattern): an own `__proto__` key from
      // stored JSON would rewrite `capped`'s [[Prototype]] and be dropped under
      // a plain assignment. Flags match a normal assignment, so key order and
      // JSON output are unchanged.
      Object.defineProperty(capped, key, {
        value: capContentValue(entry),
        enumerable: true,
        writable: true,
        configurable: true,
      });
    }
    return capped as T;
  }
  return value;
}

/* --------------------------------------------------------------- JSON */

/**
 * JSON carries content on `requests[].content`. A `null` content is dropped
 * from the emitted object (never emitted as `"content": null`), which is what
 * makes the omit flag a clean structural strip and keeps a content-free
 * request byte-identical to the pre-card-009 export shape.
 */
function jsonWithoutEmptyContent(document: string): string {
  const parsed = JSON.parse(document) as Record<string, unknown>;
  const requests = parsed.requests;
  if (Array.isArray(requests)) {
    parsed.requests = requests.map((request: unknown) => {
      if (typeof request !== "object" || request === null) return request;
      const record = request as Record<string, unknown>;
      if (!Object.prototype.hasOwnProperty.call(record, "content")) return record;
      if (record.content !== null) return record;
      const withoutContent = { ...record };
      delete withoutContent.content;
      return withoutContent;
    });
  }
  return `${JSON.stringify(parsed, null, 2)}\n`;
}

/* ----------------------------------------------------------- Markdown */

const MARKDOWN_TRAILER = "_Generated locally; no network access was used._";

function withMarkdownContent(document: string, section: readonly string[]): string {
  if (section.length === 0) return document;
  const body = [...section];
  while (body.length > 0 && body[body.length - 1] === "") body.pop();
  const block = ["## Session content", "", ...body, ""].join("\n") + "\n";
  const trailerIndex = document.lastIndexOf(MARKDOWN_TRAILER);
  if (trailerIndex === -1) return `${document}\n${block}`;
  return `${document.slice(0, trailerIndex)}${block}${document.slice(trailerIndex)}`;
}

/**
 * One subsection per request that retained content. Bodies are fenced code, so
 * stored Markdown is shown as inert text; the fence is longer than any backtick
 * run in the body, so a body cannot close its own block. Labels that sit OUTSIDE
 * a fence go through {@link markdownInline}.
 */
function markdownContentSection(payload: ExportPayload): string[] {
  const sessionLabels = new Map(payload.sessions.map((session) => [session.id, session.title]));
  const lines: string[] = [];
  for (const request of payload.requests) {
    const content = request.content;
    if (content === null || !requestHasExportableContent(content)) continue;
    lines.push(`### Request ${markdownInline(request.id)}`, "");
    lines.push(`- Session: ${markdownInline(sessionLabels.get(request.sessionId) ?? "untitled")}`);
    lines.push(`- Model: ${markdownInline(request.modelId)}`, "");

    if (content.promptText !== null && content.promptText.length > 0) {
      lines.push("**Prompt**", "", ...markdownFence(content.promptText), "");
    }

    content.responseEntries.forEach((entry, index) => {
      const body = entryBodyText(entry);
      if (body === null) return;
      lines.push(
        `**Response ${index + 1}**${markdownInline(entryLabel(entry))}`,
        "",
        ...markdownFence(body),
        "",
      );
    });

    content.toolCallRounds.forEach((round, index) => {
      lines.push(...markdownRound(round, index));
    });

    (content.steps ?? []).forEach((step, index) => {
      lines.push(...markdownStep(step, index));
    });
  }
  return lines;
}

/**
 * One virtual-turn step as inert fenced blocks (card 015 fix P2-3). A step with
 * nothing displayable renders no heading, so a virtual turn can never export an
 * empty section. Tool arguments are fenced exactly like a round's.
 */
function markdownStep(step: ContentStep, index: number): string[] {
  const text = typeof step.text === "string" && step.text.length > 0 ? step.text : null;
  const reasoning =
    typeof step.reasoningText === "string" && step.reasoningText.length > 0
      ? step.reasoningText
      : null;
  const toolName =
    typeof step.toolName === "string" && step.toolName.length > 0 ? step.toolName : null;
  const args =
    typeof step.toolArguments === "string" && step.toolArguments.length > 0
      ? step.toolArguments
      : null;
  if (text === null && reasoning === null && toolName === null && args === null) return [];

  const outcome =
    step.toolSuccess === true ? ", ok" : step.toolSuccess === false ? ", failed" : "";
  const lines: string[] = [
    `**Step ${index + 1}** (${markdownInline(step.role)}${outcome})`,
    "",
  ];
  if (text !== null) lines.push(...markdownFence(text), "");
  if (reasoning !== null) {
    lines.push("_Reasoning_", "", ...markdownFence(reasoning), "");
  }
  if (toolName !== null) lines.push(`_Tool call: ${markdownInline(toolName)}_`, "");
  if (args !== null) lines.push(...markdownFence(args), "");
  return lines;
}

/** One tool round as inert fenced blocks: response, reasoning, tool calls. */
function markdownRound(round: ContentRound, index: number): string[] {
  const lines: string[] = [`**Tool round ${index + 1}**`, ""];
  if (typeof round.response === "string" && round.response.length > 0) {
    lines.push("_Response_", "", ...markdownFence(round.response), "");
  }
  const thinking = round.thinking?.text;
  if (typeof thinking === "string" && thinking.length > 0) {
    lines.push("_Reasoning_", "", ...markdownFence(thinking), "");
  }
  for (const call of round.toolCalls ?? []) {
    const name = typeof call.name === "string" && call.name.length > 0 ? call.name : "tool";
    if (typeof call.arguments === "string" && call.arguments.length > 0) {
      lines.push(`_Tool call: ${markdownInline(name)}_`, "", ...markdownFence(call.arguments), "");
    } else {
      lines.push(`_Tool call: ${markdownInline(name)}_`, "");
    }
  }
  return lines;
}

/**
 * Fence one Markdown code block. The opening fence is one backtick longer than
 * the longest backtick run in the body (minimum three), so stored text that
 * contains a fence can never close the block early or leak into the report.
 */
function markdownFence(text: string): string[] {
  const runs = text.match(/`+/g) ?? [];
  const longest = runs.reduce((max, run) => Math.max(max, run.length), 0);
  const fence = "`".repeat(Math.max(3, longest + 1));
  return [`${fence}text`, text, fence];
}

/* --------------------------------------------------------------- HTML */

const HTML_TRAILER = "</main>";

const EXPORT_CONTENT_STYLES = [
  "article + article { margin-top: 24px; }",
  "h3 { font-size: 1rem; margin: 16px 0 6px; }",
  "h4 { font-size: 0.85rem; margin: 12px 0 4px; color: var(--muted); }",
  "pre.content-block { margin: 0; padding: 12px; background: var(--bg); border: 1px solid var(--line); border-radius: 8px; white-space: pre-wrap; word-break: break-word; font-size: 0.85rem; }",
].join("\n");

function withHtmlContent(document: string, section: string | null): string {
  if (section === null) return document;
  const withStyles = document.replace("</style>", `${EXPORT_CONTENT_STYLES}\n</style>`);
  const index = withStyles.lastIndexOf(HTML_TRAILER);
  if (index === -1) return `${withStyles}\n${section}\n`;
  return `${withStyles.slice(0, index)}${section}\n${withStyles.slice(index)}`;
}

/** `Session content` section body; `null` when no request retained content. */
function htmlContentSection(payload: ExportPayload): string | null {
  const sessionLabels = new Map(payload.sessions.map((session) => [session.id, session.title]));
  const articles: string[] = [];
  for (const request of payload.requests) {
    const content = request.content;
    if (content === null || !requestHasExportableContent(content)) continue;
    const blocks: string[] = [
      `<h3>Request ${escapeHtml(request.id)}</h3>`,
      `<p class="meta">Session: ${escapeHtml(sessionLabels.get(request.sessionId) ?? "untitled")} · Model: ${escapeHtml(request.modelId)}</p>`,
    ];

    if (content.promptText !== null && content.promptText.length > 0) {
      blocks.push("<h4>Prompt</h4>", htmlPre(content.promptText));
    }

    content.responseEntries.forEach((entry, index) => {
      const body = entryBodyText(entry);
      if (body === null) return;
      blocks.push(`<h4>Response ${index + 1}${escapeHtml(entryLabel(entry))}</h4>`, htmlPre(body));
    });

    content.toolCallRounds.forEach((round, index) => {
      blocks.push(...htmlRound(round, index));
    });

    (content.steps ?? []).forEach((step, index) => {
      blocks.push(...htmlStep(step, index));
    });

    articles.push(`<article>${blocks.join("")}</article>`);
  }
  return articles.length === 0
    ? null
    : `<section><h2>Session content</h2>${articles.join("")}</section>`;
}

/** One virtual-turn step as escaped, inert HTML (card 015 fix P2-3). */
function htmlStep(step: ContentStep, index: number): string[] {
  const text = typeof step.text === "string" && step.text.length > 0 ? step.text : null;
  const reasoning =
    typeof step.reasoningText === "string" && step.reasoningText.length > 0
      ? step.reasoningText
      : null;
  const toolName =
    typeof step.toolName === "string" && step.toolName.length > 0 ? step.toolName : null;
  const args =
    typeof step.toolArguments === "string" && step.toolArguments.length > 0
      ? step.toolArguments
      : null;
  if (text === null && reasoning === null && toolName === null && args === null) return [];

  const outcome =
    step.toolSuccess === true ? ", ok" : step.toolSuccess === false ? ", failed" : "";
  const blocks: string[] = [
    `<h4>Step ${index + 1} (${escapeHtml(step.role)}${outcome})</h4>`,
  ];
  if (text !== null) blocks.push(htmlPre(text));
  if (reasoning !== null) blocks.push('<p class="meta">Reasoning</p>', htmlPre(reasoning));
  if (toolName !== null) {
    blocks.push(`<p class="meta">Tool call: ${escapeHtml(toolName)}</p>`);
  }
  if (args !== null) blocks.push(htmlPre(args));
  return blocks;
}

function htmlRound(round: ContentRound, index: number): string[] {
  const blocks: string[] = [`<h4>Tool round ${index + 1}</h4>`];
  if (typeof round.response === "string" && round.response.length > 0) {
    blocks.push('<p class="meta">Response</p>', htmlPre(round.response));
  }
  const thinking = round.thinking?.text;
  if (typeof thinking === "string" && thinking.length > 0) {
    blocks.push('<p class="meta">Reasoning</p>', htmlPre(thinking));
  }
  for (const call of round.toolCalls ?? []) {
    const name = typeof call.name === "string" && call.name.length > 0 ? call.name : "tool";
    blocks.push(`<p class="meta">Tool call: ${escapeHtml(name)}</p>`);
    if (typeof call.arguments === "string" && call.arguments.length > 0) {
      blocks.push(htmlPre(call.arguments));
    }
  }
  return blocks;
}

function htmlPre(text: string): string {
  return `<pre class="content-block">${escapeHtml(text)}</pre>`;
}

/* ------------------------------------------------------------- shared */

/**
 * True when an export section for this request would render at least one body.
 * Prevents a request heading with nothing under it (card 015 virtual turns).
 */
function requestHasExportableContent(content: RedactedRequestContent): boolean {
  if (content.promptText !== null && content.promptText.length > 0) return true;
  if (content.responseEntries.some((entry) => entryBodyText(entry) !== null)) return true;
  if (content.toolCallRounds.some((round) => roundHasBody(round))) return true;
  return (content.steps ?? []).some((step) => stepHasBody(step));
}

function roundHasBody(round: ContentRound): boolean {
  if (typeof round.response === "string" && round.response.length > 0) return true;
  if (typeof round.thinking?.text === "string" && round.thinking.text.length > 0) return true;
  return (round.toolCalls?.length ?? 0) > 0;
}

function stepHasBody(step: ContentStep): boolean {
  return (
    (typeof step.text === "string" && step.text.length > 0) ||
    (typeof step.reasoningText === "string" && step.reasoningText.length > 0) ||
    (typeof step.toolName === "string" && step.toolName.length > 0) ||
    (typeof step.toolArguments === "string" && step.toolArguments.length > 0)
  );
}

/**
 * The displayable body of one response entry: its `value` string, else the
 * `invocationMessage` label when the carrier has no value text. The verified
 * empty-array `value` yields `null` — never invented text.
 */
function entryBodyText(entry: ContentEntry): string | null {
  if ("value" in entry && typeof entry.value === "string" && entry.value.length > 0) {
    return entry.value;
  }
  if (
    "invocationMessage" in entry &&
    typeof entry.invocationMessage === "string" &&
    entry.invocationMessage.length > 0
  ) {
    return entry.invocationMessage;
  }
  return null;
}

/** ` (thinking)` / ` (toolInvocationSerialized, sub-agent)`, or empty. */
function entryLabel(entry: ContentEntry): string {
  const tags: string[] = [];
  if ("kind" in entry && typeof entry.kind === "string" && entry.kind.length > 0) {
    tags.push(entry.kind);
  }
  if ("fromSubAgent" in entry && entry.fromSubAgent === true) tags.push("sub-agent");
  return tags.length === 0 ? "" : ` (${tags.join(", ")})`;
}
