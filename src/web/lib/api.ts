/**
 * The sole HTTP client for the SPA (Phase 5 acceptance criterion).
 *
 * Every request the UI makes goes through {@link createApiClient}; no component
 * or hook calls `fetch` directly. Paths are root-relative (`/api/...`) so a
 * response can only come from the same origin that served the UI (DR-4).
 *
 * Authentication (DR-6): the server exchanges the one-time token for an
 * HttpOnly session cookie. The SPA never stores the token; a `401` on any call
 * navigates to `/login` through the injected `navigate` hook (the default
 * implementation uses the browser location). `POST /login` is the real server
 * route — the login form posts `{ token }` there, so the server code stays the
 * verified Phase 4 contract.
 *
 * This module is deliberately DOM-free at import time so `node:test` can load
 * it: the default navigation resolves `globalThis.location` lazily and only
 * when a request actually returns 401. It imports local type modules plus the
 * storage-backed settings reader (also DOM-free at import time) that decides the
 * card 009 `?content=1` detail opt-in.
 */

import type {
  ContentPagingPart,
  DigestResponse,
  ExportRequest,
  ExportResponse,
  GroupSummary,
  GuardrailThresholds,
  GuardrailsResponse,
  HealthResponse,
  LoginResponse,
  MetricsQuery,
  MetricsResponse,
  RecommendationsResponse,
  RequestContentPageWithStep,
  RescanResponse,
  SessionDetail,
  SessionsPage,
  SessionSort,
  SortDirection,
  StoreSummary,
  StoresResponse,
} from "./apiTypes.ts";
import { getSettings } from "./settings.ts";

/** Path the client sends a user to when a request is unauthenticated. */
export const LOGIN_PATH = "/login";

/** Minimal fetch signature; tests inject a recorded implementation. */
export type FetchLike = (input: string, init?: RequestInit) => Promise<Response>;

/** Navigation hook; the default assigns the browser location. */
export type NavigateFn = (path: string) => void;

/** Options for {@link createApiClient}. */
export interface ApiClientConfig {
  /** Defaults to the global `fetch`; tests inject a fake. */
  fetch?: FetchLike;
  /** Called on every `401`; defaults to assigning `globalThis.location`. */
  navigate?: NavigateFn;
}

/** Typed surface used by the views. */
export interface ApiClient {
  /** Boot-time auth probe; `401` means "render the login page". */
  health(): Promise<HealthResponse>;
  /** One page of redacted sessions (server-side sorting/filtering). */
  sessions(query?: SessionsQuery): Promise<SessionsPage>;
  /**
   * One redacted session plus its redacted requests and metrics.
   * `content` defaults to the persisted `showContent` setting, so the detail
   * fetch carries `?content=1` only when chat content is enabled (card 009).
   */
  session(id: string, options?: SessionDetailOptions): Promise<SessionDetail>;
  /** One page of a single retained text carrier (card 009 char paging). */
  requestContent(
    sessionId: string,
    requestId: string,
    query?: RequestContentQuery,
  ): Promise<RequestContentPageWithStep>;
  /** Advisory recommendations derived from one session's metrics. */
  recommendations(id: string): Promise<RecommendationsResponse>;
  /** Advisory guardrail evaluation for one session and supplied budgets. */
  guardrails(
    id: string,
    budgets?: Partial<GuardrailThresholds>,
  ): Promise<GuardrailsResponse>;
  /** Session digest; `{ prompt: true }` also returns the review prompt. */
  digest(id: string, options?: DigestQuery): Promise<DigestResponse>;
  /** Aggregate dashboard metrics plus the masked scan-diagnostic summary. */
  metrics(query?: MetricsQuery): Promise<MetricsResponse>;
  /** Project groups for the list accordion (`GET /api/groups`). */
  groups(query?: GroupsQuery): Promise<GroupSummary[]>;
  /** Discovered origin stores with their current-scan session counts. */
  fetchStores(): Promise<StoreSummary[]>;
  /** Ask the server to re-scan storage (`POST /api/rescan`, single-flight). */
  rescan(): Promise<RescanResponse>;
  /** Ask the server to render an export document (returned as text). */
  exportReport(request: ExportRequest): Promise<ExportResponse>;
  /** Exchange the token-file contents for the session cookie. */
  login(token: string): Promise<LoginResponse>;
}

