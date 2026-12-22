/**
 * Raw, schema-tolerant storage records for the VS Code Copilot chat files.
 *
 * These types mirror the on-disk shapes recorded by the structure-only probe.
 * Every field is optional on purpose (DR-11): a missing or drifted field yields
 * a typed partial record plus an adapter diagnostic, never a throw.
 *
 * No logic lives in this file.
 */

/**
 * Storage classes.
 *
 * - `class-a`: VS Code `.json` chat-session snapshots.
 * - `class-b`: VS Code `.jsonl` chat-session op-logs.
 * - `store`: a row synthesized from a read-only SQLite session store
 *   (`agent-host`, `copilot-chat`, `copilot-cli`), not a chat file on disk.
 */
export type StorageClass = "class-a" | "class-b" | "store";

/** Usage token details nested under `summaries[].usage.*`. */
export interface RawTokenUsageDetails {
  cached_tokens?: number;
  reasoning_tokens?: number;
}

/** Per-summary usage block carried only by Class B request metadata. */
export interface RawSummaryUsage {
  total_tokens?: number;
  prompt_tokens?: number;
  completion_tokens?: number;
  prompt_tokens_details?: RawTokenUsageDetails;
  completion_tokens_details?: RawTokenUsageDetails;
}

/** A single `result.metadata.summaries[]` entry. */
export interface RawRequestSummary {
  usage?: RawSummaryUsage;
}

/** Token details nested under `result.usage.promptTokenDetails`. */
export interface RawRequestUsageDetails {
  /** Only `cached_tokens` is read by core; other keys stay unmodelled (DR-11). */
  cached_tokens?: number;
}

/**
 * `result.usage` block carried by Class B `.jsonl` request results.
 *
 * Additive and optional: a missing or drifted block yields `undefined` and no
 * diagnostic (DR-11). `promptTokenDetails` is retained raw so an alternate
 * shape degrades to "no cached tokens".
 */
export interface RawRequestUsage {
  promptTokens?: number;
  completionTokens?: number;
  promptTokenDetails?: RawRequestUsageDetails;
}

/**
 * `result.timings` for a request.
 *
 * `waitMs`/`timeSpentWaiting` are tolerant fallbacks only: the structure-only
 * census (2026-11-26) found every real Class B request row carries the wait at
 * the request top level (`timeSpentWaiting`), never under `result.timings`.
 * They are still read so a future/alternate shape degrades gracefully (DR-11).
 */
export interface RawRequestTimings {
  firstProgress?: number;
  totalElapsed?: number;
  waitMs?: number;
  timeSpentWaiting?: number;
}

/**
 * `result.metadata.toolSpecificData` — child-link hint carried by some tool
 * responses (e.g. a spawned CLI session and its terminal tool session id).
 */
export interface RawToolSpecificData {
  sessionId?: string;
  terminalToolSessionId?: string;
}

/**
 * Text carried by a displayable carrier.
 *
 * Phase 0 verified exactly two variants on disk: a plain string, or an empty
 * array (`value: []` / `thinking.text: []`, used when the provider had no
 * text). A non-empty array was never observed. The empty array is retained
 * as-is (no string coercion); consumers treat it as "no text".
 */
export type RawTextCarrier = string | [];

/** Reasoning metadata observed on `kind: "thinking"` response entries. */
export interface RawReasoningMetadata {
  vscodeReasoningDone?: boolean;
  stopReason?: string;
}

/**
 * Legacy response entry: no `kind`, markdown-flavoured `value` string.
 *
 * The key set is the Phase 0 verdict (docs/content-display-policy.md § 2.2).
 * `baseUri`/`uris`/`supportAlertSyntax`/`isTrusted` inner shapes were not
 * verified, so they stay `unknown` and are never read; they are declared only
 * so retention of the full legacy key set is visible.
 */
export interface RawLegacyResponseEntry {
  kind?: undefined;
  value?: string;
  supportThemeIcons?: boolean;
  supportHtml?: boolean;
  baseUri?: unknown;
  uris?: unknown;
  supportAlertSyntax?: unknown;
  isTrusted?: unknown;
}

/**
 * `kind: "thinking"` response entry — reasoning TEXT carrier #1 (the other is
 * {@link RawRoundThinking.text}). Nothing else carries reasoning text.
 */
