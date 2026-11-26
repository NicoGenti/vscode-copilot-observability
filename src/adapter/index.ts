import { createReadStream } from "node:fs";
import type { Dirent } from "node:fs";
import { open, readdir, stat } from "node:fs/promises";
import type { FileHandle } from "node:fs/promises";
import { extname, join, relative, resolve, sep } from "node:path";
import { createInterface } from "node:readline";

import type {
  AdapterDiagnostic,
  AdapterDiagnosticCode,
  AdapterScanResult,
  RawFileRef,
  RawInputState,
  RawMessage,
  RawRequestResult,
  RawRequestRow,
  RawSession,
  ScanVsCodeStorageOptions,
  StorageClass,
} from "./types.ts";

/**
 * Read-only VS Code Copilot chat storage adapter.
 *
 * Discovery is limited to the four verified storage locations:
 *   workspaceStorage/<hash>/chatSessions/*.json
 *   workspaceStorage/<hash>/chatSessions/*.jsonl
 *   globalStorage/emptyWindowChatSessions/*.json
 *   globalStorage/emptyWindowChatSessions/*.jsonl
 *
 * Every file is opened read-only. Nothing under the scan root is created,
 * written, renamed or deleted (DR-1).
 */

const DEFAULT_MAX_FILE_BYTES = 50 * 1024 * 1024;
const DEFAULT_READ_TIMEOUT_MS = 10_000;
const READ_CHUNK_BYTES = 1024 * 1024;
const JSON_EXTENSION = ".json";
const JSONL_EXTENSION = ".jsonl";
const SNAPSHOT_VERSION = 3;
const MAX_PATCH_DEPTH = 8;
const MAX_PATCH_NODES = 100_000;

/** Workspace hash used for `globalStorage/emptyWindowChatSessions` sessions. */
export const EMPTY_WINDOW_WORKSPACE_HASH = "emptyWindow";

interface DiscoveredFile extends RawFileRef {
  absolutePath: string;
  source: StorageClass;
  sizeBytes: number;
}

type BoundedRead =
  | { ok: true; text: string }
  | {
      ok: false;
      code: Extract<AdapterDiagnosticCode, "oversized-file" | "read-timeout" | "file-read-error">;
      message: string;
    };

/**
 * Scan the VS Code user storage read-only.
 *
 * `options.root` is required to be provided by tests; when omitted it is
 * resolved from `APPDATA` at runtime so no profile path is ever hard-coded.
 */
export async function scanVsCodeStorage(
  options: ScanVsCodeStorageOptions = {},
): Promise<AdapterScanResult> {
  const root = resolve(options.root ?? resolveDefaultRoot());
  const maxFileBytes = options.maxFileBytes ?? DEFAULT_MAX_FILE_BYTES;
  const readTimeoutMs = options.readTimeoutMs ?? DEFAULT_READ_TIMEOUT_MS;
  const result: AdapterScanResult = {
    sessions: [],
    requests: [],
    diagnostics: [],
    stats: { filesScanned: 0, jsonlLines: 0, skipped: 0 },
  };

  const files = await discoverFiles(root, result.diagnostics);
  for (const file of files) {
    result.stats.filesScanned += 1;
    if (file.source === "class-a") {
      await scanSnapshotFile(file, maxFileBytes, readTimeoutMs, result);
    } else {
      await scanOpLogFile(file, result);
    }
  }

  return result;
}

function resolveDefaultRoot(): string {
  const appData = process.env.APPDATA;
  if (appData === undefined || appData.length === 0) {
    throw new Error("APPDATA is not set; pass options.root explicitly.");
  }
  return join(appData, "Code", "User");
}

