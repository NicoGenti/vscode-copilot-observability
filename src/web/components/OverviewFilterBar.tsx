import { useMemo, useState } from "react";

import type { GroupSummary } from "../lib/apiTypes.ts";
import {
  defaultOverviewFilters,
  isRollingPresetId,
  TIME_RANGE_PRESETS,
  type OverviewFilters,
  type TimeRangePresetId,
  type TimeRangeSelection,
} from "../lib/overview.ts";
import { buildProjectGroups, groupFilterValue } from "../lib/sessions.ts";
import { CustomRangeDialog } from "./CustomRangeDialog.tsx";
import { ProjectMultiSelect, type ProjectOption } from "./ProjectMultiSelect.tsx";

/**
 * Overview global filter bar (card 003 R3/R4).
 *
 * - Time range: the preset control maps client-side to `from`/`to` (see
 *   `lib/overview.ts`); `Custom…` opens the Radix date dialog; `All time`
 *   clears the range so the request has no params.
 * - Projects: multi-select over `GET /api/groups`, using `groupFilterValue` so
 *   the repeated `project=` values match the Sessions tab encoding. Zero
 *   selected means no project filter. State belongs to the Overview surface and
 *   never touches the Sessions tab filter.
 * - A `/api/metrics` 400 filter code renders as an inline `role="alert"` banner
 *   right under the controls, so a rejected request is never console-only.
 */
export interface OverviewFilterBarProps {
  groups: readonly GroupSummary[];
  filters: OverviewFilters;
  filterError: string | null;
  onChange(filters: OverviewFilters): void;
}

function presetValueFor(range: TimeRangeSelection): TimeRangePresetId {
  if (range.kind === "rolling") return range.preset;
  if (range.kind === "custom") return "custom";
  return "all";
}

/** Dialog prefill: the active custom range, else a 30-day UTC window. */
function customInputDefaults(filters: OverviewFilters): { from: string; to: string } {
  if (filters.range.kind === "custom") {
    return { from: filters.range.from, to: filters.range.to };
  }
  const now = new Date();
  const to = now.toISOString().slice(0, 10);
  const from = new Date(now.getTime() - 30 * 86_400_000).toISOString().slice(0, 10);
  return { from, to };
}

export function OverviewFilterBar({ groups, filters, filterError, onChange }: OverviewFilterBarProps) {
  const [customOpen, setCustomOpen] = useState(false);

  const options = useMemo<ProjectOption[]>(
    () =>
      buildProjectGroups(groups).map((group) => ({
        value: groupFilterValue(group),
        label: group.label,
        sessionCount: group.sessionCount,
      })),
    [groups],
  );

  const presetValue = presetValueFor(filters.range);
  const active = filters.range.kind !== "all" || filters.projects.length > 0;

  function selectPreset(value: string): void {
    if (value === "all") {
      onChange({ ...filters, range: { kind: "all" } });
      return;
    }
    if (value === "custom") {
      setCustomOpen(true);
      return;
    }
    if (isRollingPresetId(value)) {
      onChange({ ...filters, range: { kind: "rolling", preset: value } });
    }
  }

  function applyCustom(range: { from: string; to: string }): void {
    onChange({
      ...filters,
      range: { kind: "custom", from: range.from, to: range.to },
    });
  }

  return (
    // `.glass-panel` (backdrop-filter) creates a stacking context; a positioned
    // layer keeps this panel above the later KPI cards so the Projects dropdown
    // overlays them instead of being painted underneath.
    <section className="glass-panel relative z-30 p-4" aria-label="Metrics filters">
      <div className="flex flex-wrap items-end gap-3">
        <div>
          <label
            htmlFor="overview-range-preset"
            className="block text-xs font-semibold uppercase tracking-wide text-ink-muted"
          >
            Time range
          </label>
          <select
            id="overview-range-preset"
            className="glass-input mt-1 min-h-9 px-3 py-1.5 text-sm text-ink"
            value={presetValue}
            onChange={(event) => selectPreset(event.target.value)}
          >
            {TIME_RANGE_PRESETS.map((preset) => (
              <option key={preset.id} value={preset.id}>
                {preset.label}
              </option>
            ))}
          </select>
        </div>

        {filters.range.kind === "custom" ? (
          <button
            type="button"
            className="glass-button"
            data-size="sm"
            aria-label="Edit custom time range"
            onClick={() => setCustomOpen(true)}
          >
            Edit range…
          </button>
        ) : null}

        <ProjectMultiSelect
          options={options}
          selected={filters.projects}
          onChange={(projects) => onChange({ ...filters, projects })}
        />

        {active ? (
          <button
            type="button"
            className="glass-button"
            data-size="sm"
            onClick={() => onChange(defaultOverviewFilters())}
          >
            Clear filters
          </button>
        ) : null}
      </div>

      {filterError !== null ? (
        <p
          role="alert"
          className="toast glass-raised mt-3 px-3 py-2 text-sm text-danger"
          data-tone="error"
        >
          {filterError}
        </p>
      ) : null}

      <CustomRangeDialog
        open={customOpen}
        initial={customInputDefaults(filters)}
        onOpenChange={setCustomOpen}
        onApply={applyCustom}
      />
    </section>
  );
}
