/**
 * Synchronous exporters for already-redacted view data.
 *
 * Each exporter calls `sanitizeExportPayload` from `redact.ts` again before
 * emitting anything (DR-3 defence in depth). Outputs are pure strings: no
 * filesystem access, no network references, no external assets (DR-4).
 */

import { sanitizeExportPayload } from "./redact.ts";
import type { ExportPayload, TokenTotals } from "./types.ts";

/** Versioned, stable-key-order JSON. */
export function exportJson(payload: ExportPayload): string {
  const safe = sanitizeExportPayload(payload);
  const ordered = {
    formatVersion: safe.formatVersion,
    generatedAt: safe.generatedAt,
    sessions: safe.sessions,
    requests: safe.requests,
    metrics: safe.metrics,
    scanDiagnostics: safe.scanDiagnostics,
  };
  return `${JSON.stringify(ordered, null, 2)}\n`;
}

/** Human-readable Markdown report with per-metric sections and tables. */
export function exportMarkdown(payload: ExportPayload): string {
  const safe = sanitizeExportPayload(payload);
  const metrics = safe.metrics;
  const sessionLabels = new Map(safe.sessions.map((session) => [session.id, session.title]));

  const lines: string[] = [
    "# VS Code Copilot usage report",
    "",
    // Register note 17: generatedAt is raw here but escaped in exportHtml — safe
    // only because routes never supply it and resolveGeneratedAt emits fixed ISO.
    `Generated at: ${safe.generatedAt}`,
    "",
    "## Summary",
    "",
    table(
      ["Metric", "Value"],
      [
        ["Sessions", String(metrics.totals.sessions)],
        ["Requests", String(metrics.totals.requests)],
        ["Active days (UTC)", String(metrics.totals.activeDays)],
      ],
      true,
    ),
    "",
    "## Models",
    "",
    table(
      [
        "Model",
        "Requests",
        "With usage",
        "Prompt tokens",
        "Output tokens",
        "Total tokens",
        "Cached tokens",
        "Reasoning tokens",
        "Median elapsed (ms)",
        "p90 elapsed (ms)",
        "Median wait (ms)",
        "p90 wait (ms)",
      ],
      metrics.models.map((model) => [
        model.modelId,
        String(model.requestCount),
        String(model.requestsWithUsage),
        formatToken(model.tokenUsage, "promptTokens"),
        formatToken(model.tokenUsage, "outputTokens"),
        formatToken(model.tokenUsage, "totalTokens"),
        formatToken(model.tokenUsage, "cachedTokens"),
        formatToken(model.tokenUsage, "reasoningTokens"),
        formatMs(model.timing.totalElapsed.medianMs),
        formatMs(model.timing.totalElapsed.p90Ms),
        formatMs(model.timing.waitMs.medianMs),
        formatMs(model.timing.waitMs.p90Ms),
      ]),
      true,
    ),
    "",
    "## Daily activity",
    "",
    table(
      ["Date (UTC)", "Requests"],
      metrics.daily.map((day) => [day.date, String(day.requests)]),
      true,
    ),
    "",
    "## Timing",
    "",
    table(
      ["Scope", "Samples", "Median elapsed (ms)", "p90 elapsed (ms)", "Median wait (ms)", "p90 wait (ms)"],
      [
        [
          "All requests",
          String(metrics.timing.totalElapsed.count),
          formatMs(metrics.timing.totalElapsed.medianMs),
          formatMs(metrics.timing.totalElapsed.p90Ms),
          formatMs(metrics.timing.waitMs.medianMs),
          formatMs(metrics.timing.waitMs.p90Ms),
        ],
      ],
      true,
    ),
    "",
    "## Sessions",
    "",
    table(
      [
        "Session",
        "Title",
        "Project",
        "Workspace",
        "Requests",
        "Models",
        "Tokens",
        "Parent",
        "Children",
        "Last activity",
      ],
      safe.sessions.map((session) => [
        session.id,
        session.title,
        formatOptional(session.projectPath),
        session.workspaceHash,
        String(session.requestCount),
        formatList(session.modelIds),
        formatNumberValue(session.tokenTotal),
        formatOptional(session.parentId),
        formatList(session.childIds),
        formatTimestamp(session.lastActivityAt),
      ]),
      false,
    ),
    "",
    "## Top sessions",
    "",
    table(
      ["Session", "Title", "Requests"],
      metrics.topSessions.map((top) => [
        top.sessionId,
        sessionLabels.get(top.sessionId) ?? "untitled",
        String(top.requestCount),
      ]),
      true,
    ),
    "",
    "## Scan diagnostics",
    "",
    table(
      ["Code", "Count", "File (masked)"],
      safe.scanDiagnostics.map((summary) => [
        summary.code,
        String(summary.count),
        summary.file,
      ]),
      true,
    ),
    "",
    "_Generated locally; no network access was used._",
    "",
  ];

  return lines.join("\n");
}

