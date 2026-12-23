import { useMemo, useState, type CSSProperties } from "react";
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

import type { SessionTokenChartPoint } from "../lib/chart-data.ts";
import { formatAxisTokens, formatCount, formatTokens } from "../lib/format.ts";

/**
 * Overview grouped-charts pager (card 003 R2, third group in card 004 R3).
 *
 * ONE glass container pages between exactly three groups with prev/next arrow
 * buttons: "Attività" (requests per UTC day, LineChart), "Modelli" (requests
 * per model, BarChart) and "Sessioni" ("Token per sessione", LineChart). The
 * active title is always visible; arrows wrap in both directions, stay
 * keyboard-focusable and carry descriptive English `aria-label`s. Each group
 * keeps the chart markup and empty state it had when the sections were rendered
 * side by side.
 *
 * "Sessioni" is a LineChart on purpose: a missing `tokenTotal` must read as a
 * gap (`connectNulls={false}`), while a recorded `0` is a real point on the
 * baseline. A BarChart would render both as a zero-height bar and make the two
 * states indistinguishable. The x axis is the 1-based session index (many
 * sessions can share a day); its tick is the short MM-DD start label, the same
 * shape as "Requests per day", and the tooltip carries the full UTC start so a
 * year-spanning series stays unambiguous. Sessions without a start timestamp
 * are sorted last and tick as an em dash.
 */

const TOOLTIP_STYLE: CSSProperties = {
  backgroundColor: "var(--glass-chart-tooltip-bg)",
  border: "1px solid var(--glass-border-hairline)",
  borderRadius: "12px",
  color: "var(--glass-text-primary)",
  boxShadow: "var(--shadow-glass-soft)",
};

const AXIS_TICK = { fill: "var(--glass-text-muted)", fontSize: 12 } as const;
const GRID_STROKE = "var(--glass-chart-grid)";

export interface DailyChartRow {
  date: string;
  requests: number;
}

export interface ModelChartRow {
  model: string;
  requests: number;
}

export interface ChartPagerProps {
  dailyRows: DailyChartRow[];
  modelRows: ModelChartRow[];
  /** Projected per-session token series (ascending start, null-startedAt last). */
  sessionRows: SessionTokenChartPoint[];
  /** Server cap flag: more sessions existed than the 200-point series carries. */
  sessionsTruncated: boolean;
  /** Number of series entries before the server cap (real total). */
  sessionsTotal: number;
}

const CHART_GROUPS = [
  {
    id: "activity",
    title: "Attività",
    description: "Requests per UTC day in the selected range.",
  },
  {
    id: "models",
    title: "Modelli",
    description: "Requests per model in the selected range.",
  },
  {
    id: "sessions",
    title: "Sessioni",
    description: "Token per sessione: total tokens per session, ordered by session start (UTC).",
  },
] as const;

export function ChartPager({
  dailyRows,
  modelRows,
  sessionRows,
  sessionsTruncated,
  sessionsTotal,
}: ChartPagerProps) {
  const [activeIndex, setActiveIndex] = useState(0);
  const group = CHART_GROUPS[activeIndex] ?? CHART_GROUPS[0];

  const sessionLabels = useMemo(
    () => new Map(sessionRows.map((row) => [row.index, row.label])),
    [sessionRows],
  );
  const sessionStartedLabels = useMemo(
    () => new Map(sessionRows.map((row) => [row.index, row.startedLabel])),
    [sessionRows],
  );

  function showPrevious(): void {
    setActiveIndex((index) => (index + CHART_GROUPS.length - 1) % CHART_GROUPS.length);
  }

  function showNext(): void {
    setActiveIndex((index) => (index + 1) % CHART_GROUPS.length);
  }

  return (
    <section className="glass-panel p-4" aria-labelledby="overview-charts-title">
      <div className="flex flex-wrap items-start justify-between gap-3">
        <div>
          <h2
            id="overview-charts-title"
            className="text-sm font-semibold text-ink"
            aria-live="polite"
          >
            {group.title}
          </h2>
          <p className="mb-3 text-xs text-ink-muted">{group.description}</p>
        </div>
        <div className="flex items-center gap-2">
          <button
            type="button"
            className="glass-button"
            data-size="sm"
            aria-label="Show previous chart group"
            onClick={showPrevious}
          >
            ←
          </button>
          <span className="text-xs text-ink-muted" aria-hidden="true">
            {activeIndex + 1} / {CHART_GROUPS.length}
          </span>
          <button
            type="button"
            className="glass-button"
            data-size="sm"
            aria-label="Show next chart group"
            onClick={showNext}
          >
            →
          </button>
        </div>
      </div>

      {sessionsTruncated ? (
        <p className="mb-2 text-xs text-ink-muted">
          Showing first {formatCount(sessionRows.length)} of {formatCount(sessionsTotal)}{" "}
          sessions; newer sessions are omitted from this series.
        </p>
      ) : null}

      {group.id === "activity" ? (
        dailyRows.length === 0 ? (
          <p className="text-sm text-ink-muted">No daily activity recorded yet.</p>
        ) : (
          <div className="h-64 w-full">
            <ResponsiveContainer width="100%" height="100%">
              <LineChart data={dailyRows} margin={{ top: 8, right: 8, bottom: 8, left: 0 }}>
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
                  width={46}
                  tickFormatter={formatAxisTokens}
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
        )
      ) : group.id === "models" ? (
        modelRows.length === 0 ? (
          <p className="text-sm text-ink-muted">No model usage recorded yet.</p>
        ) : (
          <div className="h-64 w-full">
            <ResponsiveContainer width="100%" height="100%">
              <BarChart
                data={modelRows}
                margin={{ top: 8, right: 8, bottom: 8, left: 0 }}
              >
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
                  width={46}
                  tickFormatter={formatAxisTokens}
                />
                <Tooltip
                  cursor={{ fill: "var(--glass-chart-grid)" }}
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
        )
      ) : sessionRows.length === 0 ? (
        <p className="text-sm text-ink-muted">No session token usage recorded yet.</p>
      ) : (
        <div className="h-64 w-full">
          <ResponsiveContainer width="100%" height="100%">
            <LineChart data={sessionRows} margin={{ top: 8, right: 8, bottom: 8, left: 0 }}>
              <CartesianGrid stroke={GRID_STROKE} vertical={false} />
              <XAxis
                dataKey="index"
                tick={AXIS_TICK}
                tickLine={false}
                axisLine={{ stroke: GRID_STROKE }}
                minTickGap={24}
                tickFormatter={(value) => sessionLabels.get(Number(value)) ?? "—"}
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
                labelFormatter={(value) => sessionStartedLabels.get(Number(value)) ?? ""}
                formatter={(value) =>
                  value === null || value === undefined ? "no usage" : formatTokens(Number(value))
                }
              />
              <Line
                type="monotone"
                dataKey="tokenTotal"
                name="Tokens"
                stroke="var(--glass-chart-line)"
                strokeWidth={2}
                dot={false}
                connectNulls={false}
                activeDot={{ r: 4, fill: "var(--glass-accent-text)" }}
              />
            </LineChart>
          </ResponsiveContainer>
        </div>
      )}
    </section>
  );
}
