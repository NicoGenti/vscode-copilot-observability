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
export { computeMetrics, computeSessionMetrics } from "./metrics.ts";
export {
  buildViewData,
  configureRedaction,
  getRedactionRunSecret,
  redactRequest,
  redactSession,
  redactText,
  sanitizeExportPayload,
} from "./redact.ts";
export type { RedactKind } from "./redact.ts";
export { exportHtml, exportJson, exportMarkdown } from "./export.ts";
