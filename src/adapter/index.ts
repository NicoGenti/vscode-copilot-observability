import { createReadStream, existsSync } from "node:fs";
import type { Dirent } from "node:fs";
import { open, readdir, stat } from "node:fs/promises";
import type { FileHandle } from "node:fs/promises";
import { extname, join, relative, resolve, sep } from "node:path";
import { createInterface } from "node:readline";
import { createHash } from "node:crypto";

/**
 * `node:sqlite` compatibility statement (verified 2026-11-26, DR-1/DR-13).
 *
 * Check command `node -e "import('node:sqlite').then(...)"` exits 0 and prints
 * `ok [DatabaseSync, Session, StatementSync, backup, constants, default]`.
 * `node:sqlite` has been unflagged since Node 22.13 but is still experimental:
 * on this machine (Node v24.18.0) importing it emits NO `ExperimentalWarning`;
 * Node 22.18 (the package `engines` floor) may print one — harmless.
 * `new DatabaseSync(path, { readOnly: true })` opens the LIVE store and lets
 * SQLite resolve sibling `-wal`/`-shm` files; the main/WAL files are never
 * copied away from the live path. No fallback SQLite reader is vendored: that
 * would need explicit user approval (card 002 Phase 1).
 */
import { DatabaseSync } from "node:sqlite";

import {
  parseWorkspaceYaml,
  projectMappingsFromStoreSessions,
  readAgentHostProjectMappings,
  readSidebarSessionMappings,
  readWorkspaceStorageProjectMappings,
  sessionStateProjectMapping,
} from "./project.ts";
import type {
  AdapterDiagnostic,
  AdapterDiagnosticCode,
  AdapterScanResult,
  AdapterStats,
  ProjectPathMapping,
  RawFileRef,
  RawInputState,
  RawMessage,
  RawModelLimits,
  RawRequestResult,
  RawRequestRow,
  RawResponseEntry,
  RawSession,
  RawSessionStateAssistantMessage,
  RawSessionStateAttachment,
  RawSessionStateCompaction,
  RawSessionStateEvent,
  RawSessionStateFileEdit,
  RawSessionStateSession,
  RawSessionStateShellExecution,
  RawSessionStateShutdown,
  RawSessionStateSubagent,
  RawSessionStateSystemMessage,
  RawSessionStateTitleChanged,
  RawSessionStateToolError,
  RawSessionStateToolExecution,
  RawSessionStateToolRequest,
  RawSessionStateToolResult,
  RawSessionStateTurn,
  RawSessionStateUsageInfo,
  RawSessionStateUsageRecord,
  RawSessionStateUserMessage,
  RawSessionStateWorkspace,
  RawStoreChatLink,
  RawStoreScan,
  RawStoreSession,
  RawStoreUsageEvent,
  RawSummaryUsage,
  ScanVsCodeStorageOptions,
  StorageClass,
  StoreKey,
} from "./types.ts";

/**
 * Read-only VS Code Copilot chat storage adapter.
 *
 * Discovery covers the verified storage locations:
 *   workspaceStorage/<hash>/chatSessions/*.json
 *   workspaceStorage/<hash>/chatSessions/*.jsonl
 *   globalStorage/emptyWindowChatSessions/*.json
 *   globalStorage/emptyWindowChatSessions/*.jsonl
 *   globalStorage/agent-host.db (read-only SQLite, Copilot provider only)
 *   globalStorage/github.copilot-chat/session-store.db (read-only SQLite)
 *   %USERPROFILE%/.copilot/session-store.db (read-only SQLite)
 *   %USERPROFILE%/.copilot/session-state/<uuid>/ (workspace.yaml + events.jsonl)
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
/**
 * Upper bound for a kind-1 `["requests", <index>, …]` write. Indices in real
 * op-logs are small; anything above this guard is treated as a malformed patch
 * instead of allocating sparse reconstruction state (DR-11).
 */
const MAX_REQUEST_INDEX = 100_000;
const REQUESTS_PATH_ROOT = "requests";
/**
 * Per-scan cap on adapter diagnostics. A malformed op-log can otherwise emit
 * one diagnostic per line — volume that grows with the file, not with the
 * sessions. Pushes past this bound are dropped and counted, then reported once
 * as a `diagnostics-overflow` aggregate (DR-2/DR-11: count only, never the
 * dropped payloads).
 */
const MAX_DIAGNOSTICS = 1_000;
/**
 * Keys that must never be written by a scanned kind-1 patch. JSON.parse keeps
 * `"__proto__"` as an OWN data property, so the guard classifies by own key
 * name (never by prototype identity) before any record is read or written;
 * reading `cursor["__proto__"]` would traverse the prototype getter (DR-11).
 */
const DANGEROUS_KEYS: ReadonlySet<string> = new Set(["__proto__", "prototype", "constructor"]);

function isDangerousKey(key: string): boolean {
  return DANGEROUS_KEYS.has(key);
}

const AGENT_HOST_RELATIVE_PATH = "globalStorage/agent-host.db";
const COPILOT_CHAT_RELATIVE_PATH = "globalStorage/github.copilot-chat/session-store.db";
const CLI_STORE_RELATIVE_PATH = ".copilot/session-store.db";
const SESSION_STATE_RELATIVE_PATH = ".copilot/session-state";
const WORKSPACE_STORAGE_RELATIVE_PATH = "workspaceStorage";
const EMPTY_WINDOW_RELATIVE_PATH = "globalStorage/emptyWindowChatSessions";

const COPILOT_CHAT_SCHEMA_VERSION = 3;
const CLI_STORE_SCHEMA_VERSION = 10;
const COPILOT_PROVIDER = "copilotcli";

/**
 * Shape gate for every structural id the adapter emits verbatim (DR-3 amended:
 * ids pass the single redaction gate only while id-shaped). Store-qualified
 * session ids, usage request ids and child ids must satisfy this.
 */
const STRUCTURAL_ID_PATTERN = /^[A-Za-z0-9._-]{1,128}$/;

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
 * One positional op from a Class B kind-1 line: `k` is the write path and `v`
 * the value. Real op-logs carry either `{kind:1, k:[…], v}` (single op) or
 * `{kind:1, v:[{k:[…], v}, …]}` (batched ops); both are accepted.
 */
interface PositionalOp {
  k: unknown[];
  v: unknown;
}

/**
 * In-memory per-session request array rebuilt from kind-1 positional writes.
 * `snapshotRequests` is the kind-0 root array and therefore the BASE state;
 * `patches` holds last-write-wins kind-1 values written later in the op-log, so
 * a patch overwrites the base value it shares a path with. Nothing is written
 * back to the source file (DR-1).
 */
interface RequestReconstructionState {
  sessionId: string | undefined;
  snapshotRequests: readonly unknown[];
  patches: Map<number, Record<string, unknown>>;
}


/**
 * The one diagnostics array every adapter push site writes to. `push` no-ops
 * past the per-scan budget while counting the dropped entries, so both
 * transient and retained growth stay bounded at all 31 `index.ts` push sites
 * and the 5 optional-chained `project.ts` sites without editing any of them
 * (DR-11: the budget degrades to counts, never a throw).
 */
interface DiagnosticsBudget {
  /** Threaded array; every push site keeps calling `.push` unchanged. */
  diagnostics: AdapterDiagnostic[];
  /** Append the single end-of-scan overflow aggregate when pushes were dropped. */
  finalize(): void;
}

/**
 * Create the budgeted diagnostics array. The `push` override is a non-enumerable
 * own property, so the array still serializes, iterates and deep-equals like a
 * plain `AdapterDiagnostic[]`. The overflow aggregate is appended past the
 * budget by a direct index write in {@link DiagnosticsBudget.finalize}.
 */
function createDiagnosticsBudget(limit: number): DiagnosticsBudget {
  const diagnostics: AdapterDiagnostic[] = [];
  let dropped = 0;

  const budgetedPush = (...items: AdapterDiagnostic[]): number => {
    for (const item of items) {
      if (diagnostics.length < limit) {
        diagnostics[diagnostics.length] = item;
      } else {
        dropped += 1;
      }
    }
    return diagnostics.length;
  };

  Object.defineProperty(diagnostics, "push", {
    value: budgetedPush,
    enumerable: false,
    configurable: true,
    writable: true,
  });

  return {
    diagnostics,
    finalize(): void {
      if (dropped === 0) return;
      diagnostics[diagnostics.length] = {
        code: "diagnostics-overflow",
        file: "",
        message: `${dropped} diagnostic(s) suppressed by the ${limit}-entry per-scan budget`,
      };
    },
  };
}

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
  // The single allocation boundary: every push site below (and every reader the
  // scan threads this array into) writes through this budgeted array.
  const budget = createDiagnosticsBudget(MAX_DIAGNOSTICS);
  const result: AdapterScanResult = {
    sessions: [],
    requests: [],
    diagnostics: budget.diagnostics,
    stats: {
      filesScanned: 0,
      jsonlLines: 0,
      skipped: 0,
      sqliteStoresScanned: 0,
      sqliteRows: 0,
      sessionStateSessions: 0,
    },
    stores: emptyStoreScan(),
    sessionState: [],
    projectMappings: [],
  };

  const files = await discoverFiles(root, result.diagnostics);
  for (const file of files) {
    result.stats.filesScanned += 1;
    if (file.source === "class-a") {
      await scanSnapshotFile(file, maxFileBytes, readTimeoutMs, result);
    } else {
      await scanOpLogFile(file, maxFileBytes, readTimeoutMs, result);
    }
  }

  const copilotHome = resolveCopilotHome(options);
  const storeScan = scanSqliteStores(
    root,
    copilotHome,
    result.diagnostics,
    result.stats,
    result.requests,
  );
  result.stores = storeScan.stores;
  result.stats.sqliteStoresScanned = storeScan.stores.storesScanned.length;

  const sessionState = await scanSessionState(
    copilotHome,
    result.diagnostics,
    maxFileBytes,
    readTimeoutMs,
  );
  result.sessionState = sessionState;
  result.stats.sessionStateSessions = sessionState.length;

  const projectMappings: ProjectPathMapping[] = [
    ...(await readWorkspaceStorageProjectMappings(
      root,
      result.diagnostics,
      maxFileBytes,
      readTimeoutMs,
    )),
    ...projectMappingsFromStoreSessions(storeScan.stores.sessions),
    ...(copilotHome === undefined
      ? []
      : await readSidebarSessionMappings(
          copilotHome,
          result.diagnostics,
          maxFileBytes,
          readTimeoutMs,
        )),
    ...sessionState
      .map((session) => sessionStateProjectMapping(session.sessionId, session.workspace))
      .filter((mapping): mapping is ProjectPathMapping => mapping !== undefined),
    ...storeScan.projectMappings,
  ];
  result.projectMappings = projectMappings.sort(compareProjectMappings);

  budget.finalize();
  return result;
}

