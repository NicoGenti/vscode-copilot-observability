import * as vscode from "vscode";
import { OPEN_DASHBOARD_COMMAND, OPEN_DASHBOARD_TITLE } from "./commands.ts";

/**
 * Extension entry point (bundled to `extension/dist/extension.cjs`).
 *
 * Phase 1 only registers the contributed command. The dashboard webview and
 * the loopback server session are wired in Phase 2; until then the handler
 * reports the structural state without touching storage or the network.
 */
export function activate(context: vscode.ExtensionContext): void {
  context.subscriptions.push(
    vscode.commands.registerCommand(OPEN_DASHBOARD_COMMAND, () => {
      void vscode.window.showInformationMessage(
        `${OPEN_DASHBOARD_TITLE}: dashboard view is not wired yet.`,
      );
    }),
  );
}

export function deactivate(): void {
  // Nothing to release in Phase 1; the dashboard session lands in Phase 2.
}
