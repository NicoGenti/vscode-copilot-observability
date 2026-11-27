import { useEffect, useRef, useState } from "react";

import { formatCount } from "../lib/format.ts";

/**
 * Project multi-select for the Overview filter bar (card 003 R4).
 *
 * Implementation choice: a small custom popover with native checkboxes instead
 * of a Radix primitive. `@radix-ui/react-select` is single-value, so a
 * multi-selection would need a chip/“add” layer on top of it, and
 * `ToggleGroup type="multiple"` renders every project inline, which does not
 * scale to a long project list. The custom panel is ~100 lines, uses the
 * existing glass classes, keeps every checkbox keyboard-reachable, closes on
 * outside pointer-down or Escape (returning focus to the trigger) and needs no
 * new dependency.
 *
 * Values are the exact strings sent as repeated `project=` params (a project
 * path, or `(no project)`), produced by `groupFilterValue` in `lib/sessions.ts`,
 * so the encoding matches the Sessions tab without sharing its filter state.
 */

export interface ProjectOption {
  /** One repeated `project=` value: a project path or `(no project)`. */
  value: string;
  /** Full path for display, or exactly `(no project)`. */
  label: string;
  sessionCount: number;
}

export interface ProjectMultiSelectProps {
  options: readonly ProjectOption[];
  /** Selected values, ordered by `options` when toggled. */
  selected: readonly string[];
  onChange(next: string[]): void;
}

export function ProjectMultiSelect({ options, selected, onChange }: ProjectMultiSelectProps) {
  const [open, setOpen] = useState(false);
  const wrapperRef = useRef<HTMLDivElement | null>(null);
  const triggerRef = useRef<HTMLButtonElement | null>(null);

  useEffect(() => {
    if (!open) return;

    function handlePointerDown(event: PointerEvent): void {
      const wrapper = wrapperRef.current;
      if (wrapper === null) return;
      if (event.target instanceof Node && !wrapper.contains(event.target)) setOpen(false);
    }

    function handleKeyDown(event: KeyboardEvent): void {
      if (event.key !== "Escape") return;
      setOpen(false);
      triggerRef.current?.focus();
    }

    document.addEventListener("pointerdown", handlePointerDown);
    document.addEventListener("keydown", handleKeyDown);
    return () => {
      document.removeEventListener("pointerdown", handlePointerDown);
      document.removeEventListener("keydown", handleKeyDown);
    };
  }, [open]);

  const selectedSet = new Set(selected);

  function toggle(value: string): void {
    const next = new Set(selectedSet);
    if (next.has(value)) next.delete(value);
    else next.add(value);
    // Emit in option order so the request is deterministic (no project last).
    onChange(options.filter((option) => next.has(option.value)).map((option) => option.value));
  }

  function clear(): void {
    onChange([]);
  }

  const summary =
    selected.length === 0
      ? "All projects"
      : selected.length === 1
        ? "1 project"
        : `${selected.length} projects`;

  return (
    <div ref={wrapperRef} className="relative">
      <span
        id="overview-projects-label"
        className="block text-xs font-semibold uppercase tracking-wide text-ink-muted"
      >
        Projects
      </span>
      <button
        ref={triggerRef}
        type="button"
        className="glass-input mt-1 flex min-h-9 w-64 max-w-full items-center justify-between gap-2 px-3 py-1.5 text-sm text-ink"
        aria-labelledby="overview-projects-label"
        aria-expanded={open}
        aria-controls="overview-projects-panel"
        onClick={() => setOpen((current) => !current)}
      >
        <span className="truncate">{summary}</span>
        <span aria-hidden="true">▾</span>
      </button>

      {open ? (
        <div
          id="overview-projects-panel"
          role="group"
          aria-labelledby="overview-projects-label"
          className="glass-panel absolute left-0 z-20 mt-2 max-h-72 w-80 max-w-[calc(100vw-2rem)] overflow-y-auto p-2"
        >
          <div className="mb-1 flex items-center justify-between gap-2 px-1">
            <span className="text-xs text-ink-muted">Filter by project</span>
            {selected.length > 0 ? (
              <button
                type="button"
                className="glass-button"
                data-size="sm"
                onClick={clear}
                aria-label="Clear project filter"
              >
                Clear
              </button>
            ) : null}
          </div>
          {options.length === 0 ? (
            <p className="px-1 py-2 text-sm text-ink-muted">No projects recorded yet.</p>
          ) : (
            <ul className="space-y-0.5">
              {options.map((option) => (
                <li key={option.value}>
                  <label className="flex cursor-pointer items-center gap-2 rounded-lg px-2 py-1.5 text-sm text-ink-soft hover:bg-[var(--glass-raised)]">
                    <input
                      type="checkbox"
                      className="h-4 w-4 shrink-0 accent-[var(--glass-accent)]"
                      checked={selectedSet.has(option.value)}
                      onChange={() => toggle(option.value)}
                    />
                    <span
                      className="min-w-0 flex-1 truncate font-mono text-xs"
                      title={option.label}
                    >
                      {option.label}
                    </span>
                    <span className="badge" data-tone="accent">
                      {formatCount(option.sessionCount)}
                    </span>
                  </label>
                </li>
              ))}
            </ul>
          )}
        </div>
      ) : null}
    </div>
  );
}
