import { useId, useMemo, useState, type CSSProperties, type ReactNode } from "react";
import {
  Bar,
  BarChart,
  CartesianGrid,
  Legend,
  ResponsiveContainer,
  Tooltip,
  XAxis,
  YAxis,
} from "recharts";

import type {
  RedactedRequest,
  RedactedSession,
  RedactedSubagentInvocation,
  SessionMetrics,
} from "../lib/apiTypes.ts";
import {
  buildContextAddedSeries,
  buildContextRing,
  buildContextSplits,
  buildContextUsageSummary,
  buildSubagentSummary,
  formatContextRingPercent,
  hasAnomalousCacheRatio,
  hasUsage,
  NO_CONTEXT_LIMIT_REASON,
  type ContextRing,
  type ContextSplitRow,
  type ContextUsageSummary,
} from "../lib/chart-data.ts";
import {
  formatAxisTokens,
  formatCount,
  formatDuration,
  formatTokens,
  shortModel,
} from "../lib/format.ts";
import { formatPercent } from "../lib/overview.ts";
import type { DetailDensity } from "../lib/sessions.ts";
import { sessionCacheRatio } from "../lib/trajectory.ts";

const TOOLTIP_STYLE: CSSProperties = {
  backgroundColor: "var(--glass-chart-tooltip-bg)",
  border: "1px solid var(--glass-border-hairline)",
  borderRadius: "12px",
  color: "var(--glass-text-primary)",
  boxShadow: "var(--shadow-glass-soft)",
};

const AXIS_TICK = { fill: "var(--glass-text-muted)", fontSize: 12 } as const;
const GRID_STROKE = "var(--glass-chart-grid)";

const RING_RADIUS = 36;
const RING_CIRCUMFERENCE = 2 * Math.PI * RING_RADIUS;

/**
 * Session context-usage panel (card 018).
 *
 * Every value comes from the already-loaded detail payload through the pure
 * builders in `lib/chart-data.ts` (plus `sessionCacheRatio` over
 * `metrics.usage`): no fetch, no storage, no logs. The ring is inline SVG and
 * the "Added over time" strip reuses the bundled Recharts bars; both render at
 * every density. The breakdown section renders only at Advanced density,
 * independently of token usage, and shows only derivable dimensions.
 */
export interface SessionContextPanelProps {
  session: RedactedSession;
  requests: readonly RedactedRequest[];
  metrics: SessionMetrics | null;
  density: DetailDensity;
  /** Resolved child sessions from the detail payload (card 019 Phase 2). */
  children: readonly RedactedSession[];
  /** Unresolved child reference count from the detail payload. */
  unresolvedChildCount: number;
  /** Card 022 P2: open the subagent trajectory modal for one CLI event row. */
  onOpenSubagent?: (invocation: RedactedSubagentInvocation) => void;
}

export function SessionContextPanel(props: SessionContextPanelProps) {
  return (
    <section className="glass-panel p-4" aria-label="Context usage">
      <ContextUsageBody
        session={props.session}
        requests={props.requests}
        metrics={props.metrics}
        density={props.density}
        children={props.children}
        unresolvedChildCount={props.unresolvedChildCount}
        onOpenSubagent={props.onOpenSubagent}
      />
    </section>
  );
}

