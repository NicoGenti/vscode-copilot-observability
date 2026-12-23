# Copilot Observability

Local-first, read-only statistics and trajectory views for VS Code Copilot chat
sessions.

## Install

### Install from the VS Code Marketplace

Marketplace publishing is pending the owner publisher-ID decision; the
Marketplace listing link will be added once the publisher ID is recorded. No
Marketplace URL is published yet.

### Install from VSIX

Download the `vscode-copilot-observability.vsix` artifact produced by the
Extension workflow, or build and package it locally in the repository with
`npm run package:extension` (`dist-extension/vscode-copilot-observability.vsix`).
Then install it from the VS Code Extensions view with "Install from VSIX…" and
run "Copilot Observability: Open Dashboard" from the command palette.

## Commands

- **Copilot Observability: Open Dashboard** (`vscode-copilot-observability.openDashboard`) —
  opens the observability dashboard inside the editor.

## Privacy and safety

The extension reads local VS Code Copilot chat storage in read-only mode, serves
the dashboard from a loopback-only listener on an ephemeral port authenticated by
a one-time token, and makes no outbound requests. No telemetry is collected or
transmitted. Chat content stays local and is redacted according to the content
display policy.

The extension resolves the `.copilot` home from the user profile and does not
honour a custom `COPILOT_HOME` environment override; parity with the shipped CLI
under that override is out of scope of card 026.

The VS Code extension and the npm distribution coexist: the npm package stays
published and maintained alongside the extension.
