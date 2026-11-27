/**
 * Local mirror of the HTTP JSON contracts (DR-13).
 *
 * `src/web` may not import `src/core` or `src/adapter` source, so this file
 * restates the payload shapes that the server serializes. It mirrors, field for
 * field:
 *
 * - `src/core/types.ts` → `RedactedSession`, `RedactedRequest`, `TokenUsage`,
 *   `RequestTiming`, `TokenTotals`, `TimingDistribution`, `ModelTiming`,
 *   `ModelUsage`, `DailyRequestCount`, `TopSession`, `AggregateMetrics`,
 *   `SessionMetrics`, and the diagnostic record from `src/adapter/types.ts`.
 * - `src/core/recommendations.ts`/`guardrails.ts` → `RecommendationRow`,
 *   `GuardrailThresholds`, `GuardrailBudget`, `GuardrailState`, `GuardrailRow`.
 * - `src/server/routes.ts` → the list/detail/groups/digest/recommendations/
 *   guardrails/rescan/export/login/health envelopes.
 *
 * Any change to those core shapes must be mirrored here in the same change.
 * This module carries types only; it performs no I/O and imports nothing.
 */

/** Structural diagnostic codes emitted by the adapter (mirrors `AdapterDiagnosticCode`). */
export type CoreDiagnosticCode =
  | "oversized-file"
  | "read-timeout"
  | "file-read-error"
  | "file-stat-error"
  | "directory-read-error"
  | "json-parse-error"
  | "snapshot-invalid-shape"
  | "unexpected-schema-version"
  | "missing-session-field"
  | "invalid-request-entry"
  | "missing-request-field"
  | "jsonl-malformed-line"
  | "jsonl-invalid-line"
  | "jsonl-unknown-kind"
  | "jsonl-read-error"
  | "oplog-patch-unapplied"
  | "sqlite-open-error"
  | "sqlite-query-error"
  | "provider-filtered"
  | "project-workspace-invalid"
  | "project-state-invalid"
  | "session-state-read-error"
  | "session-state-event-malformed"
  | "orphan-usage"
  | "unresolved-child-session"
  | "parent-cycle"
  | "store-session-deduped";

/** Redacted, structural diagnostic (never carries storage string content). */
export interface CoreDiagnostic {
  code: CoreDiagnosticCode;
  /** POSIX-style path relative to the scan root. */
  file: string;
  message: string;
  /** 1-based line number for `.jsonl` diagnostics. */
  line?: number;
}

/**
 * One masked, aggregated scan-diagnostic bucket (`GET /api/metrics`).
 * Mirrors `ScanDiagnosticSummary` in `src/core/types.ts`.
 */
export interface ScanDiagnosticSummary {
  code: CoreDiagnosticCode;
  count: number;
  /** Masked file reference (`location <hash>`); never a raw path. */
  file: string;
}

/** Timing anchors for one request, in milliseconds. */
export interface RequestTiming {
  firstProgressMs: number | null;
  totalElapsedMs: number | null;
}

/** Token counters for one request; `null` means the storage class reported none. */
export interface TokenUsage {
  promptTokens: number | null;
  outputTokens: number | null;
  totalTokens: number | null;
  cachedTokens: number | null;
  reasoningTokens: number | null;
}

/** Outbound session with every free-form string already redacted. */
export interface RedactedSession {
  id: string;
  workspaceHash: string;
  /** Verbatim project folder path (redaction posture ON) or a placeholder/null. */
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
  /** Sum of per-request token totals; `null` when no request has usage. */
  tokenTotal: number | null;
  parentId: string | null;
  childIds: string[];
  diagnostics: CoreDiagnostic[];
}

/** Outbound request; chat bodies are intentionally absent. */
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

/** Timing distribution (nearest-rank p90). */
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

/** Aggregate dashboard metrics (`GET /api/metrics`). */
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
}

/**
 * Aggregate dashboard response (`GET /api/metrics`): `AggregateMetrics` plus
 * the masked scan-diagnostic summary that rides the same route.
 */
export interface MetricsResponse extends AggregateMetrics {
  scanDiagnostics: ScanDiagnosticSummary[];
}

/**
 * Query for `GET /api/metrics` (card 003 Phase 2 global filters).
 *
 * Mirrors the Phase 1 server contract: `from`/`to` are inclusive ISO-8601
 * bounds (a pure date means the whole UTC day; a date-time keeps its instant and
 * a missing offset is read as UTC), and `project` is a union of exact group keys
 * serialised as repeated `project=` params — never a comma list, because a
 * Windows path may contain a comma.
 */
export interface MetricsQuery {
  /** Inclusive lower bound; omit for no lower bound. */
  from?: string;
  /** Inclusive upper bound; omit for no upper bound. */
  to?: string;
  /** Exact project group keys (path, or `(no project)`); empty means no filter. */
  project?: string[];
}

