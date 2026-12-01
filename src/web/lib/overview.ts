/**
 * Overview view model: KPI math, time-range presets and the global filter query
 * (card 003 Phase 2).
 *
 * Boundary (DR-13): this module is DOM-free at import time and imports only web
 * modules (`api.ts`, `apiTypes.ts`), so `node:test` can load it. `MetricsFilter`
 * lives in `src/core` and may NOT be imported by the web module: the request
 * shape is mirrored in `apiTypes.ts` as {@link MetricsQuery}.
 *
 * Pinned micro-decisions (2026-11-27):
 * - Cache hit ratio = `cachedTokens / promptTokens`; `null` ("—") when no prompt
 *   tokens were recorded, so zero never masquerades as a real ratio.
 * - Rolling presets are exact UTC instants: `to = now`, `from = now - n units`.
 *   Days/weeks subtract fixed 24h multiples; months/years subtract calendar
 *   months in UTC and CLAMP the day-of-month (Mar 31 - 1 month = Feb 28/29), so
 *   `from` never rolls over into the following month.
 * - Custom ranges keep the user's pure `YYYY-MM-DD` dates: the server expands
 *   them to whole UTC days (Phase 1 contract).
 */

import { ApiError } from "./api.ts";
import type {
  MetricsFilterErrorCode,
  MetricsQuery,
  ModelTiming,
  ModelUsage,
  ScanDiagnosticSummary,
} from "./apiTypes.ts";
import { formatCount, formatDuration } from "./format.ts";
import { createStringPreferenceStore, NO_PROJECT_KEY, type StorageLike } from "./sessions.ts";

const DAY_MS = 86_400_000;

/* ------------------------------------------------------------------ presets */

/** Rolling preset ids; `all` and `custom` are handled outside this helper. */
export type RollingPresetId = "1d" | "1w" | "1m" | "3m" | "6m" | "1y";

/** Every option of the time-range control, in render order. */
export type TimeRangePresetId = RollingPresetId | "all" | "custom";

/** One entry of the time-range preset control. */
export interface TimeRangePreset {
  readonly id: TimeRangePresetId;
  readonly label: string;
}

/** The preset control, including the All-time reset and the Custom dialog. */
export const TIME_RANGE_PRESETS: readonly TimeRangePreset[] = [
  { id: "all", label: "All time" },
  { id: "1d", label: "1 day" },
  { id: "1w", label: "1 week" },
  { id: "1m", label: "1 month" },
  { id: "3m", label: "3 months" },
  { id: "6m", label: "6 months" },
  { id: "1y", label: "1 year" },
  { id: "custom", label: "Custom…" },
];

/** Narrow an arbitrary `<select>` value to a rolling preset id. */
export function isRollingPresetId(value: string): value is RollingPresetId {
  return (
    value === "1d" ||
    value === "1w" ||
    value === "1m" ||
    value === "3m" ||
    value === "6m" ||
    value === "1y"
  );
}

/** Inclusive ISO bounds returned by {@link rollingRange}. */
export interface MetricsRange {
  readonly from: string;
  readonly to: string;
}

/**
 * Resolve one rolling preset against `now` (injected so the mapping is
 * testable). Both ends are ISO date-times with `Z`, so the server keeps them as
 * instants instead of expanding them to whole days.
 */
export function rollingRange(preset: RollingPresetId, now: Date): MetricsRange {
  const to = new Date(now.getTime());
  return {
    from: subtractPreset(to, preset).toISOString(),
    to: to.toISOString(),
  };
}

function subtractPreset(now: Date, preset: RollingPresetId): Date {
  switch (preset) {
    case "1d":
      return new Date(now.getTime() - DAY_MS);
    case "1w":
      return new Date(now.getTime() - 7 * DAY_MS);
    case "1m":
      return subtractUtcMonths(now, 1);
    case "3m":
      return subtractUtcMonths(now, 3);
    case "6m":
      return subtractUtcMonths(now, 6);
    case "1y":
      return subtractUtcMonths(now, 12);
  }
}

/**
 * Calendar-safe UTC month subtraction: the time of day is preserved, the
 * day-of-month is clamped to the target month's length (2026-03-31 - 1 month =
 * 2026-02-28; 2024-03-31 - 1 month = 2024-02-29).
 */
