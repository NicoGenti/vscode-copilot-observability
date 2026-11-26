import { useCallback, useEffect, useMemo, useState } from "react";
import {
  Content as TabsContent,
  List as TabsList,
  Root as TabsRoot,
  Trigger as TabsTrigger,
} from "@radix-ui/react-tabs";

import { ApiError, createApiClient, LOGIN_PATH } from "./lib/api.ts";
import { errorMessage } from "./lib/format.ts";
import { ExportBar } from "./components/ExportBar.tsx";
import { LoginPage } from "./components/LoginPage.tsx";
import { SessionList } from "./components/SessionList.tsx";
import { SessionTrajectory } from "./components/SessionTrajectory.tsx";
import { StatsDashboard } from "./components/StatsDashboard.tsx";
import { Toast, type ToastTone } from "./components/Toast.tsx";

type Phase = "booting" | "login" | "dashboard" | "error";

interface ToastState {
  tone: ToastTone;
  message: string;
}

/**
 * App shell: boot auth probe → login or dashboard.
 *
 * The boot probe is `GET /api/health`. A `401` means the session cookie is
 * absent or stale, so the login page renders; any other failure is a local
 * server problem and shows a retry state. After a successful token exchange the
 * page navigates to `/` so the whole SPA boots with the new cookie.
 */
export function App() {
  const [phase, setPhase] = useState<Phase>("booting");
  const [bootAttempt, setBootAttempt] = useState(0);
  const [bootError, setBootError] = useState<string | null>(null);
  const [toast, setToast] = useState<ToastState | null>(null);
  const [selectedSessionId, setSelectedSessionId] = useState<string | null>(null);

  /** Client-side "navigate to /login": renders the login screen in place. */
  const handleNavigate = useCallback((path: string) => {
    if (path !== LOGIN_PATH) return;
    setPhase("login");
    if (typeof window !== "undefined" && window.location.pathname !== LOGIN_PATH) {
      window.history.replaceState(null, "", LOGIN_PATH);
    }
  }, []);

  const client = useMemo(() => createApiClient({ navigate: handleNavigate }), [handleNavigate]);

  useEffect(() => {
    let cancelled = false;
    setBootError(null);
    client
      .health()
      .then(() => {
        if (cancelled) return;
        setPhase("dashboard");
        if (typeof window !== "undefined" && window.location.pathname === LOGIN_PATH) {
          window.history.replaceState(null, "", "/");
        }
      })
      .catch((error: unknown) => {
        if (cancelled) return;
        if (error instanceof ApiError && error.status === 401) {
          setPhase("login");
          return;
        }
        setPhase("error");
        setBootError(errorMessage(error));
      });
    return () => {
      cancelled = true;
    };
  }, [client, bootAttempt]);

  function retryBoot(): void {
    setPhase("booting");
    setBootAttempt((attempt) => attempt + 1);
  }

  if (phase === "booting") {
    return (
      <main className="flex min-h-screen items-center justify-center px-4">
        <div className="glass-panel px-6 py-5" role="status" aria-live="polite">
          <p className="text-sm text-ink-soft">Connecting to the local dashboard…</p>
        </div>
      </main>
    );
  }

  if (phase === "login") {
    return <LoginPage client={client} />;
  }

  if (phase === "error") {
    return (
      <main className="flex min-h-screen items-center justify-center px-4">
        <div className="w-full max-w-md space-y-4">
          <Toast tone="error">
            The local server did not answer: {bootError ?? "unknown error"}.
          </Toast>
          <button type="button" className="glass-button" onClick={retryBoot}>
            Retry connection
          </button>
        </div>
      </main>
    );
  }

  return (
    <div className="min-h-screen px-4 py-6 sm:px-6 lg:px-8">
      <div className="mx-auto w-full max-w-6xl space-y-4">
        <header className="glass-panel flex flex-wrap items-center justify-between gap-4 p-5">
          <div>
            <p className="text-xs font-semibold uppercase tracking-[0.18em] text-ink-muted">
              Local · read-only
            </p>
            <h1 className="mt-1 text-xl font-semibold text-ink sm:text-2xl">
              VS Code Copilot observability
            </h1>
            <p className="mt-1 text-sm text-ink-soft">
              Redacted session statistics and trajectories from this machine.
            </p>
          </div>
          <ExportBar
            client={client}
            onError={(message) => setToast({ tone: "error", message })}
          />
        </header>

        {toast !== null ? (
          <Toast tone={toast.tone} onDismiss={() => setToast(null)}>
            {toast.message}
          </Toast>
        ) : null}

        <TabsRoot defaultValue="overview" className="space-y-4">
          <TabsList
            className="glass-panel inline-flex max-w-full flex-wrap gap-1 p-1"
            aria-label="Dashboard sections"
          >
            <TabsTrigger value="overview" className="tabs-trigger">
              Overview
            </TabsTrigger>
            <TabsTrigger value="sessions" className="tabs-trigger">
              Sessions
            </TabsTrigger>
          </TabsList>

          <TabsContent value="overview" className="focus-visible:outline-none">
            <StatsDashboard client={client} />
          </TabsContent>

          <TabsContent value="sessions" className="focus-visible:outline-none">
            {selectedSessionId === null ? (
              <SessionList client={client} onSelect={setSelectedSessionId} />
            ) : (
              <SessionTrajectory
                client={client}
                sessionId={selectedSessionId}
                onBack={() => setSelectedSessionId(null)}
                onError={(message) => setToast({ tone: "error", message })}
              />
            )}
          </TabsContent>
        </TabsRoot>

        <footer className="px-1 pb-2 text-xs text-ink-muted">
          No telemetry, no outbound requests. Data never leaves this machine.
        </footer>
      </div>
    </div>
  );
}
