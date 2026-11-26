import assert from "node:assert/strict";
import { readdir, readFile } from "node:fs/promises";
import { join } from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";

import {
  ApiError,
  createApiClient,
  sessionsPath,
  type FetchLike,
} from "../src/web/lib/api.ts";
import type { GroupSummary } from "../src/web/lib/apiTypes.ts";
import {
  ariaSortFor,
  buildProjectGroups,
  createExpandedProjectsStore,
  createGroupingPreferenceStore,
  EXPANDED_PROJECTS_STORAGE_KEY,
  GROUP_BY_PROJECT_STORAGE_KEY,
  groupFilterValue,
  nextSortState,
  NO_PROJECT_KEY,
  parseExpandedProjects,
  serializeExpandedProjects,
  sessionGroupKey,
  tokenCellLabel,
  toggleExpandedProject,
  type StorageLike,
} from "../src/web/lib/sessions.ts";

/**
 * Phase 5 web session list: API path builder, client methods, sort-header
 * cycle, project-group model, disclosure persistence and the component
 * accessibility contract. DOM-free: no React rendering, no real storage.
 */

const WEB_ROOT = fileURLToPath(new URL("../src/web/", import.meta.url));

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

class MemoryStorage implements StorageLike {
  readonly items = new Map<string, string>();

  getItem(key: string): string | null {
    return this.items.get(key) ?? null;
  }

  setItem(key: string, value: string): void {
    this.items.set(key, value);
  }
}

const BLOCKED_STORAGE: StorageLike = {
  getItem() {
    throw new Error("storage blocked");
  },
  setItem() {
    throw new Error("storage blocked");
  },
};

/** A group fixture with sane defaults; `key` alone is enough for most tests. */
function groupFixture(
  overrides: Partial<GroupSummary> & Pick<GroupSummary, "key">,
): GroupSummary {
  const projectPath =
    overrides.projectPath ?? (overrides.key === NO_PROJECT_KEY ? null : overrides.key);
  return {
    projectPath,
    sessionCount: 1,
    firstActivityAt: 1_000,
    lastActivityAt: 2_000,
    sessionIds: [`${overrides.key}-session`],
    ...overrides,
  };
}

/* ------------------------------------------------------------------ api paths */

test("sessionsPath serialises sort, direction and project params", () => {
  assert.equal(sessionsPath(), "/api/sessions?page=1&pageSize=50");
  assert.equal(sessionsPath({ page: 2, pageSize: 10 }), "/api/sessions?page=2&pageSize=10");

  const path = sessionsPath({
    page: 2,
    pageSize: 10,
    sort: "tokens",
    direction: "desc",
    project: "C:\\work\\app",
  });
  assert.equal(
    path,
    "/api/sessions?page=2&pageSize=10&sort=tokens&direction=desc&project=C%3A%5Cwork%5Capp",
  );

  assert.equal(
    sessionsPath({ project: NO_PROJECT_KEY }),
    "/api/sessions?page=1&pageSize=50&project=(no%20project)",
  );
});

test("sessionsPath omits an empty project and clamps nonsense paging", () => {
  assert.equal(sessionsPath({ project: "" }), "/api/sessions?page=1&pageSize=50");
  assert.equal(sessionsPath({ page: 0, pageSize: 0 }), "/api/sessions?page=1&pageSize=1");
  assert.equal(
    sessionsPath({ page: Number.NaN, pageSize: 50 }),
    "/api/sessions?page=1&pageSize=50",
  );
});

/* ---------------------------------------------------------------- api client */

test("sessions() sends the sorted/filtered query to /api/sessions", async () => {
  const testHarness = harness(() => json({ sessions: [], total: 0, page: 3, pageSize: 25 }));
  const client = createApiClient({ fetch: testHarness.fetch, navigate: () => undefined });

  const page = await client.sessions({
    page: 3,
    pageSize: 25,
    sort: "requestCount",
    direction: "asc",
    project: NO_PROJECT_KEY,
  });

  assert.equal(testHarness.calls.length, 1);
  assert.equal(
    testHarness.calls[0]?.input,
    "/api/sessions?page=3&pageSize=25&sort=requestCount&direction=asc&project=(no%20project)",
  );
  assert.equal(testHarness.calls[0]?.init?.method, "GET");
  assert.equal(headersOf(testHarness.calls[0]!).Accept, "application/json");
  assert.equal(testHarness.calls[0]?.init?.cache, "no-store");
  assert.equal(page.page, 3);
});

test("groups() reads the project summary array", async () => {
  const groups = [groupFixture({ key: "C:\\work\\app", sessionCount: 2 })];
  const testHarness = harness(() => json(groups));
  const client = createApiClient({ fetch: testHarness.fetch, navigate: () => undefined });

  const payload = await client.groups();

  assert.equal(testHarness.calls[0]?.input, "/api/groups");
  assert.equal(testHarness.calls[0]?.init?.method, "GET");
  assert.deepEqual(payload, groups);
});

