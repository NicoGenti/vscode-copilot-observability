import assert from "node:assert/strict";
import { copyFile, mkdir, mkdtemp, readFile, readdir, rm, symlink, writeFile } from "node:fs/promises";
import { existsSync } from "node:fs";
import { createServer as createHttpServer } from "node:http";
import { connect as netConnect } from "node:net";
import { homedir, tmpdir } from "node:os";
import { DatabaseSync } from "node:sqlite";
import { basename, dirname, join } from "node:path";
import { after, before, test } from "node:test";
import { fileURLToPath } from "node:url";

import {
  configureRedaction,
  DEFAULT_GUARDRAILS,
  getRedactionRunSecret,
  sessionProjectKey,
  STORE_KEYS,
  STORE_LABELS,
  type NormalizedScan,
} from "../src/core/index.ts";
import {
  assertLoopbackHost,
  defaultTokenDir,
  startServer,
  type RunningServer,
} from "../src/server/index.ts";
import {
  createRequestHandler,
  projectGroupKey,
  SESSION_COOKIE_NAME,
  signSessionToken,
} from "../src/server/routes.ts";

/**
 * Server API verification (card 002 Phase 4 plus the v1 surface).
 *
 * Every scan targets a synthetic tree assembled from committed fixtures and
 * runtime-generated snapshots under a temporary directory; live VS Code storage
 * is never read (DR-10). The server is started in-process on `127.0.0.1:0` so
 * tests never contend for a fixed port.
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
const SESSION_EMPTY_WINDOW = "44444444-4444-4444-8444-444444444444";

/** `src/web/lib/apiTypes.ts`, read only to pin the hand-written mirror (DR-13). */
const WEB_API_TYPES_PATH = fileURLToPath(
  new URL("../src/web/lib/apiTypes.ts", import.meta.url),
);

// Generated synthetic sessions (Phase 4): controlled project paths, dates,
// token totals and child links so sorting/grouping/rescan are observable.
const HASH_PROJECT_ALPHA = "generated-alpha";
const HASH_PROJECT_ALPHA_LOWER = "generated-alpha-lower";
const HASH_PROJECT_BETA = "generated-beta";
const HASH_NO_PROJECT = "generated-noproject";
const PROJECT_ALPHA = "C:\\synthetic\\projects\\alpha";
/** Same folder, drive letter in the other case (H3: one group, one filter). */
const PROJECT_ALPHA_LOWER = "c:\\synthetic\\projects\\alpha";
const PROJECT_BETA = "C:\\synthetic\\projects\\beta space";

const GENERATED_ALPHA_PARENT = "aaaa1111-1111-4111-8111-111111111111";
const GENERATED_ALPHA_CHILD = "aaaa2222-2222-4222-8222-222222222222";
const GENERATED_ALPHA_LOWER = "aaaa3333-3333-4333-8333-333333333333";
const GENERATED_BETA = "bbbb1111-1111-4111-8111-333333333333";
const GENERATED_NO_PROJECT = "dddd1111-1111-4111-8111-444444444444";
const GENERATED_TOKEN_LOW = "eeee1111-1111-4111-8111-555555555555";
const GENERATED_TOKEN_HIGH = "eeee2222-2222-4222-8222-666666666666";
/** Raw storage child id that is NOT id-shaped: H1 must hash it before egress. */
const UNRESOLVED_CHILD_ID = "unresolved child id with spaces";

const GENERATED_SESSION_COUNT = 7;
const EXPECTED_SESSIONS = FIXTURE_TREE.length + GENERATED_SESSION_COUNT;

/** Case-folded group key, mirroring the server's `projectGroupKey` (H3). */
function groupKeyOf(projectPath: string | null): string {
  return projectPath === null
    ? "(no project)"
    : projectPath
        .trim()
        .replace(/[\\/]+$/, "")
        .toLowerCase();
}

test("server project key and the core metrics key share one fold (F1 drift)", () => {
  const paths = [
    "C:\\Work\\Alpha",
    "c:\\work\\alpha",
    " C:\\Work\\Alpha\\ ",
    "C:/Work/Alpha/",
    "C:\\Work\\Alpha\\\\",
    "\\\\server\\share\\Project",
    "\\\\SERVER\\Share\\Project\\\\",
    "/home/user/project",
    "/home/user/project///",
    " /home/user/project ",
  ];
  for (const path of paths) {
    assert.equal(
      projectGroupKey(path),
      sessionProjectKey(path),
      `${path} must fold identically on the server and in core`,
    );
  }
  assert.equal(sessionProjectKey(null), "(no project)");
});

/**
 * Raw strings that exist only inside the synthetic fixtures and must never
 * leak. Session titles are deliberately absent since the 2026-11-27 posture
 * shows short user labels verbatim; every other free-form field stays keyed.
 */
const RAW_FIXTURE_STRINGS = [
  "<synthetic location>",
  "<synthetic requester>",
  "<synthetic responder>",
  "<synthetic prompt",
  "<synthetic response",
  "<synthetic future",
  // Card 017 Phase 1: `synthetic-agent` (`result.metadata.agentId`) is now a
  // structural agent id in the payload and is no longer a forbidden string.
  "<generated location>",
  "<generated requester>",
  "<generated responder>",
];

/**
 * Identity fields only (card 009 Phase 6): chat content is now INCLUDED in
 * exports by default, so the prompt/response probes moved out of this list.
 */
const IDENTITY_FIXTURE_STRINGS = [
  "<synthetic location>",
  "<synthetic requester>",
  "<synthetic responder>",
  "<synthetic future",
  // Card 017 Phase 1: `synthetic-agent` is a structural agent id now.
  "<generated location>",
  "<generated requester>",
  "<generated responder>",
];

const TOKEN_PREFIX = "vscode-copilot-observability-token-";
const TOKEN_PATTERN = /^[0-9a-f]{64}$/;

interface GeneratedRequestSpec {
  requestId: string;
  timestamp: number;
  modelId: string;
  /** Spawned session hint (`result.metadata.toolSpecificData.sessionId`). */
  childSessionId?: string;
}

interface GeneratedSnapshotSpec {
  sessionId: string;
  title: string;
  creationDate: number;
  lastMessageDate: number;
  workspaceHash: string;
  fileName: string;
  requests: GeneratedRequestSpec[];
}

interface GeneratedUsageSpec {
  sessionId: string;
  title: string;
  creationDate: number;
  workspaceHash: string;
  fileName: string;
  requestId: string;
  timestamp: number;
  modelId: string;
  promptTokens: number;
  outputTokens: number;
}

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

  await writeGeneratedFixtures();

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

async function writeGeneratedFixtures(): Promise<void> {
  await writeWorkspaceDescriptor(HASH_PROJECT_ALPHA, PROJECT_ALPHA);
  await writeWorkspaceDescriptor(HASH_PROJECT_ALPHA_LOWER, PROJECT_ALPHA_LOWER);
  await writeWorkspaceDescriptor(HASH_PROJECT_BETA, PROJECT_BETA);

  await writeClassASnapshot({
    sessionId: GENERATED_ALPHA_PARENT,
    title: "generated alpha parent",
    creationDate: 1740000000000,
    lastMessageDate: 1740000900000,
    workspaceHash: HASH_PROJECT_ALPHA,
    fileName: "generated-alpha-parent.json",
    requests: [
      {
        requestId: "gen-alpha-1",
        timestamp: 1740000000000,
        modelId: "gen-alpha-model",
        childSessionId: GENERATED_ALPHA_CHILD,
      },
      {
        requestId: "gen-alpha-2",
        timestamp: 1740000300000,
        modelId: "gen-alpha-model",
        childSessionId: UNRESOLVED_CHILD_ID,
      },
      { requestId: "gen-alpha-3", timestamp: 1740000900000, modelId: "gen-alpha-alt" },
    ],
  });

  await writeClassASnapshot({
    sessionId: GENERATED_ALPHA_CHILD,
    title: "generated alpha child",
    creationDate: 1740000400000,
    lastMessageDate: 1740001200000,
    workspaceHash: HASH_PROJECT_ALPHA,
    fileName: "generated-alpha-child.json",
    requests: [{ requestId: "gen-child-1", timestamp: 1740001200000, modelId: "gen-alpha-model" }],
  });

  await writeClassASnapshot({
    sessionId: GENERATED_ALPHA_LOWER,
    title: "generated alpha lower drive",
    creationDate: 1740000500000,
    lastMessageDate: 1740001500000,
    workspaceHash: HASH_PROJECT_ALPHA_LOWER,
    fileName: "generated-alpha-lower.json",
    requests: [
      { requestId: "gen-alpha-lower-1", timestamp: 1740001500000, modelId: "gen-alpha-model" },
    ],
  });

  await writeClassASnapshot({
    sessionId: GENERATED_BETA,
    title: "generated beta",
    creationDate: 1740002000000,
    lastMessageDate: 1740002600000,
    workspaceHash: HASH_PROJECT_BETA,
    fileName: "generated-beta.json",
    requests: [
      { requestId: "gen-beta-1", timestamp: 1740002000000, modelId: "gen-beta-a" },
      { requestId: "gen-beta-2", timestamp: 1740002600000, modelId: "gen-beta-b" },
    ],
  });

  await writeClassASnapshot({
    sessionId: GENERATED_NO_PROJECT,
    title: "generated no project",
    creationDate: 1740003000000,
    lastMessageDate: 1740003300000,
    workspaceHash: HASH_NO_PROJECT,
    fileName: "generated-no-project.json",
    requests: [{ requestId: "gen-none-1", timestamp: 1740003300000, modelId: "gen-none-model" }],
  });

  await writeClassBUsage({
    sessionId: GENERATED_TOKEN_LOW,
    title: "generated token low",
    creationDate: 1740004000000,
    workspaceHash: HASH_PROJECT_BETA,
    fileName: "generated-token-low.jsonl",
    requestId: "gen-token-low-1",
    timestamp: 1740004100000,
    modelId: "gen-token-model",
    promptTokens: 100,
    outputTokens: 200,
  });

  await writeClassBUsage({
    sessionId: GENERATED_TOKEN_HIGH,
    title: "generated token high",
    creationDate: 1740005000000,
    workspaceHash: HASH_PROJECT_ALPHA,
    fileName: "generated-token-high.jsonl",
    requestId: "gen-token-high-1",
    timestamp: 1740005100000,
    modelId: "gen-token-model",
    promptTokens: 600,
    outputTokens: 300,
  });
}

async function buildSqliteFixture(absolutePath: string, script: string): Promise<void> {
  await mkdir(dirname(absolutePath), { recursive: true });
  const db = new DatabaseSync(absolutePath);
  try {
    db.exec(await readFile(join(FIXTURES_ROOT, script), "utf8"));
  } finally {
    db.close();
  }
}

async function writeWorkspaceDescriptor(workspaceHash: string, projectPath: string): Promise<void> {
  const destination = join(scanRoot, "workspaceStorage", workspaceHash, "workspace.json");
  await mkdir(dirname(destination), { recursive: true });
  await writeFile(destination, `${JSON.stringify({ folder: projectPath })}\n`, "utf8");
}

