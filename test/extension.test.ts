import assert from "node:assert/strict";
import { existsSync, readFileSync } from "node:fs";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { registerHooks } from "node:module";
import { tmpdir } from "node:os";
import { dirname, join, resolve, sep } from "node:path";
import { test } from "node:test";
import { fileURLToPath, pathToFileURL } from "node:url";

import { startServer, type ServerOptions } from "../src/server/index.ts";
import {
  DASHBOARD_PANEL_OPTIONS,
  renderDashboardHtml,
  type DashboardHtmlOptions,
} from "../src/extension/dashboard-html.ts";
import {
  createStructuralLog,
  startDashboardSession,
} from "../src/extension/dashboard-session.ts";
import {
  resolveExtensionScanOptions,
  resolveScanRoot,
} from "../src/extension/scan-root.ts";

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

interface TempCleanup {
  after(fn: () => Promise<void>): void;
}

async function createSyntheticSessionRoot(t: TempCleanup) {
  const tempRoot = await mkdtemp(join(tmpdir(), "vsc-obs-extension-session-"));
  t.after(async () => {
    await rm(tempRoot, { recursive: true, force: true });
  });
  const scanRoot = join(tempRoot, "appdata", "Code", "User");
  const uiDir = join(tempRoot, "dist-ui");
  const tokenDir = join(tempRoot, "tokens");
  await mkdir(scanRoot, { recursive: true });
  await mkdir(uiDir, { recursive: true });
  await mkdir(tokenDir, { recursive: true });
  return { tempRoot, scanRoot, uiDir, tokenDir };
}

test("dashboard session starts the existing server on loopback with uiDir and no root", async (t) => {
  const { scanRoot, uiDir, tokenDir } = await createSyntheticSessionRoot(t);
  const captured: ServerOptions[] = [];
  let tokenFilePath = "";
  let runningToken = "";

  const session = await startDashboardSession({
    uiDir,
    log: () => undefined,
    start: async (options) => {
      captured.push(options);
      const running = await startServer({ ...options, root: scanRoot, tokenDir });
      tokenFilePath = running.tokenFilePath;
      runningToken = running.token;
      return running;
    },
  });
  t.after(() => session.close());

  assert.equal(captured.length, 1);
  const options = captured[0];
  assert.ok(options !== undefined);
  assert.deepEqual(Object.keys(options).sort(), [
    "embeddedSession",
    "host",
    "log",
    "port",
    "uiDir",
  ]);
  assert.equal(options.embeddedSession, true, "the embedded webview session opts into the iframe cookie");
  assert.equal(options.host, "127.0.0.1");
  assert.equal(options.port, 0);
  assert.equal(options.uiDir, uiDir);
  assert.equal(typeof options.log, "function");
  assert.equal(Object.hasOwn(options, "root"), false, "Phase 2 passes no scan root");
  assert.equal(Object.hasOwn(options, "copilotHome"), false, "Phase 3 adds copilotHome");

  assert.match(session.url, /^http:\/\/127\.0\.0\.1:(\d+)\/\?token=([0-9a-f]{64})$/);
  const parsed = new URL(session.url);
  assert.equal(Number(parsed.port), session.port);
  assert.ok(session.port > 0, "ephemeral port must be reported");
  assert.equal(parsed.searchParams.get("token"), runningToken);
  assert.equal(
    session.url.split("token=").length - 1,
    1,
    "token query parameter appears exactly once",
  );
  assert.ok(existsSync(tokenFilePath), "the server token file exists while running");

  await session.close();
  await session.close();
  assert.equal(existsSync(tokenFilePath), false, "close deletes the token file once");
  assert.equal(
    captured[0]?.host !== undefined && captured[0].host !== "127.0.0.1",
    false,
    "the loopback host stays pinned",
  );
});

