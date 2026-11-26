import assert from "node:assert/strict";
import { existsSync, readdirSync, readFileSync } from "node:fs";
import { extname, join } from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";

/**
 * DR-4 verification against the *built* bundle (review M2).
 *
 * The source scan in `web-tokens.test.ts` cannot see what the bundler inlines
 * from dependencies, so this suite scans `dist-ui/assets/*.js` + `*.css` for
 * external resource references. It is additive: `npm run check` does not build,
 * so the suite skips visibly without a bundle; CI runs `build:ui` first.
 *
 * Allow-list:
 * - exactly two origins: `https://tailwindcss.com` (license banner) and
 *   `https://redux.js.org` (Redux error-message prefix);
 * - plus the inert literals listed in `INERT_DEPENDENCY_REFERENCES`. Those are
 *   not fetched by anything — each is either an XML namespace identifier used
 *   by `createElementNS` or the fixed text of a dependency error message. They
 *   are matched exactly (origin + path), so a new or changed reference still
 *   fails.
 *
 * On failure only the matched literal is reported (DR-2: file contents are
 * never dumped).
 */

const ASSETS_DIR = fileURLToPath(new URL("../dist-ui/assets/", import.meta.url));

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

const EXTERNAL_REFERENCE = /https?:\/\/[^\s"'`)<>\\)]+/g;
const ORIGIN = /^https?:\/\/[^/?#]+/;

test("the built UI bundle references no external resources (DR-4)", (context) => {
  if (!existsSync(ASSETS_DIR)) {
    context.skip("skipped (no dist-ui build found)");
    return;
  }

  const files = collectBundleFiles(ASSETS_DIR);
  assert.ok(
    files.length > 0,
    "dist-ui/assets exists but holds no .js/.css assets; run npm run build:ui",
  );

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
  return INERT_DEPENDENCY_REFERENCES.has(normalized);
}

function collectBundleFiles(directory: string): string[] {
  const files: string[] = [];
  for (const entry of readdirSync(directory, { withFileTypes: true })) {
    const path = join(directory, entry.name);
    if (entry.isDirectory()) {
      files.push(...collectBundleFiles(path));
    } else if (
      entry.isFile() &&
      (extname(entry.name) === ".js" || extname(entry.name) === ".css")
    ) {
      files.push(path);
    }
  }
  return files;
}
