/**
 * Display formatting helpers (pure, DOM-free, locale-stable for tests).
 *
 * Every helper tolerates `null`/`undefined`/`NaN` and returns an em dash rather
 * than "NaN" or "0" for absent data, so empty sessions render cleanly.
 */

const NUMBER_FORMAT = new Intl.NumberFormat("en-US");

const DATE_TIME_FORMAT = new Intl.DateTimeFormat("en-US", {
  dateStyle: "medium",
  timeStyle: "short",
});

const EM_DASH = "—";

/** Locale-grouped integer token count ("1,234,567"), or an em dash. */
export function formatTokens(value: number | null | undefined): string {
  if (value === null || value === undefined || !Number.isFinite(value)) return EM_DASH;
  return NUMBER_FORMAT.format(Math.round(value));
}

/** Locale-grouped integer count; absent values fall back to 0. */
export function formatCount(value: number | null | undefined): string {
  if (value === null || value === undefined || !Number.isFinite(value)) return "0";
  return NUMBER_FORMAT.format(Math.round(value));
}

/**
 * Compact, locale-independent tick label for narrow chart axes ("950", "12k",
 * "120k", "1.2M"). Owner smoke fix (plan 022): the y-axes cannot fit grouped
 * 5-6 digit values, so ticks shorten while tooltips and aria summaries keep the
 * exact `formatTokens` strings.
 *
 * Pinned: plain rounded integer below 1 000; thousands/millions carry at most
 * one decimal with a trailing ".0" trimmed; 999 950k promotes to "1M" rather
 * than reading "1000k". Absent/non-finite values render an em dash like the
 * other formatters.
 */
export function formatAxisTokens(value: number | null | undefined): string {
  if (value === null || value === undefined || !Number.isFinite(value)) return EM_DASH;
  const sign = value < 0 ? "-" : "";
  const whole = Math.round(Math.abs(value));
  if (whole < 1000) return `${sign}${whole}`;
  const thousands = Math.round(whole / 100) / 10;
  if (thousands < 1000) return `${sign}${trimTrailingZero(thousands)}k`;
  const millions = Math.round(whole / 100_000) / 10;
  return `${sign}${trimTrailingZero(millions)}M`;
}

function trimTrailingZero(value: number): string {
  return Number.isInteger(value) ? String(value) : value.toFixed(1);
}

const AVERAGE_NUMBER_FORMAT = new Intl.NumberFormat("en-US", {
  minimumFractionDigits: 1,
  maximumFractionDigits: 1,
});

/**
 * One-decimal average token count ("0.4", "1,234.6"); card 003 F8.
 *
 * Pinned: a genuinely integral average keeps the repo's clean integer style
 * ("100", not "100.0"); every other finite value rounds to exactly one decimal.
 * Absent/non-finite values render an em dash like the other formatters.
 */
export function formatAverageTokens(value: number | null | undefined): string {
  if (value === null || value === undefined || !Number.isFinite(value)) return EM_DASH;
  if (Number.isInteger(value)) return NUMBER_FORMAT.format(value);
  return AVERAGE_NUMBER_FORMAT.format(value);
}

/**
 * Humanise a millisecond duration: `812ms`, `1.4s`, `1m 5s`, `2h 3m`.
 * A request with no elapsed timing renders an em dash.
 */
export function formatDuration(ms: number | null | undefined): string {
  if (ms === null || ms === undefined || !Number.isFinite(ms) || ms < 0) return EM_DASH;
  if (ms < 1000) return `${Math.round(ms)}ms`;
  if (ms < 60_000) return `${(ms / 1000).toFixed(1)}s`;

  const totalSeconds = Math.round(ms / 1000);
  const hours = Math.floor(totalSeconds / 3600);
  const minutes = Math.floor((totalSeconds % 3600) / 60);
  const seconds = totalSeconds % 60;

  if (hours > 0) return `${hours}h ${minutes}m`;
  return seconds === 0 ? `${minutes}m` : `${minutes}m ${seconds}s`;
}

/** Local-time timestamp, or an em dash when the storage record carried none. */
export function formatTimestamp(ms: number | null | undefined): string {
  if (ms === null || ms === undefined || !Number.isFinite(ms)) return EM_DASH;
  const date = new Date(ms);
  return Number.isNaN(date.getTime()) ? EM_DASH : DATE_TIME_FORMAT.format(date);
}

/** ISO string for a `<time dateTime>` attribute, or `undefined`. */
export function timestampIso(ms: number | null | undefined): string | undefined {
  if (ms === null || ms === undefined || !Number.isFinite(ms)) return undefined;
  const date = new Date(ms);
  return Number.isNaN(date.getTime()) ? undefined : date.toISOString();
}

/** Drop a provider prefix for compact chart labels ("copilot/gpt-4o" → "gpt-4o"). */
export function shortModel(modelId: string): string {
  const trimmed = modelId.trim();
  if (trimmed.length === 0) return "unknown";
  const separator = trimmed.lastIndexOf("/");
  return separator === -1 ? trimmed : trimmed.slice(separator + 1) || trimmed;
}

/** Vote badge label; `null`/`0` means no vote was cast. */
export function formatVote(vote: number | null | undefined): "Up" | "Down" | "No vote" {
  if (vote === null || vote === undefined || !Number.isFinite(vote) || vote === 0) return "No vote";
  return vote > 0 ? "Up" : "Down";
}

/** Shortest stable structural message for an unknown thrown value (DR-2: no content). */
export function errorMessage(error: unknown): string {
  if (error instanceof Error && error.message.trim().length > 0) return error.message;
  return "Request failed";
}
