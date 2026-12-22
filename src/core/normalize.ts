/**
 * Adapter records -> normalized domain models.
 *
 * Merging rules:
 * - Sessions are keyed by `sessionId` (falling back to the relative file path
 *   when the snapshot is partial), so a Class A `.json` snapshot and a Class B
 *   `.jsonl` op-log root for the same session become one normalized session.
 * - Requests are keyed by session + `requestId`, so a Class B row enriches the
 *   Class A row of the same request with token usage.
 * - `lastActivityAt` is the maximum of `creationDate`, `lastMessageDate` and
 *   every merged request timestamp.
 * - Missing fields never throw: fallbacks are deterministic and structural.
 *
 * Output stays raw (titles/usernames are `Redactable`); only `src/core` sees it.
 */

import { createHash } from "node:crypto";

import { STORE_KEYS } from "../adapter/types.ts";
import type {
  AdapterDiagnostic,
  AdapterScanResult,
  ProjectPathMapping,
  RawMessage,
  RawRequestRow,
  RawSession,
  RawSessionStateEvent,
  RawSessionStateSession,
  RawSessionStateToolExecution,
  RawStoreChatLink,
  RawStoreSession,
  RawStoreUsageEvent,
  RawSummaryUsage,
  StorageClass,
  StoreKey,
} from "../adapter/types.ts";

import { hash8, structuralIdFor, structuralIdPattern } from "./ids.ts";
import { asRedactable, asRequestContent } from "./types.ts";
import type {
  ContextSplit,
  CoreDiagnostic,
  ModelLimits,
  NormalizedScan,
  Redactable,
  Request,
  RequestContent,
  RequestContentEntry,
  RequestContentPart,
  RequestContentRound,
  RequestContentStep,
  RequestModelUsage,
  RequestTiming,
  Session,
  SubagentInvocation,
  SubagentInvocationStatus,
  TokenUsage,
  VirtualTurnStats,
} from "./types.ts";

const UNKNOWN_MODEL = "unknown-model";

/**
 * Structural carrier cap for `toolIds` lists (card 017 Phase 2 M1): the first
 * 64 sorted ids ride, while `toolIdCount` (total distinct) and
 * `toolIdsTruncated` keep the exact size visible — the house honesty-marker
 * pattern of the content preview (`promptPartCount`/`promptPartsTruncated`).
 * Counts (`toolCallCount` etc.) are never dropped by this cap.
 */
const TOOL_ID_CAP = 64;

/**
 * Structural carrier cap for `mcpServerIds` lists (card 017 Phase 3): same
 * house honesty-marker pattern as `TOOL_ID_CAP`; counts are never capped.
 */
const MCP_ID_CAP = 64;

/**
 * Structural carrier cap for `serviceSessionIds` lists (card 017 Phase 5):
 * same house honesty-marker pattern as the tool/MCP families.
 */
const SERVICE_ID_CAP = 64;

/** Store-qualified prefix for a session row read from a SQLite store. */
const STORE_SESSION_PREFIX = "cli-";

interface SessionAccumulator {
  key: string;
  workspaceHash: string;
  sessionId: string | null;
  /**
   * Store-qualified emitted id (`cli-<uuid>`). Store rows keep the bare uuid in
   * `sessionId` for alias/project resolution and surface under this id so a
   * store session is disjoint from an editor chat session of the same uuid.
   */
  qualifiedId: string | null;
  /**
   * Default-chat `provider_data.sdkSessionId` aliases folded into this session
   * (card 014 Phase 2). CLI rows may still arrive in this form while the
   * emitted session keeps the agent-host uuid.
   */
  sdkSessionIds: Set<string>;
  title: Redactable | null;
  titleSource: StorageClass | "session-state" | "agent-host" | null;
  originStore: StoreKey | null;
  /** CLI subagent invocation rows (card 019 Phase 3); null until supplied. */
  subagentInvocations: SubagentInvocation[] | null;
  subagentInvocationCount: number;
  subagentInvocationsTruncated: boolean;
  /** Native CLI context limit (card 019 Phase 3); null when absent. */
  contextTokenLimit: number | null;
  /** CLI context split snapshot (card 019 Phase 6); null when absent. */
  contextSplit: ContextSplit | null;
  /** Count of compaction_complete events (card 019 Phase 6); null when absent. */
  compactionCount: number | null;
  /**
   * Session-type inputs (card 017 Phase 4). No persisted carrier was verified
   * by the 2026-12-21 structure-only probe, so `storedSessionType` is only
   * populated by a synthetic core pin; `provider`/`hostType` come from store rows.
   */
  storedSessionType: string | null;
  provider: string | null;
  hostType: string | null;
  creationDate: number | null;
  lastMessageDate: number | null;
  initialLocation: Redactable | null;
  requesterUsername: Redactable | null;
  responderUsername: Redactable | null;
  files: Set<string>;
}

interface RequestAccumulator {
  sessionKey: string;
  requestId: string | null;
  groupKey: string;
  timestamp: number | null;
  modelId: string | null;
  /** DR-3 id-safe agent id, or `null` when neither source carried one. */
  agentId: string | null;
  /** Tool-call surface fields; `null` members mean "no row supplied this yet". */
  toolSignals: ToolSignalFields;
  /** MCP surface slot; null means "no row supplied ids yet". */
  mcpSignals: McpSignalFields;
  /** Raw `result.metadata.sessionId`, gated at materialization (Phase 5). */
  serviceSessionIdRaw: string | null;
  timing: RequestTiming;
  waitMs: number | null;
  usage: TokenUsage | null;
  vote: number | null;
  /** First finite-positive `modelLimits` row (card 019 Phase 1). */
  modelLimits: ModelLimits | null;
  /**
   * Content carriers are merged independently with first-non-null semantics
   * (card 009 Phase 3), so a Class A snapshot can supply the prompt while a
   * Class B patch supplies response entries or rounds.
   */
  contentPromptText: Redactable | null;
  contentPromptParts: RequestContentPart[] | null;
  contentResponseEntries: RequestContentEntry[] | null;
  contentToolCallRounds: RequestContentRound[] | null;
}

/**
 * Normalize a scan result. `diagsFromAdapter` lets the caller carry extra
 * diagnostics collected outside the scan (e.g. a previous cached scan) without
 * changing the adapter API; they are merged into the global and per-session
 * diagnostic lists.
 */
export function normalizeScan(
  result: AdapterScanResult,
  diagsFromAdapter: readonly AdapterDiagnostic[] = [],
): NormalizedScan {
  const sessions = new Map<string, SessionAccumulator>();
  const fileToSessionKey = new Map<string, string>();

  for (const raw of result.sessions) {
    const key = sessionKeyFor(raw);
    const accumulator = sessions.get(key) ?? createSessionAccumulator(key, raw);
    mergeSessionAccumulator(accumulator, raw);
    accumulator.files.add(raw.relativePath);
    sessions.set(key, accumulator);
    fileToSessionKey.set(raw.relativePath, key);
  }

  // M4: rows from the three read-only SQLite stores are real sessions, not just
  // project mappings. Dedupe rule: the raw CLI uuid is the identity
  // (agent-host writes `agent://copilot/<uuid>`, the session stores the bare
  // uuid), so overlapping rows collapse into ONE `cli-<uuid>` session. The
  // agent-host `chats_v2` parent/child structure stays a link surface. Store
  // sessions are intentionally disjoint from editor chat sessions (qualified
  // ids), so a chat request and a store usage event can never double-count.
  const storeRows = result.stores?.sessions ?? [];
  const mergedStoreSessions = mergeStoreSessions(storeRows);
  // Card 004 Phase 1: a copilot-cli store row surfaces the user-authored
  // `workspace.yaml` name as its title, but ONLY when `user_named: true`.
  // The walker never creates a RawSession (it feeds links/project mappings), so
  // the title is attached here while the store row becomes a RawSession.
  const cliTitles = userNamedSessionTitles(result.sessionState ?? []);
  // sdkSessionId alias -> owning session accumulator key. Lets residual request
  // rows in sdkSessionId form resolve to the agent-host session (Phase 2).
  const storeAliasToSessionKey = new Map<string, string>();
  for (const { rawId, record, sdkSessionIds } of mergedStoreSessions) {
    const raw = storeSessionAsRawSession(record, rawId);
    const cliTitle = raw.originStore === "copilot-cli" ? cliTitles.get(rawId) : undefined;
    if (cliTitle !== undefined) raw.customTitle = cliTitle;
    const qualifiedId = `${STORE_SESSION_PREFIX}${rawId}`;
    // Keyed by the qualified id so store usage rows (which carry it) resolve
    // here, while `sessionId` stays the bare uuid for alias/project resolution.
    const key = `id:${qualifiedId}`;
    const accumulator = sessions.get(key) ?? createSessionAccumulator(key, raw);
    mergeSessionAccumulator(accumulator, raw);
    accumulator.qualifiedId = qualifiedId;
    // Card 017 Phase 4 derived inputs: the provider/hostType columns already
    // read by the adapter's store scans (first non-empty wins). `hostType` is
    // collected for a future verified mapping; unmapped by design today.
    if (accumulator.provider === null) accumulator.provider = nonEmpty(record.provider);
    if (accumulator.hostType === null) accumulator.hostType = nonEmpty(record.hostType);
    for (const sdkSessionId of sdkSessionIds) {
      accumulator.sdkSessionIds.add(sdkSessionId);
      for (const alias of idAliases(sdkSessionId)) {
        // The adapter qualifies store ids as `cli-<uuid>`; register both the
        // bare sdk alias and its qualified form so residual rows in either
        // shape resolve to the owning session.
        for (const candidate of [alias, `cli-${alias}`]) {
          if (!storeAliasToSessionKey.has(candidate)) {
            storeAliasToSessionKey.set(candidate, key);
          }
        }
      }
    }
    sessions.set(key, accumulator);
  }

  const extraDiagnostics: CoreDiagnostic[] = [];
  if (storeRows.length > mergedStoreSessions.length) {
    // Non-trivial collapse is surfaced as a count-only structural notice; the
    // rule itself is by design, so it never becomes an error and carries no
    // storage string (DR-2).
    extraDiagnostics.push({
      code: "store-session-deduped",
      file: ".copilot/session-store.db",
      message: `${storeRows.length - mergedStoreSessions.length} store session row(s) collapsed into ${mergedStoreSessions.length} session(s) by raw session id`,
    });
  }

  const orphanUsageFiles = new Set<string>();
  const requests = new Map<string, RequestAccumulator>();
  let anonymousIndex = 0;
  for (const row of result.requests) {
    const sessionKey = resolveSessionKey(
      row,
      sessions,
      fileToSessionKey,
      storeAliasToSessionKey,
    );
    const rowUsage = extractUsage(row);

    // Robustness from the other side (census 2026-11-26): a usage-bearing row
    // that resolves to no scanned session is never silently swallowed.
    if (rowUsage !== null && !sessions.has(sessionKey) && !orphanUsageFiles.has(row.relativePath)) {
      orphanUsageFiles.add(row.relativePath);
      extraDiagnostics.push({
        code: "orphan-usage",
        file: row.relativePath,
        message: "request token usage could not be attached to a scanned session",
      });
    }

    const hasRequestId = typeof row.requestId === "string" && row.requestId.length > 0;
    const groupKey = hasRequestId
      ? `${sessionKey}|request:${row.requestId}`
      : `${sessionKey}|anonymous:${anonymousIndex++}`;

    const existing = requests.get(groupKey);
    if (existing === undefined) {
      requests.set(groupKey, createRequestAccumulator(groupKey, sessionKey, row, rowUsage));
    } else {
      mergeRequestAccumulator(existing, row, rowUsage);
    }
  }

  const sessionIds = new Map<string, string>();
  for (const [key, accumulator] of sessions) {
    sessionIds.set(key, sessionIdFor(accumulator, key));
  }

  // Card 019 Phase 3: attach session-state CLI enrichment (native context
  // limit, subagent invocation rows, persisted title when no title exists).
  applySessionStateEnrichment(result.sessionState ?? [], sessions, sessionIds);
  // Card 021 Phase 1: fill ONLY still-empty titles from the persisted
  // agent-host chat metadata; existing carriers (custom title, workspace.yaml,
  // session.title_changed) always win.
  applyStoreChatTitles(
    result.stores?.chatLinks ?? [],
    result.stores?.sessions ?? [],
    sessions,
    sessionIds,
  );

  const projectPaths = resolveProjectPaths(sessions, result.projectMappings ?? []);
  const links = computeSessionLinks(result, sessions, sessionIds);
  extraDiagnostics.push(...links.diagnostics);

  // Card 015 Phase 2: replace the per-usage-row requests of a session that
  // carries materialized `events.jsonl` content with one virtual request per
  // J1 turn group (usage = SUM, steps = J3-attached event turns only).
  const accumulatorCountBySession = new Map<string, number>();
  for (const accumulator of requests.values()) {
    accumulatorCountBySession.set(
      accumulator.sessionKey,
      (accumulatorCountBySession.get(accumulator.sessionKey) ?? 0) + 1,
    );
  }
  const virtualTurns = buildVirtualTurnRequests(
    result,
    sessions,
    sessionIds,
    accumulatorCountBySession,
  );

  const diagnostics = dedupeDiagnostics([
    ...result.diagnostics,
    ...diagsFromAdapter,
    ...extraDiagnostics,
  ]);

  const materializedRequests: Request[] = [];
  const requestsBySessionKey = new Map<string, Request[]>();
  // Session tool/MCP unions are computed from the pre-cap accumulator sets so
  // the session totals stay exact even when a request list is capped.
  const sessionToolIdsByKey = new Map<string, Set<string>>();
  const sessionMcpIdsByKey = new Map<string, Set<string>>();
  for (const accumulator of requests.values()) {
    if (virtualTurns?.suppressedSessionKeys.has(accumulator.sessionKey) === true) continue;
    const sessionId =
      sessionIds.get(accumulator.sessionKey) ?? `session-${hash8(accumulator.sessionKey)}`;
    const request = materializeRequest(accumulator, sessionId);
    materializedRequests.push(request);
    const bucket = requestsBySessionKey.get(accumulator.sessionKey);
    if (bucket === undefined) requestsBySessionKey.set(accumulator.sessionKey, [request]);
    else bucket.push(request);
    const fullToolIds = accumulator.toolSignals.toolIds ?? [];
    if (fullToolIds.length > 0) {
      const union = sessionToolIdsByKey.get(accumulator.sessionKey) ?? new Set<string>();
      for (const toolId of fullToolIds) union.add(toolId);
      sessionToolIdsByKey.set(accumulator.sessionKey, union);
    }
    const fullMcpIds = accumulator.mcpSignals.mcpServerIds ?? [];
    if (fullMcpIds.length > 0) {
      const union = sessionMcpIdsByKey.get(accumulator.sessionKey) ?? new Set<string>();
      for (const serverId of fullMcpIds) union.add(serverId);
      sessionMcpIdsByKey.set(accumulator.sessionKey, union);
    }
  }
  if (virtualTurns !== undefined) {
    for (const [sessionKey, virtualRequests] of virtualTurns.requestsBySessionKey) {
      const bucket = requestsBySessionKey.get(sessionKey);
      if (bucket === undefined) requestsBySessionKey.set(sessionKey, [...virtualRequests]);
      else bucket.push(...virtualRequests);
      materializedRequests.push(...virtualRequests);
    }
  }
  materializedRequests.sort(compareRequests);

  const normalizedSessions: Session[] = [];
  for (const [key, accumulator] of sessions) {
    const sessionRequests = requestsBySessionKey.get(key) ?? [];
    const sessionId = sessionIds.get(key) ?? `session-${hash8(key)}`;
    normalizedSessions.push(
      materializeSession(
        accumulator,
        sessionId,
        sessionRequests,
        diagnostics,
        projectPaths.get(key) ?? null,
        links,
        sessionToolIdsByKey.get(key) ?? new Set<string>(),
        sessionMcpIdsByKey.get(key) ?? new Set<string>(),
      ),
    );
  }
  normalizedSessions.sort((left, right) => left.id.localeCompare(right.id));

  return {
    sessions: normalizedSessions,
    requests: materializedRequests,
    diagnostics,
    stats: result.stats,
    ...(virtualTurns === undefined ? {} : { virtualTurns: virtualTurns.stats }),
  };
}

