import { useEffect, useState } from "react";

import type { ApiClient } from "../lib/api.ts";
import type {
  ContentPagingPart,
  ContentPreviewWithSteps,
  ContentResponseEntryPreview,
  ContentRoundPreview,
  ContentStepPreview,
  ContentTextPreview,
  ContentToolCallPreview,
} from "../lib/apiTypes.ts";
import {
  appendContentPage,
  charCountLabel,
  classifyResponseEntry,
  contentIsEmpty,
  entriesCountLabel,
  hasPreviewText,
  nextStepIndex,
  prettyJsonText,
  stepOverflowLabel,
  technicalTextOrPlaceholder,
  truncationLabel,
  usageRowsLabel,
} from "../lib/content.ts";
import { formatTimestamp } from "../lib/format.ts";

/**
 * Request-detail chat content (card 009 Phase 5).
 *
 * Every stored string is rendered as an inert text node inside `pre`/`p`
 * (React escaping only — never HTML, never Markdown). Sub-agent turns and
 * technical carriers are collapsed native `details`/`summary` blocks; large
 * bodies page through the char-based sub-route with the server cursor.
 */

const TEXT_BLOCK_CLASS =
  "max-h-64 overflow-auto whitespace-pre-wrap break-words rounded-[12px] border border-hairline bg-glass-input p-2 font-mono text-xs leading-relaxed text-ink-soft";
const PROSE_BLOCK_CLASS = TEXT_BLOCK_CLASS + " font-sans";
const TECHNICAL_ROW_CLASS = "border border-hairline px-2.5 py-2";
const SUMMARY_CLASS = "cursor-pointer text-xs font-medium text-ink-soft";

interface ContentRequestProps {
  client: ApiClient;
  sessionId: string;
  requestId: string;
}

interface TextBlockProps extends ContentRequestProps {
  preview: ContentTextPreview | null;
  label: string;
  /** Mono styling for tool/technical payloads; body text stays prose. */
  mono?: boolean;
  /** Sub-route carrier when the block may page; `null` keeps it preview-only. */
  page?: { part: ContentPagingPart; index: number; full?: boolean } | null;
  /** Placeholder when the carrier holds no text (technical rows keep "(empty)"). */
  emptyLabel?: string;
  /**
   * Card 019 Phase 4: when true, fetch the full body from offset 0 with
   * `full=1` as soon as the block mounts (message carriers only; raw context
   * dialog). Reuses the same cursor/paging path for bodies above the ceiling.
   */
  autoFull?: boolean;
  /**
   * Card 019 Phase 4: flattened carriers (`step` tool rows, `round`) restart
   * their paging cursor at 0 because a per-field preview length is not an
   * offset into the flattened source.
   */
  pageFromStart?: boolean;
}

/**
 * One inert text carrier with its honesty line and, when pageable, a
 * `Load full text` control. The cursor starts at the preview length, so every
 * click appends only the unseen tail; a loading guard and the server cursor make
 * a re-entrant fetch idempotent (`appendContentPage`).
 */