export interface RawReasoningResponseEntry {
  kind: "thinking";
  id?: string;
  /** Reasoning text; `[]` is the verified "no text" marker. */
  value?: RawTextCarrier;
  metadata?: RawReasoningMetadata;
  generatedTitle?: string;
}

/**
 * `kind: "toolInvocationSerialized"` response entry.
 *
 * `fromSubAgent` is Class A only (Phase 0): it never appears on Class B
 * entries nor on any other carrier, so it is declared here and nowhere else.
 */
export interface RawToolInvocationResponseEntry {
  kind: "toolInvocationSerialized";
  toolCallId?: string;
  toolId?: string;
  /** Sub-agent turn marker, verified on this carrier in Class A only. */
  fromSubAgent?: boolean;
  invocationMessage?: string;
  generatedTitle?: string;
  presentation?: string;
  isComplete?: boolean;
  isConfirmed?: unknown;
  source?: unknown;
  pastTenseMessage?: unknown;
  resultDetails?: unknown;
  toolSpecificData?: unknown;
}

/**
 * Every remaining Phase 0-verified typed carrier (technical rows, never prose).
 *
 * The verified kind set is recorded in docs/content-display-policy.md § 2.2.
 * Payload keys beyond `value`/`id` are retained verbatim by the wholesale
 * extraction but are intentionally not modelled here. The `elicitation(Serialized)`
 * pair from the verdict is deliberately not narrowed: the verdict recorded the
 * pair without pinning a literal kind spelling, and such entries are still
 * retained at runtime (DR-11).
 */
export type RawTechnicalResponseEntryKind =
  | "textEditGroup"
  | "codeblockUri"
  | "inlineReference"
  | "prepareToolInvocation"
  | "mcpServersStarting"
  | "undoStop"
  | "progressTaskSerialized"
  | "progressMessage"
  | "confirmation"
  | "warning"
  | "autoModeResolution"
  | "disabledClaudeHooks";

/** One verified technical carrier; `value` is `string` or the empty array. */
export interface RawTechnicalResponseEntry {
  kind: RawTechnicalResponseEntryKind;
  id?: string;
  value?: RawTextCarrier;
  /**
   * `mcpServersStarting` server ids (card 017 Phase 3). Entries are retained
   * wholesale, so at runtime this may be any shape; core reads a string array
   * only and skips anything else (DR-11).
   */
  didStartServerIds?: string[];
}

/** One `response[]` entry, one of the Phase 0-verified carriers. */
export type RawResponseEntry =
  | RawLegacyResponseEntry
  | RawReasoningResponseEntry
  | RawToolInvocationResponseEntry
  | RawTechnicalResponseEntry;

/** One `toolCalls[]` element of a tool-call round. */
export interface RawToolCall {
  name?: string;
  /**
   * JSON-encoded arguments string exactly as stored. Decoding belongs to the
   * display layer; the adapter never parses or re-encodes it here.
   */
  arguments?: string;
  id?: string;
}

/**
 * Round-level reasoning block — reasoning TEXT carrier #2 via `text`.
 *
 * `encrypted` is an opaque provider blob (66 occurrences on disk) that is
 * never displayable and never decoded; it is retained only so retention is
 * lossless (docs/content-display-policy.md § 2.3).
 */
export interface RawRoundThinking {
  id?: string;
  /** Reasoning text; `[]` is the verified "no text" marker. */
  text?: RawTextCarrier;
  encrypted?: string;
  tokens?: number;
}

/**
 * Fields Phase 0 verified on every `toolCallRounds[]` element.
 *
 * All optional on purpose (DR-11): a drifted element yields a typed partial,
 * never a throw. `id`/`response`/`toolCalls`/`toolInputRetry` were present on
 * every real round; the remaining fields appeared per storage class.
 */
export interface RawToolCallRoundBase {
  id?: string;
  response?: string;
  toolCalls?: RawToolCall[];
  toolInputRetry?: number;
  thinking?: RawRoundThinking;
  /** Retained but display-neutral; the display decision lands in later phases. */
  statefulMarker?: string;
}

/** Class A tool-call round; `summary` was verified on Class A only. */
export interface RawToolCallRoundClassA extends RawToolCallRoundBase {
  summary?: string;
}

