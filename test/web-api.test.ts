import assert from "node:assert/strict";
import { test } from "node:test";

import {
  ApiError,
  createApiClient,
  createStoreScopedClient,
  digestPath,
  groupsPath,
  guardrailsPath,
  LOGIN_PATH,
  metricsPath,
  recommendationsPath,
  sessionPath,
  sessionsPath,
  type FetchLike,
} from "../src/web/lib/api.ts";
import type {
  AggregateMetrics,
  DigestResponse,
  GuardrailsResponse,
  RecommendationsResponse,
  SessionsPage,
} from "../src/web/lib/apiTypes.ts";

interface RecordedCall {
  input: string;
  init: RequestInit | undefined;
}

interface Harness {
  calls: RecordedCall[];
  navigations: string[];
  fetch: FetchLike;
}

function harness(respond: (call: RecordedCall) => Response): Harness {
  const calls: RecordedCall[] = [];
  const navigations: string[] = [];
  const fetchImpl: FetchLike = async (input, init) => {
    const call = { input, init };
    calls.push(call);
    return respond(call);
  };
  return { calls, navigations, fetch: fetchImpl };
}

function json(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { "Content-Type": "application/json" },
  });
}

function headersOf(call: RecordedCall): Record<string, string> {
  return (call.init?.headers ?? {}) as Record<string, string>;
}

test("sessions() requests the paged API with page and pageSize", async () => {
  const payload: SessionsPage = { sessions: [], total: 0, page: 2, pageSize: 50 };
  const testHarness = harness(() => json(payload));
  const client = createApiClient({
    fetch: testHarness.fetch,
    navigate: (path) => testHarness.navigations.push(path),
  });

  const page = await client.sessions({ page: 2, pageSize: 50 });

  assert.equal(testHarness.calls.length, 1);
  assert.equal(testHarness.calls[0]?.input, "/api/sessions?page=2&pageSize=50");
  assert.equal(testHarness.calls[0]?.init?.method, "GET");
  assert.equal(headersOf(testHarness.calls[0]!).Accept, "application/json");
  assert.equal(testHarness.calls[0]?.init?.cache, "no-store");
  assert.deepEqual(page, payload);
});

test("sessionsPath clamps nonsensical paging values", () => {
  assert.equal(sessionsPath({ page: 0, pageSize: 0 }), "/api/sessions?page=1&pageSize=1");
  assert.equal(
    sessionsPath({ page: Number.NaN, pageSize: 50 }),
    "/api/sessions?page=1&pageSize=50",
  );
});

test("session() encodes the id and asks for content per the setting (card 009)", async () => {
  const testHarness = harness(() =>
    json({ session: { id: "a/b c" }, requests: [], metrics: null }),
  );
  const client = createApiClient({ fetch: testHarness.fetch, navigate: () => undefined });

  const detail = await client.session("a/b c");

  assert.equal(sessionPath("a/b c"), "/api/sessions/a%2Fb%20c");
  // showContent defaults ON: the detail fetch opts into the bounded previews.
  assert.equal(testHarness.calls[0]?.input, "/api/sessions/a%2Fb%20c?content=1");
  assert.equal(detail.requests.length, 0);
});

test("session() omits ?content=1 when the content toggle is OFF", async () => {
  const testHarness = harness(() =>
    json({ session: { id: "s1" }, requests: [], metrics: null }),
  );
  const client = createApiClient({ fetch: testHarness.fetch, navigate: () => undefined });

  await client.session("s1", { content: false });

  assert.equal(testHarness.calls[0]?.input, "/api/sessions/s1");
});

