import { useCallback, useEffect, useMemo, useState } from "react";
import {
  Content as TabsContent,
  List as TabsList,
  Root as TabsRoot,
  Trigger as TabsTrigger,
} from "@radix-ui/react-tabs";

import { ApiError, createApiClient, createStoreScopedClient, LOGIN_PATH } from "./lib/api.ts";
import { errorMessage, formatCount } from "./lib/format.ts";
import { loginWithUrlToken } from "./lib/login.ts";
import { decideShortcut } from "./lib/shortcuts.ts";
import {
  ALL_STORES_VALUE,
  getSelectedStore,
  putSelectedStore,
  resolveSelectedStore,
} from "./lib/settings.ts";
import { ExportBar } from "./components/ExportBar.tsx";
import { LoginPage } from "./components/LoginPage.tsx";
import { SessionList } from "./components/SessionList.tsx";
import { SessionTrajectory } from "./components/SessionTrajectory.tsx";
import { SettingsDialog } from "./components/SettingsDialog.tsx";
import { ShortcutsDialog } from "./components/ShortcutsDialog.tsx";
import { StatsDashboard } from "./components/StatsDashboard.tsx";
import { Toast, type ToastTone } from "./components/Toast.tsx";

type Phase = "booting" | "login" | "dashboard" | "error";

/** Dashboard tabs reachable from the `1`/`2` shortcuts. */
type DashboardTab = "overview" | "sessions";

/** Which Radix dialog is open, if any (only one at a time). */
type DialogKind = "shortcuts" | "settings" | null;

/** Shown when the token embedded in the startup URL is refused. */
const TOKEN_REJECTED_MESSAGE =
  "That login URL token was not accepted. It may belong to an earlier server run: use the URL or token file printed by the server that is running now.";

/** True when a keyboard event target is a text-entry control. */
function isTextEntryTarget(target: EventTarget | null): boolean {
  if (target === null || typeof target !== "object") return false;
  const element = target as {
    tagName?: unknown;
    isContentEditable?: unknown;
  };
  const tag = typeof element.tagName === "string" ? element.tagName.toUpperCase() : "";
  if (tag === "INPUT" || tag === "TEXTAREA" || tag === "SELECT") return true;
  return element.isContentEditable === true;
}

interface ToastState {
  tone: ToastTone;
  message: string;
}

/**
 * App shell: URL-token auto-login → boot auth probe → login or dashboard.
 *
 * When the startup URL embeds the one-time token (`?token=…` or `#/?token=…`),
 * the token is exchanged once through `POST /login`, the address bar is
 * stripped with `history.replaceState`, and the normal boot probe follows. A
 * refused token falls back to the login page with an explanatory message. The
 * boot probe is `GET /api/health`: a `401` renders the login page; any other
 * failure is a local server problem and shows a retry state.
 */