async function writeClassASnapshot(spec: GeneratedSnapshotSpec): Promise<void> {
  const snapshot = {
    __schemaVersion: 3,
    version: 3,
    sessionId: spec.sessionId,
    creationDate: spec.creationDate,
    lastMessageDate: spec.lastMessageDate,
    customTitle: spec.title,
    isImported: false,
    initialLocation: "<generated location>",
    requesterUsername: "<generated requester>",
    responderUsername: "<generated responder>",
    requests: spec.requests.map((request) => ({
      requestId: request.requestId,
      timestamp: request.timestamp,
      modelId: request.modelId,
      result: {
        timings: { firstProgress: 10, totalElapsed: 1_000 },
        metadata:
          request.childSessionId === undefined
            ? { toolCallRounds: [] }
            : { toolCallRounds: [], toolSpecificData: { sessionId: request.childSessionId } },
      },
      timeSpentWaiting: 5,
    })),
  };

  const destination = join(
    scanRoot,
    "workspaceStorage",
    spec.workspaceHash,
    "chatSessions",
    spec.fileName,
  );
  await mkdir(dirname(destination), { recursive: true });
  await writeFile(destination, `${JSON.stringify(snapshot, null, 2)}\n`, "utf8");
}

async function writeClassBUsage(spec: GeneratedUsageSpec): Promise<void> {
  const root = {
    kind: 0,
    v: {
      __schemaVersion: 3,
      version: 3,
      sessionId: spec.sessionId,
      creationDate: spec.creationDate,
      customTitle: spec.title,
      isImported: false,
      initialLocation: "<generated location>",
      requesterUsername: "<generated requester>",
      responderUsername: "<generated responder>",
      requests: [],
    },
  };
  const patch = {
    kind: 2,
    v: [
      {
        requestId: spec.requestId,
        timestamp: spec.timestamp,
        modelId: spec.modelId,
        timeSpentWaiting: 7,
        result: {
          timings: { firstProgress: 12, totalElapsed: 1_500 },
          metadata: {
            promptTokens: spec.promptTokens,
            outputTokens: spec.outputTokens,
            summaries: [],
          },
        },
      },
    ],
  };

  const destination = join(
    scanRoot,
    "workspaceStorage",
    spec.workspaceHash,
    "chatSessions",
    spec.fileName,
  );
  await mkdir(dirname(destination), { recursive: true });
  await writeFile(destination, `${JSON.stringify(root)}\n${JSON.stringify(patch)}\n`, "utf8");
}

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

/**
 * Raw TCP upload helper for the destroy-on-cross pins (card 010 Phase 8). The
 * `node:http` client destroys the request when the server closes mid-upload, so
 * this reads the raw response off a `net` socket instead: that is exactly what a
 * client sees on the wire. Writes a large body in 64 KiB frames, waiting for
 * `drain` between writes, and counts the bytes the client could hand off. That
 * count is the deterministic upper bound on what the server consumed: once the
 * server answers 413 at the crossing and closes, the rest can never be written.
 * No wall-clock assertions — resolution is driven purely by socket events.
 */
interface OversizeUploadResult {
  status: number;
  text: string;
  sentBytes: number;
  closed: boolean;
}

function slowOversizeUpload(
  path: string,
  body: Buffer,
  chunked: boolean,
): Promise<OversizeUploadResult> {
  const url = new URL(path, app.url);
  return new Promise((resolvePromise, rejectPromise) => {
    const socket = netConnect(Number(url.port), url.hostname);
    let raw = "";
    let sentBytes = 0;
    let settled = false;

    const finish = (closed: boolean): void => {
      if (settled) return;
      settled = true;
      const match = /^HTTP\/1\.1 (\d{3})/.exec(raw);
      const separator = raw.indexOf("\r\n\r\n");
      const text = separator === -1 ? "" : raw.slice(separator + 4);
      socket.destroy();
      resolvePromise({ status: match === null ? 0 : Number(match[1]), text, sentBytes, closed });
    };

    socket.setEncoding("latin1");
    socket.on("data", (chunk: string) => {
      raw += chunk;
    });
    socket.on("close", () => finish(true));
    socket.on("error", (error: NodeJS.ErrnoException) => {
      // A reset after the response bytes arrived is still a delivered 413.
      if (raw.length > 0) {
        finish(true);
        return;
      }
      if (!settled) {
        settled = true;
        rejectPromise(
          new Error(`upload failed before any response arrived (${error.code ?? error.message})`),
        );
      }
    });

    socket.on("connect", () => {
      const head = [
        `POST ${url.pathname}${url.search} HTTP/1.1`,
        `Host: ${url.host}`,
        "Content-Type: application/json",
        chunked ? "Transfer-Encoding: chunked" : `Content-Length: ${body.length}`,
        "",
        "",
      ].join("\r\n");
      socket.write(head);

      const chunkSize = 64 * 1024;
      let offset = 0;
      const pump = (): void => {
        while (!settled && offset < body.length) {
          const next = body.subarray(offset, offset + chunkSize);
          offset += next.length;
          sentBytes += next.length;
          const frame = chunked
            ? Buffer.concat([
                Buffer.from(`${next.length.toString(16)}\r\n`, "latin1"),
                next,
                Buffer.from("\r\n", "latin1"),
              ])
            : next;
          if (!socket.write(frame)) {
            socket.once("drain", pump);
            return;
          }
        }
        if (!settled && chunked && offset >= body.length) socket.write("0\r\n\r\n");
      };
      pump();
    });
  });
}

function assertNoRawFixtureStrings(text: string): void {
  for (const raw of RAW_FIXTURE_STRINGS) {
    assert.equal(text.includes(raw), false, `response leaked raw fixture string: ${raw}`);
  }
}

interface SessionPayload {
  id: string;
  projectPath: string | null;
  title: string;
  createdAt: number | null;
  lastActivityAt: number | null;
  requestCount: number;
  modelIds: string[];
  tokenTotal: number | null;
  parentId: string | null;
  childIds: string[];
}

type SortKey = "lastActivityAt" | "createdAt" | "requestCount" | "title" | "tokens" | "model";
type Direction = "asc" | "desc";

const SORT_KEYS: readonly SortKey[] = [
  "lastActivityAt",
  "createdAt",
  "requestCount",
  "title",
  "tokens",
  "model",
];

interface SessionsBody {
  sessions: SessionPayload[];
  total: number;
  page: number;
  pageSize: number;
}

async function fetchSessions(query: string): Promise<SessionsBody> {
  const { response, text } = await request(`/api/sessions?pageSize=500${query}`, {
    cookie: sessionCookie,
  });
  assert.equal(response.status, 200);
  return JSON.parse(text) as SessionsBody;
}

async function fetchPage(
  sort: SortKey,
  direction: Direction,
  page: number,
  pageSize: number,
): Promise<SessionsBody> {
  const { response, text } = await request(
    `/api/sessions?sort=${sort}&direction=${direction}&page=${page}&pageSize=${pageSize}`,
    { cookie: sessionCookie },
  );
  assert.equal(response.status, 200);
  return JSON.parse(text) as SessionsBody;
}

function sortValue(session: SessionPayload, sort: SortKey): number | string | null {
  switch (sort) {
    case "lastActivityAt":
      return session.lastActivityAt;
    case "createdAt":
      return session.createdAt;
    case "requestCount":
      return session.requestCount;
    case "title":
      return session.title;
    case "tokens":
      return session.tokenTotal;
    case "model":
      return session.modelIds.join(",");
  }
}