export function TextBlock({
  client,
  sessionId,
  requestId,
  preview,
  label,
  mono = false,
  page = null,
  emptyLabel = "(no text)",
  autoFull = false,
  pageFromStart = false,
}: TextBlockProps) {
  const [text, setText] = useState(preview?.text ?? "");
  const [cursor, setCursor] = useState<number | null>(
    autoFull
      ? null
      : page !== null && preview !== null && preview.truncated
        ? pageFromStart
          ? 0
          : preview.text.length
        : null,
  );
  const [totalChars, setTotalChars] = useState(preview?.totalChars ?? 0);
  const [status, setStatus] = useState<"idle" | "loading" | "error">("idle");

  const pagePart = page?.part;
  const pageIndex = page?.index;
  const pageFull = page?.full === true;

  useEffect(() => {
    if (
      !autoFull ||
      pagePart === undefined ||
      pageIndex === undefined ||
      preview === null ||
      !preview.truncated
    ) {
      return;
    }
    let cancelled = false;
    setStatus("loading");
    client
      .requestContent(sessionId, requestId, {
        part: pagePart,
        index: pageIndex,
        offset: 0,
        ...(pageFull ? { full: true } : {}),
      })
      .then((next) => {
        if (cancelled) return;
        setText(next.text);
        setTotalChars(next.totalChars);
        setCursor(next.hasMore ? next.nextOffset : null);
        setStatus("idle");
      })
      .catch(() => {
        if (!cancelled) setStatus("error");
      });
    return () => {
      cancelled = true;
    };
  }, [autoFull, client, sessionId, requestId, pagePart, pageIndex, pageFull, preview]);

  async function loadMore(): Promise<void> {
    if (page === null || cursor === null || status === "loading") return;
    setStatus("loading");
    try {
      const next = await client.requestContent(sessionId, requestId, {
        part: page.part,
        index: page.index,
        offset: cursor,
        ...(page.full === true ? { full: true } : {}),
      });
      setText((current) => appendContentPage(current, next));
      setTotalChars(next.totalChars);
      setCursor(next.hasMore ? next.nextOffset : null);
      setStatus("idle");
    } catch {
      setStatus("error");
    }
  }

  const truncated = truncationLabel(preview) !== null && (page === null || cursor !== null);

  return (
    <div className="space-y-1">
      <p className="text-xs text-ink-muted">
        {label} · {charCountLabel(hasPreviewText(preview) ? totalChars : null)}
      </p>
      {hasPreviewText(preview) ? (
        <pre className={mono ? TEXT_BLOCK_CLASS : PROSE_BLOCK_CLASS}>{text}</pre>
      ) : (
        <p className="text-sm text-ink-muted">{emptyLabel}</p>
      )}
      {truncated ? (
        <p className="text-xs text-ink-muted">
          {page !== null ? "truncated — full text" : "truncated"}
        </p>
      ) : null}
      {page !== null && cursor !== null ? (
        <button
          type="button"
          className="glass-button"
          data-size="sm"
          disabled={status === "loading"}
          onClick={() => void loadMore()}
        >
          {status === "loading" ? "Loading…" : "Load full text"}
        </button>
      ) : null}
      {status === "error" ? (
        <p role="alert" className="text-xs text-danger">
          Could not load the full text.
        </p>
      ) : null}
    </div>
  );
}

/**
 * Pages the whole flattened round text (response, reasoning, each tool name and
 * JSON arguments, blank-line separated) once a field was truncated. The
 * sub-route's `round` carrier is the only faithful whole-round source.
 */
function RoundFullText({
  client,
  sessionId,
  requestId,
  index,
}: ContentRequestProps & { index: number }) {
  const [text, setText] = useState<string | null>(null);
  const [cursor, setCursor] = useState<number | null>(0);
  const [status, setStatus] = useState<"idle" | "loading" | "error">("idle");

  async function loadMore(): Promise<void> {
    if (cursor === null || status === "loading") return;
    setStatus("loading");
    try {
      const page = await client.requestContent(sessionId, requestId, {
        part: "round",
        index,
        offset: cursor,
      });
      setText((current) => appendContentPage(current ?? "", page));
      setCursor(page.hasMore ? page.nextOffset : null);
      setStatus("idle");
    } catch {
      setStatus("error");
    }
  }

  return (
    <div className="space-y-1">
      {cursor !== null ? (
        <button
          type="button"
          className="glass-button"
          data-size="sm"
          disabled={status === "loading"}
          onClick={() => void loadMore()}
        >
          {status === "loading" ? "Loading…" : "Load full round text"}
        </button>
      ) : null}
      {text !== null ? <pre className={TEXT_BLOCK_CLASS}>{text}</pre> : null}
      {status === "error" ? (
        <p role="alert" className="text-xs text-danger">
          Could not load the full round text.
        </p>
      ) : null}
    </div>
  );
}

/** One tool call inside a round: name plus pretty-printed JSON arguments. */
function ToolCallRow({ call }: { call: ContentToolCallPreview }) {
  const pretty = call.arguments === null ? null : prettyJsonText(call.arguments.text);
  return (
    <li className={TECHNICAL_ROW_CLASS}>
      <p className="text-xs font-medium text-ink-soft">{call.name ?? "tool"}</p>
      {pretty === null ? (
        <p className="mt-1 text-xs text-ink-muted">(empty)</p>
      ) : (
        <pre className="mt-1 max-h-48 overflow-auto whitespace-pre-wrap break-words font-mono text-xs text-ink-soft">
          {pretty.text}
        </pre>
      )}
      {call.arguments !== null && call.arguments.truncated ? (
        <p className="mt-1 text-xs text-ink-muted">truncated — full text</p>
      ) : null}
    </li>
  );
}

