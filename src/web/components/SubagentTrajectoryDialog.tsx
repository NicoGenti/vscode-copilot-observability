import type { ReactNode } from "react";
import {
  Close as DialogClose,
  Content as DialogContent,
  Description as DialogDescription,
  Overlay as DialogOverlay,
  Portal as DialogPortal,
  Root as DialogRoot,
  Title as DialogTitle,
} from "@radix-ui/react-dialog";

export interface SubagentTrajectoryDialogProps {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  /** Display label only (`displayName ?? name ?? "subagent"`); never a structural id (DR-2). */
  label: string;
  /** Card 022 P3: close the modal, open the Trajectory tab and apply the agent filter. */
  onOpenTrajectory: () => void;
  /** False when the event carries no agent attribution: the link is disabled (card 022 review). */
  hasAgentAttribution: boolean;
  children: ReactNode;
}

/**
 * Card 022 P2: viewport-sized modal for one CLI subagent's trajectory.
 *
 * Radix owns the focus trap, Escape handling and background inertness; the
 * `dialog-content-wide` variant is tokens-only. The body is supplied by the
 * owner from already-loaded detail data — this component never fetches, and
 * never renders structural ids or paths (DR-2).
 */
export function SubagentTrajectoryDialog({
  open,
  onOpenChange,
  label,
  onOpenTrajectory,
  hasAgentAttribution,
  children,
}: SubagentTrajectoryDialogProps) {
  return (
    <DialogRoot open={open} onOpenChange={onOpenChange}>
      <DialogPortal>
        <DialogOverlay className="dialog-overlay" />
        <DialogContent className="dialog-content dialog-content-wide glass-panel">
          <div className="flex flex-wrap items-start justify-between gap-3">
            <div className="min-w-0">
              <DialogTitle className="truncate text-lg font-semibold text-ink">{label}</DialogTitle>
              <DialogDescription className="mt-1 text-sm text-ink-soft">
                Requests attributed to this subagent in the parent session.
              </DialogDescription>
            </div>
            <div className="flex flex-wrap items-center gap-2">
              <button
                type="button"
                className="glass-button"
                data-size="sm"
                onClick={onOpenTrajectory}
                disabled={!hasAgentAttribution}
                title={hasAgentAttribution ? undefined : "No agent attribution recorded"}
              >
                Open in Trajectory
              </button>
              <DialogClose asChild>
                <button type="button" className="glass-button" data-size="sm">
                  Close
                </button>
              </DialogClose>
            </div>
          </div>
          <div className="mt-4">{children}</div>
        </DialogContent>
      </DialogPortal>
    </DialogRoot>
  );
}
