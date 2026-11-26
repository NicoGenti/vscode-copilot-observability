import assert from "node:assert/strict";
import { copyFile, mkdir, mkdtemp, readFile, rm } from "node:fs/promises";
import { existsSync } from "node:fs";
import { tmpdir } from "node:os";
import { basename, dirname, join } from "node:path";
import { after, before, test } from "node:test";
import { fileURLToPath } from "node:url";

import { assertLoopbackHost, startServer, type RunningServer } from "../src/server/index.ts";

/**
 * Phase 4 server verification.
 *
 * Every scan targets a synthetic tree assembled from committed fixtures under
 * `test/fixtures/`; live VS Code storage is never read (DR-10). The server is
 * started in-process on `127.0.0.1:0` so tests never contend for a fixed port.
 */

const FIXTURES_ROOT = fileURLToPath(new URL("./fixtures/", import.meta.url));

const HASH_CLASS_A = "aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa";
const HASH_CLASS_B = "bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb";
const HASH_CORRUPT = "cccccccccccccccccccccccccccccccc";

const FIXTURE_TREE: ReadonlyArray<{ fixture: string; target: string }> = [
  {
    fixture: "schema-v3-class-a.json",
    target: `workspaceStorage/${HASH_CLASS_A}/chatSessions/schema-v3-class-a.json`,
  },
  {
    fixture: "schema-v3-class-b.jsonl",
    target: `workspaceStorage/${HASH_CLASS_B}/chatSessions/schema-v3-class-b.jsonl`,
  },
  {
    fixture: "corrupt/missing-fields.json",
    target: `workspaceStorage/${HASH_CORRUPT}/chatSessions/missing-fields.json`,
  },
  {
    fixture: "globalStorage/emptyWindowChatSessions/index.json",
    target: "globalStorage/emptyWindowChatSessions/index.json",
  },
];

const SESSION_CLASS_A = "11111111-1111-4111-8111-111111111111";
const SESSION_CLASS_B = "22222222-2222-4222-8222-222222222222";
const EXPECTED_SESSIONS = FIXTURE_TREE.length;

/** Strings that exist only inside the synthetic fixtures and must never leak. */
const RAW_FIXTURE_STRINGS = [
  "<synthetic title>",
  "<synthetic location>",
  "<synthetic requester>",
  "<synthetic responder>",
  "<synthetic empty window title>",
  "<synthetic prompt",
  "<synthetic response",
  "<synthetic future",
  "synthetic-agent",
];

const TOKEN_PREFIX = "vscode-copilot-observability-token-";
const TOKEN_PATTERN = /^[0-9a-f]{64}$/;

let tempRoot = "";
let scanRoot = "";
let uiDir = "";
let tokenDir = "";
let app: RunningServer;
let startupLog: string[] = [];
let sessionCookie = "";

before(async () => {
  tempRoot = await mkdtemp(join(tmpdir(), "vscode-copilot-server-"));
  scanRoot = join(tempRoot, "appdata", "Code", "User");
  uiDir = join(tempRoot, "dist", "ui");
  tokenDir = join(tempRoot, "tokens");
  await mkdir(tokenDir, { recursive: true });

  for (const entry of FIXTURE_TREE) {
    const destination = join(scanRoot, ...entry.target.split("/"));
    await mkdir(dirname(destination), { recursive: true });
    await copyFile(join(FIXTURES_ROOT, ...entry.fixture.split("/")), destination);
  }

  startupLog = [];
  app = await startServer({
    host: "127.0.0.1",
    port: 0,
    root: scanRoot,
    // Intentionally absent: exercises the "no built UI yet" behaviour.
    uiDir,
    tokenDir,
    log: (line) => startupLog.push(line),
  });
});

after(async () => {
  await app?.close();
  if (tempRoot.length > 0) {
    await rm(tempRoot, { recursive: true, force: true });
  }
});

interface RequestOptions {
  method?: string;
  body?: string;
  contentType?: string;
  cookie?: string;
}

async function request(path: string, options: RequestOptions = {}) {
  const headers: Record<string, string> = {};
  if (options.contentType !== undefined) headers["content-type"] = options.contentType;
  if (options.cookie !== undefined) headers.cookie = options.cookie;

  const response = await fetch(new URL(path, app.url), {
    method: options.method ?? "GET",
    headers,
    body: options.body,
    redirect: "manual",
  });
  const text = await response.text();
  return { response, text };
}