/**
 * Pages the whole flattened step text (body, reasoning, tool name and JSON
 * arguments, blank-line separated) once ANY field was truncated. The sub-route
 * `step` carrier is the only faithful whole-step source, so the cursor always
 * starts at 0 — per-field preview lengths are not offsets into the flattened
 * carrier.
 */
function StepFullText({
  client,
  sessionId,
  requestId,
  index,
}: ContentRequestProps & { index: number }) {
  const [text, setText] = useState<string | null>(null);
  const [cursor, setCursor] = useState<number | null>(0);
  const [status, setStatus] = useState<"idle" | "loading" | "error">("idle");

  async function loadMore(): Promise<void> {
    if (cursor === null || status === "loading") return;
    setStatus("loading");
    try {
      const page = await client.requestContent(sessionId, requestId, {
        part: "step",
        index,
        offset: cursor,
      });
      setText((current) => appendContentPage(current ?? "", page));
      setCursor(page.hasMore ? page.nextOffset : null);
      setStatus("idle");
    } catch {
      setStatus("error");
    }
  }

  return (
    <div className="space-y-1">
      {cursor !== null ? (
        <button
          type="button"
          className="glass-button"
          data-size="sm"
          disabled={status === "loading"}
          onClick={() => void loadMore()}
        >
          {status === "loading" ? "Loading…" : "Load full step text"}
        </button>
      ) : null}
      {text !== null ? <pre className={TEXT_BLOCK_CLASS}>{text}</pre> : null}
      {status === "error" ? (
        <p role="alert" className="text-xs text-danger">
          Could not load the full step text.
        </p>
      ) : null}
    </div>
  );
}

/**
 * One virtual-turn step (card 015, Raw-messages style).
 *
 * The summary keeps the structural fields — role badge, `events.jsonl` id,
 * timestamp, and for a tool step the tool name and outcome — while the body is
 * inert text inside a native `details` disclosure. Tool arguments are parsed
 * JSON pretty-printed (never `eval`'d), and any truncated carrier pages the
 * whole step through the same content sub-route.
 */
function StepRow({
  step,
  index,
  client,
  sessionId,
  requestId,
}: ContentRequestProps & { step: ContentStepPreview; index: number }) {
  const isTool = step.role === "tool";
  const outcome =
    step.toolSuccess === true ? "ok" : step.toolSuccess === false ? "failed" : null;
  const pretty =
    step.toolArguments === null ? null : prettyJsonText(step.toolArguments.text);
  const truncated =
    step.text?.truncated === true ||
    step.reasoningText?.truncated === true ||
    step.toolArguments?.truncated === true;

  return (
    <li className="glass-raised space-y-2 p-2.5">
      <p className="text-xs font-medium text-ink-soft">
        {stepPartLabel(index, step.role)}
      </p>
      <details>
        <summary className={SUMMARY_CLASS}>
          <span className="badge" data-tone={isTool ? undefined : "accent"}>
            {step.role}
          </span>{" "}
          <span className="break-all font-mono text-ink-muted">{step.id ?? "—"}</span>{" "}
          <span className="text-ink-muted">{formatTimestamp(step.timestamp)}</span>
          {step.toolName !== null ? (
            <>
              {" · "}
              <span className="font-mono text-ink-soft">{step.toolName}</span>
            </>
          ) : null}
          {outcome !== null ? <span className="text-ink-muted"> · {outcome}</span> : null}
        </summary>
        <div className="mt-2 space-y-2">
          {step.text !== null ? (
            <RequestPartText
              client={client}
              sessionId={sessionId}
              requestId={requestId}
              preview={step.text}
              page={{ part: "step", index }}
              isMessage={!isTool}
              mono={isTool}
            />
          ) : (
            <p className="text-sm text-ink-muted">(no text)</p>
          )}
          {step.reasoningText !== null ? (
            <TextBlock
              client={client}
              sessionId={sessionId}
              requestId={requestId}
              preview={step.reasoningText}
              label="Reasoning"
            />
          ) : null}
          {pretty !== null ? (
            <div className="space-y-1">
              <p className="text-xs text-ink-muted">Arguments</p>
              <pre className={TEXT_BLOCK_CLASS}>{pretty.text}</pre>
              {step.toolArguments !== null && step.toolArguments.truncated ? (
                <p className="text-xs text-ink-muted">truncated — full text</p>
              ) : null}
            </div>
          ) : null}
          {truncated ? (
            <StepFullText
              client={client}
              sessionId={sessionId}
              requestId={requestId}
              index={index}
            />
          ) : null}
        </div>
      </details>
    </li>
  );
}

