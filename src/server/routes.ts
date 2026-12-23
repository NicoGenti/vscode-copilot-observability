/**
 * HTTP routing for the local dashboard server.
 *
 * Every outbound body is produced by `src/core` (DR-3): the API only ever reads
 * an `ExportPayload` built by `buildViewData`, so raw titles, usernames and
 * message bodies cannot reach a response. Static serving reads `dist/ui` (or a
 * configured UI directory) and never `src/web` source (module boundary).
 *
 * Chat content (card 009 Phase 4, `docs/content-display-policy.md` § 3/§ 6):
 * `GET /api/sessions/:id` returns NO content by default. Content is an explicit
 * opt-in — `?content=1` adds bounded per-request previews, and the paged
 * `GET /api/sessions/:id/requests/:requestId/content` sub-route serves one text
 * carrier at a time. Both surfaces read the same already-redacted payload, so
 * DR-3's single egress gate is unchanged.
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
import { open, realpath } from "node:fs/promises";
import type { FileHandle } from "node:fs/promises";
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
  RedactedRequest,
  RunScanOptions,
  RedactedRequestContent,
  RedactedSession,
  StoreKey,
} from "../core/index.ts";
import { composeExportDocument, stripExportContent } from "./export-policy.ts";

/** Cookie name exchanged by `POST /login`. */
export const SESSION_COOKIE_NAME = "session";

const SESSION_COOKIE_VALUE = "authenticated";
const SESSION_COOKIE_MAX_AGE_SECONDS = 86_400;
const MAX_BODY_BYTES = 1024 * 1024;
const DEFAULT_PAGE_SIZE = 50;
const MAX_PAGE_SIZE = 500;

/**
 * Content preview/paging constants (card 009 Phase 4). Canonical values live in
 * `docs/content-display-policy.md` § 6; this file cites them instead of
 * restating the rationale.
 *
 * - `CONTENT_PREVIEW_CHARS` bounds each text carrier in a `?content=1` preview.
 * - `CONTENT_MAX_RESPONSE_ENTRIES` bounds the response entries AND tool-call
 *   rounds one request preview returns, mirroring `DEFAULT_PAGE_SIZE`; the
 *   honest pre-cap count is always reported beside the bounded array.
 * - `CONTENT_PAGE_CHARS` / `CONTENT_PAGE_CHARS_MAX` are the default and the
 *   ceiling for one page of the content sub-route (clamped via
 *   `clampInteger`, the paging precedent above).
 */
