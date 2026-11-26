import { useState, type FormEvent } from "react";
import * as Label from "@radix-ui/react-label";

import { ApiError, type ApiClient } from "../lib/api.ts";

export interface LoginPageProps {
  client: ApiClient;
  /** Contextual notice, e.g. the token embedded in the startup URL was refused. */
  message?: string | null;
}

/**
 * Token exchange. The token is user-provided, held only in component state and
 * sent once to `POST /login`; nothing is logged or persisted. The startup URL
 * (`?token=…`) is the primary path and is handled by the app shell before this
 * page renders; the form remains the fallback for the printed token file. On
 * success the server has set the HttpOnly cookie, so a full navigation to `/`
 * boots the authenticated dashboard.
 */
export function LoginPage({ client, message = null }: LoginPageProps) {
  const [token, setToken] = useState("");
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const shownError = error ?? message;

  async function submit(event: FormEvent<HTMLFormElement>): Promise<void> {
    event.preventDefault();
    const value = token.trim();
    if (value.length === 0 || busy) return;

    setBusy(true);
    setError(null);
    try {
      await client.login(value);
      window.location.assign("/");
    } catch (caught) {
      setError(
        caught instanceof ApiError && caught.status === 401
          ? "That token was not accepted. Paste the contents of the token file printed at server startup."
          : "Could not reach the local server. Check that it is still running and try again.",
      );
      setBusy(false);
    }
  }

  return (
    <main className="flex min-h-screen items-center justify-center px-4 py-10">
      <section className="glass-panel w-full max-w-md p-7" aria-labelledby="login-title">
        <p className="text-xs font-semibold uppercase tracking-[0.18em] text-ink-muted">
          Local · read-only
        </p>
        <h1 id="login-title" className="mt-2 text-2xl font-semibold text-ink">
          Sign in
        </h1>
        <p className="mt-2 text-sm leading-relaxed text-ink-soft">
          Open the login URL printed at server startup: it carries a one-time token that is
          exchanged automatically for an HttpOnly session cookie. If you prefer, paste the
          contents of the printed token file below.
        </p>

        <form className="mt-6 space-y-4" onSubmit={(event) => void submit(event)}>
          <div className="space-y-2">
            <Label.Root htmlFor="access-token" className="block text-sm font-medium text-ink-soft">
              Access token
            </Label.Root>
            <input
              id="access-token"
              name="token"
              type="password"
              className="glass-input w-full px-3 py-2.5 text-sm"
              value={token}
              autoComplete="off"
              autoCapitalize="off"
              spellCheck={false}
              required
              onChange={(event) => setToken(event.target.value)}
              aria-describedby={shownError === null ? undefined : "login-error"}
            />
          </div>

          {shownError !== null ? (
            <p id="login-error" role="alert" className="text-sm text-danger">
              {shownError}
            </p>
          ) : null}

          <button
            type="submit"
            className="glass-button w-full"
            data-variant="accent"
            disabled={busy || token.trim().length === 0}
            aria-busy={busy}
          >
            {busy ? "Verifying…" : "Unlock dashboard"}
          </button>
        </form>

        <p className="mt-5 text-xs leading-relaxed text-ink-muted">
          The server binds to loopback only. No data leaves this machine.
        </p>
      </section>
    </main>
  );
}
