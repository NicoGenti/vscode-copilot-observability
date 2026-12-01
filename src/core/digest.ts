/**
 * Deterministic, size-capped Markdown digest of one already-redacted session.
 *
 * Purity contract (DR-3/DR-11 spirit):
 * - the input is the outbound `RedactedSession`/`RedactedRequest` shape, so no
 *   raw title, location, username or storage string is reachable from here;
 * - the function never reads the clock, never performs I/O and never consults
 *   `generatedAt`, so equal input renders byte-identical output;
 * - `RedactedRequest.content` exists since card 009 Phase 3 (the display
 *   amendment), but this module never reads it: only the numeric/structural
 *   fields are rendered, so prompt, response or reasoning text cannot enter the
 *   digest by construction. The content policy for any future digest is
 *   explicitly DEFERRED (docs/content-display-policy.md § 4); it stays
 *   content-free. The session title is deliberately not rendered either: the
 *   digest is evidence, not a transcript.
 *
 * The review prompt prepends fixed instructions only; it embeds no chat content
 * and no external URL (DR-4).
 */

import { orderRequestsForTrajectory } from "./charts.ts";
import { computeSessionMetrics } from "./metrics.ts";
import type {
  CoreDiagnostic,
  ModelUsage,
  RedactedRequest,
  RedactedSession,
} from "./types.ts";

/** Hard upper bound on the rendered digest length, in characters. */
export const DIGEST_MAX_CHARS = 16_000;

/** Trajectory rows kept before the truncation marker. */
export const DIGEST_MAX_REQUESTS = 50;
/** Diagnostic rows kept before the truncation marker. */
export const DIGEST_MAX_DIAGNOSTICS = 25;
/** Model-usage rows kept before the truncation marker. */
export const DIGEST_MAX_MODELS = 20;

const FOOTER =
  "Generated locally from session metrics; no prompt or response text is included.";

/**
 * Same structural vocabulary guard as `redact.ts` (`DIAGNOSTIC_MESSAGE_PATTERN`,
 * kept local so digest never imports the redaction gate). A diagnostic message
 * that does not match is omitted instead of rendered: adapter messages are
 * structural by contract, but the digest applies defence in depth (DR-2).
 */
const STRUCTURAL_DIAGNOSTIC_MESSAGE = /^[A-Za-z0-9 .:/_-]+$/;

/**
 * Fixed review instructions prepended to a digest. Static text only: no chat
 * content, no user data and no external URL. Kept as one canonical source so
 * the HTTP endpoint and any copy action cannot drift.
 */
export const REVIEW_PROMPT_INSTRUCTIONS = [
  "You are reviewing one VS Code Copilot chat session from its local observability digest.",
  "Assess efficiency, context management and data quality only from the supplied numbers;",
  "do not invent facts and do not claim what the user asked or what the model answered.",
  "Analyze:",
  "1. Outcome limits: the digest carries no prompt or response text, so state that outcome",
  "   evidence is unavailable instead of guessing.",
  "2. Efficiency: request count, elapsed time, and the shape of the wait tail.",
  "3. Context management: prompt-token growth across the request trajectory.",
  "4. Model usage: concentration on one model or switching between models.",
  "5. Data quality: diagnostics, missing usage, and unapplied op-log patches.",
  "6. Recommendations: at most five concrete, actionable improvements for the next session.",
  "   Separate facts from hypotheses.",
  "Return this structure:",
  "- Verdict: healthy / watch / needs attention",
  "- Key findings",
  "- Inefficiencies",
  "- Context observations",
  "- Data-quality caveats",
  "- Recommended next-session changes",
  "- Open questions",
  "Be concise and evidence-based. Refer to request numbers and model ids where possible.",
  "SESSION DIGEST:",
].join("\n");

/**
 * Assembles the review prompt: fixed instructions followed by the digest. The
 * digest title immediately follows the template's closing `SESSION DIGEST:`
 * line. No options: the digest is always built from redacted data.
 */
export function buildReviewPrompt(digest: string): string {
  return `${REVIEW_PROMPT_INSTRUCTIONS}\n${digest}`;
}

/**
 * Renders the digest for one session. See the module comment for the purity and
 * no-bodies guarantees; every ordering, limit and marker below is fixed so two
 * calls with equal input produce equal output.
 */