test("recommendations() hits the session recommendations route", async () => {
  const payload: RecommendationsResponse = {
    sessionId: "a/b c",
    recommendations: [
      { kind: "fact", label: "Fact", detail: "detail", evidence: "evidence" },
    ],
  };
  const testHarness = harness(() => json(payload));
  const client = createApiClient({ fetch: testHarness.fetch, navigate: () => undefined });

  const result = await client.recommendations("a/b c");

  assert.equal(recommendationsPath("a/b c"), "/api/sessions/a%2Fb%20c/recommendations");
  assert.equal(testHarness.calls[0]?.input, "/api/sessions/a%2Fb%20c/recommendations");
  assert.equal(testHarness.calls[0]?.init?.method, "GET");
  assert.equal(result.recommendations.length, 1);
});

test("guardrails() encodes every finite non-negative budget and keeps zero", async () => {
  const payload: GuardrailsResponse = {
    sessionId: "s1",
    thresholds: {
      tokensTotal: 1_000,
      elapsedMinutes: 12.5,
      requestCount: 0,
      waitP90: 30_000,
    },
    guardrails: [],
  };
  const testHarness = harness(() => json(payload));
  const client = createApiClient({ fetch: testHarness.fetch, navigate: () => undefined });

  await client.guardrails("s1", {
    tokensTotal: 1_000,
    elapsedMinutes: 12.5,
    requestCount: 0,
    waitP90: 30_000,
  });

  assert.equal(
    testHarness.calls[0]?.input,
    "/api/sessions/s1/guardrails?gr.tokensTotal=1000&gr.elapsedMinutes=12.5&gr.requestCount=0&gr.waitP90=30000",
  );
});

test("guardrails() omits invalid budgets and the bare path has no query", async () => {
  assert.equal(guardrailsPath("s1"), "/api/sessions/s1/guardrails");
  assert.equal(
    guardrailsPath("s1", {
      tokensTotal: Number.NaN,
      elapsedMinutes: -1,
      requestCount: Number.POSITIVE_INFINITY,
    }),
    "/api/sessions/s1/guardrails",
  );
});

test("digest() asks for the review prompt only when requested", async () => {
  const payload: DigestResponse = { sessionId: "s1", digest: "# Session digest", prompt: "Review" };
  const testHarness = harness(() => json(payload));
  const client = createApiClient({ fetch: testHarness.fetch, navigate: () => undefined });

  await client.digest("s1");
  assert.equal(digestPath("s1"), "/api/sessions/s1/digest");
  assert.equal(testHarness.calls[0]?.input, "/api/sessions/s1/digest");

  await client.digest("s1", { prompt: true });
  assert.equal(digestPath("s1", true), "/api/sessions/s1/digest?prompt=1");
  assert.equal(testHarness.calls[1]?.input, "/api/sessions/s1/digest?prompt=1");
});

test("metrics() returns the typed aggregate payload", async () => {
  const payload: AggregateMetrics = {
    totals: { sessions: 3, requests: 7, activeDays: 2 },
    daily: [{ date: "2026-11-25", requests: 7 }],
    models: [],
    timing: {
      totalElapsed: { count: 7, medianMs: 1400, p90Ms: 2200 },
      waitMs: { count: 7, medianMs: 40, p90Ms: 90 },
    },
    topSessions: [{ sessionId: "s1", requestCount: 7 }],
  };
  const testHarness = harness(() => json(payload));
  const client = createApiClient({ fetch: testHarness.fetch, navigate: () => undefined });

  const metrics = await client.metrics();

  assert.equal(testHarness.calls[0]?.input, "/api/metrics");
  assert.equal(metrics.totals.requests, 7);
  assert.equal(metrics.timing.totalElapsed.p90Ms, 2200);
});

test("exportReport() posts the format and scope as JSON", async () => {
  const testHarness = harness(() =>
    json({ filename: "copilot-usage-2026-11-26.md", contentType: "text/markdown", body: "# report" }),
  );
  const client = createApiClient({ fetch: testHarness.fetch, navigate: () => undefined });

  const result = await client.exportReport({ format: "markdown", scope: "all" });

  const call = testHarness.calls[0];
  assert.equal(call?.input, "/api/export");
  assert.equal(call?.init?.method, "POST");
  assert.equal(headersOf(call!).Accept, "application/json");
  assert.equal(headersOf(call!)["Content-Type"], "application/json");
  assert.deepEqual(JSON.parse(String(call?.init?.body)), { format: "markdown", scope: "all" });
  assert.equal(result.filename, "copilot-usage-2026-11-26.md");
  assert.equal(result.body, "# report");
});

