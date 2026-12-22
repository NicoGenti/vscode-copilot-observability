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
 *   `SessionMetrics`, `SessionTokenSeriesPoint`, and the diagnostic record from
 *   `src/adapter/types.ts`.
 * - `src/adapter/types.ts` → `StoreKey` (plus `StoresResponse` from the server).
 * - `src/core/recommendations.ts`/`guardrails.ts` → `RecommendationRow`,
 *   `GuardrailThresholds`, `GuardrailBudget`, `GuardrailState`, `GuardrailRow`.
 * - `src/server/routes.ts` → the list/detail/groups/digest/recommendations/
 *   guardrails/rescan/export/login/health envelopes, plus the card 009 chat
 *   content wire types (`ContentTextPreview`, `ContentPromptPartPreview`,
 *   `ContentResponseEntryPreview`, `ContentToolCallPreview`,
 *   `ContentRoundPreview`, `ContentPreview`, `ContentPart`,
 *   `RequestContentPage`, and the card 015 step wire types
 *   (`ContentStepPreview`, `ContentStepsPreview`, `ContentPreviewWithSteps`,
 *   `ContentPagingPart`, `RequestContentPageWithStep`)).
 *
 * Any change to those core shapes must be mirrored here in the same change.
 * The module is deliberately I/O-free and imports nothing; the one runtime
 * value below is the mirrored {@link STORE_LABELS} table (card 004 Phase 3),
 * which `src/web` needs to render an origin-store label without importing
 * `src/core`/`src/adapter` (DR-13).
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
  | "diagnostics-overflow"
  | "orphan-usage"
  | "unresolved-child-session"
  | "parent-cycle"
  | "store-session-deduped";

/**
 * Canonical origin-store key (card 004 Phase 1). Mirrors `StoreKey` in
 * `src/adapter/types.ts`; `test/server.test.ts` pins the union against the core
 * export so the two cannot drift.
 */
export type StoreKey =
  | "editor-chat"
  | "empty-window"
  | "copilot-chat-store"
  | "agent-host"
  | "copilot-cli";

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
  /** Agent-host metadata-title provenance (card 021); absent for other carriers. */
  titleSource?: "class-a" | "class-b" | "store" | "session-state" | "agent-host";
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
  /** Origin-store key, or `null` when the session could not be tagged (DR-11). */
  originStore: StoreKey | null;
  /** Classified session type + provenance (card 017 Phase 4). */
  sessionType?: string | null;
  sessionTypeSource?: "stored" | "derived" | null;
  parentId: string | null;
  childIds: string[];
  /** Distinct sorted structural agent ids (card 017 Phase 1). */
  agentIds?: string[];
  /** Summed request tool-call counters (card 017 Phase 2). */
  toolCallRoundCount?: number;
  toolCallCount?: number;
  toolInvocationCount?: number;
  /** Capped union of request tool ids + honesty markers (card 017 Phase 2). */
  toolIds?: string[];
  toolIdCount?: number;
  toolIdsTruncated?: boolean;
  /** Capped MCP server union + honesty markers + `mcpRequestCount` (card 017 Phase 3). */
  mcpServerIds?: string[];
  mcpServerCount?: number;
  mcpServerIdsTruncated?: boolean;
  mcpRequestCount?: number;
  /** Capped service-linkage union + honesty markers (card 017 Phase 5). */
  serviceSessionIds?: string[];
  serviceSessionIdCount?: number;
  serviceSessionIdsTruncated?: boolean;
  /** CLI subagent invocations (card 019 Phase 3), event order, capped at 64. */
  subagentInvocations?: RedactedSubagentInvocation[];
  subagentInvocationCount?: number;
  subagentInvocationsTruncated?: boolean;
  /** Native CLI input-context limit (card 019 Phase 3); absent when unreported. */
  contextTokenLimit?: number;
  /** CLI context split from the last session.shutdown snapshot (card 019 Phase 6). */
  contextSplit?: {
    systemTokens: number | null;
    conversationTokens: number | null;
    toolDefinitionsTokens: number | null;
  };
  /** Count of CLI session.compaction_complete events (card 019 Phase 6). */
  compactionCount?: number;
  diagnostics: CoreDiagnostic[];
}

/** Status of a CLI subagent invocation event (card 019 Phase 3). */
export type SubagentInvocationStatus = "started" | "completed" | "failed";

/** Outbound CLI subagent invocation row (card 019 Phase 3). */
export interface RedactedSubagentInvocation {
  id: string;
  name: string | null;
  displayName: string | null;
  status: SubagentInvocationStatus;
  totalTokens: number | null;
  totalToolCalls: number | null;
  durationMs: number | null;
  parentToolCallId: string | null;
  /** Structural agent id (card 022 P1), same rule as `RedactedRequest.agentId`; absent when unknown. */
  agentId?: string | null;
}

/** Finite-positive model limits mirrored from `selectedModel.metadata` (card 019). */
export interface ModelLimits {
  maxInputTokens?: number;
  maxOutputTokens?: number;
  maxContextWindowTokens?: number;
}

