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
- **Authenticated by default.** Each startup mints a fresh random token in an OS
  temporary file. Paste it on the login page to receive an HTTP-only session
  cookie. The token file is deleted on graceful shutdown.
- **Redacted output.** Chat message bodies, usernames and titles are replaced by
  deterministic placeholders before any API response or export is produced.

## Requirements

- Node.js **>= 22.18** (uses native TypeScript type stripping)
- npm (the only supported package manager)

## Quickstart

```bash
npm install
npm run build
npm run start
```

The server scans your local VS Code storage read-only, then prints:

- the loopback URL (default `http://127.0.0.1:4173`),
- the path of the token file created for this run.

Open the URL, read the token from that file, and paste it on the login page.
Press `Ctrl+C` to stop; the token file is removed.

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
