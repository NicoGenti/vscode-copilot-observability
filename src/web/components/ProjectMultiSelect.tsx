import { useEffect, useRef, useState } from "react";

import { formatCount } from "../lib/format.ts";
import { filterProjectOptions, projectMatchCountLabel } from "../lib/overview.ts";

/**
 * Project multi-select for the Overview filter bar (card 003 R4, search in card
 * 004 R1).
 *
 * Implementation choice: a small custom popover with native checkboxes instead
 * of a Radix primitive. `@radix-ui/react-select` is single-value, so a
 * multi-selection would need a chip/“add” layer on top of it, and
 * `ToggleGroup type="multiple"` renders every project inline, which does not
 * scale to a long project list. The custom panel is ~130 lines, uses the
 * existing glass classes, keeps every checkbox keyboard-reachable, closes on
 * outside pointer-down or Escape (returning focus to the trigger) and needs no
 * new dependency.
 *
 * Search (card 004 R1) is a local, non-persisted query:
 * - case-insensitive substring match on the displayed path;
 * - the live match counter is Italian (`N corrispondenze`), the pinned card-004
 *   copy, while the surrounding hints stay English;
 * - `(no project)` is ALWAYS rendered, whatever the query;
 * - hiding a selected option never clears its checkbox: the checked set is
 *   `selected`, which the query never touches;
 * - the query is cleared on close (outside click, Escape, or toggling the
 *   trigger shut) so reopening always shows the full list.
 *
 * Focus is not trapped: Tab walks the input and every checkbox, and Escape
 * closes the popover. The trigger is labelled by both the visible “Projects”
 * label and the current summary (N1 backlog fix).
 *
 * Values are the exact strings sent as repeated `project=` params (a project
 * path, or `(no project)`), produced by `groupFilterValue` in `lib/sessions.ts`,
 * so the encoding matches the Sessions tab without sharing its filter state.
 *
 * Single mode (card 004 R6): the same panel is reused with `mode="single"` for
 * the Sessions tab. Options render as native radios, choosing one emits a
 * one-element array and closes the popover, and the trigger summary shows the
 * selected path. The `idPrefix`/`label`/`allLabel` props let both surfaces keep
 * unique DOM ids and surface-specific copy; their defaults are the Overview
 * contract.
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
  /** `multiple` (Overview) or `single` (Sessions). */
  mode?: "multiple" | "single";
  /** Visible label; also prefixes the trigger/panel ids. */
  label?: string;
  /** Id prefix shared by the label, summary and panel elements. */
  idPrefix?: string;
  /** Trigger summary when nothing is selected. */
  allLabel?: string;
}

export function ProjectMultiSelect({
  options,
  selected,
  onChange,
  mode = "multiple",
  label = "Projects",
  idPrefix = "overview-projects",
  allLabel = "All projects",
}: ProjectMultiSelectProps) {
  const [open, setOpen] = useState(false);
  const [query, setQuery] = useState("");
  const wrapperRef = useRef<HTMLDivElement | null>(null);
  const triggerRef = useRef<HTMLButtonElement | null>(null);

  /** Close the panel and reset the non-persisted search (pinned behaviour). */
  function collapse(): void {
    setOpen(false);
    setQuery("");
  }

  useEffect(() => {
    if (!open) return;

    function handlePointerDown(event: PointerEvent): void {
      const wrapper = wrapperRef.current;
      if (wrapper === null) return;
      if (event.target instanceof Node && !wrapper.contains(event.target)) {
        setOpen(false);
        setQuery("");
      }
    }

    function handleKeyDown(event: KeyboardEvent): void {
      if (event.key !== "Escape") return;
      setOpen(false);
      setQuery("");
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
  const search = filterProjectOptions(options, query);
  const filterActive = query.trim().length > 0;

  function toggle(value: string): void {
    const next = new Set(selectedSet);
    if (next.has(value)) next.delete(value);
    else next.add(value);
    // Emit in option order so the request is deterministic (no project last).
    onChange(options.filter((option) => next.has(option.value)).map((option) => option.value));
  }

  function choose(value: string): void {
    if (mode !== "single") {
      toggle(value);
      return;
    }
    onChange([value]);
    collapse();
  }

  function clear(): void {
    onChange([]);
  }

  const selectedLabels = options
    .filter((option) => selectedSet.has(option.value))
    .map((option) => option.label);
  const summary =
    selected.length === 0
      ? allLabel
      : mode === "single"
        ? (selectedLabels[0] ?? "1 project")
        : selected.length === 1
          ? "1 project"
          : `${selected.length} projects`;

  return (
    <div ref={wrapperRef} className="relative">
      <span
        id={`${idPrefix}-label`}
        className="block text-xs font-semibold uppercase tracking-wide text-ink-muted"
      >
        {label}
      </span>
      <button
        ref={triggerRef}
        type="button"
        className="glass-input mt-1 flex min-h-9 w-64 max-w-full items-center justify-between gap-2 px-3 py-1.5 text-sm text-ink"
        aria-labelledby={`${idPrefix}-label ${idPrefix}-summary`}
        aria-expanded={open}
        aria-controls={`${idPrefix}-panel`}
        onClick={() => {
          if (open) collapse();
          else setOpen(true);
        }}
      >
        <span id={`${idPrefix}-summary`} className="truncate">
          {summary}
        </span>
        <span aria-hidden="true">▾</span>
      </button>

      {open ? (
        <div
          id={`${idPrefix}-panel`}
          role={mode === "single" ? "radiogroup" : "group"}
          aria-labelledby={`${idPrefix}-label`}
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
            <>
              <div className="px-1">
                <label htmlFor={`${idPrefix}-search`} className="sr-only">
                  Search projects
                </label>
                <input
                  id={`${idPrefix}-search`}
                  type="search"
                  className="glass-input w-full px-2 py-1.5 text-sm"
                  placeholder="Search projects…"
                  value={query}
                  onChange={(event) => setQuery(event.target.value)}
                  autoFocus
                />
                <p className="mt-1 text-xs text-ink-muted" aria-live="polite">
                  {projectMatchCountLabel(search.matchCount)}
                </p>
              </div>

              {filterActive && search.matchCount === 0 ? (
                <p className="px-1 py-2 text-sm text-ink-muted">Nessuna corrispondenza.</p>
              ) : null}

              <ul className="space-y-0.5">
                {search.visible.map((option) => (
                  <li key={option.value}>
                    <label className="flex cursor-pointer items-center gap-2 rounded-lg px-2 py-1.5 text-sm text-ink-soft hover:bg-[var(--glass-raised)]">
                      <input
                        type={mode === "single" ? "radio" : "checkbox"}
                        name={mode === "single" ? `${idPrefix}-option` : undefined}
                        className="h-4 w-4 shrink-0 accent-[var(--glass-accent)]"
                        checked={selectedSet.has(option.value)}
                        onChange={() => choose(option.value)}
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
            </>
          )}
        </div>
      ) : null}
    </div>
  );
}
