import {
  Close as DialogClose,
  Content as DialogContent,
  Description as DialogDescription,
  Overlay as DialogOverlay,
  Portal as DialogPortal,
  Root as DialogRoot,
  Title as DialogTitle,
} from "@radix-ui/react-dialog";

import { SHORTCUTS } from "../lib/shortcuts.ts";

export interface ShortcutsDialogProps {
  open: boolean;
  onOpenChange: (open: boolean) => void;
}

/**
 * Keyboard-shortcut reference. Radix owns the focus trap, Escape handling and
 * background inertness; the overlay/content classes reuse the glass tokens.
 * The key → action table is generated from `SHORTCUTS` so the app and the
 * dialog can never drift.
 */
export function ShortcutsDialog({ open, onOpenChange }: ShortcutsDialogProps) {
  return (
    <DialogRoot open={open} onOpenChange={onOpenChange}>
      <DialogPortal>
        <DialogOverlay className="dialog-overlay" />
        <DialogContent className="dialog-content glass-panel">
          <div className="flex flex-wrap items-start justify-between gap-3">
            <div>
              <DialogTitle className="text-lg font-semibold text-ink">
                Keyboard shortcuts
              </DialogTitle>
              <DialogDescription className="mt-1 text-sm text-ink-soft">
                Available while no dialog is open and no text field has focus.
              </DialogDescription>
            </div>
            <DialogClose asChild>
              <button type="button" className="glass-button" data-size="sm">
                Close
              </button>
            </DialogClose>
          </div>

          <table className="mt-4 w-full border-collapse text-left text-sm" aria-label="Keyboard shortcuts">
            <thead>
              <tr className="border-b border-hairline text-xs uppercase tracking-wide text-ink-muted">
                <th scope="col" className="py-2 pr-4 font-semibold">
                  Key
                </th>
                <th scope="col" className="py-2 font-semibold">
                  Action
                </th>
              </tr>
            </thead>
            <tbody>
              {SHORTCUTS.map((shortcut) => (
                <tr key={shortcut.keys} className="border-b border-hairline last:border-b-0">
                  <th scope="row" className="py-2 pr-4 align-top">
                    <kbd className="badge font-mono">{shortcut.keys}</kbd>
                  </th>
                  <td className="py-2 align-top text-ink-soft">
                    {shortcut.action}
                    {shortcut.note !== undefined ? (
                      <span className="mt-0.5 block text-xs text-ink-muted">{shortcut.note}</span>
                    ) : null}
                  </td>
                </tr>
              ))}
            </tbody>
          </table>

          <p className="mt-4 text-xs text-ink-muted">
            Shortcuts are ignored while you type in a field, so settings inputs never switch tabs.
          </p>
        </DialogContent>
      </DialogPortal>
    </DialogRoot>
  );
}
