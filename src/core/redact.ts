/**
 * THE single redaction module (DR-3).
 *
 * Flow inside core:
 *   adapter raw -> normalize (raw, branded `Redactable`) -> buildViewData()
 *   buildViewData() = redactSession/redactRequest + computeMetrics -> ExportPayload
 *
 * Nothing outside `src/core` ever sees a raw `Redactable`; the HTTP API and all
 * exporters consume only the already-redacted `ExportPayload`. Exporters call
 * `sanitizeExportPayload` again as defence in depth, so a payload that was
 * assembled by hand cannot leak a raw title, username or location.
 *
 * Placeholders are keyed: `kind <hmac8>` is an HMAC-SHA256 prefix over the
 * input, keyed by a per-run secret. Within one process run the same input
 * always yields the same token (determinism by secret, so labels stay stable
 * for the UI and tests); a different run secret yields different tokens, so a
 * placeholder cannot be reversed by walking a dictionary of likely titles off
 * a published export. Placeholders are also idempotent, so re-running
 * redaction over a redacted payload is safe.
 *
 * The run secret is generated at module load with `randomBytes` and may be
 * replaced once at startup via {@link configureRedaction}. The server replaces
 * it with the per-run login token: that token lives in the `0600` token file
 * (mode enforced on POSIX; on Windows the per-user profile DACL is the boundary)
 * and appears exactly once on the startup stdout URL line. It is never echoed
 * in any other log or diagnostic/export surface (DR-2), so the token file is
 * secret material and must be treated as such.
 *
 * Redaction amendment (card 002 Phase 2, user-approved 2026-11-26):
 *
 * "DR-3's single redaction gate remains the only egress path. Project folder
 * paths are treated as a configurable redaction kind that may be emitted
 * verbatim; every other redactable string continues to be replaced with a
 * keyed placeholder. DR-2 (no chat bodies) is unchanged."
 *
 * The switch lives inside this module ({@link configureRedaction}), so no
 * caller can bypass the gate by formatting a payload itself, and
 * {@link sanitizeExportPayload} honours the same setting for hand-assembled
 * payloads. It defaults to `false`, preserving the v1 hash-only posture until
 * the HTTP server enables it.
 *
 * Redaction amendment (card 004 Phase 3, user-approved 2026-11-27):
 *
 * "Session titles are short user-authored labels (`customTitle`, plus a
 * copilot-cli `workspace.yaml` name only when it is user-named). Titles are
 * emitted verbatim, following the 2026-11-26 project-path amendment. Chat
 * message bodies remain forbidden in every egress path (DR-2)."
 *
 * An absent/empty title keeps the stable `untitled <hash8(session.id)>` label.
 *
 * Redaction amendment (card 009 Phase 3, user-approved 2026-12-02):
 *
 * "The user's own request content (`Request.content`: prompt, response entries
 * including sub-agent turns, tool-call rounds and retained reasoning text) is
 * emitted VERBATIM through this module for the same-user, local,
 * loopback+authenticated display view (docs/content-display-policy.md). The
 * DR-3 single-egress gate is unchanged — content adds volume through the same
 * gate, it does not widen it. `redactText`, `redactTitle` and the
 * identifier/title/location/username postures are untouched, and DR-2's log
 * prohibition stays absolute."
 *
 * Content passes through a content-context allowance inside
 * {@link sanitizeExportPayload} (mirroring the `inDiagnosticRecord` pattern):
 * only a `content` subtree is verbatim; every other free-form string keeps the
 * keyed placeholder posture.
 */

import { createHmac, randomBytes } from "node:crypto";

import { structuralIdPattern } from "./ids.ts";
import { computeMetrics } from "./metrics.ts";
import { CORE_FORMAT_VERSION } from "./types.ts";
import type {
  BuildViewDataOptions,
  CoreDiagnostic,
  ExportPayload,
  NormalizedScan,
  RedactedRequest,
  RedactedSession,
  Redactable,
  Request,
  ScanDiagnosticSummary,
  Session,
} from "./types.ts";

/** Placeholder families. */
export type RedactKind = "title" | "location" | "user" | "text";

/**
 * Placeholder shape, used as the idempotency guard (re-redacting a redacted
 * payload is a no-op) and therefore as an accept-bypass: a raw string that
 * happens to match `kind <8hex>` is indistinguishable from a placeholder and
 * passes the gate unchanged. Deterministic and accepted (register note 19), not
 * a content leak: the shape carries only the placeholder vocabulary plus a
 * keyed hash.
 */