/** Asserts null keys are last and non-null keys follow `direction`, id tie-break. */
function assertOrdered(
  sessions: readonly SessionPayload[],
  sort: SortKey,
  direction: Direction,
): void {
  let nullSeen = false;
  for (let index = 0; index < sessions.length; index += 1) {
    const current = sessions[index];
    assert.ok(current !== undefined);
    const value = sortValue(current, sort);
    if (value === null) {
      nullSeen = true;
      continue;
    }
    assert.equal(nullSeen, false, `${sort} ${direction}: a non-null key follows a null key`);
    if (index === 0) continue;

    const previous = sessions[index - 1];
    assert.ok(previous !== undefined);
    const previousValue = sortValue(previous, sort);
    assert.notEqual(previousValue, null, `${sort} ${direction}: null key was not last`);

    const compared =
      typeof previousValue === "string" && typeof value === "string"
        ? previousValue.localeCompare(value)
        : (previousValue as number) - (value as number);
    if (compared === 0) {
      assert.ok(
        previous.id.localeCompare(current.id) < 0,
        `${sort} ${direction}: ties must be broken by id ascending`,
      );
      continue;
    }
    assert.ok(
      direction === "asc" ? compared < 0 : compared > 0,
      `${sort} ${direction}: ${previous.id} -> ${current.id} is out of order`,
    );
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
    assert.ok(
      typeof address === "object" && address !== null,
      "server must report a bound address",
    );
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

/**
 * Audit fingerprint `token-file-0600-mode-windows-unenforced-tmpdir-acl`: the
 * default token location is user-profile-contained, never the shared OS temp
 * dir. Pure resolution only — nothing is created (DR-10: no profile writes).
 */
test("defaultTokenDir resolves inside the user profile without touching the disk", () => {
  assert.equal(defaultTokenDir(), join(homedir(), ".vscode-copilot-observability"));
});

test("startup creates the injected token directory recursively before writing", async () => {
  const nestedTokenDir = join(tempRoot, "nested", "profile", "tokens");
  const lines: string[] = [];
  const running = await startServer({
    host: "127.0.0.1",
    port: 0,
    root: scanRoot,
    uiDir,
    tokenDir: nestedTokenDir,
    log: (line) => lines.push(line),
  });

  try {
    assert.equal(existsSync(nestedTokenDir), true, "startup must create the token directory");
    assert.equal(dirname(running.tokenFilePath), nestedTokenDir);
    const contents = await readFile(running.tokenFilePath, "utf8");
    assert.equal(contents.trim(), running.token);
    const printed = lines.join("\n");
    assert.ok(printed.includes(`token dir: ${nestedTokenDir}`), "startup must log the token dir");
    assert.ok(printed.includes("caller-provided"), "an injected tokenDir is caller-owned");
  } finally {
    await running.close();
  }

  assert.equal(existsSync(running.tokenFilePath), false, "token file must be removed on close");
  assert.equal(existsSync(nestedTokenDir), true, "shutdown must not remove the caller directory");
});

/**
 * Register notes 27/28 (owner-approved 2026-12-02): the token file is created
 * with an exclusive flag and the cleanup only ever removes a file THIS run
 * created. A pre-existing file at the injected `tokenDir` path makes mkdir fail
 * with EEXIST: startup must reject with the preserved error, never bind, and
 * never touch the unrelated file.
 */
test("startup fails closed when the token directory path is already a file (EEXIST)", async () => {
  const collidingPath = join(tempRoot, "token-dir-collision");
  await writeFile(collidingPath, "not a directory", "utf8");
  const lines: string[] = [];
  try {
    await assert.rejects(
      startServer({
        host: "127.0.0.1",
        port: 0,
        root: scanRoot,
        uiDir,
        tokenDir: collidingPath,
        log: (line) => lines.push(line),
      }),
      (error: unknown) => {
        assert.equal(
          (error as NodeJS.ErrnoException).code,
          "EEXIST",
          "the original filesystem error must be preserved through the cleanup",
        );
        return true;
      },
    );
    assert.deepEqual(lines, [], "no ready/login line may be logged after a failed token write");
    assert.equal(existsSync(collidingPath), true, "the colliding path must not be unlinked");
  } finally {
    await rm(collidingPath, { force: true });
  }
});

/**
 * HIGH-1 regression pin: the exclusive `wx` create can also fail with EEXIST
 * when a foreign file already occupies the injected token file name. That is a
 * refusal, not a file this run created, so the fail-closed cleanup must leave
 * it byte-identical on disk (pre-fix the unconditional unlink deleted it).
 */
test("startup fails closed when the token file already exists, preserving the foreign file (EEXIST)", async () => {
  const tokenDir = join(tempRoot, "token-file-collision");
  await mkdir(tokenDir, { recursive: true });
  const foreignName = "foreign-token.txt";
  const foreignPath = join(tokenDir, foreignName);
  const foreignContents = "FOREIGN-TOKEN-DO-NOT-DELETE\n";
  await writeFile(foreignPath, foreignContents, "utf8");
  const lines: string[] = [];
  try {
    await assert.rejects(
      startServer({
        host: "127.0.0.1",
        port: 0,
        root: scanRoot,
        uiDir,
        tokenDir,
        tokenFileName: foreignName,
        log: (line) => lines.push(line),
      }),
      (error: unknown) => {
        assert.equal(
          (error as NodeJS.ErrnoException).code,
          "EEXIST",
          "the original filesystem error must be preserved through the cleanup",
        );
        return true;
      },
    );
    assert.deepEqual(lines, [], "no ready/login line may be logged after a refused token write");
    assert.equal(
      await readFile(foreignPath, "utf8"),
      foreignContents,
      "the foreign file must not be unlinked or truncated by the fail-closed cleanup",
    );
  } finally {
    await rm(tokenDir, { recursive: true, force: true });
  }
});

test("a listen failure after the token write removes the token file (write→listen wrap)", async () => {
  const firstDir = join(tempRoot, "wrap-first-tokens");
  const secondDir = join(tempRoot, "wrap-second-tokens");
  const first = await startServer({
    host: "127.0.0.1",
    port: 0,
    root: scanRoot,
    uiDir,
    tokenDir: firstDir,
    log: () => undefined,
  });
  try {
    await assert.rejects(
      startServer({
        host: "127.0.0.1",
        port: first.port,
        root: scanRoot,
        uiDir,
        tokenDir: secondDir,
        log: () => undefined,
      }),
      (error: unknown) => {
        assert.equal((error as NodeJS.ErrnoException).code, "EADDRINUSE");
        return true;
      },
    );
    assert.deepEqual(
      await readdir(secondDir),
      [],
      "a token file written before a failed listen must be unlinked",
    );
  } finally {
    await first.close();
  }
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
    assert.ok(session.title.length > 0, "every fixture session carries a short title label");
  }
  assertNoRawFixtureStrings(first.text);

  const second = await request("/api/sessions?page=2&pageSize=3", { cookie: sessionCookie });
  const secondBody = JSON.parse(second.text) as { sessions: unknown[]; total: number };
  assert.equal(secondBody.sessions.length, Math.min(3, EXPECTED_SESSIONS - 3));
  assert.equal(secondBody.total, EXPECTED_SESSIONS);

  const capped = await request("/api/sessions?pageSize=9999", { cookie: sessionCookie });
  const cappedBody = JSON.parse(capped.text) as { pageSize: number };
  assert.equal(cappedBody.pageSize, 500);
});

test("keeps the v1 id order when neither sort nor direction is supplied", async () => {
  const full = await fetchSessions("");
  assert.equal(full.total, EXPECTED_SESSIONS);
  const ids = full.sessions.map((session) => session.id);
  assert.deepEqual(
    ids,
    [...ids].sort((left, right) => left.localeCompare(right)),
  );
});

test("sorts the full list before slicing for every sort key and direction", async () => {
  const pageSize = 3;
  for (const sort of SORT_KEYS) {
    for (const direction of ["asc", "desc"] as const) {
      const full = await fetchSessions(`&sort=${sort}&direction=${direction}`);
      assert.equal(full.total, EXPECTED_SESSIONS);
      assert.equal(full.sessions.length, EXPECTED_SESSIONS);
      assertOrdered(full.sessions, sort, direction);

      // Walk every page and prove the concatenation equals the full sorted list.
      const pageCount = Math.ceil(full.total / pageSize);
      const paged: SessionPayload[] = [];
      for (let page = 1; page <= pageCount; page += 1) {
        const body = await fetchPage(sort, direction, page, pageSize);
        assert.equal(body.total, full.total);
        assert.equal(body.page, page);
        assert.equal(body.pageSize, pageSize);
        const expectedSlice = full.sessions.slice((page - 1) * pageSize, page * pageSize);
        assert.deepEqual(
          body.sessions.map((session) => session.id),
          expectedSlice.map((session) => session.id),
          `${sort} ${direction} page ${page} must equal the corresponding full-list slice`,
        );
        paged.push(...body.sessions);
      }
      assert.deepEqual(
        paged.map((session) => session.id),
        full.sessions.map((session) => session.id),
      );
    }
  }

  // Spot-check the token order: usage-bearing sessions first, nulls last.
  const tokensDesc = await fetchSessions("&sort=tokens&direction=desc");
  assert.deepEqual(
    tokensDesc.sessions.slice(0, 3).map((session) => session.id),
    [SESSION_CLASS_B, GENERATED_TOKEN_HIGH, GENERATED_TOKEN_LOW],
  );
});

test("null-valued sort keys always sort last in both directions", async () => {
  for (const sort of ["lastActivityAt", "createdAt", "tokens"] as const) {
    for (const direction of ["asc", "desc"] as const) {
      const full = await fetchSessions(`&sort=${sort}&direction=${direction}`);
      const values = full.sessions.map((session) => sortValue(session, sort));
      const firstNull = values.indexOf(null);
      assert.ok(firstNull > 0, `${sort}: expected at least one non-null key before the nulls`);
      assert.ok(
        values.slice(firstNull).every((value) => value === null),
        `${sort} ${direction}: null keys must be contiguous at the end`,
      );
      const nullIds = full.sessions.slice(firstNull).map((session) => session.id);
      assert.deepEqual(
        nullIds,
        [...nullIds].sort((left, right) => left.localeCompare(right)),
      );
    }
  }
});

test("ascending and descending mirror each other for unique numeric keys", async () => {
  for (const sort of ["lastActivityAt", "createdAt"] as const) {
    const asc = await fetchSessions(`&sort=${sort}&direction=asc`);
    const desc = await fetchSessions(`&sort=${sort}&direction=desc`);
    const ascNonNull = asc.sessions
      .filter((session) => sortValue(session, sort) !== null)
      .map((session) => session.id);
    const descNonNull = desc.sessions
      .filter((session) => sortValue(session, sort) !== null)
      .map((session) => session.id);
    assert.deepEqual(ascNonNull, [...descNonNull].reverse());
  }
});

test("rejects unknown sort and direction values with a structural 400", async () => {
  const cases: ReadonlyArray<readonly [string, string]> = [
    ["sort=bogus", "invalid_sort"],
    ["sort=TokenTotals", "invalid_sort"],
    ["sort=", "invalid_sort"],
    ["direction=up", "invalid_direction"],
    ["direction=", "invalid_direction"],
  ];
  for (const [query, code] of cases) {
    const { response, text } = await request(`/api/sessions?${query}`, { cookie: sessionCookie });
    assert.equal(response.status, 400, `${query} must be rejected`);
    assert.deepEqual(JSON.parse(text), { error: code });
  }
});

test("groups sessions by project path with accurate counts and (no project) last", async () => {
  const [groupsResponse, sessionsResponse] = await Promise.all([
    request("/api/groups", { cookie: sessionCookie }),
    request("/api/sessions?pageSize=500", { cookie: sessionCookie }),
  ]);
  assert.equal(groupsResponse.response.status, 200);
  const groups = JSON.parse(groupsResponse.text) as Array<{
    key: string;
    projectPath: string | null;
    sessionCount: number;
    firstActivityAt: number | null;
    lastActivityAt: number | null;
    sessionIds: string[];
  }>;
  const sessions = (JSON.parse(sessionsResponse.text) as SessionsBody).sessions;

  assert.equal(
    groups.reduce((total, group) => total + group.sessionCount, 0),
    EXPECTED_SESSIONS,
  );

  const last = groups[groups.length - 1];
  assert.ok(last !== undefined);
  assert.equal(last.key, "(no project)");
  assert.equal(last.projectPath, null);

  const paths = groups
    .map((group) => group.projectPath)
    .filter((path): path is string => path !== null);
  assert.deepEqual(
    paths,
    [...paths].sort((left, right) => left.localeCompare(right)),
  );

  for (const group of groups) {
    const expected = sessions.filter((session) => groupKeyOf(session.projectPath) === group.key);
    assert.equal(group.sessionCount, expected.length, `${group.key}: count mismatch`);
    assert.equal(group.sessionIds.length, expected.length);
    assert.deepEqual(
      group.sessionIds,
      expected.map((session) => session.id).sort((left, right) => left.localeCompare(right)),
    );
    const activities = expected
      .map((session) => session.lastActivityAt)
      .filter((value): value is number => value !== null);
    assert.equal(group.firstActivityAt, activities.length === 0 ? null : Math.min(...activities));
    assert.equal(group.lastActivityAt, activities.length === 0 ? null : Math.max(...activities));
  }

  const alpha = groups.find((group) => group.projectPath === PROJECT_ALPHA);
  const beta = groups.find((group) => group.projectPath === PROJECT_BETA);
  assert.ok(alpha !== undefined);
  assert.equal(alpha.sessionCount, 4);
  assert.equal(alpha.key, groupKeyOf(PROJECT_ALPHA));
  assert.equal(
    alpha.sessionIds.includes(GENERATED_ALPHA_LOWER),
    true,
    "the drive-letter variant collapses into the alpha group",
  );
  assert.equal(
    groups.filter((group) => group.key === groupKeyOf(PROJECT_ALPHA)).length,
    1,
    "one group for one folder",
  );
  assert.equal(alpha.projectPath, PROJECT_ALPHA, "display keeps the first-seen spelling");
  assert.ok(beta !== undefined);
  assert.equal(beta.sessionCount, 2);
  assert.equal(beta.key, groupKeyOf(PROJECT_BETA));
});

test("filters /api/sessions by exact project group and returns an empty page for unknown paths", async () => {
  const expectedCounts: ReadonlyArray<readonly [string, number]> = [
    [PROJECT_ALPHA, 4],
    [PROJECT_ALPHA_LOWER, 4],
    [PROJECT_BETA, 2],
    ["(no project)", 5],
  ];

  for (const [project, expectedCount] of expectedCounts) {
    const { response, text } = await request(
      `/api/sessions?pageSize=500&project=${encodeURIComponent(project)}`,
      { cookie: sessionCookie },
    );
    assert.equal(response.status, 200);
    const body = JSON.parse(text) as SessionsBody;
    assert.equal(body.total, expectedCount, `${project}: total mismatch`);
    assert.equal(body.sessions.length, expectedCount);
    for (const session of body.sessions) {
      assert.equal(
        groupKeyOf(session.projectPath),
        groupKeyOf(project === "(no project)" ? null : project),
      );
    }
    assertNoRawFixtureStrings(text);
  }

  // H3: a drive-letter variant selects every session of the folder, and both
  // stored spellings survive into the display payload.
  const lowerCaseDrive = await request(
    `/api/sessions?pageSize=500&project=${encodeURIComponent(PROJECT_ALPHA_LOWER)}`,
    { cookie: sessionCookie },
  );
  const lowerCaseBody = JSON.parse(lowerCaseDrive.text) as SessionsBody;
  assert.equal(lowerCaseBody.total, 4);
  assert.deepEqual(
    [...new Set(lowerCaseBody.sessions.map((session) => session.projectPath))].sort(),
    [PROJECT_ALPHA, PROJECT_ALPHA_LOWER].sort(),
  );

  const unknown = await request(
    `/api/sessions?pageSize=500&project=${encodeURIComponent("C:\\synthetic\\projects\\missing")}`,
    { cookie: sessionCookie },
  );
  assert.equal(unknown.response.status, 200);
  assert.deepEqual(JSON.parse(unknown.text), {
    sessions: [],
    total: 0,
    page: 1,
    pageSize: 500,
  });
});

test("returns redacted parent/children summaries and separates unresolved child ids", async () => {
  const parentResponse = await request(`/api/sessions/${GENERATED_ALPHA_PARENT}`, {
    cookie: sessionCookie,
  });
  assert.equal(parentResponse.response.status, 200);
  const parentBody = JSON.parse(parentResponse.text) as {
    parent: SessionPayload | null;
    children: SessionPayload[];
    unresolvedChildIds: string[];
    unresolvedChildCount: number;
  };
  assert.equal(parentBody.parent, null);
  assert.equal(parentBody.children.length, 1);
  assert.equal(parentBody.children[0]?.id, GENERATED_ALPHA_CHILD);
  assert.equal(parentBody.children[0]?.title, "generated alpha child");
  assert.equal(parentBody.children[0]?.projectPath, PROJECT_ALPHA);
  // H1: the raw child id is not id-shaped, so it is replaced by a deterministic
  // id-hash before egress; the TRUE count is preserved.
  assert.equal(parentBody.unresolvedChildIds.length, 1);
  assert.match(parentBody.unresolvedChildIds[0] ?? "", /^child-[0-9a-f]{8}$/);
  assert.equal(parentBody.unresolvedChildIds.includes(UNRESOLVED_CHILD_ID), false);
  assert.equal(parentBody.unresolvedChildCount, 1);
  assert.equal(parentResponse.text.includes(UNRESOLVED_CHILD_ID), false);
  assertNoRawFixtureStrings(parentResponse.text);

  const childResponse = await request(`/api/sessions/${GENERATED_ALPHA_CHILD}`, {
    cookie: sessionCookie,
  });
  assert.equal(childResponse.response.status, 200);
  const childBody = JSON.parse(childResponse.text) as {
    parent: SessionPayload | null;
    children: SessionPayload[];
    unresolvedChildIds: string[];
    unresolvedChildCount: number;
  };
  assert.equal(childBody.parent?.id, GENERATED_ALPHA_PARENT);
  assert.equal(childBody.parent?.projectPath, PROJECT_ALPHA);
  assert.equal(childBody.parent?.title, "generated alpha parent");
  assert.deepEqual(childBody.children, []);
  assert.deepEqual(childBody.unresolvedChildIds, []);
  assert.equal(childBody.unresolvedChildCount, 0);
  assertNoRawFixtureStrings(childResponse.text);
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
  // Card 009 Phase 4: content is an explicit `?content=1` opt-in, so the
  // DEFAULT detail payload is back to the pre-card posture — no content key and
  // no prompt/response/round/reasoning text (the strict pin restored from the
  // Phase 3 interim widening). The full carrier assertions live in
  // test/server-content.test.ts.
  const detailBody = JSON.parse(detail.text) as {
    session: { agentIds?: string[] };
    requests: Array<Record<string, unknown>>;
  };
  for (const request of detailBody.requests) {
    assert.equal(
      Object.prototype.hasOwnProperty.call(request, "content"),
      false,
      "default detail must not expose a content field",
    );
  }
  // Card 017 Phase 1: structural agent identity rides the gate-off payload too.
  assert.deepEqual(detailBody.session.agentIds, ["synthetic-agent"]);
  assert.equal(detailBody.requests[0]?.agentId, "synthetic-agent");
  assertNoRawFixtureStrings(detail.text);

  const missing = await request("/api/sessions/does-not-exist", { cookie: sessionCookie });
  assert.equal(missing.response.status, 404);
  assert.deepEqual(JSON.parse(missing.text), { error: "not_found" });
});

test("detail without ?content passes usageByModel through (card 017 L1)", async () => {
  const sessionId = "0170a1a1-1111-4111-8111-111111111111";
  const normalized: NormalizedScan = {
    sessions: [
      {
        id: sessionId,
        workspaceHash: "0170",
        projectPath: null,
        title: null,
        createdAt: 1730000000000,
        lastActivityAt: 1730000000000,
        initialLocation: null,
        requesterUsername: null,
        responderUsername: null,
        requestCount: 1,
        modelIds: ["model-a", "model-b"],
        hasTokenUsage: true,
        tokenTotal: 30,
        originStore: "editor-chat",
        parentId: null,
        childIds: [],
        agentIds: [],
        diagnostics: [],
      },
    ],
    requests: [
      {
        id: "017-usage-vector",
        sessionId,
        timestamp: 1730000000000,
        modelId: "model-a",
        agentId: null,
        timing: { firstProgressMs: null, totalElapsedMs: null },
        waitMs: null,
        usage: {
          promptTokens: 10,
          outputTokens: 20,
          totalTokens: 30,
          cachedTokens: null,
          reasoningTokens: null,
        },
        usageByModel: [
          {
            modelId: "model-a",
            usage: {
              promptTokens: 4,
              outputTokens: 6,
              totalTokens: 10,
              cachedTokens: null,
              reasoningTokens: null,
            },
          },
          {
            modelId: "model-b",
            usage: {
              promptTokens: 6,
              outputTokens: 14,
              totalTokens: 20,
              cachedTokens: null,
              reasoningTokens: null,
            },
          },
        ],
        vote: null,
        content: null,
      },
    ],
    diagnostics: [],
    stats: { filesScanned: 1, jsonlLines: 0, skipped: 0 },
  };

  const token = "card-017-usage-vector-token";
  const handler = createRequestHandler({
    token,
    sessionSignature: signSessionToken(token),
    uiDir: join(tmpdir(), "vscode-copilot-017-ui-does-not-exist"),
    normalized,
  });
  const server = createHttpServer(handler);
  await new Promise<void>((resolve, reject) => {
    server.once("error", reject);
    server.listen(0, "127.0.0.1", () => resolve());
  });
  try {
    const address = server.address();
    assert.ok(typeof address === "object" && address !== null);
    const response = await fetch(
      new URL(`/api/sessions/${sessionId}`, `http://127.0.0.1:${address.port}`),
      { headers: { cookie: `${SESSION_COOKIE_NAME}=${signSessionToken(token)}` } },
    );
    assert.equal(response.status, 200);
    const body = (await response.json()) as { requests: Array<Record<string, unknown>> };
    const request = body.requests[0];
    assert.ok(request);
    assert.equal(
      Object.prototype.hasOwnProperty.call(request, "content"),
      false,
      "gate-off detail row must not carry content",
    );
    assert.deepEqual(request.usageByModel, [
      {
        modelId: "model-a",
        usage: {
          promptTokens: 4,
          outputTokens: 6,
          totalTokens: 10,
          cachedTokens: null,
          reasoningTokens: null,
        },
      },
      {
        modelId: "model-b",
        usage: {
          promptTokens: 6,
          outputTokens: 14,
          totalTokens: 20,
          cachedTokens: null,
          reasoningTokens: null,
        },
      },
    ]);
  } finally {
    await new Promise<void>((resolve) => server.close(() => resolve()));
  }
});

test("returns numeric aggregate metrics", async () => {
  const { response, text } = await request("/api/metrics", { cookie: sessionCookie });
  assert.equal(response.status, 200);
  const metrics = JSON.parse(text) as {
    totals: { sessions: number; requests: number; activeDays: number };
    models: unknown[];
    daily: unknown[];
    scanDiagnostics: Array<{ code: string; count: number; file: string }>;
  };
  assert.equal(metrics.totals.sessions, EXPECTED_SESSIONS);
  assert.equal(typeof metrics.totals.requests, "number");
  assert.equal(typeof metrics.totals.activeDays, "number");
  assert.ok(Array.isArray(metrics.models));
  assert.ok(Array.isArray(metrics.daily));

  // H2: global scan notices ride the existing metrics route, aggregated and
  // masked; no raw storage path is ever serialized.
  assert.ok(Array.isArray(metrics.scanDiagnostics));
  assert.ok(metrics.scanDiagnostics.length > 0);
  for (const summary of metrics.scanDiagnostics) {
    assert.equal(typeof summary.code, "string");
    assert.ok(Number.isInteger(summary.count) && summary.count >= 1);
    assert.match(summary.file, /^location [0-9a-f]{8}$/);
  }
  assertNoRawFixtureStrings(text);
});

interface MetricsSeriesBody {
  totals: { sessions: number; requests: number; activeDays: number };
  daily: Array<{ date: string; requests: number }>;
  models: unknown[];
  topSessions: unknown[];
  sessions: Array<{
    sessionId: string;
    startedAt: number | null;
    tokenTotal: number | null;
    requestCount: number;
  }>;
  sessionsTruncated: boolean;
  sessionsTotal: number;
}

test("GET /api/stores reports only discovered stores, in canonical order, with counts", async () => {
  const anonymous = await request("/api/stores");
  assert.equal(anonymous.response.status, 401);
  assert.deepEqual(JSON.parse(anonymous.text), { error: "unauthorized" });

  const { response, text } = await request("/api/stores", { cookie: sessionCookie });
  assert.equal(response.status, 200);
  const body = JSON.parse(text) as {
    stores: Array<{ key: string; label: string; sessionCount: number }>;
  };

  // The fixture has sessions in editor-chat and empty-window only: a canonical
  // key with zero sessions is ABSENT from the response, never reported as 0.
  assert.deepEqual(
    body.stores.map((store) => store.key),
    ["editor-chat", "empty-window"],
    "discovered stores in canonical order",
  );
  assert.deepEqual(
    body.stores.map((store) => store.label),
    ["editor-chat", "empty-window"].map((key) => STORE_LABELS[key as keyof typeof STORE_LABELS]),
    "labels come from the core export",
  );

  const counts = new Map(body.stores.map((store) => [store.key, store.sessionCount]));
  assert.equal(counts.get("editor-chat"), EXPECTED_SESSIONS - 1);
  assert.equal(counts.get("empty-window"), 1);
  for (const zeroCountKey of ["copilot-chat-store", "agent-host", "copilot-cli"] as const) {
    assert.equal(
      counts.has(zeroCountKey),
      false,
      `${zeroCountKey} has no session in the current scan and must be omitted`,
    );
  }
  assert.equal(
    [...counts.values()].reduce((sum, count) => sum + count, 0),
    EXPECTED_SESSIONS,
    "untagged sessions are counted under no store",
  );

  assertNoRawFixtureStrings(text);
});

test("store= scopes metrics, sessions and groups (first value wins, unknown is empty)", async () => {
  // Baseline: the series is additive and the prior aggregate fields survive.
  const baselineResponse = await request("/api/metrics", { cookie: sessionCookie });
  const baseline = JSON.parse(baselineResponse.text) as MetricsSeriesBody;
  assert.equal(baseline.totals.sessions, EXPECTED_SESSIONS);
  assert.equal(baseline.sessionsTotal, EXPECTED_SESSIONS);
  assert.equal(baseline.sessionsTruncated, false);
  assert.equal(baseline.sessions.length, EXPECTED_SESSIONS);
  assert.ok(Array.isArray(baseline.daily) && Array.isArray(baseline.models));
  assert.ok(Array.isArray(baseline.topSessions));

  const editorResponse = await request("/api/metrics?store=editor-chat", {
    cookie: sessionCookie,
  });
  assert.equal(editorResponse.response.status, 200);
  const editor = JSON.parse(editorResponse.text) as MetricsSeriesBody;
  assert.equal(editor.totals.sessions, EXPECTED_SESSIONS - 1);
  assert.equal(editor.sessionsTotal, EXPECTED_SESSIONS - 1);
  assert.equal(editor.sessions.length, EXPECTED_SESSIONS - 1);
  assert.equal(editor.sessions.some((point) => point.sessionId === SESSION_EMPTY_WINDOW), false);

  const emptyResponse = await request("/api/metrics?store=empty-window", {
    cookie: sessionCookie,
  });
  const emptyWindow = JSON.parse(emptyResponse.text) as MetricsSeriesBody;
  assert.equal(emptyWindow.totals.sessions, 1);
  assert.equal(emptyWindow.sessionsTotal, 1);
  assert.deepEqual(emptyWindow.sessions, [
    { sessionId: SESSION_EMPTY_WINDOW, startedAt: 1730003000000, tokenTotal: null, requestCount: 0 },
  ]);

  // F5 leniency: an unknown store is a 200 with empty data, never an error.
  const unknownResponse = await request("/api/metrics?store=does-not-exist", {
    cookie: sessionCookie,
  });
  assert.equal(unknownResponse.response.status, 200);
  const unknown = JSON.parse(unknownResponse.text) as MetricsSeriesBody;
  assert.deepEqual(unknown.totals, { sessions: 0, requests: 0, activeDays: 0 });
  assert.deepEqual(unknown.sessions, []);
  assert.equal(unknown.sessionsTotal, 0);

  // Repeated store= : the FIRST value wins.
  const firstWinsResponse = await request("/api/metrics?store=empty-window&store=editor-chat", {
    cookie: sessionCookie,
  });
  const firstWins = JSON.parse(firstWinsResponse.text) as MetricsSeriesBody;
  assert.equal(firstWins.totals.sessions, 1);
  assert.deepEqual(firstWins.sessions.map((point) => point.sessionId), [SESSION_EMPTY_WINDOW]);

  // /api/sessions: same first-value rule, unknown → empty page.
  const sessionsResponse = await request("/api/sessions?pageSize=500&store=empty-window", {
    cookie: sessionCookie,
  });
  const sessions = JSON.parse(sessionsResponse.text) as SessionsBody;
  assert.equal(sessions.total, 1);
  assert.deepEqual(sessions.sessions.map((session) => session.id), [SESSION_EMPTY_WINDOW]);

  const unknownSessionsResponse = await request("/api/sessions?pageSize=500&store=does-not-exist", {
    cookie: sessionCookie,
  });
  const unknownSessions = JSON.parse(unknownSessionsResponse.text) as SessionsBody;
  assert.equal(unknownSessionsResponse.response.status, 200);
  assert.equal(unknownSessions.total, 0);
  assert.deepEqual(unknownSessions.sessions, []);

  const firstWinsSessionsResponse = await request(
    "/api/sessions?pageSize=500&store=empty-window&store=editor-chat",
    { cookie: sessionCookie },
  );
  const firstWinsSessions = JSON.parse(firstWinsSessionsResponse.text) as SessionsBody;
  assert.equal(firstWinsSessions.total, 1);
  assert.deepEqual(firstWinsSessions.sessions.map((session) => session.id), [SESSION_EMPTY_WINDOW]);

  // /api/groups: store filter before grouping.
  const groupsResponse = await request("/api/groups?store=empty-window", {
    cookie: sessionCookie,
  });
  const groups = JSON.parse(groupsResponse.text) as Array<{
    key: string;
    projectPath: string | null;
    sessionCount: number;
    sessionIds: string[];
  }>;
  assert.equal(groups.length, 1);
  assert.equal(groups[0]?.sessionCount, 1);
  assert.deepEqual(groups[0]?.sessionIds, [SESSION_EMPTY_WINDOW]);

  const unknownGroupsResponse = await request("/api/groups?store=does-not-exist", {
    cookie: sessionCookie,
  });
  assert.equal(unknownGroupsResponse.response.status, 200);
  assert.deepEqual(JSON.parse(unknownGroupsResponse.text), []);

  // Composition order is store → project: a store with no session in the
  // project yields empty data on both surfaces.
  const projectQuery = encodeURIComponent(PROJECT_ALPHA);
  const composedMetrics = await request(
    `/api/metrics?store=empty-window&project=${projectQuery}`,
    { cookie: sessionCookie },
  );
  assert.equal(
    (JSON.parse(composedMetrics.text) as MetricsSeriesBody).totals.sessions,
    0,
  );
  const composedSessions = await request(
    `/api/sessions?pageSize=500&store=empty-window&project=${projectQuery}`,
    { cookie: sessionCookie },
  );
  assert.equal((JSON.parse(composedSessions.text) as SessionsBody).total, 0);
});

test("web StoreKey mirror matches the core canonical store keys (F6 drift)", async () => {
  assert.deepEqual([...STORE_KEYS], [
    "editor-chat",
    "empty-window",
    "copilot-chat-store",
    "agent-host",
    "copilot-cli",
  ]);
  assert.deepEqual(
    STORE_KEYS.map((key) => STORE_LABELS[key]),
    ["Editor chat", "Empty window", "Copilot Chat db", "Agent Host db", "Copilot CLI"],
  );

  const source = await readFile(WEB_API_TYPES_PATH, "utf8");
  const mirrorUnion = /export type StoreKey =([\s\S]*?);/.exec(source);
  assert.ok(mirrorUnion !== null, "the web StoreKey union must stay discoverable");
  const mirrorKeys = [...(mirrorUnion[1] ?? "").matchAll(/"([a-z-]+)"/g)]
    .map((match) => match[1] ?? "")
    .sort();
  assert.deepEqual(mirrorKeys, [...STORE_KEYS].sort());

  // The mirrored label table must keep the same keys AND strings (card 004 P3).
  for (const key of STORE_KEYS) {
    assert.ok(
      source.includes(`"${key}": "${STORE_LABELS[key]}"`),
      `web STORE_LABELS mirror missing ${key}`,
    );
  }

  // The additive card 004 shapes must be mirrored too (drift guard).
  assert.match(source, /interface SessionTokenSeriesPoint/u);
  assert.match(source, /sessionsTruncated/u);
  assert.match(source, /sessionsTotal/u);
  assert.match(source, /interface StoresResponse/u);
  assert.match(source, /originStore: StoreKey \| null/u);
});

test("ignores unknown /api/metrics params, keeping the unfiltered baseline", async () => {
  const plain = await request("/api/metrics", { cookie: sessionCookie });
  const noisy = await request("/api/metrics?unknown=value&project=&store=", {
    cookie: sessionCookie,
  });
  assert.equal(plain.response.status, 200);
  assert.equal(noisy.response.status, 200);
  assert.deepEqual(JSON.parse(noisy.text), JSON.parse(plain.text));
});

test("applies an inclusive from/to window before aggregation", async () => {
  const query = new URLSearchParams({
    from: "2025-02-19T21:20:00.000Z",
    to: "2025-02-19T21:20:00.000Z",
    project: PROJECT_ALPHA,
  });
  const { response, text } = await request(`/api/metrics?${query.toString()}`, {
    cookie: sessionCookie,
  });
  assert.equal(response.status, 200);
  const metrics = JSON.parse(text) as {
    totals: { sessions: number; requests: number; activeDays: number };
    daily: Array<{ date: string; requests: number }>;
    models: Array<{ modelId: string }>;
    topSessions: Array<{ sessionId: string; requestCount: number }>;
  };
  assert.deepEqual(metrics.totals, { sessions: 1, requests: 1, activeDays: 1 });
  assert.deepEqual(metrics.daily, [{ date: "2025-02-19", requests: 1 }]);
  assert.deepEqual(
    metrics.models.map((model) => model.modelId),
    ["gen-alpha-model"],
  );
  assert.deepEqual(metrics.topSessions, [{ sessionId: GENERATED_ALPHA_PARENT, requestCount: 1 }]);
  assertNoRawFixtureStrings(text);
});

test("treats a pure-date bound as a whole UTC day (from === to is one day)", async () => {
  const projectQuery = `project=${encodeURIComponent(PROJECT_BETA)}`;
  const baseline = await request(`/api/metrics?${projectQuery}`, { cookie: sessionCookie });
  const wholeDay = await request(`/api/metrics?from=2025-02-19&to=2025-02-19&${projectQuery}`, {
    cookie: sessionCookie,
  });
  assert.equal(baseline.response.status, 200);
  assert.equal(wholeDay.response.status, 200);
  assert.deepEqual(JSON.parse(wholeDay.text), JSON.parse(baseline.text));

  // Every generated beta request is on 2025-02-19; the next UTC day is empty.
  const nextDay = await request(`/api/metrics?from=2025-02-20&to=2025-02-20&${projectQuery}`, {
    cookie: sessionCookie,
  });
  assert.equal(nextDay.response.status, 200);
  assert.deepEqual((JSON.parse(nextDay.text) as { totals: unknown }).totals, {
    sessions: 0,
    requests: 0,
    activeDays: 0,
  });
});

test("repeated project= params form a de-duplicated union, including URL-encoded paths", async () => {
  const query = new URLSearchParams();
  query.append("project", PROJECT_ALPHA);
  query.append("project", PROJECT_ALPHA_LOWER);
  query.append("project", PROJECT_BETA);

  const { response, text } = await request(`/api/metrics?${query.toString()}`, {
    cookie: sessionCookie,
  });
  assert.equal(response.status, 200);
  const metrics = JSON.parse(text) as {
    totals: { sessions: number; requests: number; activeDays: number };
  };
  // 4 alpha sessions (both drive-letter spellings) + 2 beta sessions, 9 requests.
  assert.equal(metrics.totals.sessions, 6);
  assert.equal(metrics.totals.requests, 9);

  // A path containing a space must survive URL encoding rather than being split.
  const spaced = await request(`/api/metrics?project=${encodeURIComponent(PROJECT_BETA)}`, {
    cookie: sessionCookie,
  });
  assert.equal(spaced.response.status, 200);
  assert.equal((JSON.parse(spaced.text) as { totals: { sessions: number } }).totals.sessions, 2);
  assertNoRawFixtureStrings(text);
});

test("metrics project filter mirrors /api/sessions for the (no project) key", async () => {
  const query = encodeURIComponent("(no project)");
  const [metricsResponse, sessionsResponse] = await Promise.all([
    request(`/api/metrics?project=${query}`, { cookie: sessionCookie }),
    request(`/api/sessions?pageSize=500&project=${query}`, { cookie: sessionCookie }),
  ]);
  assert.equal(metricsResponse.response.status, 200);
  assert.equal(sessionsResponse.response.status, 200);

  const metrics = JSON.parse(metricsResponse.text) as {
    totals: { sessions: number; requests: number };
    topSessions: Array<{ sessionId: string }>;
  };
  const sessions = JSON.parse(sessionsResponse.text) as { total: number };
  assert.equal(metrics.totals.sessions, sessions.total);
  assert.ok(metrics.totals.requests >= 1);
  assert.ok(
    metrics.topSessions.some((row) => row.sessionId === GENERATED_NO_PROJECT),
    "the no-project session must contribute its requests",
  );
});

test("metrics and sessions project filters agree under the redacted-path posture (F1)", async () => {
  // Force the hash posture through the supported redaction option; redaction
  // itself stays fully enabled. Keep the existing run secret so placeholders
  // stay stable across the temporary flip, then restore the server's default.
  const runSecret = getRedactionRunSecret();
  configureRedaction({ runSecret, showProjectPaths: false });
  try {
    const groupsResponse = await request("/api/groups", { cookie: sessionCookie });
    assert.equal(groupsResponse.response.status, 200);
    const groups = JSON.parse(groupsResponse.text) as Array<{
      key: string;
      projectPath: string | null;
      sessionCount: number;
    }>;
    const group = groups.find(
      (candidate) => candidate.projectPath !== null && candidate.sessionCount > 0,
    );
    assert.ok(group !== undefined, "a redacted project group must exist");
    const projectKey = group.projectPath ?? "";
    // The caller sees the placeholder, not the raw folder path.
    assert.match(projectKey, /^location [0-9a-f]{8}$/);

    const query = encodeURIComponent(projectKey);
    const [metricsResponse, sessionsResponse] = await Promise.all([
      request(`/api/metrics?project=${query}`, { cookie: sessionCookie }),
      request(`/api/sessions?pageSize=500&project=${query}`, { cookie: sessionCookie }),
    ]);
    assert.equal(metricsResponse.response.status, 200);
    assert.equal(sessionsResponse.response.status, 200);

    const metrics = JSON.parse(metricsResponse.text) as {
      totals: { sessions: number; requests: number };
      topSessions: Array<{ sessionId: string; requestCount: number }>;
    };
    const sessions = JSON.parse(sessionsResponse.text) as SessionsBody;
    assert.ok(sessions.total > 0, "the selected group must not be empty");
    assert.equal(
      metrics.totals.sessions,
      sessions.total,
      "silent-empty aggregates under the hash posture are the F1 hazard",
    );
    const expectedRequests = sessions.sessions.reduce(
      (sum, session) => sum + session.requestCount,
      0,
    );
    assert.equal(metrics.totals.requests, expectedRequests);
    const selectedIds = new Set(sessions.sessions.map((session) => session.id));
    for (const row of metrics.topSessions) {
      assert.ok(selectedIds.has(row.sessionId), "metrics must only count the selected sessions");
    }
    assert.equal(metricsResponse.text.includes("C:\\synthetic"), false);
    assert.equal(sessionsResponse.text.includes("C:\\synthetic"), false);
  } finally {
    configureRedaction({ runSecret, showProjectPaths: true });
  }
});

test("rejects invalid ISO bounds and reversed ranges without echoing client values", async () => {
  const cases: ReadonlyArray<readonly [string, string]> = [
    ["from=not-a-date", "invalid_from"],
    ["from=2024-02-30", "invalid_from"],
    ["to=2024-13-01", "invalid_to"],
    ["to=2024-10-27T25:00:00Z", "invalid_to"],
    ["from=2026-01-01T00:00:00+23:59", "invalid_from"],
    ["to=2026-01-01T00:00:00-14:01", "invalid_to"],
    ["from=2024-10-27&to=2024-10-26", "invalid_from_to"],
    ["from=2024-10-27T12:00:00Z&to=2024-10-27T11:00:00Z", "invalid_from_to"],
    ["from=&to=2024-10-27", "invalid_from"],
  ];
  for (const [query, expected] of cases) {
    const { response, text } = await request(`/api/metrics?${query}`, { cookie: sessionCookie });
    assert.equal(response.status, 400, `${query} must be rejected`);
    assert.deepEqual(JSON.parse(text), { error: expected });
    for (const echo of ["not-a-date", "2024-13-01", "25:00", "11:00:00"]) {
      assert.equal(text.includes(echo), false, `error must not echo ${echo}`);
    }
  }
});

test("accepts ISO UTC offsets up to the ±14:00 cap (F13)", async () => {
  for (const offset of ["+14:00", "-14:00", "+13:59", "Z"]) {
    const from = `2026-01-01T00:00:00${offset}`;
    const { response } = await request(`/api/metrics?from=${encodeURIComponent(from)}`, {
      cookie: sessionCookie,
    });
    assert.equal(response.status, 200, `${offset} must be accepted`);
  }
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
    // Card 009 Phase 6 (owner decision 2026-12-02): content is included in all
    // three formats by default. Identity fields stay keyed; HTML escapes the
    // content text, so the presence probe differs per format.
    if (expected.format !== "json") {
      for (const raw of IDENTITY_FIXTURE_STRINGS) {
        assert.equal(
          envelope.body.includes(raw),
          false,
          `response leaked raw fixture string: ${raw}`,
        );
      }
      const probe = expected.format === "html" ? "&lt;synthetic prompt" : "<synthetic prompt";
      assert.equal(
        envelope.body.includes(probe),
        true,
        `${expected.format} export carries request content by default`,
      );
    }

    if (expected.format === "json") {
      const payload = JSON.parse(envelope.body) as {
        formatVersion: number;
        sessions: unknown[];
      };
      assert.equal(payload.formatVersion, 2);
      assert.equal(payload.sessions.length, EXPECTED_SESSIONS);
      assert.equal(
        envelope.body.includes("<synthetic location>"),
        false,
        "the location posture is unchanged in JSON",
      );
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

test("serves digest, recommendations, guardrails and groups only behind the session cookie", async () => {
  const paths = [
    `/api/sessions/${GENERATED_ALPHA_PARENT}/digest`,
    `/api/sessions/${GENERATED_ALPHA_PARENT}/recommendations`,
    `/api/sessions/${GENERATED_ALPHA_PARENT}/guardrails`,
    "/api/groups",
  ];
  for (const path of paths) {
    const anonymous = await request(path);
    assert.equal(anonymous.response.status, 401, `${path} must be gated`);
    assert.deepEqual(JSON.parse(anonymous.text), { error: "unauthorized" });
  }
});

test("returns a deterministic redacted digest with an optional review prompt", async () => {
  const plain = await request(`/api/sessions/${GENERATED_ALPHA_PARENT}/digest`, {
    cookie: sessionCookie,
  });
  assert.equal(plain.response.status, 200);
  const body = JSON.parse(plain.text) as {
    sessionId: string;
    digest: string;
    prompt: string | null;
  };
  assert.equal(body.sessionId, GENERATED_ALPHA_PARENT);
  assert.equal(body.prompt, null);
  assert.match(body.digest, /^# Session digest/);
  assert.ok(body.digest.includes(`- Session: \`${GENERATED_ALPHA_PARENT}\``));
  assert.ok(body.digest.includes(PROJECT_ALPHA), "project path is visible in the digest");
  assert.equal(body.digest.includes("generated alpha parent"), false, "digest must omit the title");
  assertNoRawFixtureStrings(plain.text);

  const repeat = await request(`/api/sessions/${GENERATED_ALPHA_PARENT}/digest`, {
    cookie: sessionCookie,
  });
  assert.equal((JSON.parse(repeat.text) as { digest: string }).digest, body.digest);

  const prompted = await request(`/api/sessions/${GENERATED_ALPHA_PARENT}/digest?prompt=1`, {
    cookie: sessionCookie,
  });
  assert.equal(prompted.response.status, 200);
  const promptedBody = JSON.parse(prompted.text) as { digest: string; prompt: string | null };
  assert.ok(promptedBody.prompt !== null);
  assert.ok(promptedBody.prompt.startsWith("You are reviewing one VS Code Copilot chat session"));
  assert.ok(promptedBody.prompt.endsWith(body.digest));
  assertNoRawFixtureStrings(prompted.text);

  const missing = await request("/api/sessions/does-not-exist/digest", { cookie: sessionCookie });
  assert.equal(missing.response.status, 404);
  assert.deepEqual(JSON.parse(missing.text), { error: "not_found" });
});

test("returns deterministic recommendations for a session", async () => {
  const { response, text } = await request(
    `/api/sessions/${GENERATED_ALPHA_PARENT}/recommendations`,
    { cookie: sessionCookie },
  );
  assert.equal(response.status, 200);
  const body = JSON.parse(text) as {
    sessionId: string;
    recommendations: Array<{ kind: string; label: string; detail: string; evidence: string }>;
  };
  assert.equal(body.sessionId, GENERATED_ALPHA_PARENT);
  assert.ok(Array.isArray(body.recommendations));
  // This session has requests but no token usage, so the zero-usage fact+
  // hypothesis pair must be present.
  assert.ok(body.recommendations.some((row) => row.kind === "fact"));
  assert.ok(body.recommendations.some((row) => row.kind === "hypothesis"));
  for (const row of body.recommendations) {
    assert.equal(typeof row.label, "string");
    assert.equal(typeof row.detail, "string");
    assert.equal(typeof row.evidence, "string");
  }
  assertNoRawFixtureStrings(text);

  const missing = await request("/api/sessions/does-not-exist/recommendations", {
    cookie: sessionCookie,
  });
  assert.equal(missing.response.status, 404);
});

test("parses guardrail budgets defensively and evaluates them from session metrics", async () => {
  const query = new URLSearchParams({
    "gr.requestCount": "2",
    "gr.tokensTotal": "abc",
    "gr.elapsedMinutes": "-1",
    "gr.waitP90": "",
  });
  const { response, text } = await request(
    `/api/sessions/${GENERATED_ALPHA_PARENT}/guardrails?${query.toString()}`,
    { cookie: sessionCookie },
  );
  assert.equal(response.status, 200);
  const body = JSON.parse(text) as {
    sessionId: string;
    thresholds: {
      tokensTotal: number;
      elapsedMinutes: number;
      requestCount: number;
      waitP90: number;
    };
    guardrails: Array<{ budget: string; value: number | null; state: string; detail: string }>;
  };
  assert.equal(body.sessionId, GENERATED_ALPHA_PARENT);
  assert.equal(body.thresholds.requestCount, 2);
  assert.equal(body.thresholds.tokensTotal, DEFAULT_GUARDRAILS.tokensTotal);
  assert.equal(body.thresholds.elapsedMinutes, DEFAULT_GUARDRAILS.elapsedMinutes);
  assert.equal(body.thresholds.waitP90, DEFAULT_GUARDRAILS.waitP90);

  const byBudget = new Map(body.guardrails.map((row) => [row.budget, row]));
  assert.equal(byBudget.get("requestCount")?.value, 3);
  assert.equal(byBudget.get("requestCount")?.state, "exceeded");
  assert.equal(byBudget.get("tokensTotal")?.value, null);
  assert.equal(byBudget.get("tokensTotal")?.state, "ok");
  assert.equal(byBudget.get("elapsedMinutes")?.value, 15);
  assert.equal(byBudget.get("elapsedMinutes")?.state, "ok");
  assertNoRawFixtureStrings(text);

  // `0` is a valid budget and must not be mistaken for a missing value.
  const zero = await request(
    `/api/sessions/${GENERATED_ALPHA_PARENT}/guardrails?gr.requestCount=0`,
    { cookie: sessionCookie },
  );
  const zeroBody = JSON.parse(zero.text) as {
    thresholds: { requestCount: number };
    guardrails: Array<{ budget: string; state: string }>;
  };
  assert.equal(zeroBody.thresholds.requestCount, 0);
  assert.equal(zeroBody.guardrails.find((row) => row.budget === "requestCount")?.state, "exceeded");

  const missing = await request("/api/sessions/does-not-exist/guardrails", {
    cookie: sessionCookie,
  });
  assert.equal(missing.response.status, 404);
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

test("rejects a declared content-length body over 1 MB with 413 and stops consuming", async () => {
  // Register note 38 (owner-approved 2026-12-02): the declared-CL shortcut
  // answers at the crossing and destroys, so the client cannot hand off the
  // whole oversized body.
  const body = Buffer.from("x".repeat(8 * 1024 * 1024));
  const result = await slowOversizeUpload("/login", body, false);
  assert.equal(result.status, 413);
  assert.deepEqual(JSON.parse(result.text), { error: "payload_too_large" });
  assert.equal(result.closed, true, "the server must close the connection after the 413");
  assert.ok(
    result.sentBytes < body.length,
    `the server must stop consuming early (sent ${result.sentBytes}/${body.length})`,
  );
});

test("exchanges a form-urlencoded token for the session cookie with a 303 redirect", async () => {
  const { response } = await request("/login", {
    method: "POST",
    contentType: "application/x-www-form-urlencoded",
    body: `token=${encodeURIComponent(app.token)}`,
  });
  assert.equal(response.status, 303);
  assert.equal(response.headers.get("location"), "/");

  const setCookie = response.headers.get("set-cookie");
  assert.ok(setCookie !== null, "a valid form login must set the session cookie");
  assert.ok(setCookie.startsWith("session="), "cookie name must be session");
  assert.match(setCookie, /HttpOnly/);
  assert.match(setCookie, /SameSite=Strict/);
  assert.match(setCookie, /Path=\//);
  assert.match(setCookie, /Max-Age=86400/);
  assert.equal(/Secure/i.test(setCookie), false, "loopback http must not set Secure");
  assert.equal(response.headers.get("cache-control"), "no-store");
});

test("rejects a wrong form-urlencoded token without setting a cookie", async () => {
  const { response, text } = await request("/login", {
    method: "POST",
    contentType: "application/x-www-form-urlencoded",
    body: `token=${"0".repeat(64)}`,
  });
  assert.equal(response.status, 401);
  assert.equal(response.headers.get("set-cookie"), null);
  assert.deepEqual(JSON.parse(text), { error: "unauthorized" });
});

test("rejects a chunked body over 1 MB with 413 and stops consuming at the crossing", async () => {
  // No Content-Length: the declared-size shortcut cannot fire, so this pins the
  // streaming branch of readBody (card 010 Phase 6). Phase 8 destroy-on-cross:
  // the 413 is answered at the byte that crosses the limit and the connection is
  // destroyed there, so the client never finishes uploading the payload.
  const body = Buffer.from(JSON.stringify({ token: "x".repeat(8 * 1024 * 1024) }));
  const result = await slowOversizeUpload("/login", body, true);
  assert.equal(result.status, 413);
  assert.deepEqual(JSON.parse(result.text), { error: "payload_too_large" });
  assert.equal(result.closed, true, "the server must close the connection after the 413");
  assert.ok(
    result.sentBytes < body.length,
    `the server must stop consuming at the crossing (sent ${result.sentBytes}/${body.length})`,
  );
});

const OUTSIDE_MARKER = "synthetic-outside-secret-marker";

/**
 * Static-serving containment suite (card 010 Phase 6). A real temporary UI tree
 * stands in for `dist/ui`; the sibling "outside" file is what a traversal or a
 * planted symlink must never reach. Headers stay byte-identical for legitimate
 * files: index `no-store`, hashed assets `public, max-age=3600`, always nosniff.
 */
test("serves the built UI with containment, pinned headers and index fallback", async (t) => {
  const siteRoot = join(tempRoot, "static-site");
  const staticUi = join(siteRoot, "ui");
  const assetsDir = join(staticUi, "assets");
  await mkdir(assetsDir, { recursive: true });

  const indexBody = "<!doctype html><html><body>synthetic shell</body></html>\n";
  const assetBody = "export const syntheticStaticAsset = 1;\n";
  await writeFile(join(staticUi, "index.html"), indexBody, "utf8");
  await writeFile(join(assetsDir, "app-1234abcd.js"), assetBody, "utf8");

  // Sibling of uiDir: containment must never serve this through /ui/*.
  const outsideFile = join(siteRoot, "outside-secret.js");
  await writeFile(outsideFile, `/* ${OUTSIDE_MARKER} */\n`, "utf8");

  const running = await startServer({
    host: "127.0.0.1",
    port: 0,
    root: scanRoot,
    uiDir: staticUi,
    tokenDir: join(tempRoot, "static-tokens"),
    log: () => undefined,
  });

  try {
    const get = (path: string) =>
      fetch(new URL(path, running.url), { redirect: "manual" });

    const index = await get("/");
    assert.equal(index.status, 200);
    assert.equal(await index.text(), indexBody);
    assert.equal(index.headers.get("cache-control"), "no-store");
    assert.equal(index.headers.get("x-content-type-options"), "nosniff");

    const asset = await get("/ui/assets/app-1234abcd.js");
    assert.equal(asset.status, 200);
    assert.equal(await asset.text(), assetBody);
    assert.equal(asset.headers.get("cache-control"), "public, max-age=3600");
    assert.equal(asset.headers.get("x-content-type-options"), "nosniff");

    // Containment + unknown-route fallback. Every payload either is rejected or
    // resolves to the contained SPA shell; none may reach the sibling file.
    const payloads = [
      "/ui/%2e%2e/..",
      "/ui/..%5C..%5C",
      "/ui/%00",
      "/ui//outside-secret.js",
      "/ui/C:%5CWindows%5Cwin.ini",
      "/ui/unknown/route.js",
    ];
    for (const payload of payloads) {
      const response = await get(payload);
      const body = await response.text();
      assert.notEqual(response.status, 500, `${payload} must never 500`);
      assert.equal(
        body.includes(OUTSIDE_MARKER),
        false,
        `${payload} escaped uiDir containment`,
      );
      assert.equal(body, indexBody, `${payload} must resolve to the contained shell`);
      assert.equal(response.headers.get("cache-control"), "no-store");
      assert.equal(response.headers.get("x-content-type-options"), "nosniff");
    }

    // Planted symlink: assets/link.js points at the sibling outside file. The
    // realpath containment check must reject it. Windows refuses symlink
    // creation without elevation/Developer Mode — soft-skip with a visible note.
    let planted = false;
    try {
      await symlink(outsideFile, join(assetsDir, "link.js"), "file");
      planted = true;
    } catch {
      planted = false;
    }

    if (!planted) {
      t.skip("symlink creation is not permitted on this platform; realpath containment unexercised");
    } else {
      const link = await get("/ui/assets/link.js");
      const linkBody = await link.text();
      assert.equal(
        linkBody.includes(OUTSIDE_MARKER),
        false,
        "a planted symlink must not serve a file outside uiDir",
      );
      assert.equal(link.status, 200);
      assert.equal(linkBody, indexBody, "the symlink leg falls back to the contained shell");
      assert.equal(link.headers.get("cache-control"), "no-store");
      assert.equal(link.headers.get("x-content-type-options"), "nosniff");
    }
  } finally {
    await running.close();
  }
});

test("rescans in-process behind the cookie and preserves the project-path posture", async () => {
  const anonymous = await request("/api/rescan", { method: "POST" });
  assert.equal(anonymous.response.status, 401);
  assert.deepEqual(JSON.parse(anonymous.text), { error: "unauthorized" });

  const before = await request("/api/health", { cookie: sessionCookie });
  const beforeCount = (JSON.parse(before.text) as { sessions: number }).sessions;
  assert.equal(beforeCount, EXPECTED_SESSIONS);

  const rescannedSession = "ffff1111-1111-4111-8111-999999999999";
  await writeClassASnapshot({
    sessionId: rescannedSession,
    title: "generated rescanned",
    creationDate: 1740006000000,
    lastMessageDate: 1740006600000,
    workspaceHash: HASH_PROJECT_ALPHA,
    fileName: "generated-rescanned.json",
    requests: [
      { requestId: "gen-rescan-1", timestamp: 1740006600000, modelId: "gen-rescan-model" },
    ],
  });

  const rescan = await request("/api/rescan", { method: "POST", cookie: sessionCookie });
  assert.equal(rescan.response.status, 200);
  const rescanBody = JSON.parse(rescan.text) as {
    ok: boolean;
    sessions: number;
    generatedAt: string;
  };
  assert.equal(rescanBody.ok, true);
  assert.equal(rescanBody.sessions, beforeCount + 1);
  assert.match(rescanBody.generatedAt, /^\d{4}-\d{2}-\d{2}T/);
  assert.equal(Number.isNaN(Date.parse(rescanBody.generatedAt)), false);

  // No restart: the same server now reports the refreshed snapshot.
  const after = await request("/api/health", { cookie: sessionCookie });
  assert.equal((JSON.parse(after.text) as { sessions: number }).sessions, beforeCount + 1);
  const metrics = await request("/api/metrics", { cookie: sessionCookie });
  assert.equal(
    (JSON.parse(metrics.text) as { totals: { sessions: number } }).totals.sessions,
    beforeCount + 1,
  );

  const alpha = await request(
    `/api/sessions?pageSize=500&project=${encodeURIComponent(PROJECT_ALPHA)}`,
    { cookie: sessionCookie },
  );
  const alphaBody = JSON.parse(alpha.text) as SessionsBody;
  assert.equal(alphaBody.total, 5);
  const newSession = alphaBody.sessions.find((session) => session.id === rescannedSession);
  assert.ok(newSession !== undefined, "the rescanned session must be listable");
  assert.equal(
    newSession.projectPath,
    PROJECT_ALPHA,
    "showProjectPaths must still hold after rescan",
  );
});

test("shutdown closes the server and deletes the token file", async () => {
  assert.ok(existsSync(app.tokenFilePath));
  await app.close();
  assert.equal(existsSync(app.tokenFilePath), false, "token file must be removed on shutdown");
});


/**
 * Card 014 Phase 3: the Phase 1-2 join must survive to the HTTP payload.
 *
 * Self-contained (own synthetic tree + in-process server) because the shared
 * fixture tree has no SQLite stores and `startServer` resolves the Copilot home
 * from the environment. The env override only lives for the boot scan (DR-10:
 * synthetic temp DBs, never live storage).
 */
test("session detail serves Fixture A usage under cli-<session uuid> (card 014)", async () => {
  const JOIN_SESSION_A = "a1a1a1a1-0000-4000-8000-000000000001";
  const JOIN_SDK_A = "b2b2b2b2-0000-4000-8000-000000000002";
  const JOIN_SESSION_B = "c3c3c3c3-0000-4000-8000-000000000003";

  const originalAppData = process.env.APPDATA;
  const originalUserProfile = process.env.USERPROFILE;
  const previousSecret = getRedactionRunSecret();
  const joinBase = await mkdtemp(join(tmpdir(), "vscode-copilot-join-server-"));
  const joinAppData = join(joinBase, "appdata");
  const joinRoot = join(joinAppData, "Code", "User");
  const joinHome = join(joinBase, "home");
  const joinTokenDir = join(joinBase, "tokens");
  let joinApp: RunningServer | undefined;

  const restoreEnv = (): void => {
    if (originalAppData === undefined) delete process.env.APPDATA;
    else process.env.APPDATA = originalAppData;
    if (originalUserProfile === undefined) delete process.env.USERPROFILE;
    else process.env.USERPROFILE = originalUserProfile;
  };

  try {
    await mkdir(joinTokenDir, { recursive: true });
    await buildSqliteFixture(
      join(joinRoot, "globalStorage", "agent-host.db"),
      "agent-host-sdk-session-join.sql",
    );
    await buildSqliteFixture(
      join(joinHome, ".copilot", "session-store.db"),
      "copilot-cli-sdk-session-join-v10.sql",
    );

    process.env.APPDATA = joinAppData;
    process.env.USERPROFILE = joinHome;
    try {
      joinApp = await startServer({
        host: "127.0.0.1",
        port: 0,
        uiDir: join(joinBase, "dist", "ui"),
        tokenDir: joinTokenDir,
        log: () => undefined,
      });
    } finally {
      // The scan runs at boot; restore the process env before any assertion.
      restoreEnv();
    }
    assert.ok(joinApp, "the join fixture server must start");
    const running = joinApp;

    const login = await fetch(new URL("/login", running.url), {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ token: running.token }),
    });
    const cookie = login.headers.get("set-cookie")?.split(";")[0] ?? "";
    assert.ok(cookie.startsWith("session="), "login must set the session cookie");

    const getDetail = async (sessionId: string) => {
      const response = await fetch(new URL(`/api/sessions/${sessionId}`, running.url), {
        headers: { cookie },
        redirect: "manual",
      });
      return { status: response.status, text: await response.text() };
    };

    const detail = await getDetail(`cli-${JOIN_SESSION_A}`);
    assert.equal(detail.status, 200);
    const body = JSON.parse(detail.text) as {
      session: {
        id: string;
        requestCount: number;
        tokenTotal: number | null;
        hasTokenUsage: boolean;
      };
      requests: Array<{
        id: string;
        sessionId: string;
        usage: { totalTokens: number | null } | null;
      }>;
      metrics: { sessionId: string; requestCount: number } | null;
    };
    assert.equal(body.session.id, `cli-${JOIN_SESSION_A}`);
    assert.equal(body.session.requestCount, 3);
    assert.equal(body.session.tokenTotal, 420);
    assert.equal(body.session.hasTokenUsage, true);
    assert.equal(body.requests.length, 3, "the :1079-1082 sessionId filter keeps all three");
    for (const request of body.requests) {
      assert.equal(request.sessionId, `cli-${JOIN_SESSION_A}`);
      assert.match(request.id, /^[A-Za-z0-9._-]{1,128}$/u);
    }
    assert.equal(
      body.requests.reduce((sum, request) => sum + (request.usage?.totalTokens ?? 0), 0),
      420,
    );
    assert.equal(body.metrics?.requestCount, 3);

    // Phase 2 merged the CLI `sessions` row under the sdkSessionId: no split
    // detail route can serve it any more.
    const split = await getDetail(`cli-${JOIN_SDK_A}`);
    assert.equal(split.status, 404);
    assert.deepEqual(JSON.parse(split.text), { error: "not_found" });

    // Coincident ids keep their pre-fix detail payload.
    const coincident = await getDetail(`cli-${JOIN_SESSION_B}`);
    assert.equal(coincident.status, 200);
    const coincidentBody = JSON.parse(coincident.text) as {
      session: { requestCount: number; tokenTotal: number | null };
      requests: Array<{ sessionId: string }>;
    };
    assert.equal(coincidentBody.session.requestCount, 2);
    assert.equal(coincidentBody.session.tokenTotal, 192);
    assert.equal(coincidentBody.requests.length, 2);
    assert.equal(
      coincidentBody.requests.every(
        (request) => request.sessionId === `cli-${JOIN_SESSION_B}`,
      ),
      true,
    );
  } finally {
    restoreEnv();
    configureRedaction({ runSecret: previousSecret, showProjectPaths: true });
    await joinApp?.close();
    await rm(joinBase, { recursive: true, force: true });
  }
});

/**
 * Card 026 Phase 3 (tabled pin): `ServerOptions.copilotHome` is forwarded to
 * the boot scan. Synthetic trees only (DR-10): an empty scan root plus a
 * fixture-built CLI store under an injected home.
 */
async function bootScanSessionCount(options: {
  root: string;
  copilotHome?: string;
  tokenDir: string;
}): Promise<number> {
  const previousSecret = getRedactionRunSecret();
  const running = await startServer({
    host: "127.0.0.1",
    port: 0,
    root: options.root,
    ...(options.copilotHome === undefined ? {} : { copilotHome: options.copilotHome }),
    uiDir: join(dirname(options.root), "dist", "ui"),
    tokenDir: options.tokenDir,
    log: () => undefined,
  });
  try {
    const login = await fetch(new URL("/login", running.url), {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ token: running.token }),
    });
    const cookie = login.headers.get("set-cookie")?.split(";")[0] ?? "";
    assert.ok(cookie.startsWith("session="), "login must set the session cookie");
    const health = await fetch(new URL("/api/health", running.url), { headers: { cookie } });
    const body = (await health.json()) as { sessions: number };
    return body.sessions;
  } finally {
    await running.close();
    configureRedaction({ runSecret: previousSecret, showProjectPaths: true });
  }
}

test("boot scan forwards copilotHome to runScan when set", async () => {
  const tempRoot = await mkdtemp(join(tmpdir(), "vscode-copilot-home-boot-"));
  try {
    const root = join(tempRoot, "appdata", "Code", "User");
    const home = join(tempRoot, "home");
    const tokenDir = join(tempRoot, "tokens");
    await mkdir(root, { recursive: true });
    await mkdir(tokenDir, { recursive: true });
    await buildSqliteFixture(
      join(home, ".copilot", "session-store.db"),
      "copilot-cli-session-store-v10.sql",
    );

    const sessions = await bootScanSessionCount({ root, copilotHome: home, tokenDir });
    assert.ok(sessions > 0, "the injected copilotHome surfaces must be scanned at boot");
  } finally {
    await rm(tempRoot, { recursive: true, force: true });
  }
});

test("boot scan leaves the copilot home unset when copilotHome is undefined", async () => {
  const tempRoot = await mkdtemp(join(tmpdir(), "vscode-copilot-home-unset-"));
  try {
    const root = join(tempRoot, "appdata", "Code", "User");
    const home = join(tempRoot, "home");
    const tokenDir = join(tempRoot, "tokens");
    await mkdir(root, { recursive: true });
    await mkdir(tokenDir, { recursive: true });
    await buildSqliteFixture(
      join(home, ".copilot", "session-store.db"),
      "copilot-cli-session-store-v10.sql",
    );

    const sessions = await bootScanSessionCount({ root, tokenDir });
    assert.equal(sessions, 0, "without copilotHome the home surfaces stay skipped (unchanged default)");
  } finally {
    await rm(tempRoot, { recursive: true, force: true });
  }
});

test("embeddedSession opt-in emits a SameSite=None; Secure; Partitioned session cookie", async () => {
  const previousSecret = getRedactionRunSecret();
  const tempRoot = await mkdtemp(join(tmpdir(), "vscode-copilot-embedded-cookie-"));
  let running: RunningServer | undefined;
  try {
    const root = join(tempRoot, "appdata", "Code", "User");
    const tokenDir = join(tempRoot, "tokens");
    await mkdir(root, { recursive: true });
    await mkdir(tokenDir, { recursive: true });
    running = await startServer({
      host: "127.0.0.1",
      port: 0,
      root,
      uiDir: join(tempRoot, "dist", "ui"),
      tokenDir,
      embeddedSession: true,
      log: () => undefined,
    });

    const login = await fetch(new URL("/login", running.url), {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ token: running.token }),
    });
    assert.equal(login.status, 200);
    const setCookie = login.headers.get("set-cookie");
    assert.ok(setCookie !== null, "login must set the session cookie");
    assert.match(setCookie, /HttpOnly/);
    assert.match(setCookie, /SameSite=None/);
    assert.match(setCookie, /(?:^|; )Secure(?:;|$)/);
    assert.match(setCookie, /(?:^|; )Partitioned(?:;|$)/);
    assert.match(setCookie, /Path=\//);
    assert.match(setCookie, /Max-Age=\d+/);
    assert.equal(/SameSite=Strict/i.test(setCookie), false);
  } finally {
    await running?.close();
    configureRedaction({ runSecret: previousSecret, showProjectPaths: true });
    await rm(tempRoot, { recursive: true, force: true });
  }
});

test("rescan keeps forwarding copilotHome to runScan", async () => {
  const previousSecret = getRedactionRunSecret();
  const tempRoot = await mkdtemp(join(tmpdir(), "vscode-copilot-home-rescan-"));
  let running: RunningServer | undefined;
  try {
    const root = join(tempRoot, "appdata", "Code", "User");
    const home = join(tempRoot, "home");
    const tokenDir = join(tempRoot, "tokens");
    await mkdir(root, { recursive: true });
    await mkdir(tokenDir, { recursive: true });
    await buildSqliteFixture(
      join(home, ".copilot", "session-store.db"),
      "copilot-cli-session-store-v10.sql",
    );
    running = await startServer({
      host: "127.0.0.1",
      port: 0,
      root,
      copilotHome: home,
      uiDir: join(tempRoot, "dist", "ui"),
      tokenDir,
      log: () => undefined,
    });

    const login = await fetch(new URL("/login", running.url), {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ token: running.token }),
    });
    const cookie = login.headers.get("set-cookie")?.split(";")[0] ?? "";
    assert.ok(cookie.startsWith("session="), "login must set the session cookie");

    const rescan = await fetch(new URL("/api/rescan", running.url), {
      method: "POST",
      headers: { cookie },
    });
    assert.equal(rescan.status, 200);
    const body = (await rescan.json()) as { ok: boolean; sessions: number };
    assert.equal(body.ok, true);
    assert.ok(body.sessions > 0, "rescan must keep forwarding copilotHome to runScan");
  } finally {
    await running?.close();
    configureRedaction({ runSecret: previousSecret, showProjectPaths: true });
    await rm(tempRoot, { recursive: true, force: true });
  }
});