/** Self-contained HTML: inline CSS, no scripts, no external URLs (DR-4). */
export function exportHtml(payload: ExportPayload): string {
  const safe = sanitizeExportPayload(payload);
  const metrics = safe.metrics;
  const sessionLabels = new Map(safe.sessions.map((session) => [session.id, session.title]));

  const summary = htmlTable(
    ["Metric", "Value"],
    [
      ["Sessions", String(metrics.totals.sessions)],
      ["Requests", String(metrics.totals.requests)],
      ["Active days (UTC)", String(metrics.totals.activeDays)],
    ],
  );

  const models = htmlTable(
    ["Model", "Requests", "With usage", "Prompt", "Output", "Total", "Cached", "Reasoning", "Median ms", "p90 ms"],
    metrics.models.map((model) => [
      model.modelId,
      String(model.requestCount),
      String(model.requestsWithUsage),
      formatToken(model.tokenUsage, "promptTokens"),
      formatToken(model.tokenUsage, "outputTokens"),
      formatToken(model.tokenUsage, "totalTokens"),
      formatToken(model.tokenUsage, "cachedTokens"),
      formatToken(model.tokenUsage, "reasoningTokens"),
      formatMs(model.timing.totalElapsed.medianMs),
      formatMs(model.timing.totalElapsed.p90Ms),
    ]),
  );

  const daily = htmlTable(
    ["Date (UTC)", "Requests"],
    metrics.daily.map((day) => [day.date, String(day.requests)]),
  );

  const timing = htmlTable(
    ["Scope", "Samples", "Median elapsed ms", "p90 elapsed ms", "Median wait ms", "p90 wait ms"],
    [
      [
        "All requests",
        String(metrics.timing.totalElapsed.count),
        formatMs(metrics.timing.totalElapsed.medianMs),
        formatMs(metrics.timing.totalElapsed.p90Ms),
        formatMs(metrics.timing.waitMs.medianMs),
        formatMs(metrics.timing.waitMs.p90Ms),
      ],
    ],
  );

  const sessions = htmlTable(
    [
      "Session",
      "Title",
      "Project",
      "Workspace",
      "Requests",
      "Models",
      "Tokens",
      "Parent",
      "Children",
      "Last activity",
    ],
    safe.sessions.map((session) => [
      session.id,
      session.title,
      formatOptional(session.projectPath),
      session.workspaceHash,
      String(session.requestCount),
      formatList(session.modelIds),
      formatNumberValue(session.tokenTotal),
      formatOptional(session.parentId),
      formatList(session.childIds),
      formatTimestamp(session.lastActivityAt),
    ]),
  );

  const topSessions = htmlTable(
    ["Session", "Title", "Requests"],
    metrics.topSessions.map((top) => [
      top.sessionId,
      sessionLabels.get(top.sessionId) ?? "untitled",
      String(top.requestCount),
    ]),
  );

  const scanDiagnostics = htmlTable(
    ["Code", "Count", "File (masked)"],
    safe.scanDiagnostics.map((summary) => [
      summary.code,
      String(summary.count),
      summary.file,
    ]),
  );

  return [
    "<!doctype html>",
    '<html lang="en">',
    "<head>",
    '<meta charset="utf-8">',
    '<meta name="viewport" content="width=device-width, initial-scale=1">',
    '<meta name="color-scheme" content="dark">',
    "<title>VS Code Copilot usage report</title>",
    "<style>",
    STYLES,
    "</style>",
    "</head>",
    "<body>",
    "<main>",
    "<h1>VS Code Copilot usage report</h1>",
    `<p class="meta">Generated at: ${escapeHtml(safe.generatedAt)}</p>`,
    section("Summary", summary),
    section("Models", models),
    section("Daily activity", daily),
    section("Timing", timing),
    section("Sessions", sessions),
    section("Top sessions", topSessions),
    section("Scan diagnostics", scanDiagnostics),
    '<p class="meta">Generated locally; no network access was used.</p>',
    "</main>",
    "</body>",
    "</html>",
    "",
  ].join("\n");
}

