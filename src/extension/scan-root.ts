import { statSync } from "node:fs";
import { basename, dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

/**
 * Pure, read-only scan-root resolution for the VS Code extension (card 026
 * Phase 3).
 *
 * `resolveScanRoot` derives the `User` directory from the VS Code-provided
 * `globalStorageUri` (never `%APPDATA%`), accepts only a local desktop
 * `file:` / `vscode-userdata:` URI and verifies the candidate contains
 * `globalStorage` or `workspaceStorage`. Only existence checks run here —
 * nothing is ever created or written (DR-1). Error messages are structural: no
 * path or storage internals are echoed (DR-2).
 */

/**
 * Local desktop VS Code user-data schemes: `file` and the desktop-only
 * `vscode-userdata` scheme (the file-backed user-data provider VS Code uses
 * for `context.globalStorageUri`; its `fsPath` is the real local path). Remote
 * and other non-local schemes stay refused.
 */
const LOCAL_FILE_SCHEMES = new Set(["file", "vscode-userdata"]);
const GLOBAL_STORAGE_DIR = "globalStorage";
const WORKSPACE_STORAGE_DIR = "workspaceStorage";

/** The structural slice of a VS Code `Uri` this resolver needs (no `vscode` import). */
export interface ScanRootUri {
  scheme: string;
  fsPath: string;
}

export interface ResolveScanRootOptions {
  /** `context.globalStorageUri` or a `file:` URI string. */
  globalStorageUri: ScanRootUri | string;
}

/**
 * Returns the `User` scan root for a local `globalStorageUri`.
 *
 * Accepts the VS Code extension-context shape (`.../User/globalStorage/<ext>`)
 * as well as the bare `globalStorage` directory URI; in both cases the nearest
 * existing candidate directory containing a `globalStorage` or
 * `workspaceStorage` directory is the `User` root (a profile that never opened
 * a workspace still has `globalStorage`). Fails structurally on a non-`file:`
 * scheme, an empty path, or a candidate with neither storage directory.
 */
export function resolveScanRoot(options: ResolveScanRootOptions): string {
  const storagePath = storagePathFromUri(options.globalStorageUri);
  const parent = dirname(storagePath);
  const candidates =
    basename(parent) === GLOBAL_STORAGE_DIR ? [parent, dirname(parent)] : [parent];
  for (const candidate of candidates) {
    if (!isDirectory(candidate)) continue;
    if (
      isDirectory(join(candidate, GLOBAL_STORAGE_DIR)) ||
      isDirectory(join(candidate, WORKSPACE_STORAGE_DIR))
    ) {
      return candidate;
    }
  }
  throw new Error("scan root is missing its globalStorage and workspaceStorage directories");
}

export interface ExtensionScanEnvironment {
  /** `vscode.env.remoteName`; set for remote/workspace extension hosts. */
  remoteName?: string;
  /** `context.globalStorageUri` or a `file:` URI string. */
  globalStorageUri: ScanRootUri | string;
  /** `homedir()` passed explicitly so the helper stays `vscode`-free. */
  home: string;
}

export type ExtensionScanResolution =
  | { ok: true; options: { root: string; copilotHome: string } }
  | { ok: false; message: string };

/**
 * Resolve the full extension scan options or refuse structurally: remote or
 * workspace extension hosts and non-`file:` storage URIs never fall back to a
 * default root; an empty home directory is refused so the `.copilot` home
 * surfaces can never be silently dropped.
 */
export function resolveExtensionScanOptions(
  environment: ExtensionScanEnvironment,
): ExtensionScanResolution {
  if (environment.remoteName !== undefined && environment.remoteName.length > 0) {
    return {
      ok: false,
      message: "the dashboard is unavailable in remote or workspace extension hosts",
    };
  }
  let root: string;
  try {
    root = resolveScanRoot({ globalStorageUri: environment.globalStorageUri });
  } catch (error) {
    return {
      ok: false,
      message: error instanceof Error ? error.message : "scan root is unavailable",
    };
  }
  if (environment.home.length === 0) {
    return { ok: false, message: "the user home directory is unavailable" };
  }
  return { ok: true, options: { root, copilotHome: environment.home } };
}

function storagePathFromUri(uri: ScanRootUri | string): string {
  if (typeof uri === "string") {
    const schemeMatch = /^([A-Za-z][A-Za-z0-9+.-]*):/.exec(uri);
    const scheme = schemeMatch?.[1]?.toLowerCase();
    if (schemeMatch === null || scheme === undefined || !LOCAL_FILE_SCHEMES.has(scheme)) {
      throw new Error("scan root requires a file: URI");
    }
    const rest = uri.slice(schemeMatch[0].length);
    const fileUrl =
      scheme === "file" ? `file:${rest}` : `file:///${rest.replace(/^\/+/, "")}`;
    let fromUri: string;
    try {
      fromUri = fileURLToPath(fileUrl);
    } catch {
      throw new Error("scan root requires a valid file: URI");
    }
    if (fromUri.length === 0) throw new Error("scan root path is empty");
    return normalizeAbsolutePath(fromUri);
  }
  if (uri === null || typeof uri !== "object") {
    throw new Error("scan root requires a file: URI");
  }
  const scheme = typeof uri.scheme === "string" ? uri.scheme.trim().toLowerCase() : "";
  if (!LOCAL_FILE_SCHEMES.has(scheme)) throw new Error("scan root requires a file: URI");
  if (typeof uri.fsPath !== "string" || uri.fsPath.length === 0) {
    throw new Error("scan root path is empty");
  }
  return normalizeAbsolutePath(uri.fsPath);
}

/** `resolve` plus a consistent Windows drive-letter case for deterministic roots. */
function normalizeAbsolutePath(path: string): string {
  const resolved = resolve(path);
  if (process.platform !== "win32") return resolved;
  return /^[a-z]:/.test(resolved)
    ? `${resolved.charAt(0).toUpperCase()}${resolved.slice(1)}`
    : resolved;
}

function isDirectory(path: string): boolean {
  try {
    return statSync(path).isDirectory();
  } catch {
    return false;
  }
}
