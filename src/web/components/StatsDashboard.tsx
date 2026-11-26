import { useEffect, useMemo, useState, type CSSProperties } from "react";
import {
  Bar,
  BarChart,
  CartesianGrid,
  Line,
  LineChart,
  ResponsiveContainer,
  Tooltip,
  XAxis,
  YAxis,
} from "recharts";

import type { ApiClient } from "../lib/api.ts";
import type {
  DailyRequestCount,
  MetricsResponse,
  ModelUsage,
  ScanDiagnosticSummary,
} from "../lib/apiTypes.ts";
import { errorMessage, formatCount, formatDuration, formatTokens, shortModel } from "../lib/format.ts";
import { Toast } from "./Toast.tsx";

interface DashboardState {
  status: "loading" | "ready" | "error";
  metrics: MetricsResponse | null;
  error: string | null;
}

const TOOLTIP_STYLE: CSSProperties = {
  backgroundColor: "var(--glass-chart-tooltip-bg)",
  border: "1px solid var(--glass-border-hairline)",
  borderRadius: "12px",
  color: "var(--glass-text-primary)",
  boxShadow: "var(--shadow-glass-soft)",
};

const AXIS_TICK = { fill: "var(--glass-text-muted)", fontSize: 12 } as const;
const GRID_STROKE = "var(--glass-chart-grid)";

function modelChartRows(models: readonly ModelUsage[]): Array<{ model: string; requests: number }> {
  return models.map((model) => ({ model: shortModel(model.modelId), requests: model.requestCount }));
}

function dailyChartRows(daily: readonly DailyRequestCount[]): Array<{ date: string; requests: number }> {
  return [...daily]
    .sort((left, right) => left.date.localeCompare(right.date))
    .map((bucket) => ({ date: bucket.date.slice(5), requests: bucket.requests }));
}

function MetricCard({ label, value, hint }: { label: string; value: string; hint?: string }) {
  return (
    <div className="glass-raised p-4">
      <p className="text-xs font-semibold uppercase tracking-wide text-ink-muted">{label}</p>
      <p className="mt-2 text-2xl font-semibold text-ink">{value}</p>
      {hint !== undefined ? <p className="mt-1 text-xs text-ink-muted">{hint}</p> : null}
    </div>
  );
}

export interface StatsDashboardProps {
  client: ApiClient;
}