/** One overflow step body (beyond the server's per-view step cap). */
interface OverflowStepBody {
  index: number;
  text: string;
  cursor: number | null;
}

/**
 * Reach the steps past the server cap (card 015 fix P2-4): the preview carries
 * the first `CONTENT_MAX_RESPONSE_ENTRIES` steps plus the EXACT count, and each
 * remaining step is fetched by INDEX through the existing content sub-route
 * (`part=step&index=N`). The metadata beyond the cap is intentionally not
 * invented: the overflow rows are labelled by position and show the real text.
 */
function StepOverflow({
  client,
  sessionId,
  requestId,
  firstIndex,
  total,
}: ContentRequestProps & { firstIndex: number; total: number }) {
  const [rows, setRows] = useState<OverflowStepBody[]>([]);
  const [nextIndex, setNextIndex] = useState<number | null>(() =>
    nextStepIndex(firstIndex, total),
  );
  const [status, setStatus] = useState<"idle" | "loading" | "error">("idle");

  async function loadNext(): Promise<void> {
    if (nextIndex === null || status === "loading") return;
    setStatus("loading");
    try {
      const page = await client.requestContent(sessionId, requestId, {
        part: "step",
        index: nextIndex,
        offset: 0,
      });
      setRows((current) => [
        ...current,
        {
          index: nextIndex,
          text: page.text,
          cursor: page.hasMore ? page.nextOffset : null,
        },
      ]);
      setNextIndex(nextStepIndex(nextIndex + 1, total));
      setStatus("idle");
    } catch {
      setStatus("error");
    }
  }

  async function loadFull(index: number): Promise<void> {
    const row = rows.find((candidate) => candidate.index === index);
    if (row === undefined || row.cursor === null || status === "loading") return;
    setStatus("loading");
    try {
      const page = await client.requestContent(sessionId, requestId, {
        part: "step",
        index,
        offset: row.cursor,
      });
      setRows((current) =>
        current.map((candidate) =>
          candidate.index === index
            ? {
                index,
                text: appendContentPage(candidate.text, page),
                cursor: page.hasMore ? page.nextOffset : null,
              }
            : candidate,
        ),
      );
      setStatus("idle");
    } catch {
      setStatus("error");
    }
  }

  const overflow = stepOverflowLabel(firstIndex + rows.length, total);

  return (
    <div className="space-y-2">
      {overflow !== null ? <p className="text-xs text-ink-muted">{overflow}</p> : null}
      <ul className="space-y-2">
        {rows.map((row) => (
          <li key={row.index} className="glass-raised space-y-1 p-2.5">
            <p className="text-xs font-medium text-ink-soft">Step {row.index + 1}</p>
            <pre className={TEXT_BLOCK_CLASS}>{row.text}</pre>
            {row.cursor !== null ? (
              <button
                type="button"
                className="glass-button"
                data-size="sm"
                disabled={status === "loading"}
                onClick={() => void loadFull(row.index)}
              >
                {status === "loading" ? "Loading…" : "Load full step text"}
              </button>
            ) : null}
          </li>
        ))}
      </ul>
      {nextIndex !== null ? (
        <button
          type="button"
          className="glass-button"
          data-size="sm"
          disabled={status === "loading"}
          onClick={() => void loadNext()}
        >
          {status === "loading" ? "Loading…" : "Load more steps"}
        </button>
      ) : null}
      {status === "error" ? (
        <p role="alert" className="text-xs text-danger">
          Could not load the remaining steps.
        </p>
      ) : null}
    </div>
  );
}

