/**
 * Read-only project-folder resolver for every Copilot storage surface.
 *
 * Node built-ins only (DR-13): `node:fs`, `node:path`, `node:url` and (type
 * only) `node:sqlite`. Every function is tolerant (DR-11): unknown keys are
 * ignored, malformed input yields a typed partial result plus an optional
 * diagnostic, and nothing ever throws or writes.
 *
 * Sources resolved here:
 * - `workspaceStorage/<hash>/workspace.json` (`folder` single-root and
 *   `workspace` multi-root, string/array/object forms).
 * - CLI `session-state/<uuid>/workspace.yaml` (`cwd`/`git_root`/`branch`/
 *   `repository`; line-parsed because Node has no YAML parser).
 * - `agent-host.db` `session_state_values` (`copilot.project.*`),
 *   `session_folder_state` and `session_chat_state` (read-only queries).
 * - `sidebar-sessions-state/<sha>.json` (`cwd` -> `sessionIds`).
 */

import { existsSync } from "node:fs";
import { readdir, readFile, stat } from "node:fs/promises";
import { basename, join } from "node:path";
import type { DatabaseSync } from "node:sqlite";
import { fileURLToPath } from "node:url";

import type {
  AdapterDiagnostic,
  AdapterDiagnosticCode,
  ProjectPathMapping,
  RawAgentHostProjectState,
  RawSessionStateWorkspace,
  RawStoreSession,
  RawWorkspaceDescriptor,
} from "./types.ts";

/** `schemaVersion` marker used by synthetic `workspace.yaml` fixtures (DR-12). */
export const SESSION_STATE_SCHEMA_VERSION = 1;

/**
 * Mirrors of the adapter caps (`src/adapter/index.ts` `DEFAULT_MAX_FILE_BYTES` /
 * `DEFAULT_READ_TIMEOUT_MS`). They live here so a direct caller of these
 * functions still gets the declared guard; `project.ts` must not import the
 * adapter entry point (DR-13 — that would be a cycle). The scan always passes
 * its own resolved values.
 */
const DEFAULT_MAX_FILE_BYTES = 50 * 1024 * 1024;
const DEFAULT_READ_TIMEOUT_MS = 10_000;

type CappedRead =
  | { ok: true; text: string }
  | {
      ok: false;
      code: Extract<AdapterDiagnosticCode, "oversized-file" | "read-timeout" | "file-read-error">;
      message: string;
    };

/**
 * Read one project file under the same size/deadline guard as the adapter
 * readers: a stat precheck rejects oversized files before any read, and the
 * read itself carries an abort deadline. Every failure is returned, never
 * thrown (DR-11).
 */
async function readCappedText(
  absolutePath: string,
  maxFileBytes: number,
  readTimeoutMs: number,
): Promise<CappedRead> {
  try {
    const info = await stat(absolutePath);
    if (info.size > maxFileBytes) {
      return {
        ok: false,
        code: "oversized-file",
        message: "file exceeds the maximum read size; skipped",
      };
    }
  } catch {
    return { ok: false, code: "file-read-error", message: "file could not be read; skipped" };
  }

  // Keep the deadline signal in scope: `AbortSignal.timeout` rejects with the
  // signal's reason (a TimeoutError), so the thrown error name is not the only
  // evidence that the deadline elapsed. Classify through `signal.aborted` first
  // and keep the AbortError name check as a fallback.
  const signal = AbortSignal.timeout(readTimeoutMs);
  try {
    const text = await readFile(absolutePath, { encoding: "utf8", signal });
    return { ok: true, text };
  } catch (error) {
    if (signal.aborted || (error instanceof Error && error.name === "AbortError")) {
      return {
        ok: false,
        code: "read-timeout",
        message: "read guard elapsed before the file finished; skipped",
      };
    }
    return { ok: false, code: "file-read-error", message: "file could not be read; skipped" };
  }
}

const AGENT_HOST_RELATIVE_PATH = "globalStorage/agent-host.db";
const PROJECT_URI_KEY = "copilot.project.uri";
const PROJECT_RESOLVED_KEY = "copilot.project.resolved";
const PROJECT_DISPLAY_NAME_KEY = "copilot.project.displayName";