const PLACEHOLDER_PATTERN = /^(?:title|location|user|text|untitled) [0-9a-f]{8}$/;

/** Bytes of the per-run HMAC key; 32 bytes = 256 bits of entropy. */
const RUN_SECRET_BYTES = 32;

/**
 * Per-run HMAC key. Generated once at module load so the module is safe to use
 * without any setup; `startServer` replaces it with the freshly minted session
 * token so redaction is keyed to a value that only exists for this run.
 */
let runSecret: string = randomBytes(RUN_SECRET_BYTES).toString("hex");

/**
 * When `true`, project folder paths pass through {@link redactSession} and
 * {@link sanitizeExportPayload} verbatim. Every other redactable string stays
 * keyed. Default `false` (v1 posture); the server turns it on in Phase 4.
 */
let showProjectPathsEnabled = false;

/** Options for {@link configureRedaction}. */
export interface RedactionConfig {
  runSecret?: string;
  showProjectPaths?: boolean;
}

/**
 * Replace the redaction run secret and/or the project-path visibility switch.
 * Called once at server startup. Tests call it to compare runs; an omitted/empty
 * secret mints a fresh random one, so reconfiguring never leaves the module
 * without a key. Omitting `showProjectPaths` leaves the current setting
 * untouched (a secret-only call never flips the path posture).
 */
export function configureRedaction(options: RedactionConfig = {}): void {
  const supplied = options.runSecret;
  runSecret =
    supplied !== undefined && supplied.length > 0
      ? supplied
      : randomBytes(RUN_SECRET_BYTES).toString("hex");
  if (options.showProjectPaths !== undefined) {
    showProjectPathsEnabled = options.showProjectPaths;
  }
}

/**
 * Informational only: lets a caller confirm a secret was configured. MUST NOT
 * be logged or exported to a client (DR-2).
 */
export function getRedactionRunSecret(): string {
  return runSecret;
}

/**
 * Structural identifiers are not user content and must survive sanitization so
 * the report stays useful. Free-form keys are deliberately absent: `message`
 * is not structural (user chat bodies use it), so it is only allowed through by
 * shape inside a diagnostic record (see DIAGNOSTIC_MESSAGE_PATTERN).
 */
const STRUCTURAL_STRING_KEYS = new Set([
  "id",
  "sessionId",
  "requestId",
  "modelId",
  "modelIds",
  // Session-graph identifiers are structural, not user content: an export must
  // keep them so a child/parent reference still resolves (card 002 Phase 3).
  "parentId",
  "childIds",
  "workspaceHash",
  "generatedAt",
  "formatVersion",
  "date",
  "code",
  "file",
  // Origin-store keys are structural vocabulary (`editor-chat`, `copilot-cli`,
  // …), never user content, so they pass the gate verbatim (card 004 Phase 1).
  "originStore",
  // Session-type provenance is a closed enum (`stored` | `derived`), validated
  // at the redactSession site like the other structural vocabularies.
  "sessionTypeSource",
]);

/**
 * Id-bearing structural keys that the DR-3 gate validates before emitting
 * verbatim: session/request ids, the session-graph ids and the card 017 agent
 * ids. Model ids and workspace hashes stay structural vocabulary (real model
 * ids such as `copilot/claude-sonnet-4` legitimately contain `/`), so they are
 * not constrained by the child-id shape.
 */
const STRUCTURAL_ID_KEYS = new Set([
  "id",
  "sessionId",
  "requestId",
  "parentId",
  "childIds",
  "agentId",
  "agentIds",
  "toolId",
  "toolIds",
  "mcpServerIds",
  "serverId",
  "sessionType",
  "serviceSessionId",
  "serviceSessionIds",
  "parentToolCallId",
]);

/**
 * Scanner diagnostics are structural vocabulary (`missing or invalid field:
 * requestId`). A `diagnostics[].message` that does not match is user content
 * and gets redacted like any other free-form string.
 */
const DIAGNOSTIC_MESSAGE_PATTERN = /^[A-Za-z0-9 .:/_-]+$/;

/**
 * Replace a free-form string with a stable placeholder. Already-redacted
 * placeholders pass through unchanged (idempotent).
 */
export function redactText(value: string, kind: RedactKind = "text"): string {
  if (PLACEHOLDER_PATTERN.test(value)) return value;
  return `${kind} ${hash8(value)}`;
}