/** Aggregate statistics: metric cards, per-model bar chart, per-day line chart. */
export function StatsDashboard({ client }: StatsDashboardProps) {
  const [reloadKey, setReloadKey] = useState(0);
  const [state, setState] = useState<DashboardState>({
    status: "loading",
    metrics: null,
    error: null,
  });

  useEffect(() => {
    let cancelled = false;
    setState({ status: "loading", metrics: null, error: null });
    client
      .metrics()
      .then((metrics) => {
        if (!cancelled) setState({ status: "ready", metrics, error: null });
      })
      .catch((error: unknown) => {
        if (!cancelled) setState({ status: "error", metrics: null, error: errorMessage(error) });
      });
    return () => {
      cancelled = true;
    };
  }, [client, reloadKey]);

  const metrics = state.metrics;
  const modelRows = useMemo(() => modelChartRows(metrics?.models ?? []), [metrics]);
  const dailyRows = useMemo(() => dailyChartRows(metrics?.daily ?? []), [metrics]);
  const scanDiagnostics = metrics?.scanDiagnostics ?? [];
  const tokenTotal = useMemo(
    () =>
      (metrics?.models ?? []).reduce(
        (sum, model) => sum + (model.tokenUsage?.totalTokens ?? 0),
        0,
      ),
    [metrics],
  );

  if (state.status === "loading") {
    return (
      <div className="glass-panel p-6">
        <p className="text-sm text-ink-soft" role="status">
          Loading metrics…
        </p>
      </div>
    );
  }

  if (state.status === "error") {
    return (
      <div className="space-y-3">
        <Toast tone="error">
          Could not load metrics: {state.error ?? "request failed"}.
        </Toast>
        <button
          type="button"
          className="glass-button"
          data-size="sm"
          onClick={() => setReloadKey((key) => key + 1)}
        >
          Retry
        </button>
      </div>
    );
  }

  if (metrics === null) return null;

  return (
    <div className="space-y-5">
      <section aria-label="Totals" className="grid grid-cols-1 gap-3 sm:grid-cols-2 lg:grid-cols-4">
        <MetricCard label="Sessions" value={formatCount(metrics.totals.sessions)} />
        <MetricCard label="Requests" value={formatCount(metrics.totals.requests)} />
        <MetricCard label="Active days" value={formatCount(metrics.totals.activeDays)} />
        <MetricCard
          label="Median response"
          value={formatDuration(metrics.timing.totalElapsed.medianMs)}
          hint={`p90 ${formatDuration(metrics.timing.totalElapsed.p90Ms)} · tokens ${formatTokens(tokenTotal)}`}
        />
      </section>

      {scanDiagnostics.length > 0 ? (
        <section className="glass-panel p-4" aria-labelledby="scan-diagnostics-title">
          <h2 id="scan-diagnostics-title" className="text-sm font-semibold text-ink">
            Scan diagnostics
          </h2>
          <p className="mb-3 text-xs text-ink-muted">
            Store and link notices from the read-only scan; file paths are masked.
          </p>
          <ul className="space-y-1 text-xs text-ink-soft">
            {scanDiagnostics.map((summary: ScanDiagnosticSummary) => (
              <li key={`${summary.code}-${summary.file}`}>
                <span className="badge" data-tone="accent">
                  {summary.code}
                </span>{" "}
                <span className="font-mono text-ink-muted">{summary.file}</span> —{" "}
                {formatCount(summary.count)}
              </li>
            ))}
          </ul>
        </section>
      ) : null}

      <div className="grid grid-cols-1 gap-4 lg:grid-cols-2">
        <section className="glass-panel p-4" aria-labelledby="model-chart-title">
          <h2 id="model-chart-title" className="text-sm font-semibold text-ink">
            Model usage
          </h2>
          <p className="mb-3 text-xs text-ink-muted">Requests per model, all sessions.</p>
          {modelRows.length === 0 ? (
            <p className="text-sm text-ink-muted">No model usage recorded yet.</p>
          ) : (
            <div className="h-64 w-full">
              <ResponsiveContainer width="100%" height="100%">
                <BarChart data={modelRows} margin={{ top: 8, right: 8, bottom: 8, left: -18 }}>
                  <CartesianGrid stroke={GRID_STROKE} vertical={false} />
                  <XAxis
                    dataKey="model"
                    tick={AXIS_TICK}
                    tickLine={false}
                    axisLine={{ stroke: GRID_STROKE }}
                    interval={0}
                    height={modelRows.length > 4 ? 58 : 32}
                    angle={modelRows.length > 4 ? -22 : 0}
                    textAnchor={modelRows.length > 4 ? "end" : "middle"}
                  />
                  <YAxis
                    allowDecimals={false}
                    tick={AXIS_TICK}
                    tickLine={false}
                    axisLine={false}
                    width={34}
                  />
                  <Tooltip
                    cursor={{ fill: "rgba(255, 255, 255, 0.04)" }}
                    contentStyle={TOOLTIP_STYLE}
                    labelStyle={{ color: "var(--glass-text-primary)" }}
                    itemStyle={{ color: "var(--glass-accent-text)" }}
                  />
                  <Bar
                    dataKey="requests"
                    name="Requests"
                    fill="var(--glass-chart-bar)"
                    radius={[6, 6, 0, 0]}
                    maxBarSize={48}
                  />
                </BarChart>
              </ResponsiveContainer>
            </div>
          )}
        </section>

        <section className="glass-panel p-4" aria-labelledby="daily-chart-title">
          <h2 id="daily-chart-title" className="text-sm font-semibold text-ink">
            Requests per day
          </h2>
          <p className="mb-3 text-xs text-ink-muted">UTC day buckets of recorded requests.</p>
          {dailyRows.length === 0 ? (
            <p className="text-sm text-ink-muted">No daily activity recorded yet.</p>
          ) : (
            <div className="h-64 w-full">
              <ResponsiveContainer width="100%" height="100%">
                <LineChart data={dailyRows} margin={{ top: 8, right: 8, bottom: 8, left: -18 }}>
                  <CartesianGrid stroke={GRID_STROKE} vertical={false} />
                  <XAxis
                    dataKey="date"
                    tick={AXIS_TICK}
                    tickLine={false}
                    axisLine={{ stroke: GRID_STROKE }}
                    minTickGap={16}
                  />
                  <YAxis
                    allowDecimals={false}
                    tick={AXIS_TICK}
                    tickLine={false}
                    axisLine={false}
                    width={34}
                  />
                  <Tooltip
                    contentStyle={TOOLTIP_STYLE}
                    labelStyle={{ color: "var(--glass-text-primary)" }}
                    itemStyle={{ color: "var(--glass-accent-text)" }}
                  />
                  <Line
                    type="monotone"
                    dataKey="requests"
                    name="Requests"
                    stroke="var(--glass-chart-line)"
                    strokeWidth={2}
                    dot={false}
                    activeDot={{ r: 4, fill: "var(--glass-accent-text)" }}
                  />
                </LineChart>
              </ResponsiveContainer>
            </div>
          )}
        </section>
      </div>
    </div>
  );
}