/** Convert a `file://` URI to a filesystem path; leave plain paths untouched. */
export function toFileSystemPath(value: string): string {
  const trimmed = value.trim();
  if (trimmed.toLowerCase().startsWith("file:")) {
    try {
      return fileURLToPath(trimmed);
    } catch {
      return trimmed;
    }
  }
  return trimmed;
}

/** Parse `workspaceStorage/<hash>/workspace.json` tolerantly. */
export async function readWorkspaceDescriptor(
  workspaceJsonPath: string,
  workspaceHash: string,
  diagnostics?: AdapterDiagnostic[],
  relativePath = `workspaceStorage/${workspaceHash}/workspace.json`,
  maxFileBytes = DEFAULT_MAX_FILE_BYTES,
  readTimeoutMs = DEFAULT_READ_TIMEOUT_MS,
): Promise<RawWorkspaceDescriptor | undefined> {
  const read = await readCappedText(workspaceJsonPath, maxFileBytes, readTimeoutMs);
  if (!read.ok) {
    diagnostics?.push({ code: read.code, file: relativePath, message: read.message });
    return undefined;
  }

  let parsed: unknown;
  try {
    parsed = JSON.parse(read.text);
  } catch {
    diagnostics?.push({
      code: "project-workspace-invalid",
      file: relativePath,
      message: "workspace.json is not valid JSON",
    });
    return undefined;
  }

  const record = asRecord(parsed);
  if (record === undefined) {
    diagnostics?.push({
      code: "project-workspace-invalid",
      file: relativePath,
      message: "workspace.json root is not an object",
    });
    return undefined;
  }

  const descriptor = buildWorkspaceDescriptor(record, workspaceHash);
  if (descriptor === undefined) {
    diagnostics?.push({
      code: "project-workspace-invalid",
      file: relativePath,
      message: "workspace.json has no usable folder or workspace entry",
    });
  }
  return descriptor;
}

/** Resolve every `workspaceStorage/<hash>/workspace.json` under a scan root. */
export async function readWorkspaceStorageProjectMappings(
  root: string,
  diagnostics?: AdapterDiagnostic[],
  maxFileBytes = DEFAULT_MAX_FILE_BYTES,
  readTimeoutMs = DEFAULT_READ_TIMEOUT_MS,
): Promise<ProjectPathMapping[]> {
  const workspaceStorage = join(root, "workspaceStorage");
  let entries;
  try {
    entries = await readdir(workspaceStorage, { withFileTypes: true });
  } catch {
    return [];
  }

  const mappings: ProjectPathMapping[] = [];
  for (const entry of entries.sort((left, right) => left.name.localeCompare(right.name))) {
    if (!entry.isDirectory()) continue;
    const workspaceJsonPath = join(workspaceStorage, entry.name, "workspace.json");
    if (!existsSync(workspaceJsonPath)) continue;
    const descriptor = await readWorkspaceDescriptor(
      workspaceJsonPath,
      entry.name,
      diagnostics,
      undefined,
      maxFileBytes,
      readTimeoutMs,
    );
    if (descriptor === undefined || descriptor.folders.length === 0) continue;
    const projectPath = descriptor.folders[0];
    mappings.push({
      source: "workspace-json",
      workspaceHash: entry.name,
      projectPath,
      displayName: basename(projectPath),
      isMultiRoot: descriptor.isMultiRoot,
      folderCount: descriptor.folders.length,
    });
  }
  return mappings;
}

function buildWorkspaceDescriptor(
  record: Record<string, unknown>,
  workspaceHash: string,
): RawWorkspaceDescriptor | undefined {
  const folderValue = record.folder;
  const workspaceValue = record.workspace;

  if (folderValue !== undefined && folderValue !== null) {
    const folders = collectFolders(folderValue);
    if (folders.length > 0) {
      return {
        workspaceHash,
        source: "folder",
        folders,
        isMultiRoot: folders.length > 1,
      };
    }
  }

  if (workspaceValue !== undefined && workspaceValue !== null) {
    const folders = collectFolders(workspaceValue);
    if (folders.length > 0) {
      return {
        workspaceHash,
        source: "workspace",
        folders,
        isMultiRoot: folders.length > 1,
      };
    }
  }

  return undefined;
}

