import { useEffect, useState, type FormEvent } from "react";
import {
  Close as DialogClose,
  Content as DialogContent,
  Description as DialogDescription,
  Overlay as DialogOverlay,
  Portal as DialogPortal,
  Root as DialogRoot,
  Title as DialogTitle,
} from "@radix-ui/react-dialog";
import * as Label from "@radix-ui/react-label";

import { customRangeFromInputs } from "../lib/overview.ts";

/**
 * Custom time-range dialog (card 003 R3).
 *
 * Two native date inputs (`da` = start, `a` = end) validated client-side with
 * `customRangeFromInputs` (pure helper, unit-tested). An invalid pair shows one
 * inline `role="alert"` line and never submits; the server's Phase 1 validation
 * stays as defence in depth. Radix Dialog supplies the focus trap and Escape
 * close, matching `SettingsDialog`.
 */

export interface CustomRangeDialogProps {
  open: boolean;
  /** Prefilled dates in `YYYY-MM-DD` form. */
  initial: { from: string; to: string };
  onOpenChange(open: boolean): void;
  onApply(range: { from: string; to: string }): void;
}

export function CustomRangeDialog({
  open,
  initial,
  onOpenChange,
  onApply,
}: CustomRangeDialogProps) {
  const [da, setDa] = useState(initial.from);
  const [a, setA] = useState(initial.to);
  const [error, setError] = useState<string | null>(null);

  useEffect(() => {
    if (!open) return;
    setDa(initial.from);
    setA(initial.to);
    setError(null);
  }, [open, initial.from, initial.to]);

  function submit(event: FormEvent<HTMLFormElement>): void {
    event.preventDefault();
    const result = customRangeFromInputs(da, a);
    if (!result.ok) {
      setError(result.error);
      return;
    }
    setError(null);
    onApply({ from: result.from, to: result.to });
    onOpenChange(false);
  }

  return (
    <DialogRoot open={open} onOpenChange={onOpenChange}>
      <DialogPortal>
        <DialogOverlay className="dialog-overlay" />
        <DialogContent className="dialog-content glass-panel">
          <DialogTitle className="text-lg font-semibold text-ink">Custom time range</DialogTitle>
          <DialogDescription className="mt-1 text-sm text-ink-soft">
            Dates are inclusive UTC days. The start must be on or before the end.
          </DialogDescription>

          <form className="mt-5 space-y-4" onSubmit={submit}>
            <div className="grid grid-cols-1 gap-3 sm:grid-cols-2">
              <div className="space-y-1.5">
                <Label.Root
                  htmlFor="overview-range-da"
                  className="block text-sm font-medium text-ink-soft"
                >
                  Start date (da)
                </Label.Root>
                <input
                  id="overview-range-da"
                  name="da"
                  type="date"
                  className="glass-input w-full px-3 py-2 text-sm"
                  value={da}
                  aria-invalid={error === null ? undefined : true}
                  aria-describedby={error === null ? undefined : "overview-range-error"}
                  onChange={(event) => setDa(event.target.value)}
                />
              </div>
              <div className="space-y-1.5">
                <Label.Root
                  htmlFor="overview-range-a"
                  className="block text-sm font-medium text-ink-soft"
                >
                  End date (a)
                </Label.Root>
                <input
                  id="overview-range-a"
                  name="a"
                  type="date"
                  className="glass-input w-full px-3 py-2 text-sm"
                  value={a}
                  aria-invalid={error === null ? undefined : true}
                  aria-describedby={error === null ? undefined : "overview-range-error"}
                  onChange={(event) => setA(event.target.value)}
                />
              </div>
            </div>

            {error !== null ? (
              <p id="overview-range-error" role="alert" className="text-sm text-danger">
                {error}
              </p>
            ) : null}

            <div className="flex flex-wrap justify-end gap-2">
              <DialogClose asChild>
                <button type="button" className="glass-button">
                  Cancel
                </button>
              </DialogClose>
              <button type="submit" className="glass-button" data-variant="accent">
                Apply range
              </button>
            </div>
          </form>
        </DialogContent>
      </DialogPortal>
    </DialogRoot>
  );
}