/** Typed error carrying the server's structural `error` code. */
export class ApiError extends Error {
  readonly status: number;
  readonly code: string;

  constructor(status: number, code: string, message: string) {
    super(message);
    this.name = "ApiError";
    this.status = status;
    this.code = code;
  }
}

/** Decode a non-OK response into an {@link ApiError} without echoing content. */
export async function responseError(response: Response, fallback: string): Promise<ApiError> {
  let body: unknown = null;
  try {
    body = await response.json();
  } catch {
    // Non-JSON body: keep the null sentinel and fall back to the default code.
  }
  const record =
    typeof body === "object" && body !== null ? (body as Record<string, unknown>) : null;
  const code = typeof record?.error === "string" ? record.error : "http_error";
  return new ApiError(response.status, code, fallback);
}

/** Query for one sessions page (mirrors the server's `GET /api/sessions`). */
export interface SessionsQuery {
  page?: number;
  pageSize?: number;
  /** Server sort key; omitted means the v1 normalized order. */
  sort?: SessionSort;
  /** Only meaningful with `sort`; defaults to `desc` server-side. */
  direction?: SortDirection;
  /** Exact project path, or `(no project)` for the synthetic group. */
  project?: string;
  /** Single origin-store scope; absent/empty means all stores (card 004). */
  store?: string;
}

/**
 * Serialise a sessions query without pulling in a router. Paging values are
 * integers the caller already controls; the sort/direction/project params are
 * encoded so a Windows path or the `(no project)` key round-trips exactly.
 * An empty `project` is omitted (it would match nothing). `store` composes with
 * `project` as an independent axis: the store narrows first server-side, then
 * the project filter.
 */
export function sessionsPath(query: SessionsQuery = {}): string {
  const page = query.page;
  const pageSize = query.pageSize;
  const safePage = page !== undefined && Number.isFinite(page) ? Math.max(1, Math.trunc(page)) : 1;
  const safeSize =
    pageSize !== undefined && Number.isFinite(pageSize)
      ? Math.max(1, Math.trunc(pageSize))
      : 50;
  const params = [`page=${safePage}`, `pageSize=${safeSize}`];
  if (query.sort !== undefined) params.push(`sort=${encodeURIComponent(query.sort)}`);
  if (query.direction !== undefined) {
    params.push(`direction=${encodeURIComponent(query.direction)}`);
  }
  const store = query.store?.trim();
  if (store !== undefined && store.length > 0) {
    params.push(`store=${encodeURIComponent(store)}`);
  }
  if (query.project !== undefined && query.project.length > 0) {
    params.push(`project=${encodeURIComponent(query.project)}`);
  }
  return `/api/sessions?${params.join("&")}`;
}

/** Query for `GET /api/groups` (`store` is the only narrowing param). */
export interface GroupsQuery {
  /** Single origin-store scope; absent/empty means all stores (card 004). */
  store?: string;
}

/** `GET /api/groups` path; the bare route stays byte-identical with no scope. */
export function groupsPath(query: GroupsQuery = {}): string {
  const store = query.store?.trim();
  return store === undefined || store.length === 0
    ? "/api/groups"
    : `/api/groups?store=${encodeURIComponent(store)}`;
}

/** Detail-route options; `content` selects the card 009 preview opt-in. */
export interface SessionDetailOptions {
  /** `true` adds `?content=1`; omitted means the persisted setting. */
  content?: boolean;
}

/**
 * Encode one session id into its detail path. `includeContent` appends the
 * explicit `?content=1` opt-in; the bare path stays byte-identical to the
 * pre-card-009 route.
 */
export function sessionPath(id: string, includeContent = false): string {
  const base = `/api/sessions/${encodeURIComponent(id)}`;
  return includeContent ? `${base}?content=1` : base;
}

/** Query for the paged content sub-route (card 009 Phase 4 contract). */
export interface RequestContentQuery {
  /** Text carrier; the server defaults to `prompt`. */
  part?: ContentPagingPart;
  /** Carrier index (response entry or round); the prompt carrier uses 0. */
  index?: number;
  /** Char offset; the server clamps to the retained length. */
  offset?: number;
  /** Char limit; the server clamps to `CONTENT_PAGE_CHARS_MAX`. */
  limit?: number;
  /** Card 019 Phase 4: request the FULL body for message carriers (`full=1`). */
  full?: boolean;
}