/**
 * Outbound request. Chat bodies are absent by default (the pre-card-009 shape);
 * `content` appears only on `GET /api/sessions/:id?content=1`.
 */
export interface RedactedRequest {
  id: string;
  sessionId: string;
  timestamp: number | null;
  modelId: string;
  timing: RequestTiming;
  waitMs: number | null;
  usage: TokenUsage | null;
  vote: number | null;
  /** Stored model limits (card 019 Phase 1), numeric passthrough; absent when unreported. */
  modelLimits?: ModelLimits;
  /** Structural agent id (card 017 Phase 1); `null` when absent. */
  agentId?: string | null;
  /** Structural tool-call surface (card 017 Phase 2): counts + id-safe tool ids only. */
  toolCallRoundCount?: number;
  toolCallCount?: number;
  toolInvocationCount?: number;
  /** First 64 sorted distinct tool ids; `toolIdCount` is the total distinct count. */
  toolIds?: string[];
  toolIdCount?: number;
  toolIdsTruncated?: boolean;
  /** MCP server surface (card 017 Phase 3): capped ids + honest counts. */
  mcpServerIds?: string[];
  mcpServerCount?: number;
  mcpServerIdsTruncated?: boolean;
  /** Service linkage key (card 017 Phase 5); `null` when absent/owner. */
  serviceSessionId?: string | null;
  /**
   * Bounded chat-content preview; present only when the detail request opted in.
   * Card 015: the served object is the card-009 preview plus the step list.
   */
  content?: ContentPreviewWithSteps | null;
}

/* --------------------------------------------------------- chat content (009) */

/**
 * Bounded preview of one text carrier. `text` is never longer than the server's
 * `CONTENT_PREVIEW_CHARS`; `totalChars` is the EXACT retained length so a
 * truncation is always visible (DR-11). Mirrors `ContentTextPreview` in
 * `src/server/routes.ts`.
 */
export interface ContentTextPreview {
  text: string;
  totalChars: number;
  truncated: boolean;
}

/** One prompt part; `text` is `null` for kinds without a body. */
export interface ContentPromptPartPreview {
  kind: string | null;
  text: ContentTextPreview | null;
}

/**
 * One response carrier preview. `kind` is `null` for a legacy kind-less entry,
 * `value` is `null` when the carrier holds no displayable string, and
 * `fromSubAgent` marks a sub-agent turn.
 */
export interface ContentResponseEntryPreview {
  index: number;
  kind: string | null;
  fromSubAgent: boolean;
  toolId: string | null;
  invocationMessage: ContentTextPreview | null;
  value: ContentTextPreview | null;
}

/** One tool call inside a round; `arguments` is the stored JSON string (inert). */
export interface ContentToolCallPreview {
  name: string | null;
  arguments: ContentTextPreview | null;
}

/**
 * One tool-call round preview. `toolCallCount` is the EXACT count before the
 * server cap; `toolCallsTruncated` is true only when the array was cut.
 */
export interface ContentRoundPreview {
  index: number;
  response: ContentTextPreview | null;
  thinking: ContentTextPreview | null;
  toolCalls: ContentToolCallPreview[];
  toolCallCount: number;
  toolCallsTruncated: boolean;
}

/**
 * Per-request content preview for `GET /api/sessions/:id?content=1`.
 *
 * The `…Count` fields are the EXACT counts before the server's per-view cap;
 * the matching `…Truncated` flags drive the `from N entries` label for prompt
 * parts, response entries and tool-call rounds alike. Reasoning text rides its two verified
 * carriers (`kind: "thinking"` entries and `round.thinking`). Absent values stay
 * `null` so the UI can render the em dash.
 */
export interface ContentPreview {
  promptText: ContentTextPreview | null;
  promptParts: ContentPromptPartPreview[];
  promptPartCount: number;
  promptPartsTruncated: boolean;
  responseEntries: ContentResponseEntryPreview[];
  responseEntryCount: number;
  responseEntriesTruncated: boolean;
  toolCallRounds: ContentRoundPreview[];
  toolCallRoundCount: number;
  toolCallRoundsTruncated: boolean;
}

/**
 * One bounded preview of a virtual-turn step (card 015). Mirrors
 * `ContentStepPreview` in `src/server/routes.ts`: `id`, `role` and
 * `toolSuccess` are structural, every text carrier is a bounded preview and
 * the exact source size stays visible through `totalChars`.
 */
export interface ContentStepPreview {
  id: string | null;
  role: "user" | "assistant" | "tool" | "system";
  timestamp: number | null;
  text: ContentTextPreview | null;
  reasoningText: ContentTextPreview | null;
  toolName: string | null;
  toolArguments: ContentTextPreview | null;
  toolSuccess: boolean | null;
}

/**
 * Card 015 additive steps preview. `stepCount` is the EXACT count before the
 * server cap and `usageRows` is the aggregate width the turn's metrics sum
 * over (the honesty label for the SUM, never a per-step attribution).
 */
export interface ContentStepsPreview {
  steps: ContentStepPreview[];
  stepCount: number;
  stepsTruncated: boolean;
  usageRows: number | null;
}

