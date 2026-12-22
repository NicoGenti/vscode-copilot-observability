import { useEffect, useMemo, useRef, useState } from "react";
import {
  Close as DialogClose,
  Content as DialogContent,
  Description as DialogDescription,
  Overlay as DialogOverlay,
  Portal as DialogPortal,
  Root as DialogRoot,
  Title as DialogTitle,
} from "@radix-ui/react-dialog";

import type { ApiClient } from "../lib/api.ts";
import type {
  ContentPagingPart,
  ContentPreviewWithSteps,
  ContentTextPreview,
  RedactedRequest,
} from "../lib/apiTypes.ts";
import { classifyResponseEntry } from "../lib/content.ts";
import { TextBlock } from "./RequestContent.tsx";

/**
 * Raw context dialog (card 019 Phase 4).
 *
 * Lists the existing per-request content carriers with the fixed filter set
 * and renders ONE selected carrier in a viewer. Message carriers (`prompt`
 * and `step` rows whose role is user/assistant/system) are fetched through the
 * existing content sub-route with `full=1` so persisted system/user bodies
 * render in FULL up to FULL_MESSAGE_CHARS; tool/result carriers keep the
 * existing 4000-char preview + truncation marker + paging. With content
 * display OFF the dialog shows the honest disabled state and issues no fetch.
 * Bodies render only inside the inert-text viewer; labels/headings carry
 * structural descriptors only (DR-2).
 */

const FILTERS = ["All", "System", "User", "Assistant", "Tools"] as const;
type RawFilter = (typeof FILTERS)[number];
const FILTER_ALL = FILTERS[0];
const FILTER_SYSTEM = FILTERS[1];
const FILTER_USER = FILTERS[2];
const FILTER_ASSISTANT = FILTERS[3];
const FILTER_TOOLS = FILTERS[4];

interface RawContextPart {
  key: string;
  requestId: string;
  requestIndex: number;
  part: ContentPagingPart;
  index: number;
  label: string;
  preview: ContentTextPreview | null;
  bucket: RawFilter;
  /** True for message carriers that qualify for the full-body fetch. */
  isMessage: boolean;
}

interface RawContextGroup {
  requestId: string;
  requestIndex: number;
  parts: RawContextPart[];
}

export interface RawContextDialogProps {
  client: ApiClient;
  sessionId: string;
  requests: readonly RedactedRequest[];
  /** False renders the honest disabled state and performs no fetch. */
  showContent: boolean;
  open: boolean;
  onOpenChange: (open: boolean) => void;
}

function promptPreview(content: ContentPreviewWithSteps): ContentTextPreview | null {
  if (content.promptText !== null) return content.promptText;
  const texts: string[] = [];
  let totalChars = 0;
  let truncated = false;
  for (const part of content.promptParts) {
    if (part.text === null) continue;
    if (part.text.text.length > 0) texts.push(part.text.text);
    totalChars += part.text.totalChars;
    if (part.text.truncated) truncated = true;
  }
  if (texts.length === 0) return null;
  const joined = texts.join("\n");
  if (joined.length !== totalChars) truncated = true;
  return { text: joined, totalChars, truncated };
}

