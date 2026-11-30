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
  buildReviewPrompt,
  buildSessionDigest,
  buildViewData,
  computeSessionMetrics,
  DEFAULT_GUARDRAILS,
  evaluateGuardrails,
  evaluateRecommendations,
  exportHtml,
  exportJson,
  exportMarkdown,
  foldProjectPath,
  NO_PROJECT_KEY,
  runScan,
  STORE_KEYS,
  STORE_LABELS,
} from "../core/index.ts";
import type {
  ExportPayload,
  GuardrailRow,
  GuardrailThresholds,
  MetricsFilter,
  NormalizedScan,
  RedactedSession,
  StoreKey,
} from "../core/index.ts";

/** Cookie name exchanged by `POST /login`. */
export const SESSION_COOKIE_NAME = "session";

const SESSION_COOKIE_VALUE = "authenticated";
const SESSION_COOKIE_MAX_AGE_SECONDS = 86_400;
const MAX_BODY_BYTES = 1024 * 1024;
const DEFAULT_PAGE_SIZE = 50;
const MAX_PAGE_SIZE = 500;
const UI_MOUNT = "/ui/";
const DAY_MS = 86_400_000;

/** Runtime dependencies of the request handler. */
export interface RouteContext {
  /** Current token-file contents; compared in constant time at login. */
  token: string;
  /** Precomputed `signSessionToken(token)` cookie value. */
  sessionSignature: string;
  /** Built UI directory (`dist/ui`); may not exist yet. */
  uiDir: string;
  /**
   * One in-process normalized scan. `POST /api/rescan` replaces this object
   * atomically with a freshly scanned snapshot; requests never trigger a scan
   * of their own.
   */
  normalized: NormalizedScan;
  /** Scan-root override used by the boot scan and every rescan. */
  scanRoot?: string;
  /**
   * Rescan serialization flag (single-threaded event loop): `true` while a scan
   * is in flight, so a concurrent submission is rejected with 409 instead of
   * queueing an unbounded number of full scans.
   */
  rescanInFlight?: boolean;
}

/** Sort keys accepted by `GET /api/sessions` (`?sort=`). */
const SESSION_SORT_KEYS = [
  "lastActivityAt",
  "createdAt",
  "requestCount",
  "title",
  "tokens",
  "model",
] as const;
type SessionSort = (typeof SESSION_SORT_KEYS)[number];
type SortDirection = "asc" | "desc";

/**
 * Shared project-group key (card 002 H3): case-folded for grouping/filtering
 * ONLY, with trailing `\`/`/` stripped. The display path stays the first-seen
 * spelling of a group, and a stored `projectPath` is never mutated. Delegates
 * to core's canonical {@link foldProjectPath} (card 003 F1), so `/api/groups`
 * keys, the `?project=` comparison and the core metrics filter share one fold.
 */
export function projectGroupKey(projectPath: string): string {
  return foldProjectPath(projectPath);
}

/**
 * Accepted ISO-8601 bound shapes for `/api/metrics?from=&to=`: a UTC date, or a
 * date with a time and an optional `Z`/numeric offset. Anything else (including
 * `Date.parse` leniency such as `2024`, `Mar 5 2024`, or a rolled-over calendar
 * date like `2024-02-30`) is rejected.
 */
const ISO_BOUND_PATTERN =
  /^(\d{4})-(\d{2})-(\d{2})(?:T(\d{2}):(\d{2})(?::(\d{2})(?:\.(\d{1,3}))?)?(Z|[+-]\d{2}:\d{2})?)?$/;

/** Parsed `/api/metrics` filter, or the structural error code to return. */
type MetricsFilterResult =
  | { ok: true; filter: MetricsFilter }
  | { ok: false; error: "invalid_from" | "invalid_to" | "invalid_from_to" };

/**
 * Parse `from`, `to` and repeated `project=` for `/api/metrics`.
 *
 * - `from`/`to` are inclusive. A pure UTC date means the whole UTC day: `from`
 *   is its 00:00:00.000 and `to` its 23:59:59.999. A date-time keeps its exact
 *   instant (a missing offset is read as UTC).
 * - Repeated `project=` values are collected into a case-folded set; empty
 *   entries are ignored (DR-11) and an empty result means no project filter.
 */