function sessionKeyFor(raw: RawSession): string {
  return typeof raw.sessionId === "string" && raw.sessionId.length > 0
    ? `id:${raw.sessionId}`
    : `file:${raw.relativePath}`;
}

/**
 * Final session id. A storage id that is not id-shaped is replaced by the same
 * deterministic `session-<hash>` fallback used for unidentified sessions, so
 * `parentId`/`childIds` and the HTTP detail route only ever see valid ids.
 */
function sessionIdFor(accumulator: SessionAccumulator, key: string): string {
  const candidate =
    accumulator.qualifiedId ?? accumulator.sessionId ?? `session-${hash8(key)}`;
  return structuralIdPattern.test(candidate) ? candidate : `session-${hash8(key)}`;
}

/** Final request id, gated to the structural-id shape. */
function requestIdFor(accumulator: RequestAccumulator): string {
  if (accumulator.requestId !== null && structuralIdPattern.test(accumulator.requestId)) {
    return accumulator.requestId;
  }
  return `request-${hash8(accumulator.groupKey)}`;
}

/** One store session after cross-store dedupe, keyed by raw CLI uuid. */
interface MergedStoreSession {
  rawId: string;
  record: RawStoreSession;
  /** Default-chat `sdkSessionId` aliases folded into this raw id. */
  sdkSessionIds: string[];
}

/**
 * Merge store rows by raw CLI uuid (see the M4 rule in `normalizeScan`).
 *
 * Card 014 Phase 2: an agent-host session whose default chat carries
 * `provider_data.sdkSessionId` also owns the CLI store rows recorded under
 * that id, so those rows dedupe into the agent-host raw uuid instead of
 * surfacing as a split `cli-<sdkSessionId>` session. Coincident ids
 * (`sdkSessionId === session uuid`) and rows without the mapping are
 * unchanged. The first store to contribute a field wins; timestamps widen to
 * the earliest creation and the latest activity so the result is scan-order
 * independent.
 */
function mergeStoreSessions(sessions: readonly RawStoreSession[]): MergedStoreSession[] {
  // sdkSessionId -> owning agent-host raw uuid. Only agent-host rows carry the
  // mapping, and the smallest uuid wins if two sessions ever claim the same id.
  const sdkOwnerBySdkId = new Map<string, string>();
  for (const session of sessions) {
    if (session.store !== "agent-host") continue;
    const sdkSessionId = session.sdkSessionId;
    if (sdkSessionId === undefined || sdkSessionId.length === 0) continue;
    const ownerRawId = storeRawSessionId(session.sessionId);
    if (ownerRawId === undefined) continue;
    const existing = sdkOwnerBySdkId.get(sdkSessionId);
    if (existing === undefined || ownerRawId < existing) {
      sdkOwnerBySdkId.set(sdkSessionId, ownerRawId);
    }
  }

  const byRawId = new Map<string, RawStoreSession>();
  const sdkIdsByRawId = new Map<string, Set<string>>();
  for (const session of sessions) {
    const ownRawId = storeRawSessionId(session.sessionId);
    if (ownRawId === undefined) continue;
    // Agent-host rows always keep their own uuid; only the dependent session
    // stores are re-keyed onto the owner (a real session must never collapse
    // into another real session on an id collision).
    const rawId =
      session.store === "agent-host"
        ? ownRawId
        : (sdkOwnerBySdkId.get(ownRawId) ?? ownRawId);
    const existing = byRawId.get(rawId);
    byRawId.set(
      rawId,
      existing === undefined ? { ...session } : mergeStoreSessionRecords(existing, session),
    );
    const sdkSessionId = session.sdkSessionId;
    if (sdkSessionId !== undefined && sdkSessionId.length > 0) {
      const sdkIds = sdkIdsByRawId.get(rawId) ?? new Set<string>();
      sdkIds.add(sdkSessionId);
      sdkIdsByRawId.set(rawId, sdkIds);
    }
  }
  return [...byRawId.entries()]
    .sort(([left], [right]) => left.localeCompare(right))
    .map(([rawId, record]) => ({
      rawId,
      record,
      sdkSessionIds: [...(sdkIdsByRawId.get(rawId) ?? [])].sort(),
    }));
}

function mergeStoreSessionRecords(base: RawStoreSession, incoming: RawStoreSession): RawStoreSession {
  return {
    ...incoming,
    ...base,
    cwd: base.cwd ?? incoming.cwd,
    repository: base.repository ?? incoming.repository,
    hostType: base.hostType ?? incoming.hostType,
    branch: base.branch ?? incoming.branch,
    agentName: base.agentName ?? incoming.agentName,
    createdAt: minIso(base.createdAt, incoming.createdAt),
    updatedAt: maxIso(base.updatedAt, incoming.updatedAt),
    startTime: minNullableNumber(base.startTime, incoming.startTime),
    modifiedTime: maxNullableNumber(base.modifiedTime, incoming.modifiedTime),
  };
}

/** Last URI/path segment of a store session identity (`agent://copilot/<uuid>`). */
function storeRawSessionId(value: string | undefined): string | undefined {
  if (value === undefined || value.length === 0) return undefined;
  const segments = value.trim().split(/[\\/:]/).filter((segment) => segment.length > 0);
  const tail = segments[segments.length - 1];
  return tail !== undefined && tail.length > 0 ? tail : undefined;
}

/**
 * Origin store for a SQLite row (card 004 Phase 1).
 *
 * The three read-only store sources keep their canonical keys here — the one
 * place store rows become `RawSession`s. `~/.copilot/session-state/<uuid>/`
 * directories never become RawSessions (they feed parent links and project
 * mappings only), so the CLI session space is tagged through the `copilot-cli`
 * store rows that share the same raw UUID.
 */
function storeOrigin(store: RawStoreSession["store"]): StoreKey {
  switch (store) {
    case "agent-host":
      return "agent-host";
    case "copilot-chat":
      return "copilot-chat-store";
    case "copilot-cli":
      return "copilot-cli";
  }
}

/** Synthetic raw session so a store row flows through the normal merge path. */
function storeSessionAsRawSession(record: RawStoreSession, rawId: string): RawSession {
  return {
    source: "store",
    workspaceHash: record.store,
    relativePath: storeRelativePath(record.store),
    sizeBytes: 0,
    originStore: storeOrigin(record.store),
    // Bare uuid: aliases and project mappings resolve on it; the emitted id is
    // the store-qualified `cli-<uuid>` assigned by the caller.
    sessionId: rawId,
    creationDate: minNullableNumber(record.startTime, parseIsoTimestamp(record.createdAt)),
    lastMessageDate: maxNullableNumber(record.modifiedTime, parseIsoTimestamp(record.updatedAt)),
  };
}

/**
 * Map a raw CLI uuid to its user-authored `workspace.yaml` name, but only for
 * directories with `user_named: true` (card 004 Phase 1, DR-2: a short user
 * label, never a chat body). Both the directory name and `workspace.id` are
 * aliased, matching the way store ids resolve elsewhere.
 */
function userNamedSessionTitles(
  sessionState: readonly RawSessionStateSession[],
): Map<string, string> {
  const titles = new Map<string, string>();
  for (const session of sessionState) {
    const workspace = session.workspace;
    if (workspace === undefined || workspace.userNamed !== true) continue;
    const name = nonEmpty(workspace.name);
    if (name === null) continue;
    for (const alias of [session.sessionId, workspace.id]) {
      if (typeof alias !== "string" || alias.length === 0) continue;
      if (!titles.has(alias)) titles.set(alias, name);
      const lower = alias.toLowerCase();
      if (!titles.has(lower)) titles.set(lower, name);
    }
  }
  return titles;
}

/** Chat-title metadata precedence rank: user > agent > auto (card 021). */
function storeChatTitleSourceRank(source: RawStoreChatLink["chatTitleSource"]): number {
  switch (source) {
    case "user":
      return 3;
    case "agent":
      return 2;
    case "auto":
      return 1;
    default:
      return 0;
  }
}

interface StoreChatTitleCandidate {
  title: string;
  sourceRank: number;
  chatOrder: number;
  chatUri: string;
}

/**
 * Deterministic chat-title selection keyed by the FULL `owner_session_uri`
 * (the same value the adapter validates; NEVER `provider_data.sdkSessionId`).
 *
 * Tombstoned chats never contribute. Precedence is titleSource
 * `user > agent > auto`; ties resolve by `chat_order` ASC then the smallest
 * `chat_uri`, mirroring the default-chat rule. Non-default namespaces and
 * `parent_chat`-bearing rows participate.
 */
export function storeChatTitles(
  chatLinks: readonly RawStoreChatLink[],
): Map<string, string> {
  const selected = new Map<string, StoreChatTitleCandidate>();
  for (const link of chatLinks) {
    if (link.tombstoned === true) continue;
    const title = nonEmpty(link.chatTitle);
    if (title === null) continue;
    const ownerUri = nonEmpty(link.ownerSessionUri);
    if (ownerUri === null) continue;
    const candidate: StoreChatTitleCandidate = {
      title,
      sourceRank: storeChatTitleSourceRank(link.chatTitleSource),
      chatOrder: link.chatOrder ?? Number.POSITIVE_INFINITY,
      chatUri: link.chatUri ?? "\uffff",
    };
    const existing = selected.get(ownerUri);
    if (
      existing === undefined ||
      candidate.sourceRank > existing.sourceRank ||
      (candidate.sourceRank === existing.sourceRank &&
        (candidate.chatOrder < existing.chatOrder ||
          (candidate.chatOrder === existing.chatOrder &&
            candidate.chatUri < existing.chatUri)))
    ) {
      selected.set(ownerUri, candidate);
    }
  }
  return new Map([...selected.entries()].map(([ownerUri, candidate]) => [ownerUri, candidate.title]));
}

/** Fill-only application of the selected store chat titles (card 021 Phase 1). */
function applyStoreChatTitles(
  chatLinks: readonly RawStoreChatLink[],
  storeSessions: readonly RawStoreSession[],
  sessions: ReadonlyMap<string, SessionAccumulator>,
  sessionIds: ReadonlyMap<string, string>,
): void {
  const titlesByOwnerUri = storeChatTitles(chatLinks);
  if (titlesByOwnerUri.size === 0) return;
  // Bridge full validated owner URIs to the emitted `cli-<tail>` session id
  // (tail collisions between different owner URIs cannot cross-apply titles).
  const ownerUrisBySessionId = new Map<string, string[]>();
  for (const storeSession of storeSessions) {
    if (storeSession.store !== "agent-host") continue;
    const ownerUri = nonEmpty(storeSession.sessionId);
    if (ownerUri === null) continue;
    const tail = storeRawSessionId(ownerUri);
    if (tail === undefined || tail.length === 0) continue;
    const sessionId = tail.startsWith(STORE_SESSION_PREFIX)
      ? tail
      : `${STORE_SESSION_PREFIX}${tail}`;
    const bucket = ownerUrisBySessionId.get(sessionId);
    if (bucket === undefined) ownerUrisBySessionId.set(sessionId, [ownerUri]);
    else if (!bucket.includes(ownerUri)) bucket.push(ownerUri);
  }
  for (const [key, accumulator] of sessions) {
    if (accumulator.title !== null) continue;
    const sessionId = sessionIds.get(key);
    if (sessionId === undefined) continue;
    const ownerUris = ownerUrisBySessionId.get(sessionId);
    if (ownerUris === undefined) continue;
    let selectedTitle: string | undefined;
    for (const ownerUri of ownerUris) {
      const title = titlesByOwnerUri.get(ownerUri);
      if (title !== undefined) {
        selectedTitle = title;
        break;
      }
    }
    if (selectedTitle === undefined) continue;
    accumulator.title = asRedactable(selectedTitle);
    accumulator.titleSource = "agent-host";
  }
}

/** Cap for the CLI subagent invocation rows (card 017 honesty-marker rule). */
export const SUBAGENT_INVOCATION_CAP = 64;

/**
 * Pure CLI subagent invocation projection (card 019 Phase 3).
 *
 * One row per `subagent.started|completed|failed` event in event order; the
 * status comes from the event type. `agentDescription` is never read (DR-2).
 * Ids go through the DR-3 structural rule; rows are capped at 64 with the true
 * event count + truncation flag.
 *
 * Card 022 P1: `agentId` comes from the envelope `agentId` through the same
 * `agentIdFor` rule as request rows. `started`/`completed` pairs share
 * `data.toolCallId`, so a row whose own event lacks the envelope id falls back
 * to the first non-empty sibling `agentId` in stable event order (sibling
 * disagreement resolves to that first value); absent stays absent.
 *
 * Join premise (card 022 review): the web filter joins this row's `agentId`
 * with `requests[].agentId`, which for CLI usage rows is derived independently
 * from `assistant_usage_events.agent_id`. The two raw files are expected to
 * agree (REA-verified 2026-12-22 on sampled sessions) but the equality is NOT
 * enforced: any shape mismatch degrades to the honest empty state, never to a
 * wrong join.
 *
 * Reconciliation rule: the event envelope wins when present; the sibling
 * fallback applies otherwise; usage rows attribute requests on their own —
 * there is no precedence merge between the two sources.
 *
 * Shared-kind invariant: both sides go through `agentIdFor`, i.e.
 * `structuralIdFor("agent", raw)`. Redaction re-hashes non-id-shaped values
 * with the `id-` kind (`safeStructuralId`), which is latent-only today because
 * the core output is already id-shaped; keep the raw values identical on both
 * sides if that ever changes.
 */