async function discoverFiles(
  root: string,
  diagnostics: AdapterDiagnostic[],
): Promise<DiscoveredFile[]> {
  const files: DiscoveredFile[] = [];

  const workspaceStorage = join(root, "workspaceStorage");
  const workspaceEntries = await readDirectory(
    workspaceStorage,
    toRelativePath(root, workspaceStorage),
    diagnostics,
  );

  for (const workspaceEntry of workspaceEntries) {
    if (!workspaceEntry.isDirectory()) continue;
    const workspaceHash = workspaceEntry.name;
    const chatSessions = join(workspaceStorage, workspaceHash, "chatSessions");
    const chatEntries = await readDirectory(
      chatSessions,
      toRelativePath(root, chatSessions),
      diagnostics,
    );
    for (const chatEntry of chatEntries) {
      if (!chatEntry.isFile()) continue;
      const source = storageClassForName(chatEntry.name);
      if (source === undefined) continue;
      await addDiscoveredFile(
        files,
        diagnostics,
        root,
        join(chatSessions, chatEntry.name),
        workspaceHash,
        source,
      );
    }
  }

  const emptyWindow = join(root, "globalStorage", "emptyWindowChatSessions");
  const emptyWindowEntries = await readDirectory(
    emptyWindow,
    toRelativePath(root, emptyWindow),
    diagnostics,
  );
  for (const entry of emptyWindowEntries) {
    if (!entry.isFile()) continue;
    const source = storageClassForName(entry.name);
    if (source === undefined) continue;
    await addDiscoveredFile(
      files,
      diagnostics,
      root,
      join(emptyWindow, entry.name),
      EMPTY_WINDOW_WORKSPACE_HASH,
      source,
    );
  }

  files.sort((left, right) => left.relativePath.localeCompare(right.relativePath));
  return files;
}

async function addDiscoveredFile(
  files: DiscoveredFile[],
  diagnostics: AdapterDiagnostic[],
  root: string,
  absolutePath: string,
  workspaceHash: string,
  source: StorageClass,
): Promise<void> {
  const relativePath = toRelativePath(root, absolutePath);
  let sizeBytes: number;
  try {
    sizeBytes = (await stat(absolutePath)).size;
  } catch {
    diagnostics.push({
      code: "file-stat-error",
      file: relativePath,
      message: "file metadata could not be read; skipped",
    });
    return;
  }
  files.push({ absolutePath, workspaceHash, relativePath, source, sizeBytes });
}

async function readDirectory(
  absolutePath: string,
  relativePath: string,
  diagnostics: AdapterDiagnostic[],
): Promise<Dirent[]> {
  try {
    return await readdir(absolutePath, { withFileTypes: true });
  } catch (error) {
    if (isMissingPathError(error)) return [];
    diagnostics.push({
      code: "directory-read-error",
      file: relativePath,
      message: "storage directory could not be read",
    });
    return [];
  }
}

function storageClassForName(fileName: string): StorageClass | undefined {
  const extension = extname(fileName).toLowerCase();
  if (extension === JSON_EXTENSION) return "class-a";
  if (extension === JSONL_EXTENSION) return "class-b";
  return undefined;
}

async function scanSnapshotFile(
  file: DiscoveredFile,
  maxFileBytes: number,
  readTimeoutMs: number,
  result: AdapterScanResult,
): Promise<void> {
  if (file.sizeBytes > maxFileBytes) {
    result.stats.skipped += 1;
    result.diagnostics.push({
      code: "oversized-file",
      file: file.relativePath,
      message: "file exceeds the maximum read size; skipped",
    });
    return;
  }

  const read = await readBoundedText(file.absolutePath, maxFileBytes, readTimeoutMs);
  if (!read.ok) {
    result.stats.skipped += 1;
    result.diagnostics.push({
      code: read.code,
      file: file.relativePath,
      message: read.message,
    });
    return;
  }

  let parsed: unknown;
  try {
    parsed = JSON.parse(read.text);
  } catch {
    result.diagnostics.push({
      code: "json-parse-error",
      file: file.relativePath,
      message: "file is not valid JSON",
    });
    return;
  }

  const snapshot = asRecord(parsed);
  if (snapshot === undefined) {
    result.diagnostics.push({
      code: "snapshot-invalid-shape",
      file: file.relativePath,
      message: "snapshot root is not a JSON object",
    });
    return;
  }

  const session = buildSession(snapshot, file, "class-a", result.diagnostics);
  result.sessions.push(session);
  collectSnapshotRequests(snapshot, file, session.sessionId, result);
}

