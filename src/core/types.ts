/**
 * Normalized domain models for the core pipeline.
 *
 * Raw storage records (`src/adapter`) are normalized here, but any string that
 * carries user-authored content stays branded as `Redactable`. Values of that
 * type are internal to `src/core`; every outbound shape (API payload or export)
 * is produced by `redact.ts` (DR-2, DR-3).
 *
 * No chat message bodies are retained at all: normalization deliberately drops
 * `message`/`response` so there is nothing to leak downstream.
 */

import type { AdapterDiagnostic, AdapterStats } from "../adapter/types.ts";

/**
 * Current shape version for every exported payload.
 *
 * v2 (review fix round): additive `scanDiagnostics` array on the view payload,
 * so store-level/link-level scan notices reach the UI and exports.
 */
export const CORE_FORMAT_VERSION = 2 as const;

/**
 * Free-form string carrying user content (session title, username, storage
 * location, ...). It is intentionally branded so a plain string cannot be
 * assigned to it by accident.
 */
export type Redactable = string & { readonly __redactable: unique symbol };

/** Internal helper: re-tag a raw storage string as redactable content. */
export function asRedactable(value: string): Redactable {
  return value as Redactable;
}

/** Adapter diagnostics survive normalization unchanged inside sessions. */
export type CoreDiagnostic = AdapterDiagnostic;

/** Timing anchors captured for one request, in milliseconds. */
export interface RequestTiming {
  firstProgressMs: number | null;
  totalElapsedMs: number | null;
}

/**
 * Token counters for one request. `null` means the storage class that carried
 * the request did not report that counter (Class A snapshots carry none).
 */
export interface TokenUsage {
  promptTokens: number | null;
  outputTokens: number | null;
  totalTokens: number | null;
  cachedTokens: number | null;
  reasoningTokens: number | null;
}

/** A normalized session. `title`/locations/usernames remain redactable. */
export interface Session {
  id: string;
  workspaceHash: string;
  /**
   * Resolved project folder path. It is a configurable redaction kind: emitted
   * verbatim only when the server enables `showProjectPaths`, hashed otherwise.
   */
  projectPath: string | null;
  title: Redactable | null;
  createdAt: number | null;
  lastActivityAt: number | null;
  initialLocation: Redactable | null;
  requesterUsername: Redactable | null;
  responderUsername: Redactable | null;
  requestCount: number;
  modelIds: string[];
  hasTokenUsage: boolean;
  /** Sum of per-request token totals; `null` only when no request has usage. */
  tokenTotal: number | null;
  /**
   * Origin store this session was read from (card 004 Phase 1), or `null` for a
   * legacy/untagged path (DR-11 tolerance). Canonical values are the adapter's
   * `STORE_KEYS`; untagged sessions are counted under no store and are excluded
   * whenever a store filter is active.
   */
  originStore: string | null;
  parentId: string | null;
  childIds: string[];
  diagnostics: CoreDiagnostic[];
}

/** A normalized request. Chat bodies are intentionally absent. */
export interface Request {
  id: string;
  sessionId: string;
  timestamp: number | null;
  modelId: string;
  timing: RequestTiming;
  waitMs: number | null;
  usage: TokenUsage | null;
  vote: number | null;
}

/** Output of `normalizeScan`; raw-only and never exported directly. */
export interface NormalizedScan {
  sessions: Session[];
  requests: Request[];
  diagnostics: CoreDiagnostic[];
  stats: AdapterStats;
}

/** Outbound session shape: every free-form string is already a placeholder. */
export interface RedactedSession {
  id: string;
  workspaceHash: string;
  /** Verbatim when `showProjectPaths` is enabled; a `location` placeholder otherwise. */
  projectPath: string | null;
  title: string;
  createdAt: number | null;
  lastActivityAt: number | null;
  initialLocation: string | null;
  requesterUsername: string | null;
  responderUsername: string | null;
  requestCount: number;
  modelIds: string[];
  hasTokenUsage: boolean;
  tokenTotal: number | null;
  /** Origin store key, or `null` when the session could not be tagged (DR-11). */
  originStore: string | null;
  parentId: string | null;
  childIds: string[];
  diagnostics: CoreDiagnostic[];
}

/** Outbound request shape. Numeric metrics are passthrough. */
export interface RedactedRequest {
  id: string;
  sessionId: string;
  timestamp: number | null;
  modelId: string;
  timing: RequestTiming;
  waitMs: number | null;
  usage: TokenUsage | null;
  vote: number | null;
}

/** Numeric token sums for a group of requests. */
export interface TokenTotals {
  promptTokens: number;
  outputTokens: number;
  totalTokens: number;
  cachedTokens: number;
  reasoningTokens: number;
}

/**
 * Timing distribution.
 * `p90Ms` uses nearest-rank on the ascending sample (`ceil(0.9 * n)`), so it is
 * well defined for any sample count including fewer than ten values.
 */
export interface TimingDistribution {
  count: number;
  medianMs: number | null;
  p90Ms: number | null;
}

/** Distribution pair used per model, globally and per session. */
export interface ModelTiming {
  totalElapsed: TimingDistribution;
  waitMs: TimingDistribution;
}

