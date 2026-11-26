/**
 * HTTP routing for the local dashboard server.
 *
 * Every outbound body is produced by `src/core` (DR-3): the API only ever reads
 * an `ExportPayload` built by `buildViewData`, so raw titles, usernames and
 * message bodies cannot reach a response. Static serving reads `dist/ui` (or a
 * configured UI directory) and never `src/web` source (module boundary).
 *
 * Authentication model (DR-6):
 * - `GET /login` serves the static login shell without a cookie.
 * - The static shell (`GET /` and the hashed `/ui/*` assets) is public so the
 *   SPA can render the login screen before any cookie exists; it carries no
 *   storage content. Every data route still requires the cookie.
 * - `POST /login` exchanges the token-file contents for a signed session cookie;
 *   JSON `{ token }` and `application/x-www-form-urlencoded` are both accepted so
 *   the pre-UI fallback page works without scripts.
 * - Every other route (API and SPA fallback) requires the cookie and returns
 *   `401 { "error": "unauthorized" }` otherwise. Auth is checked before routing,
 *   so an unauthenticated probe cannot discover which API paths exist.
 */

import { createHash, createHmac, timingSafeEqual } from "node:crypto";
import { createReadStream } from "node:fs";
import { stat } from "node:fs/promises";
import type { IncomingMessage, ServerResponse } from "node:http";
import { extname, join, resolve, sep } from "node:path";

import {
  buildViewData,
  computeSessionMetrics,
  exportHtml,
  exportJson,
  exportMarkdown,
} from "../core/index.ts";
import type { ExportPayload, NormalizedScan } from "../core/index.ts";

/** Cookie name exchanged by `POST /login`. */
export const SESSION_COOKIE_NAME = "session";

const SESSION_COOKIE_VALUE = "authenticated";
const SESSION_COOKIE_MAX_AGE_SECONDS = 86_400;
const MAX_BODY_BYTES = 1024 * 1024;
const DEFAULT_PAGE_SIZE = 50;
const MAX_PAGE_SIZE = 500;
const UI_MOUNT = "/ui/";

/** Runtime dependencies of the request handler. */
export interface RouteContext {
  /** Current token-file contents; compared in constant time at login. */
  token: string;
  /** Precomputed `signSessionToken(token)` cookie value. */
  sessionSignature: string;
  /** Built UI directory (`dist/ui`); may not exist yet. */
  uiDir: string;
  /** One in-process normalized scan; never re-scanned per request. */
  normalized: NormalizedScan;
}

/**
 * Sign the session cookie value: HMAC-SHA256 with the one-time token as key over
 * the constant `authenticated`. A tampered cookie fails verification.
 */
export function signSessionToken(token: string): string {
  return createHmac("sha256", token).update(SESSION_COOKIE_VALUE, "utf8").digest("hex");
}

/** Build the Node request listener for a started server. */
export function createRequestHandler(
  context: RouteContext,
): (request: IncomingMessage, response: ServerResponse) => void {
  return (request, response) => {
    handleRequest(context, request, response).catch(() => {
      if (response.headersSent) {
        response.destroy();
        return;
      }
      sendJson(response, 500, { error: "internal_error" });
    });
  };
}

async function handleRequest(
  context: RouteContext,
  request: IncomingMessage,
  response: ServerResponse,
): Promise<void> {
  const method = request.method ?? "GET";
  const url = new URL(request.url ?? "/", "http://localhost");
  const pathname = safeDecodePath(url.pathname);
  if (pathname === null) {
    sendJson(response, 400, { error: "bad_request" });
    return;
  }

  if (pathname === "/login") {
    if (method === "GET") {
      await serveLoginShell(context, response);
      return;
    }
    if (method === "POST") {
      await handleLogin(context, request, response);
      return;
    }
    sendMethodNotAllowed(response);
    return;
  }

  // DR-6: the static shell (index.html + hashed assets) must load before the
  // session cookie exists; it carries no storage content. This is what makes
  // the printed ready-login URL (`/?token=...`) and the SPA login screen
  // reachable at all. Every data route below stays behind the cookie gate.
  const staticShell = method === "GET" && (pathname === "/" || pathname.startsWith(UI_MOUNT));

  if (!staticShell && !isAuthenticated(context, request)) {
    sendJson(response, 401, { error: "unauthorized" });
    return;
  }

  if (pathname.startsWith("/api/")) {
    await handleApi(context, request, response, pathname, method);
    return;
  }

  if (method !== "GET") {
    sendMethodNotAllowed(response);
    return;
  }
  await serveStatic(context, pathname, response);
}

