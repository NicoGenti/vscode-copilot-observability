import assert from "node:assert/strict";
import { existsSync, readFileSync } from "node:fs";
import { inflateRawSync } from "node:zlib";
import { dirname, join, resolve } from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";

/**
 * Packaged `.vsix` audit (card 026 Phase 4) plus the static workflow contract.
 *
 * `npm run check` does not package, so the archive legs skip visibly when
 * `dist-extension/vscode-copilot-observability.vsix` is absent (CI runs them
 * after `vsce package`). The ZIP is read with Node builtins only (central
 * directory + `zlib.inflateRawSync`); no new dependency is added. Archive
 * contents are treated as untrusted data: only file names, manifest keys and
 * the expected constant values are asserted.
 */

const REPO_ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const VSIX_PATH = join(REPO_ROOT, "dist-extension", "vscode-copilot-observability.vsix");
const ROOT_MANIFEST = join(REPO_ROOT, "package.json");
const WORKFLOW_PATH = join(REPO_ROOT, ".github", "workflows", "extension.yml");

const COMMAND_ID = "vscode-copilot-observability.openDashboard";
const COMMAND_TITLE = "Copilot Observability: Open Dashboard";
const EXTENSION_ENGINE = "^1.105.0";

interface ZipEntry {
  name: string;
  method: number;
  compressedSize: number;
  localHeaderOffset: number;
}

interface VsixArchive {
  names: string[];
  read(name: string): Buffer;
}

function readZip(path: string): VsixArchive {
  const buffer = readFileSync(path);
  const eocdOffset = findEndOfCentralDirectory(buffer);
  const entryCount = buffer.readUInt16LE(eocdOffset + 10);
  const centralOffset = buffer.readUInt32LE(eocdOffset + 16);
  const entries = new Map<string, ZipEntry>();
  let cursor = centralOffset;
  for (let index = 0; index < entryCount; index += 1) {
    if (buffer.readUInt32LE(cursor) !== 0x02014b50) {
      throw new Error("invalid zip central directory entry");
    }
    const method = buffer.readUInt16LE(cursor + 10);
    const compressedSize = buffer.readUInt32LE(cursor + 20);
    const nameLength = buffer.readUInt16LE(cursor + 28);
    const extraLength = buffer.readUInt16LE(cursor + 30);
    const commentLength = buffer.readUInt16LE(cursor + 32);
    const localHeaderOffset = buffer.readUInt32LE(cursor + 42);
    const name = buffer
      .subarray(cursor + 46, cursor + 46 + nameLength)
      .toString("utf8");
    entries.set(name, { name, method, compressedSize, localHeaderOffset });
    cursor += 46 + nameLength + extraLength + commentLength;
  }

  const read = (name: string): Buffer => {
    const entry = entries.get(name);
    if (entry === undefined) throw new Error(`missing zip entry: ${name}`);
    const local = entry.localHeaderOffset;
    if (buffer.readUInt32LE(local) !== 0x04034b50) {
      throw new Error("invalid zip local file header");
    }
    const nameLength = buffer.readUInt16LE(local + 26);
    const extraLength = buffer.readUInt16LE(local + 28);
    const dataStart = local + 30 + nameLength + extraLength;
    const data = buffer.subarray(dataStart, dataStart + entry.compressedSize);
    if (entry.method === 0) return Buffer.from(data);
    if (entry.method === 8) return inflateRawSync(data);
    throw new Error(`unsupported zip compression method: ${entry.method}`);
  };

  return { names: [...entries.keys()], read };
}

function findEndOfCentralDirectory(buffer: Buffer): number {
  if (buffer.length < 22) throw new Error("zip file is too small");
  const lowest = Math.max(0, buffer.length - 22 - 0xffff);
  for (let index = buffer.length - 22; index >= lowest; index -= 1) {
    if (buffer.readUInt32LE(index) === 0x06054b50) return index;
  }
  throw new Error("zip end of central directory not found");
}

function collectKeys(value: unknown, keys: string[] = []): string[] {
  if (value === null || typeof value !== "object") return keys;
  for (const [key, child] of Object.entries(value as Record<string, unknown>)) {
    keys.push(key);
    collectKeys(child, keys);
  }
  return keys;
}