export function subagentInvocations(events: readonly RawSessionStateEvent[]): {
  invocations: SubagentInvocation[];
  count: number;
  truncated: boolean;
} {
  const invocations: SubagentInvocation[] = [];
  let count = 0;
  const fallbackOccurrences = new Map<string, number>();
  const agentIdByToolCallId = new Map<string, string>();
  for (const event of events) {
    if (typeof event.type !== "string" || !event.type.startsWith("subagent.")) continue;
    const agentId = nonEmpty(event.agentId);
    const toolCallId = nonEmpty(event.subagent?.toolCallId);
    if (agentId === null || toolCallId === null) continue;
    if (!agentIdByToolCallId.has(toolCallId)) agentIdByToolCallId.set(toolCallId, agentId);
  }
  for (const event of events) {
    const status: SubagentInvocationStatus | null =
      event.type === "subagent.started"
        ? "started"
        : event.type === "subagent.completed"
          ? "completed"
          : event.type === "subagent.failed"
            ? "failed"
            : null;
    if (status === null) continue;
    count += 1;
    if (invocations.length >= SUBAGENT_INVOCATION_CAP) continue;
    const subagent = event.subagent;
    const rawId =
      nonEmpty(event.id) ??
      nonEmpty(subagent?.toolCallId) ??
      fallbackSubagentEventIdentity(event, fallbackOccurrences);
    const name = nonEmpty(subagent?.agentName);
    const displayName = nonEmpty(subagent?.agentDisplayName);
    const parentToolCallId = nonEmpty(subagent?.parentToolCallId);
    const toolCallId = nonEmpty(subagent?.toolCallId);
    const rawAgentId =
      nonEmpty(event.agentId) ??
      (toolCallId === null ? null : (agentIdByToolCallId.get(toolCallId) ?? null));
    invocations.push({
      id: structuralIdFor("subagent", rawId),
      name: name === null ? null : asRedactable(name),
      displayName: displayName === null ? null : asRedactable(displayName),
      status,
      totalTokens: finiteOrNull(subagent?.totalTokens),
      totalToolCalls: finiteOrNull(subagent?.totalToolCalls),
      durationMs: finiteOrNull(subagent?.durationMs),
      parentToolCallId:
        parentToolCallId === null ? null : structuralIdFor("tool", parentToolCallId),
      ...(rawAgentId === null ? {} : { agentId: agentIdFor(rawAgentId) }),
    });
  }
  return {
    invocations,
    count,
    truncated: count > invocations.length,
  };
}

/**
 * Stable fallback identity for a subagent event without `event.id` /
 * `toolCallId`: timestamp + 1-based occurrence among events sharing that
 * timestamp. Inserting an earlier event with a different timestamp never
 * changes later events' ids; the caller hashes through the DR-3 id rule.
 */
function fallbackSubagentEventIdentity(
  event: RawSessionStateEvent,
  occurrences: Map<string, number>,
): string {
  const timestamp =
    event.timestamp !== undefined
      ? String(event.timestamp)
      : event.occurredAt !== undefined && event.occurredAt.length > 0
        ? event.occurredAt
        : "no-timestamp";
  const index = (occurrences.get(timestamp) ?? 0) + 1;
  occurrences.set(timestamp, index);
  return `${timestamp}-subagent-${index}`;
}

/** Session-state -> session accumulator key resolver (card 019 Phase 3). */
function buildSessionKeyResolver(
  sessions: ReadonlyMap<string, SessionAccumulator>,
  sessionIds: ReadonlyMap<string, string>,
): (value: string | undefined) => string | undefined {
  const aliasToId = buildSessionAliasMap(sessions, sessionIds);
  const keyById = new Map<string, string>();
  for (const [key, id] of sessionIds) keyById.set(id, key);
  return (value: string | undefined): string | undefined => {
    if (value === undefined || value.length === 0) return undefined;
    for (const candidate of idAliases(value)) {
      const id = aliasToId.get(candidate);
      if (id === undefined) continue;
      const key = keyById.get(id);
      if (key !== undefined) return key;
    }
    return undefined;
  };
}

/**
 * Core-only fallback for the native CLI context limit (card 019 Phase 3).
 *
 * The adapter's `contextTokenLimitFromEvents` (`src/adapter/index.ts`) is the
 * authoritative first-finite-`usage_info.tokenLimit`-else-`usage_record`
 * extraction and populates `RawSessionStateSession.contextTokenLimit`; this
 * helper runs only when that adapter value is absent (hand-built records).
 * Both paths are pinned by the session-state fixture legs.
 */
function contextLimitFromState(state: RawSessionStateSession): number | null {
  const explicit = finiteOrNull(state.contextTokenLimit);
  if (explicit !== null && explicit > 0) return explicit;
  let tokenLimit: number | null = null;
  let maxPrompt: number | null = null;
  for (const event of state.events) {
    if (event.type === "session.usage_info" && tokenLimit === null) {
      const value = finiteOrNull(event.usageInfo?.tokenLimit);
      if (value !== null && value > 0) tokenLimit = value;
    } else if (event.type === "session.usage_record" && maxPrompt === null) {
      const value = finiteOrNull(event.usageRecord?.usage?.maxPromptTokens);
      if (value !== null && value > 0) maxPrompt = value;
    }
  }
  return tokenLimit ?? maxPrompt;
}

/**
 * CLI context-split / compaction projection (card 019 Phase 6).
 *
 * Policy choice: the LAST `session.shutdown` event wins because shutdown
 * events are progressive snapshots of the same session's context split and the
 * most recent snapshot is authoritative. This is deliberately DIFFERENT from
 * the P3 first-wins rule for `contextTokenLimit`: limits are immutable
 * model/config facts first observed in `usage_info`/`usage_record`, whereas
 * shutdown splits evolve over a session. `compactionCount` counts
 * `session.compaction_complete` events only (a started-but-never-completed
 * compaction did not compact the prompt). Each split field is a finite number
 * or `null` when absent/non-finite (DR-11); no body content is read (DR-2).
 */
export function contextSplitFromEvents(events: readonly RawSessionStateEvent[]): {
  contextSplit: ContextSplit | null;
  compactionCount: number;
} {
  let contextSplit: ContextSplit | null = null;
  let compactionCount = 0;
  for (const event of events) {
    if (event.type === "session.shutdown") {
      const shutdown = event.shutdown ?? {};
      contextSplit = {
        systemTokens: finiteOrNull(shutdown.systemTokens),
        conversationTokens: finiteOrNull(shutdown.conversationTokens),
        toolDefinitionsTokens: finiteOrNull(shutdown.toolDefinitionsTokens),
      };
    } else if (event.type === "session.compaction_complete") {
      compactionCount += 1;
    }
  }
  return { contextSplit, compactionCount };
}

/**
 * Apply session-state CLI enrichment to the matching session accumulators
 * (card 019 Phase 3): native context limit, subagent invocations, and the
 * persisted `session.title_changed` title only when no title was recorded.
 * Card 019 Phase 6 adds the last shutdown context split + compaction count.
 */
function applySessionStateEnrichment(
  sessionState: readonly RawSessionStateSession[],
  sessions: ReadonlyMap<string, SessionAccumulator>,
  sessionIds: ReadonlyMap<string, string>,
): void {
  if (sessionState.length === 0) return;
  const keyFor = buildSessionKeyResolver(sessions, sessionIds);
  const eventsByKey = new Map<string, RawSessionStateEvent[]>();

  for (const state of sessionState) {
    const key = keyFor(state.sessionId);
    if (key === undefined) continue;
    const accumulator = sessions.get(key);
    if (accumulator === undefined) continue;
    if (accumulator.contextTokenLimit === null) {
      accumulator.contextTokenLimit = contextLimitFromState(state);
    }
    const bucket = eventsByKey.get(key);
    if (bucket === undefined) eventsByKey.set(key, [...state.events]);
    else bucket.push(...state.events);
  }

  for (const [key, events] of eventsByKey) {
    const accumulator = sessions.get(key);
    if (accumulator === undefined) continue;
    if (accumulator.title === null) {
      let stateTitle: string | null = null;
      for (const event of events) {
        if (event.type !== "session.title_changed") continue;
        const candidate = nonEmpty(event.titleChanged?.title);
        if (candidate !== null) stateTitle = candidate;
      }
      if (stateTitle !== null) {
        accumulator.title = asRedactable(stateTitle);
        accumulator.titleSource = "session-state";
      }
    }
    const projected = subagentInvocations(events);
    if (projected.count > 0) {
      accumulator.subagentInvocations = projected.invocations;
      accumulator.subagentInvocationCount = projected.count;
      accumulator.subagentInvocationsTruncated = projected.truncated;
    }
    const projectedSplit = contextSplitFromEvents(events);
    if (projectedSplit.contextSplit !== null) {
      accumulator.contextSplit = projectedSplit.contextSplit;
    }
    if (projectedSplit.contextSplit !== null || projectedSplit.compactionCount > 0) {
      accumulator.compactionCount = projectedSplit.compactionCount;
    }
  }
}

/** Canonical store key or `null` for an untagged/unknown raw value (DR-11). */
function storeKeyOrNull(value: string | undefined): StoreKey | null {
  return typeof value === "string" && (STORE_KEYS as readonly string[]).includes(value)
    ? (value as StoreKey)
    : null;
}

function storeRelativePath(store: RawStoreSession["store"]): string {
  switch (store) {
    case "agent-host":
      return "globalStorage/agent-host.db";
    case "copilot-chat":
      return "globalStorage/github.copilot-chat/session-store.db";
    case "copilot-cli":
      return ".copilot/session-store.db";
  }
}

function resolveSessionKey(
  row: RawRequestRow,
  sessions: ReadonlyMap<string, SessionAccumulator>,
  fileToSessionKey: ReadonlyMap<string, string>,
  storeAliasToSessionKey: ReadonlyMap<string, string>,
): string {
  if (typeof row.sessionId === "string" && row.sessionId.length > 0) {
    const byId = `id:${row.sessionId}`;
    if (sessions.has(byId)) return byId;
    const byStoreAlias = resolveStoreAliasSessionKey(row.sessionId, storeAliasToSessionKey);
    if (byStoreAlias !== undefined) return byStoreAlias;
  }
  // In-request metadata can name the owning session when the op-log root is
  // partial (census 2026-11-26: 3 real usage rows carry `metadata.sessionId`;
  // all match their file root, so this only rescues a missing root).
  const metadataSessionId = row.result?.metadata?.sessionId;
  if (typeof metadataSessionId === "string" && metadataSessionId.length > 0) {
    const byMetadata = `id:${metadataSessionId}`;
    if (sessions.has(byMetadata)) return byMetadata;
    const byMetadataAlias = resolveStoreAliasSessionKey(
      metadataSessionId,
      storeAliasToSessionKey,
    );
    if (byMetadataAlias !== undefined) return byMetadataAlias;
  }
  const byFile = fileToSessionKey.get(row.relativePath);
  if (byFile !== undefined) return byFile;
  if (typeof row.sessionId === "string" && row.sessionId.length > 0) return `id:${row.sessionId}`;
  if (typeof metadataSessionId === "string" && metadataSessionId.length > 0) {
    return `id:${metadataSessionId}`;
  }
  return `file:${row.relativePath}`;
}

/**
 * Resolve a value in default-chat `sdkSessionId` form (bare, `cli-<sdk>` or a
 * URI whose tail is the sdk id) to the owning session accumulator key. Shared
 * by residual request rows and metadata session hints (card 014 Phase 2).
 */
function resolveStoreAliasSessionKey(
  value: string,
  aliasToSessionKey: ReadonlyMap<string, string>,
): string | undefined {
  for (const alias of idAliases(value)) {
    const key = aliasToSessionKey.get(alias);
    if (key !== undefined) return key;
  }
  return undefined;
}

function createSessionAccumulator(key: string, raw: RawSession): SessionAccumulator {
  return {
    key,
    workspaceHash: raw.workspaceHash,
    sessionId: nonEmpty(raw.sessionId),
    qualifiedId: null,
    sdkSessionIds: new Set<string>(),
    title: null,
    titleSource: null,
    originStore: storeKeyOrNull(raw.originStore),
    subagentInvocations: null,
    subagentInvocationCount: 0,
    subagentInvocationsTruncated: false,
    contextTokenLimit: null,
    contextSplit: null,
    compactionCount: null,
    storedSessionType: rawSessionTypeHint(raw),
    provider: null,
    hostType: null,
    creationDate: finiteOrNull(raw.creationDate),
    lastMessageDate: finiteOrNull(raw.lastMessageDate),
    initialLocation: null,
    requesterUsername: null,
    responderUsername: null,
    files: new Set<string>(),
  };
}

function mergeSessionAccumulator(accumulator: SessionAccumulator, raw: RawSession): void {
  if (accumulator.sessionId === null) accumulator.sessionId = nonEmpty(raw.sessionId);
  // Origin tagging is read-time metadata: the first tagged record wins and an
  // untagged record never clears a tagged one.
  if (accumulator.originStore === null) accumulator.originStore = storeKeyOrNull(raw.originStore);
  if (accumulator.storedSessionType === null) {
    accumulator.storedSessionType = rawSessionTypeHint(raw);
  }

  const title = nonEmpty(raw.customTitle);
  if (title !== null) {
    const shouldReplace =
      accumulator.title === null ||
      (raw.source === "class-a" && accumulator.titleSource !== "class-a");
    if (shouldReplace) {
      accumulator.title = asRedactable(title);
      accumulator.titleSource = raw.source;
    }
  }

  if (accumulator.initialLocation === null) {
    const location = nonEmpty(raw.initialLocation);
    if (location !== null) accumulator.initialLocation = asRedactable(location);
  }
  if (accumulator.requesterUsername === null) {
    const requester = nonEmpty(raw.requesterUsername);
    if (requester !== null) accumulator.requesterUsername = asRedactable(requester);
  }
  if (accumulator.responderUsername === null) {
    const responder = nonEmpty(raw.responderUsername);
    if (responder !== null) accumulator.responderUsername = asRedactable(responder);
  }

  accumulator.creationDate = minNullable(accumulator.creationDate, finiteOrNull(raw.creationDate));
  accumulator.lastMessageDate = maxNullable(
    accumulator.lastMessageDate,
    finiteOrNull(raw.lastMessageDate),
  );
}

