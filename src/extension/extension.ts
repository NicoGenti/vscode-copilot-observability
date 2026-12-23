import { randomBytes } from "node:crypto";
import { homedir } from "node:os";
import { join } from "node:path";
import * as vscode from "vscode";
import { OPEN_DASHBOARD_COMMAND, OPEN_DASHBOARD_TITLE } from "./commands.ts";
import { createDashboardPanel, revealOrCreatePanel } from "./dashboard-panel.ts";
import { createStructuralLog, startDashboardSession } from "./dashboard-session.ts";
import { resolveExtensionScanOptions } from "./scan-root.ts";

const NONCE_BYTES = 16;

/** The single dashboard panel; a second command invocation reveals it. */
let activePanel: vscode.WebviewPanel | undefined;

/**
 * Extension entry point (bundled to `extension/dist/extension.cjs`).
 *
 * The command resolves the scan root from the VS Code environment (remote or
 * workspace hosts and non-`file:` storage are refused structurally), passes
 * the explicit `copilotHome` so the CLI `.copilot` surfaces stay at parity,
 * starts (or reuses) the existing loopback dashboard server with the bundled
 * `dist-ui` directory and opens the webview panel hosting it. Only the
 * structural startup line reaches the log sink (no token, no profile path).
 */
export function activate(context: vscode.ExtensionContext): void {
  context.subscriptions.push(
    vscode.commands.registerCommand(OPEN_DASHBOARD_COMMAND, async () => {
      const resolved = resolveExtensionScanOptions({
        remoteName: vscode.env.remoteName,
        globalStorageUri: context.globalStorageUri,
        home: resolveHomeDirectory(),
      });
      if (!resolved.ok) {
        void vscode.window.showInformationMessage(
          `${OPEN_DASHBOARD_TITLE}: ${resolved.message}`,
        );
        return;
      }
      try {
        const session = await startDashboardSession({
          uiDir: join(context.extensionPath, "dist-ui"),
          root: resolved.options.root,
          copilotHome: resolved.options.copilotHome,
          log: createStructuralLog((line) => console.log(line)),
        });
        const { panel, created } = revealOrCreatePanel(activePanel, () =>
          createDashboardPanel({
            session,
            nonce: randomBytes(NONCE_BYTES).toString("base64"),
          }),
        );
        if (created) {
          activePanel = panel;
          panel.onDidDispose(() => {
            if (activePanel === panel) activePanel = undefined;
          });
        }
      } catch {
        void vscode.window.showErrorMessage(
          `${OPEN_DASHBOARD_TITLE}: could not start the local dashboard server.`,
        );
      }
    }),
  );
}

function resolveHomeDirectory(): string {
  try {
    return homedir();
  } catch {
    return "";
  }
}

export function deactivate(): void {
  // The panel owns the session lifecycle; nothing global to release here.
}