function RoundBlock({
  round,
  client,
  sessionId,
  requestId,
}: ContentRequestProps & { round: ContentRoundPreview }) {
  const truncated =
    round.response?.truncated === true ||
    round.thinking?.truncated === true ||
    round.toolCalls.some((call) => call.arguments?.truncated === true);
  const empty =
    round.response === null && round.thinking === null && round.toolCalls.length === 0;

  return (
    <li className="glass-raised space-y-2 p-2.5">
      <p className="text-xs font-medium text-ink-soft">
        {roundPartLabel(round.index)}
      </p>
      {empty ? <p className="text-xs text-ink-muted">(empty)</p> : null}
      {round.response !== null ? (
        <TextBlock
          client={client}
          sessionId={sessionId}
          requestId={requestId}
          preview={round.response}
          label="Response"
        />
      ) : null}
      {round.thinking !== null ? (
        <TextBlock
          client={client}
          sessionId={sessionId}
          requestId={requestId}
          preview={round.thinking}
          label="Reasoning"
        />
      ) : null}
      {round.toolCalls.length > 0 ? (
        <ul className="space-y-1.5">
          {round.toolCalls.map((call, position) => (
            <ToolCallRow key={position} call={call} />
          ))}
        </ul>
      ) : null}
      {round.toolCallsTruncated ? (
        <p className="text-xs text-ink-muted">
          {entriesCountLabel(round.toolCallCount, true, "tool calls")}
        </p>
      ) : null}
      {truncated ? (
        <RoundFullText
          client={client}
          sessionId={sessionId}
          requestId={requestId}
          index={round.index}
        />
      ) : null}
    </li>
  );
}

/** One response carrier, rendered by its § 2.4 treatment. */
function ResponseEntry({
  entry,
  client,
  sessionId,
  requestId,
}: ContentRequestProps & { entry: ContentResponseEntryPreview }) {
  const treatment = responsePartTreatment(entry);
  const heading = entry.kind === null ? "Response" : entry.kind;
  const valueBlock = (
    <TextBlock
      client={client}
      sessionId={sessionId}
      requestId={requestId}
      preview={entry.value}
      label="Result"
      mono
      page={{ part: "response", index: entry.index }}
    />
  );

  if (treatment === "subAgent") {
    return (
      <li>
        <details className={TECHNICAL_ROW_CLASS}>
          <summary className={SUMMARY_CLASS}>{responsePartLabel(entry)}</summary>
          <div className="mt-2 space-y-2">
            {entry.invocationMessage !== null ? (
              <TextBlock
                client={client}
                sessionId={sessionId}
                requestId={requestId}
                preview={entry.invocationMessage}
                label={invocationPartLabel(entry.index)}
                page={{ part: "invocation", index: entry.index }}
              />
            ) : null}
            {valueBlock}
          </div>
        </details>
      </li>
    );
  }

  if (treatment === "tool") {
    return (
      <li className="glass-raised space-y-2 p-2.5">
        <p className="text-xs font-medium text-ink-soft">
          {responsePartLabel(entry)} · Tool{" "}
          <span className="font-mono">{entry.toolId ?? "unnamed"}</span>
        </p>
        {entry.invocationMessage !== null ? (
          <TextBlock
            client={client}
            sessionId={sessionId}
            requestId={requestId}
            preview={entry.invocationMessage}
            label={invocationPartLabel(entry.index)}
            page={{ part: "invocation", index: entry.index }}
          />
        ) : null}
        {valueBlock}
      </li>
    );
  }

  if (treatment === "technical") {
    return (
      <li>
        <details className={TECHNICAL_ROW_CLASS}>
          <summary className={SUMMARY_CLASS}>{heading} · technical</summary>
          <div className="mt-2 space-y-1">
            <p className="text-xs text-ink-muted">{responsePartLabel(entry)}</p>
            <TextBlock
              client={client}
              sessionId={sessionId}
              requestId={requestId}
              preview={entry.value}
              label="Result"
              mono
              emptyLabel="(empty)"
              page={{ part: "response", index: entry.index }}
            />
          </div>
        </details>
      </li>
    );
  }

  return (
    <li className="glass-raised space-y-1 p-2.5">
      <p className="text-xs font-medium text-ink-soft">{responsePartLabel(entry)}</p>
      <TextBlock
        client={client}
        sessionId={sessionId}
        requestId={requestId}
        preview={entry.value}
        label={treatment === "reasoning" ? "Reasoning" : "Response"}
        page={{ part: "response", index: entry.index }}
      />
    </li>
  );
}