function ContextUsageBody({
  session,
  requests,
  metrics,
  density,
  children,
  unresolvedChildCount,
  onOpenSubagent,
}: SessionContextPanelProps) {
  const usage = useMemo(() => hasUsage(requests), [requests]);
  const summary = useMemo(() => buildContextUsageSummary(requests), [requests]);
  const series = useMemo(() => buildContextAddedSeries(requests), [requests]);
  const ring = useMemo(
    () =>
      session.contextTokenLimit === undefined
        ? buildContextRing(summary)
        : buildContextRing(summary, session.contextTokenLimit),
    [summary, session.contextTokenLimit],
  );
  const ratio = sessionCacheRatio(metrics?.usage ?? null);
  const ratioAnomalous = hasAnomalousCacheRatio(requests, metrics);
  const ratioLabel = ratioDisplayText(ratio, ratioAnomalous);

  const ringRatio =
    ring.percent === null ? null : Math.min(1, Math.max(0, ring.percent));
  const ringDash = ringRatio === null ? 0 : ringRatio * RING_CIRCUMFERENCE;
  const ringPercentText =
    ring.percent === null
      ? "—"
      : `${formatContextRingPercent(ring.percent)} of ${formatTokens(ring.limit)} input context${
          ring.overLimit ? " · over limit" : ""
        }`;
  const ringSummary =
    summary === null
      ? "Context usage: no token usage was recorded for this session."
      : `Context usage: largest prompt ${formatTokens(
          summary.peakPromptTokens,
        )} · cache-hit ${ratioLabel} · ${ring.reason ?? ringPercentText} across ${summary.requestCountWithUsage} request(s) with usage.`;
  const stripSummary =
    summary === null
      ? "Prompt per request: no prompt-token counters were recorded."
      : `Prompt per request across ${series.length} request(s): first ${formatTokens(
          summary.firstPromptTokens,
        )}, peak ${formatTokens(summary.peakPromptTokens)}.`;
  const hasStripPoints = series.some(
    (point) => point.freshTokens !== null || point.cachedTokens !== null,
  );

  return (
    <div className="space-y-4">
      {usage && summary !== null ? (
        <>
          <h3 className="text-sm font-semibold text-ink">Context usage</h3>

          <div className="flex flex-wrap items-center gap-4">
            <div className="context-ring relative h-24 w-24 shrink-0">
              <svg
                viewBox="0 0 88 88"
                className="h-24 w-24"
                role="img"
                aria-label={ringSummary}
              >
                <circle
                  className="context-ring-track"
                  cx="44"
                  cy="44"
                  r={RING_RADIUS}
                  strokeWidth="8"
                />
                {ringRatio !== null ? (
                  <circle
                    className="context-ring-fill"
                    cx="44"
                    cy="44"
                    r={RING_RADIUS}
                    strokeWidth="8"
                    strokeLinecap="round"
                    strokeDasharray={`${ringDash.toFixed(2)} ${RING_CIRCUMFERENCE.toFixed(2)}`}
                    transform="rotate(-90 44 44)"
                  />
                ) : null}
              </svg>
              <span
                aria-hidden="true"
                className="pointer-events-none absolute inset-0 flex flex-col items-center justify-center px-1 text-center"
              >
                <span className="text-sm font-semibold leading-tight text-ink">
                  {formatTokens(summary?.peakPromptTokens ?? null)}
                </span>
                <span className="text-[10px] uppercase tracking-wide text-ink-muted">
                  largest prompt
                </span>
              </span>
            </div>

            <div className="min-w-0 flex-1 space-y-1">
              <p className="text-xs font-semibold text-ink">{ringPercentText}</p>
              {ring.reason !== null ? (
                <p className="text-xs text-ink-muted">{ring.reason}</p>
              ) : null}
              <p className="text-xs text-ink-muted">
                first {formatTokens(summary.firstPromptTokens)} · last reported prompt{" "}
                {formatTokens(summary.lastPromptTokens)} ·{" "}
                {summary.requestCountWithUsage} requests with usage
              </p>
            </div>
          </div>
        </>
      ) : (
        <div className="space-y-2">
          <h3 className="text-sm font-semibold text-ink">Context usage</h3>
          <p className="text-sm text-ink-muted">
            No token usage was recorded for this session.
          </p>
        </div>
      )}

      <SessionSubagents
        session={session}
        requests={requests}
        summary={summary}
        children={children}
        unresolvedChildCount={unresolvedChildCount}
        advanced={density !== "basic"}
        ratioLabel={ratioLabel}
        ring={ring}
        onOpenSubagent={onOpenSubagent}
      />

      {usage && summary !== null ? (
        <figure className="context-strip">
          <figcaption className="text-xs font-semibold uppercase tracking-wide text-ink-muted">
            Prompt per request (added over time)
          </figcaption>
          {hasStripPoints ? (
            <div className="h-56 w-full" role="img" aria-label={stripSummary}>
              <ResponsiveContainer width="100%" height="100%">
                <BarChart
                  data={series}
                  margin={{ top: 8, right: 8, bottom: 8, left: 0 }}
                >
                  <CartesianGrid stroke={GRID_STROKE} vertical={false} />
                  <XAxis
                    dataKey="index"
                    tick={AXIS_TICK}
                    tickLine={false}
                    axisLine={{ stroke: GRID_STROKE }}
                    minTickGap={12}
                  />
                  <YAxis
                    allowDecimals={false}
                    tick={AXIS_TICK}
                    tickLine={false}
                    axisLine={false}
                    width={46}
                    tickFormatter={formatAxisTokens}
                  />
                  <Tooltip
                    contentStyle={TOOLTIP_STYLE}
                    labelStyle={{ color: "var(--glass-text-primary)" }}
                    itemStyle={{ color: "var(--glass-accent-text)" }}
                    labelFormatter={(value) => `Request #${String(value)}`}
                  />
                  <Legend
                    wrapperStyle={{ color: "var(--glass-text-secondary)", fontSize: 12 }}
                  />
                  <Bar
                    dataKey="freshTokens"
                    name="Fresh prompt"
                    stackId="prompt"
                    fill="var(--glass-chart-bar)"
                  />
                  <Bar
                    dataKey="cachedTokens"
                    name="Cached prompt"
                    stackId="prompt"
                    fill="var(--glass-warning)"
                    radius={[4, 4, 0, 0]}
                  />
                </BarChart>
              </ResponsiveContainer>
            </div>
          ) : (
            <p className="text-sm text-ink-muted">
              No prompt-token counters were recorded for this session.
            </p>
          )}
          <p className="sr-only">{stripSummary}</p>
        </figure>
      ) : null}

      {density === "advanced" ? (
        <ContextBreakdown session={session} requests={requests} metrics={metrics} summary={summary} />
      ) : null}
    </div>
  );
}

