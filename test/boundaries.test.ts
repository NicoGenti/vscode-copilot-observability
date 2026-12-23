import assert from "node:assert/strict";
import {
  existsSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  statSync,
  writeFileSync,
} from "node:fs";
import { builtinModules } from "node:module";
import { tmpdir } from "node:os";
import { dirname, extname, isAbsolute, join, relative, resolve, sep } from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";

/**
 * DR-13 boundary harness.
 *
 * Enforces the one-way import boundary (`adapter <- core <- server`,
 * `web` HTTP-only) by scanning every source file under each module root,
 * extracting import/export specifiers and classifying them against the module's
 * allow-list. Failure messages name the offending file and specifier only —
 * never file contents (DR-2).
 *
 * The scan is static (regex over source text); tests never read live VS Code
 * storage. Keep it dependency-free so it runs in CI next to `npm run check`.
 *
 * Hardening (review M1):
 * - patterns tolerate `import"x"` and `export{a}from"x"` (no space needed),
 * - every `import(` whose argument is not a plain string literal is a violation
 *   ("dynamic import with non-literal specifier"),
 * - `.js/.jsx/.mjs/.mts/.cts` files are scanned too, and the scan asserts the
 *   zero-count explicitly instead of silently ignoring them,
 * - comments and string contents are masked before the keyword scan, so a
 *   quoted path or a commented-out import cannot be mistaken for an edge.
 */

const SRC_ROOT = fileURLToPath(new URL("../src/", import.meta.url));

const MODULES = ["adapter", "core", "extension", "server", "web"] as const;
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
  {
    module: "extension",
    allowNodeBuiltins: true,
    allowPackages: false,
    allowCrossModules: ["server"],
    packageExceptions: ["vscode"],
  },
];

/** TypeScript sources. */
const TS_EXTENSIONS = [".ts", ".tsx"] as const;
/** Transpiled sources that must never bypass the scan. */
const JS_EXTENSIONS = [".js", ".jsx", ".mjs", ".mts", ".cts"] as const;
const SCANNED_EXTENSIONS = new Set<string>([...TS_EXTENSIONS, ...JS_EXTENSIONS]);

/** `import` / `export` keyword positions (comments and strings already masked). */
const KEYWORD = /\b(import|export)\b/g;
/** `require("...")` (not used today; guarded so it cannot slip in). */
const REQUIRE_CALL = /\brequire\s*\(/g;
const DYNAMIC_OPEN = /^[ \t\r\n]*\(/;

const NON_LITERAL_DYNAMIC_IMPORT = "dynamic import with non-literal specifier";

const BARE_BUILTINS = new Set(builtinModules.map((name) => name.replace(/^node:/, "")));

/** Findings for one source file. */
interface FileFindings {
  /** Literal specifiers from static import/export, `import("x")` and `require("x")`. */
  specifiers: string[];
  /** Structural problems that are violations on their own. */
  problems: string[];
}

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
      const findings = scanFile(file);
      for (const specifier of findings.specifiers) {
        const reason = classifyViolation(rule, file, specifier);
        if (reason !== null) {
          violations.push(`${relative(SRC_ROOT, file)} imports "${specifier}": ${reason}`);
        }
      }
      for (const problem of findings.problems) {
        violations.push(`${relative(SRC_ROOT, file)}: ${problem}`);
      }
    }

    assert.equal(
      violations.length,
      0,
      `forbidden import edge(s) (DR-13):\n${violations.join("\n")}`,
    );
  });
}

test("the scan covers every source extension and asserts the JS zero-count explicitly", () => {
  const files = listSourceFiles(SRC_ROOT);
  assert.ok(files.length > 0, "the scan found no sources under src/");

  const extensions = [...new Set(files.map((file) => extname(file)))].sort();
  assert.deepEqual(
    extensions,
    [...TS_EXTENSIONS].sort(),
    "unexpected source extension under src/; extend the boundary scanner before adding it",
  );

  const transpiled = listFilesByExtension(SRC_ROOT, JS_EXTENSIONS);
  assert.equal(
    transpiled.length,
    0,
    `unscanned JS-extension sources under src/: ${transpiled
      .map((file) => relative(SRC_ROOT, file))
      .join(", ")}`,
  );

  // Fail loud if the scanner itself regresses into finding nothing.
  const specifierCount = files.reduce(
    (total, file) => total + scanFile(file).specifiers.length,
    0,
  );
  assert.ok(
    specifierCount >= 20,
    `the scanner collected only ${specifierCount} specifiers under src/; it is not seeing imports`,
  );
});

