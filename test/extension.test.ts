import assert from "node:assert/strict";
import { existsSync, readFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";

/**
 * Extension manifest contract (DR-10: real repository files as fixtures, no
 * live VS Code and no synthetic chat content).
 *
 * Pins the Phase 1 scaffold: one contributed command with a matching
 * activation event, a bundled CommonJS `main` target, no runtime
 * `dependencies`, no telemetry keys, version lockstep with the root package
 * and a single root lockfile.
 */

const REPO_ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const EXTENSION_DIR = join(REPO_ROOT, "extension");
const EXTENSION_MANIFEST = join(EXTENSION_DIR, "package.json");
const ROOT_MANIFEST = join(REPO_ROOT, "package.json");
const EXTENSION_LOCKFILE = join(EXTENSION_DIR, "package-lock.json");

const COMMAND_ID = "vscode-copilot-observability.openDashboard";
const COMMAND_TITLE = "Copilot Observability: Open Dashboard";

interface CommandContribution {
  command: string;
  title: string;
}

interface ExtensionManifest {
  name?: string;
  displayName?: string;
  description?: string;
  version?: string;
  publisher?: string;
  license?: string;
  icon?: string;
  main?: string;
  categories?: string[];
  engines?: { vscode?: string };
  activationEvents?: string[];
  contributes?: { commands?: CommandContribution[] };
  dependencies?: Record<string, string>;
  [key: string]: unknown;
}

function readManifest(): ExtensionManifest {
  return JSON.parse(readFileSync(EXTENSION_MANIFEST, "utf8")) as ExtensionManifest;
}

function collectKeys(value: unknown, keys: string[] = []): string[] {
  if (value === null || typeof value !== "object") return keys;
  for (const [key, child] of Object.entries(value as Record<string, unknown>)) {
    keys.push(key);
    collectKeys(child, keys);
  }
  return keys;
}

test("extension manifest contributes the dashboard command and minimal activation", () => {
  const manifest = readManifest();

  assert.equal(manifest.name, "vscode-copilot-observability");
  assert.equal(typeof manifest.displayName, "string");
  assert.ok((manifest.displayName ?? "").trim().length > 0, "displayName must be real text");
  assert.ok(
    (manifest.description ?? "").trim().length > 0,
    "description must be real text",
  );
  assert.equal(manifest.license, "MIT");
  assert.equal(manifest.engines?.vscode, "^1.105.0");
  assert.deepEqual(manifest.categories, ["Other"]);
  assert.equal(
    Object.hasOwn(manifest, "publisher"),
    false,
    "publisher stays an owner decision (Phase 6)",
  );
  assert.equal(
    Object.hasOwn(manifest, "icon"),
    false,
    "no declared icon until the asset exists (vsce hard error)",
  );

  const commands = manifest.contributes?.commands ?? [];
  assert.equal(commands.length, 1, "exactly one contributed command");
  assert.equal(commands[0]?.command, COMMAND_ID);
  assert.equal(commands[0]?.title, COMMAND_TITLE);
  assert.deepEqual(manifest.activationEvents, [`onCommand:${COMMAND_ID}`]);
});

test("extension manifest main points at the bundled CommonJS entry", () => {
  const manifest = readManifest();
  assert.equal(manifest.main, "./dist/extension.cjs");
});

test("extension manifest declares no dependencies and no telemetry keys", () => {
  const manifest = readManifest();
  assert.equal(
    Object.hasOwn(manifest, "dependencies"),
    false,
    "the extension manifest must not declare runtime dependencies",
  );

  const telemetryKeys = collectKeys(manifest).filter((key) => /telemetry/i.test(key));
  assert.deepEqual(telemetryKeys, [], "telemetry keys are forbidden in the manifest");
});

test("extension version is in lockstep with the root package and no second lockfile exists", () => {
  const manifest = readManifest();
  const root = JSON.parse(readFileSync(ROOT_MANIFEST, "utf8")) as { version?: string };

  assert.equal(typeof manifest.version, "string");
  assert.ok((manifest.version ?? "").trim().length > 0);
  assert.equal(manifest.version, root.version);
  assert.equal(
    existsSync(EXTENSION_LOCKFILE),
    false,
    "a single root lockfile only; extension/package-lock.json is forbidden",
  );
});