async function handleLogin(
  context: RouteContext,
  request: IncomingMessage,
  response: ServerResponse,
): Promise<void> {
  const contentType = String(request.headers["content-type"] ?? "").toLowerCase();
  const formEncoded = contentType.includes("application/x-www-form-urlencoded");

  let rawBody: string;
  try {
    rawBody = await readBody(request, MAX_BODY_BYTES);
  } catch (error) {
    sendBodyError(response, error);
    return;
  }

  let provided: unknown;
  if (formEncoded) {
    provided = new URLSearchParams(rawBody).get("token");
  } else {
    let parsed: unknown;
    try {
      parsed = JSON.parse(rawBody);
    } catch {
      sendJson(response, 400, { error: "invalid_json" });
      return;
    }
    provided =
      typeof parsed === "object" && parsed !== null
        ? (parsed as { token?: unknown }).token
        : undefined;
  }

  if (typeof provided !== "string" || !constantTimeEquals(provided, context.token)) {
    sendJson(response, 401, { error: "unauthorized" });
    return;
  }

  const cookie = serializeSessionCookie(context.sessionSignature);
  if (formEncoded) {
    response.writeHead(303, {
      "Set-Cookie": cookie,
      Location: "/",
      "Cache-Control": "no-store",
    });
    response.end();
    return;
  }
  sendJson(response, 200, { ok: true }, { "Set-Cookie": cookie });
}

async function handleApi(
  context: RouteContext,
  request: IncomingMessage,
  response: ServerResponse,
  pathname: string,
  method: string,
): Promise<void> {
  if (pathname === "/api/health") {
    if (method !== "GET") {
      sendMethodNotAllowed(response);
      return;
    }
    const sessions = buildViewData(context.normalized).sessions.length;
    sendJson(response, 200, { ok: true, sessions });
    return;
  }

  if (pathname === "/api/sessions") {
    if (method !== "GET") {
      sendMethodNotAllowed(response);
      return;
    }
    handleSessionsList(context, request, response);
    return;
  }

  const detail = /^\/api\/sessions\/([^/]+)$/.exec(pathname);
  if (detail !== null) {
    if (method !== "GET") {
      sendMethodNotAllowed(response);
      return;
    }
    handleSessionDetail(context, detail[1] ?? "", response);
    return;
  }

  if (pathname === "/api/metrics") {
    if (method !== "GET") {
      sendMethodNotAllowed(response);
      return;
    }
    sendJson(response, 200, buildViewData(context.normalized).metrics);
    return;
  }

  if (pathname === "/api/export") {
    if (method !== "POST") {
      sendMethodNotAllowed(response);
      return;
    }
    await handleExport(context, request, response);
    return;
  }

  sendJson(response, 404, { error: "not_found" });
}

function handleSessionsList(
  context: RouteContext,
  request: IncomingMessage,
  response: ServerResponse,
): void {
  const url = new URL(request.url ?? "/", "http://localhost");
  const page = clampInteger(url.searchParams.get("page"), 1, 1, Number.MAX_SAFE_INTEGER);
  const pageSize = clampInteger(url.searchParams.get("pageSize"), DEFAULT_PAGE_SIZE, 1, MAX_PAGE_SIZE);
  const sessions = buildViewData(context.normalized).sessions;
  const start = (page - 1) * pageSize;
  sendJson(response, 200, {
    sessions: sessions.slice(start, start + pageSize),
    total: sessions.length,
    page,
    pageSize,
  });
}