/**
 * Flatten the many observed `workspace`/`folder` shapes into plain paths:
 * string, array of strings, `{ folder }`, `{ path }`, `{ uri }`, `{ fsPath }`.
 */
function collectFolders(value: unknown, depth = 0): string[] {
  if (depth > 4) return [];
  if (typeof value === "string") {
    const path = toFileSystemPath(value);
    return path.length > 0 ? [path] : [];
  }
  if (Array.isArray(value)) {
    return value.flatMap((item) => collectFolders(item, depth + 1));
  }
  const record = asRecord(value);
  if (record === undefined) return [];
  for (const key of ["folder", "path", "uri", "fsPath"]) {
    if (record[key] !== undefined) return collectFolders(record[key], depth + 1);
  }
  return [];
}

/**
 * Line-parse a CLI `workspace.yaml` for the known flat keys.
 *
 * Node built-ins ship no YAML parser, so only `key: value` lines are read:
 * unknown keys, comments, list items and nested blocks are ignored.
 */
export function parseWorkspaceYaml(text: string): RawSessionStateWorkspace {
  const workspace: RawSessionStateWorkspace = {};

  for (const rawLine of text.split(/\r?\n/)) {
    // Nested/indented blocks are not part of the flat session keys.
    if (rawLine.length === 0 || /^[ \t]/u.test(rawLine)) continue;
    const line = rawLine.trim();
    if (line.length === 0 || line.startsWith("#") || line.startsWith("-")) continue;
    const separator = line.indexOf(":");
    if (separator <= 0) continue;
    const key = line.slice(0, separator).trim();
    const value = unquote(line.slice(separator + 1).trim());
    if (value.length === 0) continue;

    switch (key) {
      case "id":
        workspace.id = value;
        break;
      case "cwd":
        workspace.cwd = toFileSystemPath(value);
        break;
      case "git_root":
        workspace.gitRoot = toFileSystemPath(value);
        break;
      case "branch":
        workspace.branch = value;
        break;
      case "repository":
        workspace.repository = value;
        break;
      case "client_name":
        workspace.clientName = value;
        break;
      case "last_client_name":
        workspace.lastClientName = value;
        break;
      case "name":
        workspace.name = value;
        break;
      case "user_named":
        workspace.userNamed = parseBoolean(value);
        break;
      case "summary_count":
        workspace.summaryCount = parseNumber(value);
        break;
      case "fork_count":
        workspace.forkCount = parseNumber(value);
        break;
      case "created_at":
        workspace.createdAt = value;
        break;
      case "updated_at":
        workspace.updatedAt = value;
        break;
      default:
        // Unknown key: ignored on purpose (DR-11).
        break;
    }
  }

  return workspace;
}

/** Map a CLI `workspace.yaml` to a project mapping (cwd wins over git root). */
export function sessionStateProjectMapping(
  sessionId: string,
  workspace: RawSessionStateWorkspace | undefined,
): ProjectPathMapping | undefined {
  if (workspace === undefined) return undefined;
  const projectPath = workspace.cwd ?? workspace.gitRoot;
  if (projectPath === undefined) {
    if (workspace.repository === undefined) return undefined;
    return {
      source: "session-workspace-yaml",
      sessionId,
      repository: workspace.repository,
      branch: workspace.branch,
    };
  }
  return {
    source: "session-workspace-yaml",
    sessionId,
    projectPath,
    displayName: basename(projectPath),
    gitRoot: workspace.gitRoot,
    branch: workspace.branch,
    repository: workspace.repository,
  };
}