function subtractUtcMonths(now: Date, months: number): Date {
  const year = now.getUTCFullYear();
  const targetIndex = now.getUTCMonth() - months;
  const targetYear = year + Math.floor(targetIndex / 12);
  const targetMonth = ((targetIndex % 12) + 12) % 12;
  const targetDay = Math.min(now.getUTCDate(), daysInUtcMonth(targetYear, targetMonth));
  return new Date(
    Date.UTC(
      targetYear,
      targetMonth,
      targetDay,
      now.getUTCHours(),
      now.getUTCMinutes(),
      now.getUTCSeconds(),
      now.getUTCMilliseconds(),
    ),
  );
}

const DAYS_IN_MONTH = [31, 28, 31, 30, 31, 30, 31, 31, 30, 31, 30, 31] as const;

/** Length of a UTC month; `monthIndex` is 0-based like `Date#getUTCMonth`. */
function daysInUtcMonth(year: number, monthIndex: number): number {
  if (monthIndex === 1) {
    const leap = (year % 4 === 0 && year % 100 !== 0) || year % 400 === 0;
    return leap ? 29 : 28;
  }
  return DAYS_IN_MONTH[monthIndex] ?? 30;
}

/* ------------------------------------------------------------ filter state */

/** Time-range selection kept by the Overview filter bar. */
export type TimeRangeSelection =
  | { readonly kind: "all" }
  | { readonly kind: "rolling"; readonly preset: RollingPresetId }
  | { readonly kind: "custom"; readonly from: string; readonly to: string };

/**
 * Global Overview filters. `projects` holds exact group keys as sent in each
 * repeated `project=` param; an empty array means "no project filter". This
 * state is local to the Overview surface and independent of the Sessions tab.
 */
export interface OverviewFilters {
  readonly range: TimeRangeSelection;
  readonly projects: readonly string[];
}

/** Fresh no-filter state (never a shared mutable object). */
export function defaultOverviewFilters(): OverviewFilters {
  return { range: { kind: "all" }, projects: [] };
}

/* --------------------------------------------------- persisted filter state */

/** Storage key holding the Overview filters (card 003 F2). */
export const OVERVIEW_FILTERS_STORAGE_KEY = "vco.overviewFilters";

/** Versioned on-disk shape; an unknown version falls back to the defaults. */
const OVERVIEW_FILTERS_VERSION = 1;

/** Narrow an unknown stored range; `null` means "not a valid selection". */
function parseStoredRange(value: unknown): TimeRangeSelection | null {
  if (typeof value !== "object" || value === null) return null;
  const kind = (value as { kind?: unknown }).kind;
  if (kind === "all") return { kind: "all" };
  if (kind === "rolling") {
    const preset = (value as { preset?: unknown }).preset;
    return typeof preset === "string" && isRollingPresetId(preset)
      ? { kind: "rolling", preset }
      : null;
  }
  if (kind === "custom") {
    const from = (value as { from?: unknown }).from;
    const to = (value as { to?: unknown }).to;
    if (typeof from !== "string" || typeof to !== "string") return null;
    const start = parseIsoDate(from);
    const end = parseIsoDate(to);
    if (start === null || end === null || start > end) return null;
    return { kind: "custom", from, to };
  }
  return null;
}

function cloneOverviewFilters(filters: OverviewFilters): OverviewFilters {
  return { range: filters.range, projects: [...filters.projects] };
}

/**
 * Parse a stored filter value tolerantly: bad JSON, an unknown version, an
 * invalid range or a non-array project list all fall back to
 * {@link defaultOverviewFilters} (All time / All projects). Empty project
 * entries are ignored rather than treated as a selected group.
 */
export function parseStoredOverviewFilters(raw: string | null): OverviewFilters {
  if (raw === null || raw.length === 0) return defaultOverviewFilters();

  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    return defaultOverviewFilters();
  }
  if (typeof parsed !== "object" || parsed === null) return defaultOverviewFilters();

  const record = parsed as { version?: unknown; range?: unknown; projects?: unknown };
  if (record.version !== OVERVIEW_FILTERS_VERSION) return defaultOverviewFilters();
  const range = parseStoredRange(record.range);
  if (range === null) return defaultOverviewFilters();
  if (!Array.isArray(record.projects)) return defaultOverviewFilters();

  const projects: string[] = [];
  for (const entry of record.projects) {
    if (typeof entry !== "string") return defaultOverviewFilters();
    if (entry.length > 0 && !projects.includes(entry)) projects.push(entry);
  }
  return { range, projects };
}