/**
 * Resolve the Copilot home (`%USERPROFILE%`) for `.copilot/*` surfaces.
 *
 * When `root` is overridden without an explicit `copilotHome`, the home
 * surfaces are skipped: that combination is the fixture-scan shape, and a test
 * scan must never reach live user storage (DR-10). A machine without CLI
 * sessions still scans fine because every home surface fails soft.
 */
function resolveCopilotHome(options: ScanVsCodeStorageOptions): string | undefined {
  if (options.copilotHome !== undefined && options.copilotHome.length > 0) {
    return resolve(options.copilotHome);
  }
  if (options.root !== undefined) return undefined;
  const home = process.env.USERPROFILE ?? process.env.HOME;
  return home !== undefined && home.length > 0 ? resolve(home) : undefined;
}

function emptyStoreScan(): RawStoreScan {
  return {
    sessions: [],
    usageEvents: [],
    chatLinks: [],
    agentHostProjectState: [],
    storesScanned: [],
    filteredProviderCounts: {},
  };
}

function compareProjectMappings(left: ProjectPathMapping, right: ProjectPathMapping): number {
  const source = left.source.localeCompare(right.source);
  if (source !== 0) return source;
  const session = (left.sessionId ?? "").localeCompare(right.sessionId ?? "");
  if (session !== 0) return session;
  const workspace = (left.workspaceHash ?? "").localeCompare(right.workspaceHash ?? "");
  if (workspace !== 0) return workspace;
  return (left.projectPath ?? "").localeCompare(right.projectPath ?? "");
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

/**
 * Origin store for a chat-file session, derived from its scan-relative path
 * (card 004 Phase 1). `workspaceStorage/<hash>/chatSessions/**` is an
 * editor-chat session; `globalStorage/emptyWindowChatSessions/**` is an
 * empty-window session. Anything else is a legacy/unknown path and stays
 * untagged (`undefined`), which core turns into `originStore: null` (DR-11).
 *
 * This is read-time metadata only: nothing is written back to storage (DR-1).
 */
function originStoreForRelativePath(relativePath: string): StoreKey | undefined {
  if (relativePath.startsWith(`${EMPTY_WINDOW_RELATIVE_PATH}/`)) return "empty-window";
  if (relativePath.startsWith(`${WORKSPACE_STORAGE_RELATIVE_PATH}/`)) return "editor-chat";
  return undefined;
}

interface SqliteStoreScanResult {
  stores: RawStoreScan;
  projectMappings: ProjectPathMapping[];
}

/**
 * Open and read the three SQLite stores read-only.
 *
 * Absent stores are simply not scanned (a machine without Copilot CLI sessions
 * must scan fine). Every open is `{ readOnly: true }` against the live path so
 * SQLite can honour sibling `-wal`/`-shm` files; the files are never copied.
 */
function scanSqliteStores(
  root: string,
  copilotHome: string | undefined,
  diagnostics: AdapterDiagnostic[],
  stats: AdapterStats,
  requestRows: RawRequestRow[],
): SqliteStoreScanResult {
  const stores = emptyStoreScan();
  const projectMappings: ProjectPathMapping[] = [];

  // Register note 9: these stores are opened by path (existsSync follows symlinks),
  // unlike the lstat-filtered chat/session discovery; %APPDATA% ACL is the boundary.
  const agentHostPath = join(root, "globalStorage", "agent-host.db");
  if (existsSync(agentHostPath)) {
    const db = openSqliteReadOnly(agentHostPath, AGENT_HOST_RELATIVE_PATH, diagnostics);
    if (db !== undefined) {
      try {
        stores.storesScanned.push("agent-host");
        scanAgentHostStore(db, diagnostics, stores, projectMappings, stats);
      } finally {
        closeSqlite(db);
      }
    }
  }

  const copilotChatPath = join(root, "globalStorage", "github.copilot-chat", "session-store.db");
  if (existsSync(copilotChatPath)) {
    const db = openSqliteReadOnly(copilotChatPath, COPILOT_CHAT_RELATIVE_PATH, diagnostics);
    if (db !== undefined) {
      try {
        stores.storesScanned.push("copilot-chat");
        scanCopilotChatStore(db, diagnostics, stores, stats);
      } finally {
        closeSqlite(db);
      }
    }
  }

  if (copilotHome !== undefined) {
    const cliStorePath = join(copilotHome, ".copilot", "session-store.db");
    if (existsSync(cliStorePath)) {
      const db = openSqliteReadOnly(cliStorePath, CLI_STORE_RELATIVE_PATH, diagnostics);
      if (db !== undefined) {
        try {
          stores.storesScanned.push("copilot-cli");
          scanCopilotCliStore(db, diagnostics, stores, stats, requestRows);
        } finally {
          closeSqlite(db);
        }
      }
    }
  }

  return { stores, projectMappings };
}

function openSqliteReadOnly(
  absolutePath: string,
  relativePath: string,
  diagnostics: AdapterDiagnostic[],
): DatabaseSync | undefined {
  try {
    return new DatabaseSync(absolutePath, { readOnly: true });
  } catch {
    diagnostics.push({
      code: "sqlite-open-error",
      file: relativePath,
      message: "SQLite store could not be opened read-only; skipped",
    });
    return undefined;
  }
}

function closeSqlite(db: DatabaseSync): void {
  try {
    db.close();
  } catch {
    // Closing a read-only handle cannot damage the store; ignore.
  }
}

function sqliteRows(
  db: DatabaseSync,
  sql: string,
  relativePath: string,
  diagnostics: AdapterDiagnostic[],
  stats: AdapterStats,
): Record<string, unknown>[] {
  try {
    const rows = db.prepare(sql).all();
    stats.sqliteRows = (stats.sqliteRows ?? 0) + rows.length;
    return rows;
  } catch {
    diagnostics.push({
      code: "sqlite-query-error",
      file: relativePath,
      message: "SQLite query failed; store is partially scanned",
    });
    return [];
  }
}

/**
 * `chats_v2` projection for the agent-host scan (card 014 Phase 1).
 *
 * The live store carries `provider_data` (dossier-verified) plus card 021's
 * `metadata`/`tombstoned` columns, but an older agent-host schema may predate
 * them. The fallback is the PRE-021 projection (`provider_data`/`metadata`/
 * `tombstoned` omitted): a legacy store still surfaces its chat links and the
 * parent/child surface without titles, and emits no diagnostic (DR-11).
 */
function selectAgentHostChatRows(
  db: DatabaseSync,
  diagnostics: AdapterDiagnostic[],
  stats: AdapterStats,
): Record<string, unknown>[] {
  try {
    const rows = db
      .prepare(
        "SELECT chat_uri, owner_session_uri, parent_chat, chat_order, is_read, archived, provider_data, metadata, tombstoned FROM chats_v2",
      )
      .all();
    stats.sqliteRows = (stats.sqliteRows ?? 0) + rows.length;
    return rows;
  } catch {
    return sqliteRows(
      db,
      "SELECT chat_uri, owner_session_uri, parent_chat, chat_order, is_read, archived FROM chats_v2",
      AGENT_HOST_RELATIVE_PATH,
      diagnostics,
      stats,
    );
  }
}

/**
 * One session's default-chat `sdkSessionId` candidate.
 *
 * Live evidence shows exactly one default chat per session; should a store ever
 * own several `provider_data`-bearing chats, the winner is deterministic:
 * lowest `chat_order`, then lexicographically smallest `chat_uri` (see
 * {@link rememberDefaultChatSdk}). Sub-agent chats (`parent_chat` set) never
 * enter this map.
 */
interface DefaultChatSdkSelection {
  sdkSessionId: string;
  chatOrder?: number;
  chatUri?: string;
}

/** Keep the deterministic default-chat winner per session (see interface docs). */
function rememberDefaultChatSdk(
  bySessionUri: Map<string, DefaultChatSdkSelection>,
  ownerSessionUri: string,
  candidate: DefaultChatSdkSelection,
): void {
  const existing = bySessionUri.get(ownerSessionUri);
  if (existing === undefined || isPreferredDefaultChat(candidate, existing)) {
    bySessionUri.set(ownerSessionUri, candidate);
  }
}

function isPreferredDefaultChat(
  candidate: DefaultChatSdkSelection,
  current: DefaultChatSdkSelection,
): boolean {
  const candidateOrder = candidate.chatOrder ?? Number.POSITIVE_INFINITY;
  const currentOrder = current.chatOrder ?? Number.POSITIVE_INFINITY;
  if (candidateOrder !== currentOrder) return candidateOrder < currentOrder;
  const candidateUri = candidate.chatUri ?? "\uffff";
  const currentUri = current.chatUri ?? "\uffff";
  return candidateUri < currentUri;
}

/**
 * Extract ONLY `sdkSessionId` from `chats_v2.provider_data` (DR-2).
 *
 * Tolerant by contract (DR-11): NULL/missing, malformed JSON, non-object JSON,
 * a non-string value, an empty string or a value that is not id-shaped all
 * yield `undefined`, which keeps today's uuid-based join. No other provider
 * payload field is read, and the value never enters diagnostics or logs.
 */
function sdkSessionIdFromProviderData(providerData: string | undefined): string | undefined {
  if (providerData === undefined) return undefined;
  const trimmed = providerData.trim();
  if (trimmed.length === 0) return undefined;
  let parsed: unknown;
  try {
    parsed = JSON.parse(trimmed);
  } catch {
    return undefined;
  }
  const record = asRecord(parsed);
  if (record === undefined) return undefined;
  const value = record.sdkSessionId;
  if (typeof value !== "string") return undefined;
  const sdkSessionId = value.trim();
  if (sdkSessionId.length === 0) return undefined;
  return STRUCTURAL_ID_PATTERN.test(sdkSessionId) ? sdkSessionId : undefined;
}

/**
 * Extract ONLY `data.summary` / `data.titleSource` from `chats_v2.metadata`
 * (card 021 Phase 1, DR-2). `metadata` is the JSON envelope
 * `{"data":…,"metadataVersion":…}`; `data` may be an object or a JSON-encoded
 * string. NULL/missing/malformed/non-object/empty values yield `undefined`
 * without a throw or diagnostic (DR-11); no other metadata key is read.
 */
function chatTitleFromMetadata(
  metadata: string | undefined,
): { title: string; source?: "user" | "agent" | "auto" } | undefined {
  if (metadata === undefined) return undefined;
  const trimmed = metadata.trim();
  if (trimmed.length === 0) return undefined;
  let envelope: unknown;
  try {
    envelope = JSON.parse(trimmed);
  } catch {
    return undefined;
  }
  const envelopeRecord = asRecord(envelope);
  if (envelopeRecord === undefined) return undefined;
  let rawData: unknown = envelopeRecord.data;
  if (typeof rawData === "string") {
    const dataText = rawData.trim();
    if (dataText.length === 0) return undefined;
    try {
      rawData = JSON.parse(dataText);
    } catch {
      return undefined;
    }
  }
  const data = asRecord(rawData);
  if (data === undefined) return undefined;
  const summary = data.summary;
  if (typeof summary !== "string" || summary.trim().length === 0) return undefined;
  const rawSource = data.titleSource;
  const source =
    rawSource === "user" || rawSource === "agent" || rawSource === "auto"
      ? rawSource
      : undefined;
  return source === undefined ? { title: summary } : { title: summary, source };
}

function scanAgentHostStore(
  db: DatabaseSync,
  diagnostics: AdapterDiagnostic[],
  stores: RawStoreScan,
  projectMappings: ProjectPathMapping[],
  stats: AdapterStats,
): void {
  const sessionRows = sqliteRows(
    db,
    "SELECT session_uri, provider, start_time, external, modified_time, is_chat_backing FROM sessions_v2",
    AGENT_HOST_RELATIVE_PATH,
    diagnostics,
    stats,
  );

  const copilotSessionUris = new Set<string>();
  const agentHostSessionsByUri = new Map<string, RawStoreSession>();
  let filteredTotal = 0;
  for (const row of sessionRows) {
    const sessionUri = stringField(row, "session_uri");
    const provider = stringField(row, "provider");
    if (sessionUri === undefined || provider === undefined) continue;
    if (provider.toLowerCase() !== COPILOT_PROVIDER) {
      filteredTotal += 1;
      stores.filteredProviderCounts[provider] =
        (stores.filteredProviderCounts[provider] ?? 0) + 1;
      continue;
    }
    copilotSessionUris.add(sessionUri);
    const session: RawStoreSession = {
      store: "agent-host",
      sessionId: sessionUri,
      provider,
      startTime: numberField(row, "start_time"),
      modifiedTime: numberField(row, "modified_time"),
      external: sqliteBooleanField(row, "external"),
      chatBacking: sqliteBooleanField(row, "is_chat_backing"),
    };
    stores.sessions.push(session);
    agentHostSessionsByUri.set(sessionUri, session);
  }

  if (filteredTotal > 0) {
    diagnostics.push({
      code: "provider-filtered",
      file: AGENT_HOST_RELATIVE_PATH,
      message: `${filteredTotal} non-Copilot provider session(s) filtered out`,
    });
  }

  if (copilotSessionUris.size === 0) return;

  const chatRows = selectAgentHostChatRows(db, diagnostics, stats);
  // Session -> `provider_data.sdkSessionId` of its DEFAULT chat. Filled while
  // walking the chat rows and attached to the session records afterwards, so
  // `scanCopilotCliStore()` can consume the mapping in the same pass.
  const defaultChatSdkBySessionUri = new Map<string, DefaultChatSdkSelection>();
  for (const row of chatRows) {
    const ownerSessionUri = stringField(row, "owner_session_uri");
    if (ownerSessionUri === undefined || !copilotSessionUris.has(ownerSessionUri)) continue;
    const chatLink: RawStoreChatLink = { store: "agent-host" };
    const chatUri = stringField(row, "chat_uri");
    if (chatUri !== undefined) chatLink.chatUri = chatUri;
    chatLink.ownerSessionUri = ownerSessionUri;
    const parentChat = stringField(row, "parent_chat");
    if (parentChat !== undefined) chatLink.parentChat = parentChat;
    const chatOrder = numberField(row, "chat_order");
    if (chatOrder !== undefined) chatLink.chatOrder = chatOrder;
    const isRead = sqliteBooleanField(row, "is_read");
    if (isRead !== undefined) chatLink.isRead = isRead;
    const archived = sqliteBooleanField(row, "archived");
    if (archived !== undefined) chatLink.archived = archived;
    const tombstoned = sqliteBooleanField(row, "tombstoned");
    if (tombstoned !== undefined) chatLink.tombstoned = tombstoned;
    const title = chatTitleFromMetadata(stringField(row, "metadata"));
    if (title !== undefined) {
      chatLink.chatTitle = title.title;
      if (title.source !== undefined) chatLink.chatTitleSource = title.source;
    }
    stores.chatLinks.push(chatLink);

    // The default chat is the session-owned row WITHOUT `parent_chat` (live
    // evidence: one default + sub-agent chats that always carry it). Only its
    // `provider_data.sdkSessionId` is read (DR-2); sub-agent chats never join.
    if (parentChat !== undefined && parentChat.length > 0) continue;
    const sdkSessionId = sdkSessionIdFromProviderData(stringField(row, "provider_data"));
    if (sdkSessionId === undefined) continue;
    rememberDefaultChatSdk(defaultChatSdkBySessionUri, ownerSessionUri, {
      sdkSessionId,
      chatOrder,
      chatUri,
    });
  }
  for (const [ownerSessionUri, selection] of defaultChatSdkBySessionUri) {
    const session = agentHostSessionsByUri.get(ownerSessionUri);
    if (session !== undefined) session.sdkSessionId = selection.sdkSessionId;
  }

  const project = readAgentHostProjectMappings(
    db,
    copilotSessionUris,
    diagnostics,
    AGENT_HOST_RELATIVE_PATH,
  );
  stores.agentHostProjectState.push(...project.projectStates);
  projectMappings.push(...project.mappings);
}

function scanCopilotChatStore(
  db: DatabaseSync,
  diagnostics: AdapterDiagnostic[],
  stores: RawStoreScan,
  stats: AdapterStats,
): void {
  checkStoreSchemaVersion(db, COPILOT_CHAT_RELATIVE_PATH, COPILOT_CHAT_SCHEMA_VERSION, diagnostics, stats);

  const rows = sqliteRows(
    db,
    "SELECT id, cwd, repository, host_type, branch, agent_name, created_at, updated_at FROM sessions",
    COPILOT_CHAT_RELATIVE_PATH,
    diagnostics,
    stats,
  );
  for (const row of rows) {
    const session: RawStoreSession = { store: "copilot-chat" };
    const sessionId = stringField(row, "id");
    if (sessionId !== undefined) session.sessionId = sessionId;
    const cwd = stringField(row, "cwd");
    if (cwd !== undefined) session.cwd = cwd;
    const repository = stringField(row, "repository");
    if (repository !== undefined) session.repository = repository;
    const hostType = stringField(row, "host_type");
    if (hostType !== undefined) session.hostType = hostType;
    const branch = stringField(row, "branch");
    if (branch !== undefined) session.branch = branch;
    const agentName = stringField(row, "agent_name");
    if (agentName !== undefined) session.agentName = agentName;
    const createdAt = stringField(row, "created_at");
    if (createdAt !== undefined) session.createdAt = createdAt;
    const updatedAt = stringField(row, "updated_at");
    if (updatedAt !== undefined) session.updatedAt = updatedAt;
    stores.sessions.push(session);
  }
}

function scanCopilotCliStore(
  db: DatabaseSync,
  diagnostics: AdapterDiagnostic[],
  stores: RawStoreScan,
  stats: AdapterStats,
  requestRows: RawRequestRow[],
): void {
  checkStoreSchemaVersion(db, CLI_STORE_RELATIVE_PATH, CLI_STORE_SCHEMA_VERSION, diagnostics, stats);

  const sessionRows = sqliteRows(
    db,
    "SELECT id, cwd, repository, host_type, branch, created_at, updated_at FROM sessions",
    CLI_STORE_RELATIVE_PATH,
    diagnostics,
    stats,
  );
  for (const row of sessionRows) {
    const session: RawStoreSession = { store: "copilot-cli" };
    const sessionId = stringField(row, "id");
    if (sessionId !== undefined) session.sessionId = sessionId;
    const cwd = stringField(row, "cwd");
    if (cwd !== undefined) session.cwd = cwd;
    const repository = stringField(row, "repository");
    if (repository !== undefined) session.repository = repository;
    const hostType = stringField(row, "host_type");
    if (hostType !== undefined) session.hostType = hostType;
    const branch = stringField(row, "branch");
    if (branch !== undefined) session.branch = branch;
    const createdAt = stringField(row, "created_at");
    if (createdAt !== undefined) session.createdAt = createdAt;
    const updatedAt = stringField(row, "updated_at");
    if (updatedAt !== undefined) session.updatedAt = updatedAt;
    stores.sessions.push(session);
  }

  // Card 014 Phase 1 join surface: the agent-host store is scanned first in
  // this pass, so its session records already carry the default chat's
  // `sdkSessionId`. Usage recorded under that id is re-keyed to the owning
  // agent-host session; the raw usage rows and chat links stay untouched.
  const sessionIdBySdkSessionId = agentHostSessionIdsBySdkSessionId(stores.sessions);

  const usageRows = sqliteRows(
    db,
    "SELECT session_id, turn_index, agent_id, parent_tool_call_id, model, input_tokens, output_tokens, cache_read_tokens, cache_write_tokens, reasoning_tokens, duration_ms, time_to_first_token_ms, initiator, created_at, event_id FROM assistant_usage_events",
    CLI_STORE_RELATIVE_PATH,
    diagnostics,
    stats,
  );
  for (const row of usageRows) {
    const usage: RawStoreUsageEvent = { store: "copilot-cli" };
    const sessionId = stringField(row, "session_id");
    if (sessionId !== undefined) usage.sessionId = sessionId;
    assignNumber(usage, "turnIndex", row, "turn_index");
    assignString(usage, "agentId", row, "agent_id");
    assignString(usage, "parentToolCallId", row, "parent_tool_call_id");
    assignString(usage, "model", row, "model");
    assignNumber(usage, "inputTokens", row, "input_tokens");
    assignNumber(usage, "outputTokens", row, "output_tokens");
    assignNumber(usage, "cacheReadTokens", row, "cache_read_tokens");
    assignNumber(usage, "cacheWriteTokens", row, "cache_write_tokens");
    assignNumber(usage, "reasoningTokens", row, "reasoning_tokens");
    assignNumber(usage, "durationMs", row, "duration_ms");
    assignNumber(usage, "timeToFirstTokenMs", row, "time_to_first_token_ms");
    assignString(usage, "initiator", row, "initiator");
    assignString(usage, "createdAt", row, "created_at");
    assignString(usage, "eventId", row, "event_id");
    stores.usageEvents.push(usage);

    // Every `assistant_usage_events` row is a real request: emitting it here
    // (not in core) keeps the store schema knowledge in the adapter and lets
    // the existing accumulator/merge path attribute tokens unchanged.
    const requestRow = storeUsageRequestRow(usage, sessionIdBySdkSessionId);
    if (requestRow !== undefined) requestRows.push(requestRow);
  }
}

/**
 * Canonical tail of a store session identity.
 *
 * `agent-host` names a session `agent://copilot/<uuid>`; the two session
 * stores keep the bare `<uuid>`. All three describe the same Copilot CLI
 * session space, so the tail is the dedupe key.
 */
function storeSessionTail(value: string | undefined): string | undefined {
  if (value === undefined || value.length === 0) return undefined;
  const segments = value.trim().split(/[\\/:]/).filter((segment) => segment.length > 0);
  const tail = segments[segments.length - 1];
  return tail !== undefined && tail.length > 0 ? tail : undefined;
}

/**
 * Map each known default-chat `sdkSessionId` to the owning agent-host
 * session's store-qualified id (`cli-<session tail>`).
 *
 * Built from the agent-host rows already scanned in the same pass. If two
 * sessions ever claim the same sdkSessionId, the lexicographically smallest
 * qualified id wins, so the mapping stays scan-order independent.
 */
function agentHostSessionIdsBySdkSessionId(
  sessions: readonly RawStoreSession[],
): ReadonlyMap<string, string> {
  const bySdkSessionId = new Map<string, string>();
  for (const session of sessions) {
    if (session.store !== "agent-host") continue;
    const sdkSessionId = session.sdkSessionId;
    if (sdkSessionId === undefined) continue;
    const sessionTail = storeSessionTail(session.sessionId);
    if (sessionTail === undefined) continue;
    const qualifiedId = `cli-${sessionTail}`;
    if (!STRUCTURAL_ID_PATTERN.test(qualifiedId)) continue;
    const existing = bySdkSessionId.get(sdkSessionId);
    if (existing === undefined || qualifiedId < existing) {
      bySdkSessionId.set(sdkSessionId, qualifiedId);
    }
  }
  return bySdkSessionId;
}

/**
 * Deterministic request id for one usage event.
 *
 * Derivation (documented for the API contract):
 * - `event_id` present and id-shaped → `usage-<uuid>-<event_id>`;
 * - otherwise a content-free SHA-256 prefix over
 *   `session uuid | turn_index | agent_id | created_at | model`.
 *
 * `rawSessionId` is ALWAYS the `assistant_usage_events.session_id` tail — the
 * store's own id, never the re-keyed agent-host session id (card 014 Phase 1).
 * The re-keying therefore changes only `RawRequestRow.sessionId`, so ids stay
 * stable across the join and cannot duplicate or renumber on a re-scan.
 *
 * Both forms satisfy `/^[A-Za-z0-9._-]{1,128}$/`, so two scans of unchanged
 * storage yield byte-identical request ids and the id can pass the DR-3 gate
 * verbatim.
 */
function usageEventRequestId(rawSessionId: string, usage: RawStoreUsageEvent): string {
  const eventId = usage.eventId?.trim() ?? "";
  if (STRUCTURAL_ID_PATTERN.test(eventId) && eventId.length <= 64) {
    return `usage-${rawSessionId}-${eventId}`;
  }
  const identity = [
    rawSessionId,
    usage.turnIndex ?? "",
    usage.agentId ?? "",
    usage.createdAt ?? "",
    usage.model ?? "",
  ].join("|");
  const digest = createHash("sha256").update(identity, "utf8").digest("hex").slice(0, 16);
  return `usage-${digest}`;
}

/**
 * Map one `assistant_usage_events` row to a `RawRequestRow`.
 *
 * Token columns are carried through the existing `summaries[].usage` shape so
 * `TokenUsage` field names stay exactly as defined in `src/core/types.ts`:
 * `input_tokens → promptTokens`, `output_tokens → outputTokens`,
 * `cache_read_tokens → cachedTokens`, `reasoning_tokens → reasoningTokens`,
 * `totalTokens = prompt + output`. `duration_ms` becomes `elapsedMs` and
 * `time_to_first_token_ms` becomes the request wait. The turns table is never
 * read: content columns stay unread per the structure-only census.
 */
function storeUsageRequestRow(
  usage: RawStoreUsageEvent,
  sessionIdBySdkSessionId: ReadonlyMap<string, string>,
): RawRequestRow | undefined {
  const usageSessionTail = storeSessionTail(usage.sessionId);
  if (usageSessionTail === undefined) return undefined;

  // Card 014 Phase 1: a usage row recorded under the default chat's
  // `provider_data.sdkSessionId` belongs to the owning agent-host session, so
  // the emitted key is that session's `cli-<session tail>`. Coincident ids and
  // missing/malformed `provider_data` miss the map and keep today's
  // `cli-<store tail>` keying (DR-11 fallback).
  const sessionId = sessionIdBySdkSessionId.get(usageSessionTail) ?? `cli-${usageSessionTail}`;

  const row: RawRequestRow = {
    workspaceHash: "copilot-cli",
    relativePath: CLI_STORE_RELATIVE_PATH,
    sizeBytes: 0,
    source: "store",
    // Store-qualified session id. `cli-` (not `cli:`) because core's DR-3 id
    // gate accepts only `/^[A-Za-z0-9._-]{1,128}$/`; core adds the matching
    // synthetic session under the same id.
    sessionId,
    requestId: usageEventRequestId(usageSessionTail, usage),
  };

  const timestamp = parseIsoTimestamp(usage.createdAt);
  if (timestamp !== undefined) row.timestamp = timestamp;
  // Card 022 P1: the usage row's `agent_id` is the same attribution key as the
  // `subagent.*` envelope `agentId`; core projects it through `agentIdFor` so
  // `requests[].agentId` joins the invocation rows client-side.
  const usageAgentId = usage.agentId?.trim();
  if (usageAgentId !== undefined && usageAgentId.length > 0) row.agentId = usageAgentId;
  if (usage.model !== undefined && usage.model.length > 0) row.modelId = usage.model;
  if (usage.durationMs !== undefined) row.elapsedMs = usage.durationMs;
  if (usage.timeToFirstTokenMs !== undefined) row.timeSpentWaiting = usage.timeToFirstTokenMs;

  const summary = storeUsageSummary(usage);
  if (summary !== undefined) row.result = { metadata: { summaries: [{ usage: summary }] } };
  return row;
}

/** `summaries[].usage` block for one store usage row (absent counters omitted). */
function storeUsageSummary(usage: RawStoreUsageEvent): RawSummaryUsage | undefined {
  const summary: RawSummaryUsage = {};
  if (usage.inputTokens !== undefined) summary.prompt_tokens = usage.inputTokens;
  if (usage.outputTokens !== undefined) summary.completion_tokens = usage.outputTokens;
  if (usage.inputTokens !== undefined && usage.outputTokens !== undefined) {
    summary.total_tokens = usage.inputTokens + usage.outputTokens;
  }
  if (usage.cacheReadTokens !== undefined) {
    summary.prompt_tokens_details = { cached_tokens: usage.cacheReadTokens };
  }
  if (usage.reasoningTokens !== undefined) {
    summary.completion_tokens_details = { reasoning_tokens: usage.reasoningTokens };
  }
  return Object.keys(summary).length > 0 ? summary : undefined;
}

function parseIsoTimestamp(value: string | undefined): number | undefined {
  if (value === undefined || value.length === 0) return undefined;
  const parsed = Date.parse(value);
  return Number.isFinite(parsed) ? parsed : undefined;
}

function checkStoreSchemaVersion(
  db: DatabaseSync,
  relativePath: string,
  expected: number,
  diagnostics: AdapterDiagnostic[],
  stats: AdapterStats,
): void {
  const rows = sqliteRows(
    db,
    "SELECT version FROM schema_version LIMIT 1",
    relativePath,
    diagnostics,
    stats,
  );
  const version = rows.length > 0 ? numberField(rows[0], "version") : undefined;
  if (version !== expected) {
    diagnostics.push({
      code: "unexpected-schema-version",
      file: relativePath,
      message: `store schema version is not ${expected}`,
    });
  }
}

function sqliteBooleanField(record: Record<string, unknown>, key: string): boolean | undefined {
  const value = record[key];
  if (typeof value === "boolean") return value;
  if (typeof value === "number") return value !== 0;
  if (typeof value === "string") {
    const normalized = value.trim().toLowerCase();
    if (normalized === "1" || normalized === "true") return true;
    if (normalized === "0" || normalized === "false") return false;
  }
  return undefined;
}

function assignString<T extends object>(
  target: T,
  key: keyof T,
  record: Record<string, unknown>,
  column: string,
): void {
  const value = stringField(record, column);
  if (value !== undefined) target[key] = value as T[keyof T];
}

function assignNumber<T extends object>(
  target: T,
  key: keyof T,
  record: Record<string, unknown>,
  column: string,
): void {
  const value = numberField(record, column);
  if (value !== undefined) target[key] = value as T[keyof T];
}

/**
 * Walk `~/.copilot/session-state/<uuid>/`: parse `workspace.yaml` line-wise and
 * stream `events.jsonl` into typed records. Malformed lines/read errors become
 * structural diagnostics; the walk keeps going (DR-11).
 */
async function scanSessionState(
  copilotHome: string | undefined,
  diagnostics: AdapterDiagnostic[],
  maxFileBytes: number,
  readTimeoutMs: number,
): Promise<RawSessionStateSession[]> {
  if (copilotHome === undefined) return [];
  const sessionStateRoot = join(copilotHome, ".copilot", "session-state");
  const entries = await readDirectory(
    sessionStateRoot,
    SESSION_STATE_RELATIVE_PATH,
    diagnostics,
  );

  const sessions: RawSessionStateSession[] = [];
  for (const entry of entries.sort((left, right) => left.name.localeCompare(right.name))) {
    if (!entry.isDirectory()) continue;
    const sessionId = entry.name;
    const relativePath = `${SESSION_STATE_RELATIVE_PATH}/${sessionId}`;
    const directory = join(sessionStateRoot, sessionId);

    let workspace: RawSessionStateWorkspace | undefined;
    let workspacePresent = false;
    const workspacePath = join(directory, "workspace.yaml");
    if (existsSync(workspacePath)) {
      workspacePresent = true;
      const read = await readBoundedText(workspacePath, maxFileBytes, readTimeoutMs);
      if (read.ok) {
        workspace = parseWorkspaceYaml(read.text);
      } else {
        diagnostics.push({
          // Cap failures keep their own code (oversized-file / read-timeout);
          // a plain I/O failure keeps the session-state carrier code.
          code: read.code === "file-read-error" ? "session-state-read-error" : read.code,
          file: `${relativePath}/workspace.yaml`,
          message: read.message,
        });
      }
    }

    const eventsPath = join(directory, "events.jsonl");
    const eventsPresent = existsSync(eventsPath);
    const events: RawSessionStateEvent[] = [];
    if (eventsPresent) {
      await readSessionStateEvents(
        eventsPath,
        `${relativePath}/events.jsonl`,
        events,
        diagnostics,
        maxFileBytes,
        readTimeoutMs,
      );
    }

    const contextTokenLimit = contextTokenLimitFromEvents(events);
    sessions.push({
      sessionId,
      relativePath,
      workspacePresent,
      workspace,
      eventsPresent,
      eventCount: events.length,
      events,
      ...(contextTokenLimit === undefined ? {} : { contextTokenLimit }),
    });
  }

  return sessions;
}

async function readSessionStateEvents(
  absolutePath: string,
  relativePath: string,
  events: RawSessionStateEvent[],
  diagnostics: AdapterDiagnostic[],
  maxFileBytes: number,
  readTimeoutMs: number,
): Promise<void> {
  // Size precheck before the stream is opened: an oversized events.jsonl is
  // rejected without reading a byte, so the guard also covers a single
  // unterminated line that readline would otherwise buffer to EOF.
  try {
    const info = await stat(absolutePath);
    if (info.size > maxFileBytes) {
      diagnostics.push({
        code: "oversized-file",
        file: relativePath,
        message: "file exceeds the maximum read size; skipped",
      });
      return;
    }
  } catch {
    diagnostics.push({
      code: "session-state-read-error",
      file: relativePath,
      message: "events file could not be stat'ed",
    });
    return;
  }

  const deadline = Date.now() + readTimeoutMs;
  const stream = createReadStream(absolutePath, { encoding: "utf8" });
  const lines = createInterface({ input: stream, crlfDelay: Infinity });
  let lineNumber = 0;

  try {
    for await (const rawLine of lines) {
      if (Date.now() > deadline) {
        diagnostics.push({
          code: "read-timeout",
          file: relativePath,
          message: "read guard elapsed before the file finished; skipped",
        });
        break;
      }
      lineNumber += 1;
      const line = rawLine.trim();
      if (line.length === 0) continue;

      let parsed: unknown;
      try {
        parsed = JSON.parse(line);
      } catch {
        diagnostics.push({
          code: "session-state-event-malformed",
          file: relativePath,
          message: "line is not valid JSON",
          line: lineNumber,
        });
        continue;
      }

      const record = asRecord(parsed);
      if (record === undefined) {
        diagnostics.push({
          code: "session-state-event-malformed",
          file: relativePath,
          message: "line is not a session-state event object",
          line: lineNumber,
        });
        continue;
      }

      const event: RawSessionStateEvent = {};
      assignString(event, "id", record, "id");
      assignString(event, "type", record, "type");
      assignString(event, "agentId", record, "agentId");
      assignString(event, "occurredAt", record, "occurredAt");
      assignString(event, "parentId", record, "parentId");
      const timestamp = record.timestamp;
      if (
        typeof timestamp === "string" ||
        (typeof timestamp === "number" && Number.isFinite(timestamp))
      ) {
        event.timestamp = timestamp;
      }
      const data = asRecord(record.data);
      if (data !== undefined) {
        event.data = data;
        extractSessionStateCarriers(event, data);
      }
      events.push(event);
    }
  } catch {
    diagnostics.push({
      code: "session-state-read-error",
      file: relativePath,
      message: "events stream could not be read",
    });
  } finally {
    lines.close();
    stream.destroy();
  }
}

/**
 * Extract the probe-verified typed carriers from one modeled `events.jsonl`
 * record (card 015 Phase 1).
 *
 * Additive by construction: `event.data` keeps the whole raw record and is
 * never replaced. Only the five probe-verified types get a carrier; an unknown
 * type is left raw (skip, DR-11), and a missing/drifted field yields a typed
 * partial instead of a throw. Diagnostics are never emitted from here — no
 * content ever leaves this function except on the event itself (DR-2).
 */
function extractSessionStateCarriers(
  event: RawSessionStateEvent,
  data: Record<string, unknown>,
): void {
  switch (event.type) {
    case "user.message": {
      const carrier: RawSessionStateUserMessage = {};
      assignString(carrier, "content", data, "content");
      assignString(carrier, "messageId", data, "messageId");
      assignString(carrier, "turnId", data, "turnId");
      assignString(carrier, "interactionId", data, "interactionId");
      assignString(carrier, "parentAgentTaskId", data, "parentAgentTaskId");
      const attachments = sessionStateAttachments(data.attachments);
      if (attachments !== undefined) carrier.attachments = attachments;
      event.userMessage = carrier;
      return;
    }
    case "assistant.message": {
      const carrier: RawSessionStateAssistantMessage = {};
      assignString(carrier, "content", data, "content");
      assignString(carrier, "reasoningText", data, "reasoningText");
      assignString(carrier, "messageId", data, "messageId");
      assignString(carrier, "model", data, "model");
      const toolRequests = sessionStateToolRequests(data.toolRequests);
      if (toolRequests !== undefined) carrier.toolRequests = toolRequests;
      event.assistantMessage = carrier;
      return;
    }
    case "tool.execution_start":
    case "tool.execution_complete": {
      const carrier: RawSessionStateToolExecution = {};
      assignString(carrier, "toolCallId", data, "toolCallId");
      assignString(carrier, "toolName", data, "toolName");
      if (data.arguments !== undefined) carrier.arguments = data.arguments;
      assignString(carrier, "turnId", data, "turnId");
      assignString(carrier, "model", data, "model");
      if (typeof data.success === "boolean") carrier.success = data.success;
      const result = sessionStateToolResult(data.result);
      if (result !== undefined) carrier.result = result;
      const error = sessionStateToolError(data.error);
      if (error !== undefined) carrier.error = error;
      const fileEdits = sessionStateFileEdits(data.fileEdits);
      if (fileEdits !== undefined) carrier.fileEdits = fileEdits;
      const shellExecution = sessionStateShellExecution(data.shellExecution);
      if (shellExecution !== undefined) carrier.shellExecution = shellExecution;
      event.toolExecution = carrier;
      return;
    }
    case "assistant.turn_start":
    case "assistant.turn_end": {
      const carrier: RawSessionStateTurn = {};
      assignString(carrier, "turnId", data, "turnId");
      assignString(carrier, "interactionId", data, "interactionId");
      assignString(carrier, "agentMode", data, "agentMode");
      assignString(carrier, "parentToolCallId", data, "parentToolCallId");
      event.turn = carrier;
      return;
    }
    case "subagent.started":
    case "subagent.completed":
    case "subagent.failed": {
      // Status comes from the event type; `agentDescription` is never read (DR-2).
      const carrier: RawSessionStateSubagent = {};
      assignString(carrier, "toolCallId", data, "toolCallId");
      assignString(carrier, "agentName", data, "agentName");
      assignString(carrier, "agentDisplayName", data, "agentDisplayName");
      assignString(carrier, "model", data, "model");
      assignString(carrier, "parentToolCallId", data, "parentToolCallId");
      assignString(carrier, "agentType", data, "agentType");
      assignString(carrier, "executionMode", data, "executionMode");
      assignNumber(carrier, "totalTokens", data, "totalTokens");
      assignNumber(carrier, "totalToolCalls", data, "totalToolCalls");
      assignNumber(carrier, "durationMs", data, "durationMs");
      event.subagent = carrier;
      return;
    }
    case "session.usage_info": {
      const carrier: RawSessionStateUsageInfo = {};
      assignNumber(carrier, "currentTokens", data, "currentTokens");
      assignNumber(carrier, "tokenLimit", data, "tokenLimit");
      assignNumber(carrier, "messagesLength", data, "messagesLength");
      event.usageInfo = carrier;
      return;
    }
    case "session.usage_record": {
      const carrier: RawSessionStateUsageRecord = {};
      const usage = asRecord(data.usage);
      const maxPromptTokens = usage === undefined ? undefined : numberField(usage, "maxPromptTokens");
      if (maxPromptTokens !== undefined && maxPromptTokens > 0) {
        carrier.usage = { maxPromptTokens };
      }
      event.usageRecord = carrier;
      return;
    }
    case "session.title_changed": {
      const carrier: RawSessionStateTitleChanged = {};
      assignString(carrier, "title", data, "title");
      event.titleChanged = carrier;
      return;
    }
    case "session.shutdown": {
      const carrier: RawSessionStateShutdown = {};
      assignNumber(carrier, "currentTokens", data, "currentTokens");
      assignNumber(carrier, "systemTokens", data, "systemTokens");
      assignNumber(carrier, "conversationTokens", data, "conversationTokens");
      assignNumber(carrier, "toolDefinitionsTokens", data, "toolDefinitionsTokens");
      event.shutdown = carrier;
      return;
    }
    case "session.compaction_start":
    case "session.compaction_complete": {
      const carrier: RawSessionStateCompaction = {};
      assignNumber(carrier, "systemTokens", data, "systemTokens");
      assignNumber(carrier, "conversationTokens", data, "conversationTokens");
      assignNumber(carrier, "toolDefinitionsTokens", data, "toolDefinitionsTokens");
      assignNumber(carrier, "currentTokens", data, "currentTokens");
      assignNumber(carrier, "tokenLimit", data, "tokenLimit");
      assignNumber(carrier, "targetPromptTokenLimit", data, "targetPromptTokenLimit");
      if (event.type === "session.compaction_complete") {
        assignNumber(carrier, "preCompactionTokens", data, "preCompactionTokens");
        assignNumber(carrier, "postCompactionTokens", data, "postCompactionTokens");
        assignNumber(carrier, "tokensRemoved", data, "tokensRemoved");
      }
      event.compaction = carrier;
      return;
    }
    case "system.message": {
      const carrier: RawSessionStateSystemMessage = {};
      assignString(carrier, "content", data, "content");
      assignString(carrier, "messageId", data, "messageId");
      assignString(carrier, "turnId", data, "turnId");
      event.systemMessage = carrier;
      return;
    }
    default:
      return;
  }
}

/** Native CLI context limit: first finite usage_info.tokenLimit, else usage_record. */
function contextTokenLimitFromEvents(
  events: readonly RawSessionStateEvent[],
): number | undefined {
  let tokenLimit: number | undefined;
  let maxPrompt: number | undefined;
  for (const event of events) {
    if (event.type === "session.usage_info" && tokenLimit === undefined) {
      const value = event.usageInfo?.tokenLimit;
      if (typeof value === "number" && Number.isFinite(value) && value > 0) {
        tokenLimit = value;
      }
    } else if (event.type === "session.usage_record" && maxPrompt === undefined) {
      const value = event.usageRecord?.usage?.maxPromptTokens;
      if (typeof value === "number" && Number.isFinite(value) && value > 0) {
        maxPrompt = value;
      }
    }
  }
  return tokenLimit ?? maxPrompt;
}

/** Attachment metadata only: no asset content is ever read into the carrier. */
function sessionStateAttachments(value: unknown): RawSessionStateAttachment[] | undefined {
  if (!Array.isArray(value)) return undefined;
  const attachments: RawSessionStateAttachment[] = [];
  for (const entry of value) {
    const record = asRecord(entry);
    if (record === undefined) continue;
    const attachment: RawSessionStateAttachment = {};
    assignString(attachment, "type", record, "type");
    assignString(attachment, "path", record, "path");
    assignString(attachment, "displayName", record, "displayName");
    assignString(attachment, "assetId", record, "assetId");
    assignString(attachment, "mimeType", record, "mimeType");
    assignNumber(attachment, "byteLength", record, "byteLength");
    attachments.push(attachment);
  }
  return attachments;
}

function sessionStateToolRequests(value: unknown): RawSessionStateToolRequest[] | undefined {
  if (!Array.isArray(value)) return undefined;
  const requests: RawSessionStateToolRequest[] = [];
  for (const entry of value) {
    const record = asRecord(entry);
    if (record === undefined) continue;
    const request: RawSessionStateToolRequest = {};
    assignString(request, "toolCallId", record, "toolCallId");
    assignString(request, "name", record, "name");
    if (record.arguments !== undefined) request.arguments = record.arguments;
    assignString(request, "type", record, "type");
    assignString(request, "intentionSummary", record, "intentionSummary");
    assignString(request, "toolTitle", record, "toolTitle");
    assignString(request, "mcpServerName", record, "mcpServerName");
    assignString(request, "mcpToolName", record, "mcpToolName");
    requests.push(request);
  }
  return requests;
}

function sessionStateToolResult(value: unknown): RawSessionStateToolResult | undefined {
  const record = asRecord(value);
  if (record === undefined) return undefined;
  const result: RawSessionStateToolResult = {};
  assignString(result, "content", record, "content");
  assignString(result, "detailedContent", record, "detailedContent");
  if ("structuredContent" in record) result.structuredContent = record.structuredContent;
  return result;
}

function sessionStateToolError(value: unknown): RawSessionStateToolError | undefined {
  const record = asRecord(value);
  if (record === undefined) return undefined;
  const error: RawSessionStateToolError = {};
  assignString(error, "message", record, "message");
  assignString(error, "code", record, "code");
  return error;
}

function sessionStateFileEdits(value: unknown): RawSessionStateFileEdit[] | undefined {
  if (!Array.isArray(value)) return undefined;
  const edits: RawSessionStateFileEdit[] = [];
  for (const entry of value) {
    const record = asRecord(entry);
    if (record === undefined) continue;
    const edit: RawSessionStateFileEdit = {};
    assignString(edit, "path", record, "path");
    assignString(edit, "kind", record, "kind");
    edits.push(edit);
  }
  return edits;
}

function sessionStateShellExecution(
  value: unknown,
): RawSessionStateShellExecution | undefined {
  const record = asRecord(value);
  if (record === undefined) return undefined;
  const execution: RawSessionStateShellExecution = {};
  assignNumber(execution, "exitCode", record, "exitCode");
  return execution;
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
      // Register note 8: the deadline is checked only between chunk reads, so one
      // stalled read can overrun it — fine for local disks, not network mounts.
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

async function scanOpLogFile(
  file: DiscoveredFile,
  maxFileBytes: number,
  readTimeoutMs: number,
  result: AdapterScanResult,
): Promise<void> {
  // Class-B op-logs are gated by the same stat precheck the snapshot reader
  // uses (`DiscoveredFile.sizeBytes`, no extra syscall): an oversized or
  // unterminated-line file is skipped before the stream opens, so the per-scan
  // caps cover every file read.
  if (file.sizeBytes > maxFileBytes) {
    result.stats.skipped += 1;
    result.diagnostics.push({
      code: "oversized-file",
      file: file.relativePath,
      message: "file exceeds the maximum read size; skipped",
    });
    return;
  }

  const deadline = Date.now() + readTimeoutMs;
  const stream = createReadStream(file.absolutePath, { encoding: "utf8" });
  const lines = createInterface({ input: stream, crlfDelay: Infinity });
  let lineNumber = 0;
  let currentSessionId: string | undefined;
  let currentReconstructionKey: string | undefined;
  let unappliedPatches = 0;
  let truncatedKind2Nodes = 0;
  const reconstructions = new Map<string, RequestReconstructionState>();

  try {
    for await (const rawLine of lines) {
      if (Date.now() > deadline) {
        result.stats.skipped += 1;
        result.diagnostics.push({
          code: "read-timeout",
          file: file.relativePath,
          message: "read guard elapsed before the file finished; skipped",
        });
        break;
      }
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
        currentReconstructionKey = session.sessionId ?? `file:${file.relativePath}`;
        const snapshotRequests = Array.isArray(snapshot.requests) ? snapshot.requests : [];
        const existing = reconstructions.get(currentReconstructionKey);
        if (existing === undefined) {
          reconstructions.set(currentReconstructionKey, {
            sessionId: session.sessionId,
            snapshotRequests,
            patches: new Map(),
          });
        } else {
          existing.snapshotRequests = snapshotRequests;
          if (session.sessionId !== undefined) existing.sessionId = session.sessionId;
        }
      } else if (kind === 1) {
        // Census 2026-11-26: 430 of 865 kind-1 lines target `requests[*]`
        // (59 `result` writes incl. 34 carrying usage, 135 `completionTokens`,
        // 49 `elapsedMs`, …). Apply them as writes into a per-session request
        // array so those values reach `buildRequestRow` exactly like kind-2 rows.
        const parsedOps = positionalOpsFromLine(record);
        unappliedPatches += parsedOps.unapplied;
        const state =
          currentReconstructionKey === undefined
            ? undefined
            : reconstructions.get(currentReconstructionKey);
        if (state === undefined) {
          // Orphan patch: no kind-0 root created a reconstruction state yet.
          unappliedPatches += parsedOps.ops.length;
        } else {
          for (const op of parsedOps.ops) {
            if (!applyPositionalOp(state, op)) unappliedPatches += 1;
          }
        }
      } else if (kind === 2) {
        truncatedKind2Nodes += extractRequestRows(record.v, file, currentSessionId, result);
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

  emitReconstructedRequests(reconstructions.values(), file, result);
  if (unappliedPatches > 0) {
    result.diagnostics.push({
      code: "oplog-patch-unapplied",
      file: file.relativePath,
      message: `${unappliedPatches} positional op-log patch(es) could not be applied`,
    });
  }
  if (truncatedKind2Nodes > 0) {
    // Register note 7 (owner-approved 2026-12-02): the kind-2 replacement-tree
    // walk stops at the depth/node caps; report the truncation with a per-file
    // aggregate instead of dropping it silently. Count only (DR-2/DR-11).
    result.diagnostics.push({
      code: "oplog-patch-unapplied",
      file: file.relativePath,
      message: `${truncatedKind2Nodes} kind-2 patch subtree(s) truncated by the depth/node caps`,
    });
  }
}

/**
 * Normalize a kind-1 line into positional ops. Two real shapes are accepted:
 * `{kind:1, k:[…], v}` and `{kind:1, v:{k:[…], v}}`, plus the batched
 * `{kind:1, v:[{k:[…], v}, …]}` form committed in the fixtures. Anything else
 * contributes to the `oplog-patch-unapplied` count instead of throwing.
 */
function positionalOpsFromLine(record: Record<string, unknown>): {
  ops: PositionalOp[];
  unapplied: number;
} {
  if (Array.isArray(record.k)) {
    return hasOwn(record, "v")
      ? { ops: [{ k: record.k, v: record.v }], unapplied: 0 }
      : { ops: [], unapplied: 1 };
  }

  if (Array.isArray(record.v)) {
    const ops: PositionalOp[] = [];
    let unapplied = 0;
    for (const entry of record.v) {
      const opRecord = asRecord(entry);
      if (opRecord === undefined || !Array.isArray(opRecord.k) || !hasOwn(opRecord, "v")) {
        unapplied += 1;
        continue;
      }
      ops.push({ k: opRecord.k, v: opRecord.v });
    }
    return { ops, unapplied };
  }

  const single = asRecord(record.v);
  if (single !== undefined && Array.isArray(single.k) && hasOwn(single, "v")) {
    return { ops: [{ k: single.k, v: single.v }], unapplied: 0 };
  }

  return { ops: [], unapplied: 1 };
}

/**
 * Apply one positional op to the reconstructed request at `k[1]`. Returns
 * `false` for any shape this adapter does not understand; the caller turns that
 * into the per-file `oplog-patch-unapplied` count (DR-11).
 *
 * `k[0]` must be `"requests"`, `k[1]` a non-negative bounded integer. A
 * `k` of `["requests", i]` with an object value merges a whole request row;
 * longer `k` arrays are treated as a path into that row (flat field or
 * deep path such as `["requests", i, "result", "metadata"]`).
 */
function applyPositionalOp(state: RequestReconstructionState, op: PositionalOp): boolean {
  const { k, v } = op;
  if (k.length < 2 || k[0] !== REQUESTS_PATH_ROOT) return false;

  const rawIndex = k[1];
  const index =
    typeof rawIndex === "number"
      ? rawIndex
      : typeof rawIndex === "string" && /^\d+$/.test(rawIndex)
        ? Number(rawIndex)
        : Number.NaN;
  if (!Number.isInteger(index) || index < 0 || index > MAX_REQUEST_INDEX) return false;

  const path = k.slice(2);
  if (path.length === 0) {
    const record = asRecord(v);
    if (record === undefined) return false;
    const existing = state.patches.get(index);
    const row = existing ?? {};
    const applied = mergeRequestRecord(row, record);
    if (Object.keys(row).length > 0) state.patches.set(index, row);
    return applied;
  }

  if (path.length > MAX_PATCH_DEPTH) return false;
  const segments: string[] = [];
  for (const segment of path) {
    if (typeof segment !== "string" || segment.length === 0) return false;
    if (isDangerousKey(segment)) return false;
    segments.push(segment);
  }

  const row = state.patches.get(index) ?? {};
  const applied = writeRequestPath(row, segments, v);
  if (applied) state.patches.set(index, row);
  return applied;
}

/**
 * Last-write-wins deep assignment for kind-1 writes (no snapshot involved).
 * Returns `false` without writing when any segment is a dangerous key; the
 * set is checked up front so `__proto__` is never read through the getter.
 */
function writeRequestPath(
  target: Record<string, unknown>,
  segments: readonly string[],
  value: unknown,
): boolean {
  if (segments.some((segment) => isDangerousKey(segment))) return false;
  let cursor = target;
  for (let position = 0; position < segments.length - 1; position += 1) {
    const key = segments[position];
    const next = asRecord(cursor[key]);
    if (next === undefined) {
      const created: Record<string, unknown> = {};
      cursor[key] = created;
      cursor = created;
    } else {
      cursor = next;
    }
  }
  cursor[segments[segments.length - 1]] = value;
  return true;
}

/**
 * Last-write-wins merge of a whole-request positional write. Own dangerous
 * keys are skipped, not walked: `asRecord(target["__proto__"])` would return
 * `Object.prototype` and merge into it. Returns `false` so the caller counts
 * the partially applied op in `oplog-patch-unapplied` (DR-11).
 */
function mergeRequestRecord(
  target: Record<string, unknown>,
  incoming: Record<string, unknown>,
): boolean {
  let applied = true;
  for (const [key, value] of Object.entries(incoming)) {
    if (isDangerousKey(key)) {
      applied = false;
      continue;
    }
    const existing = asRecord(target[key]);
    const patch = asRecord(value);
    if (existing !== undefined && patch !== undefined) {
      if (!mergeRequestRecord(existing, patch)) applied = false;
    } else target[key] = value;
  }
  return applied;
}

/**
 * Merge a base record with an overlay written later in the op-log.
 *
 * The kind-0 snapshot `requests[]` is the BASE state; kind-1 positional
 * patches apply in file order with last-write-wins, so wherever the overlay
 * defines a path it replaces the base value (card 002 Phase 2b, amended
 * precedence). Base fields the overlay lacks are kept.
 */
function mergePreferPrimary(
  primary: Record<string, unknown>,
  secondary: Record<string, unknown>,
): Record<string, unknown> {
  const merged: Record<string, unknown> = { ...secondary };
  for (const [key, value] of Object.entries(primary)) {
    // Defense in depth: a spread copy is CreateDataProperty-safe, but an
    // assignment with an own `__proto__` key would invoke the setter.
    if (isDangerousKey(key)) continue;
    const existing = asRecord(merged[key]);
    const primaryRecord = asRecord(value);
    if (existing !== undefined && primaryRecord !== undefined) {
      merged[key] = mergePreferPrimary(primaryRecord, existing);
    } else {
      merged[key] = value;
    }
  }
  return merged;
}

/**
 * A reconstructed/snapshot request is only emitted when at least one field the
 * typed row capture understands is present. This keeps positional writes that
 * only touched an unusable value (e.g. a scalar `message`) from producing an
 * empty anonymous request row.
 */
function hasCapturableRequestContent(request: Record<string, unknown>): boolean {
  return (
    stringField(request, "requestId") !== undefined ||
    numberField(request, "timestamp") !== undefined ||
    stringField(request, "modelId") !== undefined ||
    asRecord(request.message) !== undefined ||
    Array.isArray(request.response) ||
    asRecord(request.result) !== undefined ||
    numberField(request, "timeSpentWaiting") !== undefined ||
    numberField(request, "promptTokens") !== undefined ||
    numberField(request, "outputTokens") !== undefined ||
    numberField(request, "completionTokens") !== undefined ||
    numberField(request, "elapsedMs") !== undefined ||
    numberField(request, "vote") !== undefined ||
    asRecord(request.inputState) !== undefined ||
    asRecord(request.promptTokenDetails) !== undefined
  );
}

/**
 * Emit one row per reconstructed/snapshot index. Kind-2 rows were already
 * pushed while streaming, so they precede these rows in `result.requests` and
 * the core merge keeps their values first (a fully-materialized newer record
 * wins over both); within these rows the kind-0 snapshot is the base and the
 * kind-1 positional patches of the same request overwrite it in file order.
 */
function emitReconstructedRequests(
  states: Iterable<RequestReconstructionState>,
  file: RawFileRef,
  result: AdapterScanResult,
): void {
  for (const state of states) {
    const indices = new Set<number>();
    for (let index = 0; index < state.snapshotRequests.length; index += 1) {
      indices.add(index);
    }
    for (const index of state.patches.keys()) indices.add(index);

    for (const index of [...indices].sort((left, right) => left - right)) {
      const rawSnapshot = state.snapshotRequests[index];
      const snapshotRecord = asRecord(rawSnapshot);
      if (rawSnapshot !== undefined && snapshotRecord === undefined) {
        result.diagnostics.push({
          code: "invalid-request-entry",
          file: file.relativePath,
          message: "request entry is not an object",
        });
      }

      const patch = state.patches.get(index);
      const request =
        snapshotRecord !== undefined && patch !== undefined
          ? mergePreferPrimary(patch, snapshotRecord)
          : (patch ?? snapshotRecord);
      if (request === undefined || !hasCapturableRequestContent(request)) continue;

      result.requests.push(
        buildRequestRow(request, file, state.sessionId, "class-b", result.diagnostics),
      );
    }
  }
}

function hasOwn(record: Record<string, unknown>, key: string): boolean {
  return Object.prototype.hasOwnProperty.call(record, key);
}

/**
 * Walk a kind-2 replacement tree and emit one row per request-shaped record.
 * Returns the number of subtrees the depth/node caps stopped, so the caller can
 * report an aggregate instead of truncating silently (register note 7).
 */
function extractRequestRows(
  patch: unknown,
  file: RawFileRef,
  sessionId: string | undefined,
  result: AdapterScanResult,
): number {
  let visited = 0;
  let truncated = 0;
  let nodeCapCounted = false;

  const visit = (node: unknown, depth: number): void => {
    if (depth > MAX_PATCH_DEPTH) {
      truncated += 1;
      return;
    }
    if (visited >= MAX_PATCH_NODES) {
      if (!nodeCapCounted) {
        truncated += 1;
        nodeCapCounted = true;
      }
      return;
    }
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
  return truncated;
}

/**
 * Class B rows are matched by the one key that is always present on a request
 * patch record. Missing `timestamp`/`modelId` are reported by
 * `buildRequestRow` as `missing-request-field` diagnostics and still yield a
 * typed partial row — a silently dropped request would lose token usage.
 *
 * Census 2026-11-26: all 66 request-like kind-2 patch records carry
 * `requestId`, so this gate does not drop a real row. Kind-1 positional writes
 * (`{k: ["requests", index, field], v}`) are reconstructed separately in
 * `emitReconstructedRequests` and do not need a `requestId` at capture time.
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

  const originStore = originStoreForRelativePath(file.relativePath);
  if (originStore !== undefined) session.originStore = originStore;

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

  // Card 017 M1: the model still renders from `inputState.selectedModel.identifier`
  // when `requests[].modelId` is absent, so only diagnose when BOTH are missing.
  const selectedModelRecord = asRecord(asRecord(request.inputState)?.selectedModel);
  const selectedModelIdentifier =
    selectedModelRecord === undefined ? undefined : stringField(selectedModelRecord, "identifier");
  // Card 019 Phase 1: project the model limits tolerantly from
  // `selectedModel.metadata`; only finite numbers > 0 survive, per field.
  const modelLimits = modelLimitsFromRecord(
    selectedModelRecord === undefined ? undefined : asRecord(selectedModelRecord.metadata),
  );
  if (modelLimits !== undefined) row.modelLimits = modelLimits;

  const modelId = stringField(request, "modelId");
  if (modelId !== undefined) row.modelId = modelId;
  else if (selectedModelIdentifier === undefined) {
    diagnostics.push(missingField(file, "missing-request-field", "modelId"));
  }

  const message = asRecord(request.message);
  if (message !== undefined) row.message = message as unknown as RawMessage;

  // Wholesale retention (DR-11): every response entry — and every key inside
  // it — is kept verbatim. Only the *type* narrows to the Phase 0-verified
  // union; nothing is filtered, coerced or decoded here. A drifted entry keeps
  // its unmodelled keys instead of being dropped.
  if (Array.isArray(request.response)) {
    row.response = request.response as unknown as RawResponseEntry[];
  }

  const requestResult = asRecord(request.result);
  if (requestResult !== undefined) {
    // Same wholesale rule for `result`: `metadata.toolCallRounds` (and any
    // unmodelled key beside it) is retained exactly as stored; the typed round
    // views are a lens over the payload, not a projection of it.
    row.result = requestResult as unknown as RawRequestResult;
  }

  const timeSpentWaiting = numberField(request, "timeSpentWaiting");
  if (timeSpentWaiting !== undefined) row.timeSpentWaiting = timeSpentWaiting;
  else {
    // Tolerant fallback (DR-11). Census 2026-11-26: all 66 real Class B request
    // rows carry the wait at the top level, so this branch never fires on real
    // data; it only guards an alternate shape without changing the preference.
    const result = asRecord(request.result);
    const timings = asRecord(result?.timings);
    const fallback =
      numberFieldOrUndefined(result, "timeSpentWaiting") ??
      numberFieldOrUndefined(timings, "waitMs") ??
      numberFieldOrUndefined(timings, "timeSpentWaiting");
    if (fallback !== undefined) row.timeSpentWaiting = fallback;
  }

  // Class B request patches put the counters on the request itself (census
  // 2026-11-26: `completionTokens` on 12 rows, `promptTokens` on 1). Missing
  // values are not a diagnostic: Class A rows never carry them.
  assignNumber(row, "promptTokens", request, "promptTokens");
  assignNumber(row, "outputTokens", request, "outputTokens");
  assignNumber(row, "completionTokens", request, "completionTokens");
  assignNumber(row, "elapsedMs", request, "elapsedMs");

  const promptTokenDetails = asRecord(request.promptTokenDetails);
  if (promptTokenDetails !== undefined) row.promptTokenDetails = promptTokenDetails;

  const vote = numberField(request, "vote");
  if (vote !== undefined) row.vote = vote;

  const inputState = asRecord(request.inputState);
  if (inputState !== undefined) row.inputState = inputState as unknown as RawInputState;

  // Card 017 Phase 1: agent identity and model-identifier fallback. Absence is
  // not a diagnostic (DR-11): Class A rows and older patches never carry them.
  const agent = asRecord(request.agent);
  if (agent !== undefined) {
    const agentId = stringField(agent, "id");
    if (agentId !== undefined) row.agentId = agentId;
  }
  if (selectedModelIdentifier !== undefined) row.selectedModelIdentifier = selectedModelIdentifier;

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

/** Finite positive model limits from a metadata record, each field optional. */
function modelLimitsFromRecord(
  record: Record<string, unknown> | undefined,
): RawModelLimits | undefined {
  if (record === undefined) return undefined;
  const limits: RawModelLimits = {};
  const input = numberField(record, "maxInputTokens");
  if (input !== undefined && input > 0) limits.maxInputTokens = input;
  const output = numberField(record, "maxOutputTokens");
  if (output !== undefined && output > 0) limits.maxOutputTokens = output;
  const window = numberField(record, "maxContextWindowTokens");
  if (window !== undefined && window > 0) limits.maxContextWindowTokens = window;
  return Object.keys(limits).length > 0 ? limits : undefined;
}

function stringField(record: Record<string, unknown>, key: string): string | undefined {
  const value = record[key];
  return typeof value === "string" ? value : undefined;
}

function numberField(record: Record<string, unknown>, key: string): number | undefined {
  const value = record[key];
  return typeof value === "number" && Number.isFinite(value) ? value : undefined;
}

/** `numberField` for a possibly absent record (tolerant nested fallbacks). */
function numberFieldOrUndefined(
  record: Record<string, unknown> | undefined,
  key: string,
): number | undefined {
  return record === undefined ? undefined : numberField(record, key);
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
  ProjectMappingSource,
  ProjectPathMapping,
  RawAgentHostProjectState,
  RawChatSessionSnapshotV3,
  RawFileRef,
  RawOpLogLine,
  RawOpLogPatchLine,
  RawOpLogPositionalLine,
  RawOpLogRootLine,
  RawRequestRow,
  RawSession,
  RawSessionStateAssistantMessage,
  RawSessionStateAttachment,
  RawSessionStateCompaction,
  RawSessionStateEvent,
  RawSessionStateFileEdit,
  RawSessionStateSession,
  RawSessionStateShellExecution,
  RawSessionStateShutdown,
  RawSessionStateSubagent,
  RawSessionStateSystemMessage,
  RawSessionStateTitleChanged,
  RawSessionStateToolError,
  RawSessionStateToolExecution,
  RawSessionStateToolRequest,
  RawSessionStateToolResult,
  RawSessionStateTurn,
  RawSessionStateUsageInfo,
  RawSessionStateUsageRecord,
  RawSessionStateUserMessage,
  RawSessionStateWorkspace,
  RawSnapshotRequest,
  RawStoreChatLink,
  RawStoreScan,
  RawStoreSession,
  RawStoreUsageEvent,
  RawWorkspaceDescriptor,
  ScanVsCodeStorageOptions,
  SqliteStoreId,
  StorageClass,
} from "./types.ts";
export { STORE_KEYS, STORE_LABELS } from "./types.ts";
export type { StoreKey } from "./types.ts";
export type {
  RawInputState,
  RawLegacyResponseEntry,
  RawMessage,
  RawMessagePart,
  RawModelMetadata,
  RawReasoningMetadata,
  RawReasoningResponseEntry,
  RawRequestAgent,
  RawRequestMetadata,
  RawRequestResult,
  RawRequestSummary,
  RawRequestTimings,
  RawRequestUsage,
  RawRequestUsageDetails,
  RawResponseEntry,
  RawRoundThinking,
  RawSelectedModel,
  RawSummaryUsage,
  RawTechnicalResponseEntry,
  RawTechnicalResponseEntryKind,
  RawTextCarrier,
  RawTokenUsageDetails,
  RawToolCall,
  RawToolCallRound,
  RawToolCallRoundBase,
  RawToolCallRoundClassA,
  RawToolCallRoundClassB,
  RawToolInvocationResponseEntry,
  RawToolSpecificData,
} from "./types.ts";