/** Read `~/.copilot/sidebar-sessions-state/*.json` (`cwd` -> `sessionIds`). */
export async function readSidebarSessionMappings(
  copilotHome: string,
  diagnostics?: AdapterDiagnostic[],
  maxFileBytes = DEFAULT_MAX_FILE_BYTES,
  readTimeoutMs = DEFAULT_READ_TIMEOUT_MS,
): Promise<ProjectPathMapping[]> {
  const directory = join(copilotHome, ".copilot", "sidebar-sessions-state");
  let entries;
  try {
    entries = await readdir(directory, { withFileTypes: true });
  } catch {
    return [];
  }

  const mappings: ProjectPathMapping[] = [];
  for (const entry of entries.sort((left, right) => left.name.localeCompare(right.name))) {
    if (!entry.isFile() || !entry.name.toLowerCase().endsWith(".json")) continue;
    const relativePath = `.copilot/sidebar-sessions-state/${entry.name}`;
    const read = await readCappedText(join(directory, entry.name), maxFileBytes, readTimeoutMs);
    if (!read.ok) {
      diagnostics?.push({ code: read.code, file: relativePath, message: read.message });
      continue;
    }
    let parsed: unknown;
    try {
      parsed = JSON.parse(read.text);
    } catch {
      continue;
    }
    const record = asRecord(parsed);
    if (record === undefined) continue;
    const cwd = stringValue(record.cwd);
    const sessionIds = stringArray(record.sessionIds);
    if (cwd === undefined || sessionIds.length === 0) continue;
    const projectPath = toFileSystemPath(cwd);
    for (const sessionId of sessionIds) {
      mappings.push({
        source: "sidebar-sessions-state",
        sessionId,
        projectPath,
        displayName: basename(projectPath),
      });
    }
  }
  return mappings;
}

/**
 * Read the agent-host project tables read-only and aggregate per session.
 *
 * Only the three `copilot.project.*` state keys, folder branch metadata and the
 * chat working directories are read; no chat payload/content column is touched.
 * Query failures surface as diagnostics and yield partial results (DR-11).
 */