export function App() {
  const [phase, setPhase] = useState<Phase>("booting");
  const [bootAttempt, setBootAttempt] = useState(0);
  const [bootError, setBootError] = useState<string | null>(null);
  const [loginMessage, setLoginMessage] = useState<string | null>(null);
  const [toast, setToast] = useState<ToastState | null>(null);
  const [selectedSessionId, setSelectedSessionId] = useState<string | null>(null);
  const [tab, setTab] = useState<DashboardTab>("overview");
  const [dialog, setDialog] = useState<DialogKind>(null);
  const [rescanConfirm, setRescanConfirm] = useState(false);
  const [rescanPending, setRescanPending] = useState(false);
  /** Bumped after a successful rescan; keys the mounted views so they refetch. */
  const [refreshToken, setRefreshToken] = useState(0);
  /** Bumped after a settings save; remounts views so new defaults apply. */
  const [settingsVersion, setSettingsVersion] = useState(0);
  /**
   * Global origin-store scope (card 004 R4). Lifted to the shell because the
   * Sessions tab must also be scoped without owning the selection: one scoped
   * client is shared by every data surface, and a changed scope produces a new
   * client identity, which each fetch effect already depends on.
   */
  const [selectedStore, setSelectedStore] = useState<string>(() => getSelectedStore());

  /** Client-side "navigate to /login": renders the login screen in place. */
  const handleNavigate = useCallback((path: string) => {
    if (path !== LOGIN_PATH) return;
    setPhase("login");
    if (typeof window !== "undefined" && window.location.pathname !== LOGIN_PATH) {
      window.history.replaceState(null, "", LOGIN_PATH);
    }
  }, []);

  /** Replace the address bar without a reload (used to strip the token). */
  const replaceUrl = useCallback((url: string) => {
    if (typeof window !== "undefined") window.history.replaceState(null, "", url);
  }, []);

  const client = useMemo(() => createApiClient({ navigate: handleNavigate }), [handleNavigate]);
  const scopedClient = useMemo(
    () =>
      createStoreScopedClient(
        client,
        selectedStore === ALL_STORES_VALUE ? undefined : selectedStore,
      ),
    [client, selectedStore],
  );

  useEffect(() => {
    let cancelled = false;
    setBootError(null);
    void (async () => {
      try {
        const outcome = await loginWithUrlToken({
          href: typeof window === "undefined" ? "" : window.location.href,
          login: (token) => client.login(token),
          replaceUrl,
        });
        if (cancelled) return;
        if (outcome === "rejected") {
          setLoginMessage(TOKEN_REJECTED_MESSAGE);
          setPhase("login");
          return;
        }

        await client.health();
        if (cancelled) return;
        setPhase("dashboard");
        if (typeof window !== "undefined" && window.location.pathname === LOGIN_PATH) {
          replaceUrl("/");
        }
      } catch (error) {
        if (cancelled) return;
        if (error instanceof ApiError && error.status === 401) {
          setPhase("login");
          return;
        }
        setPhase("error");
        setBootError(errorMessage(error));
      }
    })();
    return () => {
      cancelled = true;
    };
  }, [client, bootAttempt, replaceUrl]);

  // B14: reconcile the persisted store scope against the stores this scan
  // reports. A key that no longer exists falls back to `(all)` instead of
  // silently filtering every surface to empty. Discovery is advisory: a failed
  // call leaves the persisted scope in place and Settings retries on open.
  useEffect(() => {
    if (phase !== "dashboard") return;
    let cancelled = false;
    client
      .fetchStores()
      .then((stores) => {
        if (cancelled) return;
        const persisted = getSelectedStore();
        const resolved = resolveSelectedStore(
          persisted,
          stores.map((store) => store.key),
        );
        if (resolved !== persisted) {
          putSelectedStore(resolved);
          setSelectedStore(resolved);
        }
      })
      .catch(() => {
        // Keep the persisted selection; the next Settings open reconciles it.
      });
    return () => {
      cancelled = true;
    };
  }, [phase, client, refreshToken]);

  // Global shortcuts: the listener stays tiny; the whole matrix is the pure
  // `decideShortcut` function. Nothing fires while a dialog or text field owns
  // the keyboard, and `r` only opens the rescan confirmation.
  useEffect(() => {
    if (phase !== "dashboard" || typeof window === "undefined") return;
    function onKeyDown(event: KeyboardEvent): void {
      const action = decideShortcut({
        key: event.key,
        dialogOpen: dialog !== null,
        confirmOpen: rescanConfirm,
        inInput: isTextEntryTarget(event.target),
        hasModifier: event.ctrlKey || event.metaKey || event.altKey,
        rescanPending,
      });
      if (action.type === "none") return;
      event.preventDefault();
      switch (action.type) {
        case "open-shortcuts":
          setDialog("shortcuts");
          break;
        case "close-dialog":
          setDialog(null);
          break;
        case "focus-search": {
          const search =
            typeof document === "undefined"
              ? null
              : document.querySelector<HTMLInputElement>("[data-session-search]");
          search?.focus();
          break;
        }
        case "request-rescan":
          if (!rescanPending) setRescanConfirm(true);
          break;
        case "cancel-rescan":
          setRescanConfirm(false);
          break;
        case "switch-tab":
          setTab(action.tab);
          break;
      }
    }
    window.addEventListener("keydown", onKeyDown);
    return () => window.removeEventListener("keydown", onKeyDown);
  }, [phase, dialog, rescanConfirm, rescanPending]);

  async function runRescan(): Promise<void> {
    if (rescanPending) return;
    setRescanPending(true);
    setToast(null);
    try {
      const result = await client.rescan();
      setRescanConfirm(false);
      setRefreshToken((token) => token + 1);
      setToast({
        tone: "success",
        message: `Rescan complete: ${formatCount(result.sessions)} sessions.`,
      });
    } catch (error) {
      setRescanConfirm(false);
      if (error instanceof ApiError && error.status === 409) {
        // Polite, non-error banner: a concurrent scan is expected, not a fault.
        setToast({
          tone: "info",
          message: "A rescan is already running on the server. Try again when it finishes.",
        });
      } else {
        setToast({ tone: "error", message: `Rescan failed: ${errorMessage(error)}.` });
      }
    } finally {
      setRescanPending(false);
    }
  }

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
    return <LoginPage client={client} message={loginMessage} />;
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
          <div className="flex flex-wrap items-center gap-2">
            <button
              type="button"
              className="glass-button"
              data-size="sm"
              onClick={() => setRescanConfirm(true)}
              disabled={rescanPending}
              aria-busy={rescanPending}
              title="Re-scan local storage (r)"
            >
              {rescanPending ? "Rescanning…" : "Rescan"}
            </button>
            <button
              type="button"
              className="glass-button"
              data-size="sm"
              onClick={() => setDialog("shortcuts")}
              aria-haspopup="dialog"
              title="Keyboard shortcuts (?)"
            >
              Shortcuts
            </button>
            <button
              type="button"
              className="glass-button"
              data-size="sm"
              onClick={() => setDialog("settings")}
              aria-haspopup="dialog"
            >
              Settings
            </button>
            <ExportBar
              client={client}
              onError={(message) => setToast({ tone: "error", message })}
            />
          </div>
        </header>

        {rescanConfirm ? (
          <div
            className="glass-raised flex flex-wrap items-center justify-between gap-2 px-4 py-3"
            role="group"
            aria-label="Confirm rescan"
          >
            <p className="text-sm text-ink-soft">
              Rescan storage now? The dashboard reloads when the scan finishes.
            </p>
            <div className="flex flex-wrap gap-2">
              <button
                type="button"
                className="glass-button"
                data-size="sm"
                data-variant="accent"
                onClick={() => void runRescan()}
                disabled={rescanPending}
                aria-busy={rescanPending}
              >
                {rescanPending ? "Rescanning…" : "Rescan now"}
              </button>
              <button
                type="button"
                className="glass-button"
                data-size="sm"
                onClick={() => setRescanConfirm(false)}
                disabled={rescanPending}
              >
                Cancel
              </button>
            </div>
          </div>
        ) : null}

        {toast !== null ? (
          <Toast tone={toast.tone} onDismiss={() => setToast(null)}>
            {toast.message}
          </Toast>
        ) : null}

        <TabsRoot
          value={tab}
          onValueChange={(value) => setTab(value === "sessions" ? "sessions" : "overview")}
          className="space-y-4"
        >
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
            {/*
             * Deliberately NOT keyed by settingsVersion: a settings save must
             * not remount the Overview. A changed Data source updates
             * `scopedClient`, and StatsDashboard's fetch effect then revalidates
             * in place while keeping the previous cards rendered (card 003 F14).
             */}
            <StatsDashboard key={`overview-${refreshToken}`} client={scopedClient} />
          </TabsContent>

          <TabsContent value="sessions" className="focus-visible:outline-none">
            {selectedSessionId === null ? (
              <SessionList
                key={`sessions-${refreshToken}-${settingsVersion}`}
                client={scopedClient}
                onSelect={setSelectedSessionId}
              />
            ) : (
              <SessionTrajectory
                key={`detail-${selectedSessionId}-${refreshToken}-${settingsVersion}`}
                client={scopedClient}
                sessionId={selectedSessionId}
                onBack={() => setSelectedSessionId(null)}
                onSelect={setSelectedSessionId}
                onError={(message) => setToast({ tone: "error", message })}
              />
            )}
          </TabsContent>
        </TabsRoot>

        <ShortcutsDialog
          open={dialog === "shortcuts"}
          onOpenChange={(open) => setDialog(open ? "shortcuts" : null)}
        />
        <SettingsDialog
          open={dialog === "settings"}
          onOpenChange={(open) => setDialog(open ? "settings" : null)}
          client={client}
          onSaved={() => {
            // The dialog wrote vco.selectedStore at save time; re-read it so the
            // new scope reaches the shared client on the same tick.
            setSelectedStore(getSelectedStore());
            setSettingsVersion((version) => version + 1);
            setToast({ tone: "success", message: "Settings saved." });
          }}
        />

        <footer className="px-1 pb-2 text-xs text-ink-muted">
          No telemetry, no outbound requests. Data never leaves this machine.
        </footer>
      </div>
    </div>
  );
}