/**
 * Session-title posture (user decision 2026-11-27): a title is a short
 * user-authored label, not a chat body, so a present one is shown VERBATIM.
 * Absent/empty titles keep the stable `untitled <hash8(seed)>` label. Chat
 * message bodies are still forbidden (DR-2), and every other free-form string
 * stays keyed.
 */
export function redactTitle(value: Redactable | string | null, seed: string): string {
  if (typeof value !== "string" || value.length === 0) return `untitled ${hash8(seed)}`;
  return value;
}

/** Reduce a normalized session to its outbound, redacted shape. */
export function redactSession(session: Session): RedactedSession {
  return {
    id: safeStructuralId(session.id),
    workspaceHash: session.workspaceHash,
    projectPath:
      session.projectPath === null
        ? null
        : showProjectPathsEnabled
          ? session.projectPath
          : redactText(session.projectPath, "location"),
    title: redactTitle(session.title, session.id),
    ...(session.titleSource === undefined ? {} : { titleSource: session.titleSource }),
    createdAt: session.createdAt,
    lastActivityAt: session.lastActivityAt,
    initialLocation:
      session.initialLocation === null ? null : redactText(session.initialLocation, "location"),
    requesterUsername:
      session.requesterUsername === null ? null : redactText(session.requesterUsername, "user"),
    responderUsername:
      session.responderUsername === null ? null : redactText(session.responderUsername, "user"),
    requestCount: session.requestCount,
    modelIds: [...session.modelIds],
    hasTokenUsage: session.hasTokenUsage,
    tokenTotal: session.tokenTotal,
    originStore: session.originStore,
    // Card 017 Phase 4: DR-3 id-gated session type literal + provenance passthrough.
    sessionType:
      session.sessionType === undefined || session.sessionType === null
        ? null
        : safeStructuralId(session.sessionType),
    // Runtime enum check: a non-enum provenance cannot ride verbatim.
    sessionTypeSource:
      session.sessionTypeSource === "stored" || session.sessionTypeSource === "derived"
        ? session.sessionTypeSource
        : null,
    parentId: session.parentId === null ? null : safeStructuralId(session.parentId),
    childIds: session.childIds.map(safeStructuralId),
    agentIds: (session.agentIds ?? []).map(safeStructuralId),
    toolCallRoundCount: session.toolCallRoundCount ?? 0,
    toolCallCount: session.toolCallCount ?? 0,
    toolInvocationCount: session.toolInvocationCount ?? 0,
    toolIds: (session.toolIds ?? []).map(safeStructuralId),
    toolIdCount: session.toolIdCount ?? session.toolIds?.length ?? 0,
    toolIdsTruncated: session.toolIdsTruncated ?? false,
    mcpServerIds: (session.mcpServerIds ?? []).map(safeStructuralId),
    mcpServerCount: session.mcpServerCount ?? session.mcpServerIds?.length ?? 0,
    mcpServerIdsTruncated: session.mcpServerIdsTruncated ?? false,
    mcpRequestCount: session.mcpRequestCount ?? 0,
    serviceSessionIds: (session.serviceSessionIds ?? []).map(safeStructuralId),
    serviceSessionIdCount:
      session.serviceSessionIdCount ?? session.serviceSessionIds?.length ?? 0,
    serviceSessionIdsTruncated: session.serviceSessionIdsTruncated ?? false,
    // Card 019 Phase 3: only present for CLI sessions with session-state data.
    ...(session.contextTokenLimit === undefined
      ? {}
      : { contextTokenLimit: session.contextTokenLimit }),
    // Card 019 Phase 6: numeric context-split snapshot + compaction count.
    ...(session.contextSplit === undefined
      ? {}
      : {
          contextSplit: {
            systemTokens: session.contextSplit.systemTokens,
            conversationTokens: session.contextSplit.conversationTokens,
            toolDefinitionsTokens: session.contextSplit.toolDefinitionsTokens,
          },
        }),
    ...(session.compactionCount === undefined
      ? {}
      : { compactionCount: session.compactionCount }),
    ...(session.subagentInvocations === undefined
      ? {}
      : {
          subagentInvocations: session.subagentInvocations.map((invocation) => ({
            id: safeStructuralId(invocation.id),
            name:
              invocation.name === null
                ? null
                : redactTitle(invocation.name, invocation.id),
            displayName:
              invocation.displayName === null
                ? null
                : redactTitle(invocation.displayName, invocation.id),
            status: invocation.status,
            totalTokens: invocation.totalTokens,
            totalToolCalls: invocation.totalToolCalls,
            durationMs: invocation.durationMs,
            parentToolCallId:
              invocation.parentToolCallId === null
                ? null
                : safeStructuralId(invocation.parentToolCallId),
            // Card 022 P1: structural agent id, explicit DR-3 passthrough;
            // absent stays absent (never emits null).
            ...(invocation.agentId === undefined || invocation.agentId === null
              ? {}
              : { agentId: safeStructuralId(invocation.agentId) }),
          })),
          subagentInvocationCount:
            session.subagentInvocationCount ?? session.subagentInvocations.length,
          subagentInvocationsTruncated: session.subagentInvocationsTruncated ?? false,
        }),
    // Per-session diagnostics share the scan-bucket masking (summarizeScanDiagnostics).
    // Owner decision 2026-12-02: masked labels on the trajectory/detail panels are
    // the accepted trade-off vs the card-002 showProjectPaths posture (P8 memo).
    diagnostics: session.diagnostics.map((diagnostic) => ({
      ...diagnostic,
      file: redactText(diagnostic.file, "location"),
    })),
  };
}

