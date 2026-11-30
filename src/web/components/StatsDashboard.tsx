import { useEffect, useMemo, useState } from "react";

import type { ApiClient } from "../lib/api.ts";
import type {
  DailyRequestCount,
  GroupSummary,
  MetricsResponse,
  ModelUsage,
  ScanDiagnosticSummary,
} from "../lib/apiTypes.ts";
import { errorMessage, formatAverageTokens, formatCount, formatTokens, shortModel } from "../lib/format.ts";
import { buildSessionTokenSeries } from "../lib/chart-data.ts";
import {
  averageTokensPerRequest,
  averageTokensRequestHint,
  buildMetricsQuery,
  cacheHitRatio,
  createOverviewFiltersStore,
  diagnosticsCountLabel,
  diagnosticsPageLabel,
  filterScanDiagnostics,
  formatPercent,
  isRunnerUpClose,
  metricsFilterErrorMessage,
  paginateScanDiagnostics,
  SCAN_DIAGNOSTICS_PAGE_SIZE,
  summarizeDominantModel,
  summarizeModelTokens,
  type DominantModelSummary,
  type OverviewFilters,
} from "../lib/overview.ts";
import { ChartPager } from "./ChartPager.tsx";
import { OverviewFilterBar } from "./OverviewFilterBar.tsx";
import { Toast } from "./Toast.tsx";

interface DashboardState {
  status: "loading" | "ready" | "error";
  metrics: MetricsResponse | null;
  error: string | null;
  /** True while a refetch is in flight with previous metrics still rendered. */
  refreshing: boolean;
}

function modelChartRows(models: readonly ModelUsage[]): Array<{ model: string; requests: number }> {
  return models.map((model) => ({ model: shortModel(model.modelId), requests: model.requestCount }));
}

function dailyChartRows(daily: readonly DailyRequestCount[]): Array<{ date: string; requests: number }> {
  return [...daily]
    .sort((left, right) => left.date.localeCompare(right.date))
    .map((bucket) => ({ date: bucket.date.slice(5), requests: bucket.requests }));
}

