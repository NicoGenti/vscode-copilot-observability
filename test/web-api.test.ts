import assert from "node:assert/strict";
import { test } from "node:test";

import {
  ApiError,
  createApiClient,
  digestPath,
  guardrailsPath,
  LOGIN_PATH,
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

test("session() encodes the id and hits the detail route", async () => {
  const testHarness = harness(() =>
    json({ session: { id: "a/b c" }, requests: [], metrics: null }),
  );
  const client = createApiClient({ fetch: testHarness.fetch, navigate: () => undefined });

  const detail = await client.session("a/b c");

  assert.equal(sessionPath("a/b c"), "/api/sessions/a%2Fb%20c");
  assert.equal(testHarness.calls[0]?.input, "/api/sessions/a%2Fb%20c");
  assert.equal(detail.requests.length, 0);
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