function ContextBreakdown({
  session,
  requests,
  metrics,
  summary,
}: {
  session: RedactedSession;
  requests: readonly RedactedRequest[];
  metrics: SessionMetrics | null;
  summary: ContextUsageSummary | null;
}) {
  return (
    <section
      aria-label="Context breakdown"
      className="space-y-4 border-t border-hairline pt-4"
    >
      <h4 className="text-xs font-semibold uppercase tracking-wide text-ink-muted">
        Context breakdown
      </h4>
      <ContextBreakdownContent
        session={session}
        requests={requests}
        metrics={metrics}
        summary={summary}
      />
    </section>
  );
}

function ContextBreakdownContent({
  session,
  requests,
  metrics,
  summary,
}: {
  session: RedactedSession;
  requests: readonly RedactedRequest[];
  metrics: SessionMetrics | null;
  summary: ContextUsageSummary | null;
}) {
  const splits = useMemo(() => buildContextSplits(requests), [requests]);
  const sessionToolCallCount = session.toolCallCount ?? 0;
  const sessionToolCallRoundCount = session.toolCallRoundCount ?? 0;
  const sessionInvocationCount = session.toolInvocationCount ?? 0;
  // M2: invocations are an ALTERNATIVE record of the same events, never summed;
  // surface them only when present and different from the rounds count.
  const showInvocationCount =
    sessionInvocationCount > 0 && sessionInvocationCount !== sessionToolCallRoundCount;
  const sessionToolIdCount = session.toolIdCount ?? session.toolIds?.length ?? 0;
  const toolIdsLabel = session.toolIdsTruncated
    ? `from ${formatCount(sessionToolIdCount)} tools`
    : `${formatCount(sessionToolIdCount)} tools`;
  // Phase 3 badge shows the server union count (the more honest structural
  // headline; `mcpRequestCount` is a separate request-denominator figure).
  const sessionMcpServerCount =
    session.mcpServerCount ?? session.mcpServerIds?.length ?? 0;
  const sessionMcpRequestCount = session.mcpRequestCount ?? 0;
  const mcpServerIdsLabel = session.mcpServerIdsTruncated
    ? `from ${formatCount(sessionMcpServerCount)} servers`
    : `${formatCount(sessionMcpServerCount)} servers`;
  const toolUsage = metrics?.toolUsage;
  const mcpServerUsage = metrics?.mcpServerUsage;

  return (
    <>
      <section className="space-y-2">
        <h5 className="text-xs font-semibold uppercase tracking-wide text-ink-muted">
          Models
        </h5>
        {summary !== null ? (
          <SplitList
            title="Per-model prompt"
            rows={splits.models}
            emptyCopy="No token usage was recorded by model."
            renderLabel={(row) => shortModel(row.key)}
            showCounters
          />
        ) : null}
      </section>

      <section className="space-y-2">
        <h5 className="text-xs font-semibold uppercase tracking-wide text-ink-muted">
          Tools & MCP
        </h5>
        <div className="grid grid-cols-2 gap-3 sm:grid-cols-3 lg:grid-cols-4">
          <BreakdownCard
            label="Tool calls"
            text={formatCount(sessionToolCallCount)}
            hint={`${toolIdsLabel}${showInvocationCount ? ` · +${formatCount(sessionInvocationCount)} invocations` : ""}`}
          />
          <BreakdownCard
            label="MCP engagement"
            text={formatCount(sessionMcpServerCount)}
            hint={`${formatCount(sessionMcpRequestCount)} requests · ${mcpServerIdsLabel}`}
          />
        </div>

        {toolUsage !== undefined ? (
          <div className="space-y-1">
            <p className="text-xs uppercase tracking-wide text-ink-muted">
              Per-tool requests
            </p>
            {toolUsage.length === 0 ? (
              <p className="text-sm text-ink-muted">
                No tool requests were recorded for this session.
              </p>
            ) : (
              <ul className="space-y-1">
                {toolUsage.map((item) => (
                  <li
                    key={item.toolId}
                    className="glass-raised flex flex-wrap items-center justify-between gap-2 p-2"
                  >
                    <span className="font-mono text-xs text-ink-soft">{item.toolId}</span>
                    <span className="text-xs text-ink-muted">
                      {formatCount(item.requestCount)} requests
                    </span>
                  </li>
                ))}
              </ul>
            )}
          </div>
        ) : null}

        {mcpServerUsage !== undefined ? (
          <div className="space-y-1">
            <p className="text-xs uppercase tracking-wide text-ink-muted">
              Per-server requests
            </p>
            {mcpServerUsage.length === 0 ? (
              <p className="text-sm text-ink-muted">
                No MCP server requests were recorded for this session.
              </p>
            ) : (
              <ul className="space-y-1">
                {mcpServerUsage.map((item) => (
                  <li
                    key={item.serverId}
                    className="glass-raised flex flex-wrap items-center justify-between gap-2 p-2"
                  >
                    <span className="font-mono text-xs text-ink-soft">{item.serverId}</span>
                    <span className="text-xs text-ink-muted">
                      {formatCount(item.requestCount)} requests
                    </span>
                  </li>
                ))}
              </ul>
            )}
          </div>
        ) : null}
      </section>

      <p className="text-xs text-ink-muted">
        OpenCode shows file, checkpoint, shell, code-mode and setup-and-rules token categories from its own prompt assembly; Copilot storage does not expose them.
      </p>
    </>
  );
}