function parseMetricsFilter(params: URLSearchParams): MetricsFilterResult {
  let fromMs: number | undefined;
  let toMs: number | undefined;

  const fromRaw = params.get("from");
  if (fromRaw !== null) {
    const parsed = parseIsoBound(fromRaw, "start");
    if (parsed === null) return { ok: false, error: "invalid_from" };
    fromMs = parsed;
  }

  const toRaw = params.get("to");
  if (toRaw !== null) {
    const parsed = parseIsoBound(toRaw, "end");
    if (parsed === null) return { ok: false, error: "invalid_to" };
    toMs = parsed;
  }

  if (fromMs !== undefined && toMs !== undefined && fromMs > toMs) {
    return { ok: false, error: "invalid_from_to" };
  }

  return { ok: true, filter: { fromMs, toMs, projectKeys: parseProjectKeys(params) } };
}

/**
 * Parse a single inclusive bound. `edge` decides whether a pure date resolves to
 * the start or the end of its UTC day; an explicit time always keeps its
 * instant. Calendar ranges are checked explicitly so invalid days never roll
 * over silently.
 */
function parseIsoBound(raw: string, edge: "start" | "end"): number | null {
  const match = ISO_BOUND_PATTERN.exec(raw);
  if (match === null) return null;

  const year = Number(match[1]);
  const month = Number(match[2]);
  const day = Number(match[3]);
  if (month < 1 || month > 12) return null;
  if (day < 1 || day > daysInUtcMonth(year, month)) return null;

  const hourText = match[4];
  if (hourText === undefined) {
    const startOfDay = Date.parse(raw);
    if (!Number.isFinite(startOfDay)) return null;
    return edge === "start" ? startOfDay : startOfDay + DAY_MS - 1;
  }

  const hour = Number(hourText);
  const minute = Number(match[5]);
  const second = match[6] === undefined ? 0 : Number(match[6]);
  if (hour > 23 || minute > 59 || second > 59) return null;

  const zone = match[8];
  if (zone !== undefined && zone !== "Z") {
    const offsetHours = Number(zone.slice(1, 3));
    const offsetMinutes = Number(zone.slice(4, 6));
    // ISO 8601 caps numeric UTC offsets at ±14:00 (card 003 F13).
    if (offsetHours > 14 || offsetMinutes > 59) return null;
    if (offsetHours === 14 && offsetMinutes > 0) return null;
  }

  // A time without an explicit offset is UTC by contract (not host-local).
  const normalized = zone === undefined ? `${raw}Z` : raw;
  const parsed = Date.parse(normalized);
  return Number.isFinite(parsed) ? parsed : null;
}

function daysInUtcMonth(year: number, month: number): number {
  if (month === 2) {
    const leap = (year % 4 === 0 && year % 100 !== 0) || year % 400 === 0;
    return leap ? 29 : 28;
  }
  const days = [31, 0, 31, 30, 31, 30, 31, 31, 30, 31, 30, 31];
  return days[month - 1] ?? 0;
}

/**
 * Repeated `project=` -> case-folded group keys. Values are never split on
 * commas: a Windows path may legitimately contain one, so repeated params are
 * the only union syntax. Empty entries are ignored (DR-11). `(no project)` is
 * preserved verbatim so core can match sessions with no resolved folder.
 */
function parseProjectKeys(params: URLSearchParams): Set<string> | undefined {
  const values = params.getAll("project");
  if (values.length === 0) return undefined;

  const keys = new Set<string>();
  for (const value of values) {
    const trimmed = value.trim();
    if (trimmed.length === 0) continue;
    keys.add(trimmed === NO_PROJECT_KEY ? NO_PROJECT_KEY : projectGroupKey(trimmed));
  }
  return keys.size === 0 ? undefined : keys;
}