test("the boundary scanner has teeth: planted bypasses are detected (M1)", () => {
  const scratch = mkdtempSync(join(tmpdir(), "vscode-copilot-boundaries-"));
  try {
    const bypass = join(scratch, "bypass.ts");
    writeFileSync(
      bypass,
      [
        'import"../core/index.ts";',
        'export{a}from"../server/index.ts";',
        'const marker = "../core/secret.ts";',
        "void import(requestedModule);",
      ].join("\n"),
      "utf8",
    );

    const findings = scanFile(bypass);
    assert.ok(
      findings.specifiers.includes("../core/index.ts"),
      "a side-effect import with no space must be seen",
    );
    assert.ok(
      findings.specifiers.includes("../server/index.ts"),
      "export{a}from\"x\" with no spaces must be seen",
    );
    assert.equal(
      findings.specifiers.includes("../core/secret.ts"),
      false,
      "a plain string must never be mistaken for an import",
    );
    assert.deepEqual(findings.problems, [NON_LITERAL_DYNAMIC_IMPORT]);

    const rule = RULES.find((candidate) => candidate.module === "adapter");
    assert.ok(rule);
    const violations = findings.specifiers
      .map((specifier) => classifyViolation(rule, bypass, specifier))
      .filter((reason) => reason !== null);
    assert.equal(violations.length, 2, "both planted relative imports must be violations");

    const template = join(scratch, "template.ts");
    writeFileSync(template, "void import(`../core/${requestedModule}.ts`);", "utf8");
    assert.deepEqual(scanFile(template).problems, [NON_LITERAL_DYNAMIC_IMPORT]);
  } finally {
    rmSync(scratch, { recursive: true, force: true });
  }
});

function listSourceFiles(directory: string): string[] {
  const files: string[] = [];
  const entries = readdirSync(directory, { withFileTypes: true }).sort((left, right) =>
    left.name.localeCompare(right.name),
  );
  for (const entry of entries) {
    const path = join(directory, entry.name);
    if (entry.isDirectory()) {
      files.push(...listSourceFiles(path));
    } else if (entry.isFile() && SCANNED_EXTENSIONS.has(extname(entry.name))) {
      files.push(path);
    }
  }
  return files;
}

function listFilesByExtension(
  directory: string,
  extensions: readonly string[],
): string[] {
  const wanted = new Set<string>(extensions);
  const files: string[] = [];
  const entries = readdirSync(directory, { withFileTypes: true });
  for (const entry of entries) {
    const path = join(directory, entry.name);
    if (entry.isDirectory()) {
      files.push(...listFilesByExtension(path, extensions));
    } else if (entry.isFile() && wanted.has(extname(entry.name))) {
      files.push(path);
    }
  }
  return files;
}

function scanFile(file: string): FileFindings {
  const source = readFileSync(file, "utf8");
  // Same length as `source`: every comment and string *content* becomes spaces,
  // so keyword offsets still line up with the real text.
  const masked = maskCommentsAndStrings(source);
  const specifiers = new Set<string>();
  const problems = new Set<string>();

  for (const match of masked.matchAll(KEYWORD)) {
    const keyword = match[1];
    const after = match.index + match[0].length;

    if (keyword === "import") {
      const dynamic = DYNAMIC_OPEN.exec(masked.slice(after, after + 64));
      if (dynamic !== null) {
        const specifier = readStringArgument(source, after + dynamic[0].length);
        if (specifier === null) problems.add(NON_LITERAL_DYNAMIC_IMPORT);
        else specifiers.add(specifier);
        continue;
      }
      if (masked.charAt(after) === ".") continue; // import.meta
    }

    const staticSpecifier = readStatementSpecifier(masked, source, after, keyword === "export");
    if (staticSpecifier !== null) specifiers.add(staticSpecifier);
  }

  for (const match of masked.matchAll(REQUIRE_CALL)) {
    const after = match.index + match[0].length;
    const specifier = readStringArgument(source, after);
    if (specifier !== null) specifiers.add(specifier);
  }

  return { specifiers: [...specifiers], problems: [...problems] };
}

