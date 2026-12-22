import { useEffect, useId, useMemo, useState, type FormEvent } from "react";
import {
  Content as TabsContent,
  List as TabsList,
  Root as TabsRoot,
  Trigger as TabsTrigger,
} from "@radix-ui/react-tabs";

import type { ApiClient } from "../lib/api.ts";
import type {
  ContentPreviewWithSteps,
  DigestResponse,
  GuardrailBudget,
  GuardrailRow,
  GuardrailsResponse,
  RecommendationRow,
  RedactedSession,
  RedactedSubagentInvocation,
  SessionDetail,
} from "../lib/apiTypes.ts";
import { storeLabel } from "../lib/apiTypes.ts";
import {
  errorMessage,
  formatCount,
  formatDuration,
  formatTimestamp,
  formatTokens,
  formatVote,
  timestampIso,
} from "../lib/format.ts";
import { getSettings } from "../lib/settings.ts";
import {
  createDetailDensityPreferenceStore,
  type DetailDensity,
} from "../lib/sessions.ts";
import {
  buildTrajectory,
  filterRequestsByAgent,
  formatRequestCache,
  formatThroughput,
  requestCacheRatio,
  requestThroughput,
  sessionFirstRequestAt,
  sessionLastRequestAt,
  sessionP90ElapsedMs,
  sessionP90WaitMs,
  summarizeVotes,
  trajectoryIsScrollable,
  type TrajectoryRow,
} from "../lib/trajectory.ts";
import { ExportBar } from "./ExportBar.tsx";
import { RequestContentSection } from "./RequestContent.tsx";
import { SessionCharts } from "./SessionCharts.tsx";
import { SessionContextPanel } from "./SessionContextPanel.tsx";
import { SubagentTrajectoryDialog } from "./SubagentTrajectoryDialog.tsx";
import { Toast } from "./Toast.tsx";

interface DetailState {
  status: "loading" | "ready" | "error";
  detail: SessionDetail | null;
  error: string | null;
}

function VoteBadge({ vote }: { vote: number | null }) {
  const label = formatVote(vote);
  const tone = vote === null || vote === 0 ? undefined : vote > 0 ? "up" : "down";
  return (
    <span className="badge" data-tone={tone}>
      {label}
    </span>
  );
}

/** One labelled metadata field inside the request disclosure panel. */
function DetailField({
  label,
  value,
  mono = false,
  primary,
}: {
  label: string;
  value: string;
  mono?: boolean;
  primary?: string;
}) {
  return (
    <div className="min-w-0">
      <dt className="text-ink-muted">{label}</dt>
      {primary !== undefined ? (
        <dd className="text-ink-soft">
          <span className="block truncate font-medium text-ink" title={primary}>
            {primary}
          </span>
          <span
            className={
              mono
                ? "block break-all font-mono text-xs text-ink-muted"
                : "block text-xs text-ink-muted"
            }
            title={value}
          >
            {value}
          </span>
        </dd>
      ) : (
        <dd className={mono ? "break-all font-mono text-ink-soft" : "text-ink-soft"}>{value}</dd>
      )}
    </div>
  );
}

/**
 * One trajectory row plus its per-request disclosure (R10). The summary keeps
 * the existing compact display; the panel renders every `RedactedRequest`
 * metadata field with the shared formatters and em-dash fallbacks, then the
 * card 009 content section (inert text; hidden when the setting is OFF).
 * Disclosure state is local, so several rows can stay open at once.
 */
