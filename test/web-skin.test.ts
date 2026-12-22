import assert from "node:assert/strict";
import { readdir, readFile } from "node:fs/promises";
import { join } from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";

/**
 * Card 018 Phase 5 skin sweep pin suite: no-behavior contract for the
 * post-consolidation detail view, dependency baseline, colour/style/console
 * discipline across every component, and the two owner-approved carve-outs
 * (CSS tint re-pointing and the ring/strip/card primitive adoption).
 */

const REPO_ROOT = fileURLToPath(new URL("../", import.meta.url));
const WEB_ROOT = fileURLToPath(new URL("../src/web/", import.meta.url));
const COMPONENTS_ROOT = join(WEB_ROOT, "components");

const BASELINE_DEV_DEPENDENCIES = {
  "@eslint/js": "10.0.1",
  "@radix-ui/react-dialog": "1.3.1",
  "@radix-ui/react-label": "2.1.17",
  "@radix-ui/react-select": "2.4.1",
  "@radix-ui/react-slot": "1.5.0",
  "@radix-ui/react-tabs": "1.2.1",
  "@radix-ui/react-toggle-group": "1.2.1",
  "@radix-ui/react-tooltip": "1.4.1",
  "@radix-ui/react-visually-hidden": "1.2.13",
  "@tailwindcss/vite": "4.3.5",
  "@types/node": "26.6.11",
  "@types/react": "19.3.3",
  "@types/react-dom": "19.3.0",
  "@types/vscode": "~1.105.0",
  "@vitejs/plugin-react": "6.3.0",
  "@vscode/vsce": "4.1.1",
  eslint: "10.16.0",
  globals: "17.14.0",
  prettier: "3.10.1",
  react: "19.3.1",
  "react-dom": "19.3.1",
  recharts: "3.11.3",
  tailwindcss: "4.3.5",
  typescript: "7.0.2",
  vite: "8.4.0",
  "@local/lint": "*",
} as const;

const RAW_COLOR = /#[0-9a-fA-F]{3,8}\b|rgba?\(|hsla?\(/;

test("package.json dependency list equals the Phase-5 baseline snapshot (018)", async () => {
  const raw = await readFile(join(REPO_ROOT, "package.json"), "utf8");
  const pkg = JSON.parse(raw) as {
    dependencies?: Record<string, string>;
    devDependencies?: Record<string, string>;
  };
  assert.equal(pkg.dependencies, undefined, "no runtime dependency was added");
  assert.deepEqual(
    pkg.devDependencies,
    BASELINE_DEV_DEPENDENCIES,
    "dependency list drifted; frozen card 018 baseline plus the tabled card 026 Phase 1 pin",
  );
});

