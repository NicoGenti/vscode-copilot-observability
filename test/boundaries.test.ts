import assert from "node:assert/strict";
import { existsSync, readdirSync, readFileSync, statSync } from "node:fs";
import { builtinModules } from "node:module";
import { dirname, isAbsolute, join, relative, resolve, sep } from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";

/**
 * DR-13 boundary harness.
 *
 * Enforces the one-way import boundary (`adapter <- core <- server`,
 * `web` HTTP-only) by scanning every `.ts`/`.tsx` file under each module root,
 * extracting import/export-from specifiers and classifying them against the
 * module's allow-list. Failure messages name the offending file and specifier
 * only — never file contents (DR-2).
 *
 * The scan is static (regex over source text); tests never read live VS Code
 * storage. Keep it dependency-free so it runs in CI next to `npm run check`.
 */

const SRC_ROOT = fileURLToPath(new URL("../src/", import.meta.url));

const MODULES = ["adapter", "core", "server", "web"] as const;
type ModuleName = (typeof MODULES)[number];

interface ModuleRule {
  module: ModuleName;
  /** `node:*` builtins (and `node:`-prefixed imports) are allowed. */
  allowNodeBuiltins: boolean;
  /** Bare package specifiers (react, @radix-ui/..., etc.) are allowed. */
  allowPackages: boolean;
  /** Other `src/` modules reachable through a relative specifier. */
  allowCrossModules: readonly ModuleName[];
  /**
   * Documented package exceptions. Empty today for every module: no module
   * currently needs a third-party package outside the UI.
   */
  packageExceptions: readonly string[];
}

const RULES: readonly ModuleRule[] = [
  {
    module: "adapter",
    allowNodeBuiltins: true,
    allowPackages: false,
    allowCrossModules: [],
    packageExceptions: [],
  },
  {
    module: "core",
    allowNodeBuiltins: true,
    allowPackages: false,
    allowCrossModules: ["adapter"],
    packageExceptions: [],
  },
  {
    module: "server",
    allowNodeBuiltins: true,
    allowPackages: false,
    allowCrossModules: ["core"],
    packageExceptions: [],
  },
  {
    module: "web",
    allowNodeBuiltins: false,
    allowPackages: true,
    allowCrossModules: [],
    packageExceptions: [],
  },
];

/** `import x from "..."`, `import "..."`, `import type ... from "..."`. */
const STATIC_IMPORT =
  /^[ \t]*import\s+(?:type\s+)?(?:[^"';]*?\s+from\s+)?["']([^"']+)["']/gm;
/** `export * from "..."`, `export { x } from "..."`, `export type ... from`. */
const STATIC_EXPORT =
  /^[ \t]*export\s+(?:type\s+)?(?:[^"';]*?\s+from\s+)["']([^"']+)["']/gm;
/** `import("...")`. */
const DYNAMIC_IMPORT = /\bimport\s*\(\s*["']([^"']+)["']\s*\)/g;
/** `require("...")` (not used today; guarded so it cannot slip in). */
const REQUIRE_CALL = /\brequire\s*\(\s*["']([^"']+)["']\s*\)/g;

const SPECIFIER_PATTERNS = [
  STATIC_IMPORT,
  STATIC_EXPORT,
  DYNAMIC_IMPORT,
  REQUIRE_CALL,
] as const;

const BARE_BUILTINS = new Set(builtinModules.map((name) => name.replace(/^node:/, "")));

for (const moduleName of MODULES) {
  test(`src/${moduleName}/ exists as a module directory`, () => {
    const directory = join(SRC_ROOT, moduleName);
    assert.ok(existsSync(directory), `missing module directory: ${directory}`);
    assert.ok(statSync(directory).isDirectory(), `not a directory: ${directory}`);
  });
}

for (const rule of RULES) {
  test(`DR-13: src/${rule.module}/ respects its import boundary`, () => {
    const files = listSourceFiles(join(SRC_ROOT, rule.module));
    assert.ok(
      files.length > 0,
      `no .ts/.tsx sources found under src/${rule.module}/ — the boundary scan would be vacuous`,
    );

    const violations: string[] = [];
    for (const file of files) {
      for (const specifier of collectSpecifiers(file)) {
        const reason = classifyViolation(rule, file, specifier);
        if (reason !== null) {
          violations.push(`${relative(SRC_ROOT, file)} imports "${specifier}": ${reason}`);
        }
      }
    }

    assert.equal(
      violations.length,
      0,
      `forbidden import edge(s) (DR-13):\n${violations.join("\n")}`,
    );
  });
}

function listSourceFiles(directory: string): string[] {
  const files: string[] = [];
  const entries = readdirSync(directory, { withFileTypes: true }).sort((left, right) =>
    left.name.localeCompare(right.name),
  );
  for (const entry of entries) {
    const path = join(directory, entry.name);
    if (entry.isDirectory()) {
      files.push(...listSourceFiles(path));
    } else if (entry.isFile() && (entry.name.endsWith(".ts") || entry.name.endsWith(".tsx"))) {
      files.push(path);
    }
  }
  return files;
}

function collectSpecifiers(file: string): string[] {
  const source = readFileSync(file, "utf8");
  const specifiers = new Set<string>();
  for (const pattern of SPECIFIER_PATTERNS) {
    for (const match of source.matchAll(pattern)) {
      specifiers.add(match[1]);
    }
  }
  return [...specifiers];
}

function classifyViolation(rule: ModuleRule, file: string, specifier: string): string | null {
  if (specifier.startsWith("node:")) {
    return rule.allowNodeBuiltins
      ? null
      : `Node builtin is not allowed in src/${rule.module}/ (web must not touch Node APIs)`;
  }

  if (specifier.startsWith(".")) {
    if (isInside(join(SRC_ROOT, rule.module), resolve(dirname(file), specifier))) {
      return null;
    }
    for (const target of rule.allowCrossModules) {
      if (isInside(join(SRC_ROOT, target), resolve(dirname(file), specifier))) {
        return null;
      }
    }
    const reachable =
      rule.allowCrossModules.length === 0 ? "none" : rule.allowCrossModules.join(", ");
    return `relative specifier leaves src/${rule.module}/ (allowed cross-module targets: ${reachable})`;
  }

  if (BARE_BUILTINS.has(specifier)) {
    return `bare Node builtin is not allowed; use the "node:" prefix`;
  }

  if (rule.allowPackages || rule.packageExceptions.includes(specifier)) {
    return null;
  }

  return `package dependency is not allowed in src/${rule.module}/`;
}

function isInside(root: string, candidate: string): boolean {
  const rel = relative(root, candidate);
  return rel.length > 0 && rel !== ".." && !rel.startsWith(`..${sep}`) && !isAbsolute(rel);
}
