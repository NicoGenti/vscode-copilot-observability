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

import type {
  AdapterDiagnostic,
  AdapterScanResult,
  RawRequestRow,
  RawSession,
  RawSummaryUsage,
  StorageClass,
} from "../adapter/types.ts";

import { asRedactable } from "./types.ts";
import type {
  CoreDiagnostic,
  NormalizedScan,
  Redactable,
  Request,
  RequestTiming,
  Session,
  TokenUsage,
} from "./types.ts";

const UNKNOWN_MODEL = "unknown-model";

interface SessionAccumulator {
  key: string;
  workspaceHash: string;
  sessionId: string | null;
  title: Redactable | null;
  titleSource: StorageClass | null;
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
  timing: RequestTiming;
  waitMs: number | null;
  usage: TokenUsage | null;
  vote: number | null;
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
  const diagnostics = dedupeDiagnostics([...result.diagnostics, ...diagsFromAdapter]);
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

  const requests = new Map<string, RequestAccumulator>();
  let anonymousIndex = 0;
  for (const row of result.requests) {
    const sessionKey = resolveSessionKey(row, sessions, fileToSessionKey);
    const hasRequestId = typeof row.requestId === "string" && row.requestId.length > 0;
    const groupKey = hasRequestId
      ? `${sessionKey}|request:${row.requestId}`
      : `${sessionKey}|anonymous:${anonymousIndex++}`;

    const existing = requests.get(groupKey);
    if (existing === undefined) {
      requests.set(groupKey, createRequestAccumulator(groupKey, sessionKey, row));
    } else {
      mergeRequestAccumulator(existing, row);
    }
  }

  const sessionIds = new Map<string, string>();
  for (const [key, accumulator] of sessions) {
    sessionIds.set(key, accumulator.sessionId ?? `session-${hash8(key)}`);
  }

  const materializedRequests: Request[] = [];
  const requestsBySessionKey = new Map<string, Request[]>();
  for (const accumulator of requests.values()) {
    const sessionId =
      sessionIds.get(accumulator.sessionKey) ?? `session-${hash8(accumulator.sessionKey)}`;
    const request = materializeRequest(accumulator, sessionId);
    materializedRequests.push(request);
    const bucket = requestsBySessionKey.get(accumulator.sessionKey);
    if (bucket === undefined) requestsBySessionKey.set(accumulator.sessionKey, [request]);
    else bucket.push(request);
  }
  materializedRequests.sort(compareRequests);

  const normalizedSessions: Session[] = [];
  for (const [key, accumulator] of sessions) {
    const sessionRequests = requestsBySessionKey.get(key) ?? [];
    const sessionId = sessionIds.get(key) ?? `session-${hash8(key)}`;
    normalizedSessions.push(materializeSession(accumulator, sessionId, sessionRequests, diagnostics));
  }
  normalizedSessions.sort((left, right) => left.id.localeCompare(right.id));

  return {
    sessions: normalizedSessions,
    requests: materializedRequests,
    diagnostics,
    stats: result.stats,
  };
}

function sessionKeyFor(raw: RawSession): string {
  return typeof raw.sessionId === "string" && raw.sessionId.length > 0
    ? `id:${raw.sessionId}`
    : `file:${raw.relativePath}`;
}

function resolveSessionKey(
  row: RawRequestRow,
  sessions: ReadonlyMap<string, SessionAccumulator>,
  fileToSessionKey: ReadonlyMap<string, string>,
): string {
  if (typeof row.sessionId === "string" && row.sessionId.length > 0) {
    const byId = `id:${row.sessionId}`;
    if (sessions.has(byId)) return byId;
  }
  const byFile = fileToSessionKey.get(row.relativePath);
  if (byFile !== undefined) return byFile;
  if (typeof row.sessionId === "string" && row.sessionId.length > 0) return `id:${row.sessionId}`;
  return `file:${row.relativePath}`;
}