test("dashboard session is single-flight, clears failed starts and reopens after close", async (t) => {
  const { scanRoot, uiDir, tokenDir } = await createSyntheticSessionRoot(t);
  let attempts = 0;
  const start = (options: ServerOptions) => {
    attempts += 1;
    if (attempts === 1) {
      return startServer({ ...options, host: "0.0.0.0", root: scanRoot, tokenDir });
    }
    return startServer({ ...options, root: scanRoot, tokenDir });
  };

  await assert.rejects(
    startDashboardSession({ uiDir, log: () => undefined, start }),
    /loopback/,
  );
  assert.equal(attempts, 1, "a failed start must reject and clear the single-flight slot");

  const first = await startDashboardSession({ uiDir, log: () => undefined, start });
  const second = await startDashboardSession({ uiDir, log: () => undefined, start });
  assert.equal(second, first, "a second call reuses the open session");
  assert.equal(attempts, 2, "the starter ran once for both calls");
  await first.close();

  const reopened = await startDashboardSession({ uiDir, log: () => undefined, start });
  assert.notEqual(reopened, first, "after close the next call starts a fresh session");
  assert.equal(attempts, 3);
  await reopened.close();
});

test("structural log sink forwards only the loopback startup line", () => {
  const forwarded: string[] = [];
  const log = createStructuralLog((line) => forwarded.push(line));

  log("vscode-copilot-observability listening at http://127.0.0.1:4173");
  log(`URL: http://127.0.0.1:4173/?token=${"a".repeat(64)}`);
  log("token file: /home/user/.vscode-copilot-observability/run.txt (fallback)");
  log("token dir: /home/user/.vscode-copilot-observability (inside the user profile)");

  assert.deepEqual(forwarded, ["vscode-copilot-observability listening at http://127.0.0.1:4173"]);
});

const HTML_OPTIONS: DashboardHtmlOptions = {
  cspSource: "vscode-webview://test-csp",
  nonce: "test-nonce-123",
  origin: "http://127.0.0.1:52741",
  loginUrl: `http://127.0.0.1:52741/?token=${"a".repeat(64)}`,
};

test("dashboard html carries a csp nonce on its style and no script surface", () => {
  const html = renderDashboardHtml(HTML_OPTIONS);

  assert.ok(html.includes(`<style nonce="${HTML_OPTIONS.nonce}">`));
  assert.ok(html.includes(`style-src ${HTML_OPTIONS.cspSource} 'nonce-${HTML_OPTIONS.nonce}'`));
  assert.ok(html.includes("script-src 'none'"));
  assert.equal(/<script\b/i.test(html), false, "no script element may exist");
  assert.equal(/\son[a-z]+\s*=/i.test(html), false, "no inline event handler attribute");
});

test("dashboard html limits frame-src to the exact loopback origin and pins the iframe login URL", () => {
  const html = renderDashboardHtml(HTML_OPTIONS);

  assert.ok(html.includes(`frame-src ${HTML_OPTIONS.origin};`));
  assert.equal(html.includes("frame-src *"), false, "frame-src must not use a wildcard");
  assert.ok(html.includes(`<iframe src="${HTML_OPTIONS.loginUrl}"`));
  assert.equal(
    html.split("<iframe").length - 1,
    1,
    "the shell carries exactly one iframe",
  );

  assert.throws(
    () =>
      renderDashboardHtml({
        ...HTML_OPTIONS,
        loginUrl: "http://127.0.0.1:52742/?token=abc",
      }),
    /origin/,
  );
  assert.throws(
    () =>
      renderDashboardHtml({
        ...HTML_OPTIONS,
        origin: "http://192.168.1.5:52741",
        loginUrl: "http://192.168.1.5:52741/?token=abc",
      }),
    /loopback/,
  );
});

