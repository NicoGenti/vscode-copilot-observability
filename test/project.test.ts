import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { mkdir, mkdtemp, readFile, rm, stat, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { test } from "node:test";
import { fileURLToPath } from "node:url";

import {
  parseWorkspaceYaml,
  projectMappingsFromStoreSessions,
  readAgentHostProjectMappings,
  readSidebarSessionMappings,
  readWorkspaceDescriptor,
  readWorkspaceStorageProjectMappings,
  sessionStateProjectMapping,
  toFileSystemPath,
} from "../src/adapter/project.ts";
import type { AdapterDiagnostic, RawStoreSession } from "../src/adapter/types.ts";

/**
 * Phase 1 project-resolver verification: `src/adapter/project.ts` in isolation.
 * Every path is synthetic and temp-based; no live VS Code or Copilot storage is
 * read (DR-10).
 */

const FIXTURES_ROOT = fileURLToPath(new URL("./fixtures/", import.meta.url));
const HASH_SINGLE = "aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa";
const HASH_MULTI = "bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb";
const HASH_INVALID = "cccccccccccccccccccccccccccccccc";

async function withTempDir(run: (directory: string) => Promise<void>): Promise<void> {
  const directory = await mkdtemp(join(tmpdir(), "vscode-copilot-project-"));
  try {
    await run(directory);
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
}

async function writeJsonFile(absolutePath: string, value: unknown): Promise<void> {
  await mkdir(dirname(absolutePath), { recursive: true });
  await writeFile(absolutePath, JSON.stringify(value), "utf8");
}

test("reads a single-root workspace.json `folder` shape", async () => {
  await withTempDir(async (directory) => {
    const workspaceJson = join(directory, "workspace.json");
    await writeJsonFile(workspaceJson, { folder: "C:/work/synthetic-single" });

    const descriptor = await readWorkspaceDescriptor(workspaceJson, HASH_SINGLE);
    assert.ok(descriptor);
    assert.equal(descriptor.source, "folder");
    assert.equal(descriptor.isMultiRoot, false);
    assert.deepEqual(descriptor.folders, ["C:/work/synthetic-single"]);
  });
});

test("reads multi-root `workspace` as object, array and URI forms", async () => {
  await withTempDir(async (directory) => {
    const objectForm = join(directory, "objects.json");
    await writeJsonFile(objectForm, {
      workspace: [{ folder: "C:/work/multi-a" }, { path: "C:/work/multi-b" }],
    });
    const descriptor = await readWorkspaceDescriptor(objectForm, HASH_MULTI);
    assert.ok(descriptor);
    assert.equal(descriptor.source, "workspace");
    assert.equal(descriptor.isMultiRoot, true);
    assert.deepEqual(descriptor.folders, ["C:/work/multi-a", "C:/work/multi-b"]);

    const arrayForm = join(directory, "array.json");
    await writeJsonFile(arrayForm, { workspace: ["C:/work/array-a"] });
    const arrayDescriptor = await readWorkspaceDescriptor(arrayForm, HASH_MULTI);
    assert.ok(arrayDescriptor);
    assert.deepEqual(arrayDescriptor.folders, ["C:/work/array-a"]);
    assert.equal(arrayDescriptor.isMultiRoot, false);

    const stringForm = join(directory, "string.json");
    await writeJsonFile(stringForm, { workspace: "file:///C:/work/uri-project" });
    const stringDescriptor = await readWorkspaceDescriptor(stringForm, HASH_MULTI);
    assert.ok(stringDescriptor);
    assert.deepEqual(stringDescriptor.folders, [toFileSystemPath("file:///C:/work/uri-project")]);
  });
});

test("resolves every workspaceStorage hash and diagnoses malformed workspace.json", async () => {
  await withTempDir(async (directory) => {
    await writeJsonFile(join(directory, "workspaceStorage", HASH_SINGLE, "workspace.json"), {
      folder: "C:/work/synthetic-single",
    });
    await writeJsonFile(join(directory, "workspaceStorage", HASH_MULTI, "workspace.json"), {
      workspace: [{ folder: "C:/work/multi-a" }, { folder: "C:/work/multi-b" }],
    });
    await mkdir(join(directory, "workspaceStorage", HASH_INVALID), { recursive: true });
    await writeFile(
      join(directory, "workspaceStorage", HASH_INVALID, "workspace.json"),
      "{ not json",
      "utf8",
    );

    const diagnostics: AdapterDiagnostic[] = [];
    const mappings = await readWorkspaceStorageProjectMappings(directory, diagnostics);

    assert.equal(mappings.length, 2);
    assert.deepEqual(
      mappings.map((mapping) => mapping.workspaceHash).sort(),
      [HASH_SINGLE, HASH_MULTI].sort(),
    );
    const multi = mappings.find((mapping) => mapping.workspaceHash === HASH_MULTI);
    assert.ok(multi);
    assert.equal(multi.isMultiRoot, true);
    assert.equal(multi.folderCount, 2);
    assert.equal(multi.projectPath, "C:/work/multi-a");

    assert.equal(diagnostics.length, 1);
    assert.equal(diagnostics[0]?.code, "project-workspace-invalid");
    assert.equal(diagnostics[0]?.file, `workspaceStorage/${HASH_INVALID}/workspace.json`);
  });
});

test("parses flat workspace.yaml keys tolerantly and ignores unknown/nested lines", () => {
  const workspace = parseWorkspaceYaml(
    [
      "__schemaVersion: 1",
      "id: session-yaml-1",
      'cwd: "C:/work/quoted-project"',
      "git_root: C:/work/quoted-project",
      "branch: synthetic-branch",
      "repository: synthetic-org/synthetic-repo",
      "user_named: true",
      "summary_count: 3",
      "fork_count: not-a-number",
      "created_at: 2026-01-02T03:04:05.000Z",
      "unknown_future_key: ignored",
      "nested_block:",
      "  cwd: C:/work/ignored-nested",
      "",
    ].join("\n"),
  );

  assert.equal(workspace.id, "session-yaml-1");
  assert.equal(workspace.cwd, "C:/work/quoted-project");
  assert.equal(workspace.gitRoot, "C:/work/quoted-project");
  assert.equal(workspace.branch, "synthetic-branch");
  assert.equal(workspace.repository, "synthetic-org/synthetic-repo");
  assert.equal(workspace.userNamed, true);
  assert.equal(workspace.summaryCount, 3);
  assert.equal(workspace.forkCount, undefined);
  assert.equal(workspace.createdAt, "2026-01-02T03:04:05.000Z");
});

test("maps a session-state workspace to a project mapping (cwd wins over git_root)", () => {
  const mapping = sessionStateProjectMapping("session-yaml-1", {
    cwd: "C:/work/cwd-project",
    gitRoot: "C:/work/repo-root",
    branch: "synthetic-branch",
    repository: "synthetic-org/synthetic-repo",
  });
  assert.ok(mapping);
  assert.equal(mapping.source, "session-workspace-yaml");
  assert.equal(mapping.projectPath, "C:/work/cwd-project");
  assert.equal(mapping.gitRoot, "C:/work/repo-root");
  assert.equal(mapping.displayName, "cwd-project");

  assert.equal(sessionStateProjectMapping("empty", {}), undefined);

  const withoutPath = sessionStateProjectMapping("repo-only", {
    repository: "synthetic-org/synthetic-repo",
  });
  assert.ok(withoutPath);
  assert.equal(withoutPath.projectPath, undefined);
  assert.equal(withoutPath.repository, "synthetic-org/synthetic-repo");
});

test("reads sidebar-sessions-state cwd -> sessionIds mappings", async () => {
  await withTempDir(async (directory) => {
    const stateDirectory = join(directory, ".copilot", "sidebar-sessions-state");
    await writeJsonFile(join(stateDirectory, "abc123.json"), {
      schemaVersion: 1,
      cwd: "C:/work/sidebar-project",
      sessionIds: ["sidebar-session-1", "sidebar-session-2"],
    });
    await writeFile(join(stateDirectory, "corrupt.json"), "not json", "utf8");

    const mappings = await readSidebarSessionMappings(directory);
    assert.equal(mappings.length, 2);
    assert.deepEqual(mappings.map((mapping) => mapping.sessionId).sort(), [
      "sidebar-session-1",
      "sidebar-session-2",
    ]);
    assert.equal(
      mappings.every(
        (mapping) =>
          mapping.source === "sidebar-sessions-state" &&
          mapping.projectPath === "C:/work/sidebar-project",
      ),
      true,
    );
  });
});

test("skips project files past the injected read caps with a diagnostic", async () => {
  await withTempDir(async (directory) => {
    const workspaceJson = join(directory, "workspaceStorage", HASH_SINGLE, "workspace.json");
    await writeJsonFile(workspaceJson, { folder: "C:/work/synthetic-capped" });

    const workspaceDiagnostics: AdapterDiagnostic[] = [];
    const descriptor = await readWorkspaceDescriptor(
      workspaceJson,
      HASH_SINGLE,
      workspaceDiagnostics,
      undefined,
      8,
    );
    assert.equal(descriptor, undefined);
    assert.equal(workspaceDiagnostics.length, 1);
    assert.equal(workspaceDiagnostics[0]?.code, "oversized-file");
    assert.equal(workspaceDiagnostics[0]?.file, `workspaceStorage/${HASH_SINGLE}/workspace.json`);

    const sidebarDirectory = join(directory, ".copilot", "sidebar-sessions-state");
    await writeJsonFile(join(sidebarDirectory, "capped.json"), {
      schemaVersion: 1,
      cwd: "C:/work/sidebar-capped",
      sessionIds: ["sidebar-capped-1"],
    });

    const sidebarDiagnostics: AdapterDiagnostic[] = [];
    const mappings = await readSidebarSessionMappings(directory, sidebarDiagnostics, 8);
    assert.deepEqual(mappings, []);
    assert.equal(sidebarDiagnostics.length, 1);
    assert.equal(sidebarDiagnostics[0]?.code, "oversized-file");
    assert.equal(sidebarDiagnostics[0]?.file, ".copilot/sidebar-sessions-state/capped.json");
  });
});

/**
 * MEDIUM-3 regression pin: the read deadline is classified through the signal
 * kept in scope (`signal.aborted`), not only through the thrown error's name.
 * Determinism comes from the fixture size, not from a lucky scheduler: 16 MiB
 * (well under the default 50 MiB cap) cannot be read and UTF-8 decoded inside
 * a 1 ms deadline even at an optimistic 10 GB/s page-cache rate, so the timeout
 * branch is reached by construction on every run.
 */
test("reports a read-timeout diagnostic when the read deadline elapses", async () => {
  await withTempDir(async (directory) => {
    const workspaceJson = join(directory, "workspaceStorage", HASH_SINGLE, "workspace.json");
    // Synthetic padding keeps the read alive past the deadline; generated in
    // memory and written once (DR-10 fixture, never committed).
    await writeJsonFile(workspaceJson, {
      folder: "C:/work/synthetic-timeout",
      padding: "x".repeat(16 * 1024 * 1024),
    });

    const workspaceDiagnostics: AdapterDiagnostic[] = [];
    const descriptor = await readWorkspaceDescriptor(
      workspaceJson,
      HASH_SINGLE,
      workspaceDiagnostics,
      undefined,
      undefined,
      1,
    );
    assert.equal(descriptor, undefined, "an aborted read must not yield a descriptor");
    assert.equal(workspaceDiagnostics.length, 1);
    assert.equal(workspaceDiagnostics[0]?.code, "read-timeout");
    assert.equal(workspaceDiagnostics[0]?.file, `workspaceStorage/${HASH_SINGLE}/workspace.json`);
  });
});

test("reads agent-host project state read-only and excludes filtered sessions", async () => {
  await withTempDir(async (directory) => {
    const storePath = join(directory, "agent-host.db");
    const db = new DatabaseSync(storePath);
    try {
      db.exec(await readFile(join(FIXTURES_ROOT, "agent-host-schema-v1.sql"), "utf8"));
    } finally {
      db.close();
    }

    const before = await stat(storePath);
    const beforeBytes = await readFile(storePath);
    const readOnly = new DatabaseSync(storePath, { readOnly: true });
    let result: ReturnType<typeof readAgentHostProjectMappings> | undefined;
    try {
      result = readAgentHostProjectMappings(
        readOnly,
        new Set([
          "agent://copilot/11111111-1111-4111-8111-111111111111",
          "agent://copilot/22222222-2222-4222-8222-222222222222",
        ]),
      );
    } finally {
      readOnly.close();
    }
    assert.ok(result);
    const after = await stat(storePath);
    const afterBytes = await readFile(storePath);

    assert.equal(createHash("sha256").update(beforeBytes).digest("hex"), createHash("sha256").update(afterBytes).digest("hex"));
    assert.equal(after.size, before.size);

    const copilot = result.projectStates.find(
      (state) => state.sessionUri === "agent://copilot/11111111-1111-4111-8111-111111111111",
    );
    assert.ok(copilot);
    assert.equal(copilot.projectUri, toFileSystemPath("file:///C:/work/synthetic-project"));
    assert.equal(copilot.projectResolved, "C:/work/synthetic-project");
    assert.equal(copilot.projectDisplayName, "synthetic-project");
    assert.equal(copilot.branch, "synthetic-branch");
    assert.deepEqual(copilot.baseBranches, ["main"]);
    assert.deepEqual(copilot.folderKeys, ["root"]);
    assert.deepEqual(copilot.workingDirectories, ["C:/work/synthetic-project"]);

    assert.equal(
      result.projectStates.some((state) =>
        state.sessionUri.includes("claude"),
      ),
      false,
      "filtered provider sessions must not yield project state",
    );

    const mapping = result.mappings.find(
      (candidate) =>
        candidate.sessionId === "agent://copilot/11111111-1111-4111-8111-111111111111",
    );
    assert.ok(mapping);
    assert.equal(mapping.source, "agent-host-project-state");
    assert.equal(mapping.projectPath, "C:/work/synthetic-project");
    assert.equal(mapping.displayName, "synthetic-project");
  });
});

test("rejects non-path project state values and falls back to the real uri path", async () => {
  const fallbackSessionUri = "agent://copilot/44444444-4444-4444-8444-444444444444";
  await withTempDir(async (directory) => {
    const storePath = join(directory, "agent-host.db");
    const db = new DatabaseSync(storePath);
    try {
      db.exec(await readFile(join(FIXTURES_ROOT, "agent-host-schema-v1.sql"), "utf8"));
    } finally {
      db.close();
    }

    const diagnostics: AdapterDiagnostic[] = [];
    const readOnly = new DatabaseSync(storePath, { readOnly: true });
    let result: ReturnType<typeof readAgentHostProjectMappings> | undefined;
    try {
      result = readAgentHostProjectMappings(
        readOnly,
        new Set([fallbackSessionUri]),
        diagnostics,
      );
    } finally {
      readOnly.close();
    }
    assert.ok(result);

    const state = result.projectStates.find(
      (candidate) => candidate.sessionUri === fallbackSessionUri,
    );
    assert.ok(state);
    assert.equal(state.projectResolved, undefined, "a scalar `true` must not become a path");
    assert.equal(
      state.projectUri,
      toFileSystemPath("file:///C:/work/synthetic-fallback-project"),
    );

    const mapping = result.mappings.find(
      (candidate) => candidate.sessionId === fallbackSessionUri,
    );
    assert.ok(mapping);
    assert.equal(
      mapping.projectPath,
      toFileSystemPath("file:///C:/work/synthetic-fallback-project"),
      "the real project.uri wins over the rejected project.resolved",
    );
    assert.equal(mapping.displayName, "synthetic-fallback-project");

    const invalid = diagnostics.filter(
      (diagnostic) => diagnostic.code === "project-state-invalid",
    );
    assert.equal(invalid.length, 1);
    assert.match(invalid[0]!.message, /copilot\.project\.resolved/u);
    assert.equal(invalid[0]!.message.includes("true"), false, "the message never echoes the value");
    assert.equal(invalid[0]!.file, "globalStorage/agent-host.db");
  });
});

test("maps store session cwd/repository columns to project mappings", () => {
  const sessions: RawStoreSession[] = [
    { store: "copilot-chat", sessionId: "chat-1", cwd: "C:/work/store-project", branch: "main" },
    { store: "copilot-cli", sessionId: "cli-1", repository: "synthetic-org/repo" },
    { store: "copilot-cli", sessionId: "cli-2" },
  ];
  const mappings = projectMappingsFromStoreSessions(sessions);

  assert.equal(mappings.length, 2);
  assert.deepEqual(mappings.map((mapping) => mapping.sessionId), ["chat-1", "cli-1"]);
  assert.equal(mappings[0]?.source, "session-store");
  assert.equal(mappings[0]?.projectPath, "C:/work/store-project");
  assert.equal(mappings[0]?.displayName, "store-project");
  assert.equal(mappings[1]?.projectPath, undefined);
  assert.equal(mappings[1]?.repository, "synthetic-org/repo");
});