/** Reduce a normalized request to its outbound shape (numeric passthrough). */
export function redactRequest(request: Request): RedactedRequest {
  return {
    id: safeStructuralId(request.id),
    sessionId: safeStructuralId(request.sessionId),
    timestamp: request.timestamp,
    modelId: request.modelId,
    timing: {
      firstProgressMs: request.timing.firstProgressMs,
      totalElapsedMs: request.timing.totalElapsedMs,
    },
    waitMs: request.waitMs,
    usage:
      request.usage === null
        ? null
        : {
            promptTokens: request.usage.promptTokens,
            outputTokens: request.usage.outputTokens,
            totalTokens: request.usage.totalTokens,
            cachedTokens: request.usage.cachedTokens,
            reasoningTokens: request.usage.reasoningTokens,
          },
    vote: request.vote,
    // Card 019 Phase 1: numeric model limits, passthrough (no string redaction).
    ...(request.modelLimits === undefined ? {} : { modelLimits: { ...request.modelLimits } }),
    // Card 017 Phase 1: structural agent id, explicit DR-3 passthrough (already
    // id-rule safe from normalization; safeStructuralId is defence in depth).
    agentId:
      request.agentId === undefined || request.agentId === null
        ? null
        : safeStructuralId(request.agentId),
    // Card 017 Phase 2: structural tool surface, explicit DR-3 passthrough.
    toolCallRoundCount: request.toolCallRoundCount ?? 0,
    toolCallCount: request.toolCallCount ?? 0,
    toolInvocationCount: request.toolInvocationCount ?? 0,
    toolIds: (request.toolIds ?? []).map(safeStructuralId),
    toolIdCount: request.toolIdCount ?? request.toolIds?.length ?? 0,
    toolIdsTruncated: request.toolIdsTruncated ?? false,
    mcpServerIds: (request.mcpServerIds ?? []).map(safeStructuralId),
    mcpServerCount: request.mcpServerCount ?? request.mcpServerIds?.length ?? 0,
    mcpServerIdsTruncated: request.mcpServerIdsTruncated ?? false,
    serviceSessionId:
      request.serviceSessionId === undefined || request.serviceSessionId === null
        ? null
        : safeStructuralId(request.serviceSessionId),
    // Numeric per-model SUM vector (card 015 P1-2): structural identifiers and
    // counters only, so it needs no per-string redaction and cannot broaden the
    // gate. Absent when the request has a single model.
    ...(request.usageByModel === undefined
      ? {}
      : {
          usageByModel: request.usageByModel.map((entry) => ({
            modelId: entry.modelId,
            usage: {
              promptTokens: entry.usage.promptTokens,
              outputTokens: entry.usage.outputTokens,
              totalTokens: entry.usage.totalTokens,
              cachedTokens: entry.usage.cachedTokens,
              reasoningTokens: entry.usage.reasoningTokens,
            },
          })),
        }),
    // Display posture (card 009): content is emitted verbatim. The branded
    // internal strings are compile-time only; the outbound type mirrors them as
    // plain strings, so no raw identifier brand escapes with them.
    content: request.content === null ? null : request.content,
  };
}