async function readBoundedText(
  absolutePath: string,
  maxFileBytes: number,
  readTimeoutMs: number,
): Promise<BoundedRead> {
  const deadline = Date.now() + readTimeoutMs;
  let handle: FileHandle | undefined;
  try {
    handle = await open(absolutePath, "r");
    const chunks: Buffer[] = [];
    let totalBytes = 0;

    for (;;) {
      if (Date.now() > deadline) {
        return {
          ok: false,
          code: "read-timeout",
          message: "read guard elapsed before the file finished; skipped",
        };
      }
      const remainingBytes = maxFileBytes + 1 - totalBytes;
      if (remainingBytes <= 0) {
        return {
          ok: false,
          code: "oversized-file",
          message: "file exceeds the maximum read size; skipped",
        };
      }
      const buffer = Buffer.alloc(Math.min(READ_CHUNK_BYTES, remainingBytes));
      const { bytesRead } = await handle.read(buffer, 0, buffer.length, null);
      if (bytesRead === 0) break;
      totalBytes += bytesRead;
      if (totalBytes > maxFileBytes) {
        return {
          ok: false,
          code: "oversized-file",
          message: "file exceeds the maximum read size; skipped",
        };
      }
      chunks.push(buffer.subarray(0, bytesRead));
    }

    return { ok: true, text: Buffer.concat(chunks).toString("utf8") };
  } catch {
    return {
      ok: false,
      code: "file-read-error",
      message: "file could not be read; skipped",
    };
  } finally {
    await handle?.close().catch(() => undefined);
  }
}

async function scanOpLogFile(file: DiscoveredFile, result: AdapterScanResult): Promise<void> {
  const stream = createReadStream(file.absolutePath, { encoding: "utf8" });
  const lines = createInterface({ input: stream, crlfDelay: Infinity });
  let lineNumber = 0;
  let currentSessionId: string | undefined;

  try {
    for await (const rawLine of lines) {
      lineNumber += 1;
      result.stats.jsonlLines += 1;
      const line = rawLine.trim();
      if (line.length === 0) continue;

      let parsed: unknown;
      try {
        parsed = JSON.parse(line);
      } catch {
        result.diagnostics.push({
          code: "jsonl-malformed-line",
          file: file.relativePath,
          message: "line is not valid JSON",
          line: lineNumber,
        });
        continue;
      }

      const record = asRecord(parsed);
      if (record === undefined) {
        result.diagnostics.push({
          code: "jsonl-invalid-line",
          file: file.relativePath,
          message: "line is not an op-log object with a numeric kind",
          line: lineNumber,
        });
        continue;
      }

      const kind = numberField(record, "kind");
      if (kind === undefined) {
        result.diagnostics.push({
          code: "jsonl-invalid-line",
          file: file.relativePath,
          message: "line is not an op-log object with a numeric kind",
          line: lineNumber,
        });
        continue;
      }

      if (kind === 0) {
        const snapshot = asRecord(record.v);
        if (snapshot === undefined) {
          result.diagnostics.push({
            code: "jsonl-invalid-line",
            file: file.relativePath,
            message: "session root is not a JSON object",
            line: lineNumber,
          });
          continue;
        }
        const session = buildSession(snapshot, file, "class-b", result.diagnostics);
        result.sessions.push(session);
        currentSessionId = session.sessionId;
      } else if (kind === 1) {
        // Positional ops are intentionally not consumed in v1.
      } else if (kind === 2) {
        extractRequestRows(record.v, file, currentSessionId, result);
      } else {
        result.diagnostics.push({
          code: "jsonl-unknown-kind",
          file: file.relativePath,
          message: "unsupported op-log kind",
          line: lineNumber,
        });
      }
    }
  } catch {
    result.diagnostics.push({
      code: "jsonl-read-error",
      file: file.relativePath,
      message: "op-log could not be read",
    });
  } finally {
    lines.close();
    stream.destroy();
  }
}

