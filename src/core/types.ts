/**
 * Normalized domain models for the core pipeline.
 *
 * Raw storage records (`src/adapter`) are normalized here, but any string that
 * carries user-authored content stays branded as `Redactable`. Values of that
 * type are internal to `src/core`; every outbound shape (API payload or export)
 * is produced by `redact.ts` (DR-2, DR-3).
 *
 * Display amendment (card 009 Phase 3, owner-approved 2026-12-02,
 * `docs/content-display-policy.md`): the v1 statement "No chat message bodies
 * are retained at all" is SUPERSEDED FOR DISPLAY ONLY. `Request.content` now
 * retains the user's own prompt, response entries (including sub-agent turns),
 * tool-call rounds and any reasoning text actually persisted; `redact.ts`
 * emits that content VERBATIM for the same-user, local, loopback+authenticated
 * view (DR-3's single gate is unchanged — content adds volume through it, it
 * does not widen it). Everything else keeps its posture: identifiers, titles,
 * locations and usernames are still hashed/verbatim exactly as before, and
 * DR-2's absolute log prohibition holds — content never enters a log, an error
 * message, a stack trace, a diagnostic or a URL value.
 */

import type {
  AdapterDiagnostic,
  AdapterStats,
  RawResponseEntry,
  RawToolCallRound,
} from "../adapter/types.ts";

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

/**
 * Deep re-tag of every general `string` in an adapter-verified carrier as
 * `Redactable` content (card 009 Phase 3).
 *
 * Literal discriminants (`kind: "thinking"`, `"toolInvocationSerialized"`, …)
 * are preserved so the mapped union stays a discriminated union. Branding is
 * compile-time only — the runtime value is the adapter row verbatim, so
 * normalization stays lossless.
 */
export type ContentString<T> = T extends string
  ? string extends T
    ? Redactable
    : T
  : T extends readonly (infer U)[]
    ? Array<ContentString<U>>
    : T extends object
      ? { [K in keyof T]: ContentString<T[K]> }
      : T;

/**
 * Deep plain-string mirror of a branded content type: the SAME structure with
 * every `Redactable` replaced by `string`, used for the outbound shape.
 */
export type PlainContent<T> = T extends Redactable
  ? string
  : T extends readonly (infer U)[]
    ? Array<PlainContent<U>>
    : T extends object
      ? { [K in keyof T]: PlainContent<T[K]> }
      : T;

/**
 * Re-tag an adapter carrier as internal content. The content analogue of
 * {@link asRedactable} and the only place content branding is applied.
 */
export function asRequestContent<T>(value: T): ContentString<T> {
  return value as ContentString<T>;
}

/**
 * One ordered `message.parts[]` summary. `kind` keeps the raw verified kind
 * (`text`, `dynamic`, `subcommand`, `agent`, `slash`); `text` is absent for
 * kinds that carry no body.
 */
export interface RequestContentPart {
  kind: string | null;
  text: Redactable | null;
}

/**
 * One retained `response[]` entry, restricted to the Phase 0-verified carriers
 * (`docs/content-display-policy.md` § 2.2).
 *
 * The shape mirrors the adapter's `RawResponseEntry` field-for-field: core does
 * NOT rename or re-alias the adapter Phase 2 contract, it only re-brands every
 * string as `Redactable`. The one naming note is that the plan's content field
 * is `responseEntries` (below), while the adapter calls the array `response`;
 * the element shape keeps the adapter name.
 */
export type RequestContentEntry = ContentString<RawResponseEntry>;

/**
 * One retained `result.metadata.toolCallRounds[]` element, Phase 0-verified
 * shape (`docs/content-display-policy.md` § 2.3). As with
 * {@link RequestContentEntry}, the adapter's `RawToolCallRound` remains the
 * source of truth and core only re-brands its strings.
 */
export type RequestContentRound = ContentString<RawToolCallRound>;

/**
 * One ordered step of a virtual turn request (card 015 Phase 2).
 *
 * Built ONLY from the adapter's probe-verified `events.jsonl` carriers; the
 * values are the storage strings verbatim (re-branded as `Redactable`), so the
 * display amendment's content posture covers them. `id` is the structural
 * `events.jsonl.id` handle (an identifier, never user text), and every other
 * string is content. A step never carries usage: the turn's metrics are a SUM
 * over its usage rows, so a step can never be presented as usage-attributed.
 */
export interface RequestContentStep {
  /** `events.jsonl.id` of the contributing event, when the line carried one. */
  id: string | null;
  /** Derived from the event type only (never from content). */
  role: "user" | "assistant" | "tool";
  /** Envelope timestamp (epoch ms), when the event carried a parseable one. */
  timestamp: number | null;
  /** Prompt / assistant body / tool outcome text. */
  text: Redactable | null;
  /** `assistant.message.reasoningText`, when present. */
  reasoningText: Redactable | null;
  /** `toolName` for a `tool` step. */
  toolName: Redactable | null;
  /** `arguments` serialized as JSON (retention-only unknown shape). */
  toolArguments: Redactable | null;
  /** `tool.execution_complete.success`; `null` before the completion. */
  toolSuccess: boolean | null;
}