export function buildSessionDigest(
  session: RedactedSession,
  requests: readonly RedactedRequest[],
): string {
  const own = requests.filter((request) => request.sessionId === session.id);
  const metrics = computeSessionMetrics(session, own);
  const ordered = orderRequestsForTrajectory(own);
  const lines: string[] = [];

  lines.push("# Session digest", "");
  lines.push(`- Session: \`${inlineCode(session.id)}\``);
  lines.push(`- Project: ${formatPath(session.projectPath)}`);
  lines.push(`- Parent: ${formatId(session.parentId)}`);
  lines.push(`- Children: ${formatChildren(session.childIds)}`);
  lines.push(`- Created: ${formatTimestamp(session.createdAt)}`);
  lines.push(`- Last activity: ${formatTimestamp(session.lastActivityAt)}`);
  lines.push(`- Diagnostics: ${session.diagnostics.length}`);
  lines.push("");

  lines.push("## Totals", "");
  lines.push(`- Requests: ${metrics.requestCount}`);
  lines.push(`- Tokens: ${formatNumber(metrics.tokenTotal)}`);
  lines.push(
    `- Elapsed: ${formatDuration(sumFinite(ordered.map((request) => request.timing.totalElapsedMs)))} total, ${formatMs(metrics.timing.totalElapsed.medianMs)} median`,
  );
  lines.push(
    `- Wait: ${formatDuration(sumFinite(ordered.map((request) => request.waitMs)))} total, ${formatMs(metrics.timing.waitMs.medianMs)} median`,
  );
  lines.push(`- Models: ${metrics.modelIds.length === 0 ? "—" : metrics.modelIds.join(", ")}`);
  lines.push("");

  lines.push("## Timing", "");
  lines.push(
    `- Elapsed samples: ${metrics.timing.totalElapsed.count}; median ${formatMs(metrics.timing.totalElapsed.medianMs)}; p90 ${formatMs(metrics.timing.totalElapsed.p90Ms)}`,
  );
  lines.push(
    `- Wait samples: ${metrics.timing.waitMs.count}; median ${formatMs(metrics.timing.waitMs.medianMs)}; p90 ${formatMs(metrics.timing.waitMs.p90Ms)}`,
  );
  lines.push("");

  lines.push("## Model usage", "");
  if (metrics.models.length === 0) {
    lines.push("None recorded.");
  } else {
    const shown = metrics.models.slice(0, DIGEST_MAX_MODELS);
    lines.push(
      ...table(
        [
          "Model",
          "Requests",
          "With usage",
          "Prompt",
          "Output",
          "Total",
          "Cached",
          "Reasoning",
          "Median elapsed (ms)",
          "p90 elapsed (ms)",
          "Median wait (ms)",
          "p90 wait (ms)",
        ],
        shown.map(modelRow),
      ),
    );
    if (metrics.models.length > shown.length) {
      lines.push(
        `[truncated: ${metrics.models.length - shown.length} of ${metrics.models.length} models omitted]`,
      );
    }
  }
  lines.push("");

  lines.push("## Request trajectory", "");
  if (ordered.length === 0) {
    lines.push("None recorded.");
  } else {
    const shown = ordered.slice(0, DIGEST_MAX_REQUESTS);
    lines.push(
      ...table(
        ["#", "Model", "Elapsed (ms)", "Wait (ms)", "Tokens"],
        shown.map((request, index) => [
          String(index + 1),
          request.modelId,
          formatMs(request.timing.totalElapsedMs),
          formatMs(request.waitMs),
          requestTokenLabel(request),
        ]),
      ),
    );
    if (ordered.length > shown.length) {
      lines.push(
        `[truncated: ${ordered.length - shown.length} of ${ordered.length} requests omitted]`,
      );
    }
  }
  lines.push("");

  lines.push("## Diagnostics", "");
  if (session.diagnostics.length === 0) {
    lines.push("None recorded.");
  } else {
    const orderedDiagnostics = [...session.diagnostics].sort(compareDiagnostics);
    const shown = orderedDiagnostics.slice(0, DIGEST_MAX_DIAGNOSTICS);
    lines.push(...shown.map(diagnosticLine));
    if (orderedDiagnostics.length > shown.length) {
      lines.push(
        `[truncated: ${orderedDiagnostics.length - shown.length} of ${orderedDiagnostics.length} diagnostics omitted]`,
      );
    }
  }
  lines.push("");

  lines.push(FOOTER);
  return applyHardLimit(lines.join("\n"));
}

function modelRow(model: ModelUsage): string[] {
  return [
    model.modelId,
    String(model.requestCount),
    String(model.requestsWithUsage),
    formatTokenTotal(model.tokenUsage, "promptTokens"),
    formatTokenTotal(model.tokenUsage, "outputTokens"),
    formatTokenTotal(model.tokenUsage, "totalTokens"),
    formatTokenTotal(model.tokenUsage, "cachedTokens"),
    formatTokenTotal(model.tokenUsage, "reasoningTokens"),
    formatMs(model.timing.totalElapsed.medianMs),
    formatMs(model.timing.totalElapsed.p90Ms),
    formatMs(model.timing.waitMs.medianMs),
    formatMs(model.timing.waitMs.p90Ms),
  ];
}

