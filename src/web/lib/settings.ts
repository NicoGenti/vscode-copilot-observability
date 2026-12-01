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
 * Card 009 adds `showContent`: request-detail chat content is ON by default
 * (owner decision 2026-12-02). A missing or corrupt value resolves to `true`;
 * only a stored boolean is honoured.
 *
 * Validation: a threshold must be a finite, non-negative number; anything else
 * falls back to the default for that key. A corrupt stored value or a blocked
 * storage never throws and never disables a budget.
 */

import type { GuardrailThresholds } from "./apiTypes.ts";
import {
  createStringPreferenceStore,
  resolveLocalStorage,
  type StorageLike,
} from "./sessions.ts";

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
  /**
   * Show the user's own chat content in request details (card 009, default ON).
   * When OFF the section is hidden and the detail fetch omits `?content=1`.
   */
  showContent: boolean;
}

/** Defaults returned when nothing is stored or the stored value is invalid. */
export const DEFAULT_SETTINGS: Readonly<WebSettings> = Object.freeze({
  guardrails: { ...DEFAULT_GUARDRAIL_THRESHOLDS },
  showContent: true,
});

/** Clone so callers can never mutate the frozen defaults. */
export function defaultSettings(): WebSettings {
  return { guardrails: { ...DEFAULT_GUARDRAIL_THRESHOLDS }, showContent: true };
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

/** A stored value is honoured only when it is a real boolean. */
function sanitizeBoolean(value: unknown, fallback: boolean): boolean {
  return typeof value === "boolean" ? value : fallback;
}

/** Resolve any parsed document into complete settings with validated defaults. */
export function normalizeSettings(input: unknown): WebSettings {
  const record =
    typeof input === "object" && input !== null ? (input as Record<string, unknown>) : {};
  return {
    guardrails: normalizeGuardrailThresholds(record.guardrails),
    showContent: sanitizeBoolean(record.showContent, DEFAULT_SETTINGS.showContent),
  };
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
  const showContent = sanitizeBoolean(settings.showContent, DEFAULT_SETTINGS.showContent);
  return JSON.stringify({ guardrails, showContent });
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
      return { guardrails: { ...memory.guardrails }, showContent: memory.showContent };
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
      return { guardrails: { ...next.guardrails }, showContent: next.showContent };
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

/* --------------------------------------------------------- selected store */

/**
 * Origin-store scope preference (card 004 Phase 2).
 *
 * `(all)` is the explicit sentinel for "no `store=` param" — the same value the
 * Settings dropdown shows. A persisted value is a canonical store key
 * (`editor-chat`, …); it is NOT a free-form project path. The selection is a
 * GLOBAL axis: it composes with the Overview time/project filters and with the
 * Sessions tab project filter, each as its own independent query parameter.
 */
export const ALL_STORES_VALUE = "(all)";

/** localStorage key holding the selected origin store. */
export const SELECTED_STORE_STORAGE_KEY = "vco.selectedStore";

/**
 * Normalise one stored/selected value. Absent, blank or whitespace-only values
 * mean "all stores"; any other non-empty string is returned trimmed. Whether it
 * still names a discovered store is decided by {@link resolveSelectedStore},
 * which has the live `/api/stores` list (B14: a stale key must not silently
 * empty every surface).
 */
export function normalizeSelectedStore(value: string | null | undefined): string {
  if (value === null || value === undefined) return ALL_STORES_VALUE;
  const trimmed = value.trim();
  return trimmed.length === 0 || trimmed === ALL_STORES_VALUE ? ALL_STORES_VALUE : trimmed;
}

/**
 * Reconcile a persisted store key against the stores the current scan reports.
 *
 * `null` means the store list has not loaded yet: the persisted key is trusted
 * so the first request can already carry it (no unfiltered flash). Once the list
 * is known, an unknown key — a store that disappeared after a rescope — falls
 * back to `(all)` instead of filtering every surface to nothing (B14).
 */
export function resolveSelectedStore(
  stored: string | null | undefined,
  knownStoreKeys: readonly string[] | null,
): string {
  const normalized = normalizeSelectedStore(stored);
  if (normalized === ALL_STORES_VALUE) return ALL_STORES_VALUE;
  if (knownStoreKeys === null) return normalized;
  return knownStoreKeys.includes(normalized) ? normalized : ALL_STORES_VALUE;
}

/** Load/save port for the selected origin store. */
export interface SelectedStorePreferenceStore {
  read(): string;
  write(store: string): void;
}

/**
 * Bind `vco.selectedStore` to one storage handle via the shared
 * `createStringPreferenceStore` primitive. Missing/corrupt/blocked storage
 * degrades to `(all)` and the in-memory copy keeps the choice for the page.
 */
export function createSelectedStorePreferenceStore(
  storage: StorageLike | null | undefined = undefined,
): SelectedStorePreferenceStore {
  const target = createStringPreferenceStore(SELECTED_STORE_STORAGE_KEY, storage);
  let memory = ALL_STORES_VALUE;

  return {
    read(): string {
      const raw = target.read();
      return raw === null ? memory : normalizeSelectedStore(raw);
    },
    write(store: string): void {
      const next = normalizeSelectedStore(store);
      memory = next;
      target.write(next);
    },
  };
}

let sharedSelectedStore: SelectedStorePreferenceStore | null = null;

function defaultSelectedStore(): SelectedStorePreferenceStore {
  if (sharedSelectedStore === null) sharedSelectedStore = createSelectedStorePreferenceStore();
  return sharedSelectedStore;
}

/**
 * Read the selected store. A module-level default store is shared by the shell
 * and the settings dialog, so a blocked-storage (in-memory) selection still
 * reaches the data client within the current page.
 */
export function getSelectedStore(storage?: StorageLike | null): string {
  return storage === undefined
    ? defaultSelectedStore().read()
    : createSelectedStorePreferenceStore(storage).read();
}

/** Persist a store selection and return the effective (normalised) value. */
export function putSelectedStore(store: string, storage?: StorageLike | null): string {
  const target = storage === undefined ? defaultSelectedStore() : createSelectedStorePreferenceStore(storage);
  target.write(store);
  return target.read();
}
