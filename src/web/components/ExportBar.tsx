import { useState } from "react";

import type { ApiClient } from "../lib/api.ts";
import type { ExportFormat } from "../lib/apiTypes.ts";
import { downloadExport } from "../lib/download.ts";
import { errorMessage } from "../lib/format.ts";

const FORMATS: ReadonlyArray<{ format: ExportFormat; label: string }> = [
  { format: "html", label: "HTML" },
  { format: "markdown", label: "Markdown" },
  { format: "json", label: "JSON" },
];

export interface ExportBarProps {
  client: ApiClient;
  /** When set, exports scope to this session; otherwise the whole dataset. */
  sessionId?: string;
  /** Called with a structural message when the export request fails. */
  onError?: (message: string) => void;
}

/**
 * Export triggers. Each button asks `POST /api/export` for the rendered
 * document and hands the returned text to the client-side Blob download.
 */
export function ExportBar({ client, sessionId, onError }: ExportBarProps) {
  const [pending, setPending] = useState<ExportFormat | null>(null);
  const [status, setStatus] = useState<string | null>(null);

  const scoped = sessionId !== undefined && sessionId.length > 0;

  async function run(format: ExportFormat): Promise<void> {
    if (pending !== null) return;
    setPending(format);
    setStatus(null);
    try {
      const result = await client.exportReport(
        scoped ? { format, scope: "session", sessionId } : { format, scope: "all" },
      );
      downloadExport(result);
      setStatus(`Downloaded ${result.filename}`);
    } catch (error) {
      const message = errorMessage(error);
      setStatus(null);
      onError?.(message);
    } finally {
      setPending(null);
    }
  }

  return (
    <div className="flex flex-wrap items-center gap-2" role="group" aria-label={scoped ? "Export this session" : "Export all sessions"}>
      <span className="text-xs font-semibold uppercase tracking-wide text-ink-muted">Export</span>
      {FORMATS.map(({ format, label }) => (
        <button
          key={format}
          type="button"
          className="glass-button"
          data-size="sm"
          onClick={() => void run(format)}
          disabled={pending !== null}
          aria-busy={pending === format}
        >
          {pending === format ? `${label}…` : label}
        </button>
      ))}
      {status !== null ? (
        <span className="text-xs text-ink-muted" role="status">
          {status}
        </span>
      ) : null}
    </div>
  );
}