/** Per-model aggregate metrics. */
export interface ModelUsage {
  modelId: string;
  requestCount: number;
  requestsWithUsage: number;
  tokenUsage: TokenTotals | null;
  timing: ModelTiming;
}

/** One UTC day bucket. */
export interface DailyRequestCount {
  date: string;
  requests: number;
}

/** A session ranked by request count. */
export interface TopSession {
  sessionId: string;
  requestCount: number;
}

/**
 * Optional pre-aggregation filter for `computeMetrics`.
 *
 * `fromMs`/`toMs` are inclusive epoch-ms bounds; an absent bound is open.
 * `projectKeys` holds case-folded project group keys using the same fold as the
 * server's `projectGroupKey`, including the synthetic `(no project)` key. An
 * absent or empty set means "no project filter".
 */
export interface MetricsFilter {
  fromMs?: number;
  toMs?: number;
  projectKeys?: ReadonlySet<string>;
}

/** Aggregate dashboard metrics. All values are numeric or structural. */
export interface AggregateMetrics {
  totals: {
    sessions: number;
    requests: number;
    activeDays: number;
  };
  daily: DailyRequestCount[];
  models: ModelUsage[];
  timing: ModelTiming;
  topSessions: TopSession[];
  /**
   * Bounded per-session token series (card 004 Phase 1), derived from the SAME
   * filtered session+request sets as every other aggregate. Sorted ascending by
   * `startedAt` (see {@link SessionTokenSeriesPoint}); capped at 200 entries.
   * Distinct from `topSessions`, which is request-count ranked and unbounded by
   * start time.
   */
  sessions: SessionTokenSeriesPoint[];
  /** `true` when more than 200 series entries existed before the cap. */
  sessionsTruncated: boolean;
  /** Number of series entries before the cap (i.e. the filtered session count). */
  sessionsTotal: number;
}

/**
 * One point of the bounded per-session token series on `/api/metrics`.
 *
 * `startedAt` is the session `createdAt` when known, otherwise the earliest
 * finite request timestamp in the filtered set, otherwise `null`. Rows with a
 * `null` start sort last (ascending) and are still emitted, so the series stays
 * one entry per filtered session. `tokenTotal` uses the existing per-request
 * total semantics (`totalTokens`, falling back to `promptTokens + outputTokens`)
 * and is `null` when no request in the filtered set carries usage — never an
 * invented zero.
 */
export interface SessionTokenSeriesPoint {
  sessionId: string;
  startedAt: number | null;
  tokenTotal: number | null;
  requestCount: number;
}

/** Per-session metrics for the trajectory view. */
export interface SessionMetrics {
  sessionId: string;
  requestCount: number;
  modelIds: string[];
  hasTokenUsage: boolean;
  usage: TokenTotals | null;
  /** Sum of per-request token totals; mirrors `Session.tokenTotal`. */
  tokenTotal: number | null;
  timing: ModelTiming;
  models: ModelUsage[];
  daily: DailyRequestCount[];
  activeDays: number;
  firstRequestAt: number | null;
  lastRequestAt: number | null;
}

/** Per-session token roll-up for list columns and chart series. */
export interface SessionTokenTotal {
  sessionId: string;
  requestCount: number;
  hasTokenUsage: boolean;
  tokenTotal: number | null;
}

/**
 * One aggregated, sanitized scan-diagnostic bucket for the outbound payload.
 *
 * Store-level and link-level notices (`sqlite-open-error`,
 * `unexpected-schema-version`, `provider-filtered`,
 * `session-state-read-error`, `unresolved-child-session`, `parent-cycle`, …)
 * must not be swallowed by normalization. `file` is already a masked reference
 * (a `location <hash>` placeholder), never a raw storage path (DR-2).
 */
export interface ScanDiagnosticSummary {
  code: CoreDiagnostic["code"];
  /** How many normalized diagnostics collapsed into this bucket. */
  count: number;
  /** Masked file reference; never a raw path. */
  file: string;
}

/**
 * The only shape exporters and the HTTP API receive. It is produced by
 * `buildViewData`, which applies redaction to the normalized scan first.
 */
export interface ExportPayload {
  formatVersion: typeof CORE_FORMAT_VERSION;
  generatedAt: string;
  sessions: RedactedSession[];
  requests: RedactedRequest[];
  metrics: AggregateMetrics;
  scanDiagnostics: ScanDiagnosticSummary[];
}

/** Options for `buildViewData`; the clock is injectable for deterministic tests. */
export interface BuildViewDataOptions {
  generatedAt?: string | Date;
  /**
   * Optional pre-aggregation filter for the `metrics` block. Redaction is
   * unaffected: the filter only narrows which normalized records are counted.
   */
  metricsFilter?: MetricsFilter;
  /**
   * Optional single origin-store scope (card 004 Phase 1). Sessions are narrowed
   * by `originStore` equality BEFORE redaction and metrics; requests are then
   * narrowed to the surviving session ids. It composes with `metricsFilter`
   * (time + project) as an additional, earlier narrowing step.
   *
   * An empty/absent value means no store filter. A value that matches no session
   * (including an unknown key) yields empty data with no error (F5 leniency);
   * `originStore === null` sessions are excluded whenever this is present.
   */
  storeFilter?: string;
}