test("post-consolidation detail contract stays frozen (018)", async () => {
  const panel = await readFile(
    join(COMPONENTS_ROOT, "SessionContextPanel.tsx"),
    "utf8",
  );
  const trajectory = await readFile(
    join(COMPONENTS_ROOT, "SessionTrajectory.tsx"),
    "utf8",
  );
  const charts = await readFile(join(COMPONENTS_ROOT, "SessionCharts.tsx"), "utf8");
  const webChartData = await readFile(
    join(REPO_ROOT, "test", "web-chart-data.test.ts"),
    "utf8",
  );

  for (const anchor of [
    'aria-label="Context usage"',
    'aria-label="Context breakdown"',
    'aria-label="Session subagents"',
  ]) {
    assert.ok(panel.includes(anchor), `panel anchor missing: ${anchor}`);
  }
  for (const anchor of [
    'aria-label="Session summary"',
    'aria-label="Detail density"',
    "<SessionCharts requests={detail.requests} />",
    // Card 021 P2 amendments (LOW-1/LOW-2): structural tablist label plus
    // explicit role attributes kept independent of Radix internals.
    'role="tablist"',
    'aria-label="Session sections"',
  ]) {
    assert.ok(trajectory.includes(anchor), `trajectory anchor missing: ${anchor}`);
  }
  assert.equal(
    trajectory.match(/role="tabpanel"/g)?.length,
    3,
    "SessionTrajectory carries three tabpanel anchors",
  );
  assert.equal(
    trajectory.match(/\{advanced \? \(/g)?.length,
    1,
    "SessionTrajectory carries exactly one Advanced block",
  );

  // Card 021 P2 amendment: three tab labels, each exactly once as a tab label
  // (they are not `label="…"` card attributes, so the panel list above stays
  // unchanged).
  const tabLabels = [
    ...trajectory.matchAll(/<TabsTrigger\b[^>]*>\s*([^<]+?)\s*<\/TabsTrigger>/g),
  ].map((match) => (match[1] ?? "").trim());
  assert.deepEqual(tabLabels, ["Metrics", "Context", "Trajectory"]);

  for (const label of [
    "Session",
    "Subagents",
    "Models",
    "Tools & MCP",
    "Prompt",
    "Cached prompt",
    "Fresh prompt",
    "Output",
    "Reasoning (output)",
    "Total",
    "Cache hit ratio",
    "Context limit",
    "Context split",
    "Tool calls",
    "MCP engagement",
  ]) {
    const escaped = label.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
    const attributeOccurrences = panel.match(new RegExp(`label="${escaped}"`, "g")) ?? [];
    const headingOccurrences =
      panel.match(
        new RegExp(`<h[1-6][^>]*>\\s*${escaped}\\s*</h[1-6]>`, "g"),
      ) ?? [];
    assert.equal(
      attributeOccurrences.length + headingOccurrences.length,
      1,
      `panel label ${label} must occur exactly once`,
    );
  }

  // Absence pins: the duplicated session-level displays are gone.
  for (const forbidden of [
    'aria-label="Token distribution"',
    "Per-model tokens",
    'label="Prompt"',
    'label="Output"',
    'label="Reasoning"',
    'label="Total"',
    'label="Cached"',
    'label="Cache hit ratio"',
    "· agent {",
    "{sessionToolCallCount} tool calls",
    "· MCP servers",
    "Models {session.modelIds",
  ]) {
    assert.equal(
      trajectory.includes(forbidden),
      false,
      `duplicated session-level surface resurfaced: ${forbidden}`,
    );
  }
  assert.equal(charts.includes('dataKey="promptTokens"'), false);
  assert.equal(charts.includes('dataKey="cachedTokens"'), false);

  // The chart predicate negatives live in web-chart-data.test.ts (reference,
  // not duplicated): assert they are still present so they cannot be removed.
  assert.ok(webChartData.includes("source.includes('dataKey=\"promptTokens\"')"));
  assert.ok(webChartData.includes("source.includes('dataKey=\"cachedTokens\"')"));
  assert.ok(webChartData.includes("hasDistributionPoints(promptOnly), false"));
});

test("no colour-bearing style prop, raw colour literal or console in components (018)", async () => {
  const files = (await listFiles(COMPONENTS_ROOT)).filter((file) =>
    file.endsWith(".tsx"),
  );
  assert.ok(files.length > 5, "expected the component tree to be scanned");

  for (const file of files) {
    const source = await readFile(file, "utf8");
    assert.equal(RAW_COLOR.test(source), false, `${file} contains a raw colour literal`);
    assert.equal(/console\./.test(source), false, `${file} logs to the console`);

    for (const match of source.matchAll(/\bstyle=\{\{([\s\S]*?)\}\}/g)) {
      const body = match[1] ?? "";
      assert.equal(
        /color|background|fill|stroke|border/i.test(body),
        false,
        `${file} has a colour-bearing style prop: ${body.trim()}`,
      );
    }
  }

  const panel = await readFile(
    join(COMPONENTS_ROOT, "SessionContextPanel.tsx"),
    "utf8",
  );
  assert.ok(panel.includes("style={{ width }}"), "the non-colour bar width style stays");
});

test("panel and charts never fetch, store or log (018)", async () => {
  for (const file of ["SessionContextPanel.tsx", "SessionCharts.tsx"]) {
    const source = await readFile(join(COMPONENTS_ROOT, file), "utf8");
    assert.equal(
      /\.session\(|client\.|fetch\(|localStorage|sessionStorage|console\./.test(source),
      false,
      `${file} must stay pure over the loaded payload`,
    );
  }
});

test("carve-out B: ring/strip/card primitives adopted with no inline ring stroke (018)", async () => {
  const panel = await readFile(
    join(COMPONENTS_ROOT, "SessionContextPanel.tsx"),
    "utf8",
  );
  const charts = await readFile(join(COMPONENTS_ROOT, "SessionCharts.tsx"), "utf8");
  const css = await readFile(join(WEB_ROOT, "styles.css"), "utf8");

  const svgStart = panel.indexOf("<svg");
  const svgEnd = panel.indexOf("</svg>", svgStart);
  assert.notEqual(svgStart, -1, "ring svg missing");
  assert.notEqual(svgEnd, -1, "ring svg closing tag missing");
  const ringRegion = panel.slice(svgStart, svgEnd);
  assert.equal(/\bstroke="/.test(ringRegion), false, "ring circles keep no inline stroke attribute");
  assert.equal(/\bfill="/.test(ringRegion), false, "ring circles keep no inline fill attribute");
  assert.ok(ringRegion.includes('className="context-ring-track"'));
  assert.ok(ringRegion.includes('className="context-ring-fill"'));

  for (const adopted of [
    "context-ring-track",
    "context-ring-fill",
    "context-strip",
    "metric-card",
  ]) {
    assert.ok(panel.includes(adopted), `panel did not adopt ${adopted}`);
  }
  assert.ok(charts.includes('className="context-strip"'), "charts token figure uses context-strip");
  for (const primitive of [
    ".context-ring",
    ".context-ring-track",
    ".context-ring-fill",
    ".context-strip",
    ".metric-card",
  ]) {
    assert.ok(css.includes(primitive), `styles.css primitive missing: ${primitive}`);
  }
});

test("carve-out A: tint selectors re-point at glass tokens (018)", async () => {
  const css = await readFile(join(WEB_ROOT, "styles.css"), "utf8");

  function block(selector: string): string {
    const start = css.indexOf(selector);
    assert.notEqual(start, -1, `selector missing: ${selector}`);
    const end = css.indexOf("}", start);
    assert.notEqual(end, -1, `unterminated selector: ${selector}`);
    return css.slice(start, end + 1);
  }

  for (const selector of [
    "body {\n  min-height: 100vh;",
    "::selection {",
    '.badge[data-tone="up"] {',
    '.badge[data-tone="down"] {',
    '.badge[data-tone="accent"] {',
    '.badge[data-tone="ok"] {',
    '.badge[data-tone="warn"] {',
    '.badge[data-tone="exceeded"] {',
  ]) {
    const region = block(selector);
    assert.ok(region.includes("var(--glass-"), `${selector} does not reference a glass token`);
    assert.equal(
      RAW_COLOR.test(region),
      false,
      `${selector} still carries a raw colour literal`,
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