function createRequestAccumulator(
  groupKey: string,
  sessionKey: string,
  row: RawRequestRow,
  usage: TokenUsage | null,
): RequestAccumulator {
  const accumulator: RequestAccumulator = {
    sessionKey,
    requestId: nonEmpty(row.requestId),
    groupKey,
    timestamp: finiteOrNull(row.timestamp),
    modelId: modelIdFromRow(row),
    agentId: agentIdFromRow(row),
    toolSignals: extractToolSignals(row),
    mcpSignals: extractMcpSignals(row),
    serviceSessionIdRaw: nonEmpty(row.result?.metadata?.sessionId),
    timing: {
      firstProgressMs: finiteOrNull(row.result?.timings?.firstProgress),
      totalElapsedMs: totalElapsed(row),
    },
    waitMs: finiteOrNull(row.timeSpentWaiting),
    usage,
    vote: finiteOrNull(row.vote),
    modelLimits: modelLimitsFromRow(row),
    contentPromptText: null,
    contentPromptParts: null,
    contentResponseEntries: null,
    contentToolCallRounds: null,
  };
  mergeRequestContent(accumulator, row);
  return accumulator;
}

function mergeRequestAccumulator(
  accumulator: RequestAccumulator,
  row: RawRequestRow,
  usage: TokenUsage | null,
): void {
  if (accumulator.timestamp === null) accumulator.timestamp = finiteOrNull(row.timestamp);
  if (accumulator.modelId === null) accumulator.modelId = modelIdFromRow(row);
  if (accumulator.agentId === null) accumulator.agentId = agentIdFromRow(row);
  accumulator.toolSignals = mergeToolSignals(accumulator.toolSignals, extractToolSignals(row));
  accumulator.mcpSignals = mergeMcpSignals(accumulator.mcpSignals, extractMcpSignals(row));
  if (accumulator.serviceSessionIdRaw === null) {
    accumulator.serviceSessionIdRaw = nonEmpty(row.result?.metadata?.sessionId);
  }

  if (accumulator.timing.firstProgressMs === null) {
    accumulator.timing.firstProgressMs = finiteOrNull(row.result?.timings?.firstProgress);
  }
  if (accumulator.timing.totalElapsedMs === null) {
    accumulator.timing.totalElapsedMs = totalElapsed(row);
  }
  if (accumulator.waitMs === null) accumulator.waitMs = finiteOrNull(row.timeSpentWaiting);
  if (accumulator.vote === null) accumulator.vote = finiteOrNull(row.vote);
  if (accumulator.modelLimits === null) accumulator.modelLimits = modelLimitsFromRow(row);

  accumulator.usage = mergeUsage(accumulator.usage, usage);
  mergeRequestContent(accumulator, row);
}

/**
 * First-non-null content merge (card 009 Phase 3).
 *
 * Each carrier is merged on its own so a snapshot and a later patch row can
 * contribute different parts of the content. Once a carrier is non-null a later
 * row NEVER clobbers it; an absent carrier, an empty array (`response: []`,
 * `toolCallRounds: []`, `parts: []`) or an empty string is treated as "no
 * content" (Phase 0 semantics), never as a real empty value.
 */
function mergeRequestContent(accumulator: RequestAccumulator, row: RawRequestRow): void {
  if (accumulator.contentPromptText === null) {
    accumulator.contentPromptText = promptTextFrom(row.message);
  }
  if (accumulator.contentPromptParts === null) {
    accumulator.contentPromptParts = promptPartsFrom(row.message);
  }
  if (accumulator.contentResponseEntries === null) {
    const entries = row.response;
    if (Array.isArray(entries) && entries.length > 0) {
      accumulator.contentResponseEntries = asRequestContent(entries);
    }
  }
  if (accumulator.contentToolCallRounds === null) {
    const rounds = row.result?.metadata?.toolCallRounds;
    if (Array.isArray(rounds) && rounds.length > 0) {
      accumulator.contentToolCallRounds = asRequestContent(rounds);
    }
  }
}

/**
 * Prompt body (§ 2.1): `message.text`, else the ordered `parts[].text` values
 * joined with a newline. An empty result means the row carried no prompt.
 */
function promptTextFrom(message: RawMessage | undefined): Redactable | null {
  const text = nonEmpty(message?.text);
  if (text !== null) return asRedactable(text);
  const parts = Array.isArray(message?.parts) ? message.parts : [];
  const joined = parts
    .map((part) => (typeof part === "object" && part !== null ? part.text : undefined))
    .filter((value): value is string => typeof value === "string" && value.length > 0)
    .join("\n");
  return joined.length > 0 ? asRedactable(joined) : null;
}

/**
 * Ordered prompt-parts summary (§ 2.1): kind plus body text where retained.
 * A parts array with no usable entry is treated as absent.
 */
function promptPartsFrom(message: RawMessage | undefined): RequestContentPart[] | null {
  const parts = Array.isArray(message?.parts) ? message.parts : [];
  const summary: RequestContentPart[] = [];
  for (const part of parts) {
    if (typeof part !== "object" || part === null) continue;
    const kind = nonEmpty(part.kind);
    const text = nonEmpty(part.text);
    if (kind === null && text === null) continue;
    summary.push({ kind, text: text === null ? null : asRedactable(text) });
  }
  return summary.length > 0 ? summary : null;
}

/** `result.timings.totalElapsed` wins; the top-level `elapsedMs` is the fallback. */
function totalElapsed(row: RawRequestRow): number | null {
  return finiteOrNull(row.result?.timings?.totalElapsed) ?? finiteOrNull(row.elapsedMs);
}

function materializeRequest(accumulator: RequestAccumulator, sessionId: string): Request {
  const toolIds = capToolIds(accumulator.toolSignals.toolIds ?? []);
  const mcpIds = capMcpIds(accumulator.mcpSignals.mcpServerIds ?? []);
  const rawServiceId = accumulator.serviceSessionIdRaw;
  // Card 017 Phase 5: the service key is id-rule safe and null when it equals
  // the owning session id; it never becomes a parent/child edge.
  const serviceSessionId =
    rawServiceId === null || rawServiceId === sessionId
      ? null
      : structuralIdFor("service", rawServiceId);
  return {
    id: requestIdFor(accumulator),
    sessionId,
    timestamp: accumulator.timestamp,
    modelId: accumulator.modelId ?? UNKNOWN_MODEL,
    agentId: accumulator.agentId,
    toolCallRoundCount: accumulator.toolSignals.toolCallRoundCount ?? 0,
    toolCallCount: accumulator.toolSignals.toolCallCount ?? 0,
    toolInvocationCount: accumulator.toolSignals.toolInvocationCount ?? 0,
    toolIds: toolIds.toolIds,
    toolIdCount: toolIds.toolIdCount,
    toolIdsTruncated: toolIds.toolIdsTruncated,
    mcpServerIds: mcpIds.mcpServerIds,
    mcpServerCount: mcpIds.mcpServerIdCount,
    mcpServerIdsTruncated: mcpIds.mcpServerIdsTruncated,
    serviceSessionId,
    timing: {
      firstProgressMs: accumulator.timing.firstProgressMs,
      totalElapsedMs: accumulator.timing.totalElapsedMs,
    },
    waitMs: accumulator.waitMs,
    usage: accumulator.usage,
    vote: accumulator.vote,
    ...(accumulator.modelLimits === null ? {} : { modelLimits: accumulator.modelLimits }),
    content: materializeRequestContent(accumulator),
  };
}

/**
 * Emit the merged content, or `null` when no carrier contributed anything.
 * Absent carriers become empty arrays; reasoning bodies are derived from the
 * merged response entries and rounds (the two verified carriers, § 2.5).
 */
function materializeRequestContent(accumulator: RequestAccumulator): RequestContent | null {
  if (
    accumulator.contentPromptText === null &&
    accumulator.contentPromptParts === null &&
    accumulator.contentResponseEntries === null &&
    accumulator.contentToolCallRounds === null
  ) {
    return null;
  }
  const responseEntries = accumulator.contentResponseEntries ?? [];
  const toolCallRounds = accumulator.contentToolCallRounds ?? [];
  return {
    promptText: accumulator.contentPromptText,
    promptParts: accumulator.contentPromptParts ?? [],
    responseEntries,
    toolCallRounds,
    reasoningText: reasoningTextFrom(responseEntries, toolCallRounds),
  };
}

/** Reasoning bodies in source order: `thinking` entries first, then rounds. */
function reasoningTextFrom(
  entries: readonly RequestContentEntry[],
  rounds: readonly RequestContentRound[],
): Redactable[] {
  const texts: Redactable[] = [];
  for (const entry of entries) {
    if (entry.kind !== "thinking") continue;
    const text = textCarrier(entry.value);
    if (text !== null) texts.push(asRedactable(text));
  }
  for (const round of rounds) {
    const text = textCarrier(round.thinking?.text);
    if (text !== null) texts.push(asRedactable(text));
  }
  return texts;
}

/** `RawTextCarrier`: a non-empty string is text; the verified `[]` is absence. */
function textCarrier(value: unknown): string | null {
  return typeof value === "string" && value.length > 0 ? value : null;
}

/* ---------------------------- card 015 Phase 2: virtual turn requests */

/**
 * J3 window (probe 576/625): the ONLY permitted cross-source correlation. A
 * usage row and an event share a turn only within this distance; rows outside
 * it stay metric-only and are never step-attributed.
 */
const USAGE_EVENT_WINDOW_MS = 1000;

/** One `events.jsonl` agent turn, grouped by the events' own handles. */
interface EventTurn {
  events: RawSessionStateEvent[];
  steps: RequestContentStep[];
  /** Finite timestamps of the step-producing events (J3 anchors). */
  anchors: number[];
}

/** One J1 turn group: every usage row carrying the same `turn_index`. */
interface TurnUsageBucket {
  turnIndex: number;
  rows: RawStoreUsageEvent[];
  timestamps: number[];
  steps: RequestContentStep[];
}

interface VirtualTurnPlan {
  /** Session keys whose per-usage-row requests are replaced. */
  suppressedSessionKeys: Set<string>;
  requestsBySessionKey: Map<string, Request[]>;
  stats: VirtualTurnStats;
}

/**
 * Build one virtual request per J1 turn group (card 015 Phase 2).
 *
 * Rules, in order:
 * - inputs are the adapter's own records: `result.sessionState` (events) and
 *   `stores.usageEvents` (J1 rows). Nothing else is read: the `turns` table
 *   stays unread and `session.usage_record` is never a metric source.
 * - a session takes part only when at least one of its event-turns yields a
 *   step; a content-free session keeps today's per-usage-row requests
 *   byte-identically (DR-11 fallback).
 * - usage rows are grouped by `turnIndex` (J1: 625/625 in the probe). A row
 *   without a numeric `turnIndex`, or a per-row request count that does not
 *   match the row count, sends the whole session back to the fallback (never a
 *   silent drop, never a double count).
 * - an event-turn attaches to the nearest turn group whose usage rows are
 *   within {@link USAGE_EVENT_WINDOW_MS} of one of its step timestamps
 *   (J3: 576/625), at most once. `events.turnId` is an agent-turn handle and is
 *   NEVER compared with `turn_index`; J2 (`event_id` <-> `events.id`) is unused.
 * - the turn's usage is the SUM of its rows, so totals over the virtual requests
 *   equal the pre-change totals; `content.usageRows` is the honesty label.
 * - a turn without an attached event-turn keeps `content: null` (metrics intact,
 *   honest empty state); unattached event-turns are counted, never displayed.
 */
function buildVirtualTurnRequests(
  result: AdapterScanResult,
  sessions: ReadonlyMap<string, SessionAccumulator>,
  sessionIds: ReadonlyMap<string, string>,
  accumulatorCountBySession: ReadonlyMap<string, number>,
): VirtualTurnPlan | undefined {
  const sessionState = result.sessionState ?? [];
  const usageEvents = result.stores?.usageEvents ?? [];
  if (sessionState.length === 0 || usageEvents.length === 0) return undefined;

  const aliasToId = buildSessionAliasMap(sessions, sessionIds);
  const keyById = new Map<string, string>();
  for (const [key, id] of sessionIds) keyById.set(id, key);
  const keyFor = (value: string | undefined): string | undefined => {
    if (value === undefined || value.length === 0) return undefined;
    for (const candidate of idAliases(value)) {
      const id = aliasToId.get(candidate);
      if (id === undefined) continue;
      const key = keyById.get(id);
      if (key !== undefined) return key;
    }
    return undefined;
  };

  const eventsBySession = new Map<string, RawSessionStateEvent[]>();
  for (const entry of sessionState) {
    const key = keyFor(entry.sessionId);
    if (key === undefined || entry.events.length === 0) continue;
    const bucket = eventsBySession.get(key);
    if (bucket === undefined) eventsBySession.set(key, [...entry.events]);
    else bucket.push(...entry.events);
  }

  const usageBySession = new Map<string, RawStoreUsageEvent[]>();
  for (const usage of usageEvents) {
    const key = keyFor(usage.sessionId);
    if (key === undefined) continue;
    const bucket = usageBySession.get(key);
    if (bucket === undefined) usageBySession.set(key, [usage]);
    else bucket.push(usage);
  }

  const stats: VirtualTurnStats = {
    sessions: 0,
    turns: 0,
    usageRows: 0,
    attachedRows: 0,
    metricOnlyRows: 0,
    unattachedEventTurns: 0,
    fallbackSessions: 0,
  };
  const suppressedSessionKeys = new Set<string>();
  const requestsBySessionKey = new Map<string, Request[]>();

  for (const [sessionKey, events] of eventsBySession) {
    const rows = usageBySession.get(sessionKey);
    if (rows === undefined || rows.length === 0) continue;

    const eventTurns = eventTurnsFrom(events).filter((turn) => turn.steps.length > 0);
    if (eventTurns.length === 0) continue;

    const buckets: TurnUsageBucket[] = [];
    if (!groupUsageByTurn(rows, buckets)) {
      stats.fallbackSessions += 1;
      continue;
    }
    // Double-count guard: every usage row must have exactly one per-row request
    // to replace; anything else keeps today's rows (never a silent drop).
    if ((accumulatorCountBySession.get(sessionKey) ?? 0) !== rows.length) {
      stats.fallbackSessions += 1;
      continue;
    }

    const anchors = eventTurns.flatMap((turn) => turn.anchors);
    let unattached = 0;
    for (const turn of eventTurns) {
      const target = nearestTurnBucket(turn.anchors, buckets);
      if (target === null) {
        unattached += 1;
        continue;
      }
      target.steps.push(...turn.steps);
    }

    let attached = 0;
    let metricOnly = 0;
    for (const bucket of buckets) {
      for (const row of bucket.rows) {
        if (anchorsWithinWindow(usageRowTimestamp(row), anchors)) attached += 1;
        else metricOnly += 1;
      }
    }

    const sessionId = sessionIds.get(sessionKey) ?? `session-${hash8(sessionKey)}`;
    const requests = buckets
      .sort((left, right) => left.turnIndex - right.turnIndex)
      .map((bucket) => virtualTurnRequest(sessionKey, sessionId, bucket));

    suppressedSessionKeys.add(sessionKey);
    requestsBySessionKey.set(sessionKey, requests);
    stats.sessions += 1;
    stats.turns += requests.length;
    stats.usageRows += rows.length;
    stats.attachedRows += attached;
    stats.metricOnlyRows += metricOnly;
    stats.unattachedEventTurns += unattached;
  }

  return { suppressedSessionKeys, requestsBySessionKey, stats };
}

