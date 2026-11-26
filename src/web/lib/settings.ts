/**
 * localStorage-backed web settings: advisory guardrail budgets.
 *
 * Boundary (DR-13/DOM discipline): the module is DOM-free at import time. It
 * reaches `localStorage` only through the narrow `StorageLike` structural type
 * re-exported by `lib/sessions.ts`, so `node:test` can inject a fake or `null`
 * storage. Components never touch storage directly — they call
 * `getSettings`/`putSettings` (or a bound `SettingsStore`).
 *
 * Storage key: `vco.settings` (same `vco.` namespace as Phase 5; the grouping
 * toggle keeps its own `vco.groupByProject` key, written through
 * `createGroupingPreferenceStore`). The guardrail defaults mirror
 * `src/core/guardrails.ts` `DEFAULT_GUARDRAILS`; `src/web` cannot import core
 * (DR-13), so this is a deliberate, documented duplication.
 *
 * Validation: a threshold must be a finite, non-negative number; anything else
 * falls back to the default for that key. A corrupt stored value or a blocked
 * storage never throws and never disables a budget.
 */

import type { GuardrailThresholds } from "./apiTypes.ts";
import { resolveLocalStorage, type StorageLike } from "./sessions.ts";

/** localStorage key holding the guardrail budgets (`vco.` namespace). */
export const SETTINGS_STORAGE_KEY = "vco.settings";

/** Budget keys in declaration/render order. */
export const GUARDRAIL_BUDGETS: readonly (keyof GuardrailThresholds)[] = [
  "tokensTotal",
  "elapsedMinutes",
  "requestCount",
  "waitP90",
];

/**
 * Out-of-the-box budgets. Mirrors `DEFAULT_GUARDRAILS` in
 * `src/core/guardrails.ts`; keep both in sync when a default changes.
 */
export const DEFAULT_GUARDRAIL_THRESHOLDS: Readonly<GuardrailThresholds> = Object.freeze({
  tokensTotal: 2_000_000,
  elapsedMinutes: 60,
  requestCount: 200,
  waitP90: 30_000,
});

/** The persisted settings document. */
export interface WebSettings {
  guardrails: GuardrailThresholds;
}

/** Defaults returned when nothing is stored or the stored value is invalid. */
export const DEFAULT_SETTINGS: Readonly<WebSettings> = Object.freeze({
  guardrails: { ...DEFAULT_GUARDRAIL_THRESHOLDS },
});

/** Clone so callers can never mutate the frozen defaults. */
export function defaultSettings(): WebSettings {
  return { guardrails: { ...DEFAULT_GUARDRAIL_THRESHOLDS } };
}

/** True when `value` is one of the four guardrail budget keys. */
export function isGuardrailBudget(value: unknown): value is keyof GuardrailThresholds {
  return typeof value === "string" && (GUARDRAIL_BUDGETS as readonly string[]).includes(value);
}

function sanitizeLimit(value: unknown, fallback: number): number {
  return typeof value === "number" && Number.isFinite(value) && value >= 0 ? value : fallback;
}

/**
 * Resolve one object into complete, valid thresholds. Missing or hostile keys
 * fall back to the per-key default; extra keys are ignored. `0` is valid.
 */
export function normalizeGuardrailThresholds(input: unknown): GuardrailThresholds {
  const source =
    typeof input === "object" && input !== null ? (input as Record<string, unknown>) : {};
  return {
    tokensTotal: sanitizeLimit(source.tokensTotal, DEFAULT_GUARDRAIL_THRESHOLDS.tokensTotal),
    elapsedMinutes: sanitizeLimit(
      source.elapsedMinutes,
      DEFAULT_GUARDRAIL_THRESHOLDS.elapsedMinutes,
    ),
    requestCount: sanitizeLimit(source.requestCount, DEFAULT_GUARDRAIL_THRESHOLDS.requestCount),
    waitP90: sanitizeLimit(source.waitP90, DEFAULT_GUARDRAIL_THRESHOLDS.waitP90),
  };
}

/** Resolve any parsed document into complete settings with validated defaults. */
export function normalizeSettings(input: unknown): WebSettings {
  const record =
    typeof input === "object" && input !== null ? (input as Record<string, unknown>) : {};
  return { guardrails: normalizeGuardrailThresholds(record.guardrails) };
}

/** Parse a stored JSON string tolerantly; bad JSON yields the defaults. */
export function parseSettings(raw: string | null): WebSettings {
  if (raw === null || raw.length === 0) return defaultSettings();
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    return defaultSettings();
  }
  return normalizeSettings(parsed);
}

/** Deterministic serialised form used for storage writes. */
export function serializeSettings(settings: WebSettings): string {
  const guardrails = normalizeGuardrailThresholds(settings.guardrails);
  return JSON.stringify({ guardrails });
}

/** Load/save port for one storage handle. */
export interface SettingsStore {
  read(): WebSettings;
  write(input: unknown): WebSettings;
}

/**
 * Bind the settings persistence to one storage handle.
 *
 * Tolerant by construction: a blocked/throwing storage (or `null`, as in
 * `node:test` or a private window) degrades to an in-memory document, so the
 * settings dialog still works for the current page. `write` updates the
 * in-memory copy first and never throws.
 */
export function createSettingsStore(
  storage: StorageLike | null | undefined = undefined,
): SettingsStore {
  const target = storage === undefined ? resolveLocalStorage() : storage;
  let memory = defaultSettings();

  return {
    read(): WebSettings {
      if (target !== null) {
        try {
          const raw = target.getItem(SETTINGS_STORAGE_KEY);
          if (raw !== null) memory = parseSettings(raw);
        } catch {
          // Fall through to the in-memory copy.
        }
      }
      return { guardrails: { ...memory.guardrails } };
    },
    write(input: unknown): WebSettings {
      const next = normalizeSettings(input);
      memory = next;
      if (target !== null) {
        try {
          target.setItem(SETTINGS_STORAGE_KEY, serializeSettings(next));
        } catch {
          // Preferences are best-effort; the in-memory copy already has the value.
        }
      }
      return { guardrails: { ...next.guardrails } };
    },
  };
}

let sharedStore: SettingsStore | null = null;

function defaultStore(): SettingsStore {
  if (sharedStore === null) sharedStore = createSettingsStore();
  return sharedStore;
}

/** Read the current settings (or the injected storage's settings in tests). */
export function getSettings(storage?: StorageLike | null): WebSettings {
  return storage === undefined ? defaultStore().read() : createSettingsStore(storage).read();
}

/** Validate and persist settings; returns the effective document. */
export function putSettings(input: unknown, storage?: StorageLike | null): WebSettings {
  return storage === undefined
    ? defaultStore().write(input)
    : createSettingsStore(storage).write(input);
}