test("exportReport() sends the content flag with the export request", async () => {
  const testHarness = harness(() =>
    json({ filename: "x.json", contentType: "application/json", body: "{}" }),
  );
  const client = createApiClient({ fetch: testHarness.fetch, navigate: () => undefined });

  await client.exportReport({ format: "json", scope: "all", content: "omit" });

  assert.deepEqual(JSON.parse(String(testHarness.calls[0]?.init?.body)), {
    format: "json",
    scope: "all",
    content: "omit",
  });
});

test("exportReport() carries the session scope when a session id is supplied", async () => {
  const testHarness = harness(() => json({ filename: "x.json", contentType: "application/json", body: "{}" }));
  const client = createApiClient({ fetch: testHarness.fetch, navigate: () => undefined });

  await client.exportReport({ format: "json", scope: "session", sessionId: "s1" });

  assert.deepEqual(JSON.parse(String(testHarness.calls[0]?.init?.body)), {
    format: "json",
    scope: "session",
    sessionId: "s1",
  });
});

test("login() posts the token to the real server login route", async () => {
  const testHarness = harness(() => json({ ok: true }));
  const client = createApiClient({ fetch: testHarness.fetch, navigate: () => undefined });

  const result = await client.login("token-value");

  assert.equal(testHarness.calls[0]?.input, "/login");
  assert.equal(testHarness.calls[0]?.init?.method, "POST");
  assert.deepEqual(JSON.parse(String(testHarness.calls[0]?.init?.body)), { token: "token-value" });
  assert.equal(result.ok, true);
});

test("a 401 navigates to /login and throws a typed ApiError", async () => {
  const testHarness = harness(() => json({ error: "unauthorized" }, 401));
  const client = createApiClient({
    fetch: testHarness.fetch,
    navigate: (path) => testHarness.navigations.push(path),
  });

  await assert.rejects(client.metrics(), (error: unknown) => {
    assert.ok(error instanceof ApiError);
    assert.equal(error.status, 401);
    assert.equal(error.code, "unauthorized");
    return true;
  });
  assert.deepEqual(testHarness.navigations, [LOGIN_PATH]);
  assert.equal(LOGIN_PATH, "/login");
});

test("a non-401 failure preserves the server error code without navigating", async () => {
  const testHarness = harness(() => json({ error: "not_found" }, 404));
  const client = createApiClient({
    fetch: testHarness.fetch,
    navigate: (path) => testHarness.navigations.push(path),
  });

  await assert.rejects(client.session("missing"), (error: unknown) => {
    assert.ok(error instanceof ApiError);
    assert.equal(error.status, 404);
    assert.equal(error.code, "not_found");
    return true;
  });
  assert.deepEqual(testHarness.navigations, []);
});

test("a malformed error body falls back to http_error", async () => {
  const testHarness = harness(() => new Response("not json", { status: 500 }));
  const client = createApiClient({ fetch: testHarness.fetch, navigate: () => undefined });

  await assert.rejects(client.health(), (error: unknown) => {
    assert.ok(error instanceof ApiError);
    assert.equal(error.status, 500);
    assert.equal(error.code, "http_error");
    return true;
  });
});

/* --------------------------------------------------- store scope (card 004) */

