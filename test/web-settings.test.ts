import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { join } from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";

import type { StorageLike } from "../src/web/lib/sessions.ts";
import {
  ALL_STORES_VALUE,
  createSelectedStorePreferenceStore,
  createSettingsStore,
  DEFAULT_GUARDRAIL_THRESHOLDS,
  DEFAULT_SETTINGS,
  defaultSettings,
  getSelectedStore,
  getSettings,
  GUARDRAIL_BUDGETS,
  normalizeGuardrailThresholds,
  normalizeSelectedStore,
  normalizeSettings,
  parseSettings,
  putSelectedStore,
  putSettings,
  resolveSelectedStore,
  SELECTED_STORE_STORAGE_KEY,
  serializeSettings,
  SETTINGS_STORAGE_KEY,
} from "../src/web/lib/settings.ts";

/**
 * Phase 6 settings: defaults mirroring core, tolerant validation, round-trip
 * persistence and the blocked-storage in-memory fallback. DOM-free.
 */

const WEB_ROOT = fileURLToPath(new URL("../src/web/", import.meta.url));

class MemoryStorage implements StorageLike {
  readonly items = new Map<string, string>();

  getItem(key: string): string | null {
    return this.items.get(key) ?? null;
  }

  setItem(key: string, value: string): void {
    this.items.set(key, value);
  }
}

const BLOCKED_STORAGE: StorageLike = {
  getItem() {
    throw new Error("storage blocked");
  },
  setItem() {
    throw new Error("storage blocked");
  },
};

/* ------------------------------------------------------------------ defaults */

test("guardrail defaults mirror core and stay frozen-safe", () => {
  assert.deepEqual(DEFAULT_GUARDRAIL_THRESHOLDS, {
    tokensTotal: 2_000_000,
    elapsedMinutes: 60,
    requestCount: 200,
    waitP90: 30_000,
  });
  assert.deepEqual(DEFAULT_SETTINGS, {
    guardrails: { ...DEFAULT_GUARDRAIL_THRESHOLDS },
    showContent: true,
  });

  const copy = defaultSettings();
  copy.guardrails.tokensTotal = 1;
  assert.equal(DEFAULT_GUARDRAIL_THRESHOLDS.tokensTotal, 2_000_000, "defaults never mutate");
});

test("the storage key stays in the vco. namespace and is separate from grouping", () => {
  assert.equal(SETTINGS_STORAGE_KEY, "vco.settings");
  assert.ok(SETTINGS_STORAGE_KEY.startsWith("vco."));
  assert.notEqual(SETTINGS_STORAGE_KEY, "vco.groupByProject");
  assert.deepEqual(GUARDRAIL_BUDGETS, [
    "tokensTotal",
    "elapsedMinutes",
    "requestCount",
    "waitP90",
  ]);
});

/* ---------------------------------------------------------------- validation */

test("normalizeSettings fills missing keys with per-key defaults", () => {
  const settings = normalizeSettings({
    guardrails: { tokensTotal: 1_000, elapsedMinutes: 12.5 },
  });
  assert.deepEqual(settings.guardrails, {
    tokensTotal: 1_000,
    elapsedMinutes: 12.5,
    requestCount: 200,
    waitP90: 30_000,
  });
});

test("hostile threshold values fall back to the default for that key", () => {
  const normalized = normalizeGuardrailThresholds({
    tokensTotal: Number.NaN,
    elapsedMinutes: Number.POSITIVE_INFINITY,
    requestCount: -1,
    waitP90: "30000",
  });
  assert.deepEqual(normalized, { ...DEFAULT_GUARDRAIL_THRESHOLDS });
});

test("0 is a valid budget and is kept (any recorded value is exceeded)", () => {
  const normalized = normalizeGuardrailThresholds({
    tokensTotal: 0,
    elapsedMinutes: 0,
    requestCount: 0,
    waitP90: 0,
  });
  assert.deepEqual(normalized, {
    tokensTotal: 0,
    elapsedMinutes: 0,
    requestCount: 0,
    waitP90: 0,
  });
});

test("non-object and null input resolve to the defaults", () => {
  for (const input of [null, undefined, 42, "x", [], true]) {
    assert.deepEqual(normalizeSettings(input), { ...DEFAULT_SETTINGS });
  }
});

