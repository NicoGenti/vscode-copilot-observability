/**
 * THE single redaction module (DR-3).
 *
 * Flow inside core:
 *   adapter raw -> normalize (raw, branded `Redactable`) -> buildViewData()
 *   buildViewData() = redactSession/redactRequest + computeMetrics -> ExportPayload
 *
 * Nothing outside `src/core` ever sees a raw `Redactable`; the HTTP API and all
 * exporters consume only the already-redacted `ExportPayload`. Exporters call
 * `sanitizeExportPayload` again as defence in depth, so a payload that was
 * assembled by hand cannot leak a raw title, username or location.
 *
 * Placeholders are keyed: `kind <hmac8>` is an HMAC-SHA256 prefix over the
 * input, keyed by a per-run secret. Within one process run the same input
 * always yields the same token (determinism by secret, so labels stay stable
 * for the UI and tests); a different run secret yields different tokens, so a
 * placeholder cannot be reversed by walking a dictionary of likely titles off
 * a published export. Placeholders are also idempotent, so re-running
 * redaction over a redacted payload is safe.
 *
 * The run secret is generated at module load with `randomBytes` and may be
 * replaced once at startup via {@link configureRedaction}. It is never logged
 * and never leaves the process (DR-2).
 */

import { createHmac, randomBytes } from "node:crypto";

import { computeMetrics } from "./metrics.ts";
import {
  CORE_FORMAT_VERSION,
} from "./types.ts";
import type {
  BuildViewDataOptions,
  ExportPayload,
  NormalizedScan,
  RedactedRequest,
  RedactedSession,
  Redactable,
  Request,
  Session,
} from "./types.ts";

/** Placeholder families. */
export type RedactKind = "title" | "location" | "user" | "text";

const PLACEHOLDER_PATTERN = /^(?:title|location|user|text|untitled) [0-9a-f]{8}$/;

/** Bytes of the per-run HMAC key; 32 bytes = 256 bits of entropy. */
const RUN_SECRET_BYTES = 32;

/**
 * Per-run HMAC key. Generated once at module load so the module is safe to use
 * without any setup; `startServer` replaces it with the freshly minted session
 * token so redaction is keyed to a value that only exists for this run.
 */
let runSecret: string = randomBytes(RUN_SECRET_BYTES).toString("hex");

/**
 * Replace the redaction run secret. Called once at server startup with the
 * newly minted token (deliberate single-key reuse, inside the process only).
 * Tests call it to compare runs; an omitted/empty secret mints a fresh random
 * one, so reconfiguring never leaves the module without a key.
 */
export function configureRedaction(options: { runSecret?: string } = {}): void {
  const supplied = options.runSecret;
  runSecret =
    supplied !== undefined && supplied.length > 0
      ? supplied
      : randomBytes(RUN_SECRET_BYTES).toString("hex");
}

/**
 * Informational only: lets a caller confirm a secret was configured. MUST NOT
 * be logged or exported to a client (DR-2).
 */
export function getRedactionRunSecret(): string {
  return runSecret;
}

/**
 * Structural identifiers are not user content and must survive sanitization so
 * the report stays useful. Free-form keys are deliberately absent: `message`
 * is not structural (user chat bodies use it), so it is only allowed through by
 * shape inside a diagnostic record (see DIAGNOSTIC_MESSAGE_PATTERN).
 */
const STRUCTURAL_STRING_KEYS = new Set([
  "id",
  "sessionId",
  "requestId",
  "modelId",
  "modelIds",
  "workspaceHash",
  "generatedAt",
  "formatVersion",
  "date",
  "code",
  "file",
]);

/**
 * Scanner diagnostics are structural vocabulary (`missing or invalid field:
 * requestId`). A `diagnostics[].message` that does not match is user content
 * and gets redacted like any other free-form string.
 */
const DIAGNOSTIC_MESSAGE_PATTERN = /^[A-Za-z0-9 .:/_-]+$/;

/**
 * Replace a free-form string with a stable placeholder. Already-redacted
 * placeholders pass through unchanged (idempotent).
 */
export function redactText(value: string, kind: RedactKind = "text"): string {
  if (PLACEHOLDER_PATTERN.test(value)) return value;
  return `${kind} ${hash8(value)}`;
}

/** Redact a session title to a hash label; missing titles get a stable label. */
export function redactTitle(value: Redactable | string | null, seed: string): string {
  if (typeof value !== "string" || value.length === 0) return `untitled ${hash8(seed)}`;
  return redactText(value, "title");
}