/**
 * Group the session's usage rows by `turn_index` (J1). Returns `false` when any
 * row has no integer `turnIndex`: the caller then keeps today's rows instead of
 * inventing a group.
 */
function groupUsageByTurn(
  rows: readonly RawStoreUsageEvent[],
  buckets: TurnUsageBucket[],
): boolean {
  const byTurnIndex = new Map<number, TurnUsageBucket>();
  for (const row of rows) {
    const turnIndex = row.turnIndex;
    if (typeof turnIndex !== "number" || !Number.isInteger(turnIndex)) return false;
    let bucket = byTurnIndex.get(turnIndex);
    if (bucket === undefined) {
      bucket = { turnIndex, rows: [], timestamps: [], steps: [] };
      byTurnIndex.set(turnIndex, bucket);
      buckets.push(bucket);
    }
    bucket.rows.push(row);
  }
  for (const bucket of buckets) {
    bucket.rows = sortUsageRows(bucket.rows);
    bucket.timestamps = bucket.rows.map(usageRowTimestamp).filter(isFiniteNumber);
  }
  return true;
}

/** Deterministic row order inside one turn: timestamp, then a structural tiebreak. */
function sortUsageRows(rows: readonly RawStoreUsageEvent[]): RawStoreUsageEvent[] {
  return [...rows].sort((left, right) => {
    const leftTime = usageRowTimestamp(left);
    const rightTime = usageRowTimestamp(right);
    if (leftTime !== rightTime) {
      if (leftTime === null) return 1;
      if (rightTime === null) return -1;
      return leftTime - rightTime;
    }
    return usageRowIdentity(left).localeCompare(usageRowIdentity(right));
  });
}

/** Content-free structural identity of one usage row (never user text). */
function usageRowIdentity(row: RawStoreUsageEvent): string {
  return [
    row.eventId ?? "",
    row.agentId ?? "",
    row.model ?? "",
    row.createdAt ?? "",
    row.inputTokens ?? "",
    row.outputTokens ?? "",
    row.cacheReadTokens ?? "",
    row.reasoningTokens ?? "",
  ].join("|");
}

function usageRowTimestamp(row: RawStoreUsageEvent): number | null {
  const createdAt = row.createdAt;
  if (createdAt === undefined || createdAt.length === 0) return null;
  const parsed = Date.parse(createdAt);
  return Number.isFinite(parsed) ? parsed : null;
}

/** Nearest J3-compatible turn group; ties break on the lower `turnIndex`. */
function nearestTurnBucket(
  anchors: readonly number[],
  buckets: readonly TurnUsageBucket[],
): TurnUsageBucket | null {
  let best: TurnUsageBucket | null = null;
  let bestDistance = Number.POSITIVE_INFINITY;
  for (const bucket of buckets) {
    for (const anchor of anchors) {
      for (const timestamp of bucket.timestamps) {
        const distance = Math.abs(anchor - timestamp);
        if (distance > USAGE_EVENT_WINDOW_MS) continue;
        const closer = distance < bestDistance;
        const tiedLower =
          distance === bestDistance && best !== null && bucket.turnIndex < best.turnIndex;
        if (closer || tiedLower) {
          best = bucket;
          bestDistance = distance;
        }
      }
    }
  }
  return best;
}

/** `true` when some anchor is inside the J3 window of the timestamp. */
function anchorsWithinWindow(timestamp: number | null, anchors: readonly number[]): boolean {
  if (timestamp === null) return false;
  for (const anchor of anchors) {
    if (Math.abs(anchor - timestamp) <= USAGE_EVENT_WINDOW_MS) return true;
  }
  return false;
}

/**
 * One virtual turn request. `timing.firstProgressMs` stays `null` (store usage
 * rows carry no first-progress anchor); elapsed stays a SUM so the per-session
 * total mass is preserved.
 *
 * `waitMs` is the turn's MAX row wait, never the SUM (card 015 fix P1-1): a
 * 27-row turn must not fabricate a p90 above the default 30 s budget from
 * unrelated per-row waits. `usageByModel` preserves the token breakdown when
 * the turn spans models (P1-2); `modelId` keeps the first row for back-compat.
 */
function virtualTurnRequest(
  sessionKey: string,
  sessionId: string,
  bucket: TurnUsageBucket,
): Request {
  const timestamp = bucket.timestamps.length === 0 ? null : Math.min(...bucket.timestamps);
  const modelId =
    bucket.rows.map((row) => nonEmpty(row.model)).find((value) => value !== null) ??
    UNKNOWN_MODEL;
  const usage = sumUsageRows(bucket.rows);
  const elapsed = sumPresent(bucket.rows.map((row) => finiteOrNull(row.durationMs)));
  const wait = maxPresent(bucket.rows.map((row) => finiteOrNull(row.timeToFirstTokenMs)));
  const usageByModel = modelUsageVector(bucket.rows);
  // Card 022 P2: attribute the turn only when every agent-bearing usage row
  // agrees on one raw agent id (same `agentIdFor` rule as request rows).
  // Mixed-agent turns stay `null` so the subagent filter never over-claims.
  const turnAgentIds = new Set<string>();
  for (const row of bucket.rows) {
    const rowAgentId = nonEmpty(row.agentId);
    if (rowAgentId !== null) turnAgentIds.add(rowAgentId);
  }
  const turnAgentId =
    turnAgentIds.size === 1 ? agentIdFor([...turnAgentIds][0]) : null;
  const content: RequestContent | null =
    bucket.steps.length === 0
      ? null
      : {
          promptText: null,
          promptParts: [],
          responseEntries: [],
          toolCallRounds: [],
          reasoningText: [],
          steps: bucket.steps,
          usageRows: bucket.rows.length,
        };
  return {
    id: virtualTurnRequestId(sessionKey, bucket.turnIndex, bucket.rows),
    sessionId,
    timestamp,
    modelId,
    timing: { firstProgressMs: null, totalElapsedMs: elapsed },
    waitMs: wait,
    usage,
    vote: null,
    // Store-derived virtual turns carry no workbench chat tools; the agent id
    // is attributed only when the whole turn belongs to one agent (card 022 P2).
    agentId: turnAgentId,
    toolCallRoundCount: 0,
    toolCallCount: 0,
    toolInvocationCount: 0,
    toolIds: [],
    toolIdCount: 0,
    toolIdsTruncated: false,
    mcpServerIds: [],
    mcpServerCount: 0,
    mcpServerIdsTruncated: false,
    serviceSessionId: null,
    ...(usageByModel === undefined ? {} : { usageByModel }),
    content,
  };
}

/**
 * Per-model SUM vector for one turn group, or `undefined` when the rows share a
 * single model (the request's own `modelId` + `usage` then stay sufficient).
 * Structural counters only; never content.
 */
function modelUsageVector(rows: readonly RawStoreUsageEvent[]): RequestModelUsage[] | undefined {
  const byModel = new Map<string, RawStoreUsageEvent[]>();
  for (const row of rows) {
    const modelId = nonEmpty(row.model) ?? UNKNOWN_MODEL;
    const bucket = byModel.get(modelId);
    if (bucket === undefined) byModel.set(modelId, [row]);
    else bucket.push(row);
  }
  if (byModel.size < 2) return undefined;
  const vector: RequestModelUsage[] = [];
  for (const [modelId, modelRows] of byModel) {
    const usage = sumUsageRows(modelRows);
    if (usage !== null) vector.push({ modelId, usage });
  }
  return vector.length < 2 ? undefined : vector;
}

/** Largest finite present value, or `null` when none was reported. */
function maxPresent(values: readonly (number | null)[]): number | null {
  let max: number | null = null;
  for (const value of values) {
    if (value === null) continue;
    if (max === null || value > max) max = value;
  }
  return max;
}

/**
 * Deterministic virtual request id (card 015 Phase 2, SC6).
 *
 * Derivation: `turn-<sha256(session key | turnIndex | first contributing usage
 * event_id)[0..16]>`. Two scans of unchanged storage produce the same string,
 * and it matches `/^[A-Za-z0-9._-]{1,128}$/` (DR-3), so it passes the id gate
 * verbatim. The event id comes from the turn's deterministically ordered rows;
 * a row without one contributes the empty string.
 */
function virtualTurnRequestId(
  sessionKey: string,
  turnIndex: number,
  rows: readonly RawStoreUsageEvent[],
): string {
  const firstEventId =
    rows.map((row) => nonEmpty(row.eventId)).find((value) => value !== null) ?? "";
  const identity = `${sessionKey}|turn:${turnIndex}|${firstEventId}`;
  return `turn-${createHash("sha256").update(identity, "utf8").digest("hex").slice(0, 16)}`;
}

/**
 * SUM of the group's usage counters, total-preserving: each row contributes the
 * effective total `computeTokenTotal` used per row before aggregation, so the
 * session total is identical to the pre-change one.
 */
function sumUsageRows(rows: readonly RawStoreUsageEvent[]): TokenUsage | null {
  if (rows.length === 0) return null;
  const promptTokens = sumPresent(rows.map((row) => finiteOrNull(row.inputTokens)));
  const outputTokens = sumPresent(rows.map((row) => finiteOrNull(row.outputTokens)));
  const cachedTokens = sumPresent(rows.map((row) => finiteOrNull(row.cacheReadTokens)));
  const reasoningTokens = sumPresent(rows.map((row) => finiteOrNull(row.reasoningTokens)));
  let totalTokens = 0;
  let seen = false;
  for (const row of rows) {
    const input = finiteOrNull(row.inputTokens);
    const output = finiteOrNull(row.outputTokens);
    if (input === null && output === null) continue;
    totalTokens += (input ?? 0) + (output ?? 0);
    seen = true;
  }
  if (
    promptTokens === null &&
    outputTokens === null &&
    !seen &&
    cachedTokens === null &&
    reasoningTokens === null
  ) {
    return null;
  }
  return {
    promptTokens,
    outputTokens,
    totalTokens: seen ? totalTokens : null,
    cachedTokens,
    reasoningTokens,
  };
}

/**
 * Group the session's events into event-turns by the events' OWN handles:
 * `assistant.turn_start`/`turn_end` and `tool.execution_start` carry `turnId`;
 * `user.message` carries `turnId`. `assistant.message` and
 * `tool.execution_complete` carry no turn handle, so they join the open turn in
 * file order (within-source only, never cross-source inference). Out-of-scope
 * types are ignored (DR-11).
 */
function eventTurnsFrom(events: readonly RawSessionStateEvent[]): EventTurn[] {
  const turns: EventTurn[] = [];
  const byTurnId = new Map<string, EventTurn>();
  // Session-level tool pairing (card 015 fix P2-5): a completion in a later
  // turn still enriches its start, so a cross-turn tool is ONE step in the
  // start's turn instead of two fragments.
  const toolSteps = new Map<string, RequestContentStep>();
  let current: EventTurn | null = null;

  const create = (): EventTurn => {
    const turn: EventTurn = { events: [], steps: [], anchors: [] };
    turns.push(turn);
    return turn;
  };
  const open = (turnId: string | undefined): EventTurn => {
    const handle = nonEmpty(turnId);
    if (handle !== null) {
      const existing = byTurnId.get(handle);
      if (existing !== undefined) {
        current = existing;
        return existing;
      }
      const created = create();
      byTurnId.set(handle, created);
      current = created;
      return created;
    }
    if (current === null) current = create();
    return current;
  };

  for (const event of events) {
    switch (event.type) {
      case "system.message":
        open(event.systemMessage?.turnId).events.push(event);
        break;
      case "user.message":
        open(event.userMessage?.turnId).events.push(event);
        break;
      case "assistant.turn_start":
        open(event.turn?.turnId).events.push(event);
        break;
      case "assistant.turn_end":
        open(event.turn?.turnId).events.push(event);
        break;
      case "tool.execution_start":
        open(event.toolExecution?.turnId).events.push(event);
        break;
      case "assistant.message":
      case "tool.execution_complete":
        open(undefined).events.push(event);
        break;
      default:
        break;
    }
  }

  for (const turn of turns) {
    const collected = stepsFromEventTurn(turn.events, toolSteps);
    turn.steps = collected.steps;
    turn.anchors = collected.anchors;
  }
  return turns;
}

/**
 * Ordered steps of one event-turn, plus the J3 anchor timestamps of the events
 * that produced them. A tool `start`/`complete` pair with the same
 * `toolCallId` becomes ONE step (the completion enriches the start).
 */