export interface RequestContentSectionProps extends ContentRequestProps {
  content: ContentPreviewWithSteps | null;
  /** False hides the section entirely (toggle OFF; the fetch is skipped too). */
  show: boolean;
}

/**
 * The per-request content section: prompt → steps → response entries
 * (reasoning, tool and technical carriers included) → tool-call rounds
 * (card 020 Phase 1 order). Inert text only. Message carriers fetch their full
 * body through the shared `RequestPartText` viewer (`autoFull` / `full=1`);
 * tool/result carriers keep bounded previews and paging. No filter exists.
 */
export function RequestContentSection({
  client,
  sessionId,
  requestId,
  content,
  show,
}: RequestContentSectionProps) {
  if (!show) {
    return (
      <section aria-label="Request content" className="mt-3 border-t border-hairline pt-3">
        <p className="text-xs text-ink-muted">
          Content display is off. Enable it in Settings to inspect raw context.
        </p>
      </section>
    );
  }

  if (content === null) {
    return (
      <section aria-label="Request content" className="mt-3 border-t border-hairline pt-3">
        <p className="text-xs text-ink-muted">No content was retained for this request.</p>
      </section>
    );
  }

  const emptyPrompt = content.promptText === null && content.promptParts.length === 0;
  const emptyEntries = content.responseEntries.length === 0;
  const emptyRounds =
    content.toolCallRounds.length === 0 && content.toolCallRoundCount === 0;
  const emptySteps = content.steps.length === 0 && content.stepCount === 0;

  if (contentIsEmpty(content)) {
    return (
      <section aria-label="Request content" className="mt-3 border-t border-hairline pt-3">
        <p className="text-xs text-ink-muted">No content was retained for this request.</p>
      </section>
    );
  }

  return (
    <section aria-label="Request content" className="mt-3 space-y-3 border-t border-hairline pt-3">
      <div className="flex flex-wrap items-baseline justify-between gap-2">
        <h4 className="text-xs font-semibold text-ink">Session content</h4>
        <span className="text-xs text-ink-muted">your own data · shown locally</span>
      </div>

      {emptyPrompt && !emptySteps ? null : (
      <div className="space-y-1">
        <p className="text-xs font-semibold text-ink">Prompt</p>
        {content.promptText !== null ? (
          <RequestPartText
            client={client}
            sessionId={sessionId}
            requestId={requestId}
            preview={content.promptText}
            page={{ part: "prompt", index: 0 }}
            isMessage
          />
        ) : emptyPrompt ? (
          <p className="text-sm text-ink-muted">(no text)</p>
        ) : (
          <>
            {content.promptPartsTruncated ? (
              <p className="text-xs text-ink-muted">
                {entriesCountLabel(content.promptPartCount, true, "parts")}
              </p>
            ) : null}
            <ul className="space-y-1">
              {content.promptParts.map((part, position) => (
                <li key={position} className="border border-hairline px-2 py-1.5">
                  <span className="badge">{part.kind ?? "text"}</span>
                  <pre className="mt-1 max-h-48 overflow-auto whitespace-pre-wrap break-words font-mono text-xs text-ink-soft">
                    {technicalTextOrPlaceholder(part.text)}
                  </pre>
                  {part.text !== null && part.text.truncated ? (
                    <p className="mt-1 text-xs text-ink-muted">truncated</p>
                  ) : null}
                </li>
              ))}
            </ul>
          </>
        )}
      </div>
      )}

      {emptySteps ? null : (
        <div className="space-y-2">
          <div className="flex flex-wrap items-baseline justify-between gap-2">
            <p className="text-xs font-semibold text-ink">Steps</p>
            <span className="text-xs text-ink-muted">
              {entriesCountLabel(content.stepCount, content.stepsTruncated, "steps")}
            </span>
          </div>
          {usageRowsLabel(content.usageRows) !== null ? (
            <p className="text-xs text-ink-muted">{usageRowsLabel(content.usageRows)}</p>
          ) : null}
          <ul className="space-y-2">
            {content.steps.map((step, position) => (
              <StepRow
                key={(step.id ?? "step") + "-" + position}
                step={step}
                index={position}
                client={client}
                sessionId={sessionId}
                requestId={requestId}
              />
            ))}
          </ul>
          {stepOverflowLabel(content.steps.length, content.stepCount) !== null ? (
            <StepOverflow
              client={client}
              sessionId={sessionId}
              requestId={requestId}
              firstIndex={content.steps.length}
              total={content.stepCount}
            />
          ) : null}
        </div>
      )}

      {emptyEntries && !emptySteps ? null : (
      <div className="space-y-2">
        <div className="flex flex-wrap items-baseline justify-between gap-2">
          <p className="text-xs font-semibold text-ink">Response entries</p>
          <span className="text-xs text-ink-muted">
            {entriesCountLabel(
              content.responseEntryCount,
              content.responseEntriesTruncated,
              "entries",
            )}
          </span>
        </div>
        {emptyEntries ? (
          <p className="text-sm text-ink-muted">(no entries)</p>
        ) : (
          <ul className="space-y-2">
            {content.responseEntries.map((entry) => (
              <ResponseEntry
                key={entry.index}
                entry={entry}
                client={client}
                sessionId={sessionId}
                requestId={requestId}
              />
            ))}
          </ul>
        )}
      </div>
      )}

      {emptyRounds ? null : (
        <div className="space-y-2">
          <div className="flex flex-wrap items-baseline justify-between gap-2">
            <p className="text-xs font-semibold text-ink">Tool-call rounds</p>
            <span className="text-xs text-ink-muted">
              {entriesCountLabel(
                content.toolCallRoundCount,
                content.toolCallRoundsTruncated,
                "rounds",
              )}
            </span>
          </div>
          <ul className="space-y-2">
            {content.toolCallRounds.map((round) => (
              <RoundBlock
                key={round.index}
                round={round}
                client={client}
                sessionId={sessionId}
                requestId={requestId}
              />
            ))}
          </ul>
        </div>
      )}
    </section>
  );
}

