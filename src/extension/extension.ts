import { randomBytes } from "node:crypto";
import { join } from "node:path";
import * as vscode from "vscode";
import { OPEN_DASHBOARD_COMMAND, OPEN_DASHBOARD_TITLE } from "./commands.ts";
import { createDashboardPanel } from "./dashboard-panel.ts";
import { createStructuralLog, startDashboardSession } from "./dashboard-session.ts";

const NONCE_BYTES = 16;

/**
 * Extension entry point (bundled to `extension/dist/extension.cjs`).
 *
 * The command starts (or reuses) the existing loopback dashboard server with
 * the bundled `dist-ui` directory and opens the webview panel hosting it. Only
 * the structural startup line reaches the log sink (no token, no profile path).
 */
export function activate(context: vscode.ExtensionContext): void {
  context.subscriptions.push(
    vscode.commands.registerCommand(OPEN_DASHBOARD_COMMAND, async () => {
      try {
        const session = await startDashboardSession({
          uiDir: join(context.extensionPath, "dist-ui"),
          log: createStructuralLog((line) => console.log(line)),
        });
        createDashboardPanel({
          session,
          nonce: randomBytes(NONCE_BYTES).toString("base64"),
        });
      } catch {
        void vscode.window.showErrorMessage(
          `${OPEN_DASHBOARD_TITLE}: could not start the local dashboard server.`,
        );
      }
    }),
  );
}

export function deactivate(): void {
  // The panel owns the session lifecycle; nothing global to release here.
}