function extractRequestRows(
  patch: unknown,
  file: RawFileRef,
  sessionId: string | undefined,
  result: AdapterScanResult,
): void {
  let visited = 0;

  const visit = (node: unknown, depth: number): void => {
    if (depth > MAX_PATCH_DEPTH || visited >= MAX_PATCH_NODES) return;
    visited += 1;

    if (Array.isArray(node)) {
      for (const item of node) visit(item, depth + 1);
      return;
    }

    const record = asRecord(node);
    if (record === undefined) return;

    if (isRequestRecord(record)) {
      result.requests.push(
        buildRequestRow(record, file, sessionId, "class-b", result.diagnostics),
      );
      return;
    }

    for (const child of Object.values(record)) visit(child, depth + 1);
  };

  visit(patch, 0);
}

/**
 * Class B rows are matched by the one key that is always present on a request
 * patch record. Missing `timestamp`/`modelId` are reported by
 * `buildRequestRow` as `missing-request-field` diagnostics and still yield a
 * typed partial row — a silently dropped request would lose token usage.
 */
function isRequestRecord(record: Record<string, unknown>): boolean {
  return stringField(record, "requestId") !== undefined;
}

function collectSnapshotRequests(
  snapshot: Record<string, unknown>,
  file: RawFileRef,
  sessionId: string | undefined,
  result: AdapterScanResult,
): void {
  const requests = snapshot.requests;
  if (!Array.isArray(requests)) return;

  for (const entry of requests) {
    const requestRecord = asRecord(entry);
    if (requestRecord === undefined) {
      result.diagnostics.push({
        code: "invalid-request-entry",
        file: file.relativePath,
        message: "request entry is not an object",
      });
      continue;
    }
    result.requests.push(
      buildRequestRow(requestRecord, file, sessionId, "class-a", result.diagnostics),
    );
  }
}

function buildSession(
  snapshot: Record<string, unknown>,
  file: RawFileRef,
  source: StorageClass,
  diagnostics: AdapterDiagnostic[],
): RawSession {
  const session: RawSession = {
    workspaceHash: file.workspaceHash,
    relativePath: file.relativePath,
    sizeBytes: file.sizeBytes,
    source,
  };

  const schemaVersion = numberField(snapshot, "__schemaVersion");
  if (schemaVersion !== undefined) {
    session.schemaVersion = schemaVersion;
    if (schemaVersion !== SNAPSHOT_VERSION) {
      diagnostics.push({
        code: "unexpected-schema-version",
        file: file.relativePath,
        message: "snapshot version is not 3",
      });
    }
  }

  const version = numberField(snapshot, "version");
  if (version !== undefined) {
    session.version = version;
    if (version !== SNAPSHOT_VERSION) {
      diagnostics.push({
        code: "unexpected-schema-version",
        file: file.relativePath,
        message: "snapshot version is not 3",
      });
    }
  }

  const sessionId = stringField(snapshot, "sessionId");
  if (sessionId !== undefined) session.sessionId = sessionId;
  else diagnostics.push(missingField(file, "missing-session-field", "sessionId"));

  const creationDate = numberField(snapshot, "creationDate");
  if (creationDate !== undefined) session.creationDate = creationDate;
  else diagnostics.push(missingField(file, "missing-session-field", "creationDate"));

  const lastMessageDate = numberField(snapshot, "lastMessageDate");
  if (lastMessageDate !== undefined) session.lastMessageDate = lastMessageDate;

  const customTitle = stringField(snapshot, "customTitle");
  if (customTitle !== undefined) session.customTitle = customTitle;

  const isImported = booleanField(snapshot, "isImported");
  if (isImported !== undefined) session.isImported = isImported;

  const initialLocation = stringField(snapshot, "initialLocation");
  if (initialLocation !== undefined) session.initialLocation = initialLocation;

  const requesterUsername = stringField(snapshot, "requesterUsername");
  if (requesterUsername !== undefined) session.requesterUsername = requesterUsername;

  const responderUsername = stringField(snapshot, "responderUsername");
  if (responderUsername !== undefined) session.responderUsername = responderUsername;

  if (!Array.isArray(snapshot.requests)) {
    diagnostics.push(missingField(file, "missing-session-field", "requests"));
  }

  return session;
}

