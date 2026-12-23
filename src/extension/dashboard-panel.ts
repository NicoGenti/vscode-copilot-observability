import * as vscode from "vscode";
import { DASHBOARD_PANEL_OPTIONS, renderDashboardHtml } from "./dashboard-html.ts";
import type { DashboardSession } from "./dashboard-session.ts";

/**
 * Thin VS Code webview panel wrapper: creates the editor-area panel with the
 * pinned options, points its single iframe at the session's loopback login
 * URL, and closes the session exactly once when the panel is disposed.
 */

export const DASHBOARD_VIEW_TYPE = "vscode-copilot-observability.dashboard";
export const DASHBOARD_PANEL_TITLE = "Copilot Observability";

export interface CreateDashboardPanelOptions {
  session: DashboardSession;
  nonce: string;
}

export interface DashboardPanelHandle {
  reveal(viewColumn: vscode.ViewColumn): void;
}

/**
 * Single-panel rule: reveal the existing panel (in `ViewColumn.Active`) when
 * one is open, otherwise create one. The caller keeps the module-level
 * reference and clears it on dispose.
 */
export function revealOrCreatePanel<T extends DashboardPanelHandle>(
  existing: T | undefined,
  create: () => T,
): { panel: T; created: boolean } {
  if (existing !== undefined) {
    existing.reveal(vscode.ViewColumn.Active);
    return { panel: existing, created: false };
  }
  return { panel: create(), created: true };
}

export function createDashboardPanel({
  session,
  nonce,
}: CreateDashboardPanelOptions): vscode.WebviewPanel {
  const panel = vscode.window.createWebviewPanel(
    DASHBOARD_VIEW_TYPE,
    DASHBOARD_PANEL_TITLE,
    { viewColumn: vscode.ViewColumn.Active },
    DASHBOARD_PANEL_OPTIONS,
  );

  panel.webview.html = renderDashboardHtml({
    cspSource: panel.webview.cspSource,
    nonce,
    origin: new URL(session.url).origin,
    loginUrl: session.url,
  });

  let disposed = false;
  panel.onDidDispose(() => {
    if (disposed) return;
    disposed = true;
    void session.close();
  });

  return panel;
}