test("dashboard html is deterministic and references no external resources", () => {
  const first = renderDashboardHtml(HTML_OPTIONS);
  const second = renderDashboardHtml(HTML_OPTIONS);

  assert.equal(first, second);
  assert.equal(/https:\/\//i.test(first), false, "no https reference");
  assert.equal(/<(?:script|link|img)\b/i.test(first), false, "no external asset elements");
});

test("dashboard panel contract: options, csp-bound html and exactly-once dispose close", async () => {
  interface FakePanel {
    webview: { html: string; cspSource: string };
    disposeHandlers: Array<() => void>;
    onDidDispose(handler: () => void): { dispose(): void };
  }
  interface PanelCall {
    viewType: string;
    title: string;
    showOptions: unknown;
    options: unknown;
    panel: FakePanel;
  }
  const calls: PanelCall[] = [];
  const fakeVscode = {
    ViewColumn: { Active: -1 },
    window: {
      createWebviewPanel(
        viewType: string,
        title: string,
        showOptions: unknown,
        options: unknown,
      ): FakePanel {
        const panel: FakePanel = {
          webview: { html: "", cspSource: "vscode-webview://panel-csp" },
          disposeHandlers: [],
          onDidDispose(handler: () => void) {
            panel.disposeHandlers.push(handler);
            return { dispose: () => undefined };
          },
        };
        calls.push({ viewType, title, showOptions, options, panel });
        return panel;
      },
    },
  };
  Object.defineProperty(globalThis, "__vscodeFake", {
    value: fakeVscode,
    configurable: true,
  });
  registerHooks({
    resolve(specifier, context, nextResolve) {
      if (specifier === "vscode") {
        const source =
          "export const ViewColumn = globalThis.__vscodeFake.ViewColumn; " +
          "export const window = globalThis.__vscodeFake.window;";
        return {
          url: `data:text/javascript,${encodeURIComponent(source)}`,
          shortCircuit: true,
        };
      }
      return nextResolve(specifier, context);
    },
  });

  const { createDashboardPanel } = await import("../src/extension/dashboard-panel.ts");
  let closeCalls = 0;
  const session = {
    url: `http://127.0.0.1:52741/?token=${"a".repeat(64)}`,
    port: 52741,
    close: async () => {
      closeCalls += 1;
    },
  };
  const nonce = "panel-nonce";
  createDashboardPanel({ session, nonce });

  assert.equal(calls.length, 1, "exactly one webview panel is created");
  const call = calls[0];
  assert.ok(call !== undefined);
  assert.equal(call.viewType, "vscode-copilot-observability.dashboard");
  assert.equal(call.title, "Copilot Observability");
  assert.deepEqual(call.showOptions, { viewColumn: -1 });
  assert.deepEqual(call.options, {
    enableScripts: true,
    enableCommandUris: false,
    retainContextWhenHidden: true,
  });
  assert.deepEqual(call.options, { ...DASHBOARD_PANEL_OPTIONS });
  assert.ok(call.panel.webview.html.includes("frame-src http://127.0.0.1:52741;"));
  assert.ok(call.panel.webview.html.includes(`<iframe src="${session.url}"`));
  assert.ok(call.panel.webview.html.includes(`nonce="${nonce}"`));

  for (const handler of call.panel.disposeHandlers) handler();
  for (const handler of call.panel.disposeHandlers) handler();
  await Promise.resolve();
  assert.equal(closeCalls, 1, "panel dispose closes the session exactly once");
});

test("dashboard panel contract: a second open reveals the existing panel without creating another", async () => {
  Object.defineProperty(globalThis, "__vscodeFake", {
    value: { ViewColumn: { Active: -1 }, window: {} },
    configurable: true,
  });
  registerHooks({
    resolve(specifier, context, nextResolve) {
      if (specifier === "vscode") {
        const source =
          "export const ViewColumn = globalThis.__vscodeFake.ViewColumn; " +
          "export const window = globalThis.__vscodeFake.window;";
        return {
          url: `data:text/javascript,${encodeURIComponent(source)}`,
          shortCircuit: true,
        };
      }
      return nextResolve(specifier, context);
    },
  });

  const { revealOrCreatePanel } = await import("../src/extension/dashboard-panel.ts");
  const revealed: Array<number | undefined> = [];
  const existing = {
    reveal: (viewColumn?: number) => {
      revealed.push(viewColumn);
    },
  };
  let createCalls = 0;
  const outcome = revealOrCreatePanel(existing, () => {
    createCalls += 1;
    throw new Error("must not create a second panel");
  });
  assert.equal(outcome.created, false);
  assert.equal(outcome.panel, existing);
  assert.deepEqual(revealed, [-1], "the existing panel is revealed in ViewColumn.Active");
  assert.equal(createCalls, 0, "no second panel is created");

  const fresh = { reveal: () => undefined };
  let freshCalls = 0;
  const created = revealOrCreatePanel(undefined, () => {
    freshCalls += 1;
    return fresh;
  });
  assert.equal(created.created, true);
  assert.equal(created.panel, fresh);
  assert.equal(freshCalls, 1);
});

test("the embedded server login response carries no frame-blocking headers", async (t) => {
  const { scanRoot, uiDir, tokenDir } = await createSyntheticSessionRoot(t);
  await writeFile(join(uiDir, "index.html"), "<!doctype html><title>test</title>\n");

  const session = await startDashboardSession({
    uiDir,
    log: () => undefined,
    start: (options) => startServer({ ...options, root: scanRoot, tokenDir }),
  });
  t.after(() => session.close());

  const response = await fetch(session.url, { redirect: "manual" });
  const csp = response.headers.get("content-security-policy");
  assert.equal(response.status, 200);
  assert.equal(
    response.headers.get("x-frame-options"),
    null,
    "the embedded server must not send X-Frame-Options",
  );
  assert.equal(
    csp === null || !/frame-ancestors/i.test(csp),
    true,
    `the embedded server must not send frame-ancestors (got: ${csp ?? "<none>"})`,
  );
  await response.text();
});

interface ScanRootTree {
  tempRoot: string;
  userDir: string;
  globalStorage: string;
  homeDir: string;
}

async function createScanRootTree(
  t: TempCleanup,
  options: { createGlobalStorage?: boolean } = {},
): Promise<ScanRootTree> {
  const tempRoot = await mkdtemp(join(tmpdir(), "vsc-obs-scan-root-"));
  t.after(async () => {
    await rm(tempRoot, { recursive: true, force: true });
  });
  const userDir = join(tempRoot, "User");
  const globalStorage = join(userDir, "globalStorage");
  const homeDir = join(tempRoot, "home");
  await mkdir(userDir, { recursive: true });
  if (options.createGlobalStorage !== false) {
    await mkdir(globalStorage, { recursive: true });
  }
  await mkdir(homeDir, { recursive: true });
  return { tempRoot, userDir, globalStorage, homeDir };
}

test("resolveScanRoot returns the User directory and normalizes trailing separators", async (t) => {
  const withWorkspace = await createScanRootTree(t, { createGlobalStorage: false });
  await mkdir(join(withWorkspace.userDir, "workspaceStorage"), { recursive: true });

  const fromObject = resolveScanRoot({
    globalStorageUri: { scheme: "file", fsPath: withWorkspace.globalStorage },
  });
  assert.equal(fromObject, withWorkspace.userDir);
  assert.equal(
    resolveScanRoot({
      globalStorageUri: { scheme: "file", fsPath: `${withWorkspace.globalStorage}${sep}` },
    }),
    withWorkspace.userDir,
    "a trailing separator resolves to the same directory",
  );
  assert.equal(
    resolveScanRoot({
      globalStorageUri: {
        scheme: "file",
        fsPath: join(withWorkspace.globalStorage, "publisher.extension"),
      },
    }),
    withWorkspace.userDir,
    "the extension-scoped globalStorage path still resolves the User directory",
  );

  const globalStorageOnly = await createScanRootTree(t);
  assert.equal(
    resolveScanRoot({
      globalStorageUri: { scheme: "file", fsPath: globalStorageOnly.globalStorage },
    }),
    globalStorageOnly.userDir,
    "a profile with globalStorage only (never opened a workspace) is accepted",
  );
});

test("resolveScanRoot accepts the real desktop VS Code vscode-userdata globalStorageUri shape", async (t) => {
  const { userDir, globalStorage, homeDir } = await createScanRootTree(t);

  // Desktop VS Code exposes context.globalStorageUri with scheme
  // "vscode-userdata" (the file-backed user-data provider), not "file".
  const prototypeUri = Object.create({
    get scheme(): string {
      return "vscode-userdata";
    },
    get fsPath(): string {
      return globalStorage;
    },
  }) as { scheme: string; fsPath: string };
  assert.equal(resolveScanRoot({ globalStorageUri: prototypeUri }), userDir);
  assert.equal(
    resolveScanRoot({
      globalStorageUri: {
        scheme: "vscode-userdata",
        fsPath: join(globalStorage, "undefined.vscode-copilot-observability"),
      },
    }),
    userDir,
    "the real extension-scoped globalStorage URI (no publisher id yet) is accepted",
  );
  assert.equal(
    resolveScanRoot({ globalStorageUri: { scheme: "FILE", fsPath: globalStorage } }),
    userDir,
    "the scheme comparison is case-insensitive",
  );

  const encodedFileHref = pathToFileURL(globalStorage).href.replace(
    /^file:\/\/\/([A-Za-z]):/,
    (_match, drive: string) => `file:///${drive.toLowerCase()}%3A`,
  );
  assert.equal(
    resolveScanRoot({ globalStorageUri: encodedFileHref }),
    userDir,
    "the percent-encoded file:// string form resolves through fileURLToPath",
  );
  const encodedUserDataHref = encodedFileHref.replace(/^file:/, "vscode-userdata:");
  assert.equal(
    resolveScanRoot({ globalStorageUri: encodedUserDataHref }),
    userDir,
    "the percent-encoded vscode-userdata: string form resolves too",
  );

  const accepted = resolveExtensionScanOptions({
    globalStorageUri: prototypeUri,
    home: homeDir,
  });
  assert.deepEqual(accepted, { ok: true, options: { root: userDir, copilotHome: homeDir } });
});

test("resolveScanRoot fails structurally when neither storage dir exists and on non-file schemes", async (t) => {
  const { tempRoot, globalStorage } = await createScanRootTree(t, {
    createGlobalStorage: false,
  });

  let missingMessage = "";
  try {
    resolveScanRoot({ globalStorageUri: { scheme: "file", fsPath: globalStorage } });
  } catch (error) {
    assert.ok(error instanceof Error);
    missingMessage = error.message;
  }
  assert.match(missingMessage, /globalStorage/);
  assert.match(missingMessage, /workspaceStorage/);
  assert.equal(missingMessage.includes(tempRoot), false, "structural errors never echo paths");

  await mkdir(globalStorage, { recursive: true });
  assert.throws(
    () =>
      resolveScanRoot({
        globalStorageUri: { scheme: "vscode-remote", fsPath: globalStorage },
      }),
    /file: URI/,
  );
  assert.throws(
    () => resolveScanRoot({ globalStorageUri: "https://example.invalid/globalStorage" }),
    /file: URI/,
  );
});

test("extension scan environment refuses remote hosts and non-file storage", async (t) => {
  const { tempRoot, userDir, globalStorage, homeDir } = await createScanRootTree(t);
  await mkdir(join(userDir, "workspaceStorage"), { recursive: true });

  const remote = resolveExtensionScanOptions({
    remoteName: "ssh-remote",
    globalStorageUri: { scheme: "file", fsPath: globalStorage },
    home: homeDir,
  });
  assert.equal(remote.ok, false);
  assert.match(remote.ok ? "" : remote.message, /remote/);

  const nonFile = resolveExtensionScanOptions({
    globalStorageUri: { scheme: "untitled", fsPath: globalStorage },
    home: homeDir,
  });
  assert.equal(nonFile.ok, false);
  assert.match(nonFile.ok ? "" : nonFile.message, /file: URI/);
  assert.equal(
    (nonFile.ok ? "" : nonFile.message).includes(tempRoot),
    false,
    "refusal messages stay structural",
  );

  const emptyHome = resolveExtensionScanOptions({
    globalStorageUri: { scheme: "file", fsPath: globalStorage },
    home: "",
  });
  assert.equal(emptyHome.ok, false);
  assert.match(emptyHome.ok ? "" : emptyHome.message, /home/);

  const accepted = resolveExtensionScanOptions({
    globalStorageUri: { scheme: "file", fsPath: globalStorage },
    home: homeDir,
  });
  assert.deepEqual(accepted, { ok: true, options: { root: userDir, copilotHome: homeDir } });
});

test("dashboard session forwards root and copilotHome to the server starter", async (t) => {
  const { scanRoot, uiDir, tokenDir } = await createSyntheticSessionRoot(t);
  const homeDir = join(dirname(tokenDir), "home");
  await mkdir(homeDir, { recursive: true });
  const captured: ServerOptions[] = [];

  const session = await startDashboardSession({
    uiDir,
    root: scanRoot,
    copilotHome: homeDir,
    log: () => undefined,
    start: async (options) => {
      captured.push(options);
      return startServer({ ...options, tokenDir });
    },
  });
  t.after(() => session.close());

  assert.equal(captured.length, 1);
  const options = captured[0];
  assert.ok(options !== undefined);
  assert.deepEqual(Object.keys(options).sort(), [
    "copilotHome",
    "embeddedSession",
    "host",
    "log",
    "port",
    "root",
    "uiDir",
  ]);
  assert.equal(options.embeddedSession, true);
  assert.equal(options.root, scanRoot, "the resolved VS Code storage root is forwarded");
  assert.equal(
    options.copilotHome,
    homeDir,
    "copilotHome is forwarded so the CLI home surfaces stay at feature parity",
  );
  assert.equal(options.host, "127.0.0.1");
  assert.equal(options.port, 0);
  await session.close();
});

test("READMEs carry the VS Code extension install section, pending publisher and npm coexistence", () => {
  const rootReadme = readFileSync(join(REPO_ROOT, "README.md"), "utf8");
  const extensionReadme = readFileSync(join(EXTENSION_DIR, "README.md"), "utf8");

  assert.match(rootReadme, /^## VS Code extension\s*$/m);
  assert.match(rootReadme, /^### Install from the VS Code Marketplace\s*$/m);
  assert.match(rootReadme, /^### Install from VSIX\s*$/m);
  for (const readme of [rootReadme, extensionReadme]) {
    assert.ok(readme.includes(COMMAND_ID), "the command id must be documented");
    assert.ok(
      readme.includes("Copilot Observability: Open Dashboard"),
      "the command title must be documented",
    );
    assert.match(readme, /^### Install from the VS Code Marketplace\s*$/m);
    assert.match(readme, /^### Install from VSIX\s*$/m);
    assert.match(readme, /read-only/i);
    assert.match(readme, /loopback-only/i);
    assert.match(readme, /one-time token/i);
    assert.match(readme, /no telemetry/i);
    assert.match(readme, /redacted/i);
    assert.match(readme, /pending/i);
    assert.match(readme, /publisher/i);
    assert.match(readme, /coexist/i);
    assert.match(readme, /npm distribution/i);
    assert.equal(
      /fate of the npm distribution/i.test(readme),
      false,
      "the npm fate is decided (coexist), not pending",
    );
    assert.equal(
      /marketplace\.visualstudio\.com/i.test(readme),
      false,
      "no Marketplace URL may be fabricated before the publisher decision",
    );
  }
  assert.match(rootReadme, /dist-extension\/vscode-copilot-observability\.vsix/);
  assert.match(rootReadme, /npm run package:extension/);
  assert.match(rootReadme, /stays published|maintained/i);
});