function createSessionAccumulator(key: string, raw: RawSession): SessionAccumulator {
  return {
    key,
    workspaceHash: raw.workspaceHash,
    sessionId: nonEmpty(raw.sessionId),
    title: null,
    titleSource: null,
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
): RequestAccumulator {
  return {
    sessionKey,
    requestId: nonEmpty(row.requestId),
    groupKey,
    timestamp: finiteOrNull(row.timestamp),
    modelId: nonEmpty(row.modelId),
    timing: {
      firstProgressMs: finiteOrNull(row.result?.timings?.firstProgress),
      totalElapsedMs: finiteOrNull(row.result?.timings?.totalElapsed),
    },
    waitMs: finiteOrNull(row.timeSpentWaiting),
    usage: extractUsage(row),
    vote: finiteOrNull(row.vote),
  };
}

function mergeRequestAccumulator(accumulator: RequestAccumulator, row: RawRequestRow): void {
  if (accumulator.timestamp === null) accumulator.timestamp = finiteOrNull(row.timestamp);
  if (accumulator.modelId === null) accumulator.modelId = nonEmpty(row.modelId);

  if (accumulator.timing.firstProgressMs === null) {
    accumulator.timing.firstProgressMs = finiteOrNull(row.result?.timings?.firstProgress);
  }
  if (accumulator.timing.totalElapsedMs === null) {
    accumulator.timing.totalElapsedMs = finiteOrNull(row.result?.timings?.totalElapsed);
  }
  if (accumulator.waitMs === null) accumulator.waitMs = finiteOrNull(row.timeSpentWaiting);
  if (accumulator.vote === null) accumulator.vote = finiteOrNull(row.vote);

  accumulator.usage = mergeUsage(accumulator.usage, extractUsage(row));
}

function materializeRequest(accumulator: RequestAccumulator, sessionId: string): Request {
  return {
    id: accumulator.requestId ?? `request-${hash8(accumulator.groupKey)}`,
    sessionId,
    timestamp: accumulator.timestamp,
    modelId: accumulator.modelId ?? UNKNOWN_MODEL,
    timing: {
      firstProgressMs: accumulator.timing.firstProgressMs,
      totalElapsedMs: accumulator.timing.totalElapsedMs,
    },
    waitMs: accumulator.waitMs,
    usage: accumulator.usage,
    vote: accumulator.vote,
  };
}

function materializeSession(
  accumulator: SessionAccumulator,
  id: string,
  sessionRequests: readonly Request[],
  diagnostics: readonly CoreDiagnostic[],
): Session {
  const requestTimestamps = sessionRequests
    .map((request) => request.timestamp)
    .filter(isFiniteNumber);

  return {
    id,
    workspaceHash: accumulator.workspaceHash,
    title: accumulator.title,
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
    modelIds: [...new Set(sessionRequests.map((request) => request.modelId))]
      .filter((modelId) => modelId !== UNKNOWN_MODEL)
      .sort(),
    hasTokenUsage: sessionRequests.some((request) => request.usage !== null),
    diagnostics: diagnostics.filter((diagnostic) => accumulator.files.has(diagnostic.file)),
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
 * Token usage exists only in Class B request metadata. The direct
 * `promptTokens`/`outputTokens` fields win over `summaries[]`, which are summed
 * only for the counters they carry.
 */
function extractUsage(row: RawRequestRow): TokenUsage | null {
  const metadata = row.result?.metadata;
  const summaries = Array.isArray(metadata?.summaries) ? metadata.summaries : [];
  const usageBlocks = summaries
    .map((summary) => summary?.usage)
    .filter((usage): usage is RawSummaryUsage => usage !== undefined);

  const promptFromMetadata = finiteOrNull(metadata?.promptTokens);
  const outputFromMetadata = finiteOrNull(metadata?.outputTokens);

  const prompt = promptFromMetadata ?? sumPresent(usageBlocks.map((u) => finiteOrNull(u.prompt_tokens)));
  const output = outputFromMetadata ?? sumPresent(usageBlocks.map((u) => finiteOrNull(u.completion_tokens)));
  const cached = sumPresent(
    usageBlocks.map((u) => finiteOrNull(u.prompt_tokens_details?.cached_tokens)),
  );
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

function hash8(value: string): string {
  return createHash("sha256").update(value, "utf8").digest("hex").slice(0, 8);
}
