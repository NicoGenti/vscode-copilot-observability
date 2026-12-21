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
  buildContextUsageSummary,
  hasUsage,
} from "../lib/chart-data.ts";
import { formatTokens } from "../lib/format.ts";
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
 * Session context-usage panel (card 018 Phase 1).
 *
 * Every value comes from the already-loaded detail payload through the pure
 * builders in `lib/chart-data.ts` (plus `sessionCacheRatio` over
 * `metrics.usage`): no fetch, no storage, no logs. The ring is inline SVG and
 * the "Added over time" strip reuses the bundled Recharts bars. Both render at
 * every density; no breakdown cards exist in this phase.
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
      <ContextUsageBody requests={props.requests} metrics={props.metrics} />
    </section>
  );
}

function ContextUsageBody({
  requests,
  metrics,
}: Pick<SessionContextPanelProps, "requests" | "metrics">) {
  const usage = useMemo(() => hasUsage(requests), [requests]);
  const summary = useMemo(() => buildContextUsageSummary(requests), [requests]);
  const series = useMemo(() => buildContextAddedSeries(requests), [requests]);
  const ratio = sessionCacheRatio(metrics?.usage ?? null);

  if (!usage || summary === null) {
    return (
      <div className="space-y-2">
        <h3 className="text-sm font-semibold text-ink">Context usage</h3>
        <p className="text-sm text-ink-muted">
          No token usage was recorded for this session.
        </p>
      </div>
    );
  }

  const ringRatio = ratio === null ? null : Math.min(1, Math.max(0, ratio));
  const ringDash = ringRatio === null ? 0 : ringRatio * RING_CIRCUMFERENCE;
  const ringSummary = `Context usage: largest request prompt ${formatTokens(
    summary.peakPromptTokens,
  )}, cache hit ${formatPercent(ratio)} across ${summary.requestCountWithUsage} request(s) with usage.`;
  const stripSummary = `Context added over time across ${series.length} request(s): first prompt ${formatTokens(
    summary.firstPromptTokens,
  )}, peak prompt ${formatTokens(summary.peakPromptTokens)}, cache hit ${formatPercent(ratio)}.`;
  const hasStripPoints = series.some(
    (point) => point.freshTokens !== null || point.cachedTokens !== null,
  );

  return (
    <div className="space-y-4">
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
            className="pointer-events-none absolute inset-0 flex items-center justify-center text-sm font-semibold text-ink"
          >
            {formatPercent(ratio)}
          </span>
        </div>

        <div className="min-w-0 flex-1 space-y-1">
          <p className="text-xs uppercase tracking-wide text-ink-muted">
            Largest request prompt
          </p>
          <p className="text-2xl font-semibold text-ink">
            {formatTokens(summary.peakPromptTokens)}
          </p>
          <p className="text-xs text-ink-muted">Cache hit {formatPercent(ratio)}</p>
          <p className="text-xs text-ink-muted">
            first {formatTokens(summary.firstPromptTokens)} · last{" "}
            {formatTokens(summary.lastPromptTokens)} · peak{" "}
            {formatTokens(summary.peakPromptTokens)} · {summary.requestCountWithUsage}{" "}
            requests with usage
          </p>
        </div>
      </div>

      <figure className="space-y-2">
        <figcaption className="text-xs font-semibold uppercase tracking-wide text-ink-muted">
          Added over time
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
    </div>
  );
}
