import assert from "node:assert/strict";
import { readdir, readFile } from "node:fs/promises";
import { join } from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";

import { createApiClient, type FetchLike } from "../src/web/lib/api.ts";
import { extractLoginToken, loginWithUrlToken } from "../src/web/lib/login.ts";

/**
 * Ready-login-URL boot path (DR-6 preserved).
 *
 * The server prints `URL: http://127.0.0.1:<port>/?token=<token>`; the SPA must
 * exchange that token once, strip it from the address bar and then run the
 * ordinary boot probe. These tests stay DOM-free: `history.replaceState` and
 * `fetch` are injected, so nothing touches a real browser or the network.
 */

const WEB_ROOT = fileURLToPath(new URL("../src/web/", import.meta.url));
const BASE = "http://127.0.0.1:4173";

interface RecordedCall {
  input: string;
  init: RequestInit | undefined;
}

interface Harness {
  calls: RecordedCall[];
  navigations: string[];
  replaced: string[];
  fetch: FetchLike;
}

function harness(respond: () => Response): Harness {
  const calls: RecordedCall[] = [];
  const navigations: string[] = [];
  const fetchImpl: FetchLike = async (input, init) => {
    calls.push({ input, init });
    return respond();
  };
  return { calls, navigations, replaced: [], fetch: fetchImpl };
}

function json(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { "Content-Type": "application/json" },
  });
}

test("extractLoginToken reads the token from a plain query string", () => {
  assert.equal(extractLoginToken(`${BASE}/?token=abc123`), "abc123");
  assert.equal(extractLoginToken("/?token=abc123"), "abc123");
  assert.equal(extractLoginToken(`${BASE}/?page=2&token=abc123`), "abc123");
  assert.equal(extractLoginToken(`${BASE}/?token=a%20b`), "a b");
});

test("extractLoginToken accepts sibling-style hash routes", () => {
  assert.equal(extractLoginToken(`${BASE}/#/?token=abc123`), "abc123");
  assert.equal(extractLoginToken(`${BASE}/#?token=abc123`), "abc123");
  assert.equal(extractLoginToken(`${BASE}/#login?token=abc123`), "abc123");
  assert.equal(extractLoginToken(`${BASE}/#/?page=2&token=abc123`), "abc123");
  assert.equal(extractLoginToken("#/?token=abc123"), "abc123");
});

test("extractLoginToken rejects absence, blank values and unparsable input", () => {
  const rejected = [
    `${BASE}/`,
    `${BASE}/#/`,
    `${BASE}/#login`,
    `${BASE}/?token=`,
    `${BASE}/#/?token=`,
    `${BASE}/?token=%20%20`,
    `${BASE}/?other=1`,
    "",
    "http://[not-a-url",
  ];
  for (const href of rejected) {
    assert.equal(extractLoginToken(href), null, `expected no token for: ${href}`);
  }
});

test("auto-login exchanges the URL token once and strips it from the address bar", async () => {
  const recorded = harness(() => json({ ok: true }));
  const client = createApiClient({
    fetch: recorded.fetch,
    navigate: (path) => recorded.navigations.push(path),
  });

  const outcome = await loginWithUrlToken({
    href: `${BASE}/#/?token=secret-token`,
    login: (token) => client.login(token),
    replaceUrl: (url) => recorded.replaced.push(url),
  });

  assert.equal(outcome, "authenticated");
  assert.equal(recorded.calls.length, 1, "the token must be exchanged exactly once");
  assert.equal(recorded.calls[0]?.input, "/login");
  assert.equal(recorded.calls[0]?.init?.method, "POST");
  assert.deepEqual(JSON.parse(String(recorded.calls[0]?.init?.body)), {
    token: "secret-token",
  });
  assert.deepEqual(recorded.replaced, ["/"], "the token must be stripped from the URL");
  assert.deepEqual(recorded.navigations, []);
});

test("auto-login with no token leaves today's boot behaviour untouched", async () => {
  const recorded = harness(() => json({ ok: true }));
  const client = createApiClient({
    fetch: recorded.fetch,
    navigate: (path) => recorded.navigations.push(path),
  });

  const outcome = await loginWithUrlToken({
    href: `${BASE}/`,
    login: (token) => client.login(token),
    replaceUrl: (url) => recorded.replaced.push(url),
  });

  assert.equal(outcome, "none");
  assert.equal(recorded.calls.length, 0, "no token means no login request");
  assert.deepEqual(recorded.replaced, []);
});

test("a 401 from the URL token keeps the login flow and strips the refused token", async () => {
  const recorded = harness(() => json({ error: "unauthorized" }, 401));
  const client = createApiClient({
    fetch: recorded.fetch,
    navigate: (path) => recorded.navigations.push(path),
  });

  const outcome = await loginWithUrlToken({
    href: `${BASE}/?token=stale-token`,
    login: (token) => client.login(token),
    replaceUrl: (url) => recorded.replaced.push(url),
  });

  assert.equal(outcome, "rejected", "the app shell maps this to the login screen");
  assert.equal(recorded.calls.length, 1);
  assert.deepEqual(recorded.replaced, ["/"], "a refused token must not linger in the URL");
  assert.deepEqual(recorded.navigations, ["/login"]);
});

test("the default URL stripper calls window.history.replaceState", async () => {
  const replacements: Array<{ data: unknown; unused: string; url: string }> = [];
  const scope = globalThis as { history?: unknown };
  const original = scope.history;
  scope.history = {
    replaceState: (data: unknown, unused: string, url: string) => {
      replacements.push({ data, unused, url });
    },
  };

  try {
    const outcome = await loginWithUrlToken({
      href: `${BASE}/#/?token=secret-token`,
      login: async () => ({ ok: true }),
    });

    assert.equal(outcome, "authenticated");
    assert.deepEqual(replacements, [{ data: null, unused: "", url: "/" }]);
  } finally {
    if (original === undefined) delete scope.history;
    else scope.history = original;
  }
});

test("browser storage is confined to the disclosure helpers and never holds the token", async () => {
  const entries = await readdir(WEB_ROOT, { recursive: true });
  const sources = entries.filter((entry) => entry.endsWith(".ts") || entry.endsWith(".tsx"));
  assert.ok(sources.length > 0, "expected web sources under src/web");

  // Card 002 Phase 5 adds localStorage-backed disclosure sets; Phase 6 adds the
  // settings document. Persistence stays in exactly two helper modules; every
  // other source (including the auth files) must remain storage-free, and no
  // storage line may mention the token.
  const STORAGE_HELPERS = new Set(["lib/sessions.ts", "lib/settings.ts"]);

  for (const relative of sources) {
    const normalized = relative.replace(/\\/g, "/");
    const source = await readFile(join(WEB_ROOT, relative), "utf8");
    const usesStorage = /localStorage|sessionStorage/.test(source);
    if (usesStorage) {
      assert.equal(
        STORAGE_HELPERS.has(normalized),
        true,
        `${normalized} must not use browser storage; only ${[...STORAGE_HELPERS].join(", ")} own it`,
      );
    }
    for (const line of source.split("\n")) {
      if (!/localStorage|sessionStorage/.test(line)) continue;
      assert.equal(
        /token/i.test(line),
        false,
        `${normalized} couples browser storage to the login token`,
      );
    }
  }

  for (const authFile of ["lib/api.ts", "lib/login.ts", "components/LoginPage.tsx", "App.tsx"]) {
    const source = await readFile(join(WEB_ROOT, authFile), "utf8");
    assert.equal(
      /localStorage|sessionStorage/.test(source),
      false,
      `${authFile} must not use browser storage`,
    );
  }
});