/**
 * "Session" group row + expandable child-session list (card 019 Phase 2).
 *
 * Rows come from the already-loaded `detail.children` payload through
 * `buildSubagentSummary` (ranked by `tokenTotal` desc, ties by id, capped at
 * 12 with an honest hidden count). Titles are the payload's redacted display
 * strings and render verbatim; no other free-form string is shown (DR-2).
 */
function SessionSubagents({
  session,
  requests,
  summary,
  children,
  unresolvedChildCount,
  advanced,
  ratioLabel,
  ring,
  onOpenSubagent,
}: {
  session: RedactedSession;
  requests: readonly RedactedRequest[];
  summary: ContextUsageSummary | null;
  children: readonly RedactedSession[];
  unresolvedChildCount: number;
  advanced: boolean;
  ratioLabel: string;
  ring: ContextRing;
  onOpenSubagent?: (invocation: RedactedSubagentInvocation) => void;
}) {
  const prefix = useId();
  const [expanded, setExpanded] = useState(false);
  const subagents = useMemo(
    () => buildSubagentSummary(children, unresolvedChildCount),
    [children, unresolvedChildCount],
  );
  const splits = useMemo(() => buildContextSplits(requests), [requests]);
  const agentIds = session.agentIds ?? [];
  const shownAgentIds = agentIds.slice(0, 3);
  const hiddenAgentCount = agentIds.length - shownAgentIds.length;
  const agentBadges =
    agentIds.length > 0 ? (
      <div className="flex min-w-0 max-w-full flex-wrap items-center gap-2">
        {shownAgentIds.map((agentId) => (
          <span key={agentId} className="badge shrink-0" data-tone="accent">
            {agentId}
          </span>
        ))}
        {hiddenAgentCount > 0 ? (
          <span className="badge shrink-0">{`+${hiddenAgentCount}`}</span>
        ) : null}
      </div>
    ) : null;
  const invocations = session.subagentInvocations ?? [];
  const subagentInvocationCount = session.subagentInvocationCount ?? invocations.length;
  const invocationsTruncated =
    session.subagentInvocationsTruncated === true || subagentInvocationCount > invocations.length;
  const panelId = `${prefix}-subagents-panel`;
  const titleId = `${prefix}-session-group-title`;
  const cachedShare =
    summary === null
      ? null
      : shareOfPrompt(summary.cachedPromptTokens, summary.promptTokens);
  const freshShare =
    summary === null ? null : shareOfPrompt(summary.freshPromptTokens, summary.promptTokens);
  const effectiveContextLimit =
    summary !== null
      ? (session.contextTokenLimit ?? summary.peakContextLimit)
      : (session.contextTokenLimit ?? null);
  const contextLimitValue =
    effectiveContextLimit !== null &&
    Number.isFinite(effectiveContextLimit) &&
    effectiveContextLimit > 0
      ? effectiveContextLimit
      : ring.limit;
  const capLine =
    subagents.unresolvedCount > 0
      ? `Showing largest ${formatCount(subagents.rows.length)} of ${formatCount(subagents.linkedCount)} linked · ${formatCount(subagents.unresolvedCount)} unresolved`
      : `Showing largest ${formatCount(subagents.rows.length)} of ${formatCount(subagents.linkedCount)} linked`;
  const contextSplit = session.contextSplit;
  const compactionCount = session.compactionCount ?? 0;
  const contextSplitText =
    contextSplit === undefined ? null : formatTokens(contextSplit.systemTokens);
  const compactionMarker =
    compactionCount > 0
      ? compactionCount === 1
        ? `· compacted ${formatCount(compactionCount)} time`
        : `· compacted ${formatCount(compactionCount)} times`
      : null;
  const contextSplitHint =
    contextSplit === undefined
      ? null
      : [
          `system ${formatTokens(contextSplit.systemTokens)}`,
          `conversation ${formatTokens(contextSplit.conversationTokens)}`,
          `tools ${formatTokens(contextSplit.toolDefinitionsTokens)}`,
          ...(compactionMarker === null ? [] : [compactionMarker]),
        ].join("\n");

  return (
    <section className="metric-card space-y-2" aria-labelledby={titleId}>
      <div className="flex flex-wrap items-center justify-between gap-2">
        <h5 id={titleId} className="text-xs font-semibold uppercase tracking-wide text-ink-muted">
          Session
        </h5>
        <span className="text-xs text-ink-muted">
          {subagents.linkedCount} linked ({subagents.unresolvedCount} unresolved)
        </span>
      </div>
      <p className="text-xs text-ink-muted">
        first {formatTokens(summary?.firstPromptTokens ?? null)} · peak{" "}
        {formatTokens(summary?.peakPromptTokens ?? null)} · last{" "}
        {formatTokens(summary?.lastPromptTokens ?? null)} ·{" "}
        {summary?.requestCountWithUsage ?? 0} requests with usage
      </p>
      {advanced &&
      (summary !== null || effectiveContextLimit !== null || contextSplitText !== null) ? (
        <div className="grid grid-cols-2 gap-3 sm:grid-cols-3 lg:grid-cols-4">
          {advanced && (summary !== null || effectiveContextLimit !== null) ? (
            <>
              {summary !== null ? (
                <>
                  <BreakdownCard label="Prompt" value={summary.promptTokens} hint="all input" />
                  <BreakdownCard
                    label="Cached prompt"
                    value={summary.cachedPromptTokens}
                    bar={cachedShare}
                    barTone="cached"
                  />
                  <BreakdownCard
                    label="Fresh prompt"
                    value={summary.freshPromptTokens}
                    bar={freshShare}
                    barTone="fresh"
                  />
                  <BreakdownCard label="Output" value={summary.outputTokens} />
                  <BreakdownCard
                    label="Reasoning (output)"
                    value={summary.reasoningTokens}
                    hint="output-side counter, not part of the prompt"
                  />
                  <BreakdownCard label="Total" value={summary.totalTokens} />
                  <BreakdownCard label="Cache hit ratio" text={ratioLabel} />
                </>
              ) : null}
              <BreakdownCard
                label="Context limit"
                text={contextLimitValue === null ? "—" : formatTokens(contextLimitValue)}
                hint={
                  contextLimitValue === null
                    ? (ring.reason ?? NO_CONTEXT_LIMIT_REASON)
                    : undefined
                }
              />
            </>
          ) : null}
          {advanced && contextSplitText !== null ? (
            <BreakdownCard
              label="Context split"
              text={contextSplitText}
              hint={contextSplitHint ?? undefined}
            />
          ) : null}
        </div>
      ) : null}
      {advanced ? (
        <>
          <h5 className="text-xs font-semibold uppercase tracking-wide text-ink-muted">
            Subagents
          </h5>
          <button
            type="button"
            className="glass-button"
            data-size="sm"
            aria-expanded={expanded}
            aria-controls={panelId}
            onClick={() => setExpanded((open) => !open)}
          >
            <span aria-hidden="true">{expanded ? "▾" : "▸"}</span>
            Subagents
          </button>
          {expanded ? (
            <div
              id={panelId}
              role="region"
              aria-label="Session subagents"
              className="space-y-2 border-t border-hairline pt-2"
            >
              {subagents.rows.length === 0 ? (
                subagents.totalCount === 0 ? (
                  <p className="text-sm text-ink-muted">
                    No linked subagent sessions were recorded.
                  </p>
                ) : (
                  <p className="text-sm text-ink-muted">
                    {subagents.unresolvedCount} linked subagent references could not be resolved to sessions.
                  </p>
                )
              ) : (
                <>
                  <ul className="space-y-1">
                    {subagents.rows.map((row) => (
                      <li
                        key={row.id}
                        className="glass-raised flex flex-wrap items-center justify-between gap-2 p-2"
                      >
                        <span
                          className="min-w-0 truncate text-xs font-medium text-ink-soft"
                          title={row.title}
                        >
                          {row.title}
                        </span>
                        <span className="text-xs text-ink-muted">
                          {formatCount(row.requestCount)} requests ·{" "}
                          {formatTokens(row.tokenTotal)} tokens
                        </span>
                      </li>
                    ))}
                  </ul>
                  {subagents.hiddenCount > 0 ? (
                    <p className="text-xs text-ink-muted">{capLine}</p>
                  ) : null}
                  {subagents.unresolvedCount > 0 ? (
                    <p className="text-xs text-ink-muted">
                      {subagents.unresolvedCount} linked subagent references could not be resolved to sessions.
                    </p>
                  ) : null}
                </>
              )}
              {invocations.length > 0 ? (
                <div className="space-y-1 border-t border-hairline pt-2">
                  <p className="text-xs font-semibold uppercase tracking-wide text-ink-muted">
                    CLI subagent events
                  </p>
                  <p className="text-xs text-ink-muted">
                    {formatCount(subagentInvocationCount)} subagent events
                  </p>
                  <ul className="space-y-1">
                    {invocations.map((invocation) => (
                      <li
                        key={invocation.id}
                        className="glass-raised flex flex-wrap items-center justify-between gap-2 p-2"
                      >
                        <span
                          className="min-w-0 truncate text-xs font-medium text-ink-soft"
                          title={invocation.displayName ?? invocation.name ?? "subagent"}
                        >
                          {invocation.displayName ?? invocation.name ?? "subagent"}
                        </span>
                        <span className="flex flex-wrap items-center gap-2 text-xs text-ink-muted">
                          <span
                            className="badge"
                            data-tone={
                              invocation.status === "failed"
                                ? "down"
                                : invocation.status === "completed"
                                  ? "up"
                                  : "accent"
                            }
                          >
                            {invocation.status}
                          </span>
                          {invocation.totalTokens !== null ? (
                            <span>{formatTokens(invocation.totalTokens)} tokens</span>
                          ) : null}
                          {invocation.totalToolCalls !== null ? (
                            <span>{formatCount(invocation.totalToolCalls)} tool calls</span>
                          ) : null}
                          {invocation.durationMs !== null ? (
                            <span>{formatDuration(invocation.durationMs)}</span>
                          ) : null}
                        </span>
                        {onOpenSubagent !== undefined ? (
                          <button
                            type="button"
                            className="glass-button"
                            data-size="sm"
                            onClick={() => onOpenSubagent(invocation)}
                          >
                            View trajectory
                          </button>
                        ) : null}
                      </li>
                    ))}
                  </ul>
                  {invocationsTruncated ? (
                    <p className="text-xs text-ink-muted">
                      Showing first {formatCount(invocations.length)} of{" "}
                      {formatCount(subagentInvocationCount)} subagent events.
                    </p>
                  ) : null}
                </div>
              ) : null}
            </div>
          ) : null}
          <SplitList
            title="Per-agent prompt"
            rows={summary !== null ? splits.agents : []}
            emptyCopy="No token usage was recorded by agent."
            renderLabel={(row) => row.key ?? "(no agent)"}
            badges={agentBadges}
            showSubState={summary !== null}
          />
        </>
      ) : null}
    </section>
  );
}

