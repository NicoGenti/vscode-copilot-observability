# Copilot Observability

Local-first, read-only statistics and trajectory views for VS Code Copilot chat
sessions.

## Commands

- **Copilot Observability: Open Dashboard** (`vscode-copilot-observability.openDashboard`) —
  opens the observability dashboard inside the editor.

## Privacy and safety

The extension reads local Copilot chat session storage in read-only mode, serves
the dashboard from a loopback-only listener on an ephemeral port, and makes no
outbound requests. No telemetry is collected or transmitted.
