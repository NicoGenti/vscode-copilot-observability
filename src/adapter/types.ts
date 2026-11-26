/**
 * Raw, schema-tolerant storage records for the VS Code Copilot chat files.
 *
 * These types mirror the on-disk shapes recorded by the structure-only probe.
 * Every field is optional on purpose (DR-11): a missing or drifted field yields
 * a typed partial record plus an adapter diagnostic, never a throw.
 *
 * No logic lives in this file.
 */

/** Storage classes: Class A `.json` snapshots, Class B `.jsonl` op-logs. */
export type StorageClass = "class-a" | "class-b";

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

/** `result.timings` for a request. */
export interface RawRequestTimings {
  firstProgress?: number;
  totalElapsed?: number;
}

/** `result.metadata` for a request; usage fields appear only in Class B. */
export interface RawRequestMetadata {
  agentId?: string;
  toolCallRounds?: unknown[];
  promptTokens?: number;
  outputTokens?: number;
  summaries?: RawRequestSummary[];
}

/** `result` for a request. */
export interface RawRequestResult {
  timings?: RawRequestTimings;
  metadata?: RawRequestMetadata;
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

/** `inputState.selectedModel` for a request. */
export interface RawSelectedModel {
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

/** One request object as stored inside a Class A snapshot's `requests[]`. */
export interface RawSnapshotRequest {
  requestId?: string;
  timestamp?: number;
  modelId?: string;
  message?: RawMessage;
  response?: unknown[];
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

/** Class B op-log line with kind 1: positional ops, not consumed in v1. */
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

/** A session root extracted from a Class A snapshot or a Class B kind-0 line. */
export interface RawSession extends RawFileRef {
  source: StorageClass;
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
  response?: unknown[];
  result?: RawRequestResult;
  timeSpentWaiting?: number;
  vote?: number;
  inputState?: RawInputState;
}

/** Stable diagnostic codes emitted by the adapter. */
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
  | "jsonl-read-error";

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
}

/** Options for `scanVsCodeStorage`. */
export interface ScanVsCodeStorageOptions {
  /** Storage root; defaults to `%APPDATA%/Code/User` resolved at call time. */
  root?: string;
  /** Class A read cap in bytes; defaults to 50 MB. */
  maxFileBytes?: number;
  /** Class A read guard in milliseconds. */
  readTimeoutMs?: number;
}

/** Result of a read-only storage scan. */
export interface AdapterScanResult {
  sessions: RawSession[];
  requests: RawRequestRow[];
  diagnostics: AdapterDiagnostic[];
  stats: AdapterStats;
}
