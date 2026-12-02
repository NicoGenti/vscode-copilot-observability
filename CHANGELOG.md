# Changelog

All notable changes to this project are documented here, in Keep a Changelog shape. Versions are plain headings; no external links.

## 0.1.0 (unreleased)

### Added

- Read-only local scan of VS Code Copilot chat storage: statistics dashboard plus per-session trajectory views.
- Authenticated, loopback-only web UI with a one-time token login printed at startup.
- HTML, Markdown, and JSON exports of the session views.
- npm distribution: `npx vscode-copilot-observability` and a global install start the dashboard from any working directory. The package ships a single `dist-server/server.mjs` bundle with a shebang as its `bin`, and resolves the UI assets relative to the bundle, so the installed layout works regardless of the current directory. Tagged releases are published with provenance.
- Windows-first v1 scan root: the default is `%APPDATA%\Code\User`, so `APPDATA` must be set. The documented `VSC_OBSERVABILITY_ROOT` environment variable overrides the root on any platform (an overridden root skips the home-directory surfaces).