test("the three query builders serialise the same store param", () => {
  const metrics = metricsPath({
    from: "2026-01-01",
    to: "2026-01-31",
    store: "agent-host",
    project: ["C:\\Work\\App"],
  });
  const metricsParams = new URLSearchParams(metrics.slice("/api/metrics?".length));
  assert.equal(metricsParams.get("store"), "agent-host");
  assert.deepEqual(metricsParams.getAll("project"), ["C:\\Work\\App"]);

  const sessions = sessionsPath({
    page: 2,
    pageSize: 25,
    store: "agent-host",
    project: "(no project)",
  });
  const sessionParams = new URLSearchParams(sessions.slice("/api/sessions?".length));
  assert.equal(sessionParams.get("store"), "agent-host");
  assert.equal(sessionParams.get("project"), "(no project)");

  assert.equal(groupsPath(), "/api/groups");
  assert.equal(groupsPath({}), "/api/groups");
  assert.equal(groupsPath({ store: "" }), "/api/groups");
  assert.equal(groupsPath({ store: " agent-host " }), "/api/groups?store=agent-host");

  // Absent/blank scopes stay byte-identical to the pre-card-004 routes.
  assert.equal(metricsPath({ store: "" }), "/api/metrics");
  assert.equal(sessionsPath({ store: "  " }), "/api/sessions?page=1&pageSize=50");
});

test("fetchStores() unwraps the /api/stores envelope", async () => {
  const payload = {
    stores: [
      { key: "editor-chat", label: "Editor chat", sessionCount: 4 },
      { key: "agent-host", label: "Agent Host db", sessionCount: 2 },
    ],
  };
  const testHarness = harness(() => json(payload));
  const client = createApiClient({ fetch: testHarness.fetch, navigate: () => undefined });

  const stores = await client.fetchStores();

  assert.equal(testHarness.calls[0]?.input, "/api/stores");
  assert.equal(testHarness.calls[0]?.init?.method, "GET");
  assert.deepEqual(stores, payload.stores);
});

test("createStoreScopedClient sends the shared store to all three surfaces", async () => {
  const testHarness = harness((call) => {
    if (call.input.startsWith("/api/metrics")) {
      return json({
        totals: { sessions: 0, requests: 0, activeDays: 0 },
        daily: [],
        models: [],
        timing: {
          totalElapsed: { count: 0, medianMs: null, p90Ms: null },
          waitMs: { count: 0, medianMs: null, p90Ms: null },
        },
        topSessions: [],
        scanDiagnostics: [],
        sessions: [],
        sessionsTruncated: false,
        sessionsTotal: 0,
      });
    }
    if (call.input.startsWith("/api/sessions")) {
      return json({ sessions: [], total: 0, page: 1, pageSize: 50 });
    }
    return json([]);
  });
  const base = createApiClient({ fetch: testHarness.fetch, navigate: () => undefined });
  const scoped = createStoreScopedClient(base, "agent-host");

  await scoped.metrics({ from: "2026-01-01", project: ["C:\\Work\\App"] });
  await scoped.sessions({ page: 2, project: "(no project)" });
  await scoped.groups();

  const urls = testHarness.calls.map((call) => call.input);
  assert.equal(urls.length, 3);
  for (const url of urls) {
    assert.ok(url.includes("store=agent-host"), `${url} must carry the shared store`);
  }
  assert.ok(urls[0]?.includes("from=2026-01-01"), "the Overview range is preserved");
  assert.ok(urls[0]?.includes("project=C%3A%5CWork%5CApp"));
  assert.ok(urls[1]?.includes("project=(no%20project)"), "the Sessions project axis composes");
});

test("the store scope returns the base client when unset and yields to an explicit store", async () => {
  const testHarness = harness((call) =>
    call.input.startsWith("/api/sessions")
      ? json({ sessions: [], total: 0, page: 1, pageSize: 50 })
      : json([]),
  );
  const base = createApiClient({ fetch: testHarness.fetch, navigate: () => undefined });

  assert.equal(createStoreScopedClient(base, undefined), base);
  assert.equal(createStoreScopedClient(base, ""), base);

  const scoped = createStoreScopedClient(base, "agent-host");
  await scoped.sessions({ store: "copilot-cli" });
  assert.ok(testHarness.calls[0]?.input.includes("store=copilot-cli"));
});
