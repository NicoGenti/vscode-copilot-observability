import { useEffect, useMemo, useState } from "react";

import type { ApiClient } from "../lib/api.ts";
import type { SessionDetail } from "../lib/apiTypes.ts";
import {
  errorMessage,
  formatCount,
  formatDuration,
  formatTimestamp,
  formatTokens,
  formatVote,
  shortModel,
  timestampIso,
} from "../lib/format.ts";
import { buildTrajectory, requestTokenSum, summarizeVotes, type TrajectoryRow } from "../lib/trajectory.ts";
import { ExportBar } from "./ExportBar.tsx";
import { Toast } from "./Toast.tsx";

interface DetailState {
  status: "loading" | "ready" | "error";
  detail: SessionDetail | null;
  error: string | null;
}

function VoteBadge({ vote }: { vote: number | null }) {
  const label = formatVote(vote);
  const tone = vote === null || vote === 0 ? undefined : vote > 0 ? "up" : "down";
  return (
    <span className="badge" data-tone={tone}>
      {label}
    </span>
  );
}

function TrajectoryItem({ row }: { row: TrajectoryRow }) {
  const iso = timestampIso(row.timestamp);
  return (
    <li className="timeline-item pb-4">
      <span className="timeline-dot" aria-hidden="true">
        {row.index}
      </span>
      <div className="glass-raised p-3">
        <div className="flex flex-wrap items-center gap-2">
          <span className="badge" data-tone="accent">
            {row.modelId || "unknown model"}
          </span>
          <VoteBadge vote={row.vote} />
          <span className="ml-auto text-xs text-ink-muted">
            {iso === undefined ? (
              "no timestamp"
            ) : (
              <time dateTime={iso}>{formatTimestamp(row.timestamp)}</time>
            )}
          </span>
        </div>
        <dl className="mt-2 grid grid-cols-2 gap-x-4 gap-y-1 text-xs sm:grid-cols-4">
          <div>
            <dt className="text-ink-muted">Elapsed</dt>
            <dd className="text-ink-soft">{formatDuration(row.elapsedMs)}</dd>
          </div>
          <div>
            <dt className="text-ink-muted">Wait</dt>
            <dd className="text-ink-soft">{formatDuration(row.waitMs)}</dd>
          </div>
          <div>
            <dt className="text-ink-muted">Tokens</dt>
            <dd className="text-ink-soft">{formatTokens(row.totalTokens)}</dd>
          </div>
          <div>
            <dt className="text-ink-muted">Request</dt>
            <dd className="truncate font-mono text-ink-soft" title={row.id}>
              {row.id}
            </dd>
          </div>
        </dl>
      </div>
    </li>
  );
}

export interface SessionTrajectoryProps {
  client: ApiClient;
  sessionId: string;
  onBack: () => void;
  onError: (message: string) => void;
}