/** Reduce a normalized session to its outbound, redacted shape. */
export function redactSession(session: Session): RedactedSession {
  return {
    id: session.id,
    workspaceHash: session.workspaceHash,
    title: redactTitle(session.title, session.id),
    createdAt: session.createdAt,
    lastActivityAt: session.lastActivityAt,
    initialLocation:
      session.initialLocation === null
        ? null
        : redactText(session.initialLocation, "location"),
    requesterUsername:
      session.requesterUsername === null ? null : redactText(session.requesterUsername, "user"),
    responderUsername:
      session.responderUsername === null ? null : redactText(session.responderUsername, "user"),
    requestCount: session.requestCount,
    modelIds: [...session.modelIds],
    hasTokenUsage: session.hasTokenUsage,
    diagnostics: session.diagnostics.map((diagnostic) => ({ ...diagnostic })),
  };
}

/** Reduce a normalized request to its outbound shape (numeric passthrough). */
export function redactRequest(request: Request): RedactedRequest {
  return {
    id: request.id,
    sessionId: request.sessionId,
    timestamp: request.timestamp,
    modelId: request.modelId,
    timing: {
      firstProgressMs: request.timing.firstProgressMs,
      totalElapsedMs: request.timing.totalElapsedMs,
    },
    waitMs: request.waitMs,
    usage:
      request.usage === null
        ? null
        : {
            promptTokens: request.usage.promptTokens,
            outputTokens: request.usage.outputTokens,
            totalTokens: request.usage.totalTokens,
            cachedTokens: request.usage.cachedTokens,
            reasoningTokens: request.usage.reasoningTokens,
          },
    vote: request.vote,
  };
}

/**
 * Redaction boundary: the only way raw normalized data becomes an outbound
 * payload. The clock is injectable so exports are deterministic in tests.
 */
export function buildViewData(
  normalized: NormalizedScan,
  options: BuildViewDataOptions = {},
): ExportPayload {
  return {
    formatVersion: CORE_FORMAT_VERSION,
    generatedAt: resolveGeneratedAt(options.generatedAt),
    sessions: normalized.sessions.map(redactSession),
    requests: normalized.requests.map(redactRequest),
    metrics: computeMetrics(normalized.sessions, normalized.requests),
  };
}

/**
 * Defence in depth for exporters: walk the payload and redact every string that
 * is not a structural identifier and not already a placeholder. Numeric metrics
 * are untouched.
 */
export function sanitizeExportPayload(payload: ExportPayload): ExportPayload {
  const safe = sanitizeValue(payload) as ExportPayload;
  return {
    formatVersion: CORE_FORMAT_VERSION,
    generatedAt: safe.generatedAt,
    sessions: safe.sessions,
    requests: safe.requests,
    metrics: safe.metrics,
  };
}

function sanitizeValue(value: unknown): unknown {
  if (typeof value === "string") {
    if (PLACEHOLDER_PATTERN.test(value)) return value;
    return value;
  }
  if (Array.isArray(value)) {
    return value.map((item) => sanitizeValue(item));
  }
  if (typeof value === "object" && value !== null) {
    const result: Record<string, unknown> = {};
    for (const [key, child] of Object.entries(value)) {
      result[key] = sanitizeChild(key, child, false);
    }
    return result;
  }
  return value;
}

function sanitizeChild(key: string, value: unknown, inDiagnosticRecord: boolean): unknown {
  if (typeof value === "string") {
    if (inDiagnosticRecord && key === "message") {
      return DIAGNOSTIC_MESSAGE_PATTERN.test(value) ? value : redactText(value);
    }
    if (STRUCTURAL_STRING_KEYS.has(key) || PLACEHOLDER_PATTERN.test(value)) return value;
    return redactByKey(key, value);
  }
  if (Array.isArray(value)) {
    // Only an array reached through a `diagnostics` key opens the structural
    // message allowance; anywhere else a `message` is user content.
    const itemsAreDiagnostics = key === "diagnostics";
    return value.map((item) => sanitizeChild(key, item, itemsAreDiagnostics));
  }
  if (typeof value === "object" && value !== null) {
    const result: Record<string, unknown> = {};
    for (const [childKey, child] of Object.entries(value)) {
      result[childKey] = sanitizeChild(childKey, child, inDiagnosticRecord);
    }
    return result;
  }
  return value;
}

function redactByKey(key: string, value: string): string {
  switch (key) {
    case "title":
      return redactTitle(value, value);
    case "initialLocation":
      return redactText(value, "location");
    case "requesterUsername":
    case "requester":
    case "responderUsername":
    case "responder":
      return redactText(value, "user");
    default:
      return redactText(value);
  }
}

function resolveGeneratedAt(value: string | Date | undefined): string {
  if (value instanceof Date) return value.toISOString();
  if (typeof value === "string" && value.length > 0) return value;
  return new Date().toISOString();
}

function hash8(value: string): string {
  return createHmac("sha256", runSecret).update(value, "utf8").digest("hex").slice(0, 8);
}
