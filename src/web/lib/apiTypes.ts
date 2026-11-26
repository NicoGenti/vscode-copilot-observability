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
 * - `src/server/routes.ts` → the list/detail/export/login/health envelopes.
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
  | "jsonl-read-error";

/** Redacted, structural diagnostic (never carries storage string content). */
export interface CoreDiagnostic {
  code: CoreDiagnosticCode;
  /** POSIX-style path relative to the scan root. */
  file: string;
  message: string;
  /** 1-based line number for `.jsonl` diagnostics. */
  line?: number;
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
  title: string;
  createdAt: number | null;
  lastActivityAt: number | null;
  initialLocation: string | null;
  requesterUsername: string | null;
  responderUsername: string | null;
  requestCount: number;
  modelIds: string[];
  hasTokenUsage: boolean;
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

/** Per-session metrics (`GET /api/sessions/:id` → `metrics`). */
export interface SessionMetrics {
  sessionId: string;
  requestCount: number;
  modelIds: string[];
  hasTokenUsage: boolean;
  usage: TokenTotals | null;
  timing: ModelTiming;
  models: ModelUsage[];
  daily: DailyRequestCount[];
  activeDays: number;
  firstRequestAt: number | null;
  lastRequestAt: number | null;
}

/** `GET /api/sessions?page&pageSize` envelope. */
export interface SessionsPage {
  sessions: RedactedSession[];
  total: number;
  page: number;
  pageSize: number;
}

/** `GET /api/sessions/:id` envelope. */
export interface SessionDetail {
  session: RedactedSession;
  requests: RedactedRequest[];
  metrics: SessionMetrics | null;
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
