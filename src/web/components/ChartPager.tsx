import { useState, type CSSProperties } from "react";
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

/**
 * Overview grouped-charts pager (card 003 R2).
 *
 * ONE glass container pages between exactly two groups with prev/next arrow
 * buttons: "Attività" (requests per UTC day, LineChart) and "Modelli" (requests
 * per model, BarChart). The active title is always visible; arrows wrap in both
 * directions, stay keyboard-focusable and carry descriptive English
 * `aria-label`s. Each group keeps the chart markup and empty state it had when
 * the two sections were rendered side by side.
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
] as const;

export function ChartPager({ dailyRows, modelRows }: ChartPagerProps) {
  const [activeIndex, setActiveIndex] = useState(0);
  const group = CHART_GROUPS[activeIndex] ?? CHART_GROUPS[0];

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

      {group.id === "activity" ? (
        dailyRows.length === 0 ? (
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
        )
      ) : modelRows.length === 0 ? (
        <p className="text-sm text-ink-muted">No model usage recorded yet.</p>
      ) : (
        <div className="h-64 w-full">
          <ResponsiveContainer width="100%" height="100%">
            <BarChart
              data={modelRows}
              margin={{ top: 8, right: 8, bottom: 8, left: -18 }}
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
  );
}
