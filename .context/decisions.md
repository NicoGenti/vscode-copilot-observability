# Decisions

<!-- Laconic append, format: - YYYY-MM-DD: decision — why -->

<!-- History 2026-11-26..2026-12-03 archived in .context/archive/decisions-2026-12-03.md -->

- 2026-12-23: VS Code extension launcher ACTIVATED by issue #26 (supersedes the 2026-11-26 deferral); src/extension is the fifth module with the enforced rule extension → server only (test/boundaries.test.ts), package exception "vscode" — card 026, review GREEN + re-review GREEN (646204c).
- 2026-12-23: Marketplace publisher ID stays PENDING (owner decision): no publisher in extension/package.json, VSIX audit pins Publisher="undefined" (test/extension-package.test.ts) — flip both assertions in a future publish card; no vsce publish / VSCE_PAT exists (re-asserted).
- 2026-12-23: npm distribution fate = COEXIST with the extension (owner decision): package 0.1.0 stays published/maintained, release.yml untouched, README keeps the npm quickstart and states coexistence — deprecation is out of scope.
