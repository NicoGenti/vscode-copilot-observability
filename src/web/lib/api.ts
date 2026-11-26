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
 * when a request actually returns 401. It imports only local type modules.
 */

import type {
  AggregateMetrics,
  ExportRequest,
  ExportResponse,
  HealthResponse,
  LoginResponse,
  SessionDetail,
  SessionsPage,
} from "./apiTypes.ts";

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
  /** One page of redacted sessions. */
  sessions(page: number, pageSize: number): Promise<SessionsPage>;
  /** One redacted session plus its redacted requests and metrics. */
  session(id: string): Promise<SessionDetail>;
  /** Aggregate dashboard metrics. */
  metrics(): Promise<AggregateMetrics>;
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

/**
 * Serialise `{ page, pageSize }` without pulling in a router. Values are
 * integers the caller already controls, so plain string concatenation is exact.
 */
export function sessionsPath(page: number, pageSize: number): string {
  const safePage = Number.isFinite(page) ? Math.max(1, Math.trunc(page)) : 1;
  const safeSize = Number.isFinite(pageSize) ? Math.max(1, Math.trunc(pageSize)) : 50;
  return `/api/sessions?page=${safePage}&pageSize=${safeSize}`;
}

/** Encode one session id into its detail path. */
export function sessionPath(id: string): string {
  return `/api/sessions/${encodeURIComponent(id)}`;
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

  return {
    health() {
      return get<HealthResponse>("/api/health");
    },
    sessions(page: number, pageSize: number) {
      return get<SessionsPage>(sessionsPath(page, pageSize));
    },
    session(id: string) {
      return get<SessionDetail>(sessionPath(id));
    },
    metrics() {
      return get<AggregateMetrics>("/api/metrics");
    },
    exportReport(body: ExportRequest) {
      return post<ExportResponse>("/api/export", body);
    },
    login(token: string) {
      return post<LoginResponse>("/login", { token });
    },
  };
}
