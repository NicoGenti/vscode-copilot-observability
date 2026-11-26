/**
 * Local dashboard server entry point.
 *
 * Startup sequence (DR-5, DR-6):
 * 1. Resolve and validate the listen address: only loopback is accepted, any
 *    other value (including `0.0.0.0`, `::` and public hostnames) is a fatal
 *    startup error.
 * 2. Scan VS Code storage read-only and normalize it once, in process, BEFORE
 *    listening. Scan failures abort startup with a structural message only.
 * 3. Mint a 256-bit random token, write it to an OS temporary token file, print
 *    that path plus the URL (never the token itself).
 * 4. Bind loopback and serve the authenticated API and the built UI.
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
import { existsSync, unlinkSync } from "node:fs";
import { unlink, writeFile } from "node:fs/promises";
import { createServer } from "node:http";
import type { Server } from "node:http";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { pathToFileURL } from "node:url";

import { runScan } from "../core/index.ts";
import { createRequestHandler, signSessionToken } from "./routes.ts";

/** Loopback bind default (DR-5). */
export const DEFAULT_HOST = "127.0.0.1";
/** Default local port. */
export const DEFAULT_PORT = 4173;

const TOKEN_BYTES = 32;
const TOKEN_DIR_PREFIX = "vscode-copilot-observability-token-";
const LOOPBACK_HOSTNAMES = new Set(["localhost", "127.0.0.1", "::1"]);
const IPV4_LOOPBACK = /^127\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})$/;

/** Options accepted by {@link startServer}; every field is optional. */
export interface ServerOptions {
  /** Loopback bind host; defaults to `HOST` then `127.0.0.1`. */
  host?: string;
  /** TCP port; defaults to `PORT` then `4173`. `0` picks an ephemeral port. */
  port?: number;
  /** Scan root override; defaults to `VSC_OBSERVABILITY_ROOT` then `%APPDATA%/Code/User`. */
  root?: string;
  /** Built UI directory; defaults to `dist/ui` (falling back to `dist-ui`). */
  uiDir?: string;
  /** Token-file directory; defaults to the OS temporary directory. */
  tokenDir?: string;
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
 * Accept exactly the loopback forms allowed by DR-5: IPv4 `127.x.x.x`, IPv6
 * `::1`, or the hostnames `localhost`/`127.0.0.1`/`::1`. No DNS lookup is made
 * (that would be outbound), so a public hostname is always rejected.
 */
export function assertLoopbackHost(host: string): string {
  const value = host.trim().toLowerCase();
  if (LOOPBACK_HOSTNAMES.has(value)) return value;
  if (isIpv4Loopback(value)) return value;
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
 * Start the server: validate bind, scan once, mint the token file, then listen.
 * Rejects (and cleans the token file) on any startup failure.
 */
export async function startServer(options: ServerOptions = {}): Promise<RunningServer> {
  const host = assertLoopbackHost(options.host ?? process.env.HOST ?? DEFAULT_HOST);
  const port = options.port ?? parsePort(process.env.PORT);
  const uiDir = options.uiDir ?? resolveUiDir();
  const log = options.log ?? ((line: string) => console.log(line));

  // Scan first: a broken storage root fails startup before any port is bound.
  const scanRoot = options.root ?? process.env.VSC_OBSERVABILITY_ROOT;
  const normalized = await runScan(
    scanRoot === undefined || scanRoot.length === 0 ? {} : { root: scanRoot },
  );

  const token = randomBytes(TOKEN_BYTES).toString("hex");
  const tokenFilePath = join(options.tokenDir ?? tmpdir(), tokenFileName());

  try {
    // Best-effort permission restriction; Windows ignores POSIX mode bits.
    await writeFile(tokenFilePath, `${token}\n`, { encoding: "utf8", mode: 0o600 });
  } catch {
    throw new Error("could not write the token file in the OS temporary directory");
  }

  const server = createServer(
    createRequestHandler({
      token,
      sessionSignature: signSessionToken(token),
      uiDir,
      normalized,
    }),
  );

  try {
    await listen(server, port, host);
  } catch (error) {
    await unlink(tokenFilePath).catch(() => undefined);
    throw error;
  }

  const address = server.address();
  const boundPort = typeof address === "object" && address !== null ? address.port : port;
  const url = `http://${formatHostForUrl(host)}:${boundPort}`;

  log(`vscode-copilot-observability listening at ${url}`);
  log(`token file: ${tokenFilePath}`);
  log("one-time token: open the token file and paste its contents on the login page");

  let closed = false;
  const close = async (): Promise<void> => {
    if (closed) return;
    closed = true;
    await new Promise<void>((resolveClose) => {
      server.close(() => resolveClose());
      // Release idle keep-alive sockets so shutdown never hangs.
      server.closeAllConnections();
    });
    await unlink(tokenFilePath).catch(() => undefined);
  };

  return { server, token, tokenFilePath, host, port: boundPort, url, close };
}

function isIpv4Loopback(host: string): boolean {
  const match = IPV4_LOOPBACK.exec(host);
  if (match === null) return false;
  return match.slice(1).every((octet) => Number(octet) <= 255);
}

function tokenFileName(): string {
  const suffix = randomBytes(6).toString("hex");
  return `${TOKEN_DIR_PREFIX}${process.pid}-${suffix}.txt`;
}

function resolveUiDir(): string {
  const primary = resolve(process.cwd(), "dist", "ui");
  if (existsSync(primary)) return primary;
  const legacy = resolve(process.cwd(), "dist-ui");
  if (existsSync(legacy)) return legacy;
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

function formatHostForUrl(host: string): string {
  return host.includes(":") ? `[${host}]` : host;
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

const invokedPath = process.argv[1];
if (invokedPath !== undefined && import.meta.url === pathToFileURL(invokedPath).href) {
  void runMain();
}