/** Stable serialised form for the versioned storage shape. */
export function serializeOverviewFilters(filters: OverviewFilters): string {
  return JSON.stringify({
    version: OVERVIEW_FILTERS_VERSION,
    range: filters.range,
    projects: [...filters.projects],
  });
}

/** Load/save port for the Overview filter state. */
export interface OverviewFiltersStore {
  read(): OverviewFilters;
  write(filters: OverviewFilters): void;
}

/**
 * Bind the Overview filters to one storage handle (card 003 F2).
 *
 * Modelled on the sibling preference stores: a blocked/throwing/absent storage
 * degrades to an in-memory copy, so the filters still survive component
 * remounts for the current page. A missing or corrupt value reads as the
 * no-filter default. The component reads this store in its `useState`
 * initializer, so the FIRST metrics request already carries the restored filter
 * (no unfiltered flash / no racing second request).
 */
export function createOverviewFiltersStore(
  storage: StorageLike | null | undefined = undefined,
): OverviewFiltersStore {
  const target = createStringPreferenceStore(OVERVIEW_FILTERS_STORAGE_KEY, storage);
  let memory: OverviewFilters = defaultOverviewFilters();

  return {
    read(): OverviewFilters {
      const raw = target.read();
      if (raw !== null) return parseStoredOverviewFilters(raw);
      return cloneOverviewFilters(memory);
    },
    write(filters: OverviewFilters): void {
      memory = cloneOverviewFilters(filters);
      target.write(serializeOverviewFilters(filters));
    },
  };
}

/**
 * Compose the Overview filters into ONE `/api/metrics` query (cards and charts
 * share it). `all` contributes no params; rolling presets are resolved against
 * `now` at request time; custom dates stay pure UTC dates.
 */
export function buildMetricsQuery(
  filters: OverviewFilters,
  now: Date = new Date(),
): MetricsQuery {
  const query: MetricsQuery = {};
  if (filters.range.kind === "rolling") {
    const range = rollingRange(filters.range.preset, now);
    query.from = range.from;
    query.to = range.to;
  } else if (filters.range.kind === "custom") {
    query.from = filters.range.from;
    query.to = filters.range.to;
  }
  if (filters.projects.length > 0) query.project = [...filters.projects];
  return query;
}

/* ------------------------------------------------------- project search */

/** Minimal option shape the search helper needs (matches `ProjectOption`). */
export interface ProjectSearchEntry {
  /** One repeated `project=` value: a path or `(no project)`. */
  value: string;
  /** Display path, or exactly `(no project)`. */
  label: string;
}

/** Result of filtering the multiselect options by a search query. */
export interface ProjectSearchResult<T extends ProjectSearchEntry> {
  /** Options to render, in their original order. */
  readonly visible: T[];
  /** Options matched by the query (the pinned no-project row is excluded when it does not match). */
  readonly matchCount: number;
}

/**
 * Filter the project multiselect options (card 004 R1).
 *
 * - Case-insensitive substring match on the display label (never on a
 *   case-folded key: the path the user sees is what they type).
 * - The `(no project)` option is ALWAYS visible, whatever the query, so the
 *   synthetic bucket can never be filtered away.
 * - Selection state is not this function's concern: hiding a selected option
 *   must not clear it, and the component keeps its checked set untouched.
 * - `matchCount` counts options that actually match the query (with an empty
 *   query every option matches). The pinned no-project row is counted only when
 *   it matches, so the counter never claims a false positive.
 */
export function filterProjectOptions<T extends ProjectSearchEntry>(
  options: readonly T[],
  query: string,
): ProjectSearchResult<T> {
  const needle = query.trim().toLowerCase();
  const visible: T[] = [];
  let matchCount = 0;

  for (const option of options) {
    const matches = needle.length === 0 || option.label.toLowerCase().includes(needle);
    if (matches) matchCount += 1;
    if (matches || option.value === NO_PROJECT_KEY) visible.push(option);
  }

  return { visible, matchCount };
}