function assertNoRawFixtureStrings(text: string): void {
  for (const raw of RAW_FIXTURE_STRINGS) {
    assert.equal(text.includes(raw), false, `response leaked raw fixture string: ${raw}`);
  }
}

test("accepts exactly loopback bind values and resolves them to a literal IP", () => {
  const accepted: ReadonlyArray<readonly [string, string]> = [
    ["127.0.0.1", "127.0.0.1"],
    ["127.8.9.10", "127.8.9.10"],
    ["::1", "::1"],
    ["localhost", "127.0.0.1"],
    ["LOCALHOST", "127.0.0.1"],
    ["  LocalHost  ", "127.0.0.1"],
  ];
  for (const [input, expected] of accepted) {
    assert.equal(assertLoopbackHost(input), expected);
  }

  const rejected = [
    "0.0.0.0",
    "::",
    "0:0:0:0:0:0:0:1",
    "127.0.0.01",
    "127.000.0.001",
    "192.168.1.5",
    "10.0.0.1",
    "example.com",
    "127.0.0.1:4173",
    "",
  ];
  for (const host of rejected) {
    assert.throws(() => assertLoopbackHost(host), /loopback/, `expected "${host}" to be rejected`);
  }
});

test("fails startup loudly for a non-loopback HOST", async () => {
  for (const host of ["0.0.0.0", "::", "203.0.113.10", "public.example.com"]) {
    await assert.rejects(
      startServer({
        host,
        root: scanRoot,
        uiDir,
        tokenDir,
        log: () => undefined,
      }),
      /loopback/,
    );
  }
});

test("binding the localhost alias succeeds and the bound address is 127.0.0.1", async () => {
  const running = await startServer({
    host: "localhost",
    port: 0,
    root: scanRoot,
    uiDir,
    tokenDir,
    log: () => undefined,
  });

  try {
    assert.equal(running.host, "127.0.0.1");
    const address = running.server.address();
    assert.ok(typeof address === "object" && address !== null, "server must report a bound address");
    assert.equal(address.address, "127.0.0.1");
    assert.ok(running.url.startsWith("http://127.0.0.1:"), `unexpected url: ${running.url}`);
    assert.ok(running.port > 0, "an ephemeral port must be reported");
  } finally {
    await running.close();
  }
});

test("prints a ready login URL embedding the token once, plus the token-file fallback", async () => {
  assert.ok(existsSync(app.tokenFilePath), "token file must exist while running");
  assert.ok(basename(app.tokenFilePath).startsWith(TOKEN_PREFIX));

  const contents = await readFile(app.tokenFilePath, "utf8");
  assert.equal(contents.trim(), app.token);
  assert.match(app.token, TOKEN_PATTERN);

  const printed = startupLog.join("\n");
  const urlLine = startupLog.find((line) => line.startsWith("URL: "));
  assert.ok(urlLine !== undefined, "startup must print a ready-to-use login URL line");
  assert.equal(urlLine, `URL: ${app.url}/?token=${app.token}`);

  // Host and port are the bound loopback values, never the request string.
  const boundLoopback = /^URL: http:\/\/127\.0\.0\.1:(\d+)\/\?token=([0-9a-f]{64})$/;
  const match = boundLoopback.exec(urlLine);
  assert.ok(match !== null, `URL line must use the bound loopback host: ${urlLine}`);
  assert.equal(Number(match?.[1]), app.port);
  assert.equal(match?.[2], app.token);

  // The token is exposed exactly once — on the intended URL line only.
  assert.equal(printed.split(app.token).length - 1, 1, "the token must appear exactly once");
  assert.ok(printed.includes(app.tokenFilePath), "startup must keep printing the token file path");
  assert.ok(printed.includes("token file:"), "startup must label the token-file fallback");
  assert.ok(printed.includes("fallback"), "startup must mark the token file as the fallback");
});

test("rejects a wrong token without setting a cookie", async () => {
  const { response, text } = await request("/login", {
    method: "POST",
    contentType: "application/json",
    body: JSON.stringify({ token: "0".repeat(64) }),
  });
  assert.equal(response.status, 401);
  assert.equal(response.headers.get("set-cookie"), null);
  assert.deepEqual(JSON.parse(text), { error: "unauthorized" });
});

