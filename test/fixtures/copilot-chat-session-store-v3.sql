-- Synthetic fixture for `globalStorage/github.copilot-chat/session-store.db` (DR-12).
-- __schemaVersion: 3
-- __originStore: copilot-chat-store
-- Only the tables the adapter reads are pinned here; content-bearing tables
-- (turns/search index) are intentionally absent. No real chat content.

CREATE TABLE schema_version (version INTEGER NOT NULL);
INSERT INTO schema_version (version) VALUES (3);

CREATE TABLE sessions (
  id TEXT PRIMARY KEY,
  cwd TEXT,
  repository TEXT,
  host_type TEXT,
  branch TEXT,
  summary TEXT,
  agent_name TEXT,
  agent_description TEXT,
  created_at TEXT,
  updated_at TEXT
);

INSERT INTO sessions (id, cwd, repository, host_type, branch, summary, agent_name, agent_description, created_at, updated_at) VALUES
  ('chat-session-1', 'C:/work/synthetic-vscode-cli', 'synthetic-org/synthetic-vscode-repo', 'cli', 'main', NULL, 'synthetic-agent', NULL, '2026-01-02T03:04:05.000Z', '2026-01-02T03:34:05.000Z'),
  ('chat-session-2', NULL, NULL, 'cli', NULL, NULL, NULL, NULL, '2026-01-03T04:05:06.000Z', '2026-01-03T04:25:06.000Z');
