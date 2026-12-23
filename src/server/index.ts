/**
 * Local dashboard server entry point.
 *
 * Startup sequence (DR-5, DR-6):
 * 1. Resolve and validate the listen address: only loopback is accepted, any
 *    other value (including `0.0.0.0`, `::` and public hostnames) is a fatal
 *    startup error. `localhost` is mapped to `127.0.0.1`; no DNS lookup is ever
 *    performed. After `listen`, the bound address is re-checked and a
 *    non-loopback socket is closed and refused.
 * 2. Scan VS Code storage read-only and normalize it, in process, AT BOOT
 *    (before listening) into a mutable in-memory snapshot. The auth-gated
 *    `POST /api/rescan` rebuilds that snapshot and atomically replaces it
 *    without a restart; request handlers never scan on their own. Boot scan
 *    failures abort startup with a structural message only.
 * 3. Mint a 256-bit random token, write it to a 0600 token file inside a
 *    per-user profile directory (`defaultTokenDir()`, created at startup), print
 *    a ready-to-use login URL embedding that token plus the token-file path as
 *    the copy/paste fallback, and use it as the in-process redaction run
 *    secret. The URL line is the only place the token is printed (sibling
 *    style); the token file keeps the same value for manual login.
 * 4. Bind loopback and serve the authenticated API and the built UI. The UI
 *    directory is resolved relative to this module (the `dist-server` bundle or
 *    the `src/server` source), never the current working directory, so the
 *    server boots from any cwd.
 * 5. On graceful shutdown, close the server and delete the token file.
 *
 * Environment:
 * - `HOST` (default `127.0.0.1`): must be loopback, otherwise startup fails.
 * - `PORT` (default `4173`): `0` requests an ephemeral port.
 * - `VSC_OBSERVABILITY_ROOT`: development/test override for the scan root. When
 *   unset, the scan resolves `%APPDATA%/Code/User` at runtime.
 *
 * The server makes no outbound requests (DR-4): it only accepts loopback
 * connections and reads local files.
 */

import { randomBytes } from "node:crypto";
import { existsSync, realpathSync, unlinkSync } from "node:fs";
import { mkdir, unlink, writeFile } from "node:fs/promises";
import { createServer } from "node:http";
import type { Server } from "node:http";
import { isIPv4 } from "node:net";
import type { AddressInfo } from "node:net";
import { homedir } from "node:os";
import { dirname, join, resolve, sep } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

import { configureRedaction, runScan } from "../core/index.ts";
import type { RunScanOptions } from "../core/index.ts";
import { createRequestHandler, signSessionToken } from "./routes.ts";

/** Loopback bind default (DR-5). */
export const DEFAULT_HOST = "127.0.0.1";
/** Default local port. */
export const DEFAULT_PORT = 4173;

const TOKEN_BYTES = 32;
const TOKEN_DIR_PREFIX = "vscode-copilot-observability-token-";
/** Profile-contained default token directory name (never the shared temp dir). */
const DEFAULT_TOKEN_DIR_NAME = ".vscode-copilot-observability";
const LOCALHOST_NAME = "localhost";
const IPV4_LOOPBACK = "127.0.0.1";
const IPV6_LOOPBACK = "::1";
/** Canonical IPv4 octet: no leading zeros, so `127.0.0.01` is rejected. */
const CANONICAL_OCTET = /^(?:0|[1-9]\d{0,2})$/;
/** IPv4-mapped loopback as reported by some dual-stack kernels. */
const IPV4_MAPPED_LOOPBACK = /^::ffff:(\d{1,3}(?:\.\d{1,3}){3})$/i;

/** Options accepted by {@link startServer}; every field is optional. */
export interface ServerOptions {
  /** Loopback bind host; defaults to `HOST` then `127.0.0.1`. */
  host?: string;
  /** TCP port; defaults to `PORT` then `4173`. `0` picks an ephemeral port. */
  port?: number;
  /** Scan root override; defaults to `VSC_OBSERVABILITY_ROOT` then `%APPDATA%/Code/User`. */
  root?: string;
  /**
   * Copilot home root for the `.copilot` CLI surfaces; forwarded to the boot
   * scan and every rescan. Omit to keep the existing default resolution.
   */
  copilotHome?: string;
  /**
   * Built UI directory. Defaults to the bundle-relative `dist-ui` (installed
   * package), then the repo `dist-ui` and legacy `dist/ui` (source run) — never
   * the current working directory. See {@link resolveUiDir}.
   */
  uiDir?: string;
  /**
   * Opt-in for embedding the dashboard inside a VS Code webview iframe: emits
   * the session cookie with `SameSite=None; Secure; Partitioned` instead of the
   * default `SameSite=Strict`. Default off (npm/CLI path unchanged).
   */
  embeddedSession?: boolean;
  /** Token-file directory; defaults to `defaultTokenDir()` in the user profile. */
  tokenDir?: string;
  /**
   * Token-file name override. Defaults to the per-run unique name
   * (`vscode-copilot-observability-token-<pid>-<12 hex>.txt`). Exposed solely so
   * tests can reach the exclusive-create (`wx` → EEXIST) branch; production and
   * every existing caller leave it unset.
   */
  tokenFileName?: string;
  /** Startup line sink; defaults to `console.log`. Tests inject a collector. */
  log?: (line: string) => void;
}