/**
 * Build `GET /api/sessions/:id/requests/:requestId/content` with the paging
 * cursor. Invalid/non-finite values are omitted so the server applies its own
 * defaults; `0` is valid for `index`/`offset` and is kept.
 */
export function requestContentPath(
  sessionId: string,
  requestId: string,
  query: RequestContentQuery = {},
): string {
  const params: string[] = [];
  if (query.part !== undefined) params.push(`part=${encodeURIComponent(query.part)}`);
  if (query.index !== undefined && Number.isFinite(query.index) && query.index >= 0) {
    params.push(`index=${Math.trunc(query.index)}`);
  }
  if (query.offset !== undefined && Number.isFinite(query.offset) && query.offset >= 0) {
    params.push(`offset=${Math.trunc(query.offset)}`);
  }
  if (query.limit !== undefined && Number.isFinite(query.limit) && query.limit >= 1) {
    params.push(`limit=${Math.trunc(query.limit)}`);
  }
  if (query.full === true) params.push("full=1");
  const base = `${sessionPath(sessionId)}/requests/${encodeURIComponent(requestId)}/content`;
  return params.length === 0 ? base : `${base}?${params.join("&")}`;
}

/** `DigestQuery` options: `prompt` asks the server for the review prompt too. */
export interface DigestQuery {
  prompt?: boolean;
}

/** `GET /api/sessions/:id/recommendations`. */
export function recommendationsPath(id: string): string {
  return `${sessionPath(id)}/recommendations`;
}

/** Budget keys accepted as `?gr.<key>=` (mirrors the server contract). */
const GUARDRAIL_BUDGET_KEYS = [
  "tokensTotal",
  "elapsedMinutes",
  "requestCount",
  "waitP90",
] as const;

/**
 * `GET /api/sessions/:id/guardrails?gr.<budget>=…`.
 *
 * Only finite, non-negative numbers are encoded; `0` is a valid budget and is
 * kept. Invalid/absent values are omitted so the server applies its own
 * defaults instead of the UI guessing.
 */
export function guardrailsPath(id: string, budgets: Partial<GuardrailThresholds> = {}): string {
  const params: string[] = [];
  for (const budget of GUARDRAIL_BUDGET_KEYS) {
    const value = budgets[budget];
    if (typeof value === "number" && Number.isFinite(value) && value >= 0) {
      params.push(`gr.${budget}=${encodeURIComponent(String(value))}`);
    }
  }
  const base = `${sessionPath(id)}/guardrails`;
  return params.length === 0 ? base : `${base}?${params.join("&")}`;
}

/** `GET /api/sessions/:id/digest` (with `?prompt=1` when requested). */
export function digestPath(id: string, prompt = false): string {
  return `${sessionPath(id)}/digest${prompt ? "?prompt=1" : ""}`;
}

/**
 * Serialise a metrics filter without a router (`GET /api/metrics`, card 003
 * Phase 2).
 *
 * `from`/`to` are sent verbatim so the server keeps its Phase 1 semantics (a
 * pure date = whole UTC day, a date-time = that instant). Every project key is
 * appended as its own `project=` param — `URLSearchParams` percent-encodes
 * Windows separators and spaces, and repeated appearances (not a comma list)
 * keep a path that contains a comma intact. An empty query stays the bare path
 * so the unfiltered request is byte-identical to the pre-filter client.
 */
export function metricsPath(query: MetricsQuery = {}): string {
  const params = new URLSearchParams();
  if (query.from !== undefined && query.from.length > 0) params.set("from", query.from);
  if (query.to !== undefined && query.to.length > 0) params.set("to", query.to);
  const store = query.store?.trim();
  if (store !== undefined && store.length > 0) params.set("store", store);
  for (const project of query.project ?? []) {
    if (project.length > 0) params.append("project", project);
  }
  const encoded = params.toString();
  return encoded.length === 0 ? "/api/metrics" : `/api/metrics?${encoded}`;
}