/** Single-session view: summary metrics plus the redacted request timeline. */
export function SessionTrajectory({ client, sessionId, onBack, onError }: SessionTrajectoryProps) {
  const [reloadKey, setReloadKey] = useState(0);
  const [state, setState] = useState<DetailState>({
    status: "loading",
    detail: null,
    error: null,
  });

  useEffect(() => {
    let cancelled = false;
    setState({ status: "loading", detail: null, error: null });
    client
      .session(sessionId)
      .then((detail) => {
        if (!cancelled) setState({ status: "ready", detail, error: null });
      })
      .catch((error: unknown) => {
        if (!cancelled) setState({ status: "error", detail: null, error: errorMessage(error) });
      });
    return () => {
      cancelled = true;
    };
  }, [client, sessionId, reloadKey]);

  const detail = state.detail;
  const rows = useMemo(() => buildTrajectory(detail?.requests ?? []), [detail]);
  const votes = useMemo(() => summarizeVotes(detail?.requests ?? []), [detail]);
  const tokens = useMemo(() => requestTokenSum(detail?.requests ?? []), [detail]);

  if (state.status === "loading") {
    return (
      <div className="glass-panel p-6">
        <p className="text-sm text-ink-soft" role="status">
          Loading session trajectory…
        </p>
      </div>
    );
  }

  if (state.status === "error" || detail === null) {
    return (
      <div className="space-y-3">
        <Toast tone="error">
          Could not load this session: {state.error ?? "request failed"}.
        </Toast>
        <div className="flex flex-wrap gap-2">
          <button type="button" className="glass-button" data-size="sm" onClick={onBack}>
            Back to sessions
          </button>
          <button
            type="button"
            className="glass-button"
            data-size="sm"
            onClick={() => setReloadKey((key) => key + 1)}
          >
            Retry
          </button>
        </div>
      </div>
    );
  }

  const session = detail.session;
  const metrics = detail.metrics;
  const diagnostics = session.diagnostics;

  return (
    <article className="space-y-4" aria-labelledby="trajectory-title">
      <div className="flex flex-wrap items-start justify-between gap-3">
        <div>
          <button type="button" className="glass-button" data-size="sm" onClick={onBack}>
            ← Back to sessions
          </button>
          <h2 id="trajectory-title" className="mt-3 text-lg font-semibold text-ink">
            {session.title.trim().length > 0 ? session.title : "Untitled session"}
          </h2>
          <p className="font-mono text-xs text-ink-muted">
            session {session.id} · workspace {session.workspaceHash}
          </p>
        </div>
        <ExportBar client={client} sessionId={session.id} onError={onError} />
      </div>

      <section aria-label="Session summary" className="grid grid-cols-2 gap-3 sm:grid-cols-3 lg:grid-cols-5">
        <div className="glass-raised p-3">
          <p className="text-xs uppercase tracking-wide text-ink-muted">Requests</p>
          <p className="mt-1 text-xl font-semibold text-ink">{formatCount(session.requestCount)}</p>
        </div>
        <div className="glass-raised p-3">
          <p className="text-xs uppercase tracking-wide text-ink-muted">Active days</p>
          <p className="mt-1 text-xl font-semibold text-ink">{formatCount(metrics?.activeDays ?? 0)}</p>
        </div>
        <div className="glass-raised p-3">
          <p className="text-xs uppercase tracking-wide text-ink-muted">Tokens</p>
          <p className="mt-1 text-xl font-semibold text-ink">
            {formatTokens(metrics?.usage?.totalTokens ?? (session.hasTokenUsage ? tokens : null))}
          </p>
        </div>
        <div className="glass-raised p-3">
          <p className="text-xs uppercase tracking-wide text-ink-muted">Median</p>
          <p className="mt-1 text-xl font-semibold text-ink">
            {formatDuration(metrics?.timing.totalElapsed.medianMs)}
          </p>
        </div>
        <div className="glass-raised p-3">
          <p className="text-xs uppercase tracking-wide text-ink-muted">Votes</p>
          <p className="mt-1 text-xl font-semibold text-ink">
            {votes.up}↑ {votes.down}↓
          </p>
        </div>
      </section>

      <div className="flex flex-wrap gap-2 text-xs text-ink-muted">
        <span className="badge">Created {formatTimestamp(session.createdAt)}</span>
        <span className="badge">Last activity {formatTimestamp(session.lastActivityAt)}</span>
        {session.modelIds.length > 0 ? (
          <span className="badge">Models {session.modelIds.map(shortModel).join(", ")}</span>
        ) : null}
      </div>

      {diagnostics.length > 0 ? (
        <section className="glass-panel p-4" aria-labelledby="diagnostics-title">
          <h3 id="diagnostics-title" className="text-sm font-semibold text-ink">
            Diagnostics ({diagnostics.length})
          </h3>
          <ul className="mt-2 space-y-1 text-xs text-ink-soft">
            {diagnostics.map((diagnostic, index) => (
              <li key={`${diagnostic.code}-${diagnostic.file}-${diagnostic.line ?? 0}-${index}`}>
                <span className="badge" data-tone="accent">
                  {diagnostic.code}
                </span>{" "}
                <span className="font-mono text-ink-muted">{diagnostic.file}</span>
                {diagnostic.line !== undefined ? (
                  <span className="text-ink-muted">:{diagnostic.line}</span>
                ) : null}{" "}
                — {diagnostic.message}
              </li>
            ))}
          </ul>
        </section>
      ) : null}

      <section className="glass-panel p-4" aria-labelledby="timeline-title">
        <div className="mb-3 flex items-baseline justify-between gap-2">
          <h3 id="timeline-title" className="text-sm font-semibold text-ink">
            Trajectory
          </h3>
          <span className="text-xs text-ink-muted">{rows.length} requests · chronological</span>
        </div>
        {rows.length === 0 ? (
          <p className="text-sm text-ink-muted">No requests recorded for this session.</p>
        ) : (
          <ol className="mt-1">
            {rows.map((row) => (
              <TrajectoryItem key={`${row.id}-${row.index}`} row={row} />
            ))}
          </ol>
        )}
      </section>
    </article>
  );
}