/** Per-session metrics (`GET /api/sessions/:id` → `metrics`). */
export interface SessionMetrics {
  sessionId: string;
  requestCount: number;
  modelIds: string[];
  hasTokenUsage: boolean;
  usage: TokenTotals | null;
  /** Sum of per-request token totals; mirrors `RedactedSession.tokenTotal`. */
  tokenTotal: number | null;
  timing: ModelTiming;
  models: ModelUsage[];
  daily: DailyRequestCount[];
  activeDays: number;
  firstRequestAt: number | null;
  lastRequestAt: number | null;
}

/** `GET /api/sessions?page&pageSize&sort&direction&project` envelope. */
export interface SessionsPage {
  sessions: RedactedSession[];
  total: number;
  page: number;
  pageSize: number;
}

/** Sort keys accepted by `GET /api/sessions` (`?sort=`). */
export type SessionSort =
  | "lastActivityAt"
  | "createdAt"
  | "requestCount"
  | "title"
  | "tokens"
  | "model";

/** Sort direction accepted by `GET /api/sessions` (`?direction=`). */
export type SortDirection = "asc" | "desc";

/**
 * Error codes `GET /api/metrics` emits for a rejected filter (HTTP 400).
 *
 * Mirrors the `error` union of `MetricsFilterResult` in
 * `src/server/routes.ts`. Kept as a hand-written mirror like the core shapes
 * above (DR-13); `web-overview.test.ts` pins this union against the server
 * source, and the `Record<MetricsFilterErrorCode, …>` map in `overview.ts` makes
 * TypeScript reject a missing or extra key.
 */
export type MetricsFilterErrorCode = "invalid_from" | "invalid_to" | "invalid_from_to";

/** One project group from `GET /api/groups`. */
export interface GroupSummary {
  /** Case-folded group key (`projectGroupKey`), or `(no project)`. */
  key: string;
  /** First-seen display spelling of the project path, `null` for no project. */
  projectPath: string | null;
  sessionCount: number;
  firstActivityAt: number | null;
  lastActivityAt: number | null;
  sessionIds: string[];
}

/** Recommendation row (`GET /api/sessions/:id/recommendations`). */
export interface RecommendationRow {
  kind: "fact" | "hypothesis";
  label: string;
  detail: string;
  evidence: string;
}

/** Advisor budgets evaluated by `GET /api/sessions/:id/guardrails`. */
export interface GuardrailThresholds {
  tokensTotal: number;
  elapsedMinutes: number;
  requestCount: number;
  waitP90: number;
}

/** Budget keys accepted as `?gr.<key>=`. */
export type GuardrailBudget = keyof GuardrailThresholds;

/** Guardrail evaluation state. */
export type GuardrailState = "ok" | "warn" | "exceeded";

/** One evaluated budget. */
export interface GuardrailRow {
  budget: GuardrailBudget;
  value: number | null;
  state: GuardrailState;
  detail: string;
}

/** `GET /api/sessions/:id` envelope. */
export interface SessionDetail {
  session: RedactedSession;
  requests: RedactedRequest[];
  metrics: SessionMetrics | null;
  /** Redacted parent summary, `null` when the session has no resolved parent. */
  parent: RedactedSession | null;
  /** Redacted summaries for child ids that resolve to scanned sessions. */
  children: RedactedSession[];
  /** Child ids that resolve to no scanned session (kept verbatim). */
  unresolvedChildIds: string[];
  unresolvedChildCount: number;
}

/** `GET /api/sessions/:id/digest` response; `prompt` is `?prompt=1` only. */
export interface DigestResponse {
  sessionId: string;
  digest: string;
  prompt: string | null;
}

/** `GET /api/sessions/:id/recommendations` response. */
export interface RecommendationsResponse {
  sessionId: string;
  recommendations: RecommendationRow[];
}

/** `GET /api/sessions/:id/guardrails` response. */
export interface GuardrailsResponse {
  sessionId: string;
  thresholds: GuardrailThresholds;
  guardrails: GuardrailRow[];
}

/** `POST /api/rescan` response body. */
export interface RescanResponse {
  ok: boolean;
  sessions: number;
  generatedAt: string;
}

/** Export formats understood by `POST /api/export`. */
export type ExportFormat = "html" | "markdown" | "json";

/** Export scopes understood by `POST /api/export`. */
export type ExportScope = "all" | "session";

/** `POST /api/export` request body. */
export interface ExportRequest {
  format: ExportFormat;
  scope?: ExportScope;
  sessionId?: string;
}

/** `POST /api/export` response body; `body` is the rendered document. */
export interface ExportResponse {
  filename: string;
  contentType: string;
  body: string;
}

/** `GET /api/health` response body (used as the boot auth probe). */
export interface HealthResponse {
  ok: boolean;
  sessions: number;
}

/** `POST /login` success body; the session cookie is set by the server. */
export interface LoginResponse {
  ok: boolean;
}