function TrajectoryItem({
  row,
  sessionTitle,
  client,
  content,
  showContent,
  toolCallCount,
  mcpServerCount,
}: {
  row: TrajectoryRow;
  sessionTitle: string;
  client: ApiClient;
  content: ContentPreviewWithSteps | null;
  showContent: boolean;
  toolCallCount: number;
  mcpServerCount: number;
}) {
  const iso = timestampIso(row.timestamp);
  const detailsId = useId();
  const [open, setOpen] = useState(false);
  // Card 020 Phase 1: render the Details content once on first open, then keep
  // it mounted (hidden when collapsed) so the lazy `full=1` fetch happens only
  // for opened requests and cached bodies survive collapse/re-expand.
  const [everOpened, setEverOpened] = useState(false);
  const usage = row.usage;

  function toggleOpen(): void {
    const next = !open;
    setOpen(next);
    if (next) setEverOpened(true);
  }

  return (
    <li className="timeline-item pb-4">
      <span className="timeline-dot" aria-hidden="true">
        {row.index}
      </span>
      <div className="glass-raised p-3">
        <div className="flex flex-wrap items-center gap-2">
          <span className="badge" data-tone="accent">
            {row.modelId || "unknown model"}
          </span>
          <VoteBadge vote={row.vote} />
          <span className="ml-auto text-xs text-ink-muted">
            {iso === undefined ? (
              "no timestamp"
            ) : (
              <time dateTime={iso}>{formatTimestamp(row.timestamp)}</time>
            )}
          </span>
          <button
            type="button"
            className="glass-button"
            data-size="sm"
            aria-expanded={open}
            aria-controls={detailsId}
            onClick={toggleOpen}
          >
            <span aria-hidden="true">{open ? "▾" : "▸"}</span>
            Details
          </button>
        </div>
        <dl className="mt-2 grid grid-cols-2 gap-x-4 gap-y-1 text-xs sm:grid-cols-4">
          <div>
            <dt className="text-ink-muted">Elapsed</dt>
            <dd className="text-ink-soft">{formatDuration(row.elapsedMs)}</dd>
          </div>
          <div>
            <dt className="text-ink-muted">Wait</dt>
            <dd className="text-ink-soft">{formatDuration(row.waitMs)}</dd>
          </div>
          <div>
            <dt className="text-ink-muted">Tokens</dt>
            <dd className="text-ink-soft">{formatTokens(row.totalTokens)}</dd>
          </div>
          <div>
            <dt className="text-ink-muted">Request</dt>
            <dd className="truncate font-mono text-ink-soft" title={row.id}>
              {row.id}
            </dd>
          </div>
          {toolCallCount > 0 ? (
            <div>
              <dt className="text-ink-muted">Tool calls</dt>
              <dd className="text-ink-soft">{formatCount(toolCallCount)}</dd>
            </div>
          ) : null}
          {mcpServerCount > 0 ? (
            <div>
              <dt className="text-ink-muted">MCP servers</dt>
              <dd className="text-ink-soft">{formatCount(mcpServerCount)}</dd>
            </div>
          ) : null}
        </dl>
        {everOpened ? (
          <div
            id={detailsId}
            role="region"
            aria-label={`Request ${row.index} details`}
            className="mt-3 border-t border-hairline pt-3"
            hidden={!open}
          >
            <dl className="grid grid-cols-1 gap-x-4 gap-y-2 text-xs sm:grid-cols-2 lg:grid-cols-3">
              <DetailField label="Request ID" value={row.id} mono />
              <DetailField label="Session ID" value={row.sessionId} mono primary={sessionTitle} />
              <DetailField label="Timestamp" value={formatTimestamp(row.timestamp)} />
              <DetailField label="Model" value={row.modelId || "—"} />
              <DetailField
                label="First progress"
                value={formatDuration(row.firstProgressMs)}
              />
              <DetailField label="Total elapsed" value={formatDuration(row.elapsedMs)} />
              <DetailField label="Wait" value={formatDuration(row.waitMs)} />
              <DetailField
                label="Prompt tokens"
                value={formatTokens(usage?.promptTokens ?? null)}
              />
              <DetailField
                label="Output tokens"
                value={formatTokens(usage?.outputTokens ?? null)}
              />
              <DetailField
                label="Total tokens"
                value={formatTokens(usage?.totalTokens ?? null)}
              />
              <DetailField
                label="Cached tokens"
                value={formatTokens(usage?.cachedTokens ?? null)}
              />
              <DetailField
                label="Reasoning tokens"
                value={formatTokens(usage?.reasoningTokens ?? null)}
              />
              <DetailField
                label="Cache %"
                value={formatRequestCache(requestCacheRatio(usage))}
              />
              <DetailField
                label="Throughput"
                value={formatThroughput(requestThroughput(usage, row.elapsedMs, row.waitMs))}
              />
              <DetailField label="Vote" value={formatVote(row.vote)} />
            </dl>
            {usage === null ? (
              <p className="mt-2 text-xs text-ink-muted">
                No token usage was recorded for this request.
              </p>
            ) : null}
            <RequestContentSection
              client={client}
              sessionId={row.sessionId}
              requestId={row.id}
              content={content}
              show={showContent}
            />
          </div>
        ) : null}
      </div>
    </li>
  );
}

/**
 * One child-session row: the same summary fields the list uses (title, request
 * count, last activity), never a body, and it navigates through the existing
 * selection handler.
 */
function ChildSessionSummary({
  session,
  onSelect,
}: {
  session: RedactedSession;
  onSelect: (sessionId: string) => void;
}) {
  return (
    <li>
      <button
        type="button"
        className="flex w-full flex-wrap items-center justify-between gap-2 border border-hairline px-3 py-2 text-left transition-colors hover:bg-glass-raised"
        title={session.title}
        onClick={() => onSelect(session.id)}
      >
        <span className="min-w-0 truncate text-sm font-medium text-ink">
          {session.title}
        </span>
        <span className="text-xs text-ink-muted">
          {formatCount(session.requestCount)} requests · {formatTimestamp(session.lastActivityAt)}
        </span>
      </button>
    </li>
  );
}

export interface TrajectoryListProps {
  rows: readonly TrajectoryRow[];
  sessionTitle: string;
  client: ApiClient;
  contentByRequest: ReadonlyMap<string, ContentPreviewWithSteps | null>;
  showContent: boolean;
  toolCountByRequest: ReadonlyMap<string, number>;
  mcpServerCountByRequest: ReadonlyMap<string, number>;
  /** Empty-list sentence; the Trajectory tab keeps the default copy. */
  emptyCopy?: string;
}

/**
 * Card 022 P2: reusable trajectory list shared by the in-tab Trajectory view
 * and the subagent modal. Callers hand over already-built rows plus the loaded
 * detail's per-request maps (nothing here fetches); the R9 cap (>6 rows scroll)
 * and the 020 render-once disclosure inside each `TrajectoryItem` are kept
 * untouched.
 */
export function TrajectoryList({
  rows,
  sessionTitle,
  client,
  contentByRequest,
  showContent,
  toolCountByRequest,
  mcpServerCountByRequest,
  emptyCopy = "No requests recorded for this session.",
}: TrajectoryListProps) {
  const trajectoryScrollable = trajectoryIsScrollable(rows.length);
  if (rows.length === 0) {
    return <p className="text-sm text-ink-muted">{emptyCopy}</p>;
  }
  return (
    <div
      className={trajectoryScrollable ? "trajectory-region" : undefined}
      role={trajectoryScrollable ? "region" : undefined}
      aria-label={trajectoryScrollable ? "Session trajectory" : undefined}
      tabIndex={trajectoryScrollable ? 0 : undefined}
    >
      <ol className="mt-1">
        {rows.map((row) => (
          // Card 022 review: key by the request identity, never by the filtered
          // position, so per-row render-once state survives agent filtering.
          <TrajectoryItem
            key={row.id}
            row={row}
            sessionTitle={sessionTitle}
            client={client}
            content={contentByRequest.get(row.id) ?? null}
            showContent={showContent}
            toolCallCount={toolCountByRequest.get(row.id) ?? 0}
            mcpServerCount={mcpServerCountByRequest.get(row.id) ?? 0}
          />
        ))}
      </ol>
    </div>
  );
}

