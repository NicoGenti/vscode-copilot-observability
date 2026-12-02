import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { existsSync, realpathSync } from "node:fs";
import { mkdir, mkdtemp, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { test } from "node:test";
import { fileURLToPath, pathToFileURL } from "node:url";

import { isMainModuleEntry, resolveUiDir } from "../src/server/index.ts";

/**
 * Launch-path unit net (card 012 Phase 1).
 *
 * `resolveUiDir` must resolve the built UI relative to the module itself —
 * never `process.cwd()` — so `npx`/global installs and `node
 * dist-server/server.mjs` boot from any working directory. `isMainModuleEntry`
 * must accept the two `argv[1]` spellings that reach the same module: the exact
 * path (direct spawns, Windows `.cmd` shims) and a symlink to it (POSIX package
 * `.bin` entries under `npx`/global installs).
 *
 * Every layout is a synthetic temp tree (DR-10); live VS Code storage is never
 * touched and no server is started here.
 */

const TEST_DIR = dirname(fileURLToPath(import.meta.url));
/** Source server module: `<repo>/src/server/index.ts`; this file lives in `<repo>/test/`. */
const SOURCE_MODULE_DIR = resolve(TEST_DIR, "..", "src", "server");

test("resolveUiDir prefers the sibling dist-ui of a dist-server bundle", async (t) => {
  const tempRoot = await mkdtemp(join(tmpdir(), "vsc-obs-launch-installed-"));
  t.after(() => rm(tempRoot, { recursive: true, force: true }));

  const moduleDir = join(tempRoot, "pkg", "dist-server");
  const siblingUi = join(tempRoot, "pkg", "dist-ui");
  const upperUi = join(tempRoot, "dist-ui");
  await mkdir(moduleDir, { recursive: true });
  await mkdir(siblingUi, { recursive: true });
  await mkdir(upperUi, { recursive: true });
  await writeFile(join(siblingUi, "index.html"), "<!doctype html>\n");
  await writeFile(join(upperUi, "index.html"), "<!doctype html>\n");

  // Both the installed sibling and the source-style upper candidate exist:
  // first-match wins, so the bundle-relative `<pkg>/dist-ui` must win.
  assert.equal(resolveUiDir(moduleDir), siblingUi);
});

test("resolveUiDir resolves the repo dist-ui from a src/server module", async (t) => {
  const tempRoot = await mkdtemp(join(tmpdir(), "vsc-obs-launch-source-"));
  t.after(() => rm(tempRoot, { recursive: true, force: true }));

  const moduleDir = join(tempRoot, "src", "server");
  const repoUi = join(tempRoot, "dist-ui");
  const legacyUi = join(tempRoot, "dist", "ui");
  await mkdir(moduleDir, { recursive: true });
  await mkdir(repoUi, { recursive: true });
  await mkdir(legacyUi, { recursive: true });
  await writeFile(join(repoUi, "index.html"), "<!doctype html>\n");
  await writeFile(join(legacyUi, "index.html"), "<!doctype html>\n");

  // `../../dist-ui` precedes the legacy `../../dist/ui` candidate.
  assert.equal(resolveUiDir(moduleDir), repoUi);
});

test("resolveUiDir falls back to the legacy repo dist/ui candidate", async (t) => {
  const tempRoot = await mkdtemp(join(tmpdir(), "vsc-obs-launch-legacy-"));
  t.after(() => rm(tempRoot, { recursive: true, force: true }));

  const moduleDir = join(tempRoot, "src", "server");
  const legacyUi = join(tempRoot, "dist", "ui");
  await mkdir(moduleDir, { recursive: true });
  await mkdir(legacyUi, { recursive: true });
  await writeFile(join(legacyUi, "index.html"), "<!doctype html>\n");

  assert.equal(resolveUiDir(moduleDir), legacyUi);
});

test("resolveUiDir returns the primary candidate when no build exists", async (t) => {
  const tempRoot = await mkdtemp(join(tmpdir(), "vsc-obs-launch-empty-"));
  t.after(() => rm(tempRoot, { recursive: true, force: true }));

  const moduleDir = join(tempRoot, "pkg", "dist-server");
  await mkdir(moduleDir, { recursive: true });

  // No layout exists: the script-free login fallback path must still get a
  // deterministic, bundle-relative directory (never cwd).
  assert.equal(resolveUiDir(moduleDir), resolve(moduleDir, "..", "dist-ui"));
});

test("resolveUiDir defaults to the module directory, not the working directory", () => {
  // The source module is `src/server/index.ts`, so its own directory is known
  // here even though the default parameter reads import.meta.url internally.
  const candidates = [
    resolve(SOURCE_MODULE_DIR, "..", "dist-ui"),
    resolve(SOURCE_MODULE_DIR, "..", "..", "dist-ui"),
    resolve(SOURCE_MODULE_DIR, "..", "..", "dist", "ui"),
  ];
  const expected = candidates.find((candidate) => existsSync(candidate)) ?? candidates[0];

  assert.equal(resolveUiDir(), expected);
});

test("resolveUiDir ignores process.cwd() when the process starts elsewhere", async (t) => {
  const tempRoot = await mkdtemp(join(tmpdir(), "vsc-obs-launch-cwd-"));
  t.after(() => rm(tempRoot, { recursive: true, force: true }));

  const unrelatedCwd = join(tempRoot, "elsewhere", "work");
  await mkdir(unrelatedCwd, { recursive: true });

  // The default parameter reads `import.meta.url`, so a cwd-dependent
  // regression only surfaces in a fresh process: import the real source module
  // from an unrelated cwd and print what it resolves.
  const moduleUrl = pathToFileURL(join(SOURCE_MODULE_DIR, "index.ts")).href;
  const script = [
    `const { resolveUiDir } = await import(${JSON.stringify(moduleUrl)});`,
    "process.stdout.write(resolveUiDir());",
  ].join("\n");
  const resolved = execFileSync(process.execPath, ["--input-type=module", "-e", script], {
    cwd: unrelatedCwd,
    encoding: "utf8",
  });

  const candidates = [
    resolve(SOURCE_MODULE_DIR, "..", "dist-ui"),
    resolve(SOURCE_MODULE_DIR, "..", "..", "dist-ui"),
    resolve(SOURCE_MODULE_DIR, "..", "..", "dist", "ui"),
  ];
  const expected = candidates.find((candidate) => existsSync(candidate)) ?? candidates[0];

  assert.equal(resolved, expected);
  // The exact regression this guards: `resolve(process.cwd(), "..", "dist-ui")`.
  assert.notEqual(resolved, resolve(unrelatedCwd, "..", "dist-ui"));
});

test("isMainModuleEntry accepts the exact module path", async (t) => {
  const tempRoot = await mkdtemp(join(tmpdir(), "vsc-obs-launch-exact-"));
  t.after(() => rm(tempRoot, { recursive: true, force: true }));

  const entry = join(tempRoot, "server.mjs");
  await writeFile(entry, "// entry\n");

  // Direct spawns (`node dist-server/server.mjs`) and Windows `.cmd` shims
  // hand node the real file path: the exact-compare fast path must match.
  assert.equal(isMainModuleEntry(entry, pathToFileURL(entry).href), true);
});

test("isMainModuleEntry accepts a symlinked entry (POSIX .bin shim)", async (t) => {
  const tempRoot = await mkdtemp(join(tmpdir(), "vsc-obs-launch-symlink-"));
  t.after(() => rm(tempRoot, { recursive: true, force: true }));

  const realEntry = join(tempRoot, "lib", "server.mjs");
  const linkEntry = join(tempRoot, ".bin", "server");
  await mkdir(dirname(realEntry), { recursive: true });
  await mkdir(dirname(linkEntry), { recursive: true });
  await writeFile(realEntry, "// entry\n");

  // Windows refuses symlink creation without elevation/Developer Mode; the
  // realpath leg cannot be exercised there (baseline win32 soft-skip pattern).
  let planted = false;
  try {
    await symlink(realEntry, linkEntry, "file");
    planted = true;
  } catch {
    // Windows refuses symlink creation without elevation/Developer Mode.
  }
  if (!planted) {
    t.skip("symlink creation is not permitted on this platform; realpath leg unexercised");
    return;
  }

  const moduleUrl = pathToFileURL(realpathSync(realEntry)).href;
  // The link spelling does not match the realpath module on its own: this is
  // exactly the POSIX `.bin` case the realpath leg exists to close.
  assert.equal(pathToFileURL(linkEntry).href === moduleUrl, false);
  assert.equal(isMainModuleEntry(linkEntry, moduleUrl), true);
});

test("isMainModuleEntry rejects an unrelated existing file", async (t) => {
  const tempRoot = await mkdtemp(join(tmpdir(), "vsc-obs-launch-unrelated-"));
  t.after(() => rm(tempRoot, { recursive: true, force: true }));

  const entry = join(tempRoot, "server.mjs");
  const other = join(tempRoot, "other.mjs");
  await writeFile(entry, "// entry\n");
  await writeFile(other, "// other\n");

  assert.equal(isMainModuleEntry(other, pathToFileURL(entry).href), false);
});

test("isMainModuleEntry rejects a missing or empty invoked path", () => {
  assert.equal(isMainModuleEntry(undefined, "file:///tmp/server.mjs"), false);
  assert.equal(isMainModuleEntry("", "file:///tmp/server.mjs"), false);
});

test("isMainModuleEntry returns false for a nonexistent path without throwing", () => {
  const missing = join(tmpdir(), "vsc-obs-launch-missing", "no-such-entry.mjs");
  const unrelated = pathToFileURL(`${missing}.other`).href;

  assert.equal(isMainModuleEntry(missing, unrelated), false);
});
