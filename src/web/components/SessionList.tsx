import { useEffect, useState } from "react";

import type { ApiClient } from "../lib/api.ts";
import type { RedactedSession, SessionsPage } from "../lib/apiTypes.ts";
import { errorMessage, formatCount, formatTimestamp } from "../lib/format.ts";
import { pageBounds } from "../lib/trajectory.ts";
import { Toast } from "./Toast.tsx";

/** Page size required by the phase spec. */
export const SESSION_PAGE_SIZE = 50;

interface ListState {
  status: "loading" | "ready" | "error";
  page: SessionsPage | null;
  error: string | null;
}

function sessionTitle(session: RedactedSession): string {
  const title = session.title.trim();
  return title.length > 0 ? title : "Untitled session";
}

function modelSummary(session: RedactedSession): string {
  return session.modelIds.length > 0 ? session.modelIds.join(", ") : "—";
}

export interface SessionListProps {
  client: ApiClient;
  onSelect: (sessionId: string) => void;
}

/** Paged session table (cards under `md`) with a bounded page switcher. */
export function SessionList({ client, onSelect }: SessionListProps) {
  const [page, setPage] = useState(1);
  const [reloadKey, setReloadKey] = useState(0);
  const [state, setState] = useState<ListState>({ status: "loading", page: null, error: null });

  useEffect(() => {
    let cancelled = false;
    setState({ status: "loading", page: null, error: null });
    client
      .sessions(page, SESSION_PAGE_SIZE)
      .then((payload) => {
        if (!cancelled) setState({ status: "ready", page: payload, error: null });
      })
      .catch((error: unknown) => {
        if (!cancelled) setState({ status: "error", page: null, error: errorMessage(error) });
      });
    return () => {
      cancelled = true;
    };
  }, [client, page, reloadKey]);

  const payload = state.page;
  const bounds = boundsFor(payload, page);

  function retry(): void {
    setState({ status: "loading", page: null, error: null });
    setReloadKey((key) => key + 1);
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
        <div className="flex items-center gap-2">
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
              <caption className="sr-only">Copilot chat sessions</caption>
              <thead>
                <tr className="border-b border-hairline text-xs uppercase tracking-wide text-ink-muted">
                  <th scope="col" className="px-4 py-3 font-semibold">Session</th>
                  <th scope="col" className="px-4 py-3 font-semibold">Requests</th>
                  <th scope="col" className="px-4 py-3 font-semibold">Models</th>
                  <th scope="col" className="px-4 py-3 font-semibold">Last activity</th>
                  <th scope="col" className="px-4 py-3 font-semibold">Tokens</th>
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
                        {sessionTitle(session)}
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
                    <td className="px-4 py-3">
                      <span className="badge" data-tone={session.hasTokenUsage ? "accent" : undefined}>
                        {session.hasTokenUsage ? "usage" : "none"}
                      </span>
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
                  <span className="block font-medium text-ink">{sessionTitle(session)}</span>
                  <span className="mt-1 block font-mono text-[0.7rem] text-ink-muted">
                    workspace {session.workspaceHash}
                  </span>
                  <span className="mt-2 block text-xs text-ink-soft">
                    {formatCount(session.requestCount)} requests · {formatTimestamp(session.lastActivityAt)}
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

function boundsFor(payload: SessionsPage | null, requestedPage: number) {
  if (payload === null) return pageBounds(0, SESSION_PAGE_SIZE, requestedPage);
  return pageBounds(payload.total, payload.pageSize, payload.page);
}