/** Display label for one subagent event row: never a structural id (DR-2). */
function subagentLabel(invocation: RedactedSubagentInvocation | null): string {
  if (invocation === null) return "subagent";
  const display = invocation.displayName?.trim() ?? "";
  if (display.length > 0) return display;
  const name = invocation.name?.trim() ?? "";
  return name.length > 0 ? name : "subagent";
}

/** Card 022 P3: in-tab per-agent filter state; the label is display-only (DR-2). */
interface TrajectoryAgentFilter {
  agentId: string | null;
  label: string;
}

/* ------------------------------------------------------------ recommendations */

interface RecommendationsState {
  status: "loading" | "ready" | "error";
  rows: RecommendationRow[];
  error: string | null;
}

function RecommendationsPanel({
  client,
  sessionId,
}: {
  client: ApiClient;
  sessionId: string;
}) {
  const [reloadKey, setReloadKey] = useState(0);
  const [state, setState] = useState<RecommendationsState>({
    status: "loading",
    rows: [],
    error: null,
  });

  useEffect(() => {
    let cancelled = false;
    setState({ status: "loading", rows: [], error: null });
    client
      .recommendations(sessionId)
      .then((payload) => {
        if (!cancelled) {
          setState({ status: "ready", rows: payload.recommendations, error: null });
        }
      })
      .catch((error: unknown) => {
        if (!cancelled) {
          setState({ status: "error", rows: [], error: errorMessage(error) });
        }
      });
    return () => {
      cancelled = true;
    };
  }, [client, sessionId, reloadKey]);

  return (
    <section className="glass-panel p-4" aria-labelledby="recommendations-title">
      <div className="mb-3 flex flex-wrap items-baseline justify-between gap-2">
        <h3 id="recommendations-title" className="text-sm font-semibold text-ink">
          Recommendations
        </h3>
        <span className="text-xs text-ink-muted">
          {state.status === "ready"
            ? `${state.rows.length} row(s) · facts and hypotheses`
            : "advisory"}
        </span>
      </div>

      {state.status === "loading" ? (
        <p className="text-sm text-ink-soft" role="status">
          Loading recommendations…
        </p>
      ) : null}

      {state.status === "error" ? (
        <div className="space-y-2">
          <p className="text-sm text-ink-soft" role="alert">
            Could not load recommendations: {state.error ?? "request failed"}.
          </p>
          <button
            type="button"
            className="glass-button"
            data-size="sm"
            onClick={() => setReloadKey((key) => key + 1)}
          >
            Retry
          </button>
        </div>
      ) : null}

      {state.status === "ready" && state.rows.length === 0 ? (
        <p className="text-sm text-ink-muted">No recommendations for this session.</p>
      ) : null}

      {state.status === "ready" && state.rows.length > 0 ? (
        <ul className="space-y-2">
          {state.rows.map((row, index) => (
            <li
              key={`${row.kind}-${row.label}-${index}`}
              className="glass-raised p-3"
            >
              <div className="flex flex-wrap items-center gap-2">
                <span className="badge" data-tone={row.kind === "fact" ? "accent" : "warn"}>
                  {row.kind}
                </span>
                <span className="text-sm font-medium text-ink">{row.label}</span>
              </div>
              <p className="mt-1 text-sm text-ink-soft">{row.detail}</p>
              <p className="mt-1 font-mono text-xs text-ink-muted">Evidence: {row.evidence}</p>
            </li>
          ))}
        </ul>
      ) : null}
    </section>
  );
}

/* ---------------------------------------------------------------- guardrails */

const GUARDRAIL_LABELS: Readonly<Record<GuardrailBudget, string>> = {
  tokensTotal: "Total tokens",
  elapsedMinutes: "Elapsed minutes",
  requestCount: "Request count",
  waitP90: "p90 wait (ms)",
};

const GUARDRAIL_BUDGETS: readonly GuardrailBudget[] = [
  "tokensTotal",
  "elapsedMinutes",
  "requestCount",
  "waitP90",
];

type BudgetDraft = Record<GuardrailBudget, string>;

function thresholdsToDraft(thresholds: Record<GuardrailBudget, number>): BudgetDraft {
  return {
    tokensTotal: String(thresholds.tokensTotal),
    elapsedMinutes: String(thresholds.elapsedMinutes),
    requestCount: String(thresholds.requestCount),
    waitP90: String(thresholds.waitP90),
  };
}

function parseBudgetDraft(draft: BudgetDraft): Record<GuardrailBudget, number> | null {
  const parsed = {} as Record<GuardrailBudget, number>;
  for (const budget of GUARDRAIL_BUDGETS) {
    const raw = draft[budget].trim();
    if (raw.length === 0) return null;
    const value = Number(raw);
    if (!Number.isFinite(value) || value < 0) return null;
    parsed[budget] = value;
  }
  return parsed;
}

function formatGuardrailValue(budget: GuardrailBudget, value: number | null): string {
  if (value === null) return "—";
  switch (budget) {
    case "tokensTotal":
      return formatTokens(value);
    case "elapsedMinutes":
      return `${value.toFixed(1)} min`;
    case "requestCount":
      return `${formatCount(value)} requests`;
    case "waitP90":
      return formatDuration(value);
    default:
      return String(value);
  }
}

