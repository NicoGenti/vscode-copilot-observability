import { useMemo, type CSSProperties } from "react";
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
  SessionMetrics,
} from "../lib/apiTypes.ts";
import {
  buildContextAddedSeries,
  buildContextSplits,
  buildContextUsageSummary,
  hasAnomalousCacheRatio,
  hasUsage,
  type ContextSplitRow,
  type ContextUsageSummary,
} from "../lib/chart-data.ts";
import { formatCount, formatTokens, shortModel } from "../lib/format.ts";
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
}

export function SessionContextPanel(props: SessionContextPanelProps) {
  return (
    <section className="glass-panel p-4" aria-label="Context usage">
      <ContextUsageBody
        session={props.session}
        requests={props.requests}
        metrics={props.metrics}
        density={props.density}
      />
    </section>
  );
}

function ContextUsageBody({
  session,
  requests,
  metrics,
  density,
}: SessionContextPanelProps) {
  const usage = useMemo(() => hasUsage(requests), [requests]);
  const summary = useMemo(() => buildContextUsageSummary(requests), [requests]);
  const series = useMemo(() => buildContextAddedSeries(requests), [requests]);
  const ratio = sessionCacheRatio(metrics?.usage ?? null);
  const ratioAnomalous = hasAnomalousCacheRatio(requests, metrics);
  const ratioLabel = ratioDisplayText(ratio, ratioAnomalous);

  const ringRatio = ratio === null ? null : Math.min(1, Math.max(0, ratio));
  const ringDash = ringRatio === null ? 0 : ringRatio * RING_CIRCUMFERENCE;
  const ringSummary =
    summary === null
      ? "Context usage: no token usage was recorded for this session."
      : `Context usage: largest request prompt ${formatTokens(
          summary.peakPromptTokens,
        )}, cache hit ${ratioLabel} across ${summary.requestCountWithUsage} request(s) with usage.`;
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
            <div className="relative h-24 w-24 shrink-0">
              <svg
                viewBox="0 0 88 88"
                className="h-24 w-24"
                role="img"
                aria-label={ringSummary}
              >
                <circle
                  cx="44"
                  cy="44"
                  r={RING_RADIUS}
                  fill="none"
                  stroke="var(--glass-chart-grid)"
                  strokeWidth="8"
                />
                {ringRatio !== null ? (
                  <circle
                    cx="44"
                    cy="44"
                    r={RING_RADIUS}
                    fill="none"
                    stroke="var(--glass-chart-bar)"
                    strokeWidth="8"
                    strokeLinecap="round"
                    strokeDasharray={`${ringDash.toFixed(2)} ${RING_CIRCUMFERENCE.toFixed(2)}`}
                    transform="rotate(-90 44 44)"
                  />
                ) : null}
              </svg>
              <span
                aria-hidden="true"
                className="pointer-events-none absolute inset-0 flex items-center justify-center px-1 text-center"
              >
                <span className="text-xs font-semibold leading-tight text-ink">
                  {ratioLabel}
                </span>
              </span>
            </div>

            <div className="min-w-0 flex-1 space-y-1">
              <p className="text-xs uppercase tracking-wide text-ink-muted">
                Largest request prompt
              </p>
              <p className="text-2xl font-semibold text-ink">
                {formatTokens(summary.peakPromptTokens)}
              </p>
              <p className="text-xs text-ink-muted">
                first {formatTokens(summary.firstPromptTokens)} · last reported prompt{" "}
                {formatTokens(summary.lastPromptTokens)} · peak{" "}
                {formatTokens(summary.peakPromptTokens)} ·{" "}
                {summary.requestCountWithUsage} requests with usage
              </p>
            </div>
          </div>

          <figure className="space-y-2">
            <figcaption className="text-xs font-semibold uppercase tracking-wide text-ink-muted">
              Prompt per request (added over time)
            </figcaption>
            {hasStripPoints ? (
              <div className="h-56 w-full" role="img" aria-label={stripSummary}>
                <ResponsiveContainer width="100%" height="100%">
                  <BarChart
                    data={series}
                    margin={{ top: 8, right: 8, bottom: 8, left: -18 }}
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
        </>
      ) : (
        <div className="space-y-2">
          <h3 className="text-sm font-semibold text-ink">Context usage</h3>
          <p className="text-sm text-ink-muted">
            No token usage was recorded for this session.
          </p>
        </div>
      )}

      {density === "advanced" ? (
        <ContextBreakdown
          session={session}
          requests={requests}
          metrics={metrics}
          summary={summary}
          ratio={ratio}
          ratioAnomalous={ratioAnomalous}
        />
      ) : null}
    </div>
  );
}