export const CONTENT_PREVIEW_CHARS = 4_000;
export const CONTENT_MAX_RESPONSE_ENTRIES = 50;
export const CONTENT_PAGE_CHARS = 16_000;
export const CONTENT_PAGE_CHARS_MAX = 64_000;
/** Card 019 Phase 4: bounded full-body ceiling for message carriers (`full=1`). */
export const FULL_MESSAGE_CHARS = 2_000_000;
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
  /** Copilot home override used by the boot scan and every rescan. */
  copilotHome?: string;
  /**
   * When true, the session cookie is emitted with `SameSite=None; Secure;
   * Partitioned` so the dashboard can be embedded in a VS Code webview iframe.
   * Absent/false keeps the default `SameSite=Strict` cookie.
   */
  embeddedSession?: boolean;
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
    // Register note 35: date-only bounds defer to Date.parse; years 0000-0099 may
    // parse leniently in some engines — unreachable for Copilot-era data.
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
    sendBodyError(request, response, error);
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

  // Register note 20 (by design): no rate limit or lockout — the run token is
  // 256-bit random on a loopback-only listener, so online guessing is infeasible.
  if (typeof provided !== "string" || !constantTimeEquals(provided, context.token)) {
    sendJson(response, 401, { error: "unauthorized" });
    return;
  }

  const cookie = serializeSessionCookie(
    context.sessionSignature,
    context.embeddedSession === true,
  );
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

  // Paged content sub-route (card 009 Phase 4). It is matched BEFORE the detail
  // route and AFTER the other nested routes, following the existing precedent.
  // The request id is the same redacted `requests[].id` the detail payload
  // serves, never a new id scheme.
  const content = /^\/api\/sessions\/([^/]+)\/requests\/([^/]+)\/content$/.exec(pathname);
  if (content !== null) {
    if (method !== "GET") {
      sendMethodNotAllowed(response);
      return;
    }
    handleRequestContent(context, content[1] ?? "", content[2] ?? "", request, response);
    return;
  }

  const detail = /^\/api\/sessions\/([^/]+)$/.exec(pathname);
  if (detail !== null) {
    if (method !== "GET") {
      sendMethodNotAllowed(response);
      return;
    }
    handleSessionDetail(context, detail[1] ?? "", request, response);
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
    const scanOptions: RunScanOptions = {
      ...(context.scanRoot === undefined || context.scanRoot.length === 0
        ? {}
        : { root: context.scanRoot }),
      ...(context.copilotHome === undefined || context.copilotHome.length === 0
        ? {}
        : { copilotHome: context.copilotHome }),
    };
    const next = await runScan(scanOptions);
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

/* ------------------------------------------------------------- chat content */

/**
 * Bounded preview of one text carrier. `text` is never longer than
 * `CONTENT_PREVIEW_CHARS`; `totalChars` is the EXACT retained source length,
 * so a truncation is always visible instead of silent (DR-11 honesty).
 */
export interface ContentTextPreview {
  text: string;
  totalChars: number;
  truncated: boolean;
}

/** One prompt part; `kind` is the raw verified kind, `text` is absent for kinds without a body. */
export interface ContentPromptPartPreview {
  kind: string | null;
  text: ContentTextPreview | null;
}

/**
 * One response carrier preview. Only the verified fields are projected (the
 * retained row keeps every key, but the wire shape stays explicit):
 * `kind` is `null` for a legacy kind-less entry, `value` is `null` when the
 * carrier holds no displayable string, and `fromSubAgent` marks a sub-agent
 * turn (it rides the entry, never a separate channel).
 */
export interface ContentResponseEntryPreview {
  index: number;
  kind: string | null;
  fromSubAgent: boolean;
  toolId: string | null;
  invocationMessage: ContentTextPreview | null;
  value: ContentTextPreview | null;
}

/** One tool call inside a round; `arguments` stays the stored JSON string (inert). */
export interface ContentToolCallPreview {
  name: string | null;
  arguments: ContentTextPreview | null;
}

/**
 * One tool-call round preview (Phase 0-verified shape, policy § 2.3).
 *
 * `toolCallCount` is the EXACT count before this view's cap and
 * `toolCallsTruncated` is `true` only when the array was actually cut, mirroring
 * the entries/rounds honesty pattern (DR-11).
 */
export interface ContentRoundPreview {
  index: number;
  response: ContentTextPreview | null;
  thinking: ContentTextPreview | null;
  toolCalls: ContentToolCallPreview[];
  toolCallCount: number;
  toolCallsTruncated: boolean;
}

/**
 * Per-request content preview for `GET /api/sessions/:id?content=1`.
 *
 * `responseEntryCount` / `toolCallRoundCount` are the EXACT counts before the
 * per-view cap; when `…Truncated` is `true` the UI renders the house
 * `from N entries` label (formatting lives in `src/web`, matching the
 * `from N samples` precedent). Reasoning text rides its two verified carriers
 * (`kind: "thinking"` entries and `round.thinking`) instead of a duplicate
 * top-level list. Absent values stay `null` so the UI can render the em dash.
 */
export interface ContentPreview {
  promptText: ContentTextPreview | null;
  promptParts: ContentPromptPartPreview[];
  promptPartCount: number;
  promptPartsTruncated: boolean;
  responseEntries: ContentResponseEntryPreview[];
  responseEntryCount: number;
  responseEntriesTruncated: boolean;
  toolCallRounds: ContentRoundPreview[];
  toolCallRoundCount: number;
  toolCallRoundsTruncated: boolean;
}

/**
 * One bounded preview of a virtual-turn step (card 015 Phase 3).
 *
 * Mirrors {@link RequestContentStep} on the wire: `id`, `role` and
 * `toolSuccess` are structural, while every text carrier goes through
 * {@link previewContentText} so the detail payload never carries more than
 * `CONTENT_PREVIEW_CHARS` per carrier and the exact source size stays visible.
 */
export interface ContentStepPreview {
  id: string | null;
  role: "user" | "assistant" | "tool" | "system";
  timestamp: number | null;
  text: ContentTextPreview | null;
  reasoningText: ContentTextPreview | null;
  toolName: string | null;
  toolArguments: ContentTextPreview | null;
  toolSuccess: boolean | null;
}

/**
 * Card 015 Phase 3 additive step preview.
 *
 * Kept as an intersection instead of new fields on {@link ContentPreview} on
 * purpose: `ContentPreview` is pinned field-for-field against the web mirror
 * (`test/web-content.test.ts`), and the web side is Phase 4 scope. The served
 * `content` object is `ContentPreview & ContentStepsPreview`, so steps ride the
 * existing `?content=1` gate without widening the card-009 interface early.
 *
 * `stepCount` is the EXACT count before the `CONTENT_MAX_RESPONSE_ENTRIES` cap
 * and `stepsTruncated` is true only when the array was actually cut (DR-11
 * honesty, mirroring entries/rounds). `usageRows` is the card-015 honesty
 * label: the turn's metrics are a SUM over that many usage rows, so the server
 * reports the aggregate width beside the steps.
 */
export interface ContentStepsPreview {
  steps: ContentStepPreview[];
  stepCount: number;
  stepsTruncated: boolean;
  usageRows: number | null;
}

/** `?content=1` content shape: the card-009 preview plus the card-015 steps. */
export type ContentPreviewWithSteps = ContentPreview & ContentStepsPreview;

/** The parts accepted by the paged content sub-route. */
export type ContentPart = "prompt" | "response" | "invocation" | "round";

/**
 * Card 015 Phase 3: `step` pages one virtual-turn step through the SAME
 * sub-route. Kept as an additive union for the same reason as
 * {@link ContentPreviewWithSteps}: the card-009 `ContentPart` union stays the
 * pinned web mirror until Phase 4 extends it.
 */
export type ContentPagingPart = ContentPart | "step";

/**
 * One page of a single text carrier (`GET /api/sessions/:id/requests/:id/content`).
 *
 * Char paging: `offset` and `limit` are the APPLIED values after clamping,
 * `totalChars` is exact, and `nextOffset` is the cursor for the next page (or
 * `null` at the end), so `load more` semantics are explicit rather than
 * inferred from the text length.
 */
export interface RequestContentPage {
  sessionId: string;
  requestId: string;
  part: ContentPart;
  index: number;
  offset: number;
  limit: number;
  text: string;
  totalChars: number;
  hasMore: boolean;
  nextOffset: number | null;
}

/** Card 015 Phase 3: one page of any carrier including a virtual-turn step. */
export type RequestContentPageWithStep = Omit<RequestContentPage, "part"> & {
  part: ContentPagingPart;
};

/** Detail request row without content: the default (back-compatible) shape. */
type ContentlessRequest = Omit<RedactedRequest, "content">;

/** Detail request row with a bounded preview: the `?content=1` shape. */
type PreviewedRequest = ContentlessRequest & { content: ContentPreviewWithSteps | null };

/** One retained response entry, as mirrored by the redacted content type. */
type ContentEntry = RedactedRequestContent["responseEntries"][number];

/** One retained tool-call round. */
type ContentRound = RedactedRequestContent["toolCallRounds"][number];

/**
 * Project one redacted request to the default (content-free) wire row. The
 * `content` key is omitted entirely, never set to `null`, so a consumer that
 * never asks for content sees the exact pre-card-009 shape.
 */
function withoutContent(request: RedactedRequest): ContentlessRequest {
  return {
    id: request.id,
    sessionId: request.sessionId,
    timestamp: request.timestamp,
    modelId: request.modelId,
    timing: request.timing,
    waitMs: request.waitMs,
    usage: request.usage,
    vote: request.vote,
    // Card 017 Phase 1: additive structural field carried on the gate-off row
    // too; `content` stays omitted above.
    agentId: request.agentId ?? null,
    // Card 017 Phase 2: structural tool surface rides the gate-off row too.
    toolCallRoundCount: request.toolCallRoundCount ?? 0,
    toolCallCount: request.toolCallCount ?? 0,
    toolInvocationCount: request.toolInvocationCount ?? 0,
    toolIds: request.toolIds ?? [],
    toolIdCount: request.toolIdCount ?? request.toolIds?.length ?? 0,
    toolIdsTruncated: request.toolIdsTruncated ?? false,
    // Card 017 Phase 3: MCP engagement rides the gate-off row too.
    mcpServerIds: request.mcpServerIds ?? [],
    mcpServerCount: request.mcpServerCount ?? request.mcpServerIds?.length ?? 0,
    mcpServerIdsTruncated: request.mcpServerIdsTruncated ?? false,
    serviceSessionId: request.serviceSessionId ?? null,
    // Card 017 L1: card 015's per-model usage vector is structural and rides
    // the gate-off detail row like `usage`; absent when the request has one model.
    ...(request.usageByModel === undefined ? {} : { usageByModel: request.usageByModel }),
    // Card 019 Phase 1: stored model limits are numeric and ride the gate-off
    // detail row; omitted when the request carried none.
    ...(request.modelLimits === undefined ? {} : { modelLimits: request.modelLimits }),
  };
}

/** Project one redacted request to the `?content=1` preview row. */
function withContentPreview(request: RedactedRequest): PreviewedRequest {
  return { ...withoutContent(request), content: previewRequestContent(request.content) };
}

/** Bound one carrier: exact size plus the truncated text when it exceeds the cap. */
function previewContentText(value: string | null): ContentTextPreview | null {
  if (value === null || value.length === 0) return null;
  const truncated = value.length > CONTENT_PREVIEW_CHARS;
  return {
    text: truncated ? value.slice(0, CONTENT_PREVIEW_CHARS) : value,
    totalChars: value.length,
    truncated,
  };
}

/** Build the bounded preview for one request's retained content. */
function previewRequestContent(
  content: RedactedRequestContent | null,
): ContentPreviewWithSteps | null {
  if (content === null) return null;
  const entries = content.responseEntries;
  const rounds = content.toolCallRounds;
  const parts = content.promptParts;
  const steps = content.steps ?? [];
  return {
    promptText: previewContentText(content.promptText),
    promptParts: parts.slice(0, CONTENT_MAX_RESPONSE_ENTRIES).map((part) => ({
      kind: part.kind,
      text: previewContentText(part.text),
    })),
    promptPartCount: parts.length,
    promptPartsTruncated: parts.length > CONTENT_MAX_RESPONSE_ENTRIES,
    responseEntries: entries
      .slice(0, CONTENT_MAX_RESPONSE_ENTRIES)
      .map((entry, index) => previewResponseEntry(entry, index)),
    responseEntryCount: entries.length,
    responseEntriesTruncated: entries.length > CONTENT_MAX_RESPONSE_ENTRIES,
    toolCallRounds: rounds
      .slice(0, CONTENT_MAX_RESPONSE_ENTRIES)
      .map((round, index) => previewToolRound(round, index)),
    toolCallRoundCount: rounds.length,
    toolCallRoundsTruncated: rounds.length > CONTENT_MAX_RESPONSE_ENTRIES,
    steps: steps.slice(0, CONTENT_MAX_RESPONSE_ENTRIES).map(previewStep),
    stepCount: steps.length,
    stepsTruncated: steps.length > CONTENT_MAX_RESPONSE_ENTRIES,
    usageRows: content.usageRows ?? null,
  };
}

/** One redacted step carrier, as served inside `content`. */
type RedactedStep = NonNullable<RedactedRequestContent["steps"]>[number];

/** Project one virtual-turn step to its bounded wire preview. */
function previewStep(step: RedactedStep): ContentStepPreview {
  return {
    id: step.id,
    role: step.role,
    timestamp: step.timestamp,
    text: previewContentText(step.text),
    reasoningText: previewContentText(step.reasoningText),
    toolName: step.toolName,
    toolArguments: previewContentText(step.toolArguments),
    toolSuccess: step.toolSuccess,
  };
}

function previewResponseEntry(entry: ContentEntry, index: number): ContentResponseEntryPreview {
  return {
    index,
    kind: "kind" in entry && typeof entry.kind === "string" ? entry.kind : null,
    fromSubAgent: "fromSubAgent" in entry && entry.fromSubAgent === true,
    toolId: "toolId" in entry && typeof entry.toolId === "string" ? entry.toolId : null,
    invocationMessage:
      "invocationMessage" in entry && typeof entry.invocationMessage === "string"
        ? previewContentText(entry.invocationMessage)
        : null,
    value:
      "value" in entry && typeof entry.value === "string"
        ? previewContentText(entry.value)
        : null,
  };
}

function previewToolRound(round: ContentRound, index: number): ContentRoundPreview {
  const calls = round.toolCalls ?? [];
  return {
    index,
    response: previewContentText(typeof round.response === "string" ? round.response : null),
    thinking: previewContentText(
      typeof round.thinking?.text === "string" ? round.thinking.text : null,
    ),
    toolCalls: calls.slice(0, CONTENT_MAX_RESPONSE_ENTRIES).map((call) => ({
      name: typeof call.name === "string" && call.name.length > 0 ? call.name : null,
      arguments: typeof call.arguments === "string" ? previewContentText(call.arguments) : null,
    })),
    toolCallCount: calls.length,
    toolCallsTruncated: calls.length > CONTENT_MAX_RESPONSE_ENTRIES,
  };
}

/** Parse `part=`; an absent value defaults to the prompt carrier. */
function parseContentPart(value: string | null): ContentPagingPart | null {
  if (value === null || value.length === 0) return "prompt";
  return value === "prompt" ||
    value === "response" ||
    value === "invocation" ||
    value === "round" ||
    value === "step"
    ? value
    : null;
}

/**
 * Resolve one text carrier. `null` means the selector names nothing (unknown
 * index), which the handler reports as a structural 404.
 *
 * - `prompt`: the single prompt carrier (`promptText`, else the joined parts);
 *   `index` must be 0.
 * - `response`: `responseEntries[index]`; its `value` string, or `""` when the
 *   carrier has no displayable text.
 * - `invocation`: `responseEntries[index]`; its `invocationMessage` string, or
 *   `""` when the carrier has none (mirrors the `response` contract, so every
 *   previewed invocation label has a real path to its full text).
 * - `round`: `toolCallRounds[index]` flattened in source order — response,
 *   reasoning text, then each tool call name and JSON arguments — separated by
 *   a blank line, so the whole round stays reachable through paging.
 * - `step`: `steps[index]` flattened the same way — body, reasoning text,
 *   tool name and JSON arguments — so a bounded step preview never hides text
 *   (card 015 Phase 3; same sub-route, no new endpoint).
 */
function resolveContentCarrier(
  content: RedactedRequestContent,
  part: ContentPagingPart,
  index: number,
): string | null {
  switch (part) {
    case "prompt": {
      if (index !== 0) return null;
      if (content.promptText !== null) return content.promptText;
      return content.promptParts
        .map((candidate) => candidate.text ?? "")
        .filter((text) => text.length > 0)
        .join("\n");
    }
    case "response": {
      const entry = content.responseEntries[index];
      if (entry === undefined) return null;
      return "value" in entry && typeof entry.value === "string" ? entry.value : "";
    }
    case "invocation": {
      const entry = content.responseEntries[index];
      if (entry === undefined) return null;
      return "invocationMessage" in entry && typeof entry.invocationMessage === "string"
        ? entry.invocationMessage
        : "";
    }
    case "round": {
      const round = content.toolCallRounds[index];
      if (round === undefined) return null;
      const segments: string[] = [];
      if (typeof round.response === "string" && round.response.length > 0) {
        segments.push(round.response);
      }
      if (typeof round.thinking?.text === "string" && round.thinking.text.length > 0) {
        segments.push(round.thinking.text);
      }
      for (const call of round.toolCalls ?? []) {
        if (typeof call.name === "string" && call.name.length > 0) segments.push(call.name);
        if (typeof call.arguments === "string" && call.arguments.length > 0) {
          segments.push(call.arguments);
        }
      }
      return segments.join("\n\n");
    }
    case "step": {
      const step = content.steps?.[index];
      if (step === undefined) return null;
      // Flatten one step in source order (body, reasoning, tool name,
      // arguments), mirroring the `round` contract, so every text carrier the
      // preview caps has a real path to its full source through paging.
      const segments: string[] = [];
      if (step.text !== null && step.text.length > 0) segments.push(step.text);
      if (step.reasoningText !== null && step.reasoningText.length > 0) {
        segments.push(step.reasoningText);
      }
      if (step.toolName !== null && step.toolName.length > 0) segments.push(step.toolName);
      if (step.toolArguments !== null && step.toolArguments.length > 0) {
        segments.push(step.toolArguments);
      }
      return segments.join("\n\n");
    }
  }
}

/**
 * `GET /api/sessions/:id/requests/:requestId/content` (card 009 Phase 4).
 *
 * Serves one text carrier per call, char-paged with `offset`/`limit`
 * (`clampInteger` precedent). The request must belong to the session and the
 * request id is the redacted `requests[].id` the detail payload serves. Errors
 * are structural only: no id, length or content is echoed back (DR-2).
 */
function handleRequestContent(
  context: RouteContext,
  sessionId: string,
  requestId: string,
  request: IncomingMessage,
  response: ServerResponse,
): void {
  const payload = buildViewData(context.normalized);
  const session = payload.sessions.find((candidate) => candidate.id === sessionId);
  if (session === undefined) {
    sendJson(response, 404, { error: "not_found" });
    return;
  }

  const target = payload.requests.find(
    (candidate) => candidate.id === requestId && candidate.sessionId === sessionId,
  );
  if (target === undefined || target.content === null) {
    sendJson(response, 404, { error: "not_found" });
    return;
  }

  const url = new URL(request.url ?? "/", "http://localhost");
  const part = parseContentPart(url.searchParams.get("part"));
  if (part === null) {
    sendJson(response, 404, { error: "not_found" });
    return;
  }

  const index = clampInteger(url.searchParams.get("index"), 0, 0, Number.MAX_SAFE_INTEGER);
  const source = resolveContentCarrier(target.content, part, index);
  if (source === null) {
    sendJson(response, 404, { error: "not_found" });
    return;
  }

  const totalChars = source.length;
  const offset = Math.min(
    clampInteger(url.searchParams.get("offset"), 0, 0, Number.MAX_SAFE_INTEGER),
    totalChars,
  );
  // Card 019 Phase 4: `full=1` is honoured ONLY for message carriers
  // (`prompt`, or a `step` whose role is user/assistant/system); every
  // tool/result carrier keeps the existing bounded paging clamp. The flag is
  // strict: any value other than the literal "1" is ignored.
  const fullRequested = url.searchParams.get("full") === "1";
  const step = part === "step" ? target.content.steps?.[index] : undefined;
  const isMessageCarrier =
    part === "prompt" || (part === "step" && step !== undefined && step.role !== "tool");
  const limit =
    fullRequested && isMessageCarrier
      ? FULL_MESSAGE_CHARS
      : clampInteger(
          url.searchParams.get("limit"),
          CONTENT_PAGE_CHARS,
          1,
          CONTENT_PAGE_CHARS_MAX,
        );
  const text = source.slice(offset, offset + limit);
  const hasMore = offset + text.length < totalChars;

  const body: RequestContentPageWithStep = {
    sessionId,
    requestId,
    part,
    index,
    offset,
    limit,
    text,
    totalChars,
    hasMore,
    nextOffset: hasMore ? offset + text.length : null,
  };
  sendJson(response, 200, body);
}

function handleSessionDetail(
  context: RouteContext,
  sessionId: string,
  request: IncomingMessage,
  response: ServerResponse,
): void {
  const url = new URL(request.url ?? "/", "http://localhost");
  // Content is an explicit opt-in: only the literal `content=1` enables it.
  const includeContent = url.searchParams.get("content") === "1";
  const payload = buildViewData(context.normalized);
  const session = payload.sessions.find((candidate) => candidate.id === sessionId);
  if (session === undefined) {
    sendJson(response, 404, { error: "not_found" });
    return;
  }

  const normalizedSession = context.normalized.sessions.find(
    (candidate) => candidate.id === sessionId,
  );
  const requests = payload.requests
    .filter((candidate) => candidate.sessionId === sessionId)
    .map((candidate) =>
      includeContent ? withContentPreview(candidate) : withoutContent(candidate),
    );
  const metrics =
    normalizedSession === undefined
      ? null
      : computeSessionMetrics(normalizedSession, context.normalized.requests, {
          withUsageBreakdown: true,
        });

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

/**
 * Content inclusion modes accepted by POST /api/export (card 009 Phase 6,
 * docs/content-display-policy.md § 4). include is the default; omit strips
 * content before the exporters run. Exported for the web mirror pin, like
 * ContentPart.
 */
export type ExportContentMode = "include" | "omit";

async function handleExport(
  context: RouteContext,
  request: IncomingMessage,
  response: ServerResponse,
): Promise<void> {
  let rawBody: string;
  try {
    rawBody = await readBody(request, MAX_BODY_BYTES);
  } catch (error) {
    sendBodyError(request, response, error);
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

  // Card 009 Phase 6: HTML/Markdown/JSON include content by default (owner
  // decision 2026-12-02); the structural-only flag is explicit and validated
  // exactly like format/scope above, with no echo of the client value.
  const contentMode = record.content === undefined ? "include" : record.content;
  if (contentMode !== "include" && contentMode !== "omit") {
    sendJson(response, 400, { error: "invalid_content" });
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

  // Card 009 Phase 6: apply the export content policy (default include, 64 000
  // chars per carrier with honest markers, structural-only omit) and render
  // through the core exporters, which still re-apply the DR-3 export gate.
  const exported = contentMode === "omit" ? stripExportContent(payload) : payload;
  const body = composeExportDocument(format, exported);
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
  if (await sendFile(context.uiDir, indexFile, response)) return;
  sendHtml(response, 200, LOGIN_FALLBACK_HTML);
}

async function serveStatic(
  context: RouteContext,
  pathname: string,
  response: ServerResponse,
): Promise<void> {
  const indexFile = join(context.uiDir, "index.html");

  if (pathname === "/") {
    await serveFileOrNotFound(context.uiDir, indexFile, response);
    return;
  }

  if (pathname.startsWith(UI_MOUNT)) {
    // `resolveInside` stays the first, text-level gate (null = traversal). The
    // descriptor open then re-checks containment against the resolved realpath.
    const candidate = resolveInside(context.uiDir, pathname.slice(UI_MOUNT.length));
    if (candidate !== null && (await sendFile(context.uiDir, candidate, response))) return;
    await serveFileOrNotFound(context.uiDir, indexFile, response);
    return;
  }

  // SPA fallback: every non-API GET is the client-rendered shell.
  await serveFileOrNotFound(context.uiDir, indexFile, response);
}

async function serveFileOrNotFound(
  root: string,
  filePath: string,
  response: ServerResponse,
): Promise<void> {
  if (await sendFile(root, filePath, response)) return;
  sendJson(response, 404, { error: "not_found" });
}

function resolveInside(root: string, relativePath: string): string | null {
  if (relativePath.length === 0 || relativePath.includes("\0")) return null;
  const rootDir = resolve(root);
  const candidate = resolve(rootDir, relativePath);
  if (candidate !== rootDir && !candidate.startsWith(rootDir + sep)) return null;
  return candidate;
}

interface ContainedFile {
  handle: FileHandle;
  size: number;
}

/**
 * Resolve and open a file inside `root` in a single guarded step (card 010
 * Phase 6). `resolveInside` already rejected textual traversal; this re-checks
 * the REAL path so a symlink planted under the UI directory cannot point at a
 * file outside it. The descriptor returned here is the only handle used: `fstat`
 * supplies the file check and Content-Length and the caller streams from it, so
 * there is no stat-then-open (TOCTOU) gap between the check and the read.
 * Returns null for anything not a contained regular file (never throws).
 */
async function openContainedFile(root: string, filePath: string): Promise<ContainedFile | null> {
  const rootReal = await realpath(resolve(root)).catch(() => null);
  if (rootReal === null) return null;
  const fileReal = await realpath(filePath).catch(() => null);
  if (fileReal === null) return null;
  if (fileReal !== rootReal && !fileReal.startsWith(rootReal + sep)) return null;

  const handle = await open(fileReal, "r").catch(() => null);
  if (handle === null) return null;
  try {
    const info = await handle.stat();
    if (!info.isFile()) {
      await handle.close().catch(() => undefined);
      return null;
    }
    return { handle, size: info.size };
  } catch {
    await handle.close().catch(() => undefined);
    return null;
  }
}

/**
 * Stream a contained file and report whether it was served. Response headers
 * are unchanged (`contentTypeFor` / `cacheControlFor` / nosniff); the stream
 * closes the descriptor when it ends or errors.
 */
async function sendFile(
  root: string,
  filePath: string,
  response: ServerResponse,
): Promise<boolean> {
  const contained = await openContainedFile(root, filePath);
  if (contained === null) return false;

  response.writeHead(200, {
    "Content-Type": contentTypeFor(filePath),
    "Content-Length": String(contained.size),
    "Cache-Control": cacheControlFor(filePath),
    "X-Content-Type-Options": "nosniff",
  });

  await new Promise<void>((resolveStream) => {
    const stream = contained.handle.createReadStream();
    stream.on("error", () => {
      response.destroy();
      resolveStream();
    });
    stream.on("close", () => resolveStream());
    stream.pipe(response);
  });
  return true;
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

// Register note 41 invariant: only the data-free static shell may be cacheable; any
// future route serving user-influenced content under /ui/* must switch to no-store.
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

function sendBodyError(
  request: IncomingMessage,
  response: ServerResponse,
  error: unknown,
): void {
  if (error instanceof HttpError) {
    if (error.status === 413) {
      // Register note 38 (owner-approved 2026-12-02): stop consuming at the
      // crossing and close the connection once the status line flushes. A hard
      // `socket.destroy()` while the upload is unfinished RSTs the loopback
      // connection and discards the 413 before the client can read it, so the
      // teardown is an orderly FIN (`socket.end`): the client gets the 413, sees
      // the exchange close and aborts the rest of the body. The request stays
      // paused, so the server never drains the payload.
      sendJson(response, error.status, { error: error.code });
      response.once("finish", () => {
        request.socket.end();
      });
      return;
    }
    sendJson(response, error.status, { error: error.code });
    return;
  }
  sendJson(response, 400, { error: "bad_request" });
}

/**
 * Bounded request-body reader; over-limit bodies yield 413 (never buffered).
 *
 * Register note 38 (owner-approved 2026-12-02): the limit is answered at the
 * crossing, not only at `end`. The request is paused and the 413 rejection fires
 * immediately; `sendBodyError` closes the connection after the status line, so a
 * chunked or lying declared-length upload cannot make the server consume the
 * rest of the payload.
 */
function readBody(request: IncomingMessage, limit: number): Promise<string> {
  return new Promise((resolveBody, rejectBody) => {
    const declared = Number(request.headers["content-length"]);
    if (Number.isFinite(declared) && declared > limit) {
      request.pause();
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
        request.pause();
        rejectBody(new HttpError(413, "payload_too_large"));
        return;
      }
      chunks.push(chunk);
    });
    request.on("end", () => {
      if (tooLarge) return;
      resolveBody(Buffer.concat(chunks).toString("utf8"));
    });
    request.on("error", () => {
      if (!tooLarge) rejectBody(new HttpError(400, "request_error"));
    });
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

// Register note 23 (accepted): the first matching pair wins, so a sibling
// loopback process can shadow the cookie (owner lockout only; HMAC unforgeable).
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

// Register notes 22/32: the default cookie has no Secure flag — DR-5 keeps
// transport loopback-only HTTP; any future non-loopback transport must add TLS
// plus Secure here. The narrow embedded-session opt-in sets SameSite=None;
// Secure; Partitioned (CHIPS) so a VS Code webview iframe on trustworthy
// loopback can authenticate; the default Strict form stays byte-identical.
function serializeSessionCookie(signature: string, embeddedSession = false): string {
  return [
    `${SESSION_COOKIE_NAME}=${signature}`,
    "HttpOnly",
    embeddedSession ? "SameSite=None" : "SameSite=Strict",
    ...(embeddedSession ? ["Secure", "Partitioned"] : []),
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