/** Class B tool-call round; `timestamp`/`modelId` were verified on Class B only. */
export interface RawToolCallRoundClassB extends RawToolCallRoundBase {
  timestamp?: number;
  modelId?: string;
}

/** One `result.metadata.toolCallRounds[]` element (Phase 0-verified shapes). */
export type RawToolCallRound = RawToolCallRoundClassA | RawToolCallRoundClassB;

/** `result.metadata` for a request; usage fields appear only in Class B. */
export interface RawRequestMetadata {
  agentId?: string;
  /** Parent/child linkage: the session a request belongs to. */
  sessionId?: string;
  /** Parent/child linkage: the sub-agent invocation this request belongs to. */
  subAgentInvocationId?: string;
  /** Parent/child linkage: spawned session / terminal session hints. */
  toolSpecificData?: RawToolSpecificData;
  toolCallRounds?: RawToolCallRound[];
  promptTokens?: number;
  outputTokens?: number;
  summaries?: RawRequestSummary[];
}

/** `result` for a request. */
export interface RawRequestResult {
  timings?: RawRequestTimings;
  /** Tolerant wait fallback; the real location is the request top level. */
  timeSpentWaiting?: number;
  metadata?: RawRequestMetadata;
  /** Class B `.jsonl` result usage block (card 017 Phase 1). */
  usage?: RawRequestUsage;
}

/** Model capability/pricing metadata at `inputState.selectedModel.metadata`. */
export interface RawModelMetadata {
  maxInputTokens?: number;
  maxOutputTokens?: number;
  maxContextWindowTokens?: number;
  inputCost?: number;
  outputCost?: number;
  cacheCost?: number;
}

/** Finite positive model limits projected from `selectedModel.metadata`. */
export interface RawModelLimits {
  maxInputTokens?: number;
  maxOutputTokens?: number;
  maxContextWindowTokens?: number;
}

/** `inputState.selectedModel` for a request. */
export interface RawSelectedModel {
  /** Model identifier (card 017 Phase 1); core falls back to it when `modelId` is absent. */
  identifier?: string;
  metadata?: RawModelMetadata;
}

/** `inputState` for a request. */
export interface RawInputState {
  selectedModel?: RawSelectedModel;
}

/** One entry of `message.parts`. */
export interface RawMessagePart {
  kind?: string;
  text?: string;
}

/** `message` for a request. */
export interface RawMessage {
  parts?: RawMessagePart[];
  text?: string;
}

/**
 * `requests[].agent` — agent identity of a request (card 017 Phase 1).
 *
 * Only `id` is read structurally; `name` is a display string and is never
 * surfaced by Phase 1 (nor ever into a structural field, DR-3).
 */
export interface RawRequestAgent {
  id?: string;
  name?: string;
}

/** One request object as stored inside a Class A snapshot's `requests[]`. */
export interface RawSnapshotRequest {
  requestId?: string;
  timestamp?: number;
  modelId?: string;
  agent?: RawRequestAgent;
  message?: RawMessage;
  response?: RawResponseEntry[];
  result?: RawRequestResult;
  timeSpentWaiting?: number;
  vote?: number;
  inputState?: RawInputState;
}

/**
 * Class A `.json` version 3 snapshot.
 *
 * `__schemaVersion` is a synthetic-fixture marker (DR-12) and is absent in real
 * files; the real schema version lives in `version`.
 */
export interface RawChatSessionSnapshotV3 {
  __schemaVersion?: number;
  version?: number;
  sessionId?: string;
  creationDate?: number;
  lastMessageDate?: number;
  customTitle?: string;
  isImported?: boolean;
  initialLocation?: string;
  requesterUsername?: string;
  responderUsername?: string;
  requests?: RawSnapshotRequest[];
}

/** Class B op-log line with kind 0: a session root snapshot. */
export interface RawOpLogRootLine {
  kind: 0;
  v: RawChatSessionSnapshotV3;
}

/** Class B op-log line with kind 1: positional request-array writes. */
export interface RawOpLogPositionalLine {
  kind: 1;
  v: unknown;
}

/** Class B op-log line with kind 2: array patches carrying request objects. */
export interface RawOpLogPatchLine {
  kind: 2;
  v: unknown;
}

/** A parsed Class B op-log line. */
export type RawOpLogLine = RawOpLogRootLine | RawOpLogPositionalLine | RawOpLogPatchLine;