test("exchanges the token for an HttpOnly, SameSite=Strict session cookie", async () => {
  const { response } = await request("/login", {
    method: "POST",
    contentType: "application/json",
    body: JSON.stringify({ token: app.token }),
  });
  assert.equal(response.status, 200);

  const setCookie = response.headers.get("set-cookie");
  assert.ok(setCookie !== null);
  assert.match(setCookie, /HttpOnly/);
  assert.match(setCookie, /SameSite=Strict/);
  assert.match(setCookie, /Path=\//);
  assert.equal(/Secure/i.test(setCookie), false, "loopback http must not set Secure");
  assert.ok(setCookie.startsWith("session="), "cookie name must be session");

  sessionCookie = setCookie.split(";")[0] ?? "";
  const signature = sessionCookie.slice("session=".length);
  assert.equal(signature.length, 64);
  assert.notEqual(signature, app.token, "cookie must be an HMAC signature, not the raw token");
});

test("requires a valid session cookie on protected routes", async () => {
  const anonymous = await request("/api/health");
  assert.equal(anonymous.response.status, 401);
  assert.deepEqual(JSON.parse(anonymous.text), { error: "unauthorized" });

  const authorized = await request("/api/health", { cookie: sessionCookie });
  assert.equal(authorized.response.status, 200);
  assert.deepEqual(JSON.parse(authorized.text), {
    ok: true,
    sessions: EXPECTED_SESSIONS,
  });

  const tampered = `${sessionCookie.slice(0, -1)}${sessionCookie.endsWith("0") ? "1" : "0"}`;
  const forged = await request("/api/health", { cookie: tampered });
  assert.equal(forged.response.status, 401);
});

test("lists redacted sessions with page/pageSize paging", async () => {
  const first = await request("/api/sessions?page=1&pageSize=2", { cookie: sessionCookie });
  assert.equal(first.response.status, 200);
  const firstBody = JSON.parse(first.text) as {
    sessions: Array<{ id: string; title: string }>;
    total: number;
    page: number;
    pageSize: number;
  };
  assert.equal(firstBody.total, EXPECTED_SESSIONS);
  assert.equal(firstBody.page, 1);
  assert.equal(firstBody.pageSize, 2);
  assert.equal(firstBody.sessions.length, 2);
  for (const session of firstBody.sessions) {
    assert.match(session.title, /^(title [0-9a-f]{8}|untitled [0-9a-f]{8})$/);
  }
  assertNoRawFixtureStrings(first.text);

  const second = await request("/api/sessions?page=2&pageSize=3", { cookie: sessionCookie });
  const secondBody = JSON.parse(second.text) as { sessions: unknown[]; total: number };
  assert.equal(secondBody.sessions.length, 1);
  assert.equal(secondBody.total, EXPECTED_SESSIONS);

  const capped = await request("/api/sessions?pageSize=9999", { cookie: sessionCookie });
  const cappedBody = JSON.parse(capped.text) as { pageSize: number };
  assert.equal(cappedBody.pageSize, 500);
});

test("returns a redacted session trajectory with metrics, or 404", async () => {
  const detail = await request(`/api/sessions/${SESSION_CLASS_A}`, { cookie: sessionCookie });
  assert.equal(detail.response.status, 200);
  const body = JSON.parse(detail.text) as {
    session: { id: string; title: string };
    requests: Array<{ id: string; sessionId: string }>;
    metrics: { sessionId: string; requestCount: number };
  };
  assert.equal(body.session.id, SESSION_CLASS_A);
  assert.equal(body.requests.length, 1);
  assert.equal(body.requests[0]?.sessionId, SESSION_CLASS_A);
  assert.equal(body.metrics.sessionId, SESSION_CLASS_A);
  assert.equal(body.metrics.requestCount, 1);
  assertNoRawFixtureStrings(detail.text);

  const missing = await request("/api/sessions/does-not-exist", { cookie: sessionCookie });
  assert.equal(missing.response.status, 404);
  assert.deepEqual(JSON.parse(missing.text), { error: "not_found" });
});

test("returns numeric aggregate metrics", async () => {
  const { response, text } = await request("/api/metrics", { cookie: sessionCookie });
  assert.equal(response.status, 200);
  const metrics = JSON.parse(text) as {
    totals: { sessions: number; requests: number; activeDays: number };
    models: unknown[];
    daily: unknown[];
  };
  assert.equal(metrics.totals.sessions, EXPECTED_SESSIONS);
  assert.equal(typeof metrics.totals.requests, "number");
  assert.equal(typeof metrics.totals.activeDays, "number");
  assert.ok(Array.isArray(metrics.models));
  assert.ok(Array.isArray(metrics.daily));
  assertNoRawFixtureStrings(text);
});

test("exports redacted HTML, Markdown and JSON through the core exporters", async () => {
  const expectations = [
    { format: "html", extension: ".html", contentType: "text/html" },
    { format: "markdown", extension: ".md", contentType: "text/markdown" },
    { format: "json", extension: ".json", contentType: "application/json" },
  ] as const;

  for (const expected of expectations) {
    const { response, text } = await request("/api/export", {
      method: "POST",
      contentType: "application/json",
      cookie: sessionCookie,
      body: JSON.stringify({ format: expected.format }),
    });
    assert.equal(response.status, 200, `export ${expected.format} must succeed`);
    const envelope = JSON.parse(text) as {
      filename: string;
      contentType: string;
      body: string;
    };
    assert.ok(envelope.filename.endsWith(expected.extension));
    assert.ok(envelope.contentType.startsWith(expected.contentType));
    assert.ok(envelope.body.length > 0);
    assertNoRawFixtureStrings(envelope.body);

    if (expected.format === "json") {
      const payload = JSON.parse(envelope.body) as {
        formatVersion: number;
        sessions: unknown[];
      };
      assert.equal(payload.formatVersion, 1);
      assert.equal(payload.sessions.length, EXPECTED_SESSIONS);
    }
  }

  const scoped = await request("/api/export", {
    method: "POST",
    contentType: "application/json",
    cookie: sessionCookie,
    body: JSON.stringify({ format: "json", scope: "session", sessionId: SESSION_CLASS_B }),
  });
  assert.equal(scoped.response.status, 200);
  const scopedEnvelope = JSON.parse(scoped.text) as { body: string };
  const scopedPayload = JSON.parse(scopedEnvelope.body) as { sessions: Array<{ id: string }> };
  assert.equal(scopedPayload.sessions.length, 1);
  assert.equal(scopedPayload.sessions[0]?.id, SESSION_CLASS_B);
});

test("boots the static shell unauthenticated and keeps every data route gated", async () => {
  const shell = await request("/login");
  assert.equal(shell.response.status, 200);
  assert.match(shell.response.headers.get("content-type") ?? "", /text\/html/);
  assert.match(shell.text, /Sign in/);

  // DR-6: the shell and its hashed assets are public so the SPA can render the
  // login screen (and consume a ready-login URL token) before a cookie exists.
  // With no dist/ui in the test, these requests are a clean 404 — never a 401
  // that would stop the SPA from ever booting.
  for (const path of ["/", "/?token=deadbeef", "/ui/assets/app.js"]) {
    const anonymous = await request(path);
    assert.equal(anonymous.response.status, 404, `${path} must not expose data`);
    assert.deepEqual(JSON.parse(anonymous.text), { error: "not_found" });
  }

  // Data routes stay behind the session cookie.
  const anonymousApi = await request("/api/health");
  assert.equal(anonymousApi.response.status, 401);
  assert.deepEqual(JSON.parse(anonymousApi.text), { error: "unauthorized" });

  const rootWithCookie = await request("/", { cookie: sessionCookie });
  assert.equal(rootWithCookie.response.status, 404);
  assert.deepEqual(JSON.parse(rootWithCookie.text), { error: "not_found" });
});

test("returns 404 for unknown API routes only after the auth check", async () => {
  const anonymous = await request("/api/unknown");
  assert.equal(anonymous.response.status, 401);
  assert.deepEqual(JSON.parse(anonymous.text), { error: "unauthorized" });

  const authorized = await request("/api/unknown", { cookie: sessionCookie });
  assert.equal(authorized.response.status, 404);
  assert.deepEqual(JSON.parse(authorized.text), { error: "not_found" });
});

test("rejects request bodies over 1 MB with 413", async () => {
  const oversized = "x".repeat(1024 * 1024 + 1);
  const { response, text } = await request("/login", {
    method: "POST",
    contentType: "application/json",
    body: JSON.stringify({ token: oversized }),
  });
  assert.equal(response.status, 413);
  assert.deepEqual(JSON.parse(text), { error: "payload_too_large" });
});

test("shutdown closes the server and deletes the token file", async () => {
  assert.ok(existsSync(app.tokenFilePath));
  await app.close();
  assert.equal(existsSync(app.tokenFilePath), false, "token file must be removed on shutdown");
});
