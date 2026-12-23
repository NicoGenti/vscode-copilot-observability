# vscode-copilot-observability

A local, read-only dashboard for the GitHub Copilot chat sessions stored on your
own machine by VS Code. It scans your VS Code user storage, computes statistics
and per-session trajectories, and renders them in a loopback-only web UI with an
Apple-style glass look. Findings can be exported to HTML, Markdown or JSON.

## Privacy and safety

- **Read-only.** The scanner only opens files under your VS Code user directory;
  it never creates, writes, renames or deletes anything there.
- **No telemetry, no egress.** The app makes no outbound network requests and the
  built UI references no CDN assets, fonts or analytics.
- **Loopback only.** The server refuses any non-loopback bind address.
- **Authenticated by default.** Each startup mints a fresh random token and
  prints a ready-to-use login URL carrying it; opening that URL unlocks the
  dashboard and strips the token from the address bar. The token file remains
  as a copy/paste fallback and is deleted on graceful shutdown. The browser
  keeps only an HTTP-only session cookie.
- **Redacted identifiers, local content.** Usernames, titles and identifiers are
  replaced by deterministic placeholders before any API response or export is
  produced. Your own prompt and response text is retained and shown only to you,
  on this machine, behind the loopback + authentication gate; it is never logged
  and never sent anywhere. The authoritative policy is
  [`docs/content-display-policy.md`](docs/content-display-policy.md).

## Requirements

- Node.js **>= 22.18** (uses native TypeScript type stripping)
- npm (the only supported package manager)

## Quickstart (npx or global install)

npm is the only supported package manager, and Node.js **>= 22.18** is required
(the `engines.node` floor).

Run the published package without cloning the repository:

```bash
npx vscode-copilot-observability
```

Or install it once and start it with the command from any directory:

```bash
npm install -g vscode-copilot-observability
vscode-copilot-observability
```

Both flows serve the API and the UI from any working directory; there is nothing
else to install or build.

### First run

At startup the server scans your VS Code storage read-only, binds to loopback only
(`http://127.0.0.1:4173` by default) and prints four lines:

- the loopback address it is listening on,
- a ready-to-use login URL with the one-time token embedded (`URL: .../?token=...`),
- the path of the token file created for this run (the copy/paste fallback),
- a note on the token directory (inside your user profile by default).

Open the printed `URL:` line and the dashboard unlocks automatically: the login form
exchanges the printed token for an HTTP-only session cookie and removes the token
from the address bar. If you prefer, open the loopback address and paste the token
file contents into the login form instead. The server accepts loopback connections
only and makes no outbound network requests, so nothing leaves this machine. Press
`Ctrl+C` to stop; the token file is deleted on shutdown.

### Windows scan root (v1)

v1 is Windows-first: the scan root defaults to `%APPDATA%\Code\User`, so `APPDATA`
must be set — the server fails at startup when it is unset. On other platforms, or
to scan a different directory, set the `VSC_OBSERVABILITY_ROOT` environment variable
to the absolute scan root; automatic root detection is out of scope for v1.

## VS Code extension

The same dashboard is also packaged as a VS Code extension
(`vscode-copilot-observability`) contributing the command
`vscode-copilot-observability.openDashboard` ("Copilot Observability: Open Dashboard").

### Install from the VS Code Marketplace

Marketplace publishing is pending the owner publisher-ID decision; the
Marketplace listing link will be added here once the publisher ID is recorded.
No Marketplace URL is published yet.

### Install from VSIX

The Extension workflow produces a `vscode-copilot-observability.vsix` artifact on
every push and pull request. To build and package it locally:

```bash
npm run package:extension
```

Then install it from the VS Code Extensions view with "Install from VSIX…"
(`dist-extension/vscode-copilot-observability.vsix` for the local build) and run
"Copilot Observability: Open Dashboard" from the command palette.

The extension reuses the same local server and built dashboard UI. It scans the
running VS Code's user storage read-only (nothing is written under the VS Code
user directory), serves the dashboard from a loopback-only listener authenticated
by a one-time token, makes no outbound requests and collects no telemetry. Chat
content stays local and is redacted according to the content display policy
([`docs/content-display-policy.md`](docs/content-display-policy.md)).

The extension resolves the `.copilot` home from the user profile and does not
honour a custom `COPILOT_HOME` environment override; parity with the shipped CLI
under that override is out of scope of card 026.

The VS Code extension and the npm distribution coexist: the npm package 0.1.0
stays published and maintained alongside the extension, and the npm quickstart
above remains supported.

## Quickstart (development)

```bash
npm install
npm run build
npm run start
```

The server scans your local VS Code storage read-only at startup, and can scan
it again on demand from the dashboard's refresh action (`POST /api/rescan`),
then prints:

- the loopback URL (default `http://127.0.0.1:4173`),
- a ready-to-use login URL with the one-time token embedded,
- the path of the token file created for this run (the copy/paste fallback).

Open the printed `URL:` line and the dashboard unlocks automatically; the app
exchanges the token for a session cookie and removes it from the address bar.
If you prefer, open the loopback URL and paste the token file contents on the
login page instead. Press `Ctrl+C` to stop; the token file is removed.

`npm run build` is required on a fresh clone because `npm run start` serves the
prebuilt UI. Optional environment variables: `HOST` (loopback only), `PORT`
(default `4173`, `0` for an ephemeral port) and `VSC_OBSERVABILITY_ROOT` (scan
root override for development).

## Development

| Command                               | Purpose                                                                                                    |
| ------------------------------------- | ---------------------------------------------------------------------------------------------------------- |
| `npm run check`                       | ESLint + `tsc --noEmit` (node and ui) + full `node:test` run                                               |
| `npm test`                            | `node:test` suites only                                                                                    |
| `npm run lint`                        | ESLint                                                                                                     |
| `npm run format`                      | Prettier                                                                                                   |
| `npm run build`                       | Build both targets                                                                                         |
| `npm run build:server`                | Bundle the server to `dist-server/server.mjs`                                                              |
| `npm run build:ui`                    | Build the SPA to `dist-ui/`                                                                                |
| `node --test test/web-bundle.test.ts` | Verify the built `dist-ui` bundle references no external resources (DR-4); run it after `npm run build:ui` |
| `npm run dev`                         | Run the server directly with `node --watch`                                                                |

Tests use synthetic fixtures only and never read live VS Code storage.

## Repository layout

```
src/adapter/    read-only VS Code storage scan and raw schema types
src/core/       normalize, redact, metrics and HTML/Markdown/JSON export
src/server/     loopback HTTP server, token auth, static UI serving
src/web/        React SPA; src/web/lib/api.ts is the only HTTP client
test/           node:test suites and synthetic fixtures
dist-server/    built server bundle (generated)
dist-ui/        built UI assets (generated)
```

The import boundary is one-way: `adapter <- core <- server`, while `web` talks
to `server` over HTTP only. `test/boundaries.test.ts` enforces it.

## Stack

TypeScript (strict, ESM) · Node.js · Vite (server + ui targets) · React 19 ·
Radix UI · Tailwind CSS 4 · Recharts · `node:test` · ESLint + Prettier.

## License

MIT — see [LICENSE](LICENSE).