/** A started server plus the handles tests and the entry point need. */
export interface RunningServer {
  server: Server;
  /** One-time token (token-file contents without the trailing newline). */
  token: string;
  tokenFilePath: string;
  host: string;
  port: number;
  url: string;
  /** Idempotent: closes the listener and deletes the token file. */
  close: () => Promise<void>;
}

/**
 * Accept exactly the loopback forms allowed by DR-5 and return the IP that will
 * be bound. `localhost` maps to `127.0.0.1`; IPv4 must be canonical loopback
 * (`127.0.0.0/8`, no leading-zero octets); IPv6 must be literally `::1`.
 * Nothing is resolved through DNS (that would be an outbound request), so a
 * public hostname can never be accepted.
 */
export function assertLoopbackHost(host: string): string {
  const value = host.trim().toLowerCase();
  const candidate = value === LOCALHOST_NAME ? IPV4_LOOPBACK : value;
  if (isLoopbackIp(candidate)) return candidate;
  const shown = value.length === 0 ? "<empty>" : value;
  throw new Error(`refusing to bind non-loopback host "${shown}"; loopback only (DR-5)`);
}

/** Parse `PORT`, defaulting to {@link DEFAULT_PORT} and rejecting out-of-range values. */
export function parsePort(value: string | undefined): number {
  if (value === undefined || value.trim() === "") return DEFAULT_PORT;
  const parsed = Number(value);
  if (!Number.isInteger(parsed) || parsed < 0 || parsed > 65_535) {
    throw new Error("invalid PORT: expected an integer between 0 and 65535");
  }
  return parsed;
}

/**
 * Start the server: validate bind, scan at boot, mint the token file, then
 * listen. The boot snapshot is replaced only by the auth-gated
 * `POST /api/rescan`; rejects (and cleans the token file) on any startup
 * failure.
 */