function dominantModelHint(summary: DominantModelSummary | null): string {
  if (summary === null) return "No model requests in the selected range.";
  const leader = `${(summary.top.share * 100).toFixed(0)}% of requests`;
  const runnerUp = summary.runnerUp;
  if (runnerUp !== null && isRunnerUpClose(summary.top.share, runnerUp.share)) {
    return `${leader} · ${shortModel(runnerUp.modelId)} ${(runnerUp.share * 100).toFixed(0)}%`;
  }
  return leader;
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

/**
 * Aggregate statistics: global filters, four token KPIs and the grouped chart
 * pager. ONE `/api/metrics` request feeds the cards and both chart groups, so the
 * time-range and project filters always describe the same data set.
 */
export function StatsDashboard({ client }: StatsDashboardProps) {
  const filtersStore = useMemo(() => createOverviewFiltersStore(), []);
  const [reloadKey, setReloadKey] = useState(0);
  // Read the persisted filters in the initializer, not an effect: the first
  // metrics request already carries the restored filter (card 003 F2).
  const [filters, setFilters] = useState<OverviewFilters>(() => filtersStore.read());
  const [groups, setGroups] = useState<readonly GroupSummary[]>([]);
  const [filterError, setFilterError] = useState<string | null>(null);
  /** Local diagnostics filter/page state; neither is persisted (card 004 R2). */
  const [diagnosticsQuery, setDiagnosticsQuery] = useState("");
  const [diagnosticsPage, setDiagnosticsPage] = useState(1);
  const [state, setState] = useState<DashboardState>({
    status: "loading",
    metrics: null,
    error: null,
    refreshing: false,
  });

  function updateFilters(next: OverviewFilters): void {
    setFilters(next);
    filtersStore.write(next);
  }

  // Project options are auxiliary: a failed load leaves the multiselect empty
  // instead of blocking the metrics request.
  useEffect(() => {
    let cancelled = false;
    client
      .groups()
      .then((result) => {
        if (!cancelled) setGroups(result);
      })
      .catch(() => {
        if (!cancelled) setGroups([]);
      });
    return () => {
      cancelled = true;
    };
  }, [client]);

  useEffect(() => {
    let cancelled = false;
    // Stale-while-revalidate (card 003 F14): keep previous metrics while a
    // refetch is in flight. The blocking "Loading metrics…" state is reserved
    // for the first mount (no metrics yet); a failed refetch keeps the last
    // good cards and surfaces the error banner instead of blanking them.
    setState((previous) => ({
      status: previous.metrics === null ? "loading" : "ready",
      metrics: previous.metrics,
      error: null,
      refreshing: previous.metrics !== null,
    }));
    setFilterError(null);
    client
      .metrics(buildMetricsQuery(filters))
      .then((metrics) => {
        if (!cancelled) setState({ status: "ready", metrics, error: null, refreshing: false });
      })
      .catch((error: unknown) => {
        if (cancelled) return;
        const inline = metricsFilterErrorMessage(error);
        if (inline !== null) {
          // Phase 1 rejected the filter bounds: keep the bar interactive, show
          // the structural message inline and leave any previous cards in place.
          setFilterError(inline);
          setState((previous) => ({
            status: "ready",
            metrics: previous.metrics,
            error: null,
            refreshing: false,
          }));
          return;
        }
        setState((previous) => ({
          status: "error",
          metrics: previous.metrics,
          error: errorMessage(error),
          refreshing: false,
        }));
      });
    return () => {
      cancelled = true;
    };
  }, [client, reloadKey, filters]);

  const metrics = state.metrics;
  const modelRows = useMemo(() => modelChartRows(metrics?.models ?? []), [metrics]);
  const dailyRows = useMemo(() => dailyChartRows(metrics?.daily ?? []), [metrics]);
  const sessionRows = useMemo(() => buildSessionTokenSeries(metrics?.sessions ?? []), [metrics]);
  const scanDiagnostics = metrics?.scanDiagnostics ?? [];
  const filteredDiagnostics = useMemo(
    () => filterScanDiagnostics(scanDiagnostics, diagnosticsQuery),
    [scanDiagnostics, diagnosticsQuery],
  );
  const diagnosticsPageView = paginateScanDiagnostics(
    filteredDiagnostics,
    diagnosticsPage,
    SCAN_DIAGNOSTICS_PAGE_SIZE,
  );
  const tokenSummary = useMemo(() => summarizeModelTokens(metrics?.models ?? []), [metrics]);
  const cacheRatio = useMemo(() => cacheHitRatio(tokenSummary), [tokenSummary]);
  const dominant = useMemo(() => summarizeDominantModel(metrics?.models ?? []), [metrics]);
  const averageTokens = averageTokensPerRequest(
    tokenSummary?.totalTokens ?? null,
    metrics?.totals.requests ?? 0,
  );

  return (
    <div className="space-y-5">
      <OverviewFilterBar
        groups={groups}
        filters={filters}
        filterError={filterError}
        onChange={updateFilters}
      />

      {state.refreshing ? (
        <p className="text-xs text-ink-muted" role="status">
          Refreshing metrics…
        </p>
      ) : null}

      {state.status === "loading" ? (
        <div className="glass-panel p-6">
          <p className="text-sm text-ink-soft" role="status">
            Loading metrics…
          </p>
        </div>
      ) : null}

      {state.status === "error" ? (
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
      ) : null}

      {state.status === "ready" && metrics === null && filterError !== null ? (
        <p className="text-sm text-ink-muted">
          Adjust or clear the filters to load metrics.
        </p>
      ) : null}

      {metrics !== null ? (
        <>
          <section
            aria-label="Key performance indicators"
            className="grid grid-cols-1 gap-3 sm:grid-cols-2 lg:grid-cols-4"
          >
            <MetricCard
              label="Token totali"
              value={tokenSummary === null ? "—" : formatTokens(tokenSummary.totalTokens)}
              hint={
                tokenSummary === null
                  ? "No token usage recorded."
                  : `prompt ${formatTokens(tokenSummary.promptTokens)} · output ${formatTokens(
                      tokenSummary.outputTokens,
                    )} · cached ${formatTokens(tokenSummary.cachedTokens)} · reasoning ${formatTokens(
                      tokenSummary.reasoningTokens,
                    )}`
              }
            />
            <MetricCard
              label="Cache hit ratio"
              value={formatPercent(cacheRatio)}
              hint={
                cacheRatio === null
                  ? "No prompt tokens recorded."
                  : "cached ÷ prompt tokens"
              }
            />
            <MetricCard
              label="Modello dominante"
              value={dominant === null ? "—" : shortModel(dominant.top.modelId)}
              hint={dominantModelHint(dominant)}
            />
            <MetricCard
              label="Token medi per richiesta"
              value={averageTokens === null ? "—" : formatAverageTokens(averageTokens)}
              hint={
                averageTokens === null
                  ? "No requests in the selected range."
                  : `average total tokens per request · ${
                      averageTokensRequestHint(metrics.totals.requests) ?? "on 0 requests"
                    }`
              }
            />
          </section>

          <section className="glass-panel p-4" aria-labelledby="scan-diagnostics-title">
            <div className="flex flex-wrap items-baseline justify-between gap-2">
              <h2 id="scan-diagnostics-title" className="text-sm font-semibold text-ink">
                Scan diagnostics
              </h2>
              <p className="text-xs text-ink-muted">
                {diagnosticsCountLabel(scanDiagnostics.length)}
              </p>
            </div>
            <p className="mb-3 text-xs text-ink-muted">
              Store and link notices from the read-only scan; file paths are masked. The notices
              come from the whole scan and are not limited by the store or project scope.
            </p>

            {scanDiagnostics.length === 0 ? (
              <p className="text-sm text-ink-muted">No scan diagnostics.</p>
            ) : (
              <>
                <label htmlFor="scan-diagnostics-filter" className="sr-only">
                  Filter scan diagnostics
                </label>
                <input
                  id="scan-diagnostics-filter"
                  type="search"
                  className="glass-input mb-3 w-full px-3 py-1.5 text-sm sm:w-72"
                  placeholder="Filter by code or file…"
                  value={diagnosticsQuery}
                  onChange={(event) => {
                    setDiagnosticsQuery(event.target.value);
                    // A new filter always starts at the first page.
                    setDiagnosticsPage(1);
                  }}
                />

                {filteredDiagnostics.length === 0 ? (
                  <p className="text-sm text-ink-muted">No diagnostics match this filter.</p>
                ) : (
                  <>
                    <ul className="space-y-1 text-xs text-ink-soft">
                      {diagnosticsPageView.rows.map((summary: ScanDiagnosticSummary) => (
                        <li key={`${summary.code}-${summary.file}`}>
                          <span className="badge" data-tone="accent">
                            {summary.code}
                          </span>{" "}
                          <span className="font-mono text-ink-muted">{summary.file}</span> —{" "}
                          {formatCount(summary.count)}
                        </li>
                      ))}
                    </ul>

                    <div className="mt-3 flex flex-wrap items-center justify-between gap-2">
                      <button
                        type="button"
                        className="glass-button"
                        data-size="sm"
                        disabled={!diagnosticsPageView.hasPrev}
                        onClick={() =>
                          setDiagnosticsPage((current) => Math.max(1, current - 1))
                        }
                      >
                        Previous
                      </button>
                      <span className="text-xs text-ink-muted" role="status">
                        {diagnosticsPageLabel(
                          diagnosticsPageView.page,
                          diagnosticsPageView.pageCount,
                        )}
                      </span>
                      <button
                        type="button"
                        className="glass-button"
                        data-size="sm"
                        disabled={!diagnosticsPageView.hasNext}
                        onClick={() =>
                          setDiagnosticsPage((current) =>
                            Math.min(diagnosticsPageView.pageCount, current + 1),
                          )
                        }
                      >
                        Next
                      </button>
                    </div>
                  </>
                )}
              </>
            )}
          </section>

          <ChartPager
            dailyRows={dailyRows}
            modelRows={modelRows}
            sessionRows={sessionRows}
            sessionsTruncated={metrics.sessionsTruncated}
            sessionsTotal={metrics.sessionsTotal}
          />
        </>
      ) : null}
    </div>
  );
}
