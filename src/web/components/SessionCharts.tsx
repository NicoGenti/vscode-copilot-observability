import { useId, useMemo, useState, type CSSProperties } from "react";
import {
  Bar,
  BarChart,
  CartesianGrid,
  Legend,
  Line,
  LineChart,
  ResponsiveContainer,
  Tooltip,
  XAxis,
  YAxis,
} from "recharts";

import type { RedactedRequest } from "../lib/apiTypes.ts";
import {
  buildContextGrowthSeries,
  buildTokenDistributionSeries,
  hasContextPoints,
  hasDistributionPoints,
  hasUsage,
  type ContextGrowthPoint,
  type TokenDistributionPoint,
} from "../lib/chart-data.ts";
import { formatTokens } from "../lib/format.ts";

const TOOLTIP_STYLE: CSSProperties = {
  backgroundColor: "var(--glass-chart-tooltip-bg)",
  border: "1px solid var(--glass-border-hairline)",
  borderRadius: "12px",
  color: "var(--glass-text-primary)",
  boxShadow: "var(--shadow-glass-soft)",
};

const AXIS_TICK = { fill: "var(--glass-text-muted)", fontSize: 12 } as const;
const GRID_STROKE = "var(--glass-chart-grid)";

/**
 * Two Recharts charts over the requests already loaded by `SessionTrajectory`.
 *
 * UX decisions recorded for card 002 Phase 6:
 * - **One fetch, two charts**: the component takes the detail payload's
 *   `requests`; it never calls the client and never refetches per chart.
 * - **Collapsible like the children section**: closed by default, with the
 *   existing `aria-expanded`/`aria-controls` disclosure pattern.
 * - **Gaps are real**: the line uses `connectNulls={false}` and every series
 *   keeps `null` for a request without usage (never a zero).
 * - **Screen readers**: each chart is a labelled `role="img"` region and carries
 *   a text summary, so color and shape are never the only information channel.
 */
export interface SessionChartsProps {
  requests: readonly RedactedRequest[];
}