test("extra keys are ignored instead of persisted", () => {
  const settings = normalizeSettings({
    guardrails: { tokensTotal: 5, unexpected: 99 },
    extra: "ignored",
  });
  assert.equal(settings.guardrails.tokensTotal, 5);
  assert.equal(Object.hasOwn(settings, "extra"), false);
  assert.equal(Object.hasOwn(settings.guardrails, "unexpected"), false);
});

/* ------------------------------------------------------------------ parsing */

test("parseSettings tolerates missing and corrupt JSON", () => {
  assert.deepEqual(parseSettings(null), { ...DEFAULT_SETTINGS });
  assert.deepEqual(parseSettings(""), { ...DEFAULT_SETTINGS });
  assert.deepEqual(parseSettings("not json"), { ...DEFAULT_SETTINGS });
  assert.deepEqual(parseSettings('{"guardrails":"nope"}'), { ...DEFAULT_SETTINGS });
});

test("serializeSettings is deterministic and validated", () => {
  const serialized = serializeSettings({
    guardrails: { ...DEFAULT_GUARDRAIL_THRESHOLDS, requestCount: -5 },
    showContent: true,
  });
  assert.equal(
    serialized,
    JSON.stringify({ guardrails: { ...DEFAULT_GUARDRAIL_THRESHOLDS }, showContent: true }),
  );
});

/* --------------------------------------------------------------- persistence */

test("settings round-trip through storage under vco.settings", () => {
  const storage = new MemoryStorage();
  const store = createSettingsStore(storage);

  assert.deepEqual(store.read(), { ...DEFAULT_SETTINGS });

  const saved = store.write({ guardrails: { ...DEFAULT_GUARDRAIL_THRESHOLDS, waitP90: 500 } });
  assert.equal(saved.guardrails.waitP90, 500);
  assert.deepEqual(JSON.parse(storage.items.get(SETTINGS_STORAGE_KEY) ?? "{}"), {
    guardrails: { ...DEFAULT_GUARDRAIL_THRESHOLDS, waitP90: 500 },
    showContent: true,
  });
  assert.equal(createSettingsStore(storage).read().guardrails.waitP90, 500);
});

test("getSettings/putSettings accept an injected storage for tests", () => {
  const storage = new MemoryStorage();
  putSettings({ guardrails: { tokensTotal: 7 } }, storage);
  assert.equal(getSettings(storage).guardrails.tokensTotal, 7);
  assert.equal(getSettings(storage).guardrails.requestCount, 200, "missing keys default");
});

test("blocked or absent storage degrades to an in-memory document", () => {
  for (const storage of [BLOCKED_STORAGE, null]) {
    const store = createSettingsStore(storage);
    assert.deepEqual(store.read(), { ...DEFAULT_SETTINGS });
    store.write({ guardrails: { ...DEFAULT_GUARDRAIL_THRESHOLDS, elapsedMinutes: 5 } });
    assert.equal(store.read().guardrails.elapsedMinutes, 5, "in-memory fallback still works");
  }
});

test("a corrupt stored document is treated as defaults", () => {
  const storage = new MemoryStorage();
  storage.setItem(SETTINGS_STORAGE_KEY, "broken");
  assert.deepEqual(createSettingsStore(storage).read(), { ...DEFAULT_SETTINGS });
});

/* ------------------------------------------------ selected store (card 004) */

test("selected store round-trips under vco.selectedStore and defaults to (all)", () => {
  const storage = new MemoryStorage();
  const store = createSelectedStorePreferenceStore(storage);

  assert.equal(ALL_STORES_VALUE, "(all)");
  assert.equal(SELECTED_STORE_STORAGE_KEY, "vco.selectedStore");
  assert.equal(store.read(), ALL_STORES_VALUE, "absent storage means all stores");

  store.write("agent-host");
  assert.equal(storage.items.get(SELECTED_STORE_STORAGE_KEY), "agent-host");
  assert.equal(createSelectedStorePreferenceStore(storage).read(), "agent-host");

  store.write("  copilot-cli  ");
  assert.equal(storage.items.get(SELECTED_STORE_STORAGE_KEY), "copilot-cli");

  store.write("");
  assert.equal(store.read(), ALL_STORES_VALUE);
  assert.equal(storage.items.get(SELECTED_STORE_STORAGE_KEY), ALL_STORES_VALUE);
});