/** Location and size of a discovered storage file, relative to the scan root. */
export interface RawFileRef {
  /** Workspace folder hash, or the empty-window marker. */
  workspaceHash: string;
  /** POSIX-style path relative to the scan root. */
  relativePath: string;
  /** On-disk size in bytes reported by discovery. */
  sizeBytes: number;
}

/**
 * Canonical origin-store keys (card 004 Phase 1, read-only scan metadata, DR-1).
 *
 * This is the single source of truth for both the adapter's read-time tagging
 * and the HTTP layer's `/api/stores` keys/labels: `src/core` re-exports these
 * values, `src/web/lib/apiTypes.ts` mirrors the union with a drift test.
 *
 * Order is the canonical display order used by `/api/stores`.
 */
export const STORE_KEYS = [
  "editor-chat",
  "empty-window",
  "copilot-chat-store",
  "agent-host",
  "copilot-cli",
] as const;

/** One canonical origin-store key. */
export type StoreKey = (typeof STORE_KEYS)[number];

/** Human labels for the canonical store keys (English, matching existing UI copy). */
export const STORE_LABELS: Record<StoreKey, string> = {
  "editor-chat": "Editor chat",
  "empty-window": "Empty window",
  "copilot-chat-store": "Copilot Chat db",
  "agent-host": "Agent Host db",
  "copilot-cli": "Copilot CLI",
};

/** A session root extracted from a Class A snapshot or a Class B kind-0 line. */
export interface RawSession extends RawFileRef {
  source: StorageClass;
  /**
   * Origin store this session was read from (read-time metadata only, never
   * written back). One of {@link STORE_KEYS}; absent on legacy/unknown paths
   * (DR-11 tolerance).
   */
  originStore?: string;
  schemaVersion?: number;
  version?: number;
  sessionId?: string;
  creationDate?: number;
  lastMessageDate?: number;
  customTitle?: string;
  isImported?: boolean;
  initialLocation?: string;
  requesterUsername?: string;
  responderUsername?: string;
}

/** A raw request row extracted from Class A `requests[]` or a Class B kind-2 patch. */
export interface RawRequestRow extends RawFileRef {
  source: StorageClass;
  sessionId?: string;
  requestId?: string;
  timestamp?: number;
  modelId?: string;
  message?: RawMessage;
  response?: RawResponseEntry[];
  result?: RawRequestResult;
  timeSpentWaiting?: number;
  vote?: number;
  inputState?: RawInputState;
  /**
   * Class B request patches also write the counters at the request top level.
   * The census (2026-11-26) found `completionTokens` on 12 rows and
   * `promptTokens` on 1; `outputTokens` is accepted as the tolerant synonym.
   */
  promptTokens?: number;
  outputTokens?: number;
  completionTokens?: number;
  /** `requests[].elapsedMs` — a tolerant total-elapsed fallback. */
  elapsedMs?: number;
  /**
   * `requests[].promptTokenDetails` — captured raw because the census only
   * proved the field name, not its inner shape. Core reads only a numeric
   * `cached_tokens` from it (card 017 Phase 1); any other shape degrades to
   * `null` (DR-11).
   */
  promptTokenDetails?: Record<string, unknown>;
  /**
   * `requests[].agent.id` (card 017 Phase 1). Absence is not a diagnostic: the
   * field is absent on Class A and on requests whose agent is only in
   * `result.metadata.agentId`.
   */
  agentId?: string;
  /**
   * `inputState.selectedModel.identifier` (card 017 Phase 1). Absence is not a
   * diagnostic; core uses it only as the `modelId` fallback.
   */
  selectedModelIdentifier?: string;
  /**
   * Finite-positive limits read from `inputState.selectedModel.metadata`
   * (card 019 Phase 1). Each field is independent; absent when no finite
   * positive limit was reported.
   */
  modelLimits?: RawModelLimits;
}

/**
 * SQLite-backed Copilot stores discovered by the adapter.
 *
 * - `agent-host`: `globalStorage/agent-host.db` (VS Code agent sessions; only
 *   `copilotcli` provider rows are kept, other providers are filtered).
 * - `copilot-chat`: `globalStorage/github.copilot-chat/session-store.db`
 *   (CLI sessions spawned from VS Code, schema v3).
 * - `copilot-cli`: `%USERPROFILE%/.copilot/session-store.db` (schema v10).
 */