export function readAgentHostProjectMappings(
  db: DatabaseSync,
  sessionUris: ReadonlySet<string>,
  diagnostics?: AdapterDiagnostic[],
  relativePath = AGENT_HOST_RELATIVE_PATH,
): { projectStates: RawAgentHostProjectState[]; mappings: ProjectPathMapping[] } {
  const states = new Map<string, RawAgentHostProjectState>();

  const ensureState = (sessionUri: string): RawAgentHostProjectState => {
    const existing = states.get(sessionUri);
    if (existing !== undefined) return existing;
    const created: RawAgentHostProjectState = {
      sessionUri,
      baseBranches: [],
      folderKeys: [],
      workingDirectories: [],
    };
    states.set(sessionUri, created);
    return created;
  };

  const stateValueRows = safeQuery(
    db,
    `SELECT session_uri, key, value FROM session_state_values WHERE key IN ('${PROJECT_URI_KEY}', '${PROJECT_RESOLVED_KEY}', '${PROJECT_DISPLAY_NAME_KEY}')`,
    relativePath,
    diagnostics,
  );
  for (const row of stateValueRows) {
    const sessionUri = stringValue(row.session_uri);
    const key = stringValue(row.key);
    if (sessionUri === undefined || key === undefined || !sessionUris.has(sessionUri)) continue;
    // The two path-valued keys own their decoding: a non-string SQL value
    // (NULL, number, blob), a JSON container or a bare scalar is diagnosed by
    // key only (DR-2) and dropped, never mapped (DR-11).
    if (key === PROJECT_URI_KEY || key === PROJECT_RESOLVED_KEY) {
      const path = decodeProjectPathValue(row.value);
      if (path === undefined) {
        diagnostics?.push({
          code: "project-state-invalid",
          file: relativePath,
          message: `${key} is not a path value; project state key rejected`,
        });
        continue;
      }
      const state = ensureState(sessionUri);
      if (key === PROJECT_URI_KEY) state.projectUri = path;
      else state.projectResolved = path;
      continue;
    }
    const value = decodeSqlString(row.value);
    if (value === undefined) continue;
    if (key === PROJECT_DISPLAY_NAME_KEY) ensureState(sessionUri).projectDisplayName = value;
  }

  const folderRows = safeQuery(
    db,
    "SELECT session_uri, folder_key, kind, value FROM session_folder_state",
    relativePath,
    diagnostics,
  );
  for (const row of folderRows) {
    const sessionUri = stringValue(row.session_uri);
    if (sessionUri === undefined || !sessionUris.has(sessionUri)) continue;
    const folderKey = stringValue(row.folder_key);
    const kind = stringValue(row.kind);
    if (folderKey === undefined || kind === undefined) continue;
    const state = ensureState(sessionUri);
    if (!state.folderKeys.includes(folderKey)) state.folderKeys.push(folderKey);
    if (kind === "git") {
      const git = asRecord(parseJsonValue(row.value));
      const branchName = git === undefined ? undefined : stringValue(git.branchName);
      const baseBranchName = git === undefined ? undefined : stringValue(git.baseBranchName);
      if (branchName !== undefined) state.branch = branchName;
      if (baseBranchName !== undefined && !state.baseBranches.includes(baseBranchName)) {
        state.baseBranches.push(baseBranchName);
      }
    } else if (kind === "baseBranch") {
      const baseBranch = decodeSqlString(row.value);
      if (baseBranch !== undefined && !state.baseBranches.includes(baseBranch)) {
        state.baseBranches.push(baseBranch);
      }
    }
  }

  const chatRows = safeQuery(
    db,
    "SELECT session_uri, working_directories, launch_working_directories FROM session_chat_state",
    relativePath,
    diagnostics,
  );
  for (const row of chatRows) {
    const sessionUri = stringValue(row.session_uri);
    if (sessionUri === undefined || !sessionUris.has(sessionUri)) continue;
    const directories = [
      ...decodeDirectoryList(row.working_directories),
      ...decodeDirectoryList(row.launch_working_directories),
    ];
    if (directories.length === 0) continue;
    const state = ensureState(sessionUri);
    for (const directory of directories) {
      const path = toFileSystemPath(directory);
      if (path.length > 0 && !state.workingDirectories.includes(path)) {
        state.workingDirectories.push(path);
      }
    }
  }

  const projectStates = [...states.values()].sort((left, right) =>
    left.sessionUri.localeCompare(right.sessionUri),
  );
  const mappings: ProjectPathMapping[] = [];
  for (const state of projectStates) {
    const projectPath =
      state.projectResolved ??
      state.projectUri ??
      (state.workingDirectories.length > 0 ? state.workingDirectories[0] : undefined);
    if (projectPath === undefined && state.projectDisplayName === undefined) continue;
    mappings.push({
      source: "agent-host-project-state",
      sessionId: state.sessionUri,
      projectPath,
      displayName:
        state.projectDisplayName ??
        (projectPath === undefined ? undefined : basename(projectPath)),
      branch: state.branch,
    });
  }

  return { projectStates, mappings };
}

/** Project mappings straight from the `cwd`/`repository` columns of the stores. */
export function projectMappingsFromStoreSessions(
  sessions: readonly RawStoreSession[],
): ProjectPathMapping[] {
  const mappings: ProjectPathMapping[] = [];
  for (const session of sessions) {
    if (session.sessionId === undefined) continue;
    if (session.cwd === undefined && session.repository === undefined) continue;
    const projectPath =
      session.cwd === undefined ? undefined : toFileSystemPath(session.cwd);
    mappings.push({
      source: "session-store",
      sessionId: session.sessionId,
      projectPath,
      displayName: projectPath === undefined ? undefined : basename(projectPath),
      branch: session.branch,
      repository: session.repository,
    });
  }
  return mappings;
}

function safeQuery(
  db: DatabaseSync,
  sql: string,
  relativePath: string,
  diagnostics: AdapterDiagnostic[] | undefined,
): Record<string, unknown>[] {
  try {
    return db.prepare(sql).all() as Record<string, unknown>[];
  } catch {
    diagnostics?.push({
      code: "sqlite-query-error",
      file: relativePath,
      message: "SQLite project query failed; project mapping is partial",
    });
    return [];
  }
}