function formatGuardrailBudget(budget: GuardrailBudget, value: number): string {
  switch (budget) {
    case "tokensTotal":
      return `${formatTokens(value)} tokens`;
    case "elapsedMinutes":
      return `${value.toFixed(1)} min`;
    case "requestCount":
      return `${formatCount(value)} requests`;
    case "waitP90":
      return formatDuration(value);
    default:
      return String(value);
  }
}

interface GuardrailsState {
  status: "loading" | "ready" | "error";
  response: GuardrailsResponse | null;
  error: string | null;
}

/**
 * Advisory guardrail panel. Inputs start from the persisted settings, and the
 * Apply action sends `?gr.*=` so the server evaluates the exact values the user
 * sees. Nothing here can block a session; a failed evaluation is only a banner.
 */
function GuardrailsPanel({ client, sessionId }: { client: ApiClient; sessionId: string }) {
  const inputPrefix = useId();
  const [draft, setDraft] = useState<BudgetDraft>(() =>
    thresholdsToDraft(getSettings().guardrails),
  );
  const [applied, setApplied] = useState<Record<GuardrailBudget, number>>(
    () => getSettings().guardrails,
  );
  const [draftError, setDraftError] = useState<string | null>(null);
  const [reloadKey, setReloadKey] = useState(0);
  const [state, setState] = useState<GuardrailsState>({
    status: "loading",
    response: null,
    error: null,
  });

  useEffect(() => {
    let cancelled = false;
    setState({ status: "loading", response: null, error: null });
    client
      .guardrails(sessionId, applied)
      .then((payload) => {
        if (!cancelled) setState({ status: "ready", response: payload, error: null });
      })
      .catch((error: unknown) => {
        if (!cancelled) {
          setState({ status: "error", response: null, error: errorMessage(error) });
        }
      });
    return () => {
      cancelled = true;
    };
  }, [client, sessionId, applied, reloadKey]);

  function apply(event: FormEvent<HTMLFormElement>): void {
    event.preventDefault();
    const parsed = parseBudgetDraft(draft);
    if (parsed === null) {
      setDraftError("Each budget must be a non-negative number.");
      return;
    }
    setDraftError(null);
    setApplied(parsed);
  }

  return (
    <section className="glass-panel p-4" aria-labelledby="guardrails-title">
      <div className="mb-3 flex flex-wrap items-baseline justify-between gap-2">
        <h3 id="guardrails-title" className="text-sm font-semibold text-ink">
          Guardrails
        </h3>
        <span className="text-xs text-ink-muted">Advisory budgets · never blocking</span>
      </div>

      <form className="mb-4" onSubmit={apply}>
        <div className="grid grid-cols-1 gap-3 sm:grid-cols-2 lg:grid-cols-4">
          {GUARDRAIL_BUDGETS.map((budget) => {
            const inputId = `${inputPrefix}-${budget}`;
            return (
              <div key={budget} className="space-y-1">
                <label
                  htmlFor={inputId}
                  className="block text-xs font-medium text-ink-muted"
                >
                  {GUARDRAIL_LABELS[budget]}
                </label>
                <input
                  id={inputId}
                  name={budget}
                  type="number"
                  inputMode={budget === "elapsedMinutes" ? "decimal" : "numeric"}
                  min={0}
                  step={budget === "elapsedMinutes" ? "0.1" : "1"}
                  className="glass-input w-full px-2.5 py-1.5 text-sm"
                  value={draft[budget]}
                  aria-invalid={draftError === null ? undefined : true}
                  aria-describedby={draftError === null ? undefined : `${inputPrefix}-budget-error`}
                  onChange={(event) =>
                    setDraft((current) => ({ ...current, [budget]: event.target.value }))
                  }
                />
              </div>
            );
          })}
        </div>
        <div className="mt-2 flex flex-wrap items-center gap-2">
          <button type="submit" className="glass-button" data-size="sm">
            Apply budgets
          </button>
          <button
            type="button"
            className="glass-button"
            data-size="sm"
            onClick={() => setReloadKey((key) => key + 1)}
            disabled={state.status === "loading"}
          >
            Re-evaluate
          </button>
        </div>
        {draftError !== null ? (
          <p id={`${inputPrefix}-budget-error`} role="alert" className="mt-2 text-xs text-danger">
            {draftError}
          </p>
        ) : null}
      </form>

      {state.status === "loading" ? (
        <p className="text-sm text-ink-soft" role="status">
          Evaluating guardrails…
        </p>
      ) : null}

      {state.status === "error" ? (
        <p className="text-sm text-ink-soft" role="alert">
          Could not evaluate guardrails: {state.error ?? "request failed"}.
        </p>
      ) : null}

      {state.status === "ready" && state.response !== null ? (
        <>
          <p className="mb-2 text-xs text-ink-muted">
            Effective budgets:{" "}
            {GUARDRAIL_BUDGETS.map((budget) =>
              formatGuardrailBudget(budget, state.response!.thresholds[budget]),
            ).join(" · ")}
          </p>
          <ul className="space-y-2">
            {state.response.guardrails.map((row) => (
              <GuardrailStateRow key={row.budget} row={row} />
            ))}
          </ul>
        </>
      ) : null}
    </section>
  );
}

function GuardrailStateRow({ row }: { row: GuardrailRow }) {
  return (
    <li className="flex flex-wrap items-start justify-between gap-2 border border-hairline px-3 py-2">
      <div className="min-w-0">
        <p className="text-sm font-medium text-ink">{GUARDRAIL_LABELS[row.budget]}</p>
        <p className="mt-0.5 text-xs text-ink-muted">{row.detail}</p>
      </div>
      <div className="flex shrink-0 items-center gap-2">
        <span className="text-xs tabular-nums text-ink-soft">
          {formatGuardrailValue(row.budget, row.value)}
        </span>
        <span className="badge" data-tone={row.state}>
          {row.state}
        </span>
      </div>
    </li>
  );
}

