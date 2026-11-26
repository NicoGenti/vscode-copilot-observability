import assert from "node:assert/strict";
import { readdir, readFile } from "node:fs/promises";
import { join } from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";

import {
  DARK_CONTRAST_PAIRS,
  DARK_CSS_VARIABLES,
  DARK_THEME,
  LIGHT_THEME,
  measureContrast,
} from "../src/web/lib/tokens.ts";

const WEB_ROOT = fileURLToPath(new URL("../src/web/", import.meta.url));
const STYLES_PATH = join(WEB_ROOT, "styles.css");

/**
 * DR-7 mechanical verification: WCAG AA over the *composited* glass surface.
 * A translucent fill is alpha-blended over the dark base before the ratio is
 * taken, so these numbers match what a user actually sees.
 */

test("every dark-theme text pair meets 4.5:1 over its composited surface", () => {
  const textPairs = DARK_CONTRAST_PAIRS.filter((pair) => pair.kind === "text");
  assert.ok(textPairs.length >= 10, "expected the full text token set to be measured");

  for (const pair of textPairs) {
    const ratio = measureContrast(pair);
    assert.ok(Number.isFinite(ratio), `${pair.id} produced a non-finite ratio`);
    assert.ok(
      ratio >= 4.5,
      `${pair.id}: ${ratio.toFixed(2)}:1 is below the 4.5:1 normal-text floor`,
    );
    assert.ok(ratio <= 21, `${pair.id}: ${ratio.toFixed(2)}:1 exceeds the WCAG maximum`);
  }
});

test("every dark-theme UI boundary pair meets 3:1 over its composited surface", () => {
  const uiPairs = DARK_CONTRAST_PAIRS.filter((pair) => pair.kind === "ui");
  assert.ok(uiPairs.length >= 3, "expected control, focus and chart boundaries to be measured");

  for (const pair of uiPairs) {
    const ratio = measureContrast(pair);
    assert.ok(
      ratio >= 3,
      `${pair.id}: ${ratio.toFixed(2)}:1 is below the 3:1 UI-component floor`,
    );
  }
});

test("dark token values are mirrored verbatim in styles.css", async () => {
  const css = await readFile(STYLES_PATH, "utf8");
  for (const key of Object.keys(DARK_THEME) as Array<keyof typeof DARK_THEME>) {
    const declaration = `${DARK_CSS_VARIABLES[key]}: ${DARK_THEME[key]};`;
    assert.ok(
      css.includes(declaration),
      `styles.css is missing the dark mirror for ${String(key)}: expected "${declaration}"`,
    );
  }
});

test("light tokens are defined in code and CSS but never applied (DR-7)", async () => {
  assert.deepEqual(
    Object.keys(LIGHT_THEME).sort(),
    Object.keys(DARK_THEME).sort(),
    "light and dark token maps must expose the same key set",
  );

  const css = await readFile(STYLES_PATH, "utf8");
  assert.ok(css.includes(".light-theme"), "reserved light palette block is missing");
  assert.ok(/never applied/i.test(css), "the light palette must be documented as never applied");
  for (const value of Object.values(LIGHT_THEME)) {
    assert.ok(css.includes(value), `light token value is missing from styles.css: ${value}`);
  }

  const files = await listFiles(WEB_ROOT);
  const applied = files.filter((file) => file.endsWith(".tsx"));
  for (const file of applied) {
    const source = await readFile(file, "utf8");
    assert.ok(
      !source.includes("light-theme"),
      `${file} applies the reserved light theme; dark must remain the only theme`,
    );
  }
});

test("reduced motion and prefixed glass blur are present", async () => {
  const css = await readFile(STYLES_PATH, "utf8");
  assert.ok(
    css.includes("@media (prefers-reduced-motion: reduce)"),
    "prefers-reduced-motion must be handled",
  );
  assert.ok(css.includes("-webkit-backdrop-filter"), "backdrop-filter needs a -webkit- prefix");
  assert.ok(css.includes("backdrop-filter"), "glass surfaces must use backdrop-filter");
});

test("the UI bundle references no external URLs and no remote fonts (DR-4)", async () => {
  const files = await listFiles(WEB_ROOT);
  assert.ok(files.length > 5, "expected the src/web tree to be scanned");

  for (const file of files) {
    const source = await readFile(file, "utf8");
    assert.ok(
      !/https?:\/\//i.test(source),
      `${file} contains an external URL; the bundle must be self-contained`,
    );
    assert.ok(
      !/@font-face|fonts\.googleapis|fonts\.gstatic/i.test(source),
      `${file} references a remote font`,
    );
  }
});

async function listFiles(root: string): Promise<string[]> {
  const entries = await readdir(root, { withFileTypes: true });
  const files: string[] = [];
  for (const entry of entries) {
    const full = join(root, entry.name);
    if (entry.isDirectory()) {
      files.push(...(await listFiles(full)));
    } else {
      files.push(full);
    }
  }
  return files;
}