function diagnosticLine(diagnostic: CoreDiagnostic): string {
  const location =
    diagnostic.line === undefined
      ? `\`${inlineCode(diagnostic.file)}\``
      : `\`${inlineCode(diagnostic.file)}:${diagnostic.line}\``;
  const message = STRUCTURAL_DIAGNOSTIC_MESSAGE.test(diagnostic.message)
    ? ` — ${inlineCode(diagnostic.message)}`
    : "";
  return `- \`${inlineCode(diagnostic.code)}\` — ${location}${message}`;
}

function compareDiagnostics(left: CoreDiagnostic, right: CoreDiagnostic): number {
  return (
    compareText(left.code, right.code) ||
    compareText(left.file, right.file) ||
    compareNumber(left.line ?? -1, right.line ?? -1) ||
    compareText(left.message, right.message)
  );
}

function requestTokenLabel(request: RedactedRequest): string {
  const usage = request.usage;
  if (usage === null) return "—";
  if (usage.totalTokens !== null) return String(usage.totalTokens);
  if (usage.promptTokens === null && usage.outputTokens === null) return "—";
  return String((usage.promptTokens ?? 0) + (usage.outputTokens ?? 0));
}

function formatTokenTotal(
  usage: ModelUsage["tokenUsage"],
  key: keyof NonNullable<ModelUsage["tokenUsage"]>,
): string {
  return usage === null ? "—" : String(usage[key]);
}

function formatNumber(value: number | null): string {
  return value === null ? "—" : String(value);
}

function formatMs(value: number | null): string {
  return value === null ? "—" : String(value);
}

function formatDuration(value: number | null): string {
  return value === null ? "—" : `${value} ms`;
}

function formatTimestamp(value: number | null): string {
  if (value === null) return "—";
  const date = new Date(value);
  return Number.isNaN(date.getTime()) ? "—" : date.toISOString();
}

function formatPath(value: string | null): string {
  if (value === null || value.length === 0) return "—";
  return `\`${inlineCode(value)}\``;
}

function formatId(value: string | null): string {
  if (value === null || value.length === 0) return "—";
  return `\`${inlineCode(value)}\``;
}

function formatChildren(values: readonly string[]): string {
  if (values.length === 0) return "—";
  return `${values.length} (${values.map((value) => `\`${inlineCode(value)}\``).join(", ")})`;
}

function sumFinite(values: readonly (number | null)[]): number | null {
  let total = 0;
  let seen = false;
  for (const value of values) {
    if (typeof value !== "number" || !Number.isFinite(value)) continue;
    total += value;
    seen = true;
  }
  return seen ? total : null;
}

function table(headers: readonly string[], rows: readonly (readonly string[])[]): string[] {
  const head = `| ${headers.map(cell).join(" | ")} |`;
  const divider = `| ${headers.map(() => "---").join(" | ")} |`;
  return [head, divider, ...rows.map((row) => `| ${row.map(cell).join(" | ")} |`)];
}

function cell(value: string): string {
  return inlineCode(value).replace(/\|/g, "\\|");
}

/** Keep code spans on one line and neutralise Markdown delimiters. */
function inlineCode(value: string): string {
  return value.replace(/`/g, "'").replace(/\r?\n/g, " ");
}

function compareText(left: string, right: string): number {
  return left < right ? -1 : left > right ? 1 : 0;
}

function compareNumber(left: number, right: number): number {
  return left === right ? 0 : left < right ? -1 : 1;
}

/** Final deterministic cut on a line boundary, keeping the footer intact. */
function applyHardLimit(rendered: string): string {
  if (rendered.length <= DIGEST_MAX_CHARS) return rendered;

  const footer = `\n${FOOTER}`;
  const body = rendered.endsWith(footer)
    ? rendered.slice(0, rendered.length - footer.length)
    : rendered;
  const lines = body.split("\n");
  const build = (count: number): string => {
    const kept = lines.slice(0, count).join("\n");
    const omitted = body.length - kept.length;
    return `${kept}\n[digest truncated: ${omitted} chars omitted]${footer}`;
  };

  let low = 0;
  let high = lines.length;
  while (low < high) {
    const mid = Math.ceil((low + high) / 2);
    if (build(mid).length <= DIGEST_MAX_CHARS) low = mid;
    else high = mid - 1;
  }

  const result = build(low);
  return result.length <= DIGEST_MAX_CHARS
    ? result
    : result.slice(0, DIGEST_MAX_CHARS);
}