export type SqliteStoreId = "agent-host" | "copilot-chat" | "copilot-cli";

/** A session row read from one SQLite store (structural columns only). */
export interface RawStoreSession {
  store: SqliteStoreId;
  sessionId?: string;
  /** Working directory reported by the store; the primary project hint. */
  cwd?: string;
  repository?: string;
  hostType?: string;
  branch?: string;
  /** `agent_name` column, present only in the `copilot-chat` store. */
  agentName?: string;
  /** `provider` column, present only in `agent-host.sessions_v2`. */
  provider?: string;
  createdAt?: string;
  updatedAt?: string;
  /** Epoch-ms start time (`agent-host.sessions_v2.start_time`). */
  startTime?: number;
  /** Epoch-ms modified time (`agent-host.sessions_v2.modified_time`). */
  modifiedTime?: number;
  external?: boolean;
  /** `is_chat_backing` flag from `agent-host.sessions_v2`. */
  chatBacking?: boolean;
  /**
   * `provider_data.sdkSessionId` of the session's DEFAULT chat
   * (`agent-host.chats_v2`). The Copilot CLI store records usage under this
   * id while the agent-host session keeps its own uuid, so the adapter uses
   * this mapping to re-key usage to the owning session (card 014 Phase 1).
   */
  sdkSessionId?: string;
}

/** A per-turn usage row from `copilot-cli.assistant_usage_events`. */
export interface RawStoreUsageEvent {
  store: SqliteStoreId;
  sessionId?: string;
  turnIndex?: number;
  agentId?: string;
  /** Parent/child linkage: the parent tool call that spawned this turn. */
  parentToolCallId?: string;
  model?: string;
  inputTokens?: number;
  outputTokens?: number;
  cacheReadTokens?: number;
  cacheWriteTokens?: number;
  reasoningTokens?: number;
  durationMs?: number;
  timeToFirstTokenMs?: number;
  initiator?: string;
  createdAt?: string;
  /**
   * `assistant_usage_events.event_id`; the primary identity of one usage row.
   * The adapter derives a deterministic `RawRequestRow.requestId` from it.
   */
  eventId?: string;
}

/** A chat row from `agent-host.chats_v2` (parent/child linkage surface). */
export interface RawStoreChatLink {
  store: "agent-host";
  chatUri?: string;
  ownerSessionUri?: string;
  /** Parent chat URI; a child chat points at its parent. */
  parentChat?: string;
  chatOrder?: number;
  isRead?: boolean;
  archived?: boolean;
  /** Persisted `chats_v2.metadata.data.summary` title candidate (card 021). */
  chatTitle?: string;
  /** Persisted `metadata.data.titleSource` when one of the known literals. */
  chatTitleSource?: "user" | "agent" | "auto";
  tombstoned?: boolean;
}

/** Project state aggregated per agent-host session from the project tables. */
export interface RawAgentHostProjectState {
  sessionUri: string;
  projectUri?: string;
  projectResolved?: string;
  projectDisplayName?: string;
  /** Branch metadata from `session_folder_state` (`git`/`baseBranch` kinds). */
  branch?: string;
  baseBranches: string[];
  folderKeys: string[];
  workingDirectories: string[];
}

/** Result of scanning all discovered SQLite stores in one pass. */
export interface RawStoreScan {
  sessions: RawStoreSession[];
  usageEvents: RawStoreUsageEvent[];
  chatLinks: RawStoreChatLink[];
  agentHostProjectState: RawAgentHostProjectState[];
  /** Store ids actually opened (absent stores are not listed). */
  storesScanned: SqliteStoreId[];
  /** Provider id -> filtered row count (agent-host only; non-Copilot rows). */
  filteredProviderCounts: Record<string, number>;
}

/** Flat `~/.copilot/session-state/<uuid>/workspace.yaml` fields. */
export interface RawSessionStateWorkspace {
  id?: string;
  cwd?: string;
  gitRoot?: string;
  branch?: string;
  repository?: string;
  clientName?: string;
  lastClientName?: string;
  name?: string;
  userNamed?: boolean;
  summaryCount?: number;
  forkCount?: number;
  createdAt?: string;
  updatedAt?: string;
}