function ContextBreakdown({
  session,
  requests,
  metrics,
  summary,
  ratio,
  ratioAnomalous,
}: {
  session: RedactedSession;
  requests: readonly RedactedRequest[];
  metrics: SessionMetrics | null;
  summary: ContextUsageSummary | null;
  ratio: number | null;
  ratioAnomalous: boolean;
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
        ratio={ratio}
        ratioAnomalous={ratioAnomalous}
      />
    </section>
  );
}

function ContextBreakdownContent({
  session,
  requests,
  metrics,
  summary,
  ratio,
  ratioAnomalous,
}: {
  session: RedactedSession;
  requests: readonly RedactedRequest[];
  metrics: SessionMetrics | null;
  summary: ContextUsageSummary | null;
  ratio: number | null;
  ratioAnomalous: boolean;
}) {
  const splits = useMemo(() => buildContextSplits(requests), [requests]);
  const ratioLabel = ratioDisplayText(ratio, ratioAnomalous);

  const sessionToolCallCount = session.toolCallCount ?? 0;
  const sessionToolCallRoundCount = session.toolCallRoundCount ?? 0;
  const sessionInvocationCount = session.toolInvocationCount ?? 0;
  // M2 rule (mirrors SessionTrajectory): invocations are an ALTERNATIVE record
  // of the same events, never summed; show them only when present and different.
  const showInvocationCount =
    sessionInvocationCount > 0 && sessionInvocationCount !== sessionToolCallRoundCount;
  const sessionToolIdCount = session.toolIdCount ?? session.toolIds?.length ?? 0;
  const toolIdsLabel = session.toolIdsTruncated
    ? `from ${formatCount(sessionToolIdCount)} tools`
    : `${formatCount(sessionToolIdCount)} tools`;
  const sessionMcpServerCount =
    session.mcpServerCount ?? session.mcpServerIds?.length ?? 0;
  const sessionMcpRequestCount = session.mcpRequestCount ?? 0;
  const mcpServerIdsLabel = session.mcpServerIdsTruncated
    ? `from ${formatCount(sessionMcpServerCount)} servers`
    : `${formatCount(sessionMcpServerCount)} servers`;
  const cachedShare = shareOfPrompt(
    summary?.cachedPromptTokens ?? null,
    summary?.promptTokens ?? null,
  );
  const freshShare = shareOfPrompt(
    summary?.freshPromptTokens ?? null,
    summary?.promptTokens ?? null,
  );
  const toolUsage = metrics?.toolUsage;
  const mcpServerUsage = metrics?.mcpServerUsage;

  return (
    <>
      <div className="grid grid-cols-2 gap-3 sm:grid-cols-3 lg:grid-cols-4">
        <BreakdownCard
          label="Prompt"
          value={summary?.promptTokens ?? null}
          hint="all input"
        />
        <BreakdownCard
          label="Cached prompt"
          value={summary?.cachedPromptTokens ?? null}
          bar={cachedShare}
          barTone="cached"
        />
        <BreakdownCard
          label="Fresh prompt"
          value={summary?.freshPromptTokens ?? null}
          bar={freshShare}
          barTone="fresh"
        />
        <BreakdownCard label="Output" value={summary?.outputTokens ?? null} />
        <BreakdownCard
          label="Reasoning (output)"
          value={summary?.reasoningTokens ?? null}
          hint="output-side counter, not part of the prompt"
        />
        <BreakdownCard label="Total" value={summary?.totalTokens ?? null} />
        <BreakdownCard label="Cache hit ratio" text={ratioLabel} />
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

      <div className="grid gap-4 lg:grid-cols-2">
        <SplitList
          title="Per-model prompt"
          rows={splits.models}
          emptyCopy="No token usage was recorded by model."
          renderLabel={(row) => shortModel(row.key)}
          showCounters
        />
        <SplitList
          title="Per-agent prompt"
          rows={splits.agents}
          emptyCopy="No token usage was recorded by agent."
          renderLabel={(row) => row.key ?? "(no agent)"}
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
    </>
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
    <div className="glass-raised p-3">
      <p className="text-xs uppercase tracking-wide text-ink-muted">{label}</p>
      <p className="mt-1 text-xl font-semibold text-ink">{text ?? formatTokens(value)}</p>
      {hint !== undefined ? <p className="mt-1 text-xs text-ink-muted">{hint}</p> : null}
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
}: {
  title: string;
  rows: readonly (ContextSplitRow & { key: K })[];
  emptyCopy: string;
  renderLabel: (row: ContextSplitRow & { key: K }) => string;
  showCounters?: boolean;
}) {
  const maxPrompt = rows.reduce(
    (max, row) =>
      row.promptTokens !== null && row.promptTokens > max ? row.promptTokens : max,
    0,
  );
  return (
    <div className="space-y-2">
      <p className="text-xs uppercase tracking-wide text-ink-muted">{title}</p>
      {rows.length === 0 ? (
        <p className="text-sm text-ink-muted">{emptyCopy}</p>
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