/** Italian match-count line pinned by the card ("1 corrispondenza" / "N corrispondenze"). */
export function projectMatchCountLabel(count: number): string {
  const total = Number.isFinite(count) ? Math.max(0, Math.round(count)) : 0;
  return `${formatCount(total)} ${total === 1 ? "corrispondenza" : "corrispondenze"}`;
}

/* ----------------------------------------------------- scan diagnostics */

/** Client-side page size for the scan-diagnostics list (card 004 R2). */
export const SCAN_DIAGNOSTICS_PAGE_SIZE = 10;

/**
 * Filter masked scan-diagnostic buckets by a case-insensitive substring of the
 * `code` OR the masked `file` reference. A blank query keeps every row and the
 * input order stable (the server already aggregated the buckets).
 */
export function filterScanDiagnostics(
  diagnostics: readonly ScanDiagnosticSummary[],
  query: string,
): ScanDiagnosticSummary[] {
  const needle = query.trim().toLowerCase();
  if (needle.length === 0) return [...diagnostics];
  return diagnostics.filter(
    (diagnostic) =>
      diagnostic.code.toLowerCase().includes(needle) ||
      diagnostic.file.toLowerCase().includes(needle),
  );
}

/** One clamped page of diagnostics. */
export interface DiagnosticsPage<T> {
  readonly rows: T[];
  /** 1-based page actually rendered (clamped into range). */
  readonly page: number;
  /** At least 1, even for an empty list, so the counter never says "di 0". */
  readonly pageCount: number;
  readonly hasPrev: boolean;
  readonly hasNext: boolean;
}

/**
 * Clamp `page` into `[1, pageCount]` and slice one page. `pageCount` is the
 * minimum 1 so the `Pagina X di Y` counter stays grammatical for an empty
 * filtered set; a nonsense page size degrades to 1 instead of dividing by zero.
 */
export function paginateScanDiagnostics<T>(
  rows: readonly T[],
  page: number,
  pageSize: number = SCAN_DIAGNOSTICS_PAGE_SIZE,
): DiagnosticsPage<T> {
  const safeSize =
    Number.isFinite(pageSize) && pageSize >= 1 ? Math.trunc(pageSize) : 1;
  const total = rows.length;
  const pageCount = Math.max(1, Math.ceil(total / safeSize));
  const requested = Number.isFinite(page) ? Math.trunc(page) : 1;
  const current = Math.min(pageCount, Math.max(1, requested));
  const start = (current - 1) * safeSize;
  return {
    rows: rows.slice(start, start + safeSize),
    page: current,
    pageCount,
    hasPrev: current > 1,
    hasNext: current < pageCount,
  };
}

/** Italian pagination counter pinned by the card: "Pagina X di Y". */
export function diagnosticsPageLabel(page: number, pageCount: number): string {
  return `Pagina ${formatCount(page)} di ${formatCount(pageCount)}`;
}

/** Total header line, matching the English section-header count style ("N notices"). */
export function diagnosticsCountLabel(count: number): string {
  const total = Number.isFinite(count) ? Math.max(0, Math.round(count)) : 0;
  return `${formatCount(total)} ${total === 1 ? "notice" : "notices"}`;
}

/* ------------------------------------------------------- custom range dialog */

/** Result of checking the dialog's `da`/`a` inputs. */
export type CustomRangeResult =
  | { readonly ok: true; readonly from: string; readonly to: string }
  | { readonly ok: false; readonly error: string };

const ISO_DATE_PATTERN = /^(\d{4})-(\d{2})-(\d{2})$/;

/** Parse a strict `YYYY-MM-DD` calendar date to UTC midnight, or `null`. */
export function parseIsoDate(value: string): number | null {
  const match = ISO_DATE_PATTERN.exec(value.trim());
  if (match === null) return null;
  const year = Number(match[1]);
  const month = Number(match[2]);
  const day = Number(match[3]);
  if (month < 1 || month > 12) return null;
  if (day < 1 || day > daysInUtcMonth(year, month - 1)) return null;
  return Date.UTC(year, month - 1, day);
}