test("rescan() posts to /api/rescan without a body", async () => {
  const testHarness = harness(() =>
    json({ ok: true, sessions: 4, generatedAt: "2026-11-26T10:00:00.000Z" }),
  );
  const client = createApiClient({ fetch: testHarness.fetch, navigate: () => undefined });

  const result = await client.rescan();

  const call = testHarness.calls[0];
  assert.equal(call?.input, "/api/rescan");
  assert.equal(call?.init?.method, "POST");
  assert.equal(headersOf(call!).Accept, "application/json");
  assert.equal(call?.init?.body, undefined);
  assert.equal(result.sessions, 4);
});

test("rescan() propagates the single-flight 409 error shape", async () => {
  const testHarness = harness(() => json({ error: "rescan_in_progress" }, 409));
  const client = createApiClient({
    fetch: testHarness.fetch,
    navigate: (path) => testHarness.navigations.push(path),
  });

  await assert.rejects(client.rescan(), (error: unknown) => {
    assert.ok(error instanceof ApiError);
    assert.equal(error.status, 409);
    assert.equal(error.code, "rescan_in_progress");
    return true;
  });
  assert.deepEqual(testHarness.navigations, []);
});

/* ---------------------------------------------------------------- sort cycle */

test("sort headers cycle asc → desc → clear", () => {
  const first = nextSortState(null, "tokens");
  assert.deepEqual(first, { sort: "tokens", direction: "asc" });

  const second = nextSortState(first, "tokens");
  assert.deepEqual(second, { sort: "tokens", direction: "desc" });

  assert.equal(nextSortState(second, "tokens"), null);
});

test("switching column restarts ascending and aria-sort tracks only the active one", () => {
  const current = { sort: "title" as const, direction: "desc" as const };
  assert.deepEqual(nextSortState(current, "requestCount"), {
    sort: "requestCount",
    direction: "asc",
  });

  assert.equal(ariaSortFor(current, "title"), "descending");
  assert.equal(ariaSortFor({ sort: "title", direction: "asc" }, "title"), "ascending");
  assert.equal(ariaSortFor(current, "tokens"), "none");
  assert.equal(ariaSortFor(null, "tokens"), "none");
});

test("token cell is numeric and only null shows the em dash", () => {
  assert.equal(tokenCellLabel(null), "—");
  assert.equal(tokenCellLabel(0), "0");
  assert.equal(tokenCellLabel(1_234), "1,234");
  assert.equal(tokenCellLabel(1_234_567), "1,234,567");
});

/* ------------------------------------------------------------- project model */

test("buildProjectGroups orders projectPath asc with (no project) last", () => {
  const fixture: GroupSummary[] = [
    groupFixture({
      key: NO_PROJECT_KEY,
      projectPath: null,
      sessionCount: 3,
      sessionIds: ["n1", "n2", "n3"],
    }),
    groupFixture({ key: "C:\\work\\zeta", sessionCount: 2 }),
    groupFixture({ key: "C:\\work\\alpha", sessionCount: 1 }),
  ];

  const model = buildProjectGroups(fixture);

  assert.deepEqual(
    model.map((entry) => entry.label),
    ["C:\\work\\alpha", "C:\\work\\zeta", NO_PROJECT_KEY],
  );
  assert.equal(model.at(-1)?.label, "(no project)");
  assert.equal(model.at(-1)?.key, NO_PROJECT_KEY);
  assert.equal(model.at(-1)?.sessionCount, 3);

  // The response array itself is never re-ordered or mutated.
  assert.deepEqual(
    fixture.map((entry) => entry.key),
    [NO_PROJECT_KEY, "C:\\work\\zeta", "C:\\work\\alpha"],
  );
});

test("buildProjectGroups breaks path ties by key and keeps empty groups", () => {
  const tied = buildProjectGroups([
    groupFixture({ key: "b", projectPath: "C:\\same" }),
    groupFixture({ key: "a", projectPath: "C:\\same" }),
  ]);
  assert.deepEqual(
    tied.map((entry) => entry.key),
    ["a", "b"],
  );

  const empty = buildProjectGroups([
    groupFixture({
      key: "C:\\empty",
      sessionCount: 0,
      firstActivityAt: null,
      lastActivityAt: null,
      sessionIds: [],
    }),
  ]);
  assert.equal(empty.length, 1);
  assert.equal(empty[0]?.sessionCount, 0);
  assert.deepEqual(empty[0]?.sessionIds, []);
});

test("a null project path always becomes the synthetic (no project) group", () => {
  const [synthetic] = buildProjectGroups([
    groupFixture({ key: "server-drift", projectPath: null, sessionCount: 0, sessionIds: [] }),
  ]);
  assert.equal(synthetic?.key, NO_PROJECT_KEY);
  assert.equal(synthetic?.label, "(no project)");
  assert.equal(sessionGroupKey(null), "(no project)");
  assert.equal(sessionGroupKey("C:\\work\\app"), "C:\\work\\app");
  assert.equal(groupFilterValue({ projectPath: null }), NO_PROJECT_KEY);
  assert.equal(groupFilterValue({ projectPath: "C:\\work\\app" }), "C:\\work\\app");

  // Copied ids: mutating the model cannot corrupt the server payload.
  const source = groupFixture({ key: "C:\\work\\app", sessionIds: ["s1"] });
  const [copied] = buildProjectGroups([source]);
  copied?.sessionIds.push("s2");
  assert.deepEqual(source.sessionIds, ["s1"]);
});