function buildRawContextGroups(requests: readonly RedactedRequest[]): RawContextGroup[] {
  const groups: RawContextGroup[] = [];
  requests.forEach((request, position) => {
    const requestIndex = position + 1;
    const content = request.content ?? null;
    if (content === null) return;
    const parts: RawContextPart[] = [];

    for (const [stepIndex, step] of (content.steps ?? []).entries()) {
      const role = step.role;
      const bucket =
        role === "system"
          ? FILTER_SYSTEM
          : role === "user"
            ? FILTER_USER
            : role === "assistant"
              ? FILTER_ASSISTANT
              : FILTER_TOOLS;
      parts.push({
        key: `${request.id}:step:${stepIndex}`,
        requestId: request.id,
        requestIndex,
        part: "step",
        index: stepIndex,
        label: `Step ${stepIndex + 1} · ${role}`,
        preview: step.text ?? step.reasoningText ?? step.toolArguments,
        bucket,
        isMessage: role !== "tool",
      });
    }

    const prompt = promptPreview(content);
    if (prompt !== null) {
      parts.push({
        key: `${request.id}:prompt:0`,
        requestId: request.id,
        requestIndex,
        part: "prompt",
        index: 0,
        label: "Prompt",
        preview: prompt,
        bucket: FILTER_USER,
        isMessage: true,
      });
    }

    for (const entry of content.responseEntries) {
      const treatment = classifyResponseEntry(entry);
      const bucket =
        treatment === "tool" || treatment === "technical" ? FILTER_TOOLS : FILTER_ASSISTANT;
      parts.push({
        key: `${request.id}:response:${entry.index}`,
        requestId: request.id,
        requestIndex,
        part: "response",
        index: entry.index,
        label: `Response ${entry.index + 1} · ${entry.kind ?? "text"}${entry.fromSubAgent ? " · sub-agent" : ""}`,
        preview: entry.value,
        bucket,
        isMessage: false,
      });
      if (entry.invocationMessage !== null) {
        parts.push({
          key: `${request.id}:invocation:${entry.index}`,
          requestId: request.id,
          requestIndex,
          part: "invocation",
          index: entry.index,
          label: `Invocation ${entry.index + 1}`,
          preview: entry.invocationMessage,
          bucket: FILTER_TOOLS,
          isMessage: false,
        });
      }
    }

    for (const round of content.toolCallRounds) {
      const preview =
        round.response ??
        round.thinking ??
        round.toolCalls.find((call) => call.arguments !== null)?.arguments ??
        null;
      parts.push({
        key: `${request.id}:round:${round.index}`,
        requestId: request.id,
        requestIndex,
        part: "round",
        index: round.index,
        label: `Round ${round.index + 1}`,
        preview,
        bucket: FILTER_TOOLS,
        isMessage: false,
      });
    }

    if (parts.length > 0) groups.push({ requestId: request.id, requestIndex, parts });
  });
  return groups;
}

function RawContextViewer({
  client,
  sessionId,
  part,
}: {
  client: ApiClient;
  sessionId: string;
  part: RawContextPart;
}) {
  // Flattened carriers (`step` tool rows, `round`) have no per-field offset
  // into the carrier text, so their paging always restarts from offset 0 and
  // replaces the preview page with the faithful flattened source.
  const pageFromStart = part.part === "round" || (part.part === "step" && !part.isMessage);
  return (
    <div className="space-y-2">
      <h4 className="text-xs font-semibold text-ink">{part.label}</h4>
      <TextBlock
        client={client}
        sessionId={sessionId}
        requestId={part.requestId}
        preview={part.preview}
        label={
          part.part === "prompt"
            ? "Full message"
            : part.isMessage
              ? "Full step"
              : "Preview"
        }
        mono={part.bucket === FILTER_TOOLS}
        emptyLabel="(no text)"
        page={{
          part: part.part,
          index: part.index,
          ...(part.isMessage ? { full: true } : {}),
        }}
        autoFull={part.isMessage}
        pageFromStart={pageFromStart}
      />
    </div>
  );
}

