import assert from "node:assert/strict";
import { existsSync, readFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { test } from "node:test";
import { fileURLToPath, pathToFileURL } from "node:url";

/**
 * Built-bundle launch net (card 012 Phase 1).
 *
 * `npm run check` does not build, so every test here soft-skips visibly without
 * a `dist-server` build (CI and the release job build first). Two pins:
 * 1. line 1 of `dist-server/server.mjs` is the `#!/usr/bin/env node` banner npm
 *    `bin` shims execute directly;
 * 2. the built bundle resolves the UI relative to itself — a server launched
 *    from an arbitrary cwd must still find `dist-ui`.
 *
 * The DR-4 external-reference scan of the same bundle stays in
 * `test/web-bundle.test.ts` — it is deliberately not duplicated here.
 */

const SERVER_BUNDLE = fileURLToPath(new URL("../dist-server/server.mjs", import.meta.url));
const REPO_ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "..");

test("the built server bundle starts with the node shebang", (t) => {
  if (!existsSync(SERVER_BUNDLE)) {
    t.skip("skipped (no dist-server build found)");
    return;
  }

  const firstLine = readFileSync(SERVER_BUNDLE, "utf8").split(/\r?\n/, 1)[0];
  assert.equal(firstLine, "#!/usr/bin/env node");
});

test("the built server bundle resolves the UI relative to itself, not cwd", async (t) => {
  if (!existsSync(SERVER_BUNDLE)) {
    t.skip("skipped (no dist-server build found)");
    return;
  }

  // Importing the built artifact does not start the server: the entry guard
  // only fires when the bundle itself is `argv[1]`. The bundle preserves its
  // named exports, so `resolveUiDir` is directly callable here.
  const bundle = (await import(pathToFileURL(SERVER_BUNDLE).href)) as {
    resolveUiDir: (moduleDir?: string) => string;
  };
  assert.equal(typeof bundle.resolveUiDir, "function");

  // The bundle lives in `<repo>/dist-server`, so its own directory yields the
  // sibling `<repo>/dist-ui` candidate regardless of the test runner's cwd.
  assert.equal(bundle.resolveUiDir(), join(REPO_ROOT, "dist-ui"));
});