/** Metadata of one `user.message` attachment (never the asset content). */
export interface RawSessionStateAttachment {
  type?: string;
  path?: string;
  displayName?: string;
  assetId?: string;
  mimeType?: string;
  byteLength?: number;
}

/** One `toolRequests[]` element of an `assistant.message` event. */
export interface RawSessionStateToolRequest {
  toolCallId?: string;
  name?: string;
  /** Retention-only: the probe pinned the key, not its encoding. */
  arguments?: unknown;
  type?: string;
  intentionSummary?: string;
  toolTitle?: string;
  mcpServerName?: string;
  mcpToolName?: string;
}

/** `user.message` payload — the probe-verified keys only. */
export interface RawSessionStateUserMessage {
  content?: string;
  attachments?: RawSessionStateAttachment[];
  messageId?: string;
  turnId?: string;
  interactionId?: string;
  parentAgentTaskId?: string;
}

/** `assistant.message` payload — the probe-verified keys only. */
export interface RawSessionStateAssistantMessage {
  content?: string;
  /** The only verified reasoning carrier on this event type. */
  reasoningText?: string;
  toolRequests?: RawSessionStateToolRequest[];
  messageId?: string;
  model?: string;
}

/** `tool.execution_complete.data.result` — the probe-verified keys only. */
export interface RawSessionStateToolResult {
  content?: string;
  detailedContent?: string;
  /** Retention-only: the probe pinned the key, not its shape. */
  structuredContent?: unknown;
}

/** `tool.execution_complete.data.error` — the probe-verified keys only. */
export interface RawSessionStateToolError {
  message?: string;
  code?: string;
}

/** One `tool.execution_complete.data.fileEdits[]` element. */
export interface RawSessionStateFileEdit {
  path?: string;
  kind?: string;
}

/** `tool.execution_complete.data.shellExecution` — exit code only. */
export interface RawSessionStateShellExecution {
  exitCode?: number;
}

/**
 * `tool.execution_start` / `tool.execution_complete` payload.
 *
 * One carrier covers both sides of the probe-verified pair: the start event
 * carries the handle/arguments/model, the complete event the outcome. Every
 * field is optional so a drifted or half-written pair yields a typed partial
 * (DR-11) instead of a throw.
 */
export interface RawSessionStateToolExecution {
  toolCallId?: string;
  toolName?: string;
  /** Retention-only: the probe pinned the key, not its encoding. */
  arguments?: unknown;
  /** `tool.execution_start` only. */
  turnId?: string;
  /** `tool.execution_start` only. */
  model?: string;
  /** `tool.execution_complete` only. */
  success?: boolean;
  result?: RawSessionStateToolResult;
  error?: RawSessionStateToolError;
  fileEdits?: RawSessionStateFileEdit[];
  shellExecution?: RawSessionStateShellExecution;
}

/** `assistant.turn_start` / `assistant.turn_end` payload. */
export interface RawSessionStateTurn {
  turnId?: string;
  interactionId?: string;
  agentMode?: string;
  parentToolCallId?: string;
}

/**
 * `subagent.started` / `subagent.completed` / `subagent.failed` payload
 * (card 019 Phase 3). Status is carried by the event type, never by a data key.
 * `agentDescription` is deliberately NOT modelled/read (DR-2).
 */
export interface RawSessionStateSubagent {
  toolCallId?: string;
  agentName?: string;
  agentDisplayName?: string;
  model?: string;
  parentToolCallId?: string;
  agentType?: string;
  executionMode?: string;
  totalTokens?: number;
  totalToolCalls?: number;
  durationMs?: number;
}

/** `session.usage_info` payload (card 019 Phase 3). */
export interface RawSessionStateUsageInfo {
  currentTokens?: number;
  tokenLimit?: number;
  messagesLength?: number;
}

/** `session.usage_record` payload: only `usage.maxPromptTokens` is read (card 019). */
export interface RawSessionStateUsageRecord {
  usage?: { maxPromptTokens?: number };
}

/** `session.title_changed` payload (card 019 SC3b). */
export interface RawSessionStateTitleChanged {
  title?: string;
}

