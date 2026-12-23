/**
 * Pure chat-content display helpers (card 009 Phase 5; no DOM).
 *
 * Stored content is UNTRUSTED TEXT: every helper here is string manipulation
 * only — no HTML, no Markdown interpretation, no `eval`. The React components
 * render the returned strings through ordinary text nodes (DR-2/§ 5 of
 * `docs/content-display-policy.md`).
 *
 * The treatment rules mirror § 2.4 of that note: legacy kind-less entries and
 * `thinking` render as body text, `toolInvocationSerialized` as a structured
 * row, every other typed kind as a collapsed/technical row, and a
 * `fromSubAgent` entry is collapsed by default.
 */

import type {
  ContentPreviewWithSteps,
  ContentResponseEntryPreview,
  ContentTextPreview,
  RequestContentPageWithStep,
} from "./apiTypes.ts";
import { formatCount } from "./format.ts";

/** Null/missing placeholder shared with the other formatters. */
const EM_DASH = "—";

/**
 * Typed response kinds that render as collapsed/technical rows rather than
 * prose (§ 2.4). Any unknown non-null kind also falls back to `technical`, so a
 * future carrier can never be rendered as instructions-following prose.
 */
export const TECHNICAL_ENTRY_KINDS: readonly string[] = [
  "textEditGroup",
  "codeblockUri",
  "inlineReference",
  "prepareToolInvocation",
  "mcpServersStarting",
  "undoStop",
  "progressTaskSerialized",
  "progressMessage",
  "confirmation",
  "elicitation",
  "elicitationSerialized",
  "warning",
  "autoModeResolution",
  "disabledClaudeHooks",
];

/** How one response entry is rendered. */
export type ContentEntryTreatment =
  | "body"
  | "reasoning"
  | "tool"
  | "technical"
  | "subAgent";

/**
 * Classify one response carrier. Sub-agent wins over every kind (the flag rides
 * `toolInvocationSerialized` in the source format but the collapse rule is about
 * the turn, not the carrier).
 */
export function classifyResponseEntry(
  entry: Pick<ContentResponseEntryPreview, "kind" | "fromSubAgent">,
): ContentEntryTreatment {
  if (entry.fromSubAgent) return "subAgent";
  if (entry.kind === "thinking") return "reasoning";
  if (entry.kind === "toolInvocationSerialized") return "tool";
  if (entry.kind !== null) return "technical";
  return "body";
}

/** True when `kind` is one of the documented technical carriers. */
export function isTechnicalKind(kind: string | null): boolean {
  return kind !== null && TECHNICAL_ENTRY_KINDS.includes(kind);
}

/**
 * Pretty-print a stored JSON argument string. On parse failure the raw string is
 * returned unchanged (`parsed: false`) so the UI shows it as inert text. Never
 * throws and never evaluates the value.
 */
export function prettyJsonText(raw: string): { text: string; parsed: boolean } {
  try {
    const parsed: unknown = JSON.parse(raw);
    return { text: JSON.stringify(parsed, null, 2), parsed: true };
  } catch {
    return { text: raw, parsed: false };
  }
}

/** Locale-grouped char count ("9,000 chars"), or the em dash. */
export function charCountLabel(totalChars: number | null | undefined): string {
  if (totalChars === null || totalChars === undefined || !Number.isFinite(totalChars)) {
    return EM_DASH;
  }
  return `${formatCount(totalChars)} chars`;
}

/**
 * The DR-11 truncation affordance, or `null` when the preview is complete.
 * The wording pairs with the `load more` button, which pages the full text.
 */
export function truncationLabel(preview: ContentTextPreview | null): string | null {
  return preview !== null && preview.truncated ? "truncated — full text" : null;
}

/** The counted thing a count line reports. */
export type ContentCountNoun = "entries" | "parts" | "tool calls" | "rounds" | "steps";

/** Singular/plural pair per counted thing (house count-line convention). */
const COUNT_NOUNS: Record<ContentCountNoun, readonly [string, string]> = {
  entries: ["entry", "entries"],
  parts: ["part", "parts"],
  "tool calls": ["tool call", "tool calls"],
  rounds: ["round", "rounds"],
  steps: ["step", "steps"],
};

/**
 * Honest count line (DR-11 precedent `from N samples`).
 *
 * - `from N <noun>` when the server capped the preview (a hidden tail exists);
 * - `N <noun>` when the list is complete;
 * - the em dash for a null/non-finite count.
 * The noun names what is counted (`parts`, `tool calls`, `rounds`), so a capped
 * prompt-part or tool-call list never claims to be `entries`.
 */