/* -------------------------------------------------------------- persistence */

test("expanded projects round-trip through storage deterministically", () => {
  const storage = new MemoryStorage();
  const store = createExpandedProjectsStore(storage);

  assert.deepEqual([...store.read()], []);
  store.write(new Set(["b", "a"]));

  assert.equal(storage.items.get(EXPANDED_PROJECTS_STORAGE_KEY), JSON.stringify(["a", "b"]));
  assert.deepEqual([...createExpandedProjectsStore(storage).read()], ["a", "b"]);
  assert.equal(serializeExpandedProjects(new Set(["b", "a"])), JSON.stringify(["a", "b"]));
});

test("expanded projects tolerate corrupt or non-array storage values", () => {
  assert.deepEqual([...parseExpandedProjects(null)], []);
  assert.deepEqual([...parseExpandedProjects("not json")], []);
  assert.deepEqual([...parseExpandedProjects('{"a":1}')], []);
  assert.deepEqual([...parseExpandedProjects('["a", 7, "", "a", null]')], ["a"]);

  const storage = new MemoryStorage();
  storage.setItem(EXPANDED_PROJECTS_STORAGE_KEY, "broken");
  assert.deepEqual([...createExpandedProjectsStore(storage).read()], []);
});

test("blocked or absent storage degrades to an in-memory expanded set", () => {
  for (const storage of [BLOCKED_STORAGE, null]) {
    const store = createExpandedProjectsStore(storage);
    assert.deepEqual([...store.read()], [], "no persisted value yet");
    store.write(new Set(["C:\\work\\app"]));
    assert.deepEqual([...store.read()], ["C:\\work\\app"], "in-memory fallback still works");
  }
});

test("toggleExpandedProject is immutable", () => {
  const before = new Set(["a"]);
  const opened = toggleExpandedProject(before, "b");
  assert.deepEqual([...before], ["a"]);
  assert.deepEqual([...opened].sort(), ["a", "b"]);
  assert.deepEqual([...toggleExpandedProject(opened, "a")], ["b"]);
});

test("grouping preference defaults OFF and persists the toggle", () => {
  const storage = new MemoryStorage();
  const store = createGroupingPreferenceStore(storage);
  assert.equal(store.read(), false, "v1 plain table is the default view");

  store.write(true);
  assert.equal(storage.items.get(GROUP_BY_PROJECT_STORAGE_KEY), "true");
  assert.equal(createGroupingPreferenceStore(storage).read(), true);

  store.write(false);
  assert.equal(createGroupingPreferenceStore(storage).read(), false);
});

test("blocked storage keeps the grouping toggle in memory", () => {
  for (const storage of [BLOCKED_STORAGE, null]) {
    const store = createGroupingPreferenceStore(storage);
    assert.equal(store.read(), false);
    store.write(true);
    assert.equal(store.read(), true);
  }
});

/* ------------------------------------------------- component contract (static) */

test("SessionList owns no storage access and exposes the a11y contract", async () => {
  const source = await readFile(join(WEB_ROOT, "components", "SessionList.tsx"), "utf8");

  // Storage belongs to lib/sessions.ts; the component uses the bound stores.
  assert.equal(/localStorage|sessionStorage/.test(source), false);
  assert.ok(source.includes("createExpandedProjectsStore"));
  assert.ok(source.includes("createGroupingPreferenceStore"));

  // aria-sort is the sort mechanism; aria-expanded drives the accordion.
  assert.ok(source.includes("aria-sort={ariaSortFor(sortState, column.sort)}"));
  assert.ok(source.includes("aria-expanded={expanded}"));
  assert.ok(source.includes("aria-pressed={groupByProject}"));

  // Numeric tokens replace the v1 badge and groups are fetched from the API.
  assert.ok(source.includes("tokenCellLabel(session.tokenTotal)"));
  assert.equal(source.includes("session.hasTokenUsage"), false);
  assert.ok(/\.groups\(\)/.test(source));
});

test("no component under src/web/components reads browser storage directly", async () => {
  const entries = await readdir(join(WEB_ROOT, "components"), { recursive: true });
  const sources = entries.filter((entry) => entry.endsWith(".tsx") || entry.endsWith(".ts"));
  assert.ok(sources.length > 0, "expected component sources");

  for (const relative of sources) {
    const source = await readFile(join(WEB_ROOT, "components", relative), "utf8");
    assert.equal(
      /localStorage|sessionStorage/.test(source),
      false,
      `${relative} must use the lib/sessions.ts store, not browser storage`,
    );
  }
});