/** `session.shutdown` payload (card 019 Phase 6): context split snapshot. */
export interface RawSessionStateShutdown {
  currentTokens?: number;
  systemTokens?: number;
  conversationTokens?: number;
  toolDefinitionsTokens?: number;
}

/**
 * `session.compaction_start` / `session.compaction_complete` payload (card 019
 * Phase 6). `preCompactionTokens`/`postCompactionTokens`/`tokensRemoved` are
 * complete-only fields; every field is finite-number tolerant (DR-11).
 */
export interface RawSessionStateCompaction {
  systemTokens?: number;
  conversationTokens?: number;
  toolDefinitionsTokens?: number;
  currentTokens?: number;
  tokenLimit?: number;
  targetPromptTokenLimit?: number;
  preCompactionTokens?: number;
  postCompactionTokens?: number;
  tokensRemoved?: number;
}

/** `system.message` payload (card 019 Phase 4): persisted system prompt text. */
export interface RawSessionStateSystemMessage {
  content?: string;
  messageId?: string;
  turnId?: string;
}

/**
 * One line of `~/.copilot/session-state/<uuid>/events.jsonl`.
 *
 * `data` keeps the whole raw record (wholesale retention, DR-11); the typed
 * carriers below are an additive view over the probe-verified keys of the
 * modeled types only. A carrier is present only on its own event type and may
 * be a partial object (schema drift): consumers must treat every field as
 * optional.
 */
export interface RawSessionStateEvent {
  id?: string;
  type?: string;
  /** Envelope `agentId` (probe-verified). */
  agentId?: string;
  timestamp?: string | number;
  /** Envelope `occurredAt` (probe-verified ISO string). */
  occurredAt?: string;
  parentId?: string;
  data?: Record<string, unknown>;
  /** `user.message` carrier. */
  userMessage?: RawSessionStateUserMessage;
  /** `assistant.message` carrier. */
  assistantMessage?: RawSessionStateAssistantMessage;
  /** `tool.execution_start` / `tool.execution_complete` carrier. */
  toolExecution?: RawSessionStateToolExecution;
  /** `assistant.turn_start` / `assistant.turn_end` carrier. */
  turn?: RawSessionStateTurn;
  /** `subagent.started` / `subagent.completed` / `subagent.failed` carrier. */
  subagent?: RawSessionStateSubagent;
  /** `session.usage_info` carrier. */
  usageInfo?: RawSessionStateUsageInfo;
  /** `session.usage_record` carrier. */
  usageRecord?: RawSessionStateUsageRecord;
  /** `session.title_changed` carrier. */
  titleChanged?: RawSessionStateTitleChanged;
  /** `session.shutdown` carrier (card 019 Phase 6). */
  shutdown?: RawSessionStateShutdown;
  /** `session.compaction_start` / `session.compaction_complete` carrier. */
  compaction?: RawSessionStateCompaction;
  /** `system.message` carrier (card 019 Phase 4). */
  systemMessage?: RawSessionStateSystemMessage;
}

/** A CLI session-state directory: `workspace.yaml` + `events.jsonl`. */
export interface RawSessionStateSession {
  /** Directory name (session uuid). */
  sessionId: string;
  /** POSIX-style path relative to the Copilot home root. */
  relativePath: string;
  workspacePresent: boolean;
  workspace?: RawSessionStateWorkspace;
  eventsPresent: boolean;
  eventCount: number;
  events: RawSessionStateEvent[];
  /**
   * Native input-context limit (card 019 Phase 3): first finite
   * `session.usage_info.tokenLimit` else first finite
   * `session.usage_record.usage.maxPromptTokens`; absent when neither exists.
   */
  contextTokenLimit?: number;
}

/** Where a project path mapping was resolved from. */
export type ProjectMappingSource =
  | "workspace-json"
  | "session-store"
  | "session-workspace-yaml"
  | "sidebar-sessions-state"
  | "agent-host-project-state";

/**
 * A read-only project path mapping. `projectPath` is `undefined` when the
 * source only names a project (e.g. display name without a folder path).
 */
export interface ProjectPathMapping {
  source: ProjectMappingSource;
  projectPath?: string;
  displayName?: string;
  workspaceHash?: string;
  sessionId?: string;
  gitRoot?: string;
  branch?: string;
  repository?: string;
  isMultiRoot?: boolean;
  folderCount?: number;
}

