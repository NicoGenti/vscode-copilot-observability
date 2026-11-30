import { useEffect, useId, useMemo, useRef, useState } from "react";

import type { ApiClient, SessionsQuery } from "../lib/api.ts";
import type { RedactedSession, SessionsPage, SessionSort } from "../lib/apiTypes.ts";
import { errorMessage, formatCount, formatTimestamp } from "../lib/format.ts";
import {
  ariaSortFor,
  buildProjectGroups,
  createExpandedProjectsStore,
  createGroupingPreferenceStore,
  createSessionsProjectPreferenceStore,
  groupFilterValue,
  nextSortState,
  projectGroupsCaption,
  projectFilterOptions,
  reconcileSessionsProject,
  SESSION_COLUMNS,
  tokenCellLabel,
  toggleExpandedProject,
  visibleProjectGroups,
  type ProjectGroup,
  type SessionSortState,
} from "../lib/sessions.ts";
import { pageBounds } from "../lib/trajectory.ts";
import { ProjectMultiSelect } from "./ProjectMultiSelect.tsx";
import { Toast } from "./Toast.tsx";

/** Page size required by the phase spec. */
export const SESSION_PAGE_SIZE = 50;

/**
 * Session list: a paged table (cards under `md`) with sortable columns and an
 * optional project-group accordion.
 *
 * UX decisions recorded for card 002 Phase 5:
 *
 * - **Sort cycle** (`nextSortState` in `lib/sessions.ts`): first click on a
 *   column sorts ascending, the second flips to descending, the third clears
 *   the sort and returns to the server's default order (`lastActivityAt` desc,
 *   the v1 order). Clicking a different column restarts at ascending. The fetch
 *   always sends `sort`/`direction` to the server; a fetched page is never
 *   re-sorted client-side.
 * - **Grouping default**: OFF, so the v1 plain paged table is the first view.
 *   The "Group by project" toggle persists under `vco.groupByProject`.
 * - **Group → filter model**: expanding a group loads that project's first page
 *   with `sessions({ project })`; the "View project" action applies the same
 *   `project=` filter to the flat table, where server paging stays
 *   authoritative. Group order always follows `projectPath` asc with
 *   `(no project)` last, regardless of the table's sort state (the accordion is
 *   a navigation index).
 * - **Grouped-view refinements** (card 003 Phase 3): the card list lives in a
 *   focusable scroll region capped at ~10 collapsed header rows
 *   (`.project-group-region`) with a "N progetti" caption; while a filter is
 *   active only the matching group card is rendered (`visibleProjectGroups`),
 *   and "Clear filter" restores the full list with the region scrolled back to
 *   the top.
 * - **Header action row** (card 004 R5): "View project" moved INTO the header
 *   row, between the path label and the counts, as a standalone sibling of the
 *   header toggle (`stopPropagation` preserved). The toggle keeps its own
 *   `aria-expanded`/`aria-controls`; keyboard order is toggle → action.
 * - **Project selector** (card 004 R6): one `ProjectMultiSelect` in `single`
 *   mode reads/writes the same `projectFilter` the flat table, group cards and
 *   "Clear filter" use, persisted under `vco.sessionsProject`. The grouped view
 *   narrows through `visibleProjectGroups`; the flat view sends `project=` to
 *   the server. A stored project missing from `/api/groups` falls back to no
 *   selection (B14).
 * - **Mobile**: the sortable header row lives inside the `hidden md:block`
 *   table, so it is desktop-only; the card layout keeps the same sorted data.
 * - **Tokens**: numeric `formatCount(tokenTotal)`; the em dash appears only when
 *   `tokenTotal === null` (`0` renders `0`). This replaces the v1
 *   `hasTokenUsage` badge.
 *
 * Disclosure state is read/written only through `lib/sessions.ts` stores; this
 * component never touches browser storage itself.
 */