function stepsFromEventTurn(
  events: readonly RawSessionStateEvent[],
  toolSteps: Map<string, RequestContentStep>,
): {
  steps: RequestContentStep[];
  anchors: number[];
} {
  const steps: RequestContentStep[] = [];
  const anchors: number[] = [];

  for (const event of events) {
    const timestamp = eventTimestamp(event);
    switch (event.type) {
      case "system.message": {
        const text = nonEmpty(event.systemMessage?.content);
        if (text === null) break;
        steps.push(
          contentStep(event, "system", timestamp, asRedactable(text), null, null, null, null),
        );
        if (timestamp !== null) anchors.push(timestamp);
        break;
      }
      case "user.message": {
        const text = nonEmpty(event.userMessage?.content);
        if (text === null) break;
        steps.push(
          contentStep(event, "user", timestamp, asRedactable(text), null, null, null, null),
        );
        if (timestamp !== null) anchors.push(timestamp);
        break;
      }
      case "assistant.message": {
        const text = nonEmpty(event.assistantMessage?.content);
        const reasoning = nonEmpty(event.assistantMessage?.reasoningText);
        if (text === null && reasoning === null) break;
        steps.push(
          contentStep(
            event,
            "assistant",
            timestamp,
            text === null ? null : asRedactable(text),
            reasoning === null ? null : asRedactable(reasoning),
            null,
            null,
            null,
          ),
        );
        if (timestamp !== null) anchors.push(timestamp);
        break;
      }
      case "tool.execution_start": {
        const execution = event.toolExecution;
        if (execution === undefined) break;
        const toolName = nonEmpty(execution.toolName);
        steps.push(
          contentStep(
            event,
            "tool",
            timestamp,
            null,
            null,
            toolName === null ? null : asRedactable(toolName),
            toolArgumentsText(execution.arguments),
            null,
          ),
        );
        const toolCallId = nonEmpty(execution.toolCallId);
        const created = steps[steps.length - 1];
        if (toolCallId !== null && created !== undefined && !toolSteps.has(toolCallId)) {
          toolSteps.set(toolCallId, created);
        }
        if (timestamp !== null) anchors.push(timestamp);
        break;
      }
      case "tool.execution_complete": {
        const execution = event.toolExecution;
        if (execution === undefined) break;
        const text = toolResultText(execution);
        const success = typeof execution.success === "boolean" ? execution.success : null;
        const toolName = nonEmpty(execution.toolName);
        const toolCallId = nonEmpty(execution.toolCallId);
        // Session-level pairing: the start may live in an EARLIER event-turn.
        const paired = toolCallId === null ? undefined : toolSteps.get(toolCallId);
        if (paired !== undefined) {
          // Enrich the start's step IN PLACE (it stays in the start's turn);
          // this turn contributes no fragment.
          paired.text = text === null ? paired.text : asRedactable(text);
          paired.toolSuccess = success;
          paired.toolName =
            paired.toolName ?? (toolName === null ? null : asRedactable(toolName));
          paired.toolArguments =
            paired.toolArguments ?? toolArgumentsText(execution.arguments);
          // The completion is still a content-bearing event (it carries the
          // outcome), so its timestamp remains a J3 anchor for THIS turn.
          if (timestamp !== null) anchors.push(timestamp);
          break;
        }
        const fragment = contentStep(
          event,
          "tool",
          timestamp,
          text === null ? null : asRedactable(text),
          null,
          toolName === null ? null : asRedactable(toolName),
          toolArgumentsText(execution.arguments),
          success,
        );
        steps.push(fragment);
        if (toolCallId !== null && !toolSteps.has(toolCallId)) {
          toolSteps.set(toolCallId, fragment);
        }
        if (timestamp !== null) anchors.push(timestamp);
        break;
      }
      default:
        break;
    }
  }
  return { steps, anchors };
}

function contentStep(
  event: RawSessionStateEvent,
  role: RequestContentStep["role"],
  timestamp: number | null,
  text: Redactable | null,
  reasoningText: Redactable | null,
  toolName: Redactable | null,
  toolArguments: Redactable | null,
  toolSuccess: boolean | null,
): RequestContentStep {
  return {
    id: nonEmpty(event.id),
    role,
    timestamp,
    text,
    reasoningText,
    toolName,
    toolArguments,
    toolSuccess,
  };
}

/** Envelope timestamp in epoch ms: `timestamp` first, then `occurredAt`. */
function eventTimestamp(event: RawSessionStateEvent): number | null {
  const raw = event.timestamp;
  if (typeof raw === "number" && Number.isFinite(raw)) return raw;
  if (typeof raw === "string" && raw.length > 0) {
    const parsed = Date.parse(raw);
    if (Number.isFinite(parsed)) return parsed;
  }
  const occurredAt = event.occurredAt;
  if (typeof occurredAt === "string" && occurredAt.length > 0) {
    const parsed = Date.parse(occurredAt);
    if (Number.isFinite(parsed)) return parsed;
  }
  return null;
}

/** `arguments` serialized as JSON; an already-string carrier is kept verbatim. */
function toolArgumentsText(value: unknown): Redactable | null {
  if (value === undefined || value === null) return null;
  if (typeof value === "string") return value.length > 0 ? asRedactable(value) : null;
  try {
    const serialized = JSON.stringify(value);
    return typeof serialized === "string" && serialized.length > 0
      ? asRedactable(serialized)
      : null;
  } catch {
    return null;
  }
}

/** Completion text: result content, else detailed content, else the error. */
function toolResultText(execution: RawSessionStateToolExecution): string | null {
  const result = execution.result;
  const content = nonEmpty(result?.content);
  if (content !== null) return content;
  const detailed = nonEmpty(result?.detailedContent);
  if (detailed !== null) return detailed;
  const structured = result?.structuredContent;
  if (structured !== undefined && structured !== null) {
    try {
      const serialized = JSON.stringify(structured);
      if (typeof serialized === "string" && serialized.length > 0) return serialized;
    } catch {
      // Fall through to the error carrier; a drifted shape must not throw.
    }
  }
  return nonEmpty(execution.error?.message) ?? nonEmpty(execution.error?.code);
}

function materializeSession(
  accumulator: SessionAccumulator,
  id: string,
  sessionRequests: readonly Request[],
  diagnostics: readonly CoreDiagnostic[],
  projectPath: string | null,
  links: SessionLinks,
  toolIdUniverse: ReadonlySet<string>,
  mcpIdUniverse: ReadonlySet<string>,
): Session {
  const requestTimestamps = sessionRequests
    .map((request) => request.timestamp)
    .filter(isFiniteNumber);
  const resolvedChildren = links.childrenOf.get(id);
  const unresolvedChildren = links.unresolvedOf.get(id);
  const childIds = [
    ...new Set([...(resolvedChildren ?? []), ...(unresolvedChildren ?? [])]),
  ].sort();
  const cappedToolIds = capToolIds([...toolIdUniverse]);
  const cappedMcpIds = capMcpIds([...mcpIdUniverse]);
  const cappedServiceIds = capServiceIds(
    sessionRequests
      .map((request) => request.serviceSessionId)
      .filter((serviceSessionId): serviceSessionId is string => typeof serviceSessionId === "string"),
  );
  const sessionType = classifySessionType(accumulator);

  return {
    id,
    workspaceHash: accumulator.workspaceHash,
    projectPath,
    title: accumulator.title,
    ...(accumulator.titleSource === "agent-host" ? { titleSource: "agent-host" } : {}),
    createdAt:
      accumulator.creationDate === null
        ? minNullable(...requestTimestamps)
        : accumulator.creationDate,
    lastActivityAt: maxNullable(
      accumulator.creationDate,
      accumulator.lastMessageDate,
      ...requestTimestamps,
    ),
    initialLocation: accumulator.initialLocation,
    requesterUsername: accumulator.requesterUsername,
    responderUsername: accumulator.responderUsername,
    requestCount: sessionRequests.length,
    modelIds: [
      ...new Set(
        sessionRequests.flatMap((request) => [
          request.modelId,
          ...(request.usageByModel ?? []).map((entry) => entry.modelId),
        ]),
      ),
    ]
      .filter((modelId) => modelId !== UNKNOWN_MODEL)
      .sort(),
    agentIds: [
      ...new Set(
        sessionRequests
          .map((request) => request.agentId)
          .filter((agentId): agentId is string => typeof agentId === "string"),
      ),
    ].sort(),
    toolCallRoundCount: sessionRequests.reduce(
      (total, request) => total + (request.toolCallRoundCount ?? 0),
      0,
    ),
    toolCallCount: sessionRequests.reduce(
      (total, request) => total + (request.toolCallCount ?? 0),
      0,
    ),
    toolInvocationCount: sessionRequests.reduce(
      (total, request) => total + (request.toolInvocationCount ?? 0),
      0,
    ),
    toolIds: cappedToolIds.toolIds,
    toolIdCount: cappedToolIds.toolIdCount,
    toolIdsTruncated: cappedToolIds.toolIdsTruncated,
    mcpServerIds: cappedMcpIds.mcpServerIds,
    mcpServerCount: cappedMcpIds.mcpServerIdCount,
    mcpServerIdsTruncated: cappedMcpIds.mcpServerIdsTruncated,
    mcpRequestCount: sessionRequests.filter(
      (request) => (request.mcpServerCount ?? request.mcpServerIds?.length ?? 0) > 0,
    ).length,
    serviceSessionIds: cappedServiceIds.serviceSessionIds,
    serviceSessionIdCount: cappedServiceIds.serviceSessionIdCount,
    serviceSessionIdsTruncated: cappedServiceIds.serviceSessionIdsTruncated,
    ...(accumulator.contextTokenLimit === null
      ? {}
      : { contextTokenLimit: accumulator.contextTokenLimit }),
    ...(accumulator.contextSplit === null ? {} : { contextSplit: accumulator.contextSplit }),
    ...(accumulator.compactionCount === null
      ? {}
      : { compactionCount: accumulator.compactionCount }),
    ...(accumulator.subagentInvocations === null
      ? {}
      : {
          subagentInvocations: accumulator.subagentInvocations,
          subagentInvocationCount: accumulator.subagentInvocationCount,
          subagentInvocationsTruncated: accumulator.subagentInvocationsTruncated,
        }),
    hasTokenUsage: sessionRequests.some((request) => request.usage !== null),
    tokenTotal: computeTokenTotal(sessionRequests),
    originStore: accumulator.originStore,
    sessionType: sessionType.sessionType,
    sessionTypeSource: sessionType.sessionTypeSource,
    parentId: links.parentOf.get(id) ?? null,
    childIds,
    diagnostics: diagnostics.filter((diagnostic) => accumulator.files.has(diagnostic.file)),
  };
}

/**
 * Model identity source (card 017 Phase 1): `requests[].modelId`, else
 * `inputState.selectedModel.identifier`. The adapter surfaces the identifier as
 * `row.selectedModelIdentifier`; the raw `inputState` read is a tolerant
 * secondary for hand-built rows that predate that field (DR-11).
 *
 * The two sources share ONE slot by design: rows merge first-non-null by replay
 * order, so an identifier on an earlier row may shadow an explicit `modelId` on
 * a later row of the same requestId (kind-2 rows precede reconstructed/kind-1
 * rows). Do NOT split the slot into separate fields to "fix" this (L2).
 */
function modelIdFromRow(row: RawRequestRow): string | null {
  return (
    nonEmpty(row.modelId) ??
    nonEmpty(row.selectedModelIdentifier) ??
    nonEmpty(row.inputState?.selectedModel?.identifier)
  );
}

/** Finite-positive model limits carried by a raw row (card 019 Phase 1). */
function modelLimitsFromRow(row: RawRequestRow): ModelLimits | null {
  const source = row.modelLimits;
  if (source === undefined) return null;
  const limits: ModelLimits = {};
  for (const key of ["maxInputTokens", "maxOutputTokens", "maxContextWindowTokens"] as const) {
    const value = source[key];
    if (typeof value === "number" && Number.isFinite(value) && value > 0) {
      limits[key] = value;
    }
  }
  return Object.keys(limits).length > 0 ? limits : null;
}

/**
 * Agent identity source (card 017 Phase 1): `requests[].agent.id` (adapter
 * `row.agentId`), else `result.metadata.agentId`, through the DR-3 id rule.
 */
function agentIdFromRow(row: RawRequestRow): string | null {
  return agentIdFor(nonEmpty(row.agentId) ?? nonEmpty(row.result?.metadata?.agentId));
}

/**
 * DR-3 id rule for agent ids: emitted verbatim only while id-shaped, else a
 * deterministic `agent-<hash8>` placeholder (mirrors `child-<hash8>`).
 */
function agentIdFor(value: string | null): string | null {
  if (value === null) return null;
  return structuralIdFor("agent", value);
}

/**
 * The 10 observed workbench session-type literals (card 017). Only stored
 * literals are matched against this set; derived values are produced by
 * {@link classifySessionType} from verified mappings.
 */
const OBSERVED_SESSION_TYPES: ReadonlySet<string> = new Set([
  "local",
  "copilotcli",
  "copilot-cloud-agent",
  "cloud-automation-run",
  "cloud-sandbox",
  "openai-codex",
  "copilot-growth",
  "agent-host-copilotcli",
  "agent-host-claude",
  "agent-host-codex",
]);

/**
 * Verified agent-host provider → session-type mapping (card 017 Phase 4).
 *
 * `scanAgentHostStore()` filters rows to `provider.toLowerCase() === "copilotcli"`
 * (all other providers are dropped before a RawStoreSession exists), so
 * `copilotcli` is the only provider value that can reach this classifier today;
 * any other value stays unknown (`null`, never invented). The `hostType`
 * columns read from the copilot-chat/cli stores carry values not verified as
 * session-type literals, so they are not mapped.
 */
const AGENT_HOST_PROVIDER_SESSION_TYPES: ReadonlyMap<string, string> = new Map([
  ["copilotcli", "agent-host-copilotcli"],
]);

/**
 * Defensive read of an optional stored session-type hint. The 2026-12-21
 * structure-only probe found NO persisted carrier in chat snapshots, `.jsonl`
 * kind-0 roots, `emptyWindowChatSessions`, or chatSessions sub-directory
 * segments; the adapter therefore never assigns this, and live values are
 * derived-only. Stored provenance is unreachable on live data (the adapter
 * writes no carrier); only synthetic tests produce it. Kept typed-tolerant so
 * a future verified carrier or a synthetic core pin flows through the same
 * id-safe classification.
 */
function rawSessionTypeHint(raw: RawSession): string | null {
  const candidate = (raw as RawSession & { sessionType?: unknown }).sessionType;
  return typeof candidate === "string" && candidate.length > 0 ? candidate : null;
}

/**
 * DR-3 id rule for stored session-type literals: the 10 observed literals stay
 * verbatim; an unknown literal stays verbatim only while id-shaped, else a
 * deterministic `type-<hash8>` placeholder. Never throws.
 */
function normaliseSessionTypeLiteral(value: string): string {
  if (OBSERVED_SESSION_TYPES.has(value)) return value;
  return structuralIdFor("type", value);
}

/**
 * Classify a session's workbench type + provenance (card 017 Phase 4):
 * - stored: only from a verified persisted carrier (none today; probe NONE);
 * - derived: `local` for `editor-chat` sessions — inferred from the store's
 *   role as the workbench's local type (observed role, NOT a verified mapping:
 *   the probe found no persisted carrier, so this is labeled `derived`);
 *   `agent-host-copilotcli` for agent-host store rows whose provider maps;
 * - `null`: everything else (unknown literal/mapping never invented).
 */
