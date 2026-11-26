/**
 * Pure session-list model: column definitions, the sort-header cycle, the
 * project-group model built from `GET /api/groups`, and the persisted
 * disclosure-set helpers.
 *
 * Boundary (DR-13): this module is HTTP- and DOM-free at import time. It never
 * calls `fetch`, and it reaches `localStorage` only through the narrow
 * {@link StorageLike} structural type, so `node:test` can load it with a fake
 * or `null` storage. Components must not touch storage themselves: they get an
 * already-bound store from {@link createExpandedProjectsStore} /
 * {@link createGroupingPreferenceStore}.
 *
 * Sorting is server-authoritative. Nothing here re-orders a fetched page.
 */

import type { GroupSummary, SessionSort, SortDirection } from "./apiTypes.ts";
import { formatCount } from "./format.ts";

/** Synthetic group key/label the server uses for sessions without a folder. */
export const NO_PROJECT_KEY = "(no project)";

/** localStorage key holding the expanded project-group keys. */
export const EXPANDED_PROJECTS_STORAGE_KEY = "vco.expandedProjects";

/** localStorage key holding the "Group by project" toggle (default OFF). */
export const GROUP_BY_PROJECT_STORAGE_KEY = "vco.groupByProject";

/** One sortable table column. `sort` is the server's `?sort=` key. */
export interface SessionColumn {
  label: string;
  sort: SessionSort;
}

/**
 * The five sortable columns, in render order. `Models` sorts on the joined
 * model ids server-side; `Session` sorts on the redacted title.
 */
export const SESSION_COLUMNS: readonly SessionColumn[] = [
  { label: "Session", sort: "title" },
  { label: "Requests", sort: "requestCount" },
  { label: "Models", sort: "model" },
  { label: "Last activity", sort: "lastActivityAt" },
  { label: "Tokens", sort: "tokens" },
];

/** Active sort state; `null` means the server's default order. */
export interface SessionSortState {
  sort: SessionSort;
  direction: SortDirection;
}

/** Value accepted by a `th`'s `aria-sort` attribute. */
export type AriaSort = "ascending" | "descending" | "none";

/**
 * Toggle cycle for a sortable header (documented UX decision):
 *
 * 1. first click on a column: ascending;
 * 2. second click on the same column: descending;
 * 3. third click: clears the sort, returning to the server default
 *    (`lastActivityAt` desc, v1 order).
 *
 * Clicking a different column always starts at ascending. Clearing removes the
 * `sort`/`direction` params entirely instead of re-sending the default, so the
 * v1 normalized order stays byte-for-byte intact for clients that never sort.
 */
export function nextSortState(
  current: SessionSortState | null,
  sort: SessionSort,
): SessionSortState | null {
  if (current === null || current.sort !== sort) return { sort, direction: "asc" };
  return current.direction === "asc" ? { sort, direction: "desc" } : null;
}

/** `aria-sort` for one header: only the active column is ascending/descending. */
export function ariaSortFor(
  current: SessionSortState | null,
  sort: SessionSort,
): AriaSort {
  if (current === null || current.sort !== sort) return "none";
  return current.direction === "asc" ? "ascending" : "descending";
}

/**
 * Token cell text: a numeric count for any finite number (including `0`) and an
 * em dash only when the session reported no usage (`tokenTotal === null`).
 * This replaces the v1 `hasTokenUsage` "usage/none" badge; the API field stays
 * available for other surfaces.
 */
export function tokenCellLabel(tokenTotal: number | null): string {
  return tokenTotal === null ? "—" : formatCount(tokenTotal);
}

/** Server group summary enriched with the UI's stable key/label. */
export interface ProjectGroup {
  /** Stable disclosure key: the project path, or {@link NO_PROJECT_KEY}. */
  key: string;
  /** Full path shown verbatim, or exactly `(no project)`. */
  label: string;
  projectPath: string | null;
  sessionCount: number;
  firstActivityAt: number | null;
  lastActivityAt: number | null;
  /** Ids in the group, copied so the model never aliases the response. */
  sessionIds: string[];
}

/** Group key for a resolved folder or the synthetic no-project bucket. */
export function sessionGroupKey(projectPath: string | null): string {
  return projectPath ?? NO_PROJECT_KEY;
}

/** Value to send as `?project=` for one group (path or the synthetic key). */
export function groupFilterValue(group: Pick<ProjectGroup, "projectPath">): string {
  return sessionGroupKey(group.projectPath);
}

function compareGroups(left: ProjectGroup, right: ProjectGroup): number {
  // `(no project)` is always last, whatever the sort state is: the accordion is
  // a navigation index, not a sorted data view.
  if (left.projectPath === null && right.projectPath === null) {
    return left.key.localeCompare(right.key);
  }
  if (left.projectPath === null) return 1;
  if (right.projectPath === null) return -1;
  return left.projectPath.localeCompare(right.projectPath) || left.key.localeCompare(right.key);
}