test("selected store tolerates corrupt values and blocked storage", () => {
  assert.equal(normalizeSelectedStore(null), ALL_STORES_VALUE);
  assert.equal(normalizeSelectedStore(undefined), ALL_STORES_VALUE);
  assert.equal(normalizeSelectedStore("   "), ALL_STORES_VALUE);
  assert.equal(normalizeSelectedStore("(all)"), ALL_STORES_VALUE);
  assert.equal(normalizeSelectedStore(" editor-chat "), "editor-chat");

  for (const storage of [BLOCKED_STORAGE, null]) {
    const store = createSelectedStorePreferenceStore(storage);
    assert.equal(store.read(), ALL_STORES_VALUE);
    store.write("empty-window");
    assert.equal(store.read(), "empty-window", "in-memory fallback still works");
  }

  const sharedStorage = new MemoryStorage();
  assert.equal(putSelectedStore("agent-host", sharedStorage), "agent-host");
  assert.equal(getSelectedStore(sharedStorage), "agent-host");
});

test("a stale store key falls back to (all) against the live /api/stores list (B14)", () => {
  const known = ["editor-chat", "empty-window", "copilot-chat-store", "agent-host", "copilot-cli"];

  assert.equal(resolveSelectedStore("agent-host", known), "agent-host");
  assert.equal(resolveSelectedStore("deleted-store", known), ALL_STORES_VALUE);
  assert.equal(resolveSelectedStore(null, known), ALL_STORES_VALUE);
  assert.equal(
    resolveSelectedStore("agent-host", null),
    "agent-host",
    "before the list loads the persisted key is trusted",
  );
  assert.equal(resolveSelectedStore("(all)", known), ALL_STORES_VALUE);
});

/* --------------------------------------------------------- component contract */

test("SettingsDialog edits validated budgets, the grouping default and Data source", async () => {
  const source = await readFile(
    join(WEB_ROOT, "components", "SettingsDialog.tsx"),
    "utf8",
  );

  assert.ok(source.includes("getSettings"));
  assert.ok(source.includes("putSettings"));
  assert.ok(source.includes("createGroupingPreferenceStore"));
  assert.ok(source.includes("type=\"number\""));
  assert.ok(source.includes("aria-invalid"));
  assert.ok(source.includes("DialogTitle"));

  // Card 004 R4: the global store dropdown, fetched from /api/stores.
  assert.ok(source.includes("fetchStores"));
  assert.ok(source.includes("Data source"));
  assert.ok(source.includes("putSelectedStore"));
  assert.ok(source.includes("resolveSelectedStore"));
  assert.ok(source.includes("ALL_STORES_VALUE"));
  assert.ok(source.includes("<select"));
  assert.ok(source.includes('className="glass-input w-full px-3 py-2 text-sm"'));
  assert.equal(/localStorage|sessionStorage/.test(source), false);
});

test("App exposes the rescan confirm flow with 409 handling", async () => {
  const source = await readFile(join(WEB_ROOT, "App.tsx"), "utf8");

  assert.ok(source.includes("client.rescan()"));
  assert.ok(source.includes("rescanConfirm"));
  assert.ok(source.includes("rescanPending"));
  assert.ok(source.includes("409"));
  assert.ok(source.includes("aria-busy={rescanPending}"));
  assert.ok(source.includes("setRefreshToken"));
});

test("App wires one store-scoped client into every data surface (R4)", async () => {
  const source = await readFile(join(WEB_ROOT, "App.tsx"), "utf8");

  assert.ok(source.includes("createStoreScopedClient"));
  assert.ok(source.includes("selectedStore"));
  assert.ok(source.includes("fetchStores()"));
  assert.ok(source.includes("resolveSelectedStore"));
  assert.ok(source.includes("putSelectedStore"));
  assert.ok(source.includes("setSelectedStore(getSelectedStore())"));
  // The Overview is not remounted on a settings save (stale-while-revalidate).
  assert.ok(source.includes("key={`overview-${refreshToken}`}"));
  assert.equal(source.includes("overview-${refreshToken}-${settingsVersion}"), false);
  assert.ok(source.includes("client={scopedClient}"));
});
