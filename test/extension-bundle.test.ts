import assert from "node:assert/strict";
import { existsSync, readFileSync } from "node:fs";
import { builtinModules } from "node:module";
import { test } from "node:test";
import { fileURLToPath } from "node:url";

/**
 * DR-4 verification against the built extension bundle
 * (`extension/dist/extension.cjs`).
 *
 * `npm run check` does not build, so this suite skips visibly without a build
 * (CI runs it after `npm run build:extension`). The allow-list mirrors
 * `test/web-bundle.test.ts`: only the inert server literals may carry a URL and
 * every runtime require target must be `vscode` or a Node builtin. On failure
 * only the matched literal or specifier is reported (DR-2: no bundle dumps).
 */

const EXTENSION_BUNDLE = fileURLToPath(new URL("../extension/dist/extension.cjs", import.meta.url));

/**
 * Inert literals that ship inside the bundled server code (no minification, so
 * source comments and fixed URL-parsing bases survive):
 * - `http://localhost` is the fixed URL-parsing base for loopback request
 *   URLs; it is never fetched.
 * - `https://evil` is documentation text inside a source comment about
 *   untrusted markdown/label content, not a fetchable reference.
 * - the `formatHostForUrl` entry is source code for the loopback startup URL
 *   template; the reference matcher stops at the interpolation brace.
 */
const INERT_SERVER_LITERALS = new Set([
  "http://localhost", // new URL(req.url, "http://localhost") parsing base
  "https://evil", // doc comment example of untrusted label content
  "http://${formatHostForUrl(host", // loopback startup URL template (code, not a literal)
]);

const EXTERNAL_REFERENCE = /https?:\/\/[^\s"'`)<>\\)]+/g;
const REQUIRE_TARGET = /\brequire\(\s*["']([^"']+)["']\s*\)/g;
const BARE_BUILTINS = new Set(builtinModules.map((name) => name.replace(/^node:/, "")));

test("the built extension bundle references no external resources (DR-4)", (t) => {
  if (!existsSync(EXTENSION_BUNDLE)) {
    t.skip("skipped (no extension bundle build found)");
    return;
  }

  const source = readFileSync(EXTENSION_BUNDLE, "utf8");
  const offenders: string[] = [];
  for (const match of source.matchAll(EXTERNAL_REFERENCE)) {
    const reference = match[0];
    const normalized = reference.split(/[?#]/)[0].replace(/\/+$/, "");
    if (INERT_SERVER_LITERALS.has(normalized)) continue;
    offenders.push(reference);
  }

  assert.deepEqual(
    offenders,
    [],
    `the built extension bundle references external resources (DR-4): ${offenders.join(", ")}`,
  );
});

test("the built extension bundle requires only vscode and Node builtins", (t) => {
  if (!existsSync(EXTENSION_BUNDLE)) {
    t.skip("skipped (no extension bundle build found)");
    return;
  }

  const source = readFileSync(EXTENSION_BUNDLE, "utf8");
  const targets = [...source.matchAll(REQUIRE_TARGET)].map((match) => match[1] ?? "");
  assert.ok(targets.length > 0, "the bundle must have runtime require targets");

  const disallowed = targets.filter(
    (target) =>
      target !== "vscode" &&
      !target.startsWith("node:") &&
      !BARE_BUILTINS.has(target),
  );
  assert.deepEqual(
    [...new Set(disallowed)],
    [],
    `unexpected runtime require targets in the extension bundle: ${disallowed.join(", ")}`,
  );
});