/**
 * Shared per-request part viewer call (card 020 Phase 1): the single
 * full-message carrier site (`autoFull`, `full=1`) plus `pageFromStart` for
 * flattened tool/round carriers. The single paging state machine stays
 * `TextBlock`; no duplicate fetch logic, no filter, labels structural.
 */
function RequestPartText({
  client,
  sessionId,
  requestId,
  preview,
  page,
  isMessage,
  label,
  mono = false,
  emptyLabel = "(no text)",
}: ContentRequestProps & {
  preview: ContentTextPreview | null;
  page: { part: ContentPagingPart; index: number };
  isMessage: boolean;
  label?: string;
  mono?: boolean;
  emptyLabel?: string;
}) {
  const { part, index } = page;
  return (
    <TextBlock
      client={client}
      sessionId={sessionId}
      requestId={requestId}
      preview={preview}
      label={
        label ??
        (part === "prompt" ? "Full message" : isMessage ? "Full step" : "Preview")
      }
      mono={mono}
      emptyLabel={emptyLabel}
      page={{
        part,
        index,
        ...(isMessage ? { full: true } : {}),
      }}
      autoFull={isMessage}
      pageFromStart={part === "round" || (part === "step" && !isMessage)}
    />
  );
}

/** Shared response-carrier classification (card 020 Phase 1 lift). */
function responsePartTreatment(entry: ContentResponseEntryPreview) {
  return classifyResponseEntry(entry);
}

/** Structural part labels carried over from the dialog (card 020 Phase 1). */
function stepPartLabel(index: number, role: string): string {
  return `Step ${index + 1} · ${role}`;
}

function responsePartLabel(entry: ContentResponseEntryPreview): string {
  return `Response ${entry.index + 1} · ${entry.kind ?? "text"}${entry.fromSubAgent ? " · sub-agent" : ""}`;
}

function invocationPartLabel(index: number): string {
  return `Invocation ${index + 1}`;
}

function roundPartLabel(index: number): string {
  return `Round ${index + 1}`;
}
