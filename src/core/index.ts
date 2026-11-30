/**
 * Core module barrel.
 *
 * Consumers (`src/server`) import from here only. Raw normalized data stays
 * internal; the outbound contract is `buildViewData()` -> `ExportPayload` plus
 * the three exporters.
 */

export * from "./types.ts";
export { normalizeScan } from "./normalize.ts";
export { runScan } from "./scan.ts";
export type { RunScanOptions } from "./scan.ts";
export type { MetricsSession } from "./metrics.ts";
export { computeMetrics, computeSessionMetrics, computeSessionTokenTotals } from "./metrics.ts";
export { NO_PROJECT_KEY, foldProjectPath, sessionProjectKey } from "./project.ts";
// Canonical origin-store keys/labels (card 004 Phase 1). They are defined once in
// the adapter (the tagging site) and re-exported here so the server and the web
// mirror consume a single source of truth.
export { STORE_KEYS, STORE_LABELS } from "../adapter/types.ts";
export type { StoreKey } from "../adapter/types.ts";
export {
  buildContextGrowthSeries,
  buildTokenDistributionSeries,
  orderRequestsForTrajectory,
} from "./charts.ts";
export type { ChartPoint } from "./charts.ts";
export {
  DIGEST_MAX_CHARS,
  REVIEW_PROMPT_INSTRUCTIONS,
  buildReviewPrompt,
  buildSessionDigest,
} from "./digest.ts";
export { evaluateRecommendations } from "./recommendations.ts";
export type { RecommendationKind, RecommendationRow } from "./recommendations.ts";
export {
  DEFAULT_GUARDRAILS,
  GUARDRAIL_WARN_RATIO,
  evaluateGuardrails,
} from "./guardrails.ts";
export type {
  GuardrailBudget,
  GuardrailRow,
  GuardrailState,
  GuardrailThresholds,
} from "./guardrails.ts";
export {
  buildViewData,
  configureRedaction,
  getRedactionRunSecret,
  redactRequest,
  redactSession,
  redactText,
  sanitizeExportPayload,
} from "./redact.ts";
export type { RedactKind, RedactionConfig } from "./redact.ts";
export { exportHtml, exportJson, exportMarkdown } from "./export.ts";