function classifySessionType(accumulator: SessionAccumulator): {
  sessionType: string | null;
  sessionTypeSource: "stored" | "derived" | null;
} {
  if (accumulator.storedSessionType !== null) {
    return {
      sessionType: normaliseSessionTypeLiteral(accumulator.storedSessionType),
      sessionTypeSource: "stored",
    };
  }
  if (accumulator.originStore === "editor-chat") {
    return { sessionType: "local", sessionTypeSource: "derived" };
  }
  if (accumulator.originStore === "agent-host" && accumulator.provider !== null) {
    const mapped = AGENT_HOST_PROVIDER_SESSION_TYPES.get(accumulator.provider.toLowerCase());
    if (mapped !== undefined) {
      return { sessionType: mapped, sessionTypeSource: "derived" };
    }
  }
  return { sessionType: null, sessionTypeSource: null };
}

/** Structural tool-call surface slots for one request accumulator. */
interface ToolSignalFields {
  toolCallRoundCount: number | null;
  toolCallCount: number | null;
  toolInvocationCount: number | null;
  toolIds: string[] | null;
}

/**
 * First-non-null per slot (same merge discipline as the Phase 1 slots): the
 * FIRST row's view wins wholesale — no union, no sum. Two rows of one request
 * carrying different tool sets keep the earlier (kind-2) set only.
 */
function mergeToolSignals(existing: ToolSignalFields, incoming: ToolSignalFields): ToolSignalFields {
  return {
    toolCallRoundCount: existing.toolCallRoundCount ?? incoming.toolCallRoundCount,
    toolCallCount: existing.toolCallCount ?? incoming.toolCallCount,
    toolInvocationCount: existing.toolInvocationCount ?? incoming.toolInvocationCount,
    toolIds: existing.toolIds ?? incoming.toolIds,
  };
}

/**
 * DR-3 id rule for tool identifiers: verbatim only while id-shaped, else a
 * deterministic `tool-<hash8>` placeholder.
 */
function toolIdFor(value: string): string {
  return structuralIdFor("tool", value);
}

/** Shared structural id-list cap: first `cap` sorted unique ids + honest total. */
function capIdList(
  ids: readonly string[],
  cap: number,
): { ids: string[]; idCount: number; truncated: boolean } {
  const sorted = [...new Set(ids)].sort();
  return {
    ids: sorted.slice(0, cap),
    idCount: sorted.length,
    truncated: sorted.length > cap,
  };
}

/** Apply the `TOOL_ID_CAP` cap and its honesty markers to a tool-id list. */
function capToolIds(ids: readonly string[]): {
  toolIds: string[];
  toolIdCount: number;
  toolIdsTruncated: boolean;
} {
  const capped = capIdList(ids, TOOL_ID_CAP);
  return {
    toolIds: capped.ids,
    toolIdCount: capped.idCount,
    toolIdsTruncated: capped.truncated,
  };
}

/** Apply the `SERVICE_ID_CAP` cap and its honesty markers to a service-id list. */
function capServiceIds(ids: readonly string[]): {
  serviceSessionIds: string[];
  serviceSessionIdCount: number;
  serviceSessionIdsTruncated: boolean;
} {
  const capped = capIdList(ids, SERVICE_ID_CAP);
  return {
    serviceSessionIds: capped.ids,
    serviceSessionIdCount: capped.idCount,
    serviceSessionIdsTruncated: capped.truncated,
  };
}

/** Apply the `MCP_ID_CAP` cap and its honesty markers to an MCP server-id list. */
function capMcpIds(ids: readonly string[]): {
  mcpServerIds: string[];
  mcpServerIdCount: number;
  mcpServerIdsTruncated: boolean;
} {
  const capped = capIdList(ids, MCP_ID_CAP);
  return {
    mcpServerIds: capped.ids,
    mcpServerIdCount: capped.idCount,
    mcpServerIdsTruncated: capped.truncated,
  };
}

/** MCP server-id slots for one request accumulator. */
interface McpSignalFields {
  mcpServerIds: string[] | null;
}

/**
 * First-non-null per slot (same house rule as `mergeToolSignals`): the FIRST
 * row's view wins wholesale — no union, no sum.
 */
function mergeMcpSignals(
  existing: McpSignalFields,
  incoming: McpSignalFields,
): McpSignalFields {
  return { mcpServerIds: existing.mcpServerIds ?? incoming.mcpServerIds };
}

/**
 * DR-3 id rule for MCP server ids: verbatim only while id-shaped, else a
 * deterministic `mcp-<hash8>` placeholder.
 */
function mcpServerIdFor(value: string): string {
  return structuralIdFor("mcp", value);
}

/**
 * Pure MCP engagement surface for one raw request row (card 017 Phase 3).
 *
 * Reads ONLY `mcpServersStarting` response entries' `didStartServerIds` string
 * items: a missing, non-array or non-string value is skipped without a
 * diagnostic (DR-11). Every other entry key (e.g. `serverName`, URLs,
 * `toolCallId`) is never read (DR-2), and `null` means "no ids on this row" so
 * rows merge first-non-null.
 */
function extractMcpSignals(row: RawRequestRow): McpSignalFields {
  const entries = Array.isArray(row.response) ? row.response : null;
  if (entries === null) return { mcpServerIds: null };
  const collected: string[] = [];
  for (const entry of entries) {
    if (typeof entry !== "object" || entry === null) continue;
    const candidate = entry as { kind?: unknown; didStartServerIds?: unknown };
    if (candidate.kind !== "mcpServersStarting") continue;
    if (!Array.isArray(candidate.didStartServerIds)) continue;
    for (const rawId of candidate.didStartServerIds) {
      if (typeof rawId !== "string" || rawId.length === 0) continue;
      collected.push(mcpServerIdFor(rawId));
    }
  }
  return {
    mcpServerIds: collected.length > 0 ? [...new Set(collected)].sort() : null,
  };
}

/**
 * Pure structural tool-call surface for one raw request row (card 017 Phase 2).
 *
 * Counts + id-rule-safe identifiers only (DR-2): a tool is identified by
 * `toolCalls[].name` and `toolInvocationSerialized.toolId`. The per-call `id`
 * handle is NOT collected, and `arguments`, `invocationMessage`,
 * `pastTenseMessage` and round `response` never enter these fields. `null`
 * slots mean the row carried no such source, so rows merge first-non-null.
 *
 * Counts are raw carrier lengths: a drifted/non-object entry still counts
 * toward the enclosing length (`toolCallRounds.length`, `toolCalls.length`, and
 * every `toolInvocationSerialized` entry). Ids are collected only from object
 * entries carrying a usable name/toolId, so a malformed call yields a count
 * with no id. `toolCallCount` and `toolInvocationCount` are ALTERNATIVE
 * records of the same events (rounds vs serialized invocations) and must NEVER
 * be summed together.
 */
function extractToolSignals(row: RawRequestRow): ToolSignalFields {
  const roundsSource = row.result?.metadata?.toolCallRounds;
  const rounds = Array.isArray(roundsSource) ? roundsSource : null;
  let toolCallRoundCount: number | null = null;
  let toolCallCount: number | null = null;
  const collectedIds: string[] = [];

  if (rounds !== null) {
    toolCallRoundCount = rounds.length;
    toolCallCount = 0;
    for (const round of rounds) {
      if (typeof round !== "object" || round === null) continue;
      const calls = Array.isArray(round.toolCalls) ? round.toolCalls : [];
      toolCallCount += calls.length;
      for (const call of calls) {
        if (typeof call !== "object" || call === null) continue;
        const name = nonEmpty(call.name);
        if (name !== null) collectedIds.push(toolIdFor(name));
      }
    }
  }

  const responseSource = row.response;
  const entries = Array.isArray(responseSource) ? responseSource : null;
  let toolInvocationCount: number | null = null;
  if (entries !== null) {
    let invocationCount = 0;
    for (const entry of entries) {
      if (typeof entry !== "object" || entry === null) continue;
      const candidate = entry as { kind?: unknown; toolId?: unknown };
      if (candidate.kind !== "toolInvocationSerialized") continue;
      invocationCount += 1;
      const toolId = typeof candidate.toolId === "string" ? nonEmpty(candidate.toolId) : null;
      if (toolId !== null) collectedIds.push(toolIdFor(toolId));
    }
    toolInvocationCount = invocationCount;
  }

  const hasSource = rounds !== null || entries !== null;
  return {
    toolCallRoundCount,
    toolCallCount,
    toolInvocationCount,
    toolIds:
      hasSource && collectedIds.length > 0 ? [...new Set(collectedIds)].sort() : null,
  };
}

function compareRequests(left: Request, right: Request): number {
  if (left.timestamp === null && right.timestamp === null) return left.id.localeCompare(right.id);
  if (left.timestamp === null) return 1;
  if (right.timestamp === null) return -1;
  const byTimestamp = left.timestamp - right.timestamp;
  return byTimestamp !== 0 ? byTimestamp : left.id.localeCompare(right.id);
}

/**
 * Token usage exists only in Class B request metadata and, per the 2026-11-26
 * census, also directly on the request row (`promptTokens`/`completionTokens`)
 * and in the `.jsonl` `result.usage` block (`promptTokens`/`completionTokens`).
 * Precedence is unchanged and extended in place: metadata > row counters >
 * `result.usage` > `summaries[]` (summed only for the counters they carry).
 */
function extractUsage(row: RawRequestRow): TokenUsage | null {
  const metadata = row.result?.metadata;
  const summaries = Array.isArray(metadata?.summaries) ? metadata.summaries : [];
  const usageBlocks = summaries
    .map((summary) => summary?.usage)
    .filter((usage): usage is RawSummaryUsage => usage !== undefined);

  const promptFromMetadata = finiteOrNull(metadata?.promptTokens);
  const outputFromMetadata = finiteOrNull(metadata?.outputTokens);
  const promptFromRow = finiteOrNull(row.promptTokens);
  const outputFromRow = finiteOrNull(row.outputTokens) ?? finiteOrNull(row.completionTokens);
  const resultUsage = row.result?.usage;
  const promptFromResultUsage = finiteOrNull(resultUsage?.promptTokens);
  const outputFromResultUsage = finiteOrNull(resultUsage?.completionTokens);

  const prompt =
    promptFromMetadata ??
    promptFromRow ??
    promptFromResultUsage ??
    sumPresent(usageBlocks.map((u) => finiteOrNull(u.prompt_tokens)));
  const output =
    outputFromMetadata ??
    outputFromRow ??
    outputFromResultUsage ??
    sumPresent(usageBlocks.map((u) => finiteOrNull(u.completion_tokens)));
  // Cached tokens follow the same ladder: the row-level `promptTokenDetails`
  // (row-counter rank) wins over `result.usage.promptTokenDetails`, which wins
  // over the `summaries[]` sum. `cached_tokens` is the assumed spelling, but the
  // row-level VS Code shape may use camelCase `cachedTokens` (unverified, Phase 5
  // probe); both spellings are read, snake first. `result.usage.totalTokens` is
  // deliberately left unread (no verified source); any other shape degrades to
  // `null` (DR-11).
  const cachedFromRow = cachedTokensFrom(row.promptTokenDetails);
  const cachedFromResultUsage = cachedTokensFrom(resultUsage?.promptTokenDetails);
  const cached =
    cachedFromRow ??
    cachedFromResultUsage ??
    sumPresent(usageBlocks.map((u) => finiteOrNull(u.prompt_tokens_details?.cached_tokens)));
  const reasoning = sumPresent(
    usageBlocks.map((u) => finiteOrNull(u.completion_tokens_details?.reasoning_tokens)),
  );

  let total = sumPresent(usageBlocks.map((u) => finiteOrNull(u.total_tokens)));
  if (total === null && prompt !== null && output !== null) total = prompt + output;

  if (prompt === null && output === null && total === null && cached === null && reasoning === null) {
    return null;
  }

  return {
    promptTokens: prompt,
    outputTokens: output,
    totalTokens: total,
    cachedTokens: cached,
    reasoningTokens: reasoning,
  };
}

/**
 * Numeric cached-token count from a `promptTokenDetails` record: `cached_tokens`
 * first, then camelCase `cachedTokens` (M2 tolerance; assumed spelling pending
 * the Phase 5 probe).
 */
function cachedTokensFrom(
  details: { cached_tokens?: unknown; cachedTokens?: unknown } | undefined,
): number | null {
  return finiteOrNull(details?.cached_tokens) ?? finiteOrNull(details?.cachedTokens);
}

function mergeUsage(existing: TokenUsage | null, incoming: TokenUsage | null): TokenUsage | null {
  if (existing === null) return incoming;
  if (incoming === null) return existing;
  const merged: TokenUsage = {
    promptTokens: existing.promptTokens ?? incoming.promptTokens,
    outputTokens: existing.outputTokens ?? incoming.outputTokens,
    totalTokens: existing.totalTokens ?? incoming.totalTokens,
    cachedTokens: existing.cachedTokens ?? incoming.cachedTokens,
    reasoningTokens: existing.reasoningTokens ?? incoming.reasoningTokens,
  };
  return merged;
}

/** Resolved parent/child graph over final normalized session ids. */
interface SessionLinks {
  parentOf: Map<string, string>;
  childrenOf: Map<string, Set<string>>;
  /** Child ids kept verbatim because they resolve to no scanned session. */
  unresolvedOf: Map<string, Set<string>>;
  diagnostics: CoreDiagnostic[];
}

const AGENT_HOST_LINK_FILE = "globalStorage/agent-host.db";
const CLI_STORE_LINK_FILE = ".copilot/session-store.db";

/**
 * Resolve one project folder path per session from the adapter mappings.
 *
 * A `sessionId` mapping (agent-host project state, store `cwd`, CLI
 * `workspace.yaml`, sidebar state) is more specific than a `workspaceHash`
 * mapping (`workspace.json`), so it wins; the adapter already orders mappings
 * deterministically so the first match is stable. Sessions with no mapping keep
 * `null` (rendered as the synthetic "(no project)" group in later phases).
 */
function resolveProjectPaths(
  sessions: ReadonlyMap<string, SessionAccumulator>,
  mappings: readonly ProjectPathMapping[],
): Map<string, string> {
  const bySessionId = new Map<string, string>();
  const byWorkspaceHash = new Map<string, string>();

  for (const mapping of mappings) {
    const projectPath = nonEmpty(mapping.projectPath);
    if (projectPath === null) continue;
    if (mapping.sessionId !== undefined && mapping.sessionId.length > 0) {
      for (const alias of idAliases(mapping.sessionId)) {
        if (!bySessionId.has(alias)) bySessionId.set(alias, projectPath);
      }
    }
    if (mapping.workspaceHash !== undefined && mapping.workspaceHash.length > 0) {
      if (!byWorkspaceHash.has(mapping.workspaceHash)) {
        byWorkspaceHash.set(mapping.workspaceHash, projectPath);
      }
    }
  }

  const resolved = new Map<string, string>();
  for (const [key, accumulator] of sessions) {
    let projectPath: string | undefined;
    // The owning bare uuid first, then any folded default-chat sdkSessionId
    // (card 014 Phase 2) so a CLI row's cwd still applies to the merged session.
    const identityAliases = [
      ...(accumulator.sessionId === null ? [] : idAliases(accumulator.sessionId)),
      ...[...accumulator.sdkSessionIds].flatMap((sdkSessionId) => idAliases(sdkSessionId)),
    ];
    for (const alias of identityAliases) {
      projectPath = bySessionId.get(alias);
      if (projectPath !== undefined) break;
    }
    projectPath ??= byWorkspaceHash.get(accumulator.workspaceHash);
    if (projectPath !== undefined) resolved.set(key, projectPath);
  }
  return resolved;
}

