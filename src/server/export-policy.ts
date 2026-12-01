/**
 * Server-layer alias for the export content policy (card 009 Phase 6,
 * `docs/content-display-policy.md` § 4).
 *
 * The policy itself now lives in core (`src/core/export-content.ts`), so it is
 * composed from the SANITIZED payload and shares the content shapes with the
 * rest of the outbound contract (review P3-4). This module only keeps the
 * server-facing import path stable: no logic, no content-shape knowledge.
 */

export {
  CONTENT_EXPORT_MAX_CHARS,
  capExportContent,
  composeExportDocument,
  stripExportContent,
} from "../core/index.ts";
export type { ExportDocumentFormat } from "../core/index.ts";
