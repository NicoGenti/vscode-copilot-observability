/**
 * Canonical project-group key (card 003 F1).
 *
 * The SAME fold is used by the server (`/api/groups` keys and the
 * `?project=` comparison) and by the core metrics filter, so
 * `GET /api/metrics?project=` and `GET /api/sessions?project=` can never drift
 * apart. Folding is for grouping/filtering ONLY: a stored `projectPath` and its
 * first-seen display spelling are never mutated (card 002 H3, N5 stays).
 *
 * This module is pure and imports nothing, so both `src/core` and `src/server`
 * can consume it through the core barrel without touching redaction (DR-3).
 */

/** Group key for sessions whose project path could not be resolved. */
export const NO_PROJECT_KEY = "(no project)";

/** Trim, strip trailing `\`/`/`, then lowercase: one key per folder. */
export function foldProjectPath(projectPath: string): string {
  return projectPath
    .trim()
    .replace(/[\\/]+$/, "")
    .toLowerCase();
}

/**
 * Group key for one session's project path, including the synthetic
 * {@link NO_PROJECT_KEY} bucket. Sessions with no resolved folder match only
 * that key, mirroring `/api/sessions?project=`.
 */
export function sessionProjectKey(projectPath: string | null): string {
  return projectPath === null ? NO_PROJECT_KEY : foldProjectPath(projectPath);
}