function decodeSqlString(value: unknown): string | undefined {
  if (typeof value !== "string") return undefined;
  const parsed = parseJsonValue(value);
  if (typeof parsed === "string") return parsed;
  return value;
}

/** JSON scalar shapes that can never be a filesystem path (review predicate). */
const JSON_SCALAR_VALUE = /^(?:true|false|null|-?\d+(?:\.\d+)?)$/i;

/** Absolute POSIX path, drive-letter path or UNC share. */
// Register note 10: this gate covers only agent-host `copilot.project.*` values;
// cwd/repository-derived paths stay ungated because projectPath has no FS sink.
const ABSOLUTE_PROJECT_PATH = /^(?:[a-zA-Z]:[\\/]|[\\/])/u;

/**
 * Path-shaped decoder for the two path-valued `copilot.project.*` keys.
 *
 * Decision: absolute-only, not the separator-tolerant fallback. Real agent-host
 * values are absolute filesystem paths or `file:` URIs; a bare JSON scalar
 * (`true`/`false`/`null`/number), a JSON container or a relative token is not a
 * project path. `toFileSystemPath` converts a `file:` URI before the absolute
 * check; a malformed one stays `file:…` and is rejected. Rejection is soft
 * (DR-11): the caller diagnoses the key and drops the row, so the precedence
 * chain falls through to the next source (`project.uri` → working directory).
 */
function decodeProjectPathValue(value: unknown): string | undefined {
  if (typeof value !== "string") return undefined;
  const parsed = parseJsonValue(value);
  if (typeof parsed !== "string") return undefined;
  const trimmed = parsed.trim();
  if (trimmed.length === 0 || JSON_SCALAR_VALUE.test(trimmed)) return undefined;
  const path = toFileSystemPath(trimmed);
  return ABSOLUTE_PROJECT_PATH.test(path) ? path : undefined;
}

function decodeDirectoryList(value: unknown): string[] {
  if (typeof value !== "string" || value.length === 0) return [];
  const parsed = parseJsonValue(value);
  if (Array.isArray(parsed)) {
    return parsed.filter((item): item is string => typeof item === "string");
  }
  const record = asRecord(parsed);
  if (record !== undefined) {
    const directories = record.directories;
    if (Array.isArray(directories)) {
      return directories.filter((item): item is string => typeof item === "string");
    }
  }
  return typeof parsed === "string" ? [parsed] : [];
}

function parseJsonValue(value: unknown): unknown {
  if (typeof value !== "string") return undefined;
  const trimmed = value.trim();
  if (trimmed.length === 0) return undefined;
  const first = trimmed.charAt(0);
  if (first !== '"' && first !== "{" && first !== "[" && first !== "-" && !/^[0-9]/u.test(first)) {
    return trimmed;
  }
  try {
    return JSON.parse(trimmed);
  } catch {
    return trimmed;
  }
}

function unquote(value: string): string {
  if (value.length >= 2) {
    const first = value.charAt(0);
    const last = value.charAt(value.length - 1);
    if ((first === '"' && last === '"') || (first === "'" && last === "'")) {
      return value.slice(1, -1);
    }
  }
  return value;
}

function parseBoolean(value: string): boolean | undefined {
  if (value === "true") return true;
  if (value === "false") return false;
  return undefined;
}

function parseNumber(value: string): number | undefined {
  const parsed = Number(value);
  return Number.isFinite(parsed) ? parsed : undefined;
}

function asRecord(value: unknown): Record<string, unknown> | undefined {
  if (typeof value !== "object" || value === null || Array.isArray(value)) return undefined;
  return value as Record<string, unknown>;
}

function stringValue(value: unknown): string | undefined {
  return typeof value === "string" ? value : undefined;
}

function stringArray(value: unknown): string[] {
  return Array.isArray(value)
    ? value.filter((item): item is string => typeof item === "string")
    : [];
}