/** `?content=1` content shape: the card-009 preview plus the card-015 steps. */
export type ContentPreviewWithSteps = ContentPreview & ContentStepsPreview;

/** The parts accepted by the paged content sub-route. */
export type ContentPart = "prompt" | "response" | "invocation" | "round";

/**
 * One page of a single text carrier
 * (`GET /api/sessions/:id/requests/:requestId/content`).
 *
 * `offset`/`limit` are the APPLIED values after server clamping, `totalChars` is
 * exact, and `nextOffset` is the cursor for the next page (or `null` at the
 * end).
 */
export interface RequestContentPage {
  sessionId: string;
  requestId: string;
  part: ContentPart;
  index: number;
  offset: number;
  limit: number;
  text: string;
  totalChars: number;
  hasMore: boolean;
  nextOffset: number | null;
}

/**
 * The parts accepted by the paged content sub-route (card 015 adds `step`).
 * Mirrors `ContentPagingPart` in `src/server/routes.ts`; the card-009
 * `ContentPart` union above stays byte-identical.
 */
export type ContentPagingPart = ContentPart | "step";

/** One page of any carrier including a virtual-turn step (card 015). */
export type RequestContentPageWithStep = Omit<RequestContentPage, "part"> & {
  part: ContentPagingPart;
};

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

/**
 * One point of the bounded per-session token series (`GET /api/metrics`).
 * Mirrors `SessionTokenSeriesPoint` in `src/core/types.ts`.
 */
export interface SessionTokenSeriesPoint {
  sessionId: string;
  /** `createdAt`, else the earliest filtered request timestamp, else `null` (sorted last). */
  startedAt: number | null;
  tokenTotal: number | null;
  requestCount: number;
}

/**
 * Aggregate dashboard metrics (`GET /api/metrics`).
 *
 * The card 004 series fields are optional on this base shape so hand-built
 * fixtures keep compiling; `MetricsResponse` re-declares them as required
 * because the server always emits them.
 */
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
  /** Per-session token series, capped at 200, ascending by `startedAt`. */
  sessions?: SessionTokenSeriesPoint[];
  /** `true` when more than 200 series entries existed before the cap. */
  sessionsTruncated?: boolean;
  /** Number of series entries before the cap. */
  sessionsTotal?: number;
}

/**
 * Aggregate dashboard response (`GET /api/metrics`): `AggregateMetrics` plus
 * the masked scan-diagnostic summary that rides the same route.
 */
export interface MetricsResponse extends AggregateMetrics {
  scanDiagnostics: ScanDiagnosticSummary[];
  sessions: SessionTokenSeriesPoint[];
  sessionsTruncated: boolean;
  sessionsTotal: number;
}

/** One canonical store with its label and current-scan session count. */
export interface StoreSummary {
  key: StoreKey;
  label: string;
  sessionCount: number;
}

/** `GET /api/stores` response body (canonical order). */
export interface StoresResponse {
  stores: StoreSummary[];
}

/**
 * Human labels for the canonical store keys (card 004 Phase 3).
 *
 * Deliberate mirror of `STORE_LABELS` in `src/adapter/types.ts` (re-exported by
 * core): `src/web` may not import either module (DR-13). `test/server.test.ts`
 * pins the mirrored keys against the core union so the two cannot drift.
 */
export const STORE_LABELS: Readonly<Record<StoreKey, string>> = {
  "editor-chat": "Editor chat",
  "empty-window": "Empty window",
  "copilot-chat-store": "Copilot Chat db",
  "agent-host": "Agent Host db",
  "copilot-cli": "Copilot CLI",
};

/**
 * Label for an origin-store key, or `null` when the key is absent/unknown.
 * Tolerance matters for the trajectory header: an unrecognised key is omitted
 * instead of rendered as a bare slug (DR-11).
 */
export function storeLabel(key: string | null | undefined): string | null {
  if (key === null || key === undefined) return null;
  return Object.prototype.hasOwnProperty.call(STORE_LABELS, key)
    ? STORE_LABELS[key as StoreKey]
    : null;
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
  /** Single origin-store scope; absent/empty means all stores (card 004). */
  store?: string;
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
  /** Per-tool request counts (card 017 Phase 2), sorted by `toolId`; opt-in detail only. */
  toolUsage?: Array<{ toolId: string; requestCount: number }>;
  /** Per-MCP-server request counts (card 017 Phase 3), sorted by `serverId`; opt-in detail only. */
  mcpServerUsage?: Array<{ serverId: string; requestCount: number }>;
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

/** Content inclusion accepted by `POST /api/export` (card 009 Phase 6). */
export type ExportContent = "include" | "omit";

/** `POST /api/export` request body. */
export interface ExportRequest {
  format: ExportFormat;
  scope?: ExportScope;
  sessionId?: string;
  /**
   * `include` (server default) keeps retained chat content in the document;
   * `omit` strips it before the exporters run (docs/content-display-policy.md
   * § 4). The ExportBar checkbox defaults to checked.
   */
  content?: ExportContent;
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