/**
 * Blank out comment bodies and string/template contents while preserving every
 * character offset. Quotes are kept so literals at a known position can be read
 * from the original source.
 */
function maskCommentsAndStrings(source: string): string {
  const masked = source.split("");
  let index = 0;

  while (index < source.length) {
    const char = source.charAt(index);
    const next = source.charAt(index + 1);

    if (char === "/" && next === "/") {
      while (index < source.length && source.charAt(index) !== "\n") {
        masked[index] = " ";
        index += 1;
      }
      continue;
    }

    if (char === "/" && next === "*") {
      const end = source.indexOf("*/", index + 2);
      const stop = end === -1 ? source.length : end + 2;
      for (let cursor = index; cursor < stop; cursor += 1) {
        if (source.charAt(cursor) !== "\n") masked[cursor] = " ";
      }
      index = stop;
      continue;
    }

    if (char === '"' || char === "'" || char === "`") {
      let cursor = index + 1;
      while (cursor < source.length) {
        const current = source.charAt(cursor);
        if (current === "\\") {
          masked[cursor] = " ";
          if (cursor + 1 < source.length) masked[cursor + 1] = " ";
          cursor += 2;
          continue;
        }
        if (current === char) break;
        if (current !== "\n") masked[cursor] = " ";
        cursor += 1;
      }
      index = cursor + 1;
      continue;
    }

    index += 1;
  }

  return masked.join("");
}

/**
 * Read the specifier of a static `import`/`export` statement starting just after
 * the keyword. `import"x"` and `export{a}from"x"` are accepted; `export` must be
 * followed by `from` so `export const s = "x"` is never a specifier.
 */
function readStatementSpecifier(
  masked: string,
  source: string,
  from: number,
  requiresFrom: boolean,
): string | null {
  const limit = Math.min(masked.length, from + 4000);
  let index = from;
  let depth = 0;
  let sawFrom = !requiresFrom;

  while (index < limit) {
    const char = masked.charAt(index);

    if (char === '"' || char === "'") {
      if (!sawFrom) return null;
      return readQuoted(source, index);
    }

    if (char === "{" || char === "(" || char === "[") {
      depth += 1;
    } else if (char === "}" || char === ")" || char === "]") {
      depth = Math.max(0, depth - 1);
    } else if (depth === 0 && char === ";") {
      return null;
    } else if (depth === 0 && char === "\n" && !statementContinues(masked, index)) {
      return null;
    } else if (
      depth === 0 &&
      !sawFrom &&
      masked.startsWith("from", index) &&
      !/[\w$]/.test(masked.charAt(index + 4)) &&
      !/[\w$]/.test(masked.charAt(index - 1))
    ) {
      sawFrom = true;
      index += 4;
      continue;
    }

    index += 1;
  }

  return null;
}

/** True when the next non-space token continues the current statement. */
function statementContinues(masked: string, newlineIndex: number): boolean {
  let index = newlineIndex + 1;
  while (index < masked.length && /\s/.test(masked.charAt(index))) index += 1;
  const char = masked.charAt(index);
  if (char === "," || char === "*" || char === "{") return true;
  return (
    masked.startsWith("from", index) && !/[\w$]/.test(masked.charAt(index + 4))
  );
}

/** Read a plain string literal starting at `start` (whitespace tolerated). */
function readStringArgument(source: string, start: number): string | null {
  let index = start;
  while (index < source.length && /\s/.test(source.charAt(index))) index += 1;
  const char = source.charAt(index);
  if (char !== '"' && char !== "'") return null; // template/identifier → non-literal
  return readQuoted(source, index);
}

// Register note 5: specifiers are read as raw text without decoding \u escapes
// inside import literals; none exist today — decoding here is a completeness step.
function readQuoted(source: string, start: number): string | null {
  const quote = source.charAt(start);
  let index = start + 1;
  while (index < source.length) {
    const char = source.charAt(index);
    if (char === "\\") {
      index += 2;
      continue;
    }
    if (char === quote) return source.slice(start + 1, index);
    index += 1;
  }
  return null;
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
