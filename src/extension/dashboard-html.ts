/**
 * Pure webview shell renderer for the dashboard panel.
 *
 * The shell carries no script: it is a single `<iframe>` pointing at the
 * existing loopback server's one-time login URL. The meta CSP restricts
 * `frame-src` to the exact loopback origin handed in, allows styles only from
 * the webview's own CSP source plus the per-render nonce, and forbids scripts
 * entirely (`script-src 'none'`). No external URL is ever emitted.
 */

export interface DashboardHtmlOptions {
  /** `webview.cspSource` from the VS Code webview. */
  cspSource: string;
  /** Per-render nonce placed on the inline style tag and in `style-src`. */
  nonce: string;
  /** Exact loopback origin, e.g. `http://127.0.0.1:52741`. */
  origin: string;
  /** Server login URL (`origin + "/?token=..."`) loaded by the iframe. */
  loginUrl: string;
}

/** Webview panel options pinned by the panel contract tests. */
export const DASHBOARD_PANEL_OPTIONS = {
  enableScripts: true,
  enableCommandUris: false,
  retainContextWhenHidden: true,
} as const;

export function renderDashboardHtml({
  cspSource,
  nonce,
  origin,
  loginUrl,
}: DashboardHtmlOptions): string {
  if (!isLoopbackOrigin(origin)) {
    throw new Error("dashboard origin must be a loopback origin (DR-5)");
  }
  let parsedLoginUrl: URL;
  try {
    parsedLoginUrl = new URL(loginUrl);
  } catch {
    throw new Error("dashboard login URL must be an absolute URL");
  }
  if (parsedLoginUrl.origin !== origin) {
    throw new Error("dashboard login URL must match the loopback origin");
  }

  const escapedOrigin = escapeAttribute(origin);
  const escapedCspSource = escapeAttribute(cspSource);
  const escapedNonce = escapeAttribute(nonce);
  const escapedLoginUrl = escapeAttribute(loginUrl);
  const csp = [
    "default-src 'none'",
    `frame-src ${escapedOrigin}`,
    `style-src ${escapedCspSource} 'nonce-${escapedNonce}'`,
    "script-src 'none'",
  ].join("; ");

  return [
    "<!doctype html>",
    '<html lang="en">',
    "<head>",
    '<meta charset="utf-8">',
    `<meta http-equiv="Content-Security-Policy" content="${csp};">`,
    `<style nonce="${escapedNonce}">`,
    "html, body { margin: 0; padding: 0; width: 100%; height: 100%; overflow: hidden; }",
    "iframe { display: block; border: 0; width: 100%; height: 100%; }",
    "</style>",
    "</head>",
    "<body>",
    `<iframe src="${escapedLoginUrl}" title="Copilot Observability dashboard"></iframe>`,
    "</body>",
    "</html>",
    "",
  ].join("\n");
}

function isLoopbackOrigin(origin: string): boolean {
  let parsed: URL;
  try {
    parsed = new URL(origin);
  } catch {
    return false;
  }
  if (parsed.protocol !== "http:" || parsed.origin !== origin) return false;
  return parsed.hostname === "127.0.0.1" || parsed.hostname === "[::1]";
}

function escapeAttribute(value: string): string {
  return value
    .replace(/&/g, "&amp;")
    .replace(/"/g, "&quot;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;");
}