/**
 * `store=` single-store scope (card 004 Phase 1).
 *
 * Repeated occurrences are tolerated but the FIRST value wins (tested), so a
 * hand-edited URL cannot combine stores into an implicit union. An absent,
 * empty or whitespace-only value means "no store filter"; an unknown value is
 * NOT rejected — core's F5 leniency returns empty data with no error.
 */
function parseStoreParam(params: URLSearchParams): string | undefined {
  const first = params.getAll("store")[0];
  if (first === undefined) return undefined;
  const trimmed = first.trim();
  return trimmed.length === 0 ? undefined : trimmed;
}

/** One discovered origin store (`sessionCount > 0`) on `GET /api/stores`. */
interface StoreSummary {
  key: StoreKey;
  label: string;
  sessionCount: number;
}

/** Guardrail budget query parameters (`?gr.<budget>=`). */
const GUARDRAIL_BUDGETS = ["tokensTotal", "elapsedMinutes", "requestCount", "waitP90"] as const;

/** One project group returned by `GET /api/groups`. */
interface GroupSummary {
  key: string;
  projectPath: string | null;
  sessionCount: number;
  firstActivityAt: number | null;
  lastActivityAt: number | null;
  sessionIds: string[];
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

  if (pathname === "/api/stores") {
    if (method !== "GET") {
      sendMethodNotAllowed(response);
      return;
    }
    handleStores(context, response);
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

  if (pathname === "/api/groups") {
    if (method !== "GET") {
      sendMethodNotAllowed(response);
      return;
    }
    handleGroups(context, request, response);
    return;
  }

  if (pathname === "/api/rescan") {
    if (method !== "POST") {
      sendMethodNotAllowed(response);
      return;
    }
    await handleRescan(context, response);
    return;
  }

  const digest = /^\/api\/sessions\/([^/]+)\/digest$/.exec(pathname);
  if (digest !== null) {
    if (method !== "GET") {
      sendMethodNotAllowed(response);
      return;
    }
    handleSessionDigest(context, digest[1] ?? "", request, response);
    return;
  }

  const recommendations = /^\/api\/sessions\/([^/]+)\/recommendations$/.exec(pathname);
  if (recommendations !== null) {
    if (method !== "GET") {
      sendMethodNotAllowed(response);
      return;
    }
    handleSessionRecommendations(context, recommendations[1] ?? "", response);
    return;
  }

  const guardrails = /^\/api\/sessions\/([^/]+)\/guardrails$/.exec(pathname);
  if (guardrails !== null) {
    if (method !== "GET") {
      sendMethodNotAllowed(response);
      return;
    }
    handleSessionGuardrails(context, guardrails[1] ?? "", request, response);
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
    const url = new URL(request.url ?? "/", "http://localhost");
    const parsedFilter = parseMetricsFilter(url.searchParams);
    if (!parsedFilter.ok) {
      // Parameter name + reason only: never echo the supplied value (DR-2).
      sendJson(response, 400, { error: parsedFilter.error });
      return;
    }
    // The scan-diagnostic summary rides the existing metrics route (DR-6: no
    // new public surface); it is redacted by `buildViewData` already. The filter
    // narrows only which normalized records are aggregated (DR-3: same gate).
    // Store scope composes as the first narrowing step before time/project.
    const payload = buildViewData(context.normalized, {
      metricsFilter: parsedFilter.filter,
      storeFilter: parseStoreParam(url.searchParams),
    });
    sendJson(response, 200, { ...payload.metrics, scanDiagnostics: payload.scanDiagnostics });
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
  const pageSize = clampInteger(
    url.searchParams.get("pageSize"),
    DEFAULT_PAGE_SIZE,
    1,
    MAX_PAGE_SIZE,
  );

  const sortParam = url.searchParams.get("sort");
  const directionParam = url.searchParams.get("direction");
  let sort: SessionSort = "lastActivityAt";
  let direction: SortDirection = "desc";
  if (sortParam !== null) {
    if (!isSessionSort(sortParam)) {
      sendJson(response, 400, { error: "invalid_sort" });
      return;
    }
    sort = sortParam;
  }
  if (directionParam !== null) {
    if (directionParam !== "asc" && directionParam !== "desc") {
      sendJson(response, 400, { error: "invalid_direction" });
      return;
    }
    direction = directionParam;
  }

  // Store scope is applied inside core (before redaction) and is the FIRST
  // narrowing step; the project filter below then applies on the surviving set,
  // so the documented order is store → project → sort → paginate.
  const store = parseStoreParam(url.searchParams);
  let sessions = buildViewData(context.normalized, { storeFilter: store }).sessions;

  // `project=` selects one group (card 002 Phase 4). The synthetic `(no project)`
  // key selects sessions with no resolved folder. The incoming value is run
  // through the same case-fold as the group key (H3), so a path sent with a
  // different drive-letter case still selects every session of that folder.
  const projectParam = url.searchParams.get("project");
  if (projectParam !== null) {
    if (projectParam === NO_PROJECT_KEY) {
      sessions = sessions.filter((session) => session.projectPath === null);
    } else {
      const wanted = projectGroupKey(projectParam);
      sessions = sessions.filter(
        (session) =>
          session.projectPath !== null && projectGroupKey(session.projectPath) === wanted,
      );
    }
  }

  // v1 compatibility: with neither parameter present the list keeps the
  // normalized order (id-sorted) exactly as before. Sorting is applied to the
  // FULL filtered list before `.slice()` so paging is stable across pages.
  if (sortParam !== null || directionParam !== null) {
    sessions = [...sessions].sort((left, right) => compareSessions(left, right, sort, direction));
  }

  const start = (page - 1) * pageSize;
  sendJson(response, 200, {
    sessions: sessions.slice(start, start + pageSize),
    total: sessions.length,
    page,
    pageSize,
  });
}

function handleGroups(
  context: RouteContext,
  request: IncomingMessage,
  response: ServerResponse,
): void {
  const url = new URL(request.url ?? "/", "http://localhost");
  const store = parseStoreParam(url.searchParams);
  const groups = buildGroups(buildViewData(context.normalized, { storeFilter: store }).sessions);
  sendJson(response, 200, groups);
}

/**
 * `GET /api/stores` (card 004 Phase 1): every DISCOVERED origin store — a
 * canonical key with `sessionCount > 0` — in canonical order with its label and
 * how many sessions of the CURRENT scan belong to it.
 *
 * Counts are unfiltered by store (the endpoint only reports what exists) and
 * untagged sessions are counted under no store, never invented into one. A
 * canonical key with no session is omitted entirely, so a consumer reconciling a
 * persisted scope must tolerate an absent axis. Keys and labels come from the
 * core export, not from strings in this file.
 */
function handleStores(context: RouteContext, response: ServerResponse): void {
  const sessions = buildViewData(context.normalized).sessions;
  const counts = new Map<string, number>();
  for (const session of sessions) {
    if (session.originStore === null) continue;
    counts.set(session.originStore, (counts.get(session.originStore) ?? 0) + 1);
  }

  // Only discovered stores are listed: a canonical key with no session in the
  // current scan is omitted, while the surviving entries keep canonical order.
  const stores: StoreSummary[] = STORE_KEYS.map((key) => ({
    key,
    label: STORE_LABELS[key],
    sessionCount: counts.get(key) ?? 0,
  })).filter((store) => store.sessionCount > 0);
  sendJson(response, 200, { stores });
}

async function handleRescan(context: RouteContext, response: ServerResponse): Promise<void> {
  if (context.rescanInFlight === true) {
    sendJson(response, 409, { error: "rescan_in_progress" });
    return;
  }

  // Single-flight: the flag is set before the first await and cleared in
  // `finally`, so a concurrent POST is rejected with 409 rather than queued.
  context.rescanInFlight = true;
  try {
    const next = await runScan(
      context.scanRoot === undefined || context.scanRoot.length === 0
        ? {}
        : { root: context.scanRoot },
    );
    // Atomic replacement: no await between the scan finishing and this
    // assignment, so every request after it observes the new snapshot whole.
    context.normalized = next;
    const payload = buildViewData(next);
    sendJson(response, 200, {
      ok: true,
      sessions: payload.sessions.length,
      generatedAt: payload.generatedAt,
    });
  } finally {
    context.rescanInFlight = false;
  }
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

  // Child/parent summaries come from the same `buildViewData` payload as the
  // list, so they pass the single redaction gate (DR-3) — no ad-hoc builders.
  const byId = new Map(payload.sessions.map((candidate) => [candidate.id, candidate]));
  const parent = session.parentId === null ? null : (byId.get(session.parentId) ?? null);
  const children: RedactedSession[] = [];
  const unresolvedChildIds: string[] = [];
  for (const childId of session.childIds) {
    const child = byId.get(childId);
    if (child === undefined) unresolvedChildIds.push(childId);
    else children.push(child);
  }

  sendJson(response, 200, {
    session,
    requests,
    metrics,
    parent,
    children,
    unresolvedChildIds,
    unresolvedChildCount: unresolvedChildIds.length,
  });
}

function handleSessionDigest(
  context: RouteContext,
  sessionId: string,
  request: IncomingMessage,
  response: ServerResponse,
): void {
  const payload = buildViewData(context.normalized);
  const session = payload.sessions.find((candidate) => candidate.id === sessionId);
  if (session === undefined) {
    sendJson(response, 404, { error: "not_found" });
    return;
  }

  // Digest/review prompt builders are pure over already-redacted data and never
  // render the session title, so the payload is a pass-through (DR-2, DR-3).
  const digest = buildSessionDigest(session, payload.requests);
  const url = new URL(request.url ?? "/", "http://localhost");
  const wantPrompt = url.searchParams.get("prompt") === "1";
  sendJson(response, 200, {
    sessionId,
    digest,
    prompt: wantPrompt ? buildReviewPrompt(digest) : null,
  });
}

function handleSessionRecommendations(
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

  sendJson(response, 200, {
    sessionId,
    recommendations: evaluateRecommendations(session, payload.requests),
  });
}

function handleSessionGuardrails(
  context: RouteContext,
  sessionId: string,
  request: IncomingMessage,
  response: ServerResponse,
): void {
  const payload = buildViewData(context.normalized);
  const session = payload.sessions.find((candidate) => candidate.id === sessionId);
  if (session === undefined) {
    sendJson(response, 404, { error: "not_found" });
    return;
  }

  const metrics = computeSessionMetrics(session, payload.requests);
  const url = new URL(request.url ?? "/", "http://localhost");
  const budgets = parseGuardrailBudgets(url.searchParams);
  // Core applies the same finite/non-negative fallback; the resolved thresholds
  // are echoed so the UI can show the effective budget it is being judged on.
  const thresholds = resolveGuardrailThresholds(budgets);
  const guardrails: GuardrailRow[] = evaluateGuardrails(metrics, budgets);

  sendJson(response, 200, { sessionId, thresholds, guardrails });
}

function isSessionSort(value: string): value is SessionSort {
  return (SESSION_SORT_KEYS as readonly string[]).includes(value);
}

/**
 * Full-list comparator. Null-valued keys always sort last regardless of
 * direction; ties are broken by `session.id` ascending so paging is
 * deterministic and a page boundary never reorders equal keys.
 */
function compareSessions(
  left: RedactedSession,
  right: RedactedSession,
  sort: SessionSort,
  direction: SortDirection,
): number {
  if (sort === "title" || sort === "model") {
    const leftValue = sort === "title" ? left.title : left.modelIds.join(",");
    const rightValue = sort === "title" ? right.title : right.modelIds.join(",");
    const compared = leftValue.localeCompare(rightValue);
    return compared === 0 ? left.id.localeCompare(right.id) : orient(compared, direction);
  }

  const leftValue = numericSortValue(left, sort);
  const rightValue = numericSortValue(right, sort);
  if (leftValue === null && rightValue === null) return left.id.localeCompare(right.id);
  if (leftValue === null) return 1;
  if (rightValue === null) return -1;
  const compared = leftValue - rightValue;
  return compared === 0 ? left.id.localeCompare(right.id) : orient(compared, direction);
}

function numericSortValue(session: RedactedSession, sort: SessionSort): number | null {
  switch (sort) {
    case "lastActivityAt":
      return session.lastActivityAt;
    case "createdAt":
      return session.createdAt;
    case "requestCount":
      return session.requestCount;
    case "tokens":
      return session.tokenTotal;
    default:
      return null;
  }
}

function orient(value: number, direction: SortDirection): number {
  return direction === "asc" ? value : -value;
}

/**
 * One group per normalized project key; the display path is the first-seen
 * spelling of that key, so differing drive-letter case collapses into one group
 * without rewriting any stored path. Null paths form `(no project)` last.
 */
function buildGroups(sessions: readonly RedactedSession[]): GroupSummary[] {
  const groups = new Map<string, GroupSummary>();
  for (const session of sessions) {
    const key =
      session.projectPath === null ? NO_PROJECT_KEY : projectGroupKey(session.projectPath);
    const existing = groups.get(key);
    if (existing === undefined) {
      groups.set(key, {
        key,
        projectPath: session.projectPath,
        sessionCount: 1,
        firstActivityAt: session.lastActivityAt,
        lastActivityAt: session.lastActivityAt,
        sessionIds: [session.id],
      });
      continue;
    }
    existing.sessionCount += 1;
    existing.sessionIds.push(session.id);
    existing.firstActivityAt = minNullable(existing.firstActivityAt, session.lastActivityAt);
    existing.lastActivityAt = maxNullable(existing.lastActivityAt, session.lastActivityAt);
  }

  const result = [...groups.values()];
  for (const group of result) group.sessionIds.sort((left, right) => left.localeCompare(right));
  result.sort((left, right) => {
    if (left.projectPath === null && right.projectPath === null) {
      return left.key.localeCompare(right.key);
    }
    if (left.projectPath === null) return 1;
    if (right.projectPath === null) return -1;
    return left.projectPath.localeCompare(right.projectPath) || left.key.localeCompare(right.key);
  });
  return result;
}

/**
 * Parse `?gr.<budget>=` defensively. Empty, non-finite and negative values are
 * omitted so core's guardrail fallback supplies the default; `0` is a valid
 * budget and is kept.
 */
function parseGuardrailBudgets(params: URLSearchParams): Partial<GuardrailThresholds> {
  const budgets: Partial<GuardrailThresholds> = {};
  for (const budget of GUARDRAIL_BUDGETS) {
    const raw = params.get(`gr.${budget}`);
    if (raw === null || raw.trim() === "") continue;
    const parsed = Number(raw);
    if (!Number.isFinite(parsed) || parsed < 0) continue;
    budgets[budget] = parsed;
  }
  return budgets;
}

/** Effective budgets: valid query values, otherwise the core defaults. */
function resolveGuardrailThresholds(budgets: Partial<GuardrailThresholds>): GuardrailThresholds {
  return {
    tokensTotal: budgets.tokensTotal ?? DEFAULT_GUARDRAILS.tokensTotal,
    elapsedMinutes: budgets.elapsedMinutes ?? DEFAULT_GUARDRAILS.elapsedMinutes,
    requestCount: budgets.requestCount ?? DEFAULT_GUARDRAILS.requestCount,
    waitP90: budgets.waitP90 ?? DEFAULT_GUARDRAILS.waitP90,
  };
}

function minNullable(left: number | null, right: number | null): number | null {
  if (left === null) return right;
  if (right === null) return left;
  return Math.min(left, right);
}

function maxNullable(left: number | null, right: number | null): number | null {
  if (left === null) return right;
  if (right === null) return left;
  return Math.max(left, right);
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
      requests: context.normalized.requests.filter(
        (candidate) => candidate.sessionId === sessionId,
      ),
    });
  } else {
    payload = buildViewData(context.normalized);
  }

  const body =
    format === "html"
      ? exportHtml(payload)
      : format === "markdown"
        ? exportMarkdown(payload)
        : exportJson(payload);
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