export async function startServer(options: ServerOptions = {}): Promise<RunningServer> {
  // Register note 25 (accepted): an empty HOST fails closed in assertLoopbackHost
  // instead of falling back — stricter than needed, never a non-loopback bind.
  const host = assertLoopbackHost(options.host ?? process.env.HOST ?? DEFAULT_HOST);
  const port = options.port ?? parsePort(process.env.PORT);
  const uiDir = options.uiDir ?? resolveUiDir();
  const log = options.log ?? ((line: string) => console.log(line));

  // Scan at boot: a broken storage root fails startup before any port is bound.
  // After startup the snapshot refreshes only through POST /api/rescan.
  const scanRoot = options.root ?? process.env.VSC_OBSERVABILITY_ROOT;
  const copilotHome =
    options.copilotHome === undefined || options.copilotHome.length === 0
      ? undefined
      : options.copilotHome;
  const scanOptions: RunScanOptions = {
    ...(scanRoot === undefined || scanRoot.length === 0 ? {} : { root: scanRoot }),
    ...(copilotHome === undefined ? {} : { copilotHome }),
  };
  const normalized = await runScan(scanOptions);

  const token = randomBytes(TOKEN_BYTES).toString("hex");
  // H1: key every redaction placeholder with this run's secret. The token is
  // already minted for this single process run; it is never logged and never
  // leaves the machine beyond the 0600 token file (default: inside the user
  // profile, not the shared OS temp directory).
  // Card 002 user decision (2026-11-26): full project folder paths are visible
  // in the UI and exports, while every other redactable string stays keyed.
  configureRedaction({ runSecret: token, showProjectPaths: true });
  const tokenDirPath = options.tokenDir ?? defaultTokenDir();
  const tokenFilePath = join(tokenDirPath, options.tokenFileName ?? tokenFileName());

  let listeningServer: Server | undefined;
  // Set only after the exclusive create resolves: the cleanup below must never
  // unlink a file this run did not create.
  let tokenFileCreated = false;
  try {
    // Audit fingerprint token-file-0600-mode-windows-unenforced-tmpdir-acl:
    // the default directory is profile-contained so the token's secrecy does not
    // rest on the ambient temp-dir DACL. POSIX enforces mode 0o600; Windows
    // ignores POSIX mode bits, so there the boundary is the per-user profile
    // ACL, not the mode. Recursive mkdir provisions a fresh profile directory
    // before the token is written; failure stays fail-closed.
    await mkdir(tokenDirPath, { recursive: true });
    // Register notes 27/28 (owner-approved 2026-12-02): `wx` is an exclusive
    // create. The file name is per-run unique (pid + 12 random hex), so EEXIST
    // can only mean a foreign file already sits at our path: fail closed
    // instead of truncating it.
    try {
      await writeFile(tokenFilePath, `${token}\n`, {
        encoding: "utf8",
        mode: 0o600,
        flag: "wx",
      });
    } catch (error) {
      // A failed write after the exclusive create (ENOSPC/EIO) leaves OUR
      // partial file behind: mark it ours so the cleanup below unlinks the
      // token residue. EEXIST proves the file is a foreign one and stays.
      const code = error instanceof Error ? (error as NodeJS.ErrnoException).code : undefined;
      if (code !== "EEXIST") tokenFileCreated = true;
      throw error;
    }
    tokenFileCreated = true;
    listeningServer = createServer(
      createRequestHandler({
        token,
        sessionSignature: signSessionToken(token),
        uiDir,
        normalized,
        scanRoot,
        ...(copilotHome === undefined ? {} : { copilotHome }),
        ...(options.embeddedSession === true ? { embeddedSession: true } : {}),
      }),
    );
    await listen(listeningServer, port, host);
  } catch (error) {
    // One span from the 0o600 write to a successful listen: a throw in between
    // unlinks the token file only when THIS run created it. An EEXIST refusal
    // (mkdir or `wx`) means a foreign file owns the path and stays untouched.
    // The unlink is best-effort; the original error is preserved (note 28).
    if (tokenFileCreated) {
      await unlink(tokenFilePath).catch(() => undefined);
    }
    throw error;
  }
  if (listeningServer === undefined) {
    throw new Error("server handle missing after a successful listen");
  }
  const server = listeningServer;

  // Post-bind assertion (DR-5): trust the socket, not the request string. A
  // non-loopback bound address is closed and refused structurally.
  const address = server.address();
  if (!isBoundLoopbackAddress(address)) {
    await closeListener(server);
    await unlink(tokenFilePath).catch(() => undefined);
    throw new Error("refusing to serve a non-loopback bound address; loopback only (DR-5)");
  }

  const boundPort = typeof address === "object" && address !== null ? address.port : port;
  const url = `http://${formatHostForUrl(host)}:${boundPort}`;

  log(`vscode-copilot-observability listening at ${url}`);
  log(`URL: ${url}/?token=${token}`);
  log(`token file: ${tokenFilePath} (fallback if you prefer copy/paste)`);
  log(describeTokenDir(tokenDirPath, options.tokenDir !== undefined));

  let closed = false;
  const close = async (): Promise<void> => {
    if (closed) return;
    closed = true;
    await closeListener(server);
    await unlink(tokenFilePath).catch(() => undefined);
  };

  return { server, token, tokenFilePath, host, port: boundPort, url, close };
}

function isIpv4Loopback(host: string): boolean {
  if (!isIPv4(host)) return false;
  const octets = host.split(".");
  if (octets.length !== 4 || octets[0] !== "127") return false;
  return octets.every((octet) => CANONICAL_OCTET.test(octet) && Number(octet) <= 255);
}

/** Loopback check over an already-resolved literal IP (post-bind assertion). */
function isLoopbackIp(value: string): boolean {
  if (value === IPV6_LOOPBACK) return true;
  return isIpv4Loopback(value);
}

function isBoundLoopbackAddress(address: AddressInfo | string | null): boolean {
  if (typeof address !== "object" || address === null) return false;
  const bound = address.address.toLowerCase();
  const mapped = IPV4_MAPPED_LOOPBACK.exec(bound);
  const mappedHost = mapped?.[1];
  if (mappedHost !== undefined) return isIpv4Loopback(mappedHost);
  return isLoopbackIp(bound);
}

function tokenFileName(): string {
  const suffix = randomBytes(6).toString("hex");
  return `${TOKEN_DIR_PREFIX}${process.pid}-${suffix}.txt`;
}

/**
 * Default token-file directory (audit fingerprint
 * `token-file-0600-mode-windows-unenforced-tmpdir-acl`): a profile-contained
 * path so the token file's secrecy is not delegated to the shared OS temp
 * dir's ambient ACL. Pure resolution — nothing is created here.
 */
export function defaultTokenDir(): string {
  return join(homedir(), DEFAULT_TOKEN_DIR_NAME);
}

