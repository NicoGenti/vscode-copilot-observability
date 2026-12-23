import assert from "node:assert/strict";
import { mkdir, mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { test } from "node:test";
import { fileURLToPath } from "node:url";

import {
  scanVsCodeStorage,
  type AdapterScanResult,
  type RawSessionStateSession,
  type RawStoreChatLink,
  type RawStoreSession,
} from "../src/adapter/index.ts";
import {
  buildViewData,
  normalizeScan,
  redactSession,
  storeChatTitles,
} from "../src/core/index.ts";

/**
 * Card 021 Phase 1 — session titles from agent-host `chats_v2.metadata`.
 *
 * Synthetic fixtures only (DR-10/DR-12); no live storage is read.
 */

const FIXTURES_ROOT = fileURLToPath(new URL("./fixtures/", import.meta.url));
const FIXED_GENERATED_AT = "2026-12-22T00:00:00.000Z";

const SESSION_1 = "11111111-1111-4111-8111-111111111111";
const SESSION_2 = "22222222-2222-4222-8222-222222222222";

async function withTempDir(run: (root: string, home: string) => Promise<void>): Promise<void> {
  const tempRoot = await mkdtemp(join(tmpdir(), "vscode-copilot-store-titles-"));
  try {
    const root = join(tempRoot, "user");
    const home = join(tempRoot, "home");
    await mkdir(root, { recursive: true });
    await mkdir(home, { recursive: true });
    await run(root, home);
  } finally {
    await rm(tempRoot, { recursive: true, force: true });
  }
}

async function writeAgentHostDb(
  root: string,
  mutate?: (db: DatabaseSync) => void,
): Promise<void> {
  const dbPath = join(root, "globalStorage", "agent-host.db");
  await mkdir(dirname(dbPath), { recursive: true });
  const db = new DatabaseSync(dbPath);
  try {
    db.exec(await readFile(join(FIXTURES_ROOT, "agent-host-schema-v1.sql"), "utf8"));
    mutate?.(db);
  } finally {
    db.close();
  }
}

function handScan(
  sessions: RawStoreSession[],
  chatLinks: RawStoreChatLink[],
  sessionState: RawSessionStateSession[] = [],
): AdapterScanResult {
  return {
    sessions: [],
    requests: [],
    diagnostics: [],
    stats: { filesScanned: 0, jsonlLines: 0, skipped: 0 },
    stores: {
      sessions,
      usageEvents: [],
      chatLinks,
      agentHostProjectState: [],
      storesScanned: ["agent-host", "copilot-cli"],
      filteredProviderCounts: {},
    },
    projectMappings: [],
    sessionState,
  };
}

function chatLink(
  ownerTail: string,
  overrides: Partial<RawStoreChatLink> = {},
): RawStoreChatLink {
  return {
    store: "agent-host",
    ownerSessionUri: `agent://copilot/${ownerTail}`,
    chatUri: "chat://synthetic/non-default",
    ...overrides,
  };
}

function normalizedTitle(scan: AdapterScanResult, tail: string): string | null {
  const session = normalizeScan(scan).sessions.find(
    (candidate) => candidate.id === `cli-${tail}`,
  );
  assert.ok(session, `session cli-${tail} must normalize`);
  return session.title;
}

/* ------------------------------------------------------------ adapter seam */

test("card 021 P1: adapter extracts object and JSON-string metadata title fields", async () => {
  await withTempDir(async (root, home) => {
    await writeAgentHostDb(root, (db) => {
      db.exec(
        "UPDATE chats_v2 SET tombstoned = 'true' WHERE chat_uri = 'chat://11111111/child'",
      );
    });
    const scan = await scanVsCodeStorage({ root, copilotHome: home });
    const links = scan.stores?.chatLinks ?? [];
    assert.equal(links.length, 3);

    const defaultChat = links.find((link) => link.chatUri === "chat://11111111/default");
    assert.ok(defaultChat);
    assert.equal(defaultChat.chatTitle, "Synthetic Agent Host Title");
    assert.equal(defaultChat.chatTitleSource, "agent");
    assert.equal(defaultChat.tombstoned, false);

    const childChat = links.find((link) => link.chatUri === "chat://11111111/child");
    assert.ok(childChat, "sub-agent chat rows are included");
    assert.equal(childChat.parentChat, "chat://11111111/default");
    assert.equal(childChat.chatTitle, "Synthetic Tombstoned User Title");
    assert.equal(childChat.chatTitleSource, "user");
    assert.equal(childChat.tombstoned, true);

    const encodedDataChat = links.find(
      (link) => link.chatUri === "ahp-chat://22222222/default",
    );
    assert.ok(encodedDataChat, "the non-default namespace row is surfaced");
    assert.equal(encodedDataChat.chatTitle, "Synthetic Non-Default User Title");
    assert.equal(encodedDataChat.chatTitleSource, "user");
    assert.equal(encodedDataChat.tombstoned, false);
  });
});

test("card 021 P1: malformed metadata is skipped without a diagnostic", async () => {
  await withTempDir(async (root, home) => {
    await writeAgentHostDb(root, (db) => {
      db.exec(
        "UPDATE chats_v2 SET metadata = '{not-json' WHERE chat_uri = 'chat://11111111/default'",
      );
      db.exec(
        "UPDATE chats_v2 SET metadata = '{\"data\":\"{bad-json\",\"metadataVersion\":1}' WHERE chat_uri = 'chat://11111111/child'",
      );
    });
    const scan = await scanVsCodeStorage({ root, copilotHome: home });
    assert.deepEqual(
      scan.diagnostics.map((diagnostic) => diagnostic.code).sort(),
      ["project-state-invalid", "provider-filtered"].sort(),
      "no metadata parse diagnostic is emitted",
    );
    const links = scan.stores?.chatLinks ?? [];
    assert.equal(links.length, 3);
    for (const chatUri of ["chat://11111111/default", "chat://11111111/child"]) {
      const link = links.find((candidate) => candidate.chatUri === chatUri);
      assert.ok(link);
      assert.equal(Object.hasOwn(link, "chatTitle"), false);
      assert.equal(Object.hasOwn(link, "chatTitleSource"), false);
    }
  });
});

test("card 021 P1: empty, whitespace and non-string summaries yield no title", async () => {
  await withTempDir(async (root, home) => {
    await writeAgentHostDb(root, (db) => {
      db.exec(
        "UPDATE chats_v2 SET metadata = '{\"data\":{\"summary\":\"\",\"titleSource\":\"user\"}}' WHERE chat_uri = 'chat://11111111/default'",
      );
      db.exec(
        "UPDATE chats_v2 SET metadata = '{\"data\":{\"summary\":\"   \",\"titleSource\":\"agent\"}}' WHERE chat_uri = 'chat://11111111/child'",
      );
      db.exec(
        "UPDATE chats_v2 SET metadata = '{\"data\":{\"summary\":42,\"titleSource\":\"user\"}}' WHERE chat_uri = 'ahp-chat://22222222/default'",
      );
    });
    const scan = await scanVsCodeStorage({ root, copilotHome: home });
    for (const link of scan.stores?.chatLinks ?? []) {
      assert.equal(Object.hasOwn(link, "chatTitle"), false, link.chatUri ?? "chat");
    }
  });
});

test("card 021 P1: bad titleSource keeps the title but leaves the typed source undefined", async () => {
  await withTempDir(async (root, home) => {
    await writeAgentHostDb(root, (db) => {
      db.exec(
        "UPDATE chats_v2 SET metadata = '{\"data\":{\"summary\":\"Synthetic Title With Bad Source\",\"titleSource\":123}}' WHERE chat_uri = 'chat://11111111/default'",
      );
      db.exec(
        "UPDATE chats_v2 SET metadata = '{\"data\":{\"summary\":\"Synthetic Title With Unknown Source\",\"titleSource\":\"owner\"}}' WHERE chat_uri = 'chat://11111111/child'",
      );
    });
    const scan = await scanVsCodeStorage({ root, copilotHome: home });
    const links = scan.stores?.chatLinks ?? [];
    const defaultChat = links.find((link) => link.chatUri === "chat://11111111/default");
    assert.ok(defaultChat);
    assert.equal(defaultChat.chatTitle, "Synthetic Title With Bad Source");
    assert.equal(Object.hasOwn(defaultChat, "chatTitleSource"), false);
    const childChat = links.find((link) => link.chatUri === "chat://11111111/child");
    assert.ok(childChat);
    assert.equal(childChat.chatTitle, "Synthetic Title With Unknown Source");
    assert.equal(Object.hasOwn(childChat, "chatTitleSource"), false);
  });
});

/* --------------------------------------------------------------- core seam */

test("card 021 P1: title precedence is user > agent > auto", () => {
  const id = "a1111111-1111-4111-8111-111111111111";
  const chatLinks = [
    chatLink(id, {
      chatUri: "chat://precedence/user",
      chatOrder: 5,
      chatTitle: "User Title",
      chatTitleSource: "user",
    }),
    chatLink(id, {
      chatUri: "chat://precedence/agent",
      chatOrder: 0,
      chatTitle: "Agent Title",
      chatTitleSource: "agent",
    }),
    chatLink(id, {
      chatUri: "chat://precedence/auto",
      chatOrder: 0,
      chatTitle: "Auto Title",
      chatTitleSource: "auto",
    }),
  ];
  const scan = handScan(
    [{ store: "agent-host", sessionId: `agent://copilot/${id}`, provider: "copilotcli" }],
    chatLinks,
  );
  assert.equal(normalizedTitle(scan, id), "User Title");
  const session = normalizeScan(scan).sessions.find(
    (candidate) => candidate.id === `cli-${id}`,
  );
  assert.equal(session?.titleSource, "agent-host");
  assert.equal(storeChatTitles(chatLinks).get(`agent://copilot/${id}`), "User Title");
});

test("card 021 P1: equal-precedence ties resolve by chat_order then chat_uri", () => {
  const id = "a2222222-2222-4222-8222-222222222222";
  const scan = handScan(
    [{ store: "agent-host", sessionId: `agent://copilot/${id}`, provider: "copilotcli" }],
    [
      chatLink(id, {
        chatUri: "chat://tie/a",
        chatOrder: 2,
        chatTitle: "Later Order A",
        chatTitleSource: "agent",
      }),
      chatLink(id, {
        chatUri: "chat://tie/z",
        chatOrder: 1,
        chatTitle: "Order One Z",
        chatTitleSource: "agent",
      }),
      chatLink(id, {
        chatUri: "chat://tie/b",
        chatOrder: 1,
        chatTitle: "Order One B",
        chatTitleSource: "agent",
      }),
      chatLink(id, {
        chatUri: "chat://tie/0",
        chatTitle: "No Order",
        chatTitleSource: "agent",
      }),
    ],
  );
  assert.equal(normalizedTitle(scan, id), "Order One B");
});

test("card 021 P1: tombstoned titled chats never contribute and all-tombstoned stays untitled", () => {
  const tombstonedSession = "a3333333-3333-4333-8333-333333333333";
  const emptySession = "a4444444-4444-4444-8444-444444444444";
  const scan = handScan(
    [
      {
        store: "agent-host",
        sessionId: `agent://copilot/${tombstonedSession}`,
        provider: "copilotcli",
      },
      {
        store: "agent-host",
        sessionId: `agent://copilot/${emptySession}`,
        provider: "copilotcli",
      },
    ],
    [
      chatLink(tombstonedSession, {
        chatUri: "chat://tombstoned/user",
        chatOrder: 0,
        chatTitle: "Tombstoned User Title",
        chatTitleSource: "user",
        tombstoned: true,
      }),
      chatLink(tombstonedSession, {
        chatUri: "chat://tombstoned/auto",
        chatOrder: 99,
        chatTitle: "Lower Precedence Auto Title",
        chatTitleSource: "auto",
        tombstoned: false,
      }),
      chatLink(emptySession, {
        chatUri: "chat://tombstoned/only",
        chatTitle: "Only Tombstoned Title",
        chatTitleSource: "user",
        tombstoned: true,
      }),
    ],
  );
  assert.equal(normalizedTitle(scan, tombstonedSession), "Lower Precedence Auto Title");
  const empty = normalizeScan(scan).sessions.find(
    (candidate) => candidate.id === `cli-${emptySession}`,
  );
  assert.ok(empty);
  assert.equal(empty.title, null);
  assert.match(redactSession(empty).title, /^untitled [0-9a-f]{8}$/);
});

test("card 021 P1: fill-only preserves existing carriers and titles derived agent-host-copilotcli sessions", () => {
  const derivedId = "a5555555-5555-4555-8555-555555555555";
  const eventId = "a6666666-6666-4666-8666-666666666666";
  const workspaceId = "a7777777-7777-4777-8777-777777777777";
  const scan = handScan(
    [
      // Derived agent-host + copilot-cli session; agent-host base record survives.
      { store: "agent-host", sessionId: `agent://copilot/${derivedId}`, provider: "copilotcli" },
      { store: "copilot-cli", sessionId: derivedId },
      { store: "agent-host", sessionId: `agent://copilot/${eventId}`, provider: "copilotcli" },
      { store: "copilot-cli", sessionId: workspaceId },
    ],
    [
      chatLink(derivedId, {
        chatUri: "ahp-chat://derived/non-default",
        parentChat: "chat://derived/parent",
        chatOrder: 1,
        chatTitle: "Derived Store Title",
        chatTitleSource: "user",
      }),
      chatLink(eventId, {
        chatUri: "chat://event/default",
        chatTitle: "Store Title That Must Lose",
        chatTitleSource: "user",
      }),
      chatLink(workspaceId, {
        chatUri: "chat://workspace/default",
        chatTitle: "Store Workspace Loser",
        chatTitleSource: "user",
      }),
    ],
    [
      {
        sessionId: eventId,
        relativePath: `.copilot/session-state/${eventId}`,
        workspacePresent: false,
        eventsPresent: true,
        eventCount: 1,
        events: [
          {
            id: "evt-title",
            type: "session.title_changed",
            titleChanged: { title: "Persisted Event Title" },
          },
        ],
      },
      {
        sessionId: workspaceId,
        relativePath: `.copilot/session-state/${workspaceId}`,
        workspacePresent: true,
        workspace: { id: workspaceId, name: "Workspace Title", userNamed: true },
        eventsPresent: false,
        eventCount: 0,
        events: [],
      },
    ],
  );
  const normalized = normalizeScan(scan);
  const byId = new Map(normalized.sessions.map((session) => [session.id, session]));

  const derived = byId.get(`cli-${derivedId}`);
  assert.ok(derived);
  assert.equal(derived.title, "Derived Store Title");
  assert.equal(derived.titleSource, "agent-host");
  assert.equal(derived.originStore, "agent-host");
  assert.equal(derived.sessionType, "agent-host-copilotcli");

  const eventTitled = byId.get(`cli-${eventId}`);
  assert.ok(eventTitled);
  assert.equal(eventTitled.title, "Persisted Event Title");
  assert.equal(Object.hasOwn(eventTitled, "titleSource"), false);

  const workspaceTitled = byId.get(`cli-${workspaceId}`);
  assert.ok(workspaceTitled);
  assert.equal(workspaceTitled.title, "Workspace Title");
  assert.equal(Object.hasOwn(workspaceTitled, "titleSource"), false);
});

test("card 021 P1: legacy chats_v2 falls back to pre-021 chat links without titles or diagnostics", async () => {
  await withTempDir(async (root, home) => {
    await writeAgentHostDb(root, (db) => {
      db.exec("ALTER TABLE chats_v2 DROP COLUMN metadata");
      db.exec("ALTER TABLE chats_v2 DROP COLUMN tombstoned");
      db.exec("ALTER TABLE chats_v2 DROP COLUMN provider_data");
    });
    const scan = await scanVsCodeStorage({ root, copilotHome: home });
    const links = scan.stores?.chatLinks ?? [];
    assert.equal(links.length, 3, "chat links survive the legacy projection retry");
    for (const link of links) {
      assert.equal(Object.hasOwn(link, "chatTitle"), false);
      assert.equal(Object.hasOwn(link, "chatTitleSource"), false);
    }
    assert.equal(
      scan.diagnostics.some((diagnostic) => diagnostic.code === "sqlite-query-error"),
      false,
      "the fallback must not emit a SQLite query diagnostic",
    );
    assert.equal(
      scan.diagnostics.some((diagnostic) => diagnostic.message.includes("SQLite query failed")),
      false,
    );
  });
});

test("card 021 P1: full owner_session_uri keys prevent tail collisions across owner URIs", () => {
  const id = "a8888888-8888-4888-8888-888888888888";
  const validOwner = `agent://copilot/${id}`;
  const collidingOwner = `agent://other/${id}`;
  const chatLinks = [
    chatLink(id, {
      ownerSessionUri: validOwner,
      chatUri: "chat://collision/copilot",
      chatTitle: "Correct Copilot Title",
      chatTitleSource: "agent",
    }),
    chatLink(id, {
      ownerSessionUri: collidingOwner,
      chatUri: "chat://collision/other",
      chatTitle: "Wrong Tail Title",
      chatTitleSource: "user",
    }),
  ];
  const scan = handScan(
    [{ store: "agent-host", sessionId: validOwner, provider: "copilotcli" }],
    chatLinks,
  );
  assert.equal(normalizedTitle(scan, id), "Correct Copilot Title");
  const titles = storeChatTitles(chatLinks);
  assert.equal(titles.get(validOwner), "Correct Copilot Title");
  assert.equal(titles.get(collidingOwner), "Wrong Tail Title");
});

test("card 021 P1: fixture scans are byte-identical and CLI sessions.summary is never a title", async () => {
  await withTempDir(async (root, home) => {
    await writeAgentHostDb(root);
    const cliDbPath = join(home, ".copilot", "session-store.db");
    await mkdir(dirname(cliDbPath), { recursive: true });
    const cliDb = new DatabaseSync(cliDbPath);
    try {
      cliDb.exec(await readFile(join(FIXTURES_ROOT, "copilot-cli-session-store-v10.sql"), "utf8"));
      cliDb.exec(
        "UPDATE sessions SET summary = 'Synthetic CLI Auto Summary' WHERE id = 'cli-session-1'",
      );
    } finally {
      cliDb.close();
    }

    const firstScan = await scanVsCodeStorage({ root, copilotHome: home });
    const secondScan = await scanVsCodeStorage({ root, copilotHome: home });
    assert.equal(JSON.stringify(firstScan), JSON.stringify(secondScan));
    assert.equal(
      JSON.stringify(firstScan).includes("Synthetic CLI Auto Summary"),
      false,
      "the CLI store sessions.summary is never read into the scan result",
    );

    const firstView = buildViewData(normalizeScan(firstScan), {
      generatedAt: FIXED_GENERATED_AT,
    });
    const secondView = buildViewData(normalizeScan(secondScan), {
      generatedAt: FIXED_GENERATED_AT,
    });
    assert.equal(JSON.stringify(firstView), JSON.stringify(secondView));

    const byId = new Map(firstView.sessions.map((session) => [session.id, session]));
    assert.equal(byId.get(`cli-${SESSION_1}`)?.title, "Synthetic Agent Host Title");
    assert.equal(byId.get(`cli-${SESSION_2}`)?.title, "Synthetic Non-Default User Title");
    assert.match(byId.get("cli-cli-session-1")?.title ?? "", /^untitled [0-9a-f]{8}$/);
    assert.equal(
      byId.get("cli-cli-session-1")?.title?.includes("Synthetic CLI Auto Summary"),
      false,
    );
  });
});
