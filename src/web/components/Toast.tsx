import type { ReactNode } from "react";

/** Visual tone of an inline banner; `error` is announced as an alert. */
export type ToastTone = "error" | "success" | "info";

export interface ToastProps {
  tone: ToastTone;
  children: ReactNode;
  /** Optional dismiss control; omit for persistent banners. */
  onDismiss?: () => void;
}

/** Inline glass banner used for every fetch/export failure (never `alert()`). */
export function Toast({ tone, children, onDismiss }: ToastProps) {
  return (
    <div
      className="toast glass-raised flex items-start justify-between gap-3 px-4 py-3"
      data-tone={tone}
      role={tone === "error" ? "alert" : "status"}
      aria-live={tone === "error" ? "assertive" : "polite"}
    >
      <div className="text-sm leading-relaxed text-ink">{children}</div>
      {onDismiss !== undefined ? (
        <button
          type="button"
          className="glass-button"
          data-size="sm"
          onClick={onDismiss}
          aria-label="Dismiss message"
        >
          Dismiss
        </button>
      ) : null}
    </div>
  );
}