function handleSessionDetail(
  context: RouteContext,
  sessionId: string,
  response: ServerResponse,
): void {
  const payload = buildViewData(context.normalized);
  const session = payload.sessions.find((candidate) => candidate.id === sessionId);
  if (session === undefined) {
    sendJson(response, 404, { error: "not_found" });
    return;
  }

  const normalizedSession = context.normalized.sessions.find(
    (candidate) => candidate.id === sessionId,
  );
  const requests = payload.requests.filter((candidate) => candidate.sessionId === sessionId);
  const metrics =
    normalizedSession === undefined
      ? null
      : computeSessionMetrics(normalizedSession, context.normalized.requests);

  sendJson(response, 200, { session, requests, metrics });
}

async function handleExport(
  context: RouteContext,
  request: IncomingMessage,
  response: ServerResponse,
): Promise<void> {
  let rawBody: string;
  try {
    rawBody = await readBody(request, MAX_BODY_BYTES);
  } catch (error) {
    sendBodyError(response, error);
    return;
  }

  let parsed: unknown;
  try {
    parsed = JSON.parse(rawBody);
  } catch {
    sendJson(response, 400, { error: "invalid_json" });
    return;
  }

  const record =
    typeof parsed === "object" && parsed !== null ? (parsed as Record<string, unknown>) : {};
  const format = record.format;
  if (format !== "html" && format !== "markdown" && format !== "json") {
    sendJson(response, 400, { error: "invalid_format" });
    return;
  }

  const scope = record.scope === undefined ? "all" : record.scope;
  if (scope !== "all" && scope !== "session") {
    sendJson(response, 400, { error: "invalid_scope" });
    return;
  }

  let payload: ExportPayload;
  if (scope === "session") {
    const sessionId = record.sessionId;
    if (typeof sessionId !== "string" || sessionId.length === 0) {
      sendJson(response, 400, { error: "missing_session_id" });
      return;
    }
    const session = context.normalized.sessions.find((candidate) => candidate.id === sessionId);
    if (session === undefined) {
      sendJson(response, 404, { error: "not_found" });
      return;
    }
    payload = buildViewData({
      ...context.normalized,
      sessions: [session],
      requests: context.normalized.requests.filter((candidate) => candidate.sessionId === sessionId),
    });
  } else {
    payload = buildViewData(context.normalized);
  }

  const body =
    format === "html" ? exportHtml(payload) : format === "markdown" ? exportMarkdown(payload) : exportJson(payload);
  const contentType =
    format === "html"
      ? "text/html; charset=utf-8"
      : format === "markdown"
        ? "text/markdown; charset=utf-8"
        : "application/json; charset=utf-8";
  const extension = format === "html" ? "html" : format === "markdown" ? "md" : "json";

  sendJson(response, 200, {
    filename: `copilot-usage-${payload.generatedAt.slice(0, 10)}.${extension}`,
    contentType,
    body,
  });
}

async function serveLoginShell(context: RouteContext, response: ServerResponse): Promise<void> {
  const indexFile = join(context.uiDir, "index.html");
  if (await isFile(indexFile)) {
    await sendFile(indexFile, response);
    return;
  }
  sendHtml(response, 200, LOGIN_FALLBACK_HTML);
}

async function serveStatic(
  context: RouteContext,
  pathname: string,
  response: ServerResponse,
): Promise<void> {
  const indexFile = join(context.uiDir, "index.html");

  if (pathname === "/") {
    await sendFile(indexFile, response);
    return;
  }

  if (pathname.startsWith(UI_MOUNT)) {
    const candidate = resolveInside(context.uiDir, pathname.slice(UI_MOUNT.length));
    if (candidate !== null && (await isFile(candidate))) {
      await sendFile(candidate, response);
      return;
    }
    await sendFile(indexFile, response);
    return;
  }

  // SPA fallback: every non-API GET is the client-rendered shell.
  await sendFile(indexFile, response);
}

function resolveInside(root: string, relativePath: string): string | null {
  if (relativePath.length === 0 || relativePath.includes("\0")) return null;
  const rootDir = resolve(root);
  const candidate = resolve(rootDir, relativePath);
  if (candidate !== rootDir && !candidate.startsWith(rootDir + sep)) return null;
  return candidate;
}

