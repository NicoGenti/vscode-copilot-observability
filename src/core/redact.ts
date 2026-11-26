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
 * Placeholders are deterministic: the same input always yields the same
 * `kind <sha256-prefix>` token, across calls and processes. Placeholders are
 * also idempotent, so re-running redaction over a redacted payload is safe.
 */

import { createHash } from "node:crypto";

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

/**
 * Structural identifiers are not user content and must survive sanitization so
 * the report stays useful. Everything else that is a string gets redacted.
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
  "message",
]);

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
      result[key] = sanitizeChild(key, child);
    }
    return result;
  }
  return value;
}

function sanitizeChild(key: string, value: unknown): unknown {
  if (typeof value === "string") {
    if (STRUCTURAL_STRING_KEYS.has(key) || PLACEHOLDER_PATTERN.test(value)) return value;
    return redactByKey(key, value);
  }
  if (Array.isArray(value)) {
    return value.map((item) => sanitizeChild(key, item));
  }
  if (typeof value === "object" && value !== null) {
    const result: Record<string, unknown> = {};
    for (const [childKey, child] of Object.entries(value)) {
      result[childKey] = sanitizeChild(childKey, child);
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
  return createHash("sha256").update(value, "utf8").digest("hex").slice(0, 8);
}