function buildRequestRow(
  request: Record<string, unknown>,
  file: RawFileRef,
  sessionId: string | undefined,
  source: StorageClass,
  diagnostics: AdapterDiagnostic[],
): RawRequestRow {
  const row: RawRequestRow = {
    workspaceHash: file.workspaceHash,
    relativePath: file.relativePath,
    sizeBytes: file.sizeBytes,
    source,
  };
  if (sessionId !== undefined) row.sessionId = sessionId;

  const requestId = stringField(request, "requestId");
  if (requestId !== undefined) row.requestId = requestId;
  else diagnostics.push(missingField(file, "missing-request-field", "requestId"));

  const timestamp = numberField(request, "timestamp");
  if (timestamp !== undefined) row.timestamp = timestamp;
  else diagnostics.push(missingField(file, "missing-request-field", "timestamp"));

  const modelId = stringField(request, "modelId");
  if (modelId !== undefined) row.modelId = modelId;
  else diagnostics.push(missingField(file, "missing-request-field", "modelId"));

  const message = asRecord(request.message);
  if (message !== undefined) row.message = message as unknown as RawMessage;

  if (Array.isArray(request.response)) row.response = request.response;

  const requestResult = asRecord(request.result);
  if (requestResult !== undefined) {
    row.result = requestResult as unknown as RawRequestResult;
  }

  const timeSpentWaiting = numberField(request, "timeSpentWaiting");
  if (timeSpentWaiting !== undefined) row.timeSpentWaiting = timeSpentWaiting;

  const vote = numberField(request, "vote");
  if (vote !== undefined) row.vote = vote;

  const inputState = asRecord(request.inputState);
  if (inputState !== undefined) row.inputState = inputState as unknown as RawInputState;

  return row;
}

function missingField(
  file: RawFileRef,
  code: Extract<AdapterDiagnosticCode, "missing-session-field" | "missing-request-field">,
  field: string,
): AdapterDiagnostic {
  return {
    code,
    file: file.relativePath,
    message: `missing or invalid field: ${field}`,
  };
}

function asRecord(value: unknown): Record<string, unknown> | undefined {
  if (typeof value !== "object" || value === null || Array.isArray(value)) return undefined;
  return value as Record<string, unknown>;
}

function stringField(record: Record<string, unknown>, key: string): string | undefined {
  const value = record[key];
  return typeof value === "string" ? value : undefined;
}

function numberField(record: Record<string, unknown>, key: string): number | undefined {
  const value = record[key];
  return typeof value === "number" && Number.isFinite(value) ? value : undefined;
}

function booleanField(record: Record<string, unknown>, key: string): boolean | undefined {
  const value = record[key];
  return typeof value === "boolean" ? value : undefined;
}

function toRelativePath(root: string, absolutePath: string): string {
  return relative(root, absolutePath).split(sep).join("/");
}

function isMissingPathError(error: unknown): boolean {
  if (typeof error !== "object" || error === null || !("code" in error)) return false;
  const code = (error as { code?: unknown }).code;
  return code === "ENOENT" || code === "ENOTDIR";
}

export type {
  AdapterDiagnostic,
  AdapterDiagnosticCode,
  AdapterScanResult,
  AdapterStats,
  RawChatSessionSnapshotV3,
  RawFileRef,
  RawOpLogLine,
  RawOpLogPatchLine,
  RawOpLogPositionalLine,
  RawOpLogRootLine,
  RawRequestRow,
  RawSession,
  RawSnapshotRequest,
  ScanVsCodeStorageOptions,
  StorageClass,
} from "./types.ts";
export type {
  RawInputState,
  RawMessage,
  RawMessagePart,
  RawModelMetadata,
  RawRequestMetadata,
  RawRequestResult,
  RawRequestSummary,
  RawRequestTimings,
  RawSelectedModel,
  RawSummaryUsage,
  RawTokenUsageDetails,
} from "./types.ts";