/**
 * Structural (secret-free) startup note for the resolved token directory.
 * Fail-soft profile sanity only: no ACL is read; Windows secrecy rests on the
 * per-user profile boundary, and an injected directory is the caller's choice.
 */
function describeTokenDir(tokenDir: string, overridden: boolean): string {
  if (overridden) {
    return `token dir: ${tokenDir} (caller-provided override; ACL posture is the caller's)`;
  }
  const home = resolve(homedir());
  const candidate = resolve(tokenDir);
  const contained = candidate === home || candidate.startsWith(`${home}${sep}`);
  return contained
    ? `token dir: ${tokenDir} (inside the user profile)`
    : `token dir: ${tokenDir} (WARNING: outside the user profile)`;
}

/**
 * Resolve the built UI directory relative to THIS module, never the current
 * working directory, so `npx`/global installs and `node dist-server/server.mjs`
 * boot from any cwd.
 *
 * Candidate order (first existing wins, otherwise the first candidate):
 * - `../dist-ui`   — installed package (`<pkg>/dist-server` bundle → `<pkg>/dist-ui`);
 * - `../../dist-ui` — source run (`src/server/index.ts` → repo `dist-ui`);
 * - `../../dist/ui` — legacy source layout (repo `dist/ui`).
 *
 * `moduleDir` is injectable for tests; it defaults to the directory of this
 * module, derived from `import.meta.url` (source in dev, `dist-server` in the
 * bundle).
 */
export function resolveUiDir(moduleDir: string = dirname(fileURLToPath(import.meta.url))): string {
  const primary = resolve(moduleDir, "..", "dist-ui");
  const candidates = [
    primary,
    resolve(moduleDir, "..", "..", "dist-ui"),
    resolve(moduleDir, "..", "..", "dist", "ui"),
  ];
  for (const candidate of candidates) {
    if (existsSync(candidate)) return candidate;
  }
  return primary;
}

function listen(server: Server, port: number, host: string): Promise<void> {
  return new Promise<void>((resolveListen, rejectListen) => {
    const onError = (error: Error): void => rejectListen(error);
    server.once("error", onError);
    server.listen(port, host, () => {
      server.removeListener("error", onError);
      resolveListen();
    });
  });
}

function closeListener(server: Server): Promise<void> {
  return new Promise<void>((resolveClose) => {
    server.close(() => resolveClose());
    // Release idle keep-alive sockets so shutdown never hangs.
    server.closeAllConnections();
  });
}

function formatHostForUrl(host: string): string {
  return host.includes(":") ? `[${host}]` : host;
}

/**
 * Decide whether this module is the process entry point.
 *
 * `argv[1]` and `import.meta.url` normally match exactly (direct `node
 * src/server/index.ts`, `node dist-server/server.mjs`, Windows `.cmd` shims).
 * POSIX package `.bin` entries are symlinks though: `npx`/global installs keep
 * the link path in `argv[1]` while the ESM loader resolves this module to its
 * realpath, so the exact compare misses and the server would silently no-op.
 * The realpath leg closes that case; it fails closed (`false`) on any error,
 * including a nonexistent `invokedPath`.
 */
export function isMainModuleEntry(invokedPath: string | undefined, moduleUrl: string): boolean {
  if (invokedPath === undefined || invokedPath.length === 0) return false;
  if (pathToFileURL(invokedPath).href === moduleUrl) return true;
  try {
    return pathToFileURL(realpathSync(invokedPath)).href === moduleUrl;
  } catch {
    return false;
  }
}

async function runMain(): Promise<void> {
  let running: RunningServer;
  try {
    running = await startServer({
      host: process.env.HOST,
      port: parsePort(process.env.PORT),
    });
  } catch (error) {
    console.error(`fatal: ${structuralMessage(error)}`);
    process.exitCode = 1;
    return;
  }

  let shuttingDown = false;
  const shutdown = (signal: string): void => {
    if (shuttingDown) return;
    shuttingDown = true;
    console.log(`received ${signal}; shutting down`);
    void running.close().finally(() => process.exit(0));
  };

  process.once("SIGINT", () => shutdown("SIGINT"));
  process.once("SIGTERM", () => shutdown("SIGTERM"));
  process.once("exit", () => {
    try {
      unlinkSync(running.tokenFilePath);
    } catch {
      // Already removed by close(); nothing to do.
    }
  });
}

/** Structural message only: no storage contents ever reach a log line (DR-2). */
function structuralMessage(error: unknown): string {
  if (error instanceof Error && error.message.length > 0) return error.message;
  return "unknown startup error";
}

if (isMainModuleEntry(process.argv[1], import.meta.url)) {
  void runMain();
}