/**
 * Build the parent/child graph from every linkage surface the adapter exposes.
 *
 * Sources (card 002 Phase 2):
 * - editor-chat in-request metadata (`result.metadata.sessionId`,
 *   `toolSpecificData.sessionId`, `toolSpecificData.terminalToolSessionId`;
 *   `subAgentInvocationId`/`agentId` only when they resolve to a session),
 * - agent-host `chats_v2.parent_chat`,
 * - CLI `assistant_usage_events.parent_tool_call_id` resolved through
 *   `session-state` event/tool-call aliases,
 * - CLI `events.jsonl.parentId`.
 *
 * The 2026-11-26 census narrowed the editor hints: `metadata.sessionId` is a
 * service-side id (142/145 real values match no scanned root) and
 * `terminalToolSessionId` a terminal id space (90/90 unknown), so they only
 * create an edge when they resolve. `toolSpecificData.sessionId` is a real
 * spawned-session hint (74/74 real values equal their file root).
 *
 * Only ids that resolve to a scanned session become graph edges; a session-id
 * hint that does not resolve stays in `childIds` with a diagnostic, and an edge
 * that would close a cycle is dropped with a diagnostic. Nothing is invented.
 */
function computeSessionLinks(
  result: AdapterScanResult,
  sessions: ReadonlyMap<string, SessionAccumulator>,
  sessionIds: ReadonlyMap<string, string>,
): SessionLinks {
  const links: SessionLinks = {
    parentOf: new Map(),
    childrenOf: new Map(),
    unresolvedOf: new Map(),
    diagnostics: [],
  };

  const alias = buildSessionAliasMap(sessions, sessionIds);
  const resolve = (value: string | undefined): string | undefined => {
    if (value === undefined || value.length === 0) return undefined;
    for (const candidate of idAliases(value)) {
      const id = alias.get(candidate);
      if (id !== undefined) return id;
    }
    return undefined;
  };

  const addEdge = (parentId: string, childId: string, file: string): void => {
    if (parentId === childId) return;
    if (links.parentOf.has(childId)) return;
    if (wouldCreateCycle(parentId, childId, links.parentOf)) {
      links.diagnostics.push({
        code: "parent-cycle",
        file,
        message: "child link would create a cycle; edge ignored",
      });
      return;
    }
    links.parentOf.set(childId, parentId);
    const children = links.childrenOf.get(parentId) ?? new Set<string>();
    children.add(childId);
    links.childrenOf.set(parentId, children);
  };

  const addUnresolved = (parentId: string, childId: string, file: string): void => {
    if (parentId === childId) return;
    // DR-3 amended: an unresolved reference is kept only when id-shaped; a
    // non-conforming storage string becomes a deterministic id-hash, so no
    // arbitrary string can pass the redaction gate verbatim.
    const safeChildId = structuralIdFor("child", childId);
    const children = links.unresolvedOf.get(parentId) ?? new Set<string>();
    if (children.has(safeChildId)) return;
    children.add(safeChildId);
    links.unresolvedOf.set(parentId, children);
    links.diagnostics.push({
      code: "unresolved-child-session",
      file,
      message: "child session reference does not resolve to a scanned session",
    });
  };

  addEditorChatLinks(result, resolve, addEdge, addUnresolved);
  addAgentHostChatLinks(result, resolve, addEdge, addUnresolved);

  const toolAlias = collectToolCallAliases(result.sessionState ?? [], resolve);
  addCliUsageLinks(result.stores?.usageEvents ?? [], resolve, toolAlias, addEdge);
  addSessionStateParentLinks(result.sessionState ?? [], resolve, toolAlias, addEdge);

  return links;
}

function addEditorChatLinks(
  result: AdapterScanResult,
  resolve: (value: string | undefined) => string | undefined,
  addEdge: (parentId: string, childId: string, file: string) => void,
  addUnresolved: (parentId: string, childId: string, file: string) => void,
): void {
  for (const row of result.requests) {
    const metadata = row.result?.metadata;
    if (metadata === undefined) continue;
    const ownerRaw = row.sessionId ?? metadata.sessionId;
    const owner = resolve(ownerRaw);
    if (owner === undefined) continue;

    // Census 2026-11-26: `result.metadata.sessionId` is the chat service's
    // per-request id, not the owning session (142/145 real values match no
    // scanned root), and `terminalToolSessionId` is a terminal id space
    // (90/90 unknown). Both are only used when they resolve to a scanned
    // session; keeping their unknown values as child ids would invent links.
    for (const hint of [metadata.sessionId, metadata.toolSpecificData?.terminalToolSessionId]) {
      if (hint === undefined || hint.length === 0 || hint === ownerRaw) continue;
      const child = resolve(hint);
      if (child !== undefined && child !== owner) addEdge(owner, child, row.relativePath);
    }

    // A spawned-session hint is a session id: if it differs and does not
    // resolve, keep it verbatim with a diagnostic (census: 74/74 real values
    // equal their file root, so this is a future/other-workspace shape).
    const spawned = metadata.toolSpecificData?.sessionId;
    if (spawned !== undefined && spawned.length > 0 && spawned !== ownerRaw) {
      const child = resolve(spawned);
      if (child !== undefined) {
        if (child !== owner) addEdge(owner, child, row.relativePath);
      } else {
        addUnresolved(owner, normaliseChildId(spawned), row.relativePath);
      }
    }

    // Not session ids: only an existing session makes them a link.
    for (const hint of [metadata.subAgentInvocationId, metadata.agentId]) {
      if (hint === undefined || hint.length === 0) continue;
      const child = resolve(hint);
      if (child !== undefined && child !== owner) addEdge(owner, child, row.relativePath);
    }
  }
}

function addAgentHostChatLinks(
  result: AdapterScanResult,
  resolve: (value: string | undefined) => string | undefined,
  addEdge: (parentId: string, childId: string, file: string) => void,
  addUnresolved: (parentId: string, childId: string, file: string) => void,
): void {
  const chatLinks = result.stores?.chatLinks ?? [];
  const ownerByChat = new Map<string, string>();
  for (const link of chatLinks) {
    if (link.chatUri === undefined) continue;
    const owner = resolve(link.ownerSessionUri);
    if (owner !== undefined) ownerByChat.set(link.chatUri, owner);
  }

  for (const link of chatLinks) {
    const parentChat = link.parentChat;
    if (parentChat === undefined || parentChat.length === 0) continue;
    const parentOwner = ownerByChat.get(parentChat) ?? resolve(parentChat);
    if (parentOwner === undefined) continue;
    const childOwner = resolve(link.ownerSessionUri);
    if (childOwner !== undefined) {
      addEdge(parentOwner, childOwner, AGENT_HOST_LINK_FILE);
    } else if (link.ownerSessionUri !== undefined) {
      addUnresolved(parentOwner, normaliseChildId(link.ownerSessionUri), AGENT_HOST_LINK_FILE);
    }
  }
}

/**
 * Map event ids and tool-call ids from `session-state` to their session id so a
 * CLI `parent_tool_call_id`/`events.jsonl.parentId` can be resolved.
 */
function collectToolCallAliases(
  sessionState: readonly RawSessionStateSession[],
  resolve: (value: string | undefined) => string | undefined,
): Map<string, string> {
  const alias = new Map<string, string>();
  const add = (value: unknown, sessionId: string): void => {
    if (typeof value !== "string" || value.length === 0) return;
    for (const candidate of idAliases(value)) {
      if (!alias.has(candidate)) alias.set(candidate, sessionId);
    }
  };

  for (const session of sessionState) {
    const sessionId = resolve(session.sessionId);
    if (sessionId === undefined) continue;
    for (const event of session.events) {
      add(event.id, sessionId);
      const data = event.data;
      if (data === undefined) continue;
      for (const key of ["toolCallId", "tool_call_id", "callId", "parentToolCallId"]) {
        add(data[key], sessionId);
      }
    }
  }
  return alias;
}

function addCliUsageLinks(
  usageEvents: readonly RawStoreUsageEvent[],
  resolve: (value: string | undefined) => string | undefined,
  toolAlias: ReadonlyMap<string, string>,
  addEdge: (parentId: string, childId: string, file: string) => void,
): void {
  for (const usage of usageEvents) {
    const child = resolve(usage.sessionId);
    const parentRef = usage.parentToolCallId;
    if (child === undefined || parentRef === undefined) continue;
    const parent = toolAlias.get(parentRef) ?? resolve(parentRef);
    if (parent !== undefined) addEdge(parent, child, CLI_STORE_LINK_FILE);
  }
}

function addSessionStateParentLinks(
  sessionState: readonly RawSessionStateSession[],
  resolve: (value: string | undefined) => string | undefined,
  toolAlias: ReadonlyMap<string, string>,
  addEdge: (parentId: string, childId: string, file: string) => void,
): void {
  for (const session of sessionState) {
    const child = resolve(session.sessionId);
    if (child === undefined) continue;
    for (const event of session.events) {
      const parentRef = event.parentId;
      if (parentRef === undefined || parentRef.length === 0) continue;
      const parent = toolAlias.get(parentRef) ?? resolve(parentRef);
      if (parent !== undefined) {
        addEdge(parent, child, `${session.relativePath}/events.jsonl`);
      }
    }
  }
}

function buildSessionAliasMap(
  sessions: ReadonlyMap<string, SessionAccumulator>,
  sessionIds: ReadonlyMap<string, string>,
): Map<string, string> {
  const alias = new Map<string, string>();
  for (const [key, accumulator] of sessions) {
    const id = sessionIds.get(key) ?? `session-${hash8(key)}`;
    for (const value of [
      id,
      accumulator.qualifiedId ?? "",
      accumulator.sessionId ?? "",
      ...accumulator.sdkSessionIds,
    ]) {
      for (const candidate of idAliases(value)) {
        if (!alias.has(candidate)) alias.set(candidate, id);
      }
    }
  }
  return alias;
}

function wouldCreateCycle(
  parentId: string,
  childId: string,
  parentOf: ReadonlyMap<string, string>,
): boolean {
  let cursor: string | undefined = parentId;
  const seen = new Set<string>();
  while (cursor !== undefined && !seen.has(cursor)) {
    if (cursor === childId) return true;
    seen.add(cursor);
    cursor = parentOf.get(cursor);
  }
  return false;
}

/** Exact id, lowercase id and the last URI segment (`agent://copilot/<id>`). */
function idAliases(value: string): string[] {
  const trimmed = value.trim();
  if (trimmed.length === 0) return [];
  const aliases = new Set<string>([trimmed, trimmed.toLowerCase()]);
  const segments = trimmed.split(/[\\/:]/).filter((segment) => segment.length > 0);
  const tail = segments[segments.length - 1];
  if (tail !== undefined && tail.length > 0) {
    aliases.add(tail);
    aliases.add(tail.toLowerCase());
  }
  return [...aliases];
}

function normaliseChildId(value: string): string {
  const trimmed = value.trim();
  const segments = trimmed.split(/[\\/:]/).filter((segment) => segment.length > 0);
  return segments[segments.length - 1] ?? trimmed;
}

/**
 * Sum of per-request token totals; `null` only when no request has usage.
 * A usage block without `totalTokens` falls back to `promptTokens + outputTokens`
 * (a missing counter counts as 0), so `0` is a real zero total.
 */
function computeTokenTotal(requests: readonly Request[]): number | null {
  let seen = false;
  let total = 0;
  for (const request of requests) {
    const usage = request.usage;
    if (usage === null) continue;
    seen = true;
    total += usage.totalTokens ?? (usage.promptTokens ?? 0) + (usage.outputTokens ?? 0);
  }
  return seen ? total : null;
}

function dedupeDiagnostics(diagnostics: readonly AdapterDiagnostic[]): CoreDiagnostic[] {
  const seen = new Set<string>();
  const result: CoreDiagnostic[] = [];
  for (const diagnostic of diagnostics) {
    const key = `${diagnostic.code}|${diagnostic.file}|${diagnostic.line ?? ""}|${diagnostic.message}`;
    if (seen.has(key)) continue;
    seen.add(key);
    result.push({ ...diagnostic });
  }
  return result;
}

function sumPresent(values: readonly (number | null)[]): number | null {
  let total = 0;
  let seen = false;
  for (const value of values) {
    if (value === null) continue;
    total += value;
    seen = true;
  }
  return seen ? total : null;
}

function finiteOrNull(value: unknown): number | null {
  return typeof value === "number" && Number.isFinite(value) ? value : null;
}

function isFiniteNumber(value: number | null): value is number {
  return typeof value === "number" && Number.isFinite(value);
}

function nonEmpty(value: string | undefined): string | null {
  return typeof value === "string" && value.length > 0 ? value : null;
}

function minNullable(...values: readonly (number | null)[]): number | null {
  const present = values.filter(isFiniteNumber);
  return present.length > 0 ? Math.min(...present) : null;
}

function maxNullable(...values: readonly (number | null)[]): number | null {
  const present = values.filter(isFiniteNumber);
  return present.length > 0 ? Math.max(...present) : null;
}

function minNullableNumber(left: number | undefined, right: number | undefined): number | undefined {
  if (left === undefined) return right;
  if (right === undefined) return left;
  return Math.min(left, right);
}

function maxNullableNumber(left: number | undefined, right: number | undefined): number | undefined {
  if (left === undefined) return right;
  if (right === undefined) return left;
  return Math.max(left, right);
}

function parseIsoTimestamp(value: string | undefined): number | undefined {
  if (value === undefined || value.length === 0) return undefined;
  const parsed = Date.parse(value);
  return Number.isFinite(parsed) ? parsed : undefined;
}

function minIso(left: string | undefined, right: string | undefined): string | undefined {
  if (left === undefined) return right;
  if (right === undefined) return left;
  return left <= right ? left : right;
}

function maxIso(left: string | undefined, right: string | undefined): string | undefined {
  if (left === undefined) return right;
  if (right === undefined) return left;
  return left >= right ? left : right;
}