/**
 * Build the accordion model from `GET /api/groups`.
 *
 * Ordering: `projectPath` ascending, `(no project)` last, ties by key. A null
 * path always gets the synthetic `(no project)` key/label even if the server
 * sent something else. Groups with zero sessions are kept (defensive render); the
 * input array is never mutated or re-ordered.
 */
export function buildProjectGroups(groups: readonly GroupSummary[]): ProjectGroup[] {
  const model: ProjectGroup[] = groups.map((group) => {
    const projectPath = group.projectPath;
    const key =
      projectPath === null
        ? NO_PROJECT_KEY
        : group.key.length > 0
          ? group.key
          : projectPath;
    return {
      key,
      label: sessionGroupKey(projectPath),
      projectPath,
      sessionCount: group.sessionCount,
      firstActivityAt: group.firstActivityAt,
      lastActivityAt: group.lastActivityAt,
      sessionIds: [...group.sessionIds],
    };
  });
  return model.sort(compareGroups);
}

/** Minimal browser-storage surface this module needs. */
export interface StorageLike {
  getItem(key: string): string | null;
  setItem(key: string, value: string): void;
}

/**
 * The host's `localStorage`, or `null` when storage is missing or blocked. The
 * property access itself can throw in some privacy modes, so it is guarded.
 */
export function resolveLocalStorage(): StorageLike | null {
  try {
    const scope = globalThis as unknown as { localStorage?: StorageLike | null };
    return scope.localStorage ?? null;
  } catch {
    return null;
  }
}

/** Parse a stored expanded-set value tolerantly: bad JSON yields an empty set. */
export function parseExpandedProjects(raw: string | null): Set<string> {
  if (raw === null || raw.length === 0) return new Set();
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    return new Set();
  }
  if (!Array.isArray(parsed)) return new Set();
  const keys = new Set<string>();
  for (const entry of parsed) {
    if (typeof entry === "string" && entry.length > 0) keys.add(entry);
  }
  return keys;
}

/** Deterministic serialised form (sorted keys) for stable storage diffs. */
export function serializeExpandedProjects(expanded: ReadonlySet<string>): string {
  return JSON.stringify([...expanded].sort());
}

/** Immutable toggle used by the component and covered by the unit tests. */
export function toggleExpandedProject(
  current: ReadonlySet<string>,
  key: string,
): Set<string> {
  const next = new Set(current);
  if (next.has(key)) next.delete(key);
  else next.add(key);
  return next;
}

/** Load/save port for the expanded project set. */
export interface ExpandedProjectsStore {
  read(): Set<string>;
  write(expanded: ReadonlySet<string>): void;
}

/**
 * Bind the expanded-set persistence to one storage handle.
 *
 * Tolerant by construction: a blocked/throwing storage (or `null`, as in
 * `node:test` or a private window) degrades to an in-memory set, so disclosure
 * still works for the current page. `write` updates the in-memory copy first and
 * never throws.
 */
export function createExpandedProjectsStore(
  storage: StorageLike | null | undefined = undefined,
): ExpandedProjectsStore {
  const target = storage === undefined ? resolveLocalStorage() : storage;
  const memory = new Set<string>();

  return {
    read(): Set<string> {
      if (target !== null) {
        try {
          const raw = target.getItem(EXPANDED_PROJECTS_STORAGE_KEY);
          if (raw !== null) return parseExpandedProjects(raw);
        } catch {
          // Fall through to the in-memory copy.
        }
      }
      return new Set(memory);
    },
    write(expanded: ReadonlySet<string>): void {
      memory.clear();
      for (const key of expanded) memory.add(key);
      if (target === null) return;
      try {
        target.setItem(
          EXPANDED_PROJECTS_STORAGE_KEY,
          serializeExpandedProjects(expanded),
        );
      } catch {
        // Preferences are best-effort; the in-memory copy already has the value.
      }
    },
  };
}

/** Load/save port for the "Group by project" toggle. */
export interface GroupingPreferenceStore {
  read(): boolean;
  write(enabled: boolean): void;
}

/**
 * Bind the grouping toggle to one storage handle. The default is OFF so the
 * v1 plain paged table is the first view a user sees; the choice persists under
 * {@link GROUP_BY_PROJECT_STORAGE_KEY} and falls back to an in-memory boolean when
 * storage is blocked.
 */
export function createGroupingPreferenceStore(
  storage: StorageLike | null | undefined = undefined,
): GroupingPreferenceStore {
  const target = storage === undefined ? resolveLocalStorage() : storage;
  let memory = false;

  return {
    read(): boolean {
      if (target !== null) {
        try {
          const raw = target.getItem(GROUP_BY_PROJECT_STORAGE_KEY);
          if (raw !== null) return raw === "true";
        } catch {
          // Fall through to the in-memory copy.
        }
      }
      return memory;
    },
    write(enabled: boolean): void {
      memory = enabled;
      if (target === null) return;
      try {
        target.setItem(GROUP_BY_PROJECT_STORAGE_KEY, enabled ? "true" : "false");
      } catch {
        // Best-effort.
      }
    },
  };
}