/**
 * Apply one origin-store scope to an existing client (card 004 R4).
 *
 * The store is a GLOBAL filter: it must reach the metrics, sessions and groups
 * surfaces with the same value even though those components own different
 * query state. Wrapping the client once in the shell keeps the value in one
 * place, leaves the Overview time/project filters and the Sessions tab project
 * filter as independent axes (each still serialises its own param), and makes
 * the three surfaces refetch together: a changed scope produces a new client
 * identity, which is already a dependency of every fetch effect.
 *
 * An absent/blank store returns the original client unchanged, so the default
 * `(all)` scope is byte-for-byte the pre-card-004 request surface.
 */
export function createStoreScopedClient(
  client: ApiClient,
  store: string | undefined,
): ApiClient {
  const scope = store?.trim();
  if (scope === undefined || scope.length === 0) return client;

  return {
    ...client,
    metrics(query: MetricsQuery = {}) {
      return client.metrics({ ...query, store: query.store ?? scope });
    },
    sessions(query: SessionsQuery = {}) {
      return client.sessions({ ...query, store: query.store ?? scope });
    },
    groups(query: GroupsQuery = {}) {
      return client.groups({ ...query, store: query.store ?? scope });
    },
  };
}

function defaultNavigate(path: string): void {
  const location = (globalThis as { location?: { assign?: (target: string) => void } }).location;
  location?.assign?.(path);
}

/**
 * Build the typed client. The returned object is the only thing in `src/web`
 * allowed to call `fetch`.
 */
export function createApiClient(config: ApiClientConfig = {}): ApiClient {
  const request: FetchLike = config.fetch ?? ((input, init) => fetch(input, init));
  const navigate: NavigateFn = config.navigate ?? defaultNavigate;

  async function send<T>(path: string, init: RequestInit): Promise<T> {
    const response = await request(path, init);
    if (response.status === 401) {
      navigate(LOGIN_PATH);
      throw await responseError(response, "unauthorized");
    }
    if (!response.ok) {
      throw await responseError(response, `Request failed (${response.status})`);
    }
    const payload: unknown = await response.json();
    return payload as T;
  }

  function get<T>(path: string): Promise<T> {
    return send<T>(path, {
      method: "GET",
      headers: { Accept: "application/json" },
      cache: "no-store",
    });
  }

  function post<T>(path: string, body: unknown): Promise<T> {
    const encoded = JSON.stringify(body);
    return send<T>(path, {
      method: "POST",
      headers: { Accept: "application/json", "Content-Type": "application/json" },
      cache: "no-store",
      body: encoded,
    });
  }

  /** POST with no body (`/api/rescan` takes none). */
  function postEmpty<T>(path: string): Promise<T> {
    return send<T>(path, {
      method: "POST",
      headers: { Accept: "application/json" },
      cache: "no-store",
    });
  }

  return {
    health() {
      return get<HealthResponse>("/api/health");
    },
    sessions(query: SessionsQuery = {}) {
      return get<SessionsPage>(sessionsPath(query));
    },
    session(id: string, options: SessionDetailOptions = {}) {
      const includeContent = options.content ?? getSettings().showContent;
      return get<SessionDetail>(sessionPath(id, includeContent));
    },
    requestContent(sessionId: string, requestId: string, query: RequestContentQuery = {}) {
      return get<RequestContentPageWithStep>(requestContentPath(sessionId, requestId, query));
    },
    recommendations(id: string) {
      return get<RecommendationsResponse>(recommendationsPath(id));
    },
    guardrails(id: string, budgets: Partial<GuardrailThresholds> = {}) {
      return get<GuardrailsResponse>(guardrailsPath(id, budgets));
    },
    digest(id: string, options: DigestQuery = {}) {
      return get<DigestResponse>(digestPath(id, options.prompt === true));
    },
    metrics(query: MetricsQuery = {}) {
      return get<MetricsResponse>(metricsPath(query));
    },
    groups(query: GroupsQuery = {}) {
      return get<GroupSummary[]>(groupsPath(query));
    },
    async fetchStores() {
      const payload = await get<StoresResponse>("/api/stores");
      return Array.isArray(payload.stores) ? payload.stores : [];
    },
    rescan() {
      return postEmpty<RescanResponse>("/api/rescan");
    },
    exportReport(body: ExportRequest) {
      return post<ExportResponse>("/api/export", body);
    },
    login(token: string) {
      return post<LoginResponse>("/login", { token });
    },
  };
}