export function entriesCountLabel(
  count: number | null | undefined,
  truncated: boolean,
  noun: ContentCountNoun = "entries",
): string {
  if (count === null || count === undefined || !Number.isFinite(count)) return EM_DASH;
  const total = Math.max(0, Math.round(count));
  const [singular, plural] = COUNT_NOUNS[noun];
  const label = total === 1 ? singular : plural;
  return truncated ? `from ${formatCount(total)} ${label}` : `${formatCount(total)} ${label}`;
}

/**
 * Body-text placeholder: a response carrier may hold `""` (rendered by the
 * server as a null preview), which must keep its row and say so instead of
 * rendering a blank block.
 */
export function bodyTextOrPlaceholder(preview: ContentTextPreview | null): string {
  return preview === null || preview.text.length === 0 ? "(no text)" : preview.text;
}

/** Technical-row placeholder for an empty `value`/`[]` carrier. */
export function technicalTextOrPlaceholder(preview: ContentTextPreview | null): string {
  return preview === null || preview.text.length === 0 ? "(empty)" : preview.text;
}

/** True when the preview carries renderable text. */
export function hasPreviewText(preview: ContentTextPreview | null): boolean {
  return preview !== null && preview.text.length > 0;
}

/**
 * True when a `?content=1` preview has nothing displayable at all.
 *
 * A virtual-turn request whose carriers are empty but whose step list is not
 * MUST NOT render the "No content was retained" empty state (card 015 SC1), so
 * the step array and its exact count both participate in the check. The
 * `content === null` case is handled separately by the component: that is a
 * turn with usage but no attached events (the honest metric-only state).
 */
export function contentIsEmpty(content: ContentPreviewWithSteps): boolean {
  return (
    content.promptText === null &&
    content.promptParts.length === 0 &&
    content.responseEntries.length === 0 &&
    content.toolCallRounds.length === 0 &&
    content.toolCallRoundCount === 0 &&
    content.steps.length === 0 &&
    content.stepCount === 0
  );
}

/**
 * Honest label for a turn whose metrics are a SUM over its usage rows (card
 * 015): the UI never recomputes the aggregate, it only states its width. A
 * missing or non-positive width renders nothing (no invented attribution).
 */
export function usageRowsLabel(usageRows: number | null | undefined): string | null {
  if (usageRows === null || usageRows === undefined || !Number.isFinite(usageRows)) {
    return null;
  }
  const rows = Math.round(usageRows);
  if (rows <= 0) return null;
  return rows === 1 ? "metrics: sum of 1 usage row" : `metrics: sum of ${formatCount(rows)} usage rows`;
}

/**
 * Next step index to request when the preview carries only the first page
 * (card 015 fix P2-4). `null` means every step is already reachable. The
 * sub-route is char-paged per index, so the caller only advances the INDEX.
 */
export function nextStepIndex(
  stepsShown: number | null | undefined,
  stepCount: number | null | undefined,
): number | null {
  if (
    stepsShown === null ||
    stepsShown === undefined ||
    stepCount === null ||
    stepCount === undefined ||
    !Number.isFinite(stepsShown) ||
    !Number.isFinite(stepCount)
  ) {
    return null;
  }
  const shown = Math.max(0, Math.trunc(stepsShown));
  const total = Math.max(0, Math.trunc(stepCount));
  return shown < total ? shown : null;
}

/** Honest overflow line: `showing first 50 of 63 steps`, or `null` when complete. */
export function stepOverflowLabel(
  stepsShown: number | null | undefined,
  stepCount: number | null | undefined,
): string | null {
  if (nextStepIndex(stepsShown, stepCount) === null) return null;
  const shown = Math.max(0, Math.trunc(stepsShown ?? 0));
  const total = Math.max(0, Math.trunc(stepCount ?? 0));
  return `showing first ${formatCount(shown)} of ${formatCount(total)} steps`;
}

/* ------------------------------------------------------------------- paging */

/**
 * Append one sub-route page to the text already shown.
 *
 * The page carries the applied `offset`, so the result is rebuilt from the
 * cursor instead of blindly concatenating: re-applying the same page (a
 * double-click or a re-entrant fetch) is idempotent and can never duplicate a
 * tail. A page at offset 0 starts a fresh body.
 */
export function appendContentPage(current: string, page: RequestContentPageWithStep): string {
  if (page.offset <= 0) return page.text;
  return `${current.slice(0, page.offset)}${page.text}`;
}

/** The cursor for the next page, or `null` at the end of the carrier. */
export function nextContentCursor(page: RequestContentPageWithStep): number | null {
  return page.hasMore ? page.nextOffset : null;
}