export function SessionCharts({ requests }: SessionChartsProps) {
  const prefix = useId();
  const [expanded, setExpanded] = useState(false);

  const contextSeries = useMemo(() => buildContextGrowthSeries(requests), [requests]);
  const tokenSeries = useMemo(() => buildTokenDistributionSeries(requests), [requests]);
  const usage = useMemo(() => hasUsage(requests), [requests]);

  const contextSummary = useMemo(() => describeContext(contextSeries), [contextSeries]);
  const tokenSummary = useMemo(() => describeTokens(tokenSeries), [tokenSeries]);

  const panelId = `${prefix}-charts-panel`;
  const titleId = `${prefix}-charts-title`;

  return (
    <section className="glass-panel overflow-hidden" aria-labelledby={titleId}>
      <button
        type="button"
        className="flex w-full flex-wrap items-center justify-between gap-2 px-4 py-3 text-left transition-colors hover:bg-glass-raised"
        aria-expanded={expanded}
        aria-controls={panelId}
        onClick={() => setExpanded((open) => !open)}
      >
        <span className="flex min-w-0 items-center gap-2">
          <span aria-hidden="true" className="text-ink-muted">
            {expanded ? "▾" : "▸"}
          </span>
          <span id={titleId} className="text-sm font-semibold text-ink">
            Charts
          </span>
        </span>
        <span className="text-xs text-ink-muted">
          {usage ? `${requests.length} requests` : "no usage recorded"}
        </span>
      </button>

      {expanded ? (
        <div
          id={panelId}
          role="region"
          aria-label="Session charts"
          className="space-y-5 border-t border-hairline px-4 py-4"
        >
          {!usage ? (
            <p className="text-sm text-ink-muted">
              No token usage was recorded for this session, so there is nothing to chart. Charts
              never fill a missing counter with zero.
            </p>
          ) : (
            <>
              <figure className="space-y-2">
                <figcaption id={`${prefix}-context-title`} className="text-xs font-semibold uppercase tracking-wide text-ink-muted">
                  Context growth
                </figcaption>
                <p className="text-xs text-ink-muted">
                  Cumulative prompt tokens per request. A gap means that request reported no prompt
                  counter.
                </p>
                {hasContextPoints(contextSeries) ? (
                  <div
                    className="h-56 w-full"
                    role="img"
                    aria-label={contextSummary}
                  >
                    <ResponsiveContainer width="100%" height="100%">
                      <LineChart
                        data={contextSeries}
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
                        <Line
                          type="monotone"
                          dataKey="cumulativePromptTokens"
                          name="Cumulative prompt tokens"
                          stroke="var(--glass-chart-line)"
                          strokeWidth={2}
                          dot={false}
                          connectNulls={false}
                          activeDot={{ r: 4, fill: "var(--glass-accent-text)" }}
                        />
                      </LineChart>
                    </ResponsiveContainer>
                  </div>
                ) : (
                  <p className="text-sm text-ink-muted">
                    No prompt-token counters were recorded for this session.
                  </p>
                )}
                <p className="sr-only">{contextSummary}</p>
              </figure>

              <figure className="space-y-2">
                <figcaption id={`${prefix}-tokens-title`} className="text-xs font-semibold uppercase tracking-wide text-ink-muted">
                  Token distribution
                </figcaption>
                <p className="text-xs text-ink-muted">
                  Prompt, output, cached and reasoning counters per request, stacked. Every key is
                  a counter the storage model actually reports.
                </p>
                {hasDistributionPoints(tokenSeries) ? (
                  <div className="h-56 w-full" role="img" aria-label={tokenSummary}>
                    <ResponsiveContainer width="100%" height="100%">
                      <BarChart
                        data={tokenSeries}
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
                          dataKey="promptTokens"
                          name="Prompt"
                          stackId="tokens"
                          fill="var(--glass-chart-bar)"
                        />
                        <Bar
                          dataKey="outputTokens"
                          name="Output"
                          stackId="tokens"
                          fill="var(--glass-success)"
                        />
                        <Bar
                          dataKey="cachedTokens"
                          name="Cached"
                          stackId="tokens"
                          fill="var(--glass-warning)"
                        />
                        <Bar
                          dataKey="reasoningTokens"
                          name="Reasoning"
                          stackId="tokens"
                          fill="var(--glass-chart-line)"
                          radius={[4, 4, 0, 0]}
                        />
                      </BarChart>
                    </ResponsiveContainer>
                  </div>
                ) : (
                  <p className="text-sm text-ink-muted">
                    No token counters were recorded for this session.
                  </p>
                )}
                <p className="sr-only">{tokenSummary}</p>
              </figure>
            </>
          )}
        </div>
      ) : null}
    </section>
  );
}

function describeContext(points: readonly ContextGrowthPoint[]): string {
  const values: number[] = [];
  for (const point of points) {
    if (point.cumulativePromptTokens !== null) values.push(point.cumulativePromptTokens);
  }
  if (values.length === 0) {
    return "Context growth: no prompt-token counters were recorded.";
  }
  const gaps = points.length - values.length;
  return `Context growth across ${points.length} request(s): cumulative prompt tokens reach ${formatTokens(
    values[values.length - 1] ?? 0,
  )}, with ${gaps} gap(s) where no prompt counter was recorded.`;
}

function describeTokens(points: readonly TokenDistributionPoint[]): string {
  const sums = { prompt: 0, output: 0, cached: 0, reasoning: 0 };
  let recorded = 0;
  for (const point of points) {
    if (point.promptTokens !== null) sums.prompt += point.promptTokens;
    if (point.outputTokens !== null) sums.output += point.outputTokens;
    if (point.cachedTokens !== null) sums.cached += point.cachedTokens;
    if (point.reasoningTokens !== null) sums.reasoning += point.reasoningTokens;
    if (
      point.promptTokens !== null ||
      point.outputTokens !== null ||
      point.cachedTokens !== null ||
      point.reasoningTokens !== null
    ) {
      recorded += 1;
    }
  }
  if (recorded === 0) {
    return "Token distribution: no token counters were recorded.";
  }
  return `Token distribution across ${recorded} request(s) with recorded usage: prompt ${formatTokens(
    sums.prompt,
  )}, output ${formatTokens(sums.output)}, cached ${formatTokens(
    sums.cached,
  )}, reasoning ${formatTokens(sums.reasoning)}.`;
}