export function SessionList({ client, onSelect }: SessionListProps) {
  const panelPrefix = useId();
  const groupRegionRef = useRef<HTMLDivElement | null>(null);
  const expandedStore = useMemo(() => createExpandedProjectsStore(), []);
  const groupingStore = useMemo(() => createGroupingPreferenceStore(), []);
  const projectStore = useMemo(() => createSessionsProjectPreferenceStore(), []);

  const [page, setPage] = useState(1);
  const [sortState, setSortState] = useState<SessionSortState | null>(null);
  const [groupByProject, setGroupByProject] = useState(() => groupingStore.read());
  const [expandedProjects, setExpandedProjects] = useState<ReadonlySet<string>>(
    () => expandedStore.read(),
  );
  const [projectFilter, setProjectFilter] = useState<string | null>(() => projectStore.read());
  const projectFilterRef = useRef<string | null>(projectFilter);
  const [reloadKey, setReloadKey] = useState(0);
  const [state, setState] = useState<ListState>({ status: "loading", page: null, error: null });
  const [groupsState, setGroupsState] = useState<GroupsState>({
    status: "idle",
    groups: [],
    error: null,
  });

  useEffect(() => {
    let cancelled = false;
    setState({ status: "loading", page: null, error: null });
    const query: SessionsQuery = { page, pageSize: SESSION_PAGE_SIZE };
    if (sortState !== null) {
      query.sort = sortState.sort;
      query.direction = sortState.direction;
    }
    if (projectFilter !== null) query.project = projectFilter;
    client
      .sessions(query)
      .then((payload) => {
        if (!cancelled) setState({ status: "ready", page: payload, error: null });
      })
      .catch((error: unknown) => {
        if (!cancelled) setState({ status: "error", page: null, error: errorMessage(error) });
      });
    return () => {
      cancelled = true;
    };
  }, [client, page, sortState, projectFilter, reloadKey]);

  // Mirror the filter into a ref so the group-load reconciliation below can
  // read the latest value without re-running (and refetching) on every click.
  useEffect(() => {
    projectFilterRef.current = projectFilter;
  }, [projectFilter]);

  useEffect(() => {
    // Groups are fetched in BOTH views: the grouped accordion renders them and
    // the single-project selector needs their labels/values. The selector is
    // visible whether or not "Group by project" is active (card 004 R6).
    let cancelled = false;
    setGroupsState({ status: "loading", groups: [], error: null });
    client
      .groups()
      .then((groups) => {
        if (cancelled) return;
        const model = buildProjectGroups(groups);
        setGroupsState({ status: "ready", groups: model, error: null });
        // B14: drop a persisted project that this scan no longer reports, so
        // both views fall back to no selection instead of filtering to empty.
        const known = model.map((group) => groupFilterValue(group));
        const resolved = reconcileSessionsProject(projectFilterRef.current, known);
        if (resolved !== projectFilterRef.current) {
          projectFilterRef.current = resolved;
          setProjectFilter(resolved);
          projectStore.write(resolved);
        }
      })
      .catch((error: unknown) => {
        if (!cancelled) {
          setGroupsState({ status: "error", groups: [], error: errorMessage(error) });
        }
      });
    return () => {
      cancelled = true;
    };
  }, [client, projectStore, reloadKey]);

  const payload = state.page;
  const bounds = boundsFor(payload, page);
  // R7: while a project filter is active the accordion renders ONLY that group
  // card; the caption below still reports the total group count.
  const visibleGroups = visibleProjectGroups(groupsState.groups, projectFilter);
  const projectOptions = useMemo(
    () => projectFilterOptions(groupsState.groups),
    [groupsState.groups],
  );

  function retry(): void {
    setState({ status: "loading", page: null, error: null });
    setReloadKey((key) => key + 1);
  }

  function toggleSort(sort: SessionSort): void {
    setSortState((current) => nextSortState(current, sort));
    setPage(1);
  }

  function toggleGrouping(): void {
    const next = !groupByProject;
    setGroupByProject(next);
    groupingStore.write(next);
    // The single-project selector stays visible in both views, so the filter
    // survives the accordion toggle instead of silently changing the table.
  }

  function toggleGroup(key: string): void {
    const next = toggleExpandedProject(expandedProjects, key);
    setExpandedProjects(next);
    expandedStore.write(next);
  }

  /** Bring the group region back to its first row (R7 clear/select behaviour). */
  function resetGroupRegionScroll(): void {
    const region = groupRegionRef.current;
    if (region !== null) region.scrollTop = 0;
  }

  /**
   * ONE source of truth for the Sessions project filter (card 004 R6): the
   * selector, the group-card "View project" action and "Clear filter" all write
   * this same state and persist it under `vco.sessionsProject`.
   */
  function applyProjectFilter(next: string | null): void {
    setProjectFilter(next);
    projectFilterRef.current = next;
    projectStore.write(next);
    setPage(1);
    resetGroupRegionScroll();
  }

  function filterByProject(group: ProjectGroup): void {
    applyProjectFilter(groupFilterValue(group));
  }

  function clearProjectFilter(): void {
    applyProjectFilter(null);
  }

  return (
    <section className="space-y-3" aria-labelledby="sessions-title">
      <div className="flex flex-wrap items-end justify-between gap-3">
        <div>
          <h2 id="sessions-title" className="text-lg font-semibold text-ink">
            Sessions
          </h2>
          <p className="text-xs text-ink-muted">
            {payload === null
              ? "Loading session list…"
              : `${formatCount(payload.total)} sessions · page ${bounds.page} of ${bounds.pageCount}`}
          </p>
        </div>
        <div className="flex flex-wrap items-end gap-2">
          <ProjectMultiSelect
            mode="single"
            idPrefix="sessions-projects"
            label="Project"
            allLabel="All projects"
            options={projectOptions}
            selected={projectFilter === null ? [] : [projectFilter]}
            onChange={(next) => applyProjectFilter(next[0] ?? null)}
          />
          <div className="flex flex-wrap items-center gap-2">
            <button
              type="button"
              className="glass-button"
              data-size="sm"
              aria-pressed={groupByProject}
              onClick={toggleGrouping}
            >
              Group by project
            </button>
            <button
              type="button"
              className="glass-button"
              data-size="sm"
              onClick={() => setPage((current) => Math.max(1, current - 1))}
              disabled={state.status === "loading" || !bounds.hasPrev}
            >
              Previous
            </button>
            <button
              type="button"
              className="glass-button"
              data-size="sm"
              onClick={() => setPage((current) => current + 1)}
              disabled={state.status === "loading" || !bounds.hasNext}
            >
              Next
            </button>
          </div>
        </div>
      </div>

      {projectFilter !== null ? (
        <div className="glass-raised flex flex-wrap items-center justify-between gap-2 px-3 py-2 text-xs text-ink-soft">
          <span className="min-w-0 truncate" title={projectFilter}>
            Filtered by project: <span className="font-mono">{projectFilter}</span>
          </span>
          <button
            type="button"
            className="glass-button"
            data-size="sm"
            onClick={clearProjectFilter}
          >
            Clear filter
          </button>
        </div>
      ) : null}

      {groupByProject ? (
        <div className="space-y-2">
          <div className="flex flex-wrap items-baseline justify-between gap-2">
            <h3 className="text-sm font-semibold text-ink">Projects</h3>
            <p className="text-xs text-ink-muted">
              {groupsState.status === "ready"
                ? `${projectGroupsCaption(groupsState.groups.length)} · `
                : null}
              Sorted by project path; “(no project)” last.
            </p>
          </div>

          {groupsState.status === "loading" ? (
            <div className="glass-panel p-4">
              <p className="text-sm text-ink-soft" role="status">
                Loading project groups…
              </p>
            </div>
          ) : null}

          {groupsState.status === "error" ? (
            <Toast tone="error">
              Could not load project groups: {groupsState.error ?? "request failed"}.
            </Toast>
          ) : null}

          {groupsState.status === "ready" && groupsState.groups.length === 0 ? (
            <p className="text-sm text-ink-muted">No project groups found.</p>
          ) : null}

          {groupsState.status === "ready" && visibleGroups.length > 0 ? (
            // Focusable scroll region, not a list role: the <ul> keeps list
            // semantics while the wrapper owns the ~10-row cap and scrollbar.
            <div
              ref={groupRegionRef}
              className="project-group-region"
              role="region"
              aria-label="Project groups"
              tabIndex={0}
            >
              <ul className="space-y-2">
                {visibleGroups.map((group, index) => {
                  const panelId = `${panelPrefix}-group-${index}`;
                  const expanded = expandedProjects.has(group.key);
                  const filtering = projectFilter === groupFilterValue(group);
                  return (
                    <li key={group.key} className="glass-raised overflow-hidden">
                      <div className="flex flex-wrap items-center gap-2 px-4 py-3">
                        {/*
                         * Header CONTENT row: the toggle owns only the path and
                         * its disclosure state; the action and counts are
                         * siblings. Keyboard order is toggle → action.
                         */}
                        <button
                          type="button"
                          className="flex min-w-0 flex-1 items-center gap-2 text-left transition-colors hover:text-ink"
                          aria-expanded={expanded}
                          aria-controls={panelId}
                          onClick={() => toggleGroup(group.key)}
                        >
                          <span aria-hidden="true" className="text-ink-muted">
                            {expanded ? "▾" : "▸"}
                          </span>
                          <span
                            className="min-w-0 truncate font-medium text-ink"
                            title={group.label}
                          >
                            {group.label}
                          </span>
                        </button>

                        {/*
                         * R5/R6: the action is a STANDALONE button between the
                         * path label and the counts, never nested in the
                         * toggle. stopPropagation stays as belt-and-braces so
                         * a future wrapper can never make this click toggle
                         * the accordion.
                         */}
                        <button
                          type="button"
                          data-action="view-project"
                          className="glass-button shrink-0"
                          data-size="sm"
                          onClick={(event) => {
                            event.stopPropagation();
                            filterByProject(group);
                          }}
                        >
                          {filtering ? "Filtering project" : "View project"}
                        </button>

                        <span className="flex flex-wrap items-center gap-x-3 gap-y-1 text-xs text-ink-muted sm:ml-auto">
                          <span>{formatCount(group.sessionCount)} sessions</span>
                          {group.firstActivityAt !== null ? (
                            <span>first {formatTimestamp(group.firstActivityAt)}</span>
                          ) : null}
                          {group.lastActivityAt !== null ? (
                            <span>last {formatTimestamp(group.lastActivityAt)}</span>
                          ) : null}
                        </span>
                      </div>

                      {expanded ? (
                        <div
                          id={panelId}
                          role="region"
                          aria-label={`${group.label} sessions`}
                          className="border-t border-hairline px-4 pb-3 pt-2"
                        >
                          <p className="mb-2 text-xs text-ink-muted">
                            First page of {formatCount(group.sessionCount)} sessions.
                          </p>
                          <ProjectGroupSessions
                            client={client}
                            group={group}
                            sortState={sortState}
                            onSelect={onSelect}
                          />
                        </div>
                      ) : null}
                    </li>
                  );
                })}
              </ul>
            </div>
          ) : null}

          {groupsState.status === "ready" &&
          groupsState.groups.length > 0 &&
          visibleGroups.length === 0 ? (
            <p className="text-sm text-ink-muted">
              No project group matches the current filter.
            </p>
          ) : null}
        </div>
      ) : null}

      {state.status === "loading" ? (
        <div className="glass-panel p-6">
          <p className="text-sm text-ink-soft" role="status">
            Loading sessions…
          </p>
        </div>
      ) : null}

      {state.status === "error" ? (
        <div className="space-y-3">
          <Toast tone="error">Could not load sessions: {state.error ?? "request failed"}.</Toast>
          <button type="button" className="glass-button" data-size="sm" onClick={retry}>
            Retry
          </button>
        </div>
      ) : null}

      {state.status === "ready" && payload !== null && payload.total === 0 ? (
        <div className="glass-panel p-6">
          <p className="text-sm font-medium text-ink">No sessions found.</p>
          <p className="mt-1 text-sm text-ink-muted">
            Run the scanner against a VS Code profile with Copilot chat history to populate this
            list.
          </p>
        </div>
      ) : null}

      {state.status === "ready" && payload !== null && payload.total > 0 ? (
        <>
          <div className="glass-panel hidden overflow-hidden md:block">
            <table className="w-full border-collapse text-left text-sm">
              <caption className="sr-only">
                Copilot chat sessions; column headers sort through the server
              </caption>
              <thead>
                <tr className="border-b border-hairline text-xs uppercase tracking-wide text-ink-muted">
                  {SESSION_COLUMNS.map((column) => (
                    <th
                      key={column.sort}
                      scope="col"
                      className="px-4 py-3 font-semibold"
                      aria-sort={ariaSortFor(sortState, column.sort)}
                    >
                      <button
                        type="button"
                        className="inline-flex items-center gap-1 uppercase tracking-wide text-ink-muted transition-colors hover:text-ink"
                        title={`Sort by ${column.label}`}
                        aria-pressed={sortState?.sort === column.sort}
                        onClick={() => toggleSort(column.sort)}
                      >
                        <span>{column.label}</span>
                        <span aria-hidden="true">{sortIndicator(sortState, column.sort)}</span>
                      </button>
                    </th>
                  ))}
                </tr>
              </thead>
              <tbody>
                {payload.sessions.map((session) => (
                  <tr
                    key={session.id}
                    className="border-b border-hairline last:border-b-0 align-top transition-colors hover:bg-glass-raised"
                  >
                    <td className="px-4 py-3">
                      <button
                        type="button"
                        className="text-left font-medium text-ink hover:text-accent-soft"
                        onClick={() => onSelect(session.id)}
                      >
                        {session.title}
                      </button>
                      <p className="mt-0.5 font-mono text-[0.7rem] text-ink-muted">
                        workspace {session.workspaceHash}
                      </p>
                    </td>
                    <td className="px-4 py-3 text-ink-soft">{formatCount(session.requestCount)}</td>
                    <td className="max-w-[16rem] truncate px-4 py-3 text-ink-soft">
                      {modelSummary(session)}
                    </td>
                    <td className="whitespace-nowrap px-4 py-3 text-ink-soft">
                      {formatTimestamp(session.lastActivityAt)}
                    </td>
                    <td className="px-4 py-3 tabular-nums text-ink-soft">
                      {tokenCellLabel(session.tokenTotal)}
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>

          <ul className="grid grid-cols-1 gap-3 md:hidden">
            {payload.sessions.map((session) => (
              <li key={session.id}>
                <button
                  type="button"
                  className="glass-raised w-full p-4 text-left"
                  onClick={() => onSelect(session.id)}
                >
                  <span className="block font-medium text-ink">{session.title}</span>
                  <span className="mt-1 block font-mono text-[0.7rem] text-ink-muted">
                    workspace {session.workspaceHash}
                  </span>
                  <span className="mt-2 block text-xs text-ink-soft">
                    {formatCount(session.requestCount)} requests ·{" "}
                    {formatTimestamp(session.lastActivityAt)}
                  </span>
                  <span className="mt-1 block text-xs text-ink-muted">
                    {tokenCellLabel(session.tokenTotal)} tokens
                  </span>
                  <span className="mt-1 block truncate text-xs text-ink-muted">
                    {modelSummary(session)}
                  </span>
                </button>
              </li>
            ))}
          </ul>
        </>
      ) : null}
    </section>
  );
}

interface SessionListProps {
  client: ApiClient;
  onSelect: (sessionId: string) => void;
}

interface ListState {
  status: "loading" | "ready" | "error";
  page: SessionsPage | null;
  error: string | null;
}

interface GroupsState {
  status: "idle" | "loading" | "ready" | "error";
  groups: ProjectGroup[];
  error: string | null;
}

interface GroupPageState {
  status: "loading" | "ready" | "error";
  page: SessionsPage | null;
  error: string | null;
}

function modelSummary(session: RedactedSession): string {
  return session.modelIds.length > 0 ? session.modelIds.join(", ") : "—";
}

/** Arrow only for the active column (aria-sort carries the real semantics). */
function sortIndicator(state: SessionSortState | null, sort: SessionSort): string {
  const mode = ariaSortFor(state, sort);
  if (mode === "ascending") return "▲";
  if (mode === "descending") return "▼";
  return "";
}

interface ProjectGroupSessionsProps {
  client: ApiClient;
  group: ProjectGroup;
  sortState: SessionSortState | null;
  onSelect: (sessionId: string) => void;
}

/**
 * First page of one project's sessions, fetched on expand with `?project=`.
 * This is the "pagination inside the group" model: the server slices, and
 * "View project" promotes the same filter to the flat table for full paging.
 */
function ProjectGroupSessions({ client, group, sortState, onSelect }: ProjectGroupSessionsProps) {
  const project = groupFilterValue(group);
  const [state, setState] = useState<GroupPageState>({
    status: "loading",
    page: null,
    error: null,
  });

  useEffect(() => {
    let cancelled = false;
    setState({ status: "loading", page: null, error: null });
    const query: SessionsQuery = { page: 1, pageSize: SESSION_PAGE_SIZE, project };
    if (sortState !== null) {
      query.sort = sortState.sort;
      query.direction = sortState.direction;
    }
    client
      .sessions(query)
      .then((payload) => {
        if (!cancelled) setState({ status: "ready", page: payload, error: null });
      })
      .catch((error: unknown) => {
        if (!cancelled) setState({ status: "error", page: null, error: errorMessage(error) });
      });
    return () => {
      cancelled = true;
    };
  }, [client, project, sortState]);

  if (state.status === "loading") {
    return (
      <p className="text-sm text-ink-soft" role="status">
        Loading project sessions…
      </p>
    );
  }

  if (state.status === "error") {
    return (
      <p className="text-sm text-ink-soft" role="alert">
        Could not load this project’s sessions: {state.error ?? "request failed"}.
      </p>
    );
  }

  const payload = state.page;
  if (payload === null || payload.total === 0) {
    return <p className="text-sm text-ink-muted">No sessions in this project.</p>;
  }

  return (
    <div className="space-y-2">
      <ul className="space-y-2">
        {payload.sessions.map((session) => (
          <li
            key={session.id}
            className="flex flex-wrap items-center justify-between gap-2 border border-hairline px-3 py-2"
          >
            <button
              type="button"
              className="min-w-0 truncate text-left text-sm font-medium text-ink hover:text-accent-soft"
              title={session.title}
              onClick={() => onSelect(session.id)}
            >
              {session.title}
            </button>
            <span className="text-xs text-ink-muted">
              {formatCount(session.requestCount)} requests · {tokenCellLabel(session.tokenTotal)}{" "}
              tokens · {formatTimestamp(session.lastActivityAt)}
            </span>
          </li>
        ))}
      </ul>
      {payload.total > payload.sessions.length ? (
        <p className="text-xs text-ink-muted">
          Showing first {formatCount(payload.sessions.length)} of {formatCount(payload.total)} — use
          “View project” to browse every page.
        </p>
      ) : null}
    </div>
  );
}

function boundsFor(payload: SessionsPage | null, requestedPage: number) {
  if (payload === null) return pageBounds(0, SESSION_PAGE_SIZE, requestedPage);
  return pageBounds(payload.total, payload.pageSize, payload.page);
}
