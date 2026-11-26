/**
 * Ready-login-URL support (DR-6 preserved).
 *
 * The server prints a URL with the one-time token embedded, either as a plain
 * query (`/?token=…`) or as a sibling-style hash route (`/#/?token=…`). On boot
 * the SPA reads that token, exchanges it once through `POST /login`, then
 * strips it from the address bar with `history.replaceState`. The token is
 * never persisted client-side: no cookie other than the server-set HttpOnly
 * session cookie, no browser storage write of any kind, no app state kept.
 *
 * Everything here is DOM-free at import time so `node:test` can load it; the
 * default URL stripper resolves `globalThis.history` lazily inside the call.
 */

import { ApiError } from "./api.ts";

/** Query parameter carrying the one-time token. */
export const TOKEN_PARAM = "token";

/** Result of {@link loginWithUrlToken}. */
export type TokenLoginOutcome = "none" | "authenticated" | "rejected";

/** Dependencies for {@link loginWithUrlToken}; every field is injectable. */
export interface TokenLoginOptions {
  /** Current document URL (`window.location.href` in the browser). */
  href: string;
  /** Token exchange, normally `client.login`. */
  login: (token: string) => Promise<unknown>;
  /** URL stripper; defaults to `history.replaceState(null, "", url)`. */
  replaceUrl?: (url: string) => void;
}

/**
 * Extract the one-time token from a full or relative URL.
 *
 * Accepts `?token=…` in the ordinary query and, because sibling parity uses a
 * hash route, `#/?token=…`, `#?token=…` and `#login?token=…`-style hashes.
 * Parsing is plain string work (no base-URL construction) so the UI bundle
 * stays free of absolute URLs; malformed input simply yields `null`, as do a
 * missing parameter and blank values.
 */
export function extractLoginToken(href: string): string | null {
  const fragmentStart = href.indexOf("#");
  const head = fragmentStart === -1 ? href : href.slice(0, fragmentStart);
  const fragment = fragmentStart === -1 ? "" : href.slice(fragmentStart + 1);

  const searchStart = head.indexOf("?");
  const fromSearch = searchStart === -1 ? null : readToken(head.slice(searchStart));
  if (fromSearch !== null) return fromSearch;

  const hashQueryStart = fragment.indexOf("?");
  if (hashQueryStart === -1) return null;
  return readToken(fragment.slice(hashQueryStart));
}

/**
 * Consume the URL token when present: exchange it, strip the URL and report the
 * outcome. A missing token is `"none"` (today's boot probe path). A `401` is
 * `"rejected"` with the URL already stripped, so the address bar never keeps a
 * refused token while the login page shows the failure message. Any other
 * failure is rethrown for the caller's generic connection-error state.
 */
export async function loginWithUrlToken(
  options: TokenLoginOptions,
): Promise<TokenLoginOutcome> {
  const token = extractLoginToken(options.href);
  if (token === null) return "none";

  const replaceUrl = options.replaceUrl ?? defaultReplaceUrl;

  try {
    await options.login(token);
  } catch (error) {
    if (error instanceof ApiError && error.status === 401) {
      replaceUrl("/");
      return "rejected";
    }
    throw error;
  }

  replaceUrl("/");
  return "authenticated";
}

function readToken(search: string): string | null {
  const value = new URLSearchParams(search).get(TOKEN_PARAM);
  if (value === null) return null;
  const trimmed = value.trim();
  return trimmed.length > 0 ? trimmed : null;
}

function defaultReplaceUrl(url: string): void {
  const history = (
    globalThis as {
      history?: {
        replaceState?: (data: unknown, unused: string, target: string) => void;
      };
    }
  ).history;
  history?.replaceState?.(null, "", url);
}