async function isFile(filePath: string): Promise<boolean> {
  try {
    return (await stat(filePath)).isFile();
  } catch {
    return false;
  }
}

async function sendFile(filePath: string, response: ServerResponse): Promise<void> {
  const info = await stat(filePath).catch(() => null);
  if (info === null || !info.isFile()) {
    sendJson(response, 404, { error: "not_found" });
    return;
  }

  response.writeHead(200, {
    "Content-Type": contentTypeFor(filePath),
    "Content-Length": String(info.size),
    "Cache-Control": cacheControlFor(filePath),
    "X-Content-Type-Options": "nosniff",
  });

  await new Promise<void>((resolveStream) => {
    const stream = createReadStream(filePath);
    stream.on("error", () => {
      response.destroy();
      resolveStream();
    });
    stream.on("close", () => resolveStream());
    stream.pipe(response);
  });
}

function contentTypeFor(filePath: string): string {
  switch (extname(filePath).toLowerCase()) {
    case ".html":
      return "text/html; charset=utf-8";
    case ".js":
    case ".mjs":
      return "text/javascript; charset=utf-8";
    case ".css":
      return "text/css; charset=utf-8";
    case ".json":
      return "application/json; charset=utf-8";
    case ".svg":
      return "image/svg+xml";
    case ".png":
      return "image/png";
    case ".jpg":
    case ".jpeg":
      return "image/jpeg";
    case ".webp":
      return "image/webp";
    case ".ico":
      return "image/x-icon";
    case ".woff":
      return "font/woff";
    case ".woff2":
      return "font/woff2";
    default:
      return "application/octet-stream";
  }
}

function cacheControlFor(filePath: string): string {
  return filePath.endsWith("index.html") ? "no-store" : "public, max-age=3600";
}

function sendMethodNotAllowed(response: ServerResponse): void {
  sendJson(response, 405, { error: "method_not_allowed" });
}

function sendHtml(response: ServerResponse, status: number, body: string): void {
  response.writeHead(status, {
    "Content-Type": "text/html; charset=utf-8",
    "Content-Length": String(Buffer.byteLength(body)),
    "Cache-Control": "no-store",
    "X-Content-Type-Options": "nosniff",
  });
  response.end(body);
}

function sendJson(
  response: ServerResponse,
  status: number,
  payload: unknown,
  extraHeaders: Record<string, string> = {},
): void {
  if (response.headersSent) {
    response.end();
    return;
  }
  const body = `${JSON.stringify(payload)}\n`;
  response.writeHead(status, {
    "Content-Type": "application/json; charset=utf-8",
    "Content-Length": String(Buffer.byteLength(body)),
    "Cache-Control": "no-store",
    "X-Content-Type-Options": "nosniff",
    ...extraHeaders,
  });
  response.end(body);
}

function sendBodyError(response: ServerResponse, error: unknown): void {
  if (error instanceof HttpError) {
    sendJson(response, error.status, { error: error.code });
    return;
  }
  sendJson(response, 400, { error: "bad_request" });
}

/** Bounded request-body reader; over-limit bodies yield 413 (never buffered). */
function readBody(request: IncomingMessage, limit: number): Promise<string> {
  return new Promise((resolveBody, rejectBody) => {
    const declared = Number(request.headers["content-length"]);
    if (Number.isFinite(declared) && declared > limit) {
      request.resume();
      rejectBody(new HttpError(413, "payload_too_large"));
      return;
    }

    const chunks: Buffer[] = [];
    let total = 0;
    let tooLarge = false;

    request.on("data", (chunk: Buffer) => {
      if (tooLarge) return;
      total += chunk.length;
      if (total > limit) {
        tooLarge = true;
        chunks.length = 0;
        return;
      }
      chunks.push(chunk);
    });
    request.on("end", () => {
      if (tooLarge) {
        rejectBody(new HttpError(413, "payload_too_large"));
        return;
      }
      resolveBody(Buffer.concat(chunks).toString("utf8"));
    });
    request.on("error", () => rejectBody(new HttpError(400, "request_error")));
  });
}