function BreakdownCard({
  label,
  value,
  text,
  hint,
  bar,
  barTone,
}: {
  label: string;
  value?: number | null;
  text?: string;
  hint?: string;
  bar?: number | null;
  barTone?: "cached" | "fresh";
}) {
  return (
    <div className="metric-card">
      <p className="text-xs uppercase tracking-wide text-ink-muted">{label}</p>
      <p className="mt-1 text-xl font-semibold text-ink">{text ?? formatTokens(value)}</p>
      {hint !== undefined ? (
        <p className="mt-1 whitespace-pre-line text-xs text-ink-muted">{hint}</p>
      ) : null}
      {bar !== undefined ? <RelativeBar fraction={bar} tone={barTone ?? "fresh"} /> : null}
    </div>
  );
}

function SplitList<K extends string | null>({
  title,
  rows,
  emptyCopy,
  renderLabel,
  showCounters = false,
  badges,
  showSubState = true,
}: {
  title: string;
  rows: readonly (ContextSplitRow & { key: K })[];
  emptyCopy: string;
  renderLabel: (row: ContextSplitRow & { key: K }) => string;
  showCounters?: boolean;
  badges?: ReactNode;
  showSubState?: boolean;
}) {
  const maxPrompt = rows.reduce(
    (max, row) =>
      row.promptTokens !== null && row.promptTokens > max ? row.promptTokens : max,
    0,
  );
  return (
    <div className="space-y-2">
      <p className="text-xs uppercase tracking-wide text-ink-muted">{title}</p>
      {badges ?? null}
      {rows.length === 0 ? (
        showSubState ? <p className="text-sm text-ink-muted">{emptyCopy}</p> : null
      ) : (
        <ul className="space-y-2">
          {rows.map((row, position) => (
            <li key={row.key ?? `no-agent-${position}`} className="glass-raised p-2">
              <div className="flex flex-wrap items-center justify-between gap-2">
                <span className="text-xs font-medium text-ink-soft">
                  {renderLabel(row)}
                </span>
                {showCounters ? (
                  <span className="text-xs text-ink-muted">
                    {formatTokens(row.promptTokens)} prompt ·{" "}
                    {formatTokens(row.outputTokens)} output ·{" "}
                    {formatTokens(row.totalTokens)} total · {row.requestsWithUsage}{" "}
                    requests with usage
                  </span>
                ) : (
                  <span className="text-xs text-ink-muted">
                    {formatTokens(row.promptTokens)} prompt · {row.requestsWithUsage}{" "}
                    requests with usage
                  </span>
                )}
              </div>
              <RelativeBar
                fraction={shareOfPrompt(row.promptTokens, maxPrompt > 0 ? maxPrompt : null)}
                tone="fresh"
              />
            </li>
          ))}
        </ul>
      )}
    </div>
  );
}

function RelativeBar({
  fraction,
  tone,
}: {
  fraction: number | null;
  tone: "cached" | "fresh";
}) {
  if (fraction === null) return null;
  const width = `${(Math.min(1, Math.max(0, fraction)) * 100).toFixed(1)}%`;
  return (
    <div
      aria-hidden="true"
      className="mt-2 h-1.5 w-full overflow-hidden rounded-full bg-glass-input"
    >
      <div
        className={
          tone === "cached"
            ? "h-full rounded-full bg-warning"
            : "h-full rounded-full bg-accent"
        }
        style={{ width }}
      />
    </div>
  );
}

function shareOfPrompt(value: number | null, base: number | null): number | null {
  if (
    value === null ||
    base === null ||
    !Number.isFinite(value) ||
    !Number.isFinite(base) ||
    base <= 0
  ) {
    return null;
  }
  return value / base;
}

function ratioDisplayText(ratio: number | null, anomalous: boolean): string {
  const percent = formatPercent(ratio);
  return anomalous ? `${percent} (anomalous)` : percent;
}