/* ------------------------------------------------------------------- digest */

interface DigestState {
  status: "loading" | "ready" | "error";
  digest: string | null;
  prompt: string | null;
  error: string | null;
}

/**
 * Copy `text` to the clipboard.
 *
 * The Clipboard API needs a secure context; a loopback origin counts as one,
 * but a non-secure LAN address or a denied permission does not. The
 * `execCommand` fallback keeps the action usable there. This helper never logs
 * the text and never puts it into an error message.
 */
async function writeClipboard(text: string): Promise<boolean> {
  if (typeof navigator !== "undefined" && navigator.clipboard !== undefined) {
    try {
      await navigator.clipboard.writeText(text);
      return true;
    } catch {
      // Fall through to the selection-based fallback.
    }
  }

  if (typeof document === "undefined") return false;
  try {
    const area = document.createElement("textarea");
    area.value = text;
    area.setAttribute("readonly", "");
    area.style.position = "fixed";
    area.style.top = "-1000px";
    area.style.opacity = "0";
    document.body.appendChild(area);
    try {
      area.select();
      return document.execCommand("copy");
    } finally {
      area.remove();
    }
  } catch {
    return false;
  }
}

function DigestPanel({ client, sessionId }: { client: ApiClient; sessionId: string }) {
  const [reloadKey, setReloadKey] = useState(0);
  const [copyStatus, setCopyStatus] = useState<string | null>(null);
  const [state, setState] = useState<DigestState>({
    status: "loading",
    digest: null,
    prompt: null,
    error: null,
  });

  useEffect(() => {
    let cancelled = false;
    setState({ status: "loading", digest: null, prompt: null, error: null });
    setCopyStatus(null);
    client
      .digest(sessionId, { prompt: true })
      .then((payload: DigestResponse) => {
        if (!cancelled) {
          setState({
            status: "ready",
            digest: payload.digest,
            prompt: payload.prompt,
            error: null,
          });
        }
      })
      .catch((error: unknown) => {
        if (!cancelled) {
          setState({ status: "error", digest: null, prompt: null, error: errorMessage(error) });
        }
      });
    return () => {
      cancelled = true;
    };
  }, [client, sessionId, reloadKey]);

  async function copy(label: string, text: string | null): Promise<void> {
    if (text === null) return;
    const ok = await writeClipboard(text);
    setCopyStatus(
      ok
        ? `Copied ${label} to the clipboard.`
        : `Could not copy ${label}. Select the text and copy it manually.`,
    );
  }

  return (
    <section className="glass-panel p-4" aria-labelledby="digest-title">
      <div className="mb-3 flex flex-wrap items-center justify-between gap-2">
        <div>
          <h3 id="digest-title" className="text-sm font-semibold text-ink">
            Review digest
          </h3>
          <p className="text-xs text-ink-muted">
            Markdown built from redacted metrics; no prompt or response text.
          </p>
        </div>
        <div className="flex flex-wrap gap-2">
          <button
            type="button"
            className="glass-button"
            data-size="sm"
            disabled={state.status !== "ready" || state.digest === null}
            onClick={() => void copy("digest", state.digest)}
          >
            Copy digest
          </button>
          <button
            type="button"
            className="glass-button"
            data-size="sm"
            disabled={state.status !== "ready" || state.prompt === null}
            onClick={() => void copy("review prompt", state.prompt)}
          >
            Copy review prompt
          </button>
        </div>
      </div>

      {state.status === "loading" ? (
        <p className="text-sm text-ink-soft" role="status">
          Loading digest…
        </p>
      ) : null}

      {state.status === "error" ? (
        <div className="space-y-2">
          <p className="text-sm text-ink-soft" role="alert">
            Could not load the digest: {state.error ?? "request failed"}.
          </p>
          <button
            type="button"
            className="glass-button"
            data-size="sm"
            onClick={() => setReloadKey((key) => key + 1)}
          >
            Retry
          </button>
        </div>
      ) : null}

      {state.status === "ready" && state.digest !== null ? (
        <pre
          tabIndex={0}
          aria-label="Session digest text"
          className="max-h-96 overflow-auto whitespace-pre-wrap break-words rounded-[12px] border border-hairline bg-glass-input p-3 font-mono text-xs leading-relaxed text-ink-soft"
        >
          {state.digest}
        </pre>
      ) : null}

      {copyStatus !== null ? (
        <p className="mt-2 text-xs text-ink-muted" role="status">
          {copyStatus}
        </p>
      ) : null}
    </section>
  );
}

/* -------------------------------------------------------------------- view */

export interface SessionTrajectoryProps {
  client: ApiClient;
  sessionId: string;
  onBack: () => void;
  /** Existing selection handler: used by the child-sessions accordion. */
  onSelect: (sessionId: string) => void;
  onError: (message: string) => void;
}

