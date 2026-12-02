import assert from "node:assert/strict";
import { existsSync, readdirSync, readFileSync } from "node:fs";
import { extname, join } from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";

/**
 * DR-4 verification against the *built* bundle (review M2).
 *
 * The source scan in `web-tokens.test.ts` cannot see what the bundler inlines
 * from dependencies, so this suite scans the whole shipped built set —
 * `dist-ui/index.html`, `dist-ui/assets/*.js` + `*.css` and
 * `dist-server/server.mjs` — for external resource references. The HTML shell
 * and the server bundle are scanned too: an inlined dependency reference there
 * is exactly the class of leak the asset-only scan could not see. It is
 * additive: `npm run check` does not build, so the suite skips visibly without
 * a bundle; CI runs both builds first.
 *
 * Allow-list:
 * - exactly two origins: `https://tailwindcss.com` (license banner) and
 *   `https://redux.js.org` (Redux error-message prefix);
 * - plus the inert literals listed in `INERT_DEPENDENCY_REFERENCES`. Those are
 *   not fetched by anything — each is either an XML namespace identifier used
 *   by `createElementNS` or the fixed text of a dependency error message;
 * - plus the inert literals listed in `INERT_SERVER_LITERALS`, which ship in
 *   `dist-server/server.mjs` and are likewise never fetched.
 * All of them are matched exactly (origin + path), so a new or changed
 * reference still fails.
 *
 * On failure only the matched literal is reported (DR-2: file contents are
 * never dumped).
 */

const DIST_UI_DIR = fileURLToPath(new URL("../dist-ui/", import.meta.url));
const ASSETS_DIR = join(DIST_UI_DIR, "assets");
const INDEX_HTML = join(DIST_UI_DIR, "index.html");
const SERVER_BUNDLE = fileURLToPath(new URL("../dist-server/server.mjs", import.meta.url));

const ALLOWED_EXTERNAL_ORIGINS = new Set(["https://tailwindcss.com", "https://redux.js.org"]);

/** Origin + path (query/fragment stripped) of literals that ship inertly. */
const INERT_DEPENDENCY_REFERENCES = new Set([
  "https://react.dev/errors", // React production error message URL
  "https://redux-toolkit.js.org/Errors", // Redux Toolkit error message URL
  "https://bit.ly/3cXEKWf", // Immer "full error at" message URL
  "http://www.w3.org/2000/svg", // SVG namespace
  "http://www.w3.org/1998/Math/MathML", // MathML namespace
  "http://www.w3.org/1999/xlink", // XLink namespace
  "http://www.w3.org/XML/1998/namespace", // XML namespace
  "http://www.w3.org/1999/xhtml", // XHTML namespace
]);

/**
 * Literals that ship inertly in `dist-server/server.mjs` (SSR build, no
 * minification, so source comments, fixed bases and code templates survive):
 * - `http://localhost` is the fixed URL-parsing base for loopback request
 *   URLs; it is never fetched.
 * - `https://evil` is documentation text inside a source comment about
 *   untrusted markdown/label content, not a fetchable reference.
 * - the `formatHostForUrl` entry is source *code* for the loopback startup URL
 *   (`http://${formatHostForUrl(host)}:${boundPort}`); the reference matcher
 *   stops at the interpolation brace, and the host is the bound loopback
 *   address, so nothing fetchable is described.
 */
const INERT_SERVER_LITERALS = new Set([
  "http://localhost", // new URL(req.url, "http://localhost") parsing base
  "https://evil", // doc comment example of untrusted label content
  "http://${formatHostForUrl(host", // loopback startup URL template (code, not a literal)
]);

const EXTERNAL_REFERENCE = /https?:\/\/[^\s"'`)<>\\)]+/g;
const ORIGIN = /^https?:\/\/[^/?#]+/;

test("the built bundles reference no external resources (DR-4)", (context) => {
  if (!existsSync(ASSETS_DIR)) {
    context.skip("skipped (no dist-ui build found)");
    return;
  }

  const files = collectBundleFiles();
  const assets = files.filter((file) => file.startsWith(ASSETS_DIR));
  assert.ok(
    assets.length > 0,
    "dist-ui/assets exists but holds no .js/.css assets; run npm run build:ui",
  );
  assert.ok(
    files.includes(INDEX_HTML),
    "dist-ui/index.html is absent from the DR-4 scan set; run npm run build:ui",
  );
  if (existsSync(SERVER_BUNDLE)) {
    assert.ok(
      files.includes(SERVER_BUNDLE),
      "dist-server/server.mjs is built but absent from the DR-4 scan set; run npm run build:server",
    );
  }

  const offenders: string[] = [];
  for (const file of files) {
    const source = readFileSync(file, "utf8");
    for (const match of source.matchAll(EXTERNAL_REFERENCE)) {
      const reference = match[0];
      if (isAllowedReference(reference)) continue;
      offenders.push(reference);
    }
  }

  assert.deepEqual(
    offenders,
    [],
    `the built bundle references external resources (DR-4): ${offenders.join(", ")}`,
  );
});

function isAllowedReference(reference: string): boolean {
  const origin = ORIGIN.exec(reference)?.[0];
  if (origin !== undefined && ALLOWED_EXTERNAL_ORIGINS.has(origin)) return true;

  const normalized = reference.split(/[?#]/)[0].replace(/\/+$/, "");
  return (
    INERT_DEPENDENCY_REFERENCES.has(normalized) || INERT_SERVER_LITERALS.has(normalized)
  );
}

/**
 * Every file of the shipped build the DR-4 scan claims to cover: the UI HTML
 * shell (required whenever assets exist), the UI assets, and the server bundle
 * when it has been built.
 */
function collectBundleFiles(): string[] {
  const files: string[] = [];
  if (existsSync(INDEX_HTML)) files.push(INDEX_HTML);
  if (existsSync(ASSETS_DIR)) files.push(...collectAssetFiles(ASSETS_DIR));
  if (existsSync(SERVER_BUNDLE)) files.push(SERVER_BUNDLE);
  return files;
}

function collectAssetFiles(directory: string): string[] {
  const files: string[] = [];
  for (const entry of readdirSync(directory, { withFileTypes: true })) {
    const path = join(directory, entry.name);
    if (entry.isDirectory()) {
      files.push(...collectAssetFiles(path));
    } else if (
      entry.isFile() &&
      (extname(entry.name) === ".js" || extname(entry.name) === ".css")
    ) {
      files.push(path);
    }
  }
  return files;
}