/**
 * Validate the custom-range dialog inputs. Both dates are required, must be real
 * calendar dates, and `da <= a`. Messages are structural and never quote the
 * values the user typed.
 */
export function customRangeFromInputs(da: string, a: string): CustomRangeResult {
  const startText = da.trim();
  const endText = a.trim();
  if (startText.length === 0 || endText.length === 0) {
    return { ok: false, error: "Choose both a start and an end date." };
  }
  const start = parseIsoDate(startText);
  const end = parseIsoDate(endText);
  if (start === null || end === null) {
    return { ok: false, error: "Enter valid calendar dates (YYYY-MM-DD)." };
  }
  if (start > end) {
    return { ok: false, error: "The start date must be on or before the end date." };
  }
  return { ok: true, from: startText, to: endText };
}

/* --------------------------------------------------------------- error copy */

/**
 * Readable copy for the `/api/metrics` 400 codes (Phase 1). Typed as a full
 * `Record` of the documented mirror {@link MetricsFilterErrorCode}, so the web
 * map cannot silently omit or invent a code (card 003 F6). No message echoes a
 * client-supplied value.
 */
export const METRICS_FILTER_ERROR_MESSAGES: Readonly<
  Record<MetricsFilterErrorCode, string>
> = {
  invalid_from: "The start of the selected range is not a valid date.",
  invalid_to: "The end of the selected range is not a valid date.",
  invalid_from_to: "The selected range is invalid: the start must be on or before the end.",
};

/** True for a code the server emits for a rejected filter. */
function isMetricsFilterErrorCode(value: string): value is MetricsFilterErrorCode {
  return value === "invalid_from" || value === "invalid_to" || value === "invalid_from_to";
}

/**
 * Map a filter 400 {@link ApiError} to inline copy, or `null` for other errors
 * (including an unknown code, so the caller falls back to its generic surface).
 */
export function metricsFilterErrorMessage(error: unknown): string | null {
  if (!(error instanceof ApiError) || !isMetricsFilterErrorCode(error.code)) return null;
  return METRICS_FILTER_ERROR_MESSAGES[error.code];
}

/* ------------------------------------------------------------------- tokens */

/** Client-side token sums over `metrics.models[].tokenUsage`. */
export interface TokenSummary {
  readonly totalTokens: number;
  readonly promptTokens: number;
  readonly outputTokens: number;
  readonly cachedTokens: number;
  readonly reasoningTokens: number;
}

function finiteOrZero(value: number | null | undefined): number {
  return typeof value === "number" && Number.isFinite(value) ? value : 0;
}

/**
 * Sum every model's token totals, tolerating a `null` `tokenUsage` per DR-11
 * (and per-field non-finite counters). Returns `null` when NO model carries a
 * usage object: numeric cards then show "—" instead of a fabricated `0`. Usage
 * that is recorded but sums to zero stays a real `0`.
 */
export function summarizeModelTokens(models: readonly ModelUsage[]): TokenSummary | null {
  let sawUsage = false;
  const summary = {
    totalTokens: 0,
    promptTokens: 0,
    outputTokens: 0,
    cachedTokens: 0,
    reasoningTokens: 0,
  };
  for (const model of models) {
    const usage = model.tokenUsage;
    if (usage === null || usage === undefined) continue;
    sawUsage = true;
    summary.totalTokens += finiteOrZero(usage.totalTokens);
    summary.promptTokens += finiteOrZero(usage.promptTokens);
    summary.outputTokens += finiteOrZero(usage.outputTokens);
    summary.cachedTokens += finiteOrZero(usage.cachedTokens);
    summary.reasoningTokens += finiteOrZero(usage.reasoningTokens);
  }
  return sawUsage ? summary : null;
}

/**
 * Pinned cache hit ratio: `cachedTokens / promptTokens`. `null` when no usage
 * exists or prompt tokens total zero (division by zero is never a ratio).
 */
export function cacheHitRatio(summary: TokenSummary | null): number | null {
  if (summary === null) return null;
  if (!Number.isFinite(summary.promptTokens) || summary.promptTokens <= 0) return null;
  return summary.cachedTokens / summary.promptTokens;
}