/**
 * Redaction boundary: the only way raw normalized data becomes an outbound
 * payload. The clock is injectable so exports are deterministic in tests.
 */
export function buildViewData(
  normalized: NormalizedScan,
  options: BuildViewDataOptions = {},
): ExportPayload {
  // Store scoping is the FIRST narrowing step (card 004 Phase 1): sessions are
  // filtered by `originStore` equality, then requests are restricted to the
  // surviving session ids, all BEFORE redaction and metrics. An absent/empty
  // filter is a no-op; an unknown key matches nothing (F5 leniency). Sessions
  // with `originStore === null` never match a present filter (DR-11).
  const scoped = applyStoreFilter(
    normalized.sessions,
    normalized.requests,
    options.storeFilter,
  );
  // Redact before aggregating so the metrics project filter folds the SAME
  // project path the API emits: `/api/metrics?project=` and
  // `/api/sessions?project=` agree under every `showProjectPaths` posture
  // (card 003 F1). Numeric aggregates are unchanged; redaction is not moved.
  const sessions = scoped.sessions.map(redactSession);
  return {
    formatVersion: CORE_FORMAT_VERSION,
    generatedAt: resolveGeneratedAt(options.generatedAt),
    sessions,
    requests: scoped.requests.map(redactRequest),
    metrics: computeMetrics(sessions, scoped.requests, options.metricsFilter),
    scanDiagnostics: summarizeScanDiagnostics(normalized.diagnostics),
  };
}

/** Apply the single-store scope before redaction/metrics (card 004 Phase 1). */
function applyStoreFilter(
  sessions: readonly Session[],
  requests: readonly Request[],
  storeFilter: string | undefined,
): { sessions: readonly Session[]; requests: readonly Request[] } {
  if (storeFilter === undefined || storeFilter.length === 0) return { sessions, requests };
  const selected = sessions.filter((session) => session.originStore === storeFilter);
  const selectedIds = new Set(selected.map((session) => session.id));
  return {
    sessions: selected,
    requests: requests.filter((request) => selectedIds.has(request.sessionId)),
  };
}

/**
 * Aggregate normalized diagnostics into sanitized buckets.
 *
 * Store-level and link-level notices (`sqlite-open-error`,
 * `unexpected-schema-version`, `provider-filtered`, `session-state-read-error`,
 * `unresolved-child-session`, `parent-cycle`, …) must reach the payload even
 * when no session owns the file. The file reference is masked here (a
 * `location <hash>` placeholder), so the payload never carries a raw path.
 */
function summarizeScanDiagnostics(diagnostics: readonly CoreDiagnostic[]): ScanDiagnosticSummary[] {
  const buckets = new Map<string, ScanDiagnosticSummary>();
  for (const diagnostic of diagnostics) {
    const maskedFile = redactText(diagnostic.file, "location");
    const key = `${diagnostic.code}|${maskedFile}`;
    const existing = buckets.get(key);
    if (existing === undefined) {
      buckets.set(key, {
        code: diagnostic.code,
        count: 1,
        file: maskedFile,
      });
    } else {
      existing.count += 1;
    }
  }
  return [...buckets.values()].sort(
    (left, right) =>
      left.code.localeCompare(right.code) ||
      right.count - left.count ||
      left.file.localeCompare(right.file),
  );
}

/**
 * Defence in depth for exporters: walk the payload and redact every string that
 * is not a structural identifier and not already a placeholder. Numeric metrics
 * are untouched.
 */
export function sanitizeExportPayload(payload: ExportPayload): ExportPayload {
  const safe = sanitizeValue(payload) as ExportPayload;
  return {
    formatVersion: CORE_FORMAT_VERSION,
    generatedAt: safe.generatedAt,
    sessions: safe.sessions,
    requests: safe.requests,
    metrics: safe.metrics,
    scanDiagnostics: safe.scanDiagnostics ?? [],
  };
}

function sanitizeValue(value: unknown): unknown {
  // Strings never start the walk: the payload root is an object, and every
  // string leaf is handled by sanitizeChild's key/context aware gate. A string
  // branch here would only be a no-op second path.
  if (Array.isArray(value)) {
    return value.map((item) => sanitizeValue(item));
  }
  if (typeof value === "object" && value !== null) {
    const result: Record<string, unknown> = {};
    for (const [key, child] of Object.entries(value)) {
      defineSanitizedChild(result, key, sanitizeChild(key, child, false, false, false));
    }
    return result;
  }
  return value;
}

