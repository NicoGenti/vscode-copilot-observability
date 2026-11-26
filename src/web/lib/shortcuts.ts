/**
 * The keyboard model as a pure decision function (no DOM, no React).
 *
 * The listener lives in `App.tsx`; everything it decides is encoded here so the
 * whole matrix is unit-testable. Documented UX decisions:
 *
 * - **Dialogs win.** While any Radix dialog is open only `Escape` is handled
 *   (`close-dialog`); every other key is ignored, including `?`, `1`/`2` and
 *   `r`. This is what keeps numeric settings inputs from switching tabs.
 * - **Text fields win next.** With focus in an input, textarea, select or
 *   contenteditable every shortcut is ignored (the browser keeps typing).
 * - **Rescan confirmation.** `r` never fires a request by itself: it opens the
 *   same inline confirmation the Rescan button opens (`request-rescan`). While
 *   the confirmation is open only `Escape` (`cancel-rescan`) is handled. A
 *   pending rescan makes `r` a no-op so the request cannot double-fire.
 * - **Search.** `/` asks the shell to focus the list search field. The v1.5
 *   list has no search input yet, so the shell focuses `[data-session-search]`
 *   only if a later revision renders one; on the detail view it is a no-op.
 */

/** One thing the shell should do for a key press. */
export type ShortcutAction =
  | { type: "open-shortcuts" }
  | { type: "close-dialog" }
  | { type: "focus-search" }
  | { type: "request-rescan" }
  | { type: "cancel-rescan" }
  | { type: "switch-tab"; tab: "overview" | "sessions" }
  | { type: "none" };

/** Inputs the decision function reads from one keydown event. */
export interface ShortcutContext {
  /** `KeyboardEvent.key` (`"?"`, `"/"`, `"r"`, `"1"`, `"2"`, `"Escape"`, …). */
  key: string;
  /** A Radix dialog is open (shortcuts or settings). */
  dialogOpen?: boolean;
  /** The inline rescan confirmation is open. */
  confirmOpen?: boolean;
  /** Focus is in an input/textarea/select/contenteditable. */
  inInput?: boolean;
  /** Ctrl/Meta/Alt is held; those combinations belong to the browser. */
  hasModifier?: boolean;
  /** A rescan request is in flight. */
  rescanPending?: boolean;
}

/** Decide one key press. Returns `{ type: "none" }` when nothing should happen. */
export function decideShortcut(context: ShortcutContext): ShortcutAction {
  const {
    key,
    dialogOpen = false,
    confirmOpen = false,
    inInput = false,
    hasModifier = false,
    rescanPending = false,
  } = context;

  // Browser/OS combinations keep their native meaning.
  if (hasModifier) return { type: "none" };

  // Radix owns focus while a dialog is open; only Escape leaves it.
  if (dialogOpen) {
    return key === "Escape" ? { type: "close-dialog" } : { type: "none" };
  }

  // A confirmation is a lightweight modal: Escape cancels, nothing else fires.
  if (confirmOpen) {
    return key === "Escape" ? { type: "cancel-rescan" } : { type: "none" };
  }

  // Typing in a field must never trigger a global shortcut.
  if (inInput) return { type: "none" };

  switch (key) {
    case "?":
      return { type: "open-shortcuts" };
    case "/":
      return { type: "focus-search" };
    case "r":
      return rescanPending ? { type: "none" } : { type: "request-rescan" };
    case "1":
      return { type: "switch-tab", tab: "overview" };
    case "2":
      return { type: "switch-tab", tab: "sessions" };
    case "Escape":
      return { type: "none" };
    default:
      return { type: "none" };
  }
}

/** One row of the shortcuts dialog; also the canonical list the app documents. */
export interface ShortcutDescriptor {
  keys: string;
  action: string;
  note?: string;
}

/** The key → action table rendered by `ShortcutsDialog` (single source). */
export const SHORTCUTS: readonly ShortcutDescriptor[] = [
  { keys: "?", action: "Open this shortcuts dialog", note: "Press Escape to close it." },
  { keys: "/", action: "Focus the session search field", note: "No-op on the detail view." },
  { keys: "r", action: "Ask to rescan storage", note: "Opens the confirmation; never fires on its own." },
  { keys: "1", action: "Switch to the Overview tab" },
  { keys: "2", action: "Switch to the Sessions tab" },
  { keys: "Escape", action: "Close the topmost dialog" },
];