/** One decimal percentage ("42.7%"), or "—" for an absent ratio. */
export function formatPercent(ratio: number | null): string {
  if (ratio === null || !Number.isFinite(ratio)) return "—";
  return `${(ratio * 100).toFixed(1)}%`;
}

/* ----------------------------------------------------------------- latency */

/** The four formatted Overview latency tiles (card 007). */
export interface LatencyProfile {
  readonly elapsedMedian: string;
  readonly elapsedP90: string;
  readonly waitMedian: string;
  readonly waitP90: string;
}

/**
 * Project `metrics.timing` into the four latency tiles: median and p90 for the
 * total elapsed time and for the wait time. A missing `ModelTiming` (payload
 * without matching requests) or a null/non-finite distribution value degrades
 * to the house em dash, never "NaN" or a fabricated 0.
 */
export function latencyProfile(timing: ModelTiming | null | undefined): LatencyProfile {
  return {
    elapsedMedian: formatDuration(timing?.totalElapsed?.medianMs),
    elapsedP90: formatDuration(timing?.totalElapsed?.p90Ms),
    waitMedian: formatDuration(timing?.waitMs?.medianMs),
    waitP90: formatDuration(timing?.waitMs?.p90Ms),
  };
}

/**
 * Total tokens divided by the request count. `null` when the request count is
 * zero (or absent/invalid) or there is no token total, so the card shows "—".
 */
export function averageTokensPerRequest(
  totalTokens: number | null | undefined,
  requests: number,
): number | null {
  if (totalTokens === null || totalTokens === undefined || !Number.isFinite(totalTokens)) {
    return null;
  }
  if (!Number.isFinite(requests) || requests <= 0) return null;
  return totalTokens / requests;
}

/**
 * Denominator hint for the average card (card 003 F9): "on N requests".
 *
 * English, matching the sibling KPI hint copy. `null` when the denominator is
 * absent/zero, so the caller hides the subline instead of showing a fake count.
 */
export function averageTokensRequestHint(requests: number | null | undefined): string | null {
  if (requests === null || requests === undefined || !Number.isFinite(requests) || requests <= 0) {
    return null;
  }
  const count = Math.round(requests);
  return `on ${formatCount(count)} ${count === 1 ? "request" : "requests"}`;
}

/** One ranked model with its share of all model-attributed requests. */
export interface DominantModel {
  readonly modelId: string;
  readonly requestCount: number;
  /** `requestCount / totalRequests`, in [0, 1]. */
  readonly share: number;
}

/** Leader plus the runner-up, or `null` when no model recorded requests. */
export interface DominantModelSummary {
  readonly top: DominantModel;
  /** Second-ranked model, or `null` when only one model recorded requests. */
  readonly runnerUp: DominantModel | null;
  readonly totalRequests: number;
}

/**
 * Rank models by `requestCount` descending, tie-broken lexicographically on
 * `modelId` (code-unit order, deterministic across locales). Models with no
 * recorded requests are ignored, so a zero count never becomes a leader or a
 * runner-up. Returns `null` when the total is zero.
 */
export function summarizeDominantModel(
  models: readonly ModelUsage[],
): DominantModelSummary | null {
  const ranked = models
    .filter((model) => Number.isFinite(model.requestCount) && model.requestCount > 0)
    .slice()
    .sort((left, right) => {
      if (right.requestCount !== left.requestCount) {
        return right.requestCount - left.requestCount;
      }
      if (left.modelId < right.modelId) return -1;
      if (left.modelId > right.modelId) return 1;
      return 0;
    });

  const totalRequests = ranked.reduce((sum, model) => sum + model.requestCount, 0);
  const leader = ranked[0];
  if (leader === undefined || totalRequests <= 0) return null;

  const toEntry = (model: ModelUsage): DominantModel => ({
    modelId: model.modelId,
    requestCount: model.requestCount,
    share: model.requestCount / totalRequests,
  });
  const runner = ranked[1];
  return {
    top: toEntry(leader),
    runnerUp: runner === undefined ? null : toEntry(runner),
    totalRequests,
  };
}

/** True when the runner-up is within 10 percentage points of the leader. */
export function isRunnerUpClose(topShare: number, runnerUpShare: number): boolean {
  return topShare - runnerUpShare <= 0.1 + Number.EPSILON;
}