/**
 * Copy one already-sanitized child as an OWN enumerable data property. A plain
 * `result[key] = value` assignment lets an own `__proto__` key (which
 * `JSON.parse` produces as a real data property) rewrite the result's
 * `[[Prototype]]`; `defineProperty` always defines the key itself. The flags
 * match a normal assignment, so enumeration order and JSON export are unchanged.
 */
function defineSanitizedChild(
  result: Record<string, unknown>,
  key: string,
  value: unknown,
): void {
  Object.defineProperty(result, key, {
    value,
    enumerable: true,
    writable: true,
    configurable: true,
  });
}

function sanitizeChild(
  key: string,
  value: unknown,
  inDiagnosticRecord: boolean,
  inScanSummary: boolean,
  inContentBlock: boolean,
): unknown {
  if (typeof value === "string") {
    // Card 009 display posture: an entire `content` subtree is emitted
    // verbatim for the same-user local view. Everything outside it keeps the
    // v1 gate below, so this allowance cannot widen the title/location/user
    // postures.
    if (inContentBlock) return value;
    // The amendment's single exception: project folder paths are a configurable
    // redaction kind, verbatim only while the server explicitly enables them.
    if (key === "projectPath" && showProjectPathsEnabled) return value;
    // A diagnostic file reference — per-session record or scan bucket — is
    // masked even when a caller assembled the payload by hand (DR-2: diagnostics
    // never carry paths).
    if ((inScanSummary || inDiagnosticRecord) && key === "file") {
      return redactText(value, "location");
    }
    if (inDiagnosticRecord && key === "message") {
      return DIAGNOSTIC_MESSAGE_PATTERN.test(value) ? value : redactText(value);
    }
    // DR-3 amended: an id key is verbatim only while id-shaped.
    if (STRUCTURAL_ID_KEYS.has(key)) return safeStructuralId(value);
    if (STRUCTURAL_STRING_KEYS.has(key) || PLACEHOLDER_PATTERN.test(value)) return value;
    return redactByKey(key, value);
  }
  if (Array.isArray(value)) {
    // Only an array reached through a `diagnostics`/`scanDiagnostics` key opens
    // the structural allowance relevant to it; anywhere else those keys are
    // ordinary data.
    const itemsAreDiagnostics = key === "diagnostics";
    const itemsAreScanSummaries = key === "scanDiagnostics";
    return value.map((item) =>
      sanitizeChild(key, item, itemsAreDiagnostics, itemsAreScanSummaries, inContentBlock),
    );
  }
  if (typeof value === "object" && value !== null) {
    const opensContentBlock = key === "content";
    const result: Record<string, unknown> = {};
    for (const [childKey, child] of Object.entries(value)) {
      defineSanitizedChild(
        result,
        childKey,
        sanitizeChild(
          childKey,
          child,
          inDiagnosticRecord,
          inScanSummary,
          inContentBlock || opensContentBlock,
        ),
      );
    }
    return result;
  }
  return value;
}

/** Id-shape gate: a non-conforming id is replaced by a keyed id-hash. */
function safeStructuralId(value: string): string {
  return structuralIdPattern.test(value) ? value : `id-${hash8(value)}`;
}

function redactByKey(key: string, value: string): string {
  switch (key) {
    case "title":
      // Titles are short user-authored labels and pass verbatim (2026-11-27
      // posture); chat bodies never reach a `title` field.
      return redactTitle(value, value);
    case "name":
    case "displayName":
      // Card 019 Phase 3: CLI subagent labels use the same short-label posture.
      return redactTitle(value, value);
    case "status":
      return value === "started" || value === "completed" || value === "failed"
        ? value
        : redactText(value);
    case "initialLocation":
    case "projectPath":
      return redactText(value, "location");
    case "requesterUsername":
    case "requester":
    case "responderUsername":
    case "responder":
      return redactText(value, "user");
    default:
      return redactText(value);
  }
}

function resolveGeneratedAt(value: string | Date | undefined): string {
  if (value instanceof Date) return value.toISOString();
  if (typeof value === "string" && value.length > 0) return value;
  return new Date().toISOString();
}

function hash8(value: string): string {
  return createHmac("sha256", runSecret).update(value, "utf8").digest("hex").slice(0, 8);
}