/** Single-session view: summary metrics plus the redacted request timeline. */
export function SessionTrajectory({
  client,
  sessionId,
  onBack,
  onSelect,
  onError,
}: SessionTrajectoryProps) {
  const childrenPrefix = useId();
  const densityStore = useMemo(() => createDetailDensityPreferenceStore(), []);
  // Read at mount: App remounts this view after a settings save, so the toggle
  // applies on Save. OFF also makes `client.session()` omit `?content=1`.
  const showContent = useMemo(() => getSettings().showContent, []);
  const [density, setDensity] = useState<DetailDensity>(() => densityStore.read());
  const [reloadKey, setReloadKey] = useState(0);
  const [childrenOpen, setChildrenOpen] = useState(false);
  const [activeTab, setActiveTab] = useState<string>("metrics");
  // Card 022 P2: the CLI subagent row whose trajectory modal is open, if any.
  const [trajectoryInvocation, setTrajectoryInvocation] =
    useState<RedactedSubagentInvocation | null>(null);
  // Card 022 P3: in-tab per-agent filter (Trajectory tab only).
  const [agentFilter, setAgentFilter] = useState<TrajectoryAgentFilter | null>(null);

  // A session switch must never leak the previous session's agent filter (or
  // its open modal) into the next session.
  useEffect(() => {
    setAgentFilter(null);
    setTrajectoryInvocation(null);
  }, [sessionId]);
  const [state, setState] = useState<DetailState>({
    status: "loading",
    detail: null,
    error: null,
  });

  useEffect(() => {
    let cancelled = false;
    setState({ status: "loading", detail: null, error: null });
    client
      .session(sessionId)
      .then((detail) => {
        if (!cancelled) setState({ status: "ready", detail, error: null });
      })
      .catch((error: unknown) => {
        if (!cancelled) setState({ status: "error", detail: null, error: errorMessage(error) });
      });
    return () => {
      cancelled = true;
    };
  }, [client, sessionId, reloadKey]);

  const detail = state.detail;
  const rows = useMemo(() => buildTrajectory(detail?.requests ?? []), [detail]);
  // Card 022 P2: the modal reuses the loaded detail — only requests whose
  // `agentId` equals the event's structural agent id; no fetch, no refetch.
  const modalRequests = useMemo(
    () => filterRequestsByAgent(detail?.requests ?? [], trajectoryInvocation?.agentId ?? null),
    [detail, trajectoryInvocation],
  );
  const modalRows = useMemo(() => buildTrajectory(modalRequests), [modalRequests]);
  // Card 022 P3: the in-tab list reuses the same agent join as the modal; with
  // no filter it is the unfiltered `rows` unchanged.
  const displayedRows = useMemo(
    () =>
      agentFilter === null
        ? rows
        : buildTrajectory(filterRequestsByAgent(detail?.requests ?? [], agentFilter.agentId)),
    [agentFilter, rows, detail],
  );
  const contentByRequest = useMemo(() => {
    const map = new Map<string, ContentPreviewWithSteps | null>();
    for (const request of detail?.requests ?? []) {
      map.set(request.id, request.content ?? null);
    }
    return map;
  }, [detail]);
  const toolCountByRequest = useMemo(() => {
    const map = new Map<string, number>();
    for (const request of detail?.requests ?? []) {
      map.set(request.id, request.toolCallCount ?? 0);
    }
    return map;
  }, [detail]);
  const mcpServerCountByRequest = useMemo(() => {
    const map = new Map<string, number>();
    for (const request of detail?.requests ?? []) {
      map.set(request.id, request.mcpServerCount ?? request.mcpServerIds?.length ?? 0);
    }
    return map;
  }, [detail]);
  const votes = useMemo(() => summarizeVotes(detail?.requests ?? []), [detail]);
  const firstAt = useMemo(
    () => sessionFirstRequestAt(detail?.metrics, detail?.requests ?? []),
    [detail],
  );
  const lastAt = useMemo(
    () => sessionLastRequestAt(detail?.metrics, detail?.requests ?? []),
    [detail],
  );
  const p90Elapsed = useMemo(
    () => sessionP90ElapsedMs(detail?.metrics, detail?.requests ?? []),
    [detail],
  );
  const p90Wait = useMemo(
    () => sessionP90WaitMs(detail?.metrics, detail?.requests ?? []),
    [detail],
  );

  if (state.status === "loading") {
    return (
      <div className="glass-panel p-6">
        <p className="text-sm text-ink-soft" role="status">
          Loading session trajectory…
        </p>
      </div>
    );
  }

  if (state.status === "error" || detail === null) {
    return (
      <div className="space-y-3">
        <Toast tone="error">
          Could not load this session: {state.error ?? "request failed"}.
        </Toast>
        <div className="flex flex-wrap gap-2">
          <button type="button" className="glass-button" data-size="sm" onClick={onBack}>
            Back to sessions
          </button>
          <button
            type="button"
            className="glass-button"
            data-size="sm"
            onClick={() => setReloadKey((key) => key + 1)}
          >
            Retry
          </button>
        </div>
      </div>
    );
  }

  const session = detail.session;
  const metrics = detail.metrics;
  const diagnostics = session.diagnostics;
  const originStoreLabel = storeLabel(session.originStore);
  const hasChildren = detail.children.length > 0 || detail.unresolvedChildCount > 0;
  const childrenPanelId = `${childrenPrefix}-children-panel`;
  const childrenTitleId = `${childrenPrefix}-children-title`;
  const advanced = density === "advanced";

  function changeDensity(next: DetailDensity): void {
    setDensity(next);
    densityStore.write(next);
  }

  return (
    <article className="space-y-4" aria-labelledby="trajectory-title">
      <div className="flex flex-wrap items-start justify-between gap-3">
        <div className="min-w-0">
          <button type="button" className="glass-button" data-size="sm" onClick={onBack}>
            ← Back to sessions
          </button>
          <h2 id="trajectory-title" className="mt-3 text-lg font-semibold text-ink">
            {session.title}
          </h2>
          <p
            className="mt-1 max-w-full truncate font-mono text-xs text-ink-soft"
            title={session.projectPath ?? undefined}
          >
            <span className="text-ink-muted">project </span>
            {session.projectPath ?? "—"}
          </p>
          <p className="font-mono text-xs text-ink-muted">
            session {session.id} · workspace {session.workspaceHash}
            {originStoreLabel !== null ? <> · store {originStoreLabel}</> : null}
            {session.sessionType !== null && session.sessionType !== undefined ? (
              <>
                {" "}
                · type {session.sessionType}
                {session.sessionTypeSource === "derived"
                  ? " (derived)"
                  : session.sessionTypeSource === "stored"
                    ? " (stored)"
                    : ""}
              </>
            ) : null}
          </p>
        </div>
        <div className="flex flex-wrap items-center justify-end gap-2">
          <div className="density-switch" role="group" aria-label="Detail density">
            <button
              type="button"
              className="tabs-trigger"
              data-state={advanced ? "inactive" : "active"}
              aria-pressed={!advanced}
              onClick={() => changeDensity("basic")}
            >
              Basic
            </button>
            <button
              type="button"
              className="tabs-trigger"
              data-state={advanced ? "active" : "inactive"}
              aria-pressed={advanced}
              onClick={() => changeDensity("advanced")}
            >
              Advanced
            </button>
          </div>
          <ExportBar client={client} sessionId={session.id} onError={onError} />
        </div>
      </div>

      {/*
       * Card 021 P2 + QA fix: the detail view is split into three in-memory
       * tabs under the always-rendered header (Back, title, project/session
       * line, density chip, Export bar). All three panels use forceMount so the
       * 020 render-once state and cached bodies survive tab switches; `hidden`
       * keeps the inactive panels hidden while their state stays mounted.
       * Panels sit in visual/tab order Metrics → Context → Trajectory; the
       * Metrics charts mount only while Metrics is active so Recharts never
       * measures a hidden 0x0 container. Auxiliary sections live in their tabs:
       * Diagnostics in Metrics; Child sessions, Recommendations, Guardrails and
       * Review digest in Trajectory. Explicit role attributes keep the skin
       * pins independent of Radix internals (card 021 P2 LOW-2).
       */}
      <TabsRoot
        value={activeTab}
        onValueChange={setActiveTab}
        className="space-y-4"
      >
        <TabsList
          role="tablist"
          aria-label="Session sections"
          className="glass-panel inline-flex max-w-full flex-wrap gap-1 p-1"
        >
          <TabsTrigger value="metrics" className="tabs-trigger">
            Metrics
          </TabsTrigger>
          <TabsTrigger value="context" className="tabs-trigger">
            Context
          </TabsTrigger>
          <TabsTrigger value="trajectory" className="tabs-trigger">
            Trajectory
          </TabsTrigger>
        </TabsList>

        <TabsContent
          value="metrics"
          role="tabpanel"
          forceMount
          hidden={activeTab !== "metrics"}
          className="space-y-4 focus-visible:outline-none"
        >
          {advanced ? (
            <section
              aria-label="Session summary"
              className="grid grid-cols-2 gap-3 sm:grid-cols-3 lg:grid-cols-4"
            >
              <div className="metric-card">
                <p className="text-xs uppercase tracking-wide text-ink-muted">Requests</p>
                <p className="mt-1 text-xl font-semibold text-ink">{formatCount(session.requestCount)}</p>
              </div>
              <div className="metric-card">
                <p className="text-xs uppercase tracking-wide text-ink-muted">Active days</p>
                <p className="mt-1 text-xl font-semibold text-ink">{formatCount(metrics?.activeDays ?? 0)}</p>
              </div>
              <div className="metric-card">
                <p className="text-xs uppercase tracking-wide text-ink-muted">Median</p>
                <p className="mt-1 text-xl font-semibold text-ink">
                  {formatDuration(metrics?.timing.totalElapsed.medianMs)}
                </p>
              </div>
              <div className="metric-card">
                <p className="text-xs uppercase tracking-wide text-ink-muted">Votes</p>
                <p className="mt-1 text-xl font-semibold text-ink">
                  {votes.up}↑ {votes.down}↓
                </p>
              </div>
              <div className="metric-card">
                <p className="text-xs uppercase tracking-wide text-ink-muted">First request</p>
                <p className="mt-1 text-xl font-semibold text-ink">{formatTimestamp(firstAt)}</p>
              </div>
              <div className="metric-card">
                <p className="text-xs uppercase tracking-wide text-ink-muted">Last request</p>
                <p className="mt-1 text-xl font-semibold text-ink">{formatTimestamp(lastAt)}</p>
              </div>
              <div className="metric-card">
                <p className="text-xs uppercase tracking-wide text-ink-muted">p90 elapsed</p>
                <p className="mt-1 text-xl font-semibold text-ink">{formatDuration(p90Elapsed)}</p>
              </div>
              <div className="metric-card">
                <p className="text-xs uppercase tracking-wide text-ink-muted">p90 wait</p>
                <p className="mt-1 text-xl font-semibold text-ink">{formatDuration(p90Wait)}</p>
              </div>
            </section>
          ) : null}

          {activeTab === "metrics" ? (
            <SessionCharts requests={detail.requests} />
          ) : null}

          {diagnostics.length > 0 ? (
        <section className="glass-panel p-4" aria-labelledby="diagnostics-title">
          <h3 id="diagnostics-title" className="text-sm font-semibold text-ink">
            Diagnostics ({diagnostics.length})
          </h3>
          <ul className="mt-2 space-y-1 text-xs text-ink-soft">
            {diagnostics.map((diagnostic, index) => (
              <li key={`${diagnostic.code}-${diagnostic.file}-${diagnostic.line ?? 0}-${index}`}>
                <span className="badge" data-tone="accent">
                  {diagnostic.code}
                </span>{" "}
                <span className="font-mono text-ink-muted">{diagnostic.file}</span>
                {diagnostic.line !== undefined ? (
                  <span className="text-ink-muted">:{diagnostic.line}</span>
                ) : null}{" "}
                — {diagnostic.message}
              </li>
            ))}
          </ul>
        </section>
      ) : null}
        </TabsContent>

        <TabsContent
          value="context"
          role="tabpanel"
          forceMount
          hidden={activeTab !== "context"}
          className="space-y-4 focus-visible:outline-none"
        >
          <SessionContextPanel session={session} requests={detail.requests} metrics={metrics} density={density} children={detail.children} unresolvedChildCount={detail.unresolvedChildCount} onOpenSubagent={setTrajectoryInvocation} />
        </TabsContent>

        <TabsContent
          value="trajectory"
          role="tabpanel"
          forceMount
          hidden={activeTab !== "trajectory"}
          className="space-y-4 focus-visible:outline-none"
        >
          <section className="glass-panel p-4" aria-labelledby="timeline-title">
            <div className="mb-3 flex items-baseline justify-between gap-2">
              <h3 id="timeline-title" className="text-sm font-semibold text-ink">
                Trajectory
              </h3>
              <span className="text-xs text-ink-muted">
                {displayedRows.length} requests · chronological
              </span>
            </div>
            {agentFilter !== null ? (
              <div className="mb-3 flex flex-wrap items-center gap-2 text-xs text-ink-muted">
                <span className="badge" data-tone="accent">
                  Agent filter: {agentFilter.label}
                </span>
                <button
                  type="button"
                  className="glass-button"
                  data-size="sm"
                  aria-label="Clear agent filter"
                  onClick={() => setAgentFilter(null)}
                >
                  Clear
                </button>
              </div>
            ) : null}
            <TrajectoryList
              rows={displayedRows}
              sessionTitle={session.title}
              client={client}
              contentByRequest={contentByRequest}
              showContent={showContent}
              toolCountByRequest={toolCountByRequest}
              mcpServerCountByRequest={mcpServerCountByRequest}
              emptyCopy={
                agentFilter === null ? undefined : "No recorded requests match this subagent."
              }
            />
          </section>

          {hasChildren ? (
        <section className="glass-panel overflow-hidden" aria-labelledby={childrenTitleId}>
          <button
            type="button"
            className="flex w-full flex-wrap items-center justify-between gap-2 px-4 py-3 text-left transition-colors hover:bg-glass-raised"
            aria-expanded={childrenOpen}
            aria-controls={childrenPanelId}
            onClick={() => setChildrenOpen((open) => !open)}
          >
            <span className="flex min-w-0 items-center gap-2">
              <span aria-hidden="true" className="text-ink-muted">
                {childrenOpen ? "▾" : "▸"}
              </span>
              <span id={childrenTitleId} className="text-sm font-semibold text-ink">
                Child sessions
              </span>
            </span>
            <span className="text-xs text-ink-muted">
              {detail.children.length} resolved · {detail.unresolvedChildCount} unresolved
            </span>
          </button>

          {childrenOpen ? (
            <div
              id={childrenPanelId}
              role="region"
              aria-label="Child sessions"
              className="space-y-2 border-t border-hairline px-4 py-3"
            >
              {detail.children.length === 0 ? (
                <p className="text-sm text-ink-muted">No child session resolves to a scanned session.</p>
              ) : (
                <ul className="space-y-2">
                  {detail.children.map((child) => (
                    <ChildSessionSummary key={child.id} session={child} onSelect={onSelect} />
                  ))}
                </ul>
              )}
              {detail.unresolvedChildCount > 0 ? (
                <p className="text-xs text-ink-muted">
                  {detail.unresolvedChildCount} unresolved agent link
                  {detail.unresolvedChildCount === 1 ? "" : "s"}
                </p>
              ) : null}
            </div>
          ) : null}
        </section>
      ) : null}

          <RecommendationsPanel
        key={`recommendations-${session.id}-${reloadKey}`}
        client={client}
        sessionId={session.id}
      />

          <GuardrailsPanel
        key={`guardrails-${session.id}-${reloadKey}`}
        client={client}
        sessionId={session.id}
      />

          <DigestPanel
        key={`digest-${session.id}-${reloadKey}`}
        client={client}
        sessionId={session.id}
      />
        </TabsContent>
      </TabsRoot>

      <div className="flex flex-wrap gap-2 text-xs text-ink-muted">
        <span className="badge">Created {formatTimestamp(session.createdAt)}</span>
        <span className="badge">Last activity {formatTimestamp(session.lastActivityAt)}</span>
      </div>

      <SubagentTrajectoryDialog
        open={trajectoryInvocation !== null}
        onOpenChange={(next) => {
          if (!next) setTrajectoryInvocation(null);
        }}
        label={subagentLabel(trajectoryInvocation)}
        hasAgentAttribution={
          trajectoryInvocation?.agentId !== null && trajectoryInvocation?.agentId !== undefined
        }
        onOpenTrajectory={() => {
          setAgentFilter({
            agentId: trajectoryInvocation?.agentId ?? null,
            label: subagentLabel(trajectoryInvocation),
          });
          setActiveTab("trajectory");
          setTrajectoryInvocation(null);
        }}
      >
        {modalRows.length > 0 ? (
          <TrajectoryList
            rows={modalRows}
            sessionTitle={session.title}
            client={client}
            contentByRequest={contentByRequest}
            showContent={showContent}
            toolCountByRequest={toolCountByRequest}
            mcpServerCountByRequest={mcpServerCountByRequest}
            emptyCopy="No requests recorded for this subagent."
          />
        ) : (
          <p className="text-sm text-ink-muted">
            {trajectoryInvocation?.agentId === null || trajectoryInvocation?.agentId === undefined
              ? "This subagent event carries no agent attribution, so no requests can be matched."
              : "No recorded requests match this subagent."}
          </p>
        )}
      </SubagentTrajectoryDialog>
    </article>
  );
}