function escapeRegExp(value: string): string {
  return value.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

test("the .vsix ships the required manifest, bundle, docs and licence", (t) => {
  if (!existsSync(VSIX_PATH)) {
    t.skip("skipped (no packaged .vsix found)");
    return;
  }

  const archive = readZip(VSIX_PATH);
  const names = new Set(archive.names.map((name) => name.toLowerCase()));
  for (const required of [
    "extension/package.json",
    "extension/dist/extension.cjs",
    "extension/readme.md",
    "extension/changelog.md",
    "extension/license.txt",
  ]) {
    assert.ok(names.has(required), `the .vsix is missing ${required}`);
  }
});

test("the .vsix ships the built dashboard UI assets", (t) => {
  if (!existsSync(VSIX_PATH)) {
    t.skip("skipped (no packaged .vsix found)");
    return;
  }

  const archive = readZip(VSIX_PATH);
  const names = new Set(archive.names.map((name) => name.toLowerCase()));
  assert.ok(names.has("extension/dist-ui/index.html"), "missing extension/dist-ui/index.html");
  const assets = archive.names.filter(
    (name) =>
      name.toLowerCase().startsWith("extension/dist-ui/assets/") &&
      (name.toLowerCase().endsWith(".js") || name.toLowerCase().endsWith(".css")),
  );
  assert.ok(assets.length > 0, "dist-ui assets are missing from the .vsix");
});

test("the .vsix excludes source, tests, tooling and repository state", (t) => {
  if (!existsSync(VSIX_PATH)) {
    t.skip("skipped (no packaged .vsix found)");
    return;
  }

  const archive = readZip(VSIX_PATH);
  const forbiddenSegment = /(^|\/)(src|test|tools|node_modules|dist-server|site|plan|\.context)(\/|$)/;
  const leaked = archive.names.filter(
    (name) =>
      forbiddenSegment.test(name) ||
      name.toLowerCase().endsWith(".map") ||
      name.toLowerCase().endsWith(".vsix"),
  );
  assert.deepEqual(leaked, [], `.vsix leaks forbidden paths: ${leaked.join(", ")}`);

  const unexpectedTopLevel = archive.names.filter(
    (name) =>
      !name.startsWith("extension/") &&
      name !== "[Content_Types].xml" &&
      name !== "extension.vsixmanifest",
  );
  assert.deepEqual(
    unexpectedTopLevel,
    [],
    `.vsix carries unexpected top-level entries: ${unexpectedTopLevel.join(", ")}`,
  );
});

test("the .vsix manifest audit pins the command, engine, version lockstep and no telemetry", (t) => {
  if (!existsSync(VSIX_PATH)) {
    t.skip("skipped (no packaged .vsix found)");
    return;
  }

  const archive = readZip(VSIX_PATH);
  const manifest = JSON.parse(archive.read("extension/package.json").toString("utf8")) as {
    version?: string;
    engines?: { vscode?: string };
    activationEvents?: string[];
    contributes?: { commands?: Array<{ command?: string; title?: string }> };
    dependencies?: unknown;
    icon?: unknown;
    [key: string]: unknown;
  };
  const root = JSON.parse(readFileSync(ROOT_MANIFEST, "utf8")) as { version?: string };

  assert.equal(manifest.contributes?.commands?.length, 1);
  assert.equal(manifest.contributes?.commands?.[0]?.command, COMMAND_ID);
  assert.equal(manifest.contributes?.commands?.[0]?.title, COMMAND_TITLE);
  assert.deepEqual(manifest.activationEvents, [`onCommand:${COMMAND_ID}`]);
  assert.equal(manifest.engines?.vscode, EXTENSION_ENGINE);
  assert.equal(Object.hasOwn(manifest, "dependencies"), false);
  assert.equal(Object.hasOwn(manifest, "icon"), false);
  assert.equal(manifest.version, root.version, "the .vsix version must match the root package");
  assert.deepEqual(
    collectKeys(manifest).filter((key) => /telemetry/i.test(key)),
    [],
    "the packaged manifest carries no telemetry key",
  );

  const vsixManifest = archive.read("extension.vsixmanifest").toString("utf8");
  // Phase 0 finding: vsce serializes the absent publisher as the literal
  // `Publisher="undefined"` until the owner records the Marketplace publisher
  // decision (card Phase 6).
  assert.match(vsixManifest, /Publisher="undefined"/);
  assert.match(vsixManifest, new RegExp(`Version="${escapeRegExp(root.version ?? "")}"`));
});

test("extension workflow triggers and job graph stay build-and-audit only", () => {
  const workflow = readFileSync(WORKFLOW_PATH, "utf8");

  assert.match(workflow, /^name:\s*Extension\s*$/m);
  assert.match(workflow, /^on:\s*$/m);
  assert.match(workflow, /^[ ]{2}push:\s*\n\s+branches:\s*\[main\]/m);
  assert.match(workflow, /^[ ]{2}pull_request:\s*$/m);
  assert.match(workflow, /^[ ]{2}workflow_dispatch:\s*$/m);
  assert.match(workflow, /^permissions:\s*\n\s+contents:\s*read\s*$/m);
  assert.match(workflow, /^[ ]{2}check:\s*$/m);
  assert.match(workflow, /^[ ]{2}package:\s*$/m);
  assert.match(workflow, /^\s+needs:\s*check\s*$/m);
  assert.ok(workflow.includes("npm run audit:extension:files"));
  assert.ok(workflow.includes("npm run package:extension"));

  assert.equal(
    workflow.split("npm run build:extension").length - 1,
    1,
    "build:extension runs only in the check job; package:extension chains it",
  );
  const packageStart = workflow.search(/^[ ]{2}package:\s*$/m);
  assert.ok(packageStart > 0, "the package job must exist");
  const packageJob = workflow.slice(packageStart);
  const packageStep = packageJob.indexOf("run: npm run package:extension");
  const auditStep = packageJob.indexOf("run: npm run audit:extension:files");
  const testStep = packageJob.indexOf("node --test test/extension-package.test.ts");
  const uploadStep = packageJob.indexOf("uses: actions/upload-artifact@");
  assert.ok(packageStep >= 0, "package job must run package:extension");
  assert.ok(auditStep > packageStep, "vsce ls audit runs after the package build");
  assert.ok(testStep > auditStep, "the VSIX audit runs after the file listing");
  assert.ok(uploadStep > testStep, "the artifact uploads after the VSIX audit");
});

test("extension workflow pins actions, runs the vsce recipe and never publishes", () => {
  const workflow = readFileSync(WORKFLOW_PATH, "utf8");

  const uses = [...workflow.matchAll(/^\s+uses:\s*(\S+)/gm)].map((match) => match[1] ?? "");
  assert.ok(uses.length > 0, "the workflow must declare pinned actions");
  for (const action of uses) {
    assert.match(
      action,
      /^[a-z0-9-]+\/[a-z0-9-]+@[0-9a-f]{40}$/i,
      `action is not pinned by commit SHA: ${action}`,
    );
  }

  for (const required of [
    "npm ci",
    "npm run check",
    "npm run build:extension",
    "node --test test/extension-bundle.test.ts",
    "node --test test/extension-package.test.ts",
    "npm run audit:extension:files",
    "npm run package:extension",
    "upload-artifact",
  ]) {
    assert.ok(workflow.includes(required), `workflow is missing: ${required}`);
  }
  assert.equal(
    /npx\s+(?:--no-install\s+)?vsce/i.test(workflow),
    false,
    "the workflow must invoke vsce through root npm scripts, never npx from extension/",
  );
  assert.equal(/vsce\s+publish/i.test(workflow), false, "no publish step may exist");
  assert.equal(/VSCE_PAT/.test(workflow), false, "no publish token reference may exist");
  assert.equal(/secrets\./i.test(workflow), false, "no secret reference may exist");

  const rootManifest = JSON.parse(
    readFileSync(join(REPO_ROOT, "package.json"), "utf8"),
  ) as { scripts?: Record<string, string> };
  const packageScript = rootManifest.scripts?.["package:extension"] ?? "";
  for (const flag of ["--allow-missing-repository", "--skip-license", "--no-dependencies"]) {
    assert.ok(
      packageScript.includes(flag),
      `package:extension script must keep the Phase 0 vsce flag ${flag}`,
    );
  }
});