const STYLES = [
  ":root { color-scheme: dark; --bg: #0f1115; --panel: #171a21; --text: #e8eaf0; --muted: #9aa3b2; --line: #2a3040; --accent: #7aa2f7; }",
  "* { box-sizing: border-box; }",
  "body { margin: 0; padding: 32px; background: var(--bg); color: var(--text); font-family: system-ui, -apple-system, 'Segoe UI', sans-serif; line-height: 1.5; }",
  "main { max-width: 1200px; margin: 0 auto; }",
  "h1, h2 { line-height: 1.2; margin: 0 0 12px; }",
  "h1 { font-size: 1.6rem; }",
  "h2 { font-size: 1.15rem; color: var(--accent); }",
  ".meta { color: var(--muted); margin: 0 0 24px; }",
  "section { background: var(--panel); border: 1px solid var(--line); border-radius: 10px; padding: 20px; margin: 0 0 20px; overflow-x: auto; }",
  "table { width: 100%; border-collapse: collapse; font-size: 0.9rem; }",
  "th, td { text-align: left; padding: 8px 10px; border-bottom: 1px solid var(--line); vertical-align: top; }",
  "th { color: var(--muted); font-weight: 600; white-space: nowrap; }",
  "tr:last-child td { border-bottom: 0; }",
  "td { font-variant-numeric: tabular-nums; }",
].join("\n");

function section(heading: string, body: string): string {
  return `<section><h2>${escapeHtml(heading)}</h2>${body}</section>`;
}

function htmlTable(
  headers: readonly string[],
  rows: readonly (readonly string[])[],
): string {
  const head = headers.map((header) => `<th scope="col">${escapeHtml(header)}</th>`).join("");
  const body =
    rows.length === 0
      ? '<tr><td colspan="' + String(headers.length) + '">No data</td></tr>'
      : rows
          .map(
            (row) =>
              `<tr>${row.map((cell) => `<td>${escapeHtml(cell)}</td>`).join("")}</tr>`,
          )
          .join("");
  return `<table><thead><tr>${head}</tr></thead><tbody>${body}</tbody></table>`;
}

function table(
  headers: readonly string[],
  rows: readonly (readonly string[])[],
  numeric: boolean,
): string {
  const divider = headers.map(() => (numeric ? "---:" : "---"));
  const lines = [
    `| ${headers.map(markdownInline).join(" | ")} |`,
    `| ${divider.join(" | ")} |`,
  ];
  for (const row of rows) {
    lines.push(`| ${row.map(markdownInline).join(" | ")} |`);
  }
  return lines.join("\n");
}

/**
 * Escape one persisted label that is emitted OUTSIDE a fence or a code block
 * (tool name, entry kind, session title, model id, request id, table cell).
 * Stored values are untrusted: a label like `x](https://evil)`, `*emph*` or
 * ```code``` must render as text, never as a link, emphasis or code span.
 * Newlines collapse so a label stays on one line.
 */
export function markdownInline(value: string): string {
  return value
    .replace(/\\/g, "\\\\")
    .replace(/`/g, "\\`")
    .replace(/\*/g, "\\*")
    .replace(/_/g, "\\_")
    .replace(/\[/g, "\\[")
    .replace(/\]/g, "\\]")
    .replace(/</g, "\\<")
    .replace(/>/g, "\\>")
    .replace(/\|/g, "\\|")
    .replace(/\r?\n/g, " ");
}

function formatToken(totals: TokenTotals | null, key: keyof TokenTotals): string {
  return totals === null ? "n/a" : String(totals[key]);
}

/** `null` means the counter was not recorded: render an em dash, not `0`. */
function formatNumberValue(value: number | null): string {
  return value === null ? "—" : String(value);
}

function formatOptional(value: string | null): string {
  return value === null || value.length === 0 ? "—" : value;
}

function formatList(values: readonly string[]): string {
  return values.length === 0 ? "—" : values.join(", ");
}

function formatMs(value: number | null): string {
  return value === null ? "n/a" : String(value);
}

function formatTimestamp(value: number | null): string {
  if (value === null) return "n/a";
  const date = new Date(value);
  return Number.isNaN(date.getTime()) ? "n/a" : date.toISOString();
}

/**
 * Inert-text escaping shared by the core report and the content sections
 * (`export-content.ts`). Exported so there is exactly one escaping posture.
 */
export function escapeHtml(value: string): string {
  return value
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;")
    .replace(/'/g, "&#39;");
}