/** A parsed `workspaceStorage/<hash>/workspace.json` descriptor. */
export interface RawWorkspaceDescriptor {
  workspaceHash: string;
  /** `folder` = single-root shape, `workspace` = multi-root shape. */
  source: "folder" | "workspace";
  folders: string[];
  isMultiRoot: boolean;
}

/** Stable diagnostic codes emitted by the adapter (and the core linker). */
export type AdapterDiagnosticCode =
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
  /**
   * Class B kind-1 positional patch lines that could not be applied to a
   * reconstructed request row (unknown `k` shape, non-array `k`, negative or
   * non-integer index, orphan patch before any kind-0 root, …). One aggregate
   * diagnostic per file carries the skipped count; never fatal (DR-11).
   */
  | "oplog-patch-unapplied"
  | "sqlite-open-error"
  | "sqlite-query-error"
  | "provider-filtered"
  | "project-workspace-invalid"
  | "project-state-invalid"
  | "session-state-read-error"
  | "session-state-event-malformed"
  /**
   * Scan-wide volume cap: pushes past `MAX_DIAGNOSTICS` are dropped and counted,
   * then reported once at end-of-scan. Count only; the dropped diagnostic
   * payloads are never carried (DR-2/DR-11).
   */
  | "diagnostics-overflow"
  /**
   * Core-emitted (not produced by the adapter scan):
   * - `orphan-usage`: a request row carried token usage but resolved to no
   *   scanned session, so the usage cannot be attributed.
   * - `unresolved-child-session`: an in-request / chat-link child reference does
   *   not resolve to a scanned session; the id stays in `childIds` verbatim.
   * - `parent-cycle`: a parent/child edge was ignored because it would close a
   *   cycle in the session graph.
   */
  | "orphan-usage"
  | "unresolved-child-session"
  | "parent-cycle"
  /**
   * Core-emitted (M4): store session rows from different SQLite stores shared a
   * raw CLI uuid and were collapsed into one session. Counts only.
   */
  | "store-session-deduped";

/**
 * A structural diagnostic. `message` names fields/counts only: it never carries
 * string content read from the storage file (DR-2).
 */
export interface AdapterDiagnostic {
  code: AdapterDiagnosticCode;
  /** POSIX-style path relative to the scan root. */
  file: string;
  message: string;
  /** 1-based line number for `.jsonl` diagnostics. */
  line?: number;
}

/** Scan counters. */
export interface AdapterStats {
  /** Discovered storage files processed (including skipped ones). */
  filesScanned: number;
  /** Lines yielded by Class B op-log streams. */
  jsonlLines: number;
  /** Files skipped by a guard (oversized, read guard, read error). */
  skipped: number;
  /** SQLite stores opened read-only in this scan (0 when absent). */
  sqliteStoresScanned?: number;
  /** Rows returned by the SQLite structural queries. */
  sqliteRows?: number;
  /** `session-state/<uuid>/` directories walked. */
  sessionStateSessions?: number;
}

/** Options for `scanVsCodeStorage`. */
export interface ScanVsCodeStorageOptions {
  /** Storage root; defaults to `%APPDATA%/Code/User` resolved at call time. */
  root?: string;
  /**
   * Copilot home root (`%USERPROFILE%`) for `.copilot/session-store.db`,
   * `session-state/` and `sidebar-sessions-state/`. Passed explicitly by tests;
   * when `root` is also passed explicitly and this is omitted, the home surfaces
   * are skipped so a fixture scan never touches live user storage (DR-10).
   */
  copilotHome?: string;
  /** Class A read cap in bytes; defaults to 50 MB. */
  maxFileBytes?: number;
  /** Class A read guard in milliseconds. */
  readTimeoutMs?: number;
}

/**
 * Result of a read-only storage scan.
 *
 * `stores`, `sessionState` and `projectMappings` are Phase 1 additive fields:
 * the adapter always populates them, but they are optional on the type so core
 * consumers can keep constructing the v1 shape until Phase 2 wires them in.
 */
export interface AdapterScanResult {
  sessions: RawSession[];
  requests: RawRequestRow[];
  diagnostics: AdapterDiagnostic[];
  stats: AdapterStats;
  stores?: RawStoreScan;
  sessionState?: RawSessionStateSession[];
  projectMappings?: ProjectPathMapping[];
}