export function RawContextDialog({
  client,
  sessionId,
  requests,
  showContent,
  open,
  onOpenChange,
}: RawContextDialogProps) {
  const [filter, setFilter] = useState<RawFilter>(FILTER_ALL);
  const [selectedKey, setSelectedKey] = useState<string | null>(null);
  const filterRef = useRef<HTMLDivElement | null>(null);
  const groups = useMemo(() => buildRawContextGroups(requests), [requests]);

  useEffect(() => {
    if (!open) return;
    setFilter(FILTER_ALL);
    setSelectedKey(null);
  }, [open]);

  const visibleGroups = groups
    .map((group) => ({
      ...group,
      parts: group.parts.filter(
        (part) => filter === FILTER_ALL || part.bucket === filter,
      ),
    }))
    .filter((group) => group.parts.length > 0);
  const visibleParts = visibleGroups.flatMap((group) => group.parts);
  const selectedPart =
    visibleParts.find((part) => part.key === selectedKey) ?? visibleParts[0] ?? null;

  return (
    <DialogRoot open={open} onOpenChange={onOpenChange}>
      <DialogPortal>
        <DialogOverlay className="dialog-overlay" />
        <DialogContent
          className="dialog-content glass-panel"
          aria-label="Raw context"
          onOpenAutoFocus={(event) => {
            const firstFilter =
              filterRef.current?.querySelector<HTMLButtonElement>("button") ?? null;
            if (firstFilter !== null) {
              event.preventDefault();
              firstFilter.focus();
            }
          }}
        >
          <div className="flex flex-wrap items-start justify-between gap-3">
            <div>
              <DialogTitle className="text-lg font-semibold text-ink">Raw context</DialogTitle>
              <DialogDescription className="mt-1 text-sm text-ink-soft">
                Per-request carriers. Message bodies render in full; tool and result carriers
                keep their bounded preview.
              </DialogDescription>
            </div>
            <DialogClose asChild>
              <button type="button" className="glass-button" data-size="sm">
                Close
              </button>
            </DialogClose>
          </div>

          {!showContent ? (
            <p className="mt-4 text-sm text-ink-muted">
              Content display is off. Enable it in Settings to inspect raw context.
            </p>
          ) : (
            <div className="mt-4 grid gap-4 lg:grid-cols-[minmax(0,1fr)_minmax(0,1.4fr)]">
              <div className="space-y-3">
                <div
                  ref={filterRef}
                  aria-label="Context filters"
                  className="flex flex-wrap gap-1"
                >
                  {FILTERS.map((item) => (
                    <button
                      key={item}
                      type="button"
                      className="tabs-trigger"
                      data-state={filter === item ? "active" : "inactive"}
                      aria-pressed={filter === item}
                      onClick={() => setFilter(item)}
                    >
                      {item}
                    </button>
                  ))}
                </div>

                {groups.length === 0 ? (
                  <p className="text-sm text-ink-muted">
                    No content was retained for this session.
                  </p>
                ) : visibleGroups.length === 0 ? (
                  <p className="text-sm text-ink-muted">No parts match this filter.</p>
                ) : (
                  <div className="max-h-96 space-y-3 overflow-y-auto pr-1">
                    {visibleGroups.map((group) => (
                      <div key={group.requestId} className="space-y-1">
                        <p className="text-xs font-semibold text-ink-soft">
                          Request #{group.requestIndex}
                        </p>
                        <ul className="space-y-1">
                          {group.parts.map((part) => (
                            <li key={part.key}>
                              <button
                                type="button"
                                aria-pressed={selectedPart?.key === part.key}
                                className="glass-raised w-full p-2 text-left"
                                onClick={() => setSelectedKey(part.key)}
                              >
                                <span className="block text-xs font-medium text-ink-soft">
                                  {part.label}
                                </span>
                                <span className="block text-xs text-ink-muted">
                                  {part.isMessage ? "full body" : "bounded preview"}
                                </span>
                              </button>
                            </li>
                          ))}
                        </ul>
                      </div>
                    ))}
                  </div>
                )}
              </div>

              <div className="min-w-0">
                {selectedPart === null ? (
                  <p className="text-sm text-ink-muted">Select a part to view its text.</p>
                ) : (
                  <RawContextViewer
                    key={selectedPart.key}
                    client={client}
                    sessionId={sessionId}
                    part={selectedPart}
                  />
                )}
              </div>
            </div>
          )}
        </DialogContent>
      </DialogPortal>
    </DialogRoot>
  );
}