class HttpError extends Error {
  readonly status: number;
  readonly code: string;

  constructor(status: number, code: string) {
    super(code);
    this.status = status;
    this.code = code;
  }
}

function isAuthenticated(context: RouteContext, request: IncomingMessage): boolean {
  const provided = readCookie(request.headers.cookie, SESSION_COOKIE_NAME);
  if (provided === null) return false;
  return constantTimeEquals(provided, context.sessionSignature);
}

function readCookie(header: string | undefined, name: string): string | null {
  if (header === undefined) return null;
  for (const part of header.split(";")) {
    const trimmed = part.trim();
    const separator = trimmed.indexOf("=");
    if (separator <= 0) continue;
    if (trimmed.slice(0, separator) === name) return trimmed.slice(separator + 1);
  }
  return null;
}

function serializeSessionCookie(signature: string): string {
  return [
    `${SESSION_COOKIE_NAME}=${signature}`,
    "HttpOnly",
    "SameSite=Strict",
    "Path=/",
    `Max-Age=${SESSION_COOKIE_MAX_AGE_SECONDS}`,
  ].join("; ");
}

/** SHA-256 digests equalise length before `timingSafeEqual` (DR-6). */
function constantTimeEquals(left: string, right: string): boolean {
  const leftDigest = createHash("sha256").update(left, "utf8").digest();
  const rightDigest = createHash("sha256").update(right, "utf8").digest();
  return timingSafeEqual(leftDigest, rightDigest);
}

function clampInteger(value: string | null, fallback: number, min: number, max: number): number {
  if (value === null || value.trim() === "") return fallback;
  const parsed = Number(value);
  if (!Number.isFinite(parsed)) return fallback;
  return Math.min(Math.max(Math.trunc(parsed), min), max);
}

function safeDecodePath(pathname: string): string | null {
  try {
    return decodeURIComponent(pathname);
  } catch {
    return null;
  }
}

/**
 * Script-free login page served when no built UI exists yet (Phase 4). It posts
 * the token as form data, which `POST /login` accepts alongside JSON.
 */
const LOGIN_FALLBACK_HTML = [
  "<!doctype html>",
  '<html lang="en">',
  "<head>",
  '<meta charset="utf-8">',
  '<meta name="viewport" content="width=device-width, initial-scale=1">',
  '<meta name="color-scheme" content="dark">',
  "<title>Sign in - VS Code Copilot observability</title>",
  "<style>",
  ":root { color-scheme: dark; }",
  "body { margin: 0; min-height: 100vh; display: grid; place-items: center; background: #0f1115; color: #e8eaf0; font-family: system-ui, -apple-system, 'Segoe UI', sans-serif; }",
  "main { width: min(420px, 90vw); background: #171a21; border: 1px solid #2a3040; border-radius: 12px; padding: 28px; }",
  "h1 { font-size: 1.25rem; margin: 0 0 12px; }",
  "p { color: #9aa3b2; line-height: 1.5; margin: 0 0 20px; }",
  "label { display: block; font-size: 0.9rem; margin: 0 0 6px; }",
  "input { width: 100%; box-sizing: border-box; padding: 10px 12px; border-radius: 8px; border: 1px solid #2a3040; background: #0f1115; color: inherit; }",
  "button { margin-top: 16px; width: 100%; padding: 10px 12px; border-radius: 8px; border: 0; background: #7aa2f7; color: #0f1115; font-weight: 600; cursor: pointer; }",
  "</style>",
  "</head>",
  "<body>",
  "<main>",
  "<h1>Sign in</h1>",
  "<p>Open the token file printed at server startup and paste its contents below.</p>",
  '<form method="post" action="/login">',
  '<label for="token">Access token</label>',
  '<input id="token" name="token" type="password" autocomplete="off" required>',
  '<button type="submit">Sign in</button>',
  "</form>",
  "</main>",
  "</body>",
  "</html>",
  "",
].join("\n");
