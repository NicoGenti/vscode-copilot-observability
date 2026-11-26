import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { join } from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";

import {
  decideShortcut,
  SHORTCUTS,
  type ShortcutContext,
} from "../src/web/lib/shortcuts.ts";

/**
 * Phase 6 keyboard model: the pure decision matrix plus the static a11y
 * contract of the shortcuts dialog and the App wiring. DOM-free.
 */

const WEB_ROOT = fileURLToPath(new URL("../src/web/", import.meta.url));

function decide(overrides: Partial<ShortcutContext> & Pick<ShortcutContext, "key">) {
  return decideShortcut(overrides);
}

/* ------------------------------------------------------------------- matrix */

test("? opens the shortcuts dialog when nothing owns the keyboard", () => {
  assert.deepEqual(decide({ key: "?" }), { type: "open-shortcuts" });
});

test("/ asks the shell to focus the search field", () => {
  assert.deepEqual(decide({ key: "/" }), { type: "focus-search" });
});

test("r requests the rescan confirmation instead of firing it", () => {
  assert.deepEqual(decide({ key: "r" }), { type: "request-rescan" });
});

test("r is a no-op while a rescan is already pending", () => {
  assert.deepEqual(decide({ key: "r", rescanPending: true }), { type: "none" });
});

test("1 and 2 switch to the Overview and Sessions tabs", () => {
  assert.deepEqual(decide({ key: "1" }), { type: "switch-tab", tab: "overview" });
  assert.deepEqual(decide({ key: "2" }), { type: "switch-tab", tab: "sessions" });
});

test("Escape without a dialog does nothing", () => {
  assert.deepEqual(decide({ key: "Escape" }), { type: "none" });
});

test("an open dialog swallows every key except Escape", () => {
  for (const key of ["?", "/", "r", "1", "2", "x", "Enter"]) {
    assert.deepEqual(
      decide({ key, dialogOpen: true }),
      { type: "none" },
      `dialog must ignore ${key}`,
    );
  }
  assert.deepEqual(decide({ key: "Escape", dialogOpen: true }), { type: "close-dialog" });
});

test("Escape closes the dialog even when focus is inside one of its inputs", () => {
  assert.deepEqual(
    decide({ key: "Escape", dialogOpen: true, inInput: true }),
    { type: "close-dialog" },
  );
});

test("text-entry focus ignores every non-Escape shortcut", () => {
  for (const key of ["?", "/", "r", "1", "2"]) {
    assert.deepEqual(
      decide({ key, inInput: true }),
      { type: "none" },
      `input focus must ignore ${key}`,
    );
  }
});

test("the rescan confirmation is modal: Escape cancels, other keys do nothing", () => {
  assert.deepEqual(
    decide({ key: "Escape", confirmOpen: true }),
    { type: "cancel-rescan" },
  );
  for (const key of ["?", "/", "r", "1", "2"]) {
    assert.deepEqual(
      decide({ key, confirmOpen: true }),
      { type: "none" },
      `confirmation must ignore ${key}`,
    );
  }
});

test("modified keystrokes stay with the browser", () => {
  for (const key of ["?", "/", "r", "1", "2"]) {
    assert.deepEqual(decide({ key, hasModifier: true }), { type: "none" });
  }
});

test("unknown keys do nothing", () => {
  assert.deepEqual(decide({ key: "k" }), { type: "none" });
});

test("the shortcut table documents every action once", () => {
  const keys = SHORTCUTS.map((shortcut) => shortcut.keys);
  assert.deepEqual(keys, ["?", "/", "r", "1", "2", "Escape"]);
  for (const shortcut of SHORTCUTS) {
    assert.ok(shortcut.action.trim().length > 0, `${shortcut.keys} needs an action`);
  }
});

/* --------------------------------------------------------- component contract */

test("ShortcutsDialog renders the table from the shared SHORTCUTS list", async () => {
  const source = await readFile(
    join(WEB_ROOT, "components", "ShortcutsDialog.tsx"),
    "utf8",
  );

  assert.ok(source.includes("SHORTCUTS"));
  assert.ok(source.includes("DialogTitle"));
  assert.ok(source.includes("DialogDescription"));
  assert.ok(source.includes('aria-label="Keyboard shortcuts"'));
  assert.ok(source.includes("scope=\"col\""));
  assert.ok(source.includes("scope=\"row\""));
});

test("App wires the pure decision function and both dialogs", async () => {
  const source = await readFile(join(WEB_ROOT, "App.tsx"), "utf8");

  assert.ok(source.includes("decideShortcut"));
  assert.ok(source.includes('setDialog("shortcuts")'));
  assert.ok(source.includes('setDialog("settings")'));
  assert.ok(source.includes("<ShortcutsDialog"));
  assert.ok(source.includes("<SettingsDialog"));
  assert.ok(source.includes("setTab(action.tab)"));
  assert.ok(source.includes("setRescanConfirm(true)"));
});
