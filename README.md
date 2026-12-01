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

## Quickstart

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

| Command              | Purpose                                                     |
| -------------------- | ----------------------------------------------------------- |
| `npm run check`      | ESLint + `tsc --noEmit` (node and ui) + full `node:test` run |
| `npm test`           | `node:test` suites only                                     |
| `npm run lint`       | ESLint                                                      |
| `npm run format`     | Prettier                                                    |
| `npm run build`      | Build both targets                                          |
| `npm run build:server` | Bundle the server to `dist-server/server.mjs`             |
| `npm run build:ui`   | Build the SPA to `dist-ui/`                                 |
| `node --test test/web-bundle.test.ts` | Verify the built `dist-ui` bundle references no external resources (DR-4); run it after `npm run build:ui` |
| `npm run dev`        | Run the server directly with `node --watch`                 |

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