/**
 * Per-model token usage inside one virtual turn (card 015 fix P1-2).
 *
 * A J1 turn group can span several models; collapsing it to the first
 * `modelId` would misattribute tokens. The vector keeps the SUM per model so
 * `computeModelUsage` can preserve the breakdown while the request stays one
 * turn. Numeric only (never content), so it passes the DR-3 gate unchanged.
 */
export interface RequestModelUsage {
  modelId: string;
  usage: TokenUsage;
}

/**
 * Chat content retained for the same-user local display (card 009 Phase 3).
 *
 * Lossless by design: this model does not truncate or cap. Server-side preview
 * and paging constants (`CONTENT_PREVIEW_CHARS`, `CONTENT_PAGE_CHARS`) are a
 * Phase 4 concern (`docs/content-display-policy.md` § 6).
 */
export interface RequestContent {
  /** `message.text`, else the joined `parts[].text` (policy § 2.1). */
  promptText: Redactable | null;
  /** Ordered `message.parts[]` summaries (policy § 2.1). */
  promptParts: RequestContentPart[];
  /** `response[]` entries, including the `fromSubAgent` marker (§ 2.2). */
  responseEntries: RequestContentEntry[];
  /** Tool-call rounds (§ 2.3). */
  toolCallRounds: RequestContentRound[];
  /** Reasoning bodies from the two verified carriers, in source order (§ 2.5). */
  reasoningText: Redactable[];
  /**
   * Virtual turn steps (card 015 Phase 2), in source order. Present ONLY on a
   * request built from `events.jsonl`; absent for carrier-based requests and
   * for a turn whose usage rows matched no event within the 1 s window.
   */
  steps?: RequestContentStep[];
  /**
   * How many `assistant_usage_events` rows this request's metrics aggregate
   * (card 015 Phase 2). The numbers are a SUM, so this is the honesty label for
   * the aggregate; it counts every row of the turn, including a metric-only row.
   */
  usageRows?: number;
}

/** Plain-string mirror of {@link RequestContent}: the outbound content shape. */
export type RedactedRequestContent = PlainContent<RequestContent>;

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

/** A normalized request. Content is retained for local display (card 009). */
export interface Request {
  id: string;
  sessionId: string;
  timestamp: number | null;
  modelId: string;
  timing: RequestTiming;
  waitMs: number | null;
  usage: TokenUsage | null;
  vote: number | null;
  /**
   * Per-model token SUM when this request aggregates usage rows from more than
   * one model (card 015 P1-2). Absent means "use `modelId` + `usage`".
   */
  usageByModel?: RequestModelUsage[];
  /**
   * Retained chat content, or `null` when no carrier row carried any. Internal:
   * the outbound shape is `RedactedRequest.content`, produced by `redact.ts`.
   */
  content: RequestContent | null;
}

/**
 * Structural counters for the card-015 Phase 2 virtual-turn pass.
 *
 * Count-only by construction (DR-2): no step text, no arguments, no ids. It is
 * internal to `src/core` (never exported directly), so an honest aggregate can
 * be asserted without widening any outbound payload.
 */
export interface VirtualTurnStats {
  /** Sessions whose per-usage-row requests were replaced by turn requests. */
  sessions: number;
  /** Virtual turn requests emitted. */
  turns: number;
  /** `assistant_usage_events` rows aggregated into those turns. */
  usageRows: number;
  /** Rows with at least one event timestamp inside the J3 1 s window. */
  attachedRows: number;
  /** Rows with no event inside the window: metrics-only, never step-attributed. */
  metricOnlyRows: number;
  /** Content-bearing event turns with no turn group inside the window. */
  unattachedEventTurns: number;
  /** Sessions kept on today's per-usage-row requests (no content / guard). */
  fallbackSessions: number;
}

/** Output of `normalizeScan`; raw-only and never exported directly. */
export interface NormalizedScan {
  sessions: Session[];
  requests: Request[];
  diagnostics: CoreDiagnostic[];
  stats: AdapterStats;
  /**
   * Virtual-turn pass counters (card 015 Phase 2). Absent when the pass did not
   * run at all (no `sessionState` / no store usage rows).
   */
  virtualTurns?: VirtualTurnStats;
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

/**
 * Outbound request shape. Numeric metrics are passthrough; content is emitted
 * VERBATIM by `redactRequest` for the same-user display posture.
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
  /**
   * Per-model token SUM for a request that aggregated several models (card 015
   * P1-2). Numeric passthrough through the same DR-3 gate; absent means the
   * request has a single `modelId`.
   */
  usageByModel?: RequestModelUsage[];
  /**
   * Plain-string content mirror (`docs/content-display-policy.md` § 2). The
   * server applies preview/paging caps (Phase 4); core stays lossless.
   */
  content: RedactedRequestContent | null;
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
